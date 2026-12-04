#!/usr/bin/env bash
set -euo pipefail

case ${1:-smoke} in
    smoke)
        profile=(--served-model-name splitfill-smoke --max-model-len 12288)
        ;;
    accounting)
        profile=(--served-model-name splitfill-a splitfill-b --max-model-len 1024 --num-gpu-blocks-override 96)
        ;;
    *)
        echo "Usage: bash serving/vllm-gpu.sh [smoke|accounting]" >&2
        exit 2
        ;;
esac

nvidia-smi --list-gpus
image='vllm/vllm-openai:v0.32.0@sha256:befccf0e7e4089aa23926bb6f887a85c0d46c2a99e6de5c5ffdf5cb7957c5b34'
model='Qwen/Qwen2.5-1.5B-Instruct'
revision='989aa7980e4cf806f80c7fef2b1adb7bc71aa306'
events='{"enable_kv_cache_events":true,"publisher":"zmq","endpoint":"tcp://*:5557","topic":"kv"}'

exec docker run --rm --gpus all --ipc=host \
    -p 127.0.0.1:8001:8000 -p 127.0.0.1:5557:5557 \
    -v splitfill-hf-cache:/root/.cache/huggingface \
    "$image" --model "$model" --revision "$revision" "${profile[@]}" \
    --enable-prefix-caching --enable-prompt-tokens-details --block-size 16 \
    --max-num-seqs 1 --kv-events-config "$events"
