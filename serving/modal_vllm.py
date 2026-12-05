"""Run the SplitFill vLLM engine on Modal.

Same engine version and model as serving/vllm-gpu.sh: vLLM 0.32.0, Qwen2.5 1.5B
at a fixed revision, prefix caching and prompt token details on. The gateway
needs one replica that stays warm, because the prefix cache lives in that
replica. A second replica would hold a second, empty cache.

Setup (one time, from a terminal):
    uvx modal setup
    uvx modal secret create splitfill-vllm VLLM_API_KEY="$(cat ~/.splitfill/vllm-api-key)"

Deploy and stop:
    uvx modal deploy serving/modal_vllm.py
    uvx modal app stop splitfill-vllm        # when the demo is over

Modal prints the URL. Give the gateway `VLLM_URL=<that URL>` and the same key as
`VLLM_API_KEY`. KV cache events are not exposed here, so run the gateway without
`VLLM_KV_EVENTS`. The ledger stays the source of truth for cache hits.
"""

import os
import subprocess
from pathlib import Path

import modal

# The same engine version as serving/vllm-gpu.sh. Modal could not find a Python in the
# stock vllm/vllm-openai image, so vLLM is installed from PyPI onto a CUDA base, as
# Modal's own vLLM example does.
VLLM_VERSION = "0.32.0"
CUDA_BASE = "nvidia/cuda:12.9.0-devel-ubuntu22.04"
MODEL = "Qwen/Qwen2.5-1.5B-Instruct"
REVISION = "989aa7980e4cf806f80c7fef2b1adb7bc71aa306"
# The gateway pool names its model by one of these aliases.
SERVED_NAMES = ["splitfill-a", "splitfill-b"]
GPU = os.environ.get("SPLITFILL_MODAL_GPU", "L4")
# Cheapest by default: no warm replica, and a short idle window. The first read after an
# idle stretch waits for a cold start (about 4 minutes) and the prefix cache is lost.
# Set SPLITFILL_MODAL_MIN=1 for a demo or judging window, then back to 0.
MIN_CONTAINERS = int(os.environ.get("SPLITFILL_MODAL_MIN", "0"))
SCALEDOWN_SECONDS = int(os.environ.get("SPLITFILL_MODAL_SCALEDOWN", "300"))
PORT = 8000
MINUTES = 60

app = modal.App("splitfill-vllm")
# Local files go last: Modal adds them on top of the built image at start.
image = (
    modal.Image.from_registry(CUDA_BASE, add_python="3.12")
    .entrypoint([])
    .uv_pip_install(f"vllm=={VLLM_VERSION}")
    .env({"HF_XET_HIGH_PERFORMANCE": "1"})  # faster model downloads
    .add_local_file(
        Path(__file__).with_name("vllm_auth.py"), "/opt/splitfill/vllm_auth.py"
    )
)
hf_cache = modal.Volume.from_name("splitfill-hf-cache", create_if_missing=True)


@app.server(
    image=image,
    gpu=GPU,
    # One warm replica. More would split the prefix cache. A warm GPU bills all the
    # time it runs, so set SPLITFILL_MODAL_MIN=0 outside the demo window. The cache
    # is lost whenever the container stops, and the first read then waits for a cold start.
    min_containers=MIN_CONTAINERS,
    max_containers=1,
    scaledown_window=SCALEDOWN_SECONDS,
    startup_timeout=15 * MINUTES,
    volumes={"/root/.cache/huggingface": hf_cache},
    secrets=[modal.Secret.from_name("splitfill-vllm")],
    port=PORT,
    # The endpoint is public. vLLM itself requires the bearer key from the secret.
    unauthenticated=True,
    target_concurrency=32,
)
class Server:
    @modal.enter()
    def start(self) -> None:
        command = [
            "vllm",
            "serve",
            MODEL,
            "--revision",
            REVISION,
            "--served-model-name",
            *SERVED_NAMES,
            "--host",
            "0.0.0.0",
            "--port",
            str(PORT),
            "--max-model-len",
            "12288",
            "--enable-prefix-caching",
            "--enable-prompt-tokens-details",
            "--scheduling-policy",
            "priority",
            "--block-size",
            "16",
            "--api-key",
            os.environ["VLLM_API_KEY"],
            # --api-key leaves some routes open, /invocations among them.
            "--middleware",
            "vllm_auth.RequireKey",
        ]
        subprocess.Popen(command, env={**os.environ, "PYTHONPATH": "/opt/splitfill"})
