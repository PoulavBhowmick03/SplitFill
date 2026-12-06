"""Publish EIPs and ERCs as a library of section pools the operator owns.

Each spec is split at its main headings into canonical section documents, so readers
of EIP-7702's Specification all land on one pool. A section over the byte budget is
split one heading level deeper, then by paragraphs. A pool's ID comes from its exact
text, so an edited spec gets new pools only for the sections that changed.

Reads local checkouts of https://github.com/ethereum/EIPs and
https://github.com/ethereum/ERCs. It never fetches anything. Both repositories are CC0.

    # Show what would be published:
    python -m serving.eip_library --eips ../EIPs --ercs ../ERCs --numbers 7702,20
    # Publish it (operator key, Anvil or Base Sepolia only):
    python -m serving.eip_library --eips ../EIPs --numbers 7702 --model splitfill-a --publish
"""

import argparse
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from eth_hash.auto import keccak
from splitfill import canonical_document, pool_id

DEFAULT_BUDGET = 16 * 1024
DEFAULT_STATUSES = ("Draft", "Review", "Last Call", "Final", "Living")
HEADING = re.compile(r"^(#{1,6})[ \t]+(.+?)[ \t#]*$")
FENCE = re.compile(r"^\s*(```|~~~)")
COLLECTIONS = {
    # collection: (folder in its repository, file prefix, canonical page)
    "EIP": ("EIPS", "eip", "https://eips.ethereum.org/EIPS/eip-{number}"),
    "ERC": ("ERCS", "erc", "https://ercs.ethereum.org/ERCS/erc-{number}"),
}


@dataclass(frozen=True)
class Spec:
    collection: str
    number: int
    title: str
    status: str | None
    body: str
    version: str | None


@dataclass(frozen=True)
class Entry:
    """One section pool. `library` is what the gateway stores and shows."""

    document: str
    content_hash: str
    pool_id: str
    library: dict


def parse_spec(text: str, collection: str, version: str | None = None) -> Spec:
    text = text.replace("\r\n", "\n")
    if not text.startswith("---\n"):
        raise ValueError("no front matter")
    end = text.index("\n---", 4)
    front: dict[str, str] = {}
    for line in text[4:end].splitlines():
        key, _, value = line.partition(":")
        if value:
            front[key.strip().lower()] = value.strip().strip('"')
    return Spec(
        collection=collection,
        number=int(front["eip"]),
        title=front.get("title") or f"{collection}-{front['eip']}",
        status=front.get("status"),
        body=text[end + 4 :].lstrip("-").strip("\n"),
        version=version,
    )


def headings(lines: list[str]) -> list[tuple[int, int, str]]:
    """(line, level, title) for each heading outside fenced code."""
    found, fenced = [], False
    for index, line in enumerate(lines):
        if FENCE.match(line):
            fenced = not fenced
            continue
        match = None if fenced else HEADING.match(line)
        if match:
            found.append((index, len(match[1]), match[2].strip()))
    return found


def main_level(text: str, below: int = 0) -> int | None:
    """The heading level `split_sections` cuts at."""
    found = [level for _, level, _ in headings(text.split("\n")) if level > below]
    need = 1 if below else 2
    return next((lv for lv in sorted(set(found)) if found.count(lv) >= need), None)


def split_sections(text: str, below: int = 0) -> list[tuple[str, str]]:
    """Split at the shallowest heading level deeper than `below` that appears twice
    (once when `below` is set, since a section may have one subsection). Same rule as
    the dashboard's splitSections. Text before the first heading is `Opening`."""
    lines = text.split("\n")
    found = [item for item in headings(lines) if item[1] > below]
    level = main_level(text, below)
    if level is None:
        return [("", text.strip())] if text.strip() else []
    starts = [h for h in found if h[1] == level]
    sections = []
    opening = "\n".join(lines[: starts[0][0]]).strip()
    if opening:
        sections.append(("Opening" if not below else "", opening))
    for index, (line, _, title) in enumerate(starts):
        stop = starts[index + 1][0] if index + 1 < len(starts) else len(lines)
        body = "\n".join(lines[line:stop]).strip()
        if body:
            sections.append((title, body))
    return sections


def paragraphs(text: str) -> list[str]:
    """Blank-line separated blocks, never splitting a fenced code block."""
    blocks, current, fenced = [], [], False
    for line in text.split("\n"):
        if FENCE.match(line):
            fenced = not fenced
        if not line.strip() and not fenced:
            if current:
                blocks.append("\n".join(current))
                current = []
        else:
            current.append(line)
    if current:
        blocks.append("\n".join(current))
    return blocks


def chunk(text: str, budget: int) -> list[str]:
    """Group paragraphs into parts of at most `budget` bytes. A single paragraph over
    the budget is cut at a line, so every part fits."""
    parts, current = [], ""
    for block in paragraphs(text):
        pieces = [block]
        if len(block.encode()) > budget:
            pieces, line_part = [], ""
            for line in block.split("\n"):
                candidate = f"{line_part}\n{line}" if line_part else line
                if line_part and len(candidate.encode()) > budget:
                    pieces.append(line_part)
                    candidate = line
                while len(candidate.encode()) > budget:
                    cut = candidate.encode()[:budget].decode(errors="ignore")
                    pieces.append(cut)
                    candidate = candidate[len(cut) :]
                line_part = candidate
            if line_part:
                pieces.append(line_part)
        for piece in pieces:
            candidate = f"{current}\n\n{piece}" if current else piece
            if current and len(candidate.encode()) > budget:
                parts.append(current)
                candidate = piece
            current = candidate
    if current:
        parts.append(current)
    return parts


def pack(
    pieces: list[tuple[list[str], str]], budget: int
) -> list[tuple[list[str], str]]:
    """Merge neighbouring pieces while the result stays within `budget` bytes, so a long
    section becomes a few full pools instead of many tiny ones."""
    packed: list[tuple[list[str], str]] = []
    for names, text in pieces:
        if packed:
            last_names, last_text = packed[-1]
            joined = f"{last_text}\n\n{text}"
            if len(joined.encode()) <= budget:
                packed[-1] = (last_names + names, joined)
                continue
        packed.append((list(names), text))
    return packed


def fit(title: str, text: str, budget: int, level: int) -> list[tuple[str, str]]:
    """Sections of at most `budget` bytes. An oversized section splits at its next
    heading level, and small neighbours are packed back together; text with no
    headings left splits by paragraphs. Names of nested parts are joined with ›."""
    if len(text.encode()) <= budget:
        return [(title, text)]
    sub_level = main_level(text, level) if level < 6 else None
    deeper = split_sections(text, below=level) if sub_level else []
    if len(deeper) > 1:
        pieces = [
            ([name] if name else [], part)
            for sub, body in deeper
            for name, part in fit(sub, body, budget, sub_level)
        ]
        return [
            (f"{title} › {', '.join(names)}" if names else title, part)
            for names, part in pack(pieces, budget)
        ]
    parts = chunk(text, budget)
    if len(parts) == 1:
        return [(title, parts[0])]
    return [
        (f"{title} (part {index} of {len(parts)})".strip(), part)
        for index, part in enumerate(parts, start=1)
    ]


def slugify(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-") or "section"


def header(spec: Spec, section: str, source: str) -> str:
    return (
        f"{spec.collection}-{spec.number}: {spec.title}\n"
        f"Section: {section}\nSource: {source}\n\n"
    )


def entries(spec: Spec, model: str, budget: int = DEFAULT_BUDGET) -> list[Entry]:
    """The section pools for one spec, in document order."""
    source = COLLECTIONS[spec.collection][2].format(number=spec.number)
    room = budget - len(header(spec, "x" * 200, source).encode())
    if room < 1024:
        raise ValueError("budget too small")
    top = split_sections(spec.body)
    level = main_level(spec.body) or 0
    out: list[Entry] = []
    seen: set[str] = set()
    for title, body in top:
        # Every spec ends with the same CC0 waiver: not worth a pool.
        if title.lower() == "copyright":
            continue
        for section, text in fit(title or "Opening", body, room, level):
            if len(section.encode()) > 200:
                section = section.encode()[:197].decode(errors="ignore") + "..."
            document = canonical_document(header(spec, section, source) + text)
            slug = slugify(section.replace("›", " "))
            base, count = slug, 2
            while slug in seen:
                slug, count = f"{base}-{count}", count + 1
            seen.add(slug)
            library = {
                "collection": spec.collection,
                "number": spec.number,
                "title": spec.title[:200],
                "section": section,
                "slug": slug[:200],
                "source": source,
                "position": len(out),
            }
            if spec.status:
                library["status"] = spec.status[:40]
            if spec.version:
                library["version"] = spec.version[:64]
            out.append(
                Entry(
                    document=document,
                    content_hash="0x" + keccak(document.encode()).hex(),
                    pool_id=pool_id(model, document),
                    library=library,
                )
            )
    return out


def commit(repo: Path) -> str | None:
    result = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "HEAD"],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return None
    return result.stdout.strip() or None


def load(
    repo: Path, collection: str, numbers: set[int] | None, statuses: set[str]
) -> list[Spec]:
    folder, prefix, _ = COLLECTIONS[collection]
    version = commit(repo)
    specs = []
    for path in sorted((repo / folder).glob(f"{prefix}-*.md")):
        match = re.fullmatch(rf"{prefix}-(\d+)\.md", path.name)
        if not match or (numbers is not None and int(match[1]) not in numbers):
            continue
        spec = parse_spec(path.read_text(), collection, version)
        # The EIPs repository keeps a stub with status Moved for each ERC.
        if spec.status in statuses:
            specs.append(spec)
    return specs


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--eips", type=Path, help="checkout of ethereum/EIPs")
    parser.add_argument("--ercs", type=Path, help="checkout of ethereum/ERCs")
    parser.add_argument("--numbers", help="comma-separated numbers, such as 7702,20")
    parser.add_argument(
        "--status",
        default=",".join(DEFAULT_STATUSES),
        help="statuses to include (default: %(default)s)",
    )
    parser.add_argument("--model", default="splitfill-a")
    parser.add_argument("--budget", type=int, default=DEFAULT_BUDGET, help="bytes")
    parser.add_argument(
        "--max-pools", type=int, default=50, help="refuse a larger publish"
    )
    parser.add_argument("--manifest", type=Path, help="write the plan here as JSON")
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    if not args.eips and not args.ercs:
        parser.error("give --eips, --ercs or both")
    if args.publish and not args.numbers:
        parser.error("--publish needs --numbers, so a whole repository is never sent")
    numbers = (
        {int(item) for item in args.numbers.split(",") if item.strip()}
        if args.numbers
        else None
    )
    statuses = {item.strip() for item in args.status.split(",") if item.strip()}
    plan: list[Entry] = []
    for repo, collection in ((args.eips, "EIP"), (args.ercs, "ERC")):
        if repo:
            for spec in load(repo, collection, numbers, statuses):
                plan.extend(entries(spec, args.model, args.budget))
    manifest = [
        {
            **entry.library,
            "pool_id": entry.pool_id,
            "content_hash": entry.content_hash,
            "bytes": len(entry.document.encode()),
        }
        for entry in plan
    ]
    if args.manifest:
        args.manifest.write_text(json.dumps(manifest, indent=2) + "\n")
    if not args.publish:
        json.dump(manifest, sys.stdout, indent=2)
        print()
        return
    if len(plan) > args.max_pools:
        raise SystemExit(
            f"{len(plan)} pools exceeds --max-pools {args.max_pools}; raise it to continue"
        )
    from serving.market_operator import open_pool

    for entry in plan:
        listed = open_pool(args.model, entry.document, entry.library)
        print(
            json.dumps(
                {
                    "pool_id": listed["pool_id"],
                    "id": f"{entry.library['collection']}-{entry.library['number']}",
                    "section": entry.library["section"],
                }
            )
        )


if __name__ == "__main__":
    main()
