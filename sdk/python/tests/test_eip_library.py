"""serving/eip_library.py, offline: specs become canonical section pools."""

import importlib.util
from pathlib import Path

from splitfill import pool_id

ROOT = Path(__file__).resolve().parents[3]
SPEC = importlib.util.spec_from_file_location(
    "eip_library", ROOT / "serving/eip_library.py"
)
library = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(library)

EIP = """---
eip: 9999
title: Example Upgrade
description: A test spec
status: Review
type: Standards Track
---

## Abstract

Short summary.

## Specification

Intro to the rules.

### Constants

```python
# not a heading
LIMIT = 1
```

### Behavior

{behavior}

## Security Considerations

Be careful.

## Copyright

Copyright and related rights waived via CC0.
"""


def spec(behavior: str = "Do the thing.", version: str | None = None):
    return library.parse_spec(EIP.format(behavior=behavior), "EIP", version)


def test_front_matter_and_moved_stubs():
    parsed = spec(version="abc123")
    assert (parsed.number, parsed.title, parsed.status) == (
        9999,
        "Example Upgrade",
        "Review",
    )
    assert parsed.body.startswith("## Abstract")
    moved = library.parse_spec("---\neip: 20\nstatus: Moved\n---\n\nMoved.", "EIP")
    assert (moved.title, moved.status) == ("EIP-20", "Moved")


def test_sections_are_canonical_pools_with_their_metadata():
    entries = library.entries(spec(version="abc123"), "splitfill-a")
    sections = [entry.library["section"] for entry in entries]
    assert [entry.library["position"] for entry in entries] == [0, 1, 2]
    assert sections == ["Abstract", "Specification", "Security Considerations"]
    first = entries[0]
    assert first.document.startswith(
        "EIP-9999: Example Upgrade\nSection: Abstract\n"
        "Source: https://eips.ethereum.org/EIPS/eip-9999\n\n## Abstract"
    )
    assert first.pool_id == pool_id("splitfill-a", first.document)
    assert first.library == {
        "collection": "EIP",
        "number": 9999,
        "title": "Example Upgrade",
        "section": "Abstract",
        "slug": "abstract",
        "source": "https://eips.ethereum.org/EIPS/eip-9999",
        "position": 0,
        "status": "Review",
        "version": "abc123",
    }
    # The code comment stays inside its section, and Copyright gets no pool.
    assert "# not a heading" in entries[1].document
    assert all("CC0" not in entry.document for entry in entries)


def test_an_edit_changes_only_the_edited_section():
    before = library.entries(spec("Do the thing."), "splitfill-a")
    after = library.entries(spec("Do the other thing."), "splitfill-a")
    changed = [a.pool_id != b.pool_id for a, b in zip(before, after)]
    assert changed == [False, True, False]


def test_a_long_section_splits_deeper_packs_and_fits_the_budget():
    behavior = "\n\n".join(f"Rule {i}: " + "word " * 60 for i in range(40))
    entries = library.entries(spec(behavior), "splitfill-a", budget=4096)
    assert all(len(entry.document.encode()) <= 4096 for entry in entries)
    names = [entry.library["section"] for entry in entries]
    # Constants is small, so it packs with the specification's intro.
    assert names[1] == "Specification › Constants"
    assert any(name.startswith("Specification › Behavior (part 1 of") for name in names)
    slugs = [entry.library["slug"] for entry in entries]
    assert len(set(slugs)) == len(slugs)


def test_one_huge_paragraph_is_cut_to_fit():
    parts = library.chunk("x" * 10_000, 3000)
    assert len(parts) == 4 and all(len(part) <= 3000 for part in parts)
    assert "".join(parts) == "x" * 10_000


def test_load_filters_by_number_and_status(tmp_path):
    folder = tmp_path / "EIPS"
    folder.mkdir()
    (folder / "eip-9999.md").write_text(EIP.format(behavior="x"))
    (folder / "eip-20.md").write_text("---\neip: 20\nstatus: Moved\n---\n\nMoved.")
    (folder / "eip-1.md").write_text(EIP.replace("9999", "1").format(behavior="x"))
    statuses = set(library.DEFAULT_STATUSES)
    assert [s.number for s in library.load(tmp_path, "EIP", None, statuses)] == [
        1,
        9999,
    ]
    assert [s.number for s in library.load(tmp_path, "EIP", {9999}, statuses)] == [9999]
    assert library.load(tmp_path, "EIP", None, {"Final"}) == []
