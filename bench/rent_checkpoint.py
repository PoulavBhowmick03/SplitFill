"""Export the latest reviewable rent checkpoint from a gateway database."""

import argparse
import json
import sqlite3
from contextlib import closing
from pathlib import Path


def read_checkpoint(path: Path) -> dict:
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        row = db.execute(
            """
            SELECT rent_pool.pool_id, rent_debits.fee_checkpoint, rent_debits.remaining
            FROM rent_pool CROSS JOIN rent_debits
            ORDER BY rent_debits.fee_checkpoint DESC LIMIT 1
            """
        ).fetchone()
        if row is None:
            raise ValueError("no rent debit checkpoint exists")
        pool, step, remaining = row
        if (
            int(remaining) == 0
            and db.execute(
                "SELECT EXISTS(SELECT 1 FROM reads WHERE settlement IS NULL)"
            ).fetchone()[0]
        ):
            raise ValueError(
                "finish pending settlement before closing an exhausted epoch"
            )
    return {
        "SPLITFILL_POOL_ID": pool,
        "SPLITFILL_RENT_EPOCH": "1",
        "SPLITFILL_RENT_STEP": str(step),
        "SPLITFILL_RENT_REMAINING": remaining,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    print(json.dumps(read_checkpoint(parser.parse_args().database), indent=2))


if __name__ == "__main__":
    main()
