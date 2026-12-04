"""Snapshot and verify stopped SplitFill gateway and settlement journals."""

import argparse
import hashlib
import json
import os
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory


def digest(file: Path) -> str:
    with file.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def copy_database(source: Path, target: Path) -> None:
    uri = f"{source.resolve().as_uri()}?mode=ro"
    with (
        closing(sqlite3.connect(uri, uri=True)) as original,
        closing(sqlite3.connect(target)) as backup,
    ):
        original.backup(backup)
        if backup.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise ValueError(f"SQLite integrity check failed for {source.name}")


def snapshot(catalog: Path, journal: Path, destination: Path) -> None:
    if destination.exists():
        raise FileExistsError(destination)
    with TemporaryDirectory(
        dir=destination.parent, prefix=".splitfill-snapshot-"
    ) as temp:
        stage = Path(temp) / "snapshot"
        market = stage / "catalog"
        market.mkdir(mode=0o700, parents=True)
        manifest = catalog / "catalog.json"
        shutil.copyfile(manifest, market / manifest.name)
        databases = sorted(catalog.glob("*.sqlite3"))
        if not databases:
            raise ValueError("catalog does not contain any pool ledgers")
        for database in databases:
            copy_database(database, market / database.name)
        copy_database(journal, stage / "settlement.sqlite3")
        files = {
            path.relative_to(stage).as_posix(): digest(path)
            for path in sorted(stage.rglob("*"))
            if path.is_file()
        }
        (stage / "sha256.json").write_text(json.dumps(files, indent=2) + "\n")
        stage.rename(destination)


def verify(destination: Path) -> None:
    expected = json.loads((destination / "sha256.json").read_text())
    actual = {
        path.relative_to(destination).as_posix(): digest(path)
        for path in sorted(destination.rglob("*"))
        if path.is_file() and path.name != "sha256.json"
    }
    if not expected or expected != actual:
        raise ValueError("snapshot contents differ from the digest manifest")
    print(f"Verified {len(actual)} snapshot files")


def main() -> None:
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    save = commands.add_parser("snapshot")
    save.add_argument("catalog", type=Path)
    save.add_argument("journal", type=Path)
    save.add_argument("destination", type=Path)
    check = commands.add_parser("verify")
    check.add_argument("destination", type=Path)
    args = parser.parse_args()
    if args.command == "snapshot":
        snapshot(args.catalog, args.journal, args.destination)
    verify(args.destination)


if __name__ == "__main__":
    main()
