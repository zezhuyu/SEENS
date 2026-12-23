"""Emit only local timing evidence. No model downloads or transcription services."""
import json
import sys
from pathlib import Path


def transcribe(audio):
    try:
        import mlx_whisper
    except ImportError:
        from faster_whisper import WhisperModel

        model = WhisperModel("large-v3", local_files_only=True, device="cpu",
                             cpu_threads=4, compute_type="int8")
        segments, _ = model.transcribe(audio, beam_size=1, word_timestamps=True,
                                       temperature=0.0, condition_on_previous_text=False)
        for s in segments:
            yield s.start, s.text, [(w.start, w.end, w.word) for w in s.words or []]
        return

    cache = Path.home() / ".cache/huggingface/hub/models--mlx-community--whisper-large-v3-turbo/snapshots"
    model = next(p.parent for p in cache.glob("*/weights.safetensors") if p.is_file())
    result = mlx_whisper.transcribe(audio, path_or_hf_repo=str(model), verbose=None,
                                    word_timestamps=True, temperature=0.0,
                                    condition_on_previous_text=False)
    for s in result["segments"]:
        yield s["start"], s["text"], [(w["start"], w["end"], w["word"]) for w in s.get("words", [])]


if __name__ == "__main__":
    rows = [{"time": float(start), "text": text.strip(),
             "words": [{"time": float(t), "end": float(end), "text": word} for t, end, word in words]}
            for start, text, words in transcribe(sys.argv[1]) if text.strip()]
    print(json.dumps(rows, allow_nan=False))
