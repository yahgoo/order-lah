# order-lah B5 GPU worker — MERaLiON OmniVoice Hokkien TTS server.
#
# STATUS OF THIS FILE (read before trusting anything below):
#   * This is a NEW file authored from the VERIFIED runtime contract observed
#     in a real Nosana container run today. It was NEVER executed, NEVER
#     imported, NEVER hash-proven and NEVER tested in this repository. The TS
#     side only treats its text as an opaque string placed into a deployment
#     command heredoc (src/nosana/workerSpec.ts).
#   * UNVERIFIED / TODO(LIVE-BLOCKER): exact omnivoice API surface beyond the
#     observed calls, first-run model download behaviour and cache sizing,
#     CUDA availability on the assigned device, memory footprint, whether the
#     platform restarts the container on exit, and the real latency of load +
#     first synthesis. None of that is proven offline.
#
# Verified shape this file must satisfy:
#   * FastAPI app, port 8000 (deployment `expose: 8000`).
#   * OmniVoice.from_pretrained("MERaLiON/MERaLiON-OmniVoice-Hokkien-TTS",
#     device_map="cuda:0", dtype=torch.float16) loaded in a BACKGROUND THREAD.
#   * GET /ready  -> 200 once loaded, 503 until then.
#   * POST /tts   -> requires "Authorization: Bearer <TTS_TOKEN env>";
#                    401 on a bad token, 400 on empty text, 503 if not ready;
#                    calls model.generate(text=text, language="nan") with NO
#                    instruct and NO reference audio; returns audio/wav encoded
#                    by soundfile at model.sampling_rate (fallback 24000).

import os
import threading

import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

MODEL_ID = "MERaLiON/MERaLiON-OmniVoice-Hokkien-TTS"
HOKKIEN_LANGUAGE = "nan"
FALLBACK_SAMPLING_RATE = 24000

app = FastAPI(title="orderlah-hokkien-tts")

_model = None
_load_error = None
_lock = threading.Lock()


def _load_model():
    """Loaded off the request thread so /ready can answer immediately."""
    global _model, _load_error
    try:
        from omnivoice import OmniVoice  # import name per the verified run

        _model = OmniVoice.from_pretrained(
            MODEL_ID,
            device_map="cuda:0",
            dtype=torch.float16,
        )
    except Exception as exc:  # keep the reason for /ready, never a token
        _load_error = f"{type(exc).__name__}: {exc}"


threading.Thread(target=_load_model, daemon=True).start()


class TtsRequest(BaseModel):
    text: str


def _token_ok(authorization):
    expected = os.environ.get("TTS_TOKEN", "")
    if not expected:
        # Fail closed: without a configured token the worker serves nothing.
        return False
    return authorization == f"Bearer {expected}"


@app.get("/ready")
def ready():
    if _model is not None:
        return {"ready": True}
    if _load_error is not None:
        raise HTTPException(status_code=503, detail="model load failed")
    raise HTTPException(status_code=503, detail="model loading")


@app.post("/tts")
def tts(req: TtsRequest, authorization: str = Header(default="")):
    if not _token_ok(authorization):
        raise HTTPException(status_code=401, detail="invalid token")
    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="empty text")
    if _model is None:
        raise HTTPException(status_code=503, detail="not ready")

    with _lock:
        # Verified call shape: text + language only.
        audio = _model.generate(text=text, language=HOKKIEN_LANGUAGE)

    samples = np.asarray(audio, dtype=np.float32).reshape(-1)
    rate = int(getattr(_model, "sampling_rate", FALLBACK_SAMPLING_RATE) or FALLBACK_SAMPLING_RATE)

    import io

    buffer = io.BytesIO()
    sf.write(buffer, samples, rate, format="WAV", subtype="PCM_16")
    return Response(content=buffer.getvalue(), media_type="audio/wav")
