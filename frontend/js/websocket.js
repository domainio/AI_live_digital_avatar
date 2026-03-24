/**
 * WebSocket client for communicating with the avatar backend.
 * Uses Pipecat's protobuf frame protocol to send/receive audio + animation data.
 */

export class AvatarWebSocket {
    constructor(url) {
        this.url = url;
        this.ws = null;
        this.connected = false;
        this.onAudioFrame = null;      // callback(audioData: ArrayBuffer, sampleRate: number)
        this.onBlendshapes = null;     // callback(weights: Float32Array)
        this.onSkeleton = null;        // callback(skeletonFrame)
        this.onTranscript = null;      // callback(text: string, isFinal: boolean)
        this.onBotText = null;         // callback(text: string)
        this.onConnected = null;
        this.onDisconnected = null;
        this.onInterrupted = null;
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 5;
    }

    connect() {
        this.ws = new WebSocket(this.url);
        this.ws.binaryType = 'arraybuffer';

        this.ws.onopen = () => {
            console.log('WebSocket connected');
            this.connected = true;
            this.reconnectAttempts = 0;
            if (this.onConnected) this.onConnected();
        };

        this.ws.onmessage = (event) => {
            this._handleMessage(event.data);
        };

        this.ws.onclose = () => {
            console.log('WebSocket disconnected');
            this.connected = false;
            if (this.onDisconnected) this.onDisconnected();
            this._tryReconnect();
        };

        this.ws.onerror = (error) => {
            console.error('WebSocket error:', error);
        };
    }

    sendAudio(audioData) {
        if (!this.connected || this.ws.readyState !== WebSocket.OPEN) return;
        // Send raw PCM audio as binary frame
        this.ws.send(audioData);
    }

    sendText(text) {
        if (!this.connected || this.ws.readyState !== WebSocket.OPEN) {
            console.warn('WebSocket not connected, cannot send text');
            return;
        }
        // Send text input as JSON — backend injects into Pipecat pipeline
        this.ws.send(JSON.stringify({ type: 'text_input', text }));
    }

    sendInterrupt() {
        if (!this.connected || this.ws.readyState !== WebSocket.OPEN) {
            console.warn('WebSocket not connected, cannot interrupt');
            return;
        }
        this.ws.send(JSON.stringify({ type: 'interrupt' }));
    }

    disconnect() {
        this.maxReconnectAttempts = 0; // Prevent reconnect
        if (this.ws) {
            this.ws.close();
        }
    }

    _handleMessage(data) {
        if (data instanceof ArrayBuffer) {
            // Binary message: could be audio or protobuf frame
            this._parseBinaryFrame(data);
        } else {
            // Text message: JSON metadata
            try {
                const msg = JSON.parse(data);
                this._handleJsonMessage(msg);
            } catch (e) {
                console.warn('Unparseable text message:', data);
            }
        }
    }

    _parseBinaryFrame(buffer) {
        // Binary frames are raw PCM 16-bit audio from NVIDIA TTS — play directly
        if (this.onAudioFrame) {
            this.onAudioFrame(buffer, 16000);
        }
    }

    _handleJsonMessage(msg) {
        switch (msg.type) {
            case 'transcript':
                if (this.onTranscript) {
                    this.onTranscript(msg.text, msg.is_final);
                }
                break;
            case 'bot_text':
                if (this.onBotText) {
                    this.onBotText(msg.text);
                }
                break;
            case 'blendshapes':
                if (this.onBlendshapes) {
                    this.onBlendshapes(new Float32Array(msg.weights));
                }
                break;
            case 'skeleton':
                if (this.onSkeleton) {
                    this.onSkeleton(msg);
                }
                break;
            case 'tts_started':
                if (this.onTTSStarted) this.onTTSStarted();
                break;
            case 'tts_stopped':
                if (this.onTTSStopped) this.onTTSStopped();
                break;
            case 'interrupted':
                if (this.onInterrupted) this.onInterrupted();
                break;
        }
    }

    _tryReconnect() {
        if (this.reconnectAttempts >= this.maxReconnectAttempts) return;
        this.reconnectAttempts++;
        const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 10000);
        console.log(`Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})...`);
        setTimeout(() => this.connect(), delay);
    }
}
