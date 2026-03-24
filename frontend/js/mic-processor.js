/**
 * AudioWorklet processor for capturing microphone audio as PCM Int16 chunks.
 */
class MicProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.buffer = [];
        this.chunkSize = 4096; // Send chunks of this many samples
    }

    process(inputs, outputs, parameters) {
        const input = inputs[0];
        if (!input || !input[0]) return true;

        const samples = input[0]; // Float32Array

        // Convert float32 to int16 and buffer
        for (let i = 0; i < samples.length; i++) {
            const s = Math.max(-1, Math.min(1, samples[i]));
            this.buffer.push(s < 0 ? s * 0x8000 : s * 0x7FFF);
        }

        // Send chunks when buffer is full
        while (this.buffer.length >= this.chunkSize) {
            const chunk = new Int16Array(this.buffer.splice(0, this.chunkSize));
            this.port.postMessage(chunk.buffer, [chunk.buffer]);
        }

        return true;
    }
}

registerProcessor('mic-processor', MicProcessor);
