"""FastAPI backend for the avatar portfolio website.

Provides two interaction modes:
1. WebSocket /ws — full Pipecat pipeline (mic audio → ASR → LLM → TTS → Audio2Face-3D)
2. POST /chat — text input → LLM → TTS audio response (for text-based interaction)
"""

import asyncio
import json
import logging
from fastapi import FastAPI, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse

from pipecat.transports.websocket.fastapi import (
    FastAPIWebsocketTransport,
    FastAPIWebsocketParams,
)
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.frames.frames import (
    EmulateUserStartedSpeakingFrame,
    Frame,
    InputAudioRawFrame,
    InterruptionFrame,
)
from pipecat.serializers.base_serializer import FrameSerializer, FrameSerializerType

from config import (
    NVIDIA_API_KEY,
    NVCF_GRPC_TARGET,
    NIM_LLM_BASE_URL,
    LLM_MODEL,
    LLM_TEMPERATURE,
    LLM_TOP_P,
    LLM_MAX_TOKENS,
    AUDIO_SAMPLE_RATE,
    HOST,
    PORT,
)
from pipeline import run_avatar_pipeline, TextInputInjector
from system_prompt import build_system_prompt

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


class RawPCMInputSerializer(FrameSerializer):
    """Deserialize browser websocket binary frames into Pipecat audio frames."""

    @property
    def type(self) -> FrameSerializerType:
        return FrameSerializerType.BINARY

    async def serialize(self, frame: Frame) -> bytes | None:
        return None

    async def deserialize(self, data: str | bytes) -> Frame | None:
        if not isinstance(data, (bytes, bytearray, memoryview)):
            return None

        audio = bytes(data)
        if not audio:
            return None

        return InputAudioRawFrame(
            audio=audio,
            sample_rate=AUDIO_SAMPLE_RATE,
            num_channels=1,
        )


class SessionController:
    """Holds per-session pipeline controls such as interruption."""

    def __init__(self):
        self.task = None

    def set_task(self, task):
        self.task = task

    async def interrupt(self):
        if self.task is not None:
            await self.task.queue_frame(InterruptionFrame())
            await self.task.queue_frame(EmulateUserStartedSpeakingFrame())

app = FastAPI(title="Avatar Portfolio Backend")

# Allow frontend to connect from any origin (GitHub Pages, localhost, etc.)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# In-memory conversation history per session (simple approach)
_conversations: dict[str, list] = {}

# Active text injectors for WebSocket sessions (for REST text injection)
_active_injectors: dict[str, TextInputInjector] = {}
_active_sessions: dict[str, SessionController] = {}


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/chat")
async def chat(request: dict):
    """Text-based chat endpoint. Sends user text to NVIDIA NIM LLM and
    streams the response back as server-sent events.

    Request: {"text": "Hello", "session_id": "optional-id"}
    Response: SSE stream of {"type": "text", "content": "..."} chunks
    """
    import httpx

    user_text = request.get("text", "")
    session_id = request.get("session_id", "default")

    if not user_text:
        return {"error": "No text provided"}

    # Get or create conversation history
    if session_id not in _conversations:
        _conversations[session_id] = [
            {"role": "system", "content": build_system_prompt()}
        ]

    history = _conversations[session_id]
    history.append({"role": "user", "content": user_text})

    # Keep history manageable (last 20 messages + system prompt)
    if len(history) > 21:
        history[:] = [history[0]] + history[-20:]

    async def generate():
        full_response = ""
        try:
            async with httpx.AsyncClient(timeout=30.0) as client:
                response = await client.post(
                    f"{NIM_LLM_BASE_URL}/chat/completions",
                    headers={
                        "Authorization": f"Bearer {NVIDIA_API_KEY}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": LLM_MODEL,
                        "messages": history,
                        "temperature": LLM_TEMPERATURE,
                        "top_p": LLM_TOP_P,
                        "max_tokens": LLM_MAX_TOKENS,
                        "chat_template_kwargs": {"enable_thinking": False},
                        "stream": True,
                    },
                )
                response.raise_for_status()

                async for line in response.aiter_lines():
                    if not line.startswith("data: "):
                        continue
                    data = line[6:]
                    if data == "[DONE]":
                        break
                    try:
                        chunk = json.loads(data)
                        delta = chunk["choices"][0].get("delta", {})
                        content = delta.get("content", "")
                        if content:
                            full_response += content
                            yield f"data: {json.dumps({'type': 'text', 'content': content})}\n\n"
                    except (json.JSONDecodeError, KeyError, IndexError):
                        continue

            # Save assistant response to history
            history.append({"role": "assistant", "content": full_response})
            yield f"data: {json.dumps({'type': 'done'})}\n\n"

        except httpx.HTTPStatusError as e:
            error_msg = f"NVIDIA API error: {e.response.status_code}"
            logger.error(f"{error_msg} - {e.response.text}")
            yield f"data: {json.dumps({'type': 'error', 'content': error_msg})}\n\n"
        except Exception as e:
            logger.error(f"Chat error: {e}")
            yield f"data: {json.dumps({'type': 'error', 'content': str(e)})}\n\n"

    return StreamingResponse(generate(), media_type="text/event-stream")


@app.post("/inject")
async def inject_text(request: dict):
    """Inject text into the active Pipecat pipeline.

    This bypasses ASR so typed text flows through LLM → TTS → Audio2Face-3D,
    producing audio + blendshapes back through the WebSocket.

    Request: {"text": "Hello", "session_id": "default"}
    """
    text = request.get("text", "").strip()
    session_id = request.get("session_id", "default")

    if not text:
        return {"error": "No text provided"}

    injector = _active_injectors.get(session_id)
    if not injector:
        return {"error": "No active pipeline session. Connect via WebSocket first."}

    logger.info(f"Injecting text into pipeline [{session_id}]: {text}")
    await injector.inject_text(text)
    return {"status": "ok", "text": text}


@app.post("/speak")
async def speak(request: dict):
    """Convert text to speech using NVIDIA Riva TTS NIM.

    Request: {"text": "Hello there"}
    Response: Raw PCM 16-bit audio at 16kHz (application/octet-stream)
    """
    import grpc

    text = request.get("text", "")
    if not text:
        return {"error": "No text provided"}

    try:
        # Connect to Riva TTS NIM cloud
        channel = grpc.aio.secure_channel(
            NVCF_GRPC_TARGET,
            grpc.ssl_channel_credentials(),
        )

        # Use the Riva TTS API
        from nvidia.riva.proto import riva_tts_pb2, riva_tts_pb2_grpc

        stub = riva_tts_pb2_grpc.RivaSpeechSynthesisStub(channel)

        req = riva_tts_pb2.SynthesizeSpeechRequest(
            text=text,
            language_code="en-US",
            encoding=riva_tts_pb2.AudioEncoding.LINEAR_PCM,
            sample_rate_hz=AUDIO_SAMPLE_RATE,
            voice_name="English-US.Male-1",
        )

        metadata = (
            ("function-id", "877104f7-e885-42b9-8de8-f6e4c6303969"),
            ("authorization", f"Bearer {NVIDIA_API_KEY}"),
        )

        response = await stub.Synthesize(req, metadata=metadata)
        await channel.close()

        from fastapi.responses import Response
        return Response(
            content=response.audio,
            media_type="application/octet-stream",
            headers={
                "X-Sample-Rate": str(AUDIO_SAMPLE_RATE),
                "X-Channels": "1",
                "X-Bits-Per-Sample": "16",
            },
        )

    except Exception as e:
        logger.error(f"TTS error: {e}")
        # Fallback: return empty audio
        return {"error": str(e)}


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    """Full NVIDIA ACE pipeline WebSocket endpoint.

    Binary frames: mic audio → ASR → LLM → TTS → Audio2Face-3D → audio + blendshapes
    Text input: use POST /inject to send text into the pipeline.
    """
    await websocket.accept()
    logger.info("Client connected")

    session_id = "default"
    text_injector = TextInputInjector()
    session = SessionController()

    # Register injector so /inject endpoint can send text into this pipeline
    _active_injectors[session_id] = text_injector
    _active_sessions[session_id] = session

    # Monkey-patch the websocket.receive() to filter out text frames
    # that crash Pipecat's transport (it expects binary audio only).
    _original_receive = websocket.receive

    async def _filtered_receive():
        while True:
            msg = await _original_receive()
            msg_type = msg.get("type", "")
            if msg_type == "websocket.disconnect":
                return msg
            # Pass binary frames through to Pipecat
            if msg.get("bytes") is not None:
                return msg
            # Text frames: handle as text input injection
            text_data = msg.get("text")
            if text_data:
                try:
                    data = json.loads(text_data)
                    if data.get("type") == "text_input" and data.get("text"):
                        logger.info(f"WS text input: {data['text']}")
                        await text_injector.inject_text(data["text"])
                    elif data.get("type") == "interrupt":
                        logger.info("WS interrupt requested")
                        await session.interrupt()
                except (json.JSONDecodeError, KeyError, TypeError):
                    pass
                continue  # Don't pass text to Pipecat
            return msg  # Pass other message types through

    websocket.receive = _filtered_receive

    transport = FastAPIWebsocketTransport(
        websocket=websocket,
        params=FastAPIWebsocketParams(
            audio_in_enabled=True,
            audio_out_enabled=False,  # We handle output ourselves via WebSocketOutput
            audio_in_sample_rate=AUDIO_SAMPLE_RATE,
            audio_out_sample_rate=AUDIO_SAMPLE_RATE,
            vad_enabled=True,
            vad_analyzer=SileroVADAnalyzer(),
            serializer=RawPCMInputSerializer(),
        ),
    )

    try:
        await run_avatar_pipeline(transport, text_injector, websocket, session)
    except Exception as e:
        logger.error(f"Pipeline error: {e}")
    finally:
        _active_injectors.pop(session_id, None)
        _active_sessions.pop(session_id, None)
        logger.info("Client disconnected")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host=HOST, port=PORT, reload=True)
