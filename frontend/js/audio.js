/**
 * Audio handling: microphone capture and TTS playback.
 * Captures PCM audio from the mic and sends chunks via callback.
 * Receives audio buffers from the backend and plays them.
 */

const SAMPLE_RATE = 16000;
const CHUNK_SIZE = 4096; // Samples per chunk sent to backend
const VOICE_ACTIVITY_RMS_THRESHOLD = 0.02;
const VOICE_ACTIVITY_COOLDOWN_MS = 500;

export class AudioManager {
    constructor() {
        this.audioContext = null;
        this.micStream = null;
        this.micProcessor = null;
        this.micMonitorGain = null;
        this.playbackGain = null;
        this.onAudioChunk = null; // callback(Int16Array)
        this.playbackQueue = [];
        this.isPlaying = false;
        this.isMicActive = false;
        this.isSpeakerMuted = false;
        this.currentPlaybackSource = null;
        this.onUserSpeechDetected = null;
        this.lastVoiceActivityAt = -Infinity;
    }

    get isMicrophoneInitialized() {
        return Boolean(this.micStream && this.micProcessor);
    }

    get isPlaybackActive() {
        return this.isPlaying || this.currentPlaybackSource !== null || this.playbackQueue.length > 0;
    }

    async initMicrophone() {
        try {
            if (!this.audioContext) {
                this.audioContext = new (window.AudioContext || window.webkitAudioContext)({
                    sampleRate: SAMPLE_RATE,
                });
            }

            this.micStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    sampleRate: SAMPLE_RATE,
                    channelCount: 1,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                },
            });

            const source = this.audioContext.createMediaStreamSource(this.micStream);

            // Use AudioWorklet for low-latency audio processing
            await this.audioContext.audioWorklet.addModule('js/mic-processor.js');
            this.micProcessor = new AudioWorkletNode(this.audioContext, 'mic-processor');
            this.micMonitorGain = this.audioContext.createGain();
            this.micMonitorGain.gain.value = 0;

            this.micProcessor.port.onmessage = (event) => {
                const pcmData = event.data;
                if (this.isMicActive) {
                    this._detectVoiceActivity(pcmData);
                }
                if (this.isMicActive && this.onAudioChunk) {
                    this.onAudioChunk(pcmData);
                }
            };

            source.connect(this.micProcessor);
            // Keep the worklet in a live graph without audible mic monitoring.
            this.micProcessor.connect(this.micMonitorGain);
            this.micMonitorGain.connect(this.audioContext.destination);
            await this.audioContext.resume();
            this.isMicActive = true;

            return true;
        } catch (err) {
            console.error('Microphone initialization failed:', err);
            return false;
        }
    }

    async ensureReady() {
        if (!this.audioContext) {
            this.audioContext = new (window.AudioContext || window.webkitAudioContext)({
                sampleRate: SAMPLE_RATE,
            });
        }

        if (!this.playbackGain) {
            this.playbackGain = this.audioContext.createGain();
            this.playbackGain.gain.value = this.isSpeakerMuted ? 0 : 1;
            this.playbackGain.connect(this.audioContext.destination);
        }

        if (this.audioContext?.state === 'suspended') {
            await this.audioContext.resume();
        }
    }

    muteMic() {
        this.isMicActive = false;
    }

    unmuteMic() {
        this.isMicActive = true;
    }

    muteSpeaker() {
        this.isSpeakerMuted = true;
        if (this.playbackGain) {
            this.playbackGain.gain.value = 0;
        }
    }

    unmuteSpeaker() {
        this.isSpeakerMuted = false;
        if (this.playbackGain) {
            this.playbackGain.gain.value = 1;
        }
    }

    /**
     * Queue audio data for playback.
     * @param {ArrayBuffer|Int16Array} audioData - PCM 16-bit audio
     */
    queueAudio(audioData) {
        this.ensureReady().catch((err) => {
            console.error('Audio playback initialization failed:', err);
        });

        let samples;
        if (audioData instanceof Int16Array) {
            samples = audioData;
        } else {
            samples = new Int16Array(audioData);
        }

        // Convert Int16 to Float32 for Web Audio API
        const floatSamples = new Float32Array(samples.length);
        for (let i = 0; i < samples.length; i++) {
            floatSamples[i] = samples[i] / 32768.0;
        }

        this.playbackQueue.push(floatSamples);
        if (!this.isPlaying) {
            this._playNext();
        }
    }

    _playNext() {
        if (this.playbackQueue.length === 0) {
            this.isPlaying = false;
            return;
        }

        this.isPlaying = true;
        const samples = this.playbackQueue.shift();

        if (!this.audioContext || !this.playbackGain) {
            console.warn('Audio context is not ready for playback yet');
            this.isPlaying = false;
            return;
        }

        const buffer = this.audioContext.createBuffer(1, samples.length, SAMPLE_RATE);
        buffer.getChannelData(0).set(samples);

        const source = this.audioContext.createBufferSource();
        source.buffer = buffer;
        source.connect(this.playbackGain);
        this.currentPlaybackSource = source;
        source.onended = () => {
            if (this.currentPlaybackSource === source) {
                this.currentPlaybackSource = null;
            }
            this._playNext();
        };
        source.start();
    }

    stopPlayback() {
        this.playbackQueue = [];
        this.isPlaying = false;
        if (this.currentPlaybackSource) {
            try {
                this.currentPlaybackSource.onended = null;
                this.currentPlaybackSource.stop();
            } catch (err) {
                console.warn('Failed to stop playback source:', err);
            }
            this.currentPlaybackSource.disconnect();
            this.currentPlaybackSource = null;
        }
    }

    async stopPlaybackGracefully(fadeMs = 180) {
        const activeSource = this.currentPlaybackSource;
        if (!activeSource || !this.audioContext || !this.playbackGain) {
            this.stopPlayback();
            return;
        }

        const now = this.audioContext.currentTime;
        const fadeSeconds = Math.max(fadeMs, 0) / 1000;
        const currentGain = this.playbackGain.gain.value;

        try {
            this.playbackGain.gain.cancelScheduledValues(now);
            this.playbackGain.gain.setValueAtTime(currentGain, now);
            this.playbackGain.gain.linearRampToValueAtTime(0, now + fadeSeconds);
        } catch (err) {
            console.warn('Failed to schedule playback fade-out:', err);
            this.stopPlayback();
            return;
        }

        await new Promise((resolve) => setTimeout(resolve, fadeMs));
        this.stopPlayback();
        this.playbackGain.gain.cancelScheduledValues(this.audioContext.currentTime);
        this.playbackGain.gain.setValueAtTime(this.isSpeakerMuted ? 0 : 1, this.audioContext.currentTime);
    }

    _detectVoiceActivity(audioData) {
        if (!this.onUserSpeechDetected) return;

        const samples = audioData instanceof Int16Array ? audioData : new Int16Array(audioData);
        if (samples.length === 0) return;

        let sumSquares = 0;
        for (let i = 0; i < samples.length; i++) {
            const normalized = samples[i] / 32768;
            sumSquares += normalized * normalized;
        }

        const rms = Math.sqrt(sumSquares / samples.length);
        const now = performance.now();
        if (rms < VOICE_ACTIVITY_RMS_THRESHOLD || now - this.lastVoiceActivityAt < VOICE_ACTIVITY_COOLDOWN_MS) {
            return;
        }

        this.lastVoiceActivityAt = now;
        this.onUserSpeechDetected({ rms });
    }

    destroy() {
        this.stopPlayback();
        if (this.micStream) {
            this.micStream.getTracks().forEach(track => track.stop());
        }
        if (this.micProcessor) {
            this.micProcessor.disconnect();
        }
        if (this.micMonitorGain) {
            this.micMonitorGain.disconnect();
        }
        if (this.playbackGain) {
            this.playbackGain.disconnect();
        }
        if (this.audioContext) {
            this.audioContext.close();
        }
    }
}
