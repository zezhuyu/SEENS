"""Align existing lyrics to a cached recording using the installed, offline MMS model."""
import json
import re
import subprocess
import sys
from pathlib import Path

import torch
import torchaudio
from uroman import Uroman


def match(audio, lines):
    torch.set_num_threads(4)
    bundle = torchaudio.pipelines.MMS_FA
    if not (Path(torch.hub.get_dir()) / "checkpoints/model.pt").is_file():
        raise RuntimeError("No local alignment model")
    romanizer = Uroman()
    units = []
    for i, text in enumerate(lines):
        if re.fullmatch(r"\s*(?:\[.*?\]|(?:作词|作曲|编曲|制作人|作詞|編曲|混音|演唱|词|曲)[:：].*)\s*", text):
            continue
        for token in re.finditer(r"[\u3400-\u9fff]|[^\W_\u3400-\u9fff]+(?:['’][^\W_\u3400-\u9fff]+)*", text):
            raw = token.group()
            pron = romanizer.romanize_string(raw, lcode="zh" if re.search("[\u3400-\u9fff]", raw) else "en")
            pron = re.sub("[^a-z]", "", pron.lower())
            if pron:
                units.append((i, token.start(), token.end(), pron))
    if not 8 <= len(units) <= 1600:
        return []
    pcm = subprocess.check_output(["ffmpeg", "-v", "error", "-i", audio, "-t", "600",
                                   "-ac", "1", "-ar", str(bundle.sample_rate), "-f", "s16le", "-"])
    wav = torch.frombuffer(bytearray(pcm), dtype=torch.int16).float().div_(32768)
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model = bundle.get_model().eval().to(device)
    # Bound self-attention memory on long songs. Keep surrounding audio at seams.
    step, pad = 24 * bundle.sample_rate, bundle.sample_rate
    emissions = []
    with torch.inference_mode():
        for start in range(0, len(wav), step):
            left = max(0, start-pad)
            chunk = wav[left:start+step+pad]
            emission, _ = model(chunk.unsqueeze(0).to(device))
            frames = emission[0].cpu()
            a = round((start-left)*len(frames)/len(chunk))
            b = round((start+step-left)*len(frames)/len(chunk))
            emissions.append(frames[a:b])
    frames = torch.cat(emissions)
    scale = len(wav) / bundle.sample_rate / len(frames)
    tokens = bundle.get_tokenizer()([u[3] for u in units])
    spans = bundle.get_aligner()(frames, tokens)
    rows = [[] for _ in lines]
    for (i, start, end, _), group in zip(units, spans):
        if group:
            rows[i].append([start, end, round(group[0].start*scale, 3), round(group[-1].end*scale, 3),
                            round(sum(t.score for t in group)/len(group), 3)])
    return rows


if __name__ == "__main__":
    print(json.dumps(match(sys.argv[1], json.load(sys.stdin)), allow_nan=False))
