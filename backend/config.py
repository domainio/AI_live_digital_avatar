import os
from dotenv import load_dotenv

load_dotenv()

NVIDIA_API_KEY = os.getenv("NVIDIA_API_KEY", "nvapi-placeholder")

# NVIDIA NIM Cloud endpoints
NVCF_GRPC_TARGET = "grpc.nvcf.nvidia.com:443"
NIM_LLM_BASE_URL = "https://integrate.api.nvidia.com/v1"

# Models
LLM_MODEL = "nvidia/nemotron-3-super-120b-a12b"
TTS_VOICE = "Magpie-Multilingual.EN-US.Ray"

# Audio2Face-3D cloud function IDs (NVCF)
A2F_FUNCTION_IDS = {
    "james": "9327c39f-a361-4e02-bd72-e11b4c9b7b5e",
    "claire": "0961a6da-fb9e-4f2e-8491-247e5fd7bf8d",
    "mark": "8efc55f5-6f00-424e-afe9-26212cd2c630",
}
A2F_MODEL = "james"  # Default avatar model

# Audio settings
AUDIO_SAMPLE_RATE = 16000
AUDIO_CHANNELS = 1

# LLM settings
LLM_TEMPERATURE = 1.0
LLM_TOP_P = 0.95
LLM_MAX_TOKENS = 300

# Server settings
HOST = os.getenv("HOST", "0.0.0.0")
PORT = int(os.getenv("PORT", "8000"))
