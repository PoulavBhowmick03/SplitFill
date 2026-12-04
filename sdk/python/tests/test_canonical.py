import json
from pathlib import Path

from splitfill import canonical_messages, pool_id

FIXTURES = Path(__file__).resolve().parents[3] / "fixtures" / "canonicalization"


def test_pool_ids_match_gateway_vectors() -> None:
    vectors = json.loads((FIXTURES / "pool-ids.json").read_text())
    for vector in vectors:
        document = (
            (FIXTURES / vector["document_file"]).read_bytes().decode()
            if "document_file" in vector
            else vector["document"]
        )
        assert pool_id(vector["model"], document) == vector["expected"]


def test_canonical_messages_exclude_question_from_identity() -> None:
    document = "\u2002First line\r\nSecond line\t"
    messages = canonical_messages(document, "  What changed? ")
    assert messages == [
        {"role": "system", "content": "First line\r\nSecond line"},
        {"role": "user", "content": "  What changed? "},
    ]
    assert pool_id("mock", document) == pool_id("mock", messages[0]["content"])
    assert pool_id("mock", document) != pool_id("other-model", document)
