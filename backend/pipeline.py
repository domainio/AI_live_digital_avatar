"""NVIDIA ACE pipeline: ASR → LLM → TTS → Audio2Face-3D, all via cloud NIM endpoints."""

import asyncio
import json
import logging

import grpc
from fastapi import WebSocket
from pipecat.frames.frames import (
    Frame,
    InterruptionFrame,
    TextFrame,
    TranscriptionFrame,
    TTSAudioRawFrame,
    TTSStartedFrame,
    TTSStoppedFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.task import PipelineTask, PipelineParams
from pipecat.pipeline.runner import PipelineRunner
from pipecat.processors.aggregators.openai_llm_context import OpenAILLMContext
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.nvidia.llm import NvidiaLLMService
from pipecat.services.openai.base_llm import BaseOpenAILLMService
from pipecat.services.nvidia.stt import NvidiaSTTService
from pipecat.services.nvidia.tts import NvidiaTTSService

from nvidia_ace.audio_pb2 import AudioHeader
from nvidia_audio2face_3d.audio2face_pb2_grpc import A2FControllerServiceStub
from nvidia_audio2face_3d.messages_pb2 import (
    AudioWithEmotionStream,
    AudioWithEmotionStreamHeader,
    AudioWithEmotion,
)

from config import (
    NVIDIA_API_KEY,
    NIM_LLM_BASE_URL,
    LLM_MODEL,
    TTS_VOICE,
    NVCF_GRPC_TARGET,
    AUDIO_SAMPLE_RATE,
    LLM_TEMPERATURE,
    LLM_TOP_P,
    LLM_MAX_TOKENS,
    A2F_FUNCTION_IDS,
    A2F_MODEL,
)
from system_prompt import build_system_prompt

logger = logging.getLogger(__name__)


class BlendshapeFrame(Frame):
    """Custom frame carrying Audio2Face-3D blendshape weights."""

    def __init__(self, weights: list[float], time_code: float = 0.0):
        super().__init__()
        self.weights = weights
        self.time_code = time_code


class SkeletonFrame(Frame):
    """Custom frame carrying joint rotations/translations from ACE."""

    def __init__(
        self,
        joints: list[str],
        rotations: list[list[float]] | None = None,
        translations: list[list[float]] | None = None,
        time_code: float = 0.0,
    ):
        super().__init__()
        self.joints = joints
        self.rotations = rotations or []
        self.translations = translations or []
        self.time_code = time_code


class NvidiaA2FProcessor(FrameProcessor):
    """Streams TTS audio to NVIDIA Audio2Face-3D NIM cloud and produces
    BlendshapeFrames with 52 ARKit blendshape weights at ~30fps.

    Uses bidirectional gRPC streaming:
    - Sends: AudioWithEmotionStream (header + audio chunks + end_of_audio)
    - Receives: A2F3DAnimationDataStream (blendshape weights per frame)
    """

    def __init__(self):
        super().__init__()
        self._audio_buffer = bytearray()
        self._is_speaking = False
        self._channel = None
        self._stub = None
        self._joint_names: list[str] = []

    async def _ensure_channel(self):
        """Create gRPC channel and stub if not already connected."""
        if self._channel is None:
            self._channel = grpc.aio.secure_channel(
                NVCF_GRPC_TARGET,
                grpc.ssl_channel_credentials(),
            )
            self._stub = A2FControllerServiceStub(self._channel)
            logger.info("A2F: gRPC channel created")

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, TTSStartedFrame):
            self._is_speaking = True
            self._audio_buffer = bytearray()
            await self.push_frame(frame, direction)

        elif isinstance(frame, TTSAudioRawFrame):
            # Forward audio downstream immediately (for browser playback)
            await self.push_frame(frame, direction)
            # Buffer audio for A2F processing
            if self._is_speaking:
                self._audio_buffer.extend(frame.audio)

        elif isinstance(frame, TTSStoppedFrame):
            self._is_speaking = False
            # Process buffered audio through A2F
            if len(self._audio_buffer) > 0:
                await self._process_audio_through_a2f(bytes(self._audio_buffer))
                self._audio_buffer = bytearray()
            await self.push_frame(frame, direction)

        else:
            await self.push_frame(frame, direction)

    async def _process_audio_through_a2f(self, audio_data: bytes):
        """Send buffered audio to A2F NIM and emit BlendshapeFrames."""
        try:
            await self._ensure_channel()

            function_id = A2F_FUNCTION_IDS[A2F_MODEL]
            metadata = (
                ("function-id", function_id),
                ("authorization", f"Bearer {NVIDIA_API_KEY}"),
            )

            async def request_iterator():
                # First message: header with audio format
                header = AudioWithEmotionStreamHeader(
                    audio_header=AudioHeader(
                        samples_per_second=AUDIO_SAMPLE_RATE,
                        bits_per_sample=16,
                        channel_count=1,
                        audio_format=AudioHeader.AUDIO_FORMAT_PCM,
                    ),
                )
                yield AudioWithEmotionStream(audio_stream_header=header)

                # Send audio in 1-second chunks
                chunk_size = AUDIO_SAMPLE_RATE * 2  # 16-bit = 2 bytes per sample
                offset = 0
                while offset < len(audio_data):
                    chunk = audio_data[offset:offset + chunk_size]
                    yield AudioWithEmotionStream(
                        audio_with_emotion=AudioWithEmotion(audio_buffer=chunk)
                    )
                    offset += chunk_size

                # Signal end of audio
                yield AudioWithEmotionStream(
                    end_of_audio=AudioWithEmotionStream.EndOfAudio()
                )

            logger.info(f"A2F: sending {len(audio_data)} bytes ({len(audio_data) / (AUDIO_SAMPLE_RATE * 2):.2f}s) to Audio2Face-3D NIM")

            # Bidirectional streaming RPC
            response_stream = self._stub.ProcessAudioStream(
                request_iterator(),
                metadata=metadata,
                timeout=30.0,
            )

            frame_count = 0
            async for response in response_stream:
                if response.HasField("animation_data_stream_header"):
                    header = response.animation_data_stream_header
                    if header.HasField("skel_animation_header"):
                        self._joint_names = list(header.skel_animation_header.joints)
                        logger.info(
                            "A2F: received animation header with %s joints",
                            len(self._joint_names),
                        )

                elif response.HasField("animation_data"):
                    anim = response.animation_data
                    if anim.HasField("skel_animation"):
                        skel = anim.skel_animation

                        for idx, bs_frame in enumerate(skel.blend_shape_weights):
                            weights = list(bs_frame.values)
                            # Pad to 52 if needed
                            while len(weights) < 52:
                                weights.append(0.0)
                            await self.push_frame(
                                BlendshapeFrame(
                                    weights=weights[:52],
                                    time_code=bs_frame.time_code,
                                ),
                                FrameDirection.DOWNSTREAM,
                            )
                            frame_count += 1

                            rotations = []
                            translations = []

                            if idx < len(skel.rotations):
                                rotations = [
                                    [quat.real, quat.i, quat.j, quat.k]
                                    for quat in skel.rotations[idx].values
                                ]

                            if idx < len(skel.translations):
                                translations = [
                                    [vec.x, vec.y, vec.z]
                                    for vec in skel.translations[idx].values
                                ]

                            if self._joint_names and (rotations or translations):
                                await self.push_frame(
                                    SkeletonFrame(
                                        joints=self._joint_names,
                                        rotations=rotations,
                                        translations=translations,
                                        time_code=bs_frame.time_code,
                                    ),
                                    FrameDirection.DOWNSTREAM,
                                )

            logger.info(f"A2F: received {frame_count} blendshape frames from NVIDIA Audio2Face-3D")

        except grpc.aio.AioRpcError as e:
            logger.error(f"A2F gRPC error: {e.code()} - {e.details()}")
            # Fall back to local energy-based lip sync
            logger.warning("A2F: falling back to local audio-energy lip sync")
            await self._local_fallback(audio_data)
        except Exception as e:
            logger.error(f"A2F error: {e}")
            await self._local_fallback(audio_data)

    async def _local_fallback(self, audio_data: bytes):
        """Energy-based lip sync fallback if A2F NIM is unavailable."""
        import struct
        import math

        num_samples = len(audio_data) // 2
        if num_samples == 0:
            return

        samples = struct.unpack(f"<{num_samples}h", audio_data)
        samples_per_frame = max(1, AUDIO_SAMPLE_RATE // 30)
        num_frames = max(1, num_samples // samples_per_frame)

        for i in range(num_frames):
            start = i * samples_per_frame
            end = min(start + samples_per_frame, num_samples)
            chunk = samples[start:end]

            rms = math.sqrt(sum(s * s for s in chunk) / len(chunk)) / 32768.0
            energy = min(1.0, rms * 30.0)

            weights = [0.0] * 52
            weights[24] = energy * 0.8       # jawOpen
            weights[26] = max(0, 0.2 - energy * 0.4)  # mouthClose
            weights[31] = energy * 0.25      # mouthFunnel
            weights[33] = energy * 0.2       # mouthLowerDownLeft
            weights[34] = energy * 0.2       # mouthLowerDownRight
            weights[43] = 0.08               # mouthSmileLeft
            weights[44] = 0.08               # mouthSmileRight
            weights[47] = energy * 0.15      # mouthUpperUpLeft
            weights[48] = energy * 0.15      # mouthUpperUpRight

            await self.push_frame(
                BlendshapeFrame(weights=weights, time_code=i / 30.0),
                FrameDirection.DOWNSTREAM,
            )


class WebSocketOutput(FrameProcessor):
    """Sends frames directly to the browser WebSocket as raw data.

    - TTSAudioRawFrame → binary (raw PCM 16-bit audio)
    - BlendshapeFrame → JSON text {"type": "blendshapes", ...}
    - TextFrame → JSON text {"type": "bot_text", ...}
    - TTSStartedFrame/TTSStoppedFrame → JSON status messages

    Uses asyncio.Lock to prevent concurrent WebSocket writes.
    """

    def __init__(self, websocket: WebSocket):
        super().__init__()
        self._ws = websocket
        self._ws_lock = asyncio.Lock()

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        try:
            async with self._ws_lock:
                if isinstance(frame, TTSAudioRawFrame):
                    await self._ws.send_bytes(frame.audio)
                elif isinstance(frame, BlendshapeFrame):
                    payload = {
                        "type": "blendshapes",
                        "weights": frame.weights,
                        "time_code": frame.time_code,
                    }
                    await self._ws.send_json(payload)
                elif isinstance(frame, SkeletonFrame):
                    payload = {
                        "type": "skeleton",
                        "joints": frame.joints,
                        "rotations": frame.rotations,
                        "translations": frame.translations,
                        "time_code": frame.time_code,
                    }
                    await self._ws.send_json(payload)
                elif isinstance(frame, TextFrame):
                    await self._ws.send_json({
                        "type": "bot_text",
                        "text": frame.text,
                    })
                elif isinstance(frame, TTSStartedFrame):
                    await self._ws.send_json({"type": "tts_started"})
                elif isinstance(frame, TTSStoppedFrame):
                    await self._ws.send_json({"type": "tts_stopped"})
                elif isinstance(frame, InterruptionFrame):
                    await self._ws.send_json({"type": "interrupted"})
        except Exception as e:
            logger.warning(f"WebSocket send error: {e}")

        await self.push_frame(frame, direction)


class TextInputInjector(FrameProcessor):
    """Accepts text input and injects it as a TranscriptionFrame into the pipeline.
    This bypasses ASR so typed text flows through LLM → TTS → Audio2Face-3D."""

    async def inject_text(self, text: str):
        """Call this from the WebSocket handler when user sends text."""
        frame = TranscriptionFrame(
            text=text,
            user_id="browser",
            timestamp="",
        )
        await self.push_frame(frame)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        await self.push_frame(frame, direction)


def create_stt_service():
    """Create NVIDIA cloud ASR (Parakeet) service."""
    return NvidiaSTTService(
        api_key=NVIDIA_API_KEY,
        server=NVCF_GRPC_TARGET,
        sample_rate=AUDIO_SAMPLE_RATE,
    )


def create_llm_service():
    """Create NVIDIA NIM LLM service."""
    return NvidiaLLMService(
        api_key=NVIDIA_API_KEY,
        base_url=NIM_LLM_BASE_URL,
        model=LLM_MODEL,
        params=BaseOpenAILLMService.InputParams(
            temperature=LLM_TEMPERATURE,
            top_p=LLM_TOP_P,
            max_tokens=LLM_MAX_TOKENS,
            extra={"extra_body": {"chat_template_kwargs": {"enable_thinking": False}}},
        ),
    )


def create_tts_service():
    """Create NVIDIA cloud TTS (Magpie) service."""
    return NvidiaTTSService(
        api_key=NVIDIA_API_KEY,
        server=NVCF_GRPC_TARGET,
        voice_id=TTS_VOICE,
        sample_rate=AUDIO_SAMPLE_RATE,
    )


def create_a2f_processor():
    """Create NVIDIA Audio2Face-3D NIM processor for lip sync."""
    return NvidiaA2FProcessor()


def create_llm_context():
    """Create LLM context with system prompt."""
    system_prompt = build_system_prompt()
    return OpenAILLMContext(
        messages=[{"role": "system", "content": system_prompt}],
    )


async def run_avatar_pipeline(transport, text_injector: TextInputInjector, websocket: WebSocket, session=None):
    """Build and run the full ACE pipeline for a WebSocket connection.

    The text_injector allows typed text to bypass ASR and go directly
    through LLM → TTS → Audio2Face-3D.

    The websocket is used for direct output (raw audio + JSON) — no protobuf.
    """
    stt = create_stt_service()
    llm = create_llm_service()
    tts = create_tts_service()
    a2f = create_a2f_processor()
    ws_output = WebSocketOutput(websocket)

    context = create_llm_context()
    context_aggregator = llm.create_context_aggregator(context)

    pipeline = Pipeline(
        [
            transport.input(),           # Mic audio from browser
            stt,                         # NVIDIA Riva ASR → text
            text_injector,               # Text input injection point
            context_aggregator.user(),
            llm,                         # NVIDIA NIM LLM → response text
            tts,                         # NVIDIA Riva TTS → audio
            a2f,                         # NVIDIA Audio2Face-3D NIM → 52 ARKit blendshapes
            ws_output,                   # Send raw audio + JSON to browser
            context_aggregator.assistant(),
        ]
    )

    task = PipelineTask(
        pipeline,
        params=PipelineParams(
            audio_in_sample_rate=AUDIO_SAMPLE_RATE,
            audio_out_sample_rate=AUDIO_SAMPLE_RATE,
            allow_interruptions=True,
            enable_metrics=True,
        ),
    )
    if session is not None:
        session.set_task(task)

    runner = PipelineRunner(handle_sigint=False)
    await runner.run(task)
