"""Read one recording from stdin and emit its UTF-8 transcript. No network access."""
from pathlib import Path
import io
import os
import sys

root = Path(os.environ.get("CTB_VOICE_DIR") or Path(__file__).resolve().parents[1] / ".voice")
sys.path.insert(0, str(root / "python"))
os.environ["HF_HUB_OFFLINE"] = "1"

import av
import numpy as np
from faster_whisper import WhisperModel


def decode(raw):
    # Decode in memory. Do not follow playlists or open other files or URLs.
    samples = []
    size = 0
    with av.open(io.BytesIO(raw), options={"protocol_whitelist": "none"}) as source:
        formats = set(source.format.name.split(","))
        if not formats.intersection({"ogg", "wav", "mp3", "mp4", "flac", "aac", "webm"}):
            raise ValueError("Unsupported recording format")
        resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
        for frame in source.decode(audio=0):
            frame.pts = None
            for converted in resampler.resample(frame):
                size += converted.samples
                if size > 16000 * 600:
                    raise ValueError("Recording exceeds 10 minutes")
                samples.append(converted.to_ndarray().reshape(-1))
        samples.extend(f.to_ndarray().reshape(-1) for f in resampler.resample(None))
    return np.concatenate(samples).astype(np.float32) / 32768.0


def main():
    audio = decode(sys.stdin.buffer.read(20 * 1024 * 1024 + 1))
    model = WhisperModel(str(root / "model"), device="cpu", compute_type="int8",
                         cpu_threads=4, local_files_only=True)
    segments, _ = model.transcribe(audio, beam_size=3, vad_filter=True,
                                   condition_on_previous_text=False)
    text = " ".join(segment.text.strip() for segment in segments).strip()
    if not text:
        raise ValueError("No speech detected")
    sys.stdout.buffer.write(text.encode("utf-8"))


if __name__ == "__main__":
    main()
