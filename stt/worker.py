#!/usr/bin/env python
"""Persistent speech-to-text worker.

Loads a faster-whisper model once, then transcribes audio files whose paths arrive on stdin
(one per line), writing the single-line transcript to stdout. Kept alive by the control
server so the model stays warm between push-to-talk utterances.
"""
import os
import sys

from faster_whisper import WhisperModel

MODEL = os.environ.get("STT_MODEL", "medium")  # small | medium | large-v3 (large-v3 int8 hangs on CPU here)
LANG = os.environ.get("STT_LANG", "pt")
# biases the decoder toward the domain vocabulary; improves recognition of the command words
INITIAL_PROMPT = os.environ.get(
    "STT_PROMPT",
    "Comandos: aprovar, reprovar, proxima sessao, anterior, interromper, continuar, "
    "compactar, modelo. Contexto: Claude Code, terminal, sessao, agente, commit, deploy.",
)


def log(msg: str) -> None:
    sys.stderr.write(f"[stt] {msg}\n")
    sys.stderr.flush()


def main() -> None:
    log(f"loading model={MODEL} lang={LANG} (cpu int8)...")
    model = WhisperModel(MODEL, device="cpu", compute_type="int8")
    sys.stdout.write("READY\n")
    sys.stdout.flush()
    log("ready")
    for line in sys.stdin:
        path = line.strip()
        if not path:
            continue
        text = ""
        try:
            # anti-hallucination: VAD gate + no_speech/logprob thresholds so silence or noise
            # returns empty instead of confident made-up text; no context carry-over.
            segments, _info = model.transcribe(
                path,
                language=LANG,
                beam_size=5,
                temperature=0.0,
                condition_on_previous_text=False,
                no_speech_threshold=0.6,
                log_prob_threshold=-1.0,
                compression_ratio_threshold=2.4,
                initial_prompt=INITIAL_PROMPT,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 500},
            )
            text = "".join(seg.text for seg in segments).strip()
        except Exception as exc:  # noqa: BLE001 - report and keep serving
            log(f"transcribe error: {exc}")
        sys.stdout.write(text.replace("\n", " ") + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
