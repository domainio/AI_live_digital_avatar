<div align="center">

# Live Digital Avatar

**Real-time conversational AI avatar powered by the NVIDIA ACE pipeline**

Speak to it. It listens, thinks, responds — and its face moves.

[Live Demo](https://bit.ly/3NFXkcE) · [Architecture](#architecture) · [Quick Start](#quick-start)

---

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/NVIDIA-ACE-76B900?style=for-the-badge&logo=nvidia&logoColor=white">
  <img alt="NVIDIA ACE" src="https://img.shields.io/badge/NVIDIA-ACE-76B900?style=for-the-badge&logo=nvidia&logoColor=white">
</picture>
&nbsp;
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/Pipecat-Pipeline-4B8BBE?style=for-the-badge">
  <img alt="Pipecat" src="https://img.shields.io/badge/Pipecat-Pipeline-4B8BBE?style=for-the-badge">
</picture>
&nbsp;
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/FastAPI-WebSocket-009688?style=for-the-badge&logo=fastapi&logoColor=white">
  <img alt="FastAPI" src="https://img.shields.io/badge/FastAPI-WebSocket-009688?style=for-the-badge&logo=fastapi&logoColor=white">
</picture>
&nbsp;
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/Three.js-3D_Avatar-000000?style=for-the-badge&logo=threedotjs&logoColor=white">
  <img alt="Three.js" src="https://img.shields.io/badge/Three.js-3D_Avatar-000000?style=for-the-badge&logo=threedotjs&logoColor=white">
</picture>

</div>

<br>

## How It Works

A single WebSocket carries voice in, and voice + face animation out. Four NVIDIA cloud services form the intelligence pipeline:

```
                         NVIDIA ACE Pipeline
            ┌──────────────────────────────────────────────┐
            │                                              │
  Voice ──▸ │  🟢 ASR ──▸ 🟢 LLM ──▸ 🟢 TTS ──▸ 🟢 A2F      │ ──▸ Voice + Face
            │  Riva       Nemotron    Riva       Audio2Face│
            │  STT        120B        TTS        3D NIM    │
            │                                              │
            └──────────────────────────────────────────────┘
```

| Step | NVIDIA Service | What It Does | Protocol |
|:--:|:--|:--|:--|
| **1** | **Riva ASR** | Transcribes speech to text | gRPC → NVCF |
| **2** | **Nemotron-3 Super 120B** | Generates conversational response | REST → NIM |
| **3** | **Riva TTS** | Synthesizes speech audio | gRPC → NVCF |
| **4** | **Audio2Face-3D NIM** | Produces 52 ARKit blendshapes + skeleton | gRPC bidirectional → NVCF |

All four services run in NVIDIA's cloud (NVCF). A single API key is all you need.

<br>

## Architecture
### Sequence Diagram

<div align="center">
  <img src="docs/sequence-diagram.svg" alt="Sequence Diagram" width="100%">
</div>

<br>

```
avatar/
├── backend/
│   ├── main.py             FastAPI server — WebSocket + REST endpoints
│   ├── pipeline.py         Pipecat pipeline — ASR → LLM → TTS → A2F
│   ├── config.py           NVIDIA endpoints, models, audio settings
│   └── system_prompt.py    Avatar personality & knowledge base
│
├── frontend/
│   ├── index.html          Interactive avatar interface
│   └── js/
│       ├── app.js          Orchestrator — connection, events, UI
│       ├── avatar.js       Three.js — GLB loader, blendshape animator
│       ├── audio.js        Mic capture + TTS playback (Web Audio API)
│       └── websocket.js    Pipecat frame protocol client
│
└── docs/
    └── sequence-diagram.svg
```

### Endpoints

| Endpoint | Type | Purpose |
|:--|:--|:--|
| `/ws` | WebSocket | Full ACE pipeline — mic audio in, voice + animation out |
| `/chat` | POST | Text-only LLM with streamed audio response (SSE) |
| `/inject` | POST | Push text into active pipeline (bypasses ASR) |
| `/speak` | POST | Isolated TTS — text to PCM audio |

### What the browser receives over WebSocket

| Frame | Format | Content |
|:--|:--|:--|
| TTS audio | Binary (PCM 16-bit 16kHz) | Speech playback |
| Blendshapes | JSON | 52 ARKit weights + timecode |
| Skeleton | JSON | Joint rotations & translations |
| Transcript | JSON | Real-time ASR text |
| Bot text | JSON | LLM response chunks |

<br>

## NVIDIA ACE Stack

> **NVIDIA ACE** (Avatar Cloud Engine) is the platform that unifies speech, language, and animation services for building interactive digital avatars.

This project uses four ACE services, all accessed through NVIDIA Cloud Functions (NVCF):

```
┌─────────────────────────────────────────────────────────────────┐
│  NVIDIA Cloud Functions (grpc.nvcf.nvidia.com)                  │
│                                                                 │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐  ┌────────┐│
│  │  Riva ASR   │  │  NIM LLM    │  │  Riva TTS   │  │ A2F-3D ││
│  │             │  │             │  │             │  │        ││
│  │  Parakeet   │  │  Nemotron-3 │  │  Magpie     │  │ 3 avatar│
│  │  multilang  │  │  Super120B  │  │  EN-US Ray  │  │ models ││
│  │             │  │             │  │             │  │        ││
│  │  gRPC       │  │  REST/HTTP  │  │  gRPC       │  │ gRPC   ││
│  │  streaming  │  │  /v1/chat   │  │  streaming  │  │ bidir  ││
│  └─────────────┘  └─────────────┘  └─────────────┘  └────────┘│
└─────────────────────────────────────────────────────────────────┘
```

**Avatar models** (Audio2Face-3D):

| Model | ID |
|:--|:--|
| James | `9327c39f-a361-4e02-bd72-e11b4c9b7b5e` |
| Claire | `0961a6da-fb9e-4f2e-8491-247e5fd7bf8d` |
| Mark | `8efc55f5-6f00-424e-afe9-26212cd2c630` |

<br>

## Quick Start

### Prerequisites

- [uv](https://docs.astral.sh/uv/) (Python package manager)
- [NVIDIA API Key](https://build.nvidia.com/) with access to Riva, NIM, and Audio2Face-3D

### Setup

```bash
# Clone
git clone https://github.com/ezzohar/avatar.git
cd avatar

# Configure
cp backend/.env.example backend/.env
# Add your NVIDIA_API_KEY to backend/.env

# Install
make install

# Run (backend + frontend)
make run
```

Backend starts on `http://localhost:8000`, frontend on `http://localhost:3000`.

### Deploy

| Component | Platform | Config |
|:--|:--|:--|
| Frontend | Cloudflare Pages | `frontend/wrangler.jsonc` |
| Backend | Render | `render.yaml` |

Set `NVIDIA_API_KEY` as a secret in your deployment platform.

<br>

## Key Features

- **Voice conversation** — speak naturally, hear the avatar respond
- **Text input** — type prompts that inject directly into the pipeline (bypasses ASR)
- **Real-time lip sync** — 52 ARKit blendshapes from Audio2Face-3D NIM
- **Skeleton animation** — joint rotations and translations for body movement
- **Interruption support** — cut the avatar off mid-sentence
- **Fallback lip sync** — energy-based mouth movement if A2F is unavailable
- **Session memory** — maintains conversation history (last 20 turns)
- **Live transcripts** — real-time subtitles from ASR

<br>

## Tech Stack

| Layer | Technology |
|:--|:--|
| **AI Pipeline** | NVIDIA ACE — Riva ASR, Nemotron-3 120B (NIM), Riva TTS, Audio2Face-3D NIM |
| **Orchestration** | [Pipecat](https://github.com/pipecat-ai/pipecat) — frame-based pipeline framework |
| **Backend** | FastAPI, WebSocket, gRPC (NVCF), uvicorn |
| **Frontend** | Three.js (3D rendering), Web Audio API, AudioWorklet |
| **Deploy** | Cloudflare Pages (frontend), Render (backend) |

<br>

## License

MIT
