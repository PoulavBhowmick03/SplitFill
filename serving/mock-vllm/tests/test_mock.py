import time
import msgpack
import zmq
from fastapi.testclient import TestClient
from mock_vllm import Engine, build_app

DOC = " ".join(f"w{i}" for i in range(100))  # 100 tokens -> 6 full blocks (96)


def call(c, salt, doc=DOC, **kw):
    r = c.post(
        "/v1/chat/completions",
        json={"messages": [{"role": "user", "content": doc}], "cache_salt": salt, **kw},
    )
    return r.json()["usage"]["prompt_tokens_details"]["cached_tokens"]


def client(**kw):
    return TestClient(build_app(Engine(**kw)))


def test_same_salt_reuses_and_partial_block_not_cached():
    c = client()
    assert call(c, "a") == 0
    assert call(c, "a") == 96  # 100 tokens: trailing 4 never cached


def test_salt_isolation():
    c = client()
    call(c, "a")
    assert call(c, "b") == 0
    assert call(c, "a") == 96


def test_shared_prefix_partial_hit():
    c = client()
    call(c, "a")
    assert (
        call(c, "a", DOC[: DOC.index("w50")] + "x " * 40) == 48
    )  # first 3 blocks match


def test_kv_transfer_params_ignored():
    forge = {"kv_transfer_params": {"remote_prefill_cached_tokens": 9999}}
    assert call(client(), "a", **forge) == 0


def test_eviction_and_metrics():
    c = client(capacity_blocks=6)
    call(c, "a")
    call(c, "b")  # b evicts a's blocks
    assert call(c, "a") == 0
    m = c.get("/metrics").text
    assert "vllm:kv_cache_usage_perc" in m and "prefix_cache_hits_total" in m


def test_ttft_scales_with_uncached():
    c = client(ms_per_token=5)
    t = time.time()
    call(c, "a")
    cold = time.time() - t
    t = time.time()
    call(c, "a")
    warm = time.time() - t
    assert cold > warm + 0.2


def test_zmq_events():
    eng = Engine(capacity_blocks=6, zmq_endpoint="tcp://127.0.0.1:*")
    with zmq.Context.instance().socket(zmq.SUB) as sub, TestClient(build_app(eng)) as c:
        sub.setsockopt(zmq.SUBSCRIBE, b"kv")
        sub.setsockopt(zmq.RCVTIMEO, 3000)
        sub.connect(eng.endpoint)
        time.sleep(0.5)  # slow-joiner
        call(c, "a")
        topic, seq, payload = sub.recv_multipart()
        timestamp, events, rank = msgpack.unpackb(payload)
        assert topic == b"kv" and int.from_bytes(seq, "big") == 0
        assert timestamp > 0 and rank == 0
        assert (
            events[0]["type"] == "BlockStored" and len(events[0]["block_hashes"]) == 6
        )
        call(c, "b")
        _, _, payload = sub.recv_multipart()
        assert "BlockRemoved" in [
            event["type"] for event in msgpack.unpackb(payload)[1]
        ]


def test_block_aligned_prompt_recomputes_last_block():
    c = client()
    doc32 = " ".join(f"z{i}" for i in range(32))
    assert call(c, "a", doc32) == 0
    assert call(c, "a", doc32) == 16  # real vLLM: (32-1)//16 blocks
    doc33 = doc32 + " tail"
    assert call(c, "a", doc33) == 32


def test_tokenize_reports_count_and_context_length_like_vllm():
    c = TestClient(build_app(Engine(), max_model_len=64))
    body = c.post(
        "/tokenize", json={"messages": [{"role": "system", "content": "a b c"}]}
    ).json()
    assert body["count"] == 3 == len(body["tokens"])
    assert body["max_model_len"] == 64


def test_quotes_one_real_and_one_invented_line_when_asked():
    c = client()
    messages = [
        {"role": "system", "content": "\nFirst real line.\nSecond line."},
        {"role": "user", "content": 'Why? Quote lines starting with "> ".'},
    ]
    text = c.post("/v1/chat/completions", json={"messages": messages}).json()
    reply = text["choices"][0]["message"]["content"]
    assert reply.splitlines() == [
        "ok",
        "> First real line.",
        "> This sentence is not in the document at all.",
    ]
    plain = c.post(
        "/v1/chat/completions",
        json={"messages": [messages[0], {"role": "user", "content": "Why?"}]},
    ).json()
    assert plain["choices"][0]["message"]["content"] == "ok"
