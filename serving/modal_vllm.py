"""Run the SplitFill vLLM engine on Modal.

Same engine and model as serving/vllm-gpu.sh: the pinned vLLM image, Qwen2.5 1.5B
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

# Pinned like serving/vllm-gpu.sh.
IMAGE = (
    "vllm/vllm-openai:v0.32.0"
    "@sha256:befccf0e7e4089aa23926bb6f887a85c0d46c2a99e6de5c5ffdf5cb7957c5b34"
)
MODEL = "Qwen/Qwen2.5-1.5B-Instruct"
REVISION = "989aa7980e4cf806f80c7fef2b1adb7bc71aa306"
# The gateway pool names its model by one of these aliases.
SERVED_NAMES = ["splitfill-a", "splitfill-b"]
GPU = os.environ.get("SPLITFILL_MODAL_GPU", "L4")
PORT = 8000
MINUTES = 60

app = modal.App("splitfill-vllm")
# The vLLM image installs Python as python3 only. Modal looks for `python`.
image = (
    modal.Image.from_registry(IMAGE)
    .entrypoint([])
    .run_commands('ln -sf "$(command -v python3)" /usr/local/bin/python')
    .add_local_file(
        Path(__file__).with_name("vllm_auth.py"), "/opt/splitfill/vllm_auth.py"
    )
)
hf_cache = modal.Volume.from_name("splitfill-hf-cache", create_if_missing=True)


@app.server(
    image=image,
    gpu=GPU,
    # One warm replica. More would split the prefix cache.
    min_containers=1,
    max_containers=1,
    scaledown_window=20 * MINUTES,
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
