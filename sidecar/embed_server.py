import os

# Must run before any NeMo import triggers a download: without this, from_pretrained() caches to
# ~/.cache/torch/NeMo (container-ephemeral), so every deploy/restart re-downloads TitaNet from NGC
# from scratch. Pointing it at the same data dir voiceprints.js already uses (see that file) makes
# the download happen once and survive redeploys wherever that directory actually is persistent.
_cache_root = os.environ.get('RAILWAY_VOLUME_MOUNT_PATH') or os.path.join(os.getcwd(), 'data')
os.environ.setdefault('NEMO_CACHE_DIR', os.path.join(_cache_root, 'nemo_cache'))

import torch
from fastapi import FastAPI, Request, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from nemo.collections.asr.models import EncDecSpeakerLabelModel

SAMPLE_RATE = 16000
MIN_SAMPLES = int(0.3 * SAMPLE_RATE)  # below this, TitaNet's embedding is unreliable

app = FastAPI()
model = EncDecSpeakerLabelModel.from_pretrained("titanet_small")
model.eval()
torch.set_grad_enabled(False)


@app.get("/health")
def health():
    return {"ok": True}


def run_inference(body: bytes):
    pcm = torch.frombuffer(bytearray(body), dtype=torch.int16)
    wav = (pcm.float() / 32768.0).unsqueeze(0)
    length = torch.tensor([wav.shape[1]])
    _, embedding = model.forward(input_signal=wav, input_signal_length=length)
    return embedding[0].tolist()


# Body: raw little-endian Int16 PCM, mono, 16kHz (same format voiceprints.js buffers for
# classification/enrollment). Returns the TitaNet embedding as a plain float list. Ported
# unchanged from mans-best-friend/sidecar/embed_server.py — same model, same protocol.
@app.post("/embed")
async def embed(request: Request):
    body = await request.body()
    if len(body) < MIN_SAMPLES * 2:
        raise HTTPException(status_code=400, detail="not enough audio")

    # model.forward() is synchronous, CPU-bound torch work — running it directly in this
    # async handler would block the entire single-worker event loop for its whole duration,
    # serializing every request (including /health) behind it. Offloading to a thread pool
    # keeps the loop free to accept/respond to other requests concurrently.
    embedding = await run_in_threadpool(run_inference, body)
    return JSONResponse({"embedding": embedding})
