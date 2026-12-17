"""Install multilingual Whisper weights. The bot itself always works offline."""
from pathlib import Path
import sys
import os

root = Path(os.environ.get("CTB_VOICE_DIR") or Path(__file__).resolve().parents[1] / ".voice")
sys.path.insert(0, str(root / "python"))
os.environ["HF_HUB_DISABLE_XET"] = "1"
from huggingface_hub import snapshot_download

snapshot_download(
    "Systran/faster-whisper-base", local_dir=root / "model",
    allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"],
)
