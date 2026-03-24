/**
 * Main application entry point.
 * Initializes the avatar, WebSocket connection, and audio pipeline.
 * Orchestrates the full conversation flow.
 */

import { AvatarRenderer } from './avatar.js';
import { AudioManager } from './audio.js';
import { AvatarWebSocket } from './websocket.js';

// Configuration
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);
const isLocal = LOCAL_HOSTNAMES.has(window.location.hostname);
const runtimeConfig = window.AVATAR_CONFIG ?? {};
const productionBackendOrigin = (runtimeConfig.backendOrigin ?? 'https://your-render-backend.onrender.com').replace(/\/$/, '');
const backendHost = isLocal ? window.location.hostname : new URL(productionBackendOrigin).host;
const BACKEND_WS_URL = isLocal
    ? `ws://${backendHost}:8000/ws`
    : `${productionBackendOrigin.replace(/^http/, 'ws')}/ws`;

const AVATAR_MODEL_URL = 'assets/avatar.glb';

// State
let avatar = null;
let audio = null;
let ws = null;
let isConnected = false;
let isSpeaking = false;
let isInterrupting = false;
let isMicActive = false;
let isAwaitingUserIntent = false;
let isSpeakerMuted = false;
let isInitializingMic = false;
let lastMicActivationAt = 0;
let interruptVisualTimeout = null;

// DOM elements
const loadingScreen = document.getElementById('loading-screen');
const loadingText = document.getElementById('loading-text');
const micButton = document.getElementById('mic-button');
const speakerButton = document.getElementById('speaker-button');
const subtitles = document.getElementById('subtitles');
const statusIndicator = document.getElementById('status-indicator');
const statusText = document.getElementById('status-text');

/**
 * Initialize everything.
 */
async function init() {
    updateLoading('Initializing 3D scene...');

    // 1. Initialize avatar renderer
    const container = document.getElementById('avatar-container');
    avatar = new AvatarRenderer(container);
    avatar.init();

    // Expose for debugging
    window._avatar = avatar;

    // 2. Load avatar model
    updateLoading('Loading avatar...');
    try {
        await avatar.loadAvatar(AVATAR_MODEL_URL);
    } catch (err) {
        updateLoading('Avatar model not found. Place avatar.glb in frontend/assets/');
        console.error('Avatar load failed:', err);
        return;
    }

    // 3. Hide loading screen once avatar is visible
    hideLoading();
    setStatus('connected', 'Ready');

    // 4. Initialize audio manager. Microphone capture starts on user click.
    audio = new AudioManager();

    // 5. Connect WebSocket for voice pipeline
    ws = new AvatarWebSocket(BACKEND_WS_URL);
    setupWebSocket();
    ws.connect();

    // 6. Wire up audio → WebSocket
    audio.onAudioChunk = (pcmData) => {
        ws.sendAudio(pcmData);
    };
    audio.onUserSpeechDetected = () => {
        if (!isMicActive) return;

        // Visual feedback: ripple on mic button while user speaks
        spawnVoiceRipple();

        if (!isSpeaking || isInterrupting) return;
        interruptAvatarSpeech(true);
    };

    // 7. Wire up UI
    setupUI();
    setupAutoMicrophoneActivation();
    showSubtitle('Tap anywhere once to enable voice. After that, just speak naturally.', false);
}

function setupWebSocket() {
    ws.onConnected = () => {
        isConnected = true;
        setStatus('connected', 'Connected');
    };

    ws.onDisconnected = () => {
        isConnected = false;
        setStatus('disconnected', 'Disconnected');
    };

    // Binary frames = raw PCM audio from NVIDIA TTS
    ws.onAudioFrame = (buffer, sampleRate) => {
        if (isInterrupting) return;
        audio.queueAudio(buffer);
    };

    ws.onBlendshapes = (weights) => {
        if (isInterrupting) return;
        if (!window._bsDebugCount) window._bsDebugCount = 0;
        window._bsDebugCount++;
        avatar.setBlendshapeWeights(weights);
    };

    ws.onSkeleton = (frame) => {
        if (isInterrupting) return;
        avatar.setSkeletonFrame(frame);
    };

    ws.onBotText = (text) => {
        showSubtitle(text);
    };

    ws.onTTSStarted = () => {
        isInterrupting = false;
        isAwaitingUserIntent = false;
        isSpeaking = true;
        avatar.setSpeaking(true);
        setStatus('speaking', 'Speaking...');
    };

    ws.onTTSStopped = () => {
        const wasInterrupting = isInterrupting;
        isInterrupting = false;
        isSpeaking = false;
        avatar.setSpeaking(false);
        if (!wasInterrupting) {
            clearTimeout(interruptVisualTimeout);
            interruptVisualTimeout = null;
        }
        setStatus(isMicActive ? 'listening' : 'connected', isMicActive ? 'Listening...' : 'Ready');
    };

    ws.onInterrupted = () => {
        isInterrupting = false;
        isSpeaking = false;
        if (!interruptVisualTimeout) {
            avatar.clearSpeechAnimation();
        }
        setStatus(isMicActive ? 'listening' : 'connected', isMicActive ? 'Listening...' : 'Ready');
    };

    ws.onTranscript = (text, isFinal) => {
        if (!isMicActive) return;
        if (!isFinal && isSpeaking) {
            interruptAvatarSpeech(true);
        }
        if (!isFinal && text?.trim()) {
            isAwaitingUserIntent = false;
        }
        if (isFinal) {
            isAwaitingUserIntent = false;
            setStatus('thinking', 'Thinking...');
        } else {
            setStatus('listening', 'Listening...');
        }
    };
}

function setupUI() {
    if (micButton) {
        micButton.style.display = 'flex';
        syncMicButton();

        micButton.addEventListener('click', async () => {
            if (Date.now() - lastMicActivationAt < 400) {
                return;
            }

            const micReady = await ensureMicrophoneReady();
            if (!micReady) {
                return;
            }

            await audio.ensureReady();
            isMicActive = !isMicActive;
            if (isMicActive) {
                audio.unmuteMic();
                syncMicButton();
                setStatus('listening', 'Listening...');
                showSubtitle('Microphone live. Speak naturally.', true);
            } else {
                isAwaitingUserIntent = false;
                audio.muteMic();
                syncMicButton();
                setStatus('connected', 'Mic muted');
                showSubtitle('Microphone muted.', true);
            }
        });
    }

    if (speakerButton) {
        speakerButton.style.display = 'flex';
        syncSpeakerButton();

        speakerButton.addEventListener('click', async () => {
            await audio.ensureReady();
            isSpeakerMuted = !isSpeakerMuted;
            if (isSpeakerMuted) {
                audio.muteSpeaker();
                setStatus(isMicActive ? 'listening' : 'connected', 'Avatar muted');
                showSubtitle('Avatar voice muted.', true);
            } else {
                audio.unmuteSpeaker();
                setStatus(isSpeaking ? 'speaking' : (isMicActive ? 'listening' : 'connected'), isSpeaking ? 'Speaking...' : (isMicActive ? 'Listening...' : 'Ready'));
                showSubtitle('Avatar voice unmuted.', true);
            }
            syncSpeakerButton();
        });
    }
}

function setupAutoMicrophoneActivation() {
    const activateOnFirstGesture = async () => {
        const micReady = await ensureMicrophoneReady();
        if (!micReady) return;

        showSubtitle('Voice enabled. Speak naturally.', true);
        document.removeEventListener('pointerdown', activateOnFirstGesture);
        document.removeEventListener('keydown', activateOnFirstGesture);
    };

    document.addEventListener('pointerdown', activateOnFirstGesture, { once: true });
    document.addEventListener('keydown', activateOnFirstGesture, { once: true });
}

async function ensureMicrophoneReady() {
    if (audio.isMicrophoneInitialized) {
        await audio.ensureReady();
        return true;
    }

    if (isInitializingMic) {
        return false;
    }

    isInitializingMic = true;
    setStatus('listening', 'Starting microphone...');
    const micReady = await audio.initMicrophone();
    isInitializingMic = false;

    if (!micReady) {
        isMicActive = false;
        audio.muteMic();
        syncMicButton();
        setStatus('disconnected', 'Microphone unavailable');
        showSubtitle('Microphone access failed. Check browser permission and HTTPS/localhost.', false);
        return false;
    }

    isMicActive = true;
    audio.unmuteMic();
    lastMicActivationAt = Date.now();
    syncMicButton();
    setStatus('listening', 'Listening...');
    return true;
}

function syncMicButton() {
    if (!micButton) return;
    micButton.classList.toggle('active', isMicActive);
    micButton.classList.toggle('muted', !isMicActive);
    micButton.title = isMicActive ? 'Mute microphone' : 'Unmute microphone';

    // Toggle the idle invite ripple: show when muted, hide when active
    if (isMicActive) {
        micButton.classList.remove('invite-ripple');
    } else {
        startInviteRipple();
    }
}

// --- Idle invite ripple (gentle nudge when mic is inactive) ---
let inviteRippleDelay = null;

function startInviteRipple() {
    if (!micButton || isMicActive) return;
    clearTimeout(inviteRippleDelay);
    // Small delay so it doesn't flash immediately on load
    inviteRippleDelay = setTimeout(() => {
        if (!isMicActive && micButton) {
            micButton.classList.add('invite-ripple');
        }
    }, 2000);
}

// --- Voice activity ripple (reactive pulse while user speaks) ---
function spawnVoiceRipple() {
    if (!micButton) return;
    const ring = document.createElement('span');
    ring.className = 'voice-ripple';
    micButton.appendChild(ring);
    ring.addEventListener('animationend', () => ring.remove());
}

function syncSpeakerButton() {
    if (!speakerButton) return;
    speakerButton.classList.toggle('active', !isSpeakerMuted);
    speakerButton.classList.toggle('muted', isSpeakerMuted);
    speakerButton.title = isSpeakerMuted ? 'Unmute avatar voice' : 'Mute avatar voice';
}

function interruptAvatarSpeech(requestBackendInterrupt = false) {
    if (isInterrupting) return;

    isInterrupting = true;
    isSpeaking = false;
    isAwaitingUserIntent = true;
    avatar.setSpeaking(false);
    clearTimeout(interruptVisualTimeout);
    audio.stopPlaybackGracefully(180).catch((err) => {
        console.warn('Graceful playback stop failed:', err);
        audio.stopPlayback();
    });
    interruptVisualTimeout = setTimeout(() => {
        avatar.clearSpeechAnimation();
        interruptVisualTimeout = null;
    }, 180);
    if (requestBackendInterrupt) {
        ws.sendInterrupt();
    }
    setStatus('listening', 'Listening...');
}

function updateLoading(message) {
    if (loadingText) loadingText.textContent = message;
}

function hideLoading() {
    if (loadingScreen) {
        loadingScreen.classList.add('fade-out');
        setTimeout(() => {
            loadingScreen.style.display = 'none';
        }, 600);
    }
}

function setStatus(state, text) {
    if (statusIndicator) {
        statusIndicator.className = 'status-dot ' + state;
    }
    if (statusText) {
        statusText.textContent = text;
    }
}

function showSubtitle(text, autoHide = true) {
    if (!subtitles) return;
    subtitles.textContent = text;
    subtitles.classList.add('visible');

    clearTimeout(subtitles._hideTimeout);
    if (autoHide) {
        subtitles._hideTimeout = setTimeout(() => {
            subtitles.classList.remove('visible');
        }, 8000);
    }
}

// Start the app
init().catch(console.error);
