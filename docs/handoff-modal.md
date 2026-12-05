# Handoff: run the inference engine on Modal

For Ishita. You own the choice of inference host. This is everything needed to put the SplitFill vLLM engine on Modal, check it, and hand the URL back. It takes about 30 minutes, most of it waiting for the first model download.

## Why Modal

The gateway needs an OpenAI-compatible vLLM endpoint that stays warm. The prefix cache lives in one replica, so two replicas would mean two empty caches. Modal credits cover serverless GPUs, so we can run the same pinned engine as `serving/vllm-gpu.sh`, with every flag under our control. Per-token APIs (OpenRouter, Nebius, Mistral, OpenAI) cannot hold a cache for us, so they are not an option.

## What already exists

- `serving/modal_vllm.py`: the Modal app. Same image digest (`vllm/vllm-openai:v0.32.0`), same model (Qwen2.5 1.5B Instruct at a fixed revision), prefix caching and prompt token details on. Served as `splitfill-a` and `splitfill-b`. One warm replica (`min_containers=1`, `max_containers=1`).
- Gateway support for a bearer key: the gateway sends `Authorization: Bearer $VLLM_API_KEY` to the inference host only, never to the facilitator or RPC. A test covers that.
- `bench/hosted_probe.py`: a check you can run against the live URL. It needs no KV event stream.
- The Fly app `splitfill-market-api` with its volume and secrets staged. Only `VLLM_URL` is missing.

## What is not done

- The Modal app was deployed on 2026-12-05 on an L4. All three probe checks passed. Two fixes were needed: a `python` symlink in the image, and `serving/vllm_auth.py`, because `--api-key` alone left `/invocations` open without a key.
- A new API key was generated for this deploy, so the staged Fly `VLLM_API_KEY` must be replaced. `VLLM_URL` is still unset.
- No latency or accounting benchmark has run on CUDA. The Metal numbers in the README are from an Apple M4 Pro.

## Steps

1. Install uv if you do not have it. You need a Modal account with credits.
2. Log in: `uvx modal setup`
3. Get the API key from Poulav, out of band (a password manager or a direct message, not git and not a shared doc). It is a 64 character hex string. It is already staged on Fly as `VLLM_API_KEY`, so using the same value saves a step. If you would rather make your own, run `openssl rand -hex 32` and tell Poulav to run `fly secrets set -a splitfill-market-api VLLM_API_KEY=<new key>`.
4. Create the Modal secret: `uvx modal secret create splitfill-vllm VLLM_API_KEY=<the key>`
5. Deploy, from the repo root: `just modal-deploy`. The first run builds the image and downloads the model. The app waits up to 15 minutes for the server to start. Modal prints the endpoint URL when it is done.
6. Check it: `VLLM_API_KEY=<the key> uv run --no-project python bench/hosted_probe.py --url <the URL>`

   You want three PASS lines: the alias `splitfill-a` is served, a repeat read has more `cached_tokens` than the first, and a different cache salt does not hit the cache. The same checks as spike S-01 in `PLAN.md`.
7. Hand back the **URL only**. Never paste the key in chat. Poulav runs `fly secrets set -a splitfill-market-api VLLM_URL=<the URL>`, then says "deploy".
8. When the demo and judging are over: `just modal-stop`.

## If something goes wrong

| What you see | Likely cause and next step |
|---|---|
| The deploy fails while building the image | The vLLM image may need different settings on Modal. Modal's own vLLM example installs vLLM with `uv_pip_install` on a CUDA base image. Try that in `serving/modal_vllm.py` with `vllm==0.32.0`. |
| `HTTP 401` from the probe | The key you pass differs from the one in the Modal secret. Recreate the secret with the right value. |
| The server never becomes ready | Read `uvx modal app logs splitfill-vllm`. The model download or GPU memory is the usual cause. Try `SPLITFILL_MODAL_GPU=A10G` before `just modal-deploy`. |
| `no prompt_tokens_details.cached_tokens` | vLLM started without `--enable-prompt-tokens-details`. Check the flags in `serving/modal_vllm.py`. |
| The probe says the repeat read did not hit the cache | A second replica may have served it. Check that `max_containers=1` took effect in the Modal dashboard. |

## Limits to know about

- **No KV events.** Modal does not expose the vLLM ZMQ event port, so the gateway runs without `VLLM_KV_EVENTS`. The ledger stays the source of truth for cache hits (decision D1 in `PLAN.md`). Rent needs the events, so keep rent off.
- **A GPU stays on until you stop it.** `min_containers=1` keeps one warm so the cache survives between demo reads. I did not check the hourly price. Run `just modal-stop` when you are done.
- **The endpoint is public.** The bearer key is the only gate. Treat it like a password. To rotate it, recreate the Modal secret, redeploy, and update the Fly secret.
- **Model.** The 1.5B model matches the accounting profile you already ran, so numbers stay comparable. Change `MODEL` and `REVISION` in `serving/modal_vllm.py` if you want a bigger one, and keep the revision pinned.

## Where it connects

`docs/deploy.md` ("Inference on Modal") has the same steps from the gateway's side. Task E-08 in `PLAN.md` tracks the live deployment.
