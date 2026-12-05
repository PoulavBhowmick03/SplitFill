"""The settlement bridge waits for a block tag. It defaults to safe on Base Sepolia."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from serving.facilitated_settlement import Settings, Settlement  # noqa: E402


def settings(**extra: object) -> Settings:
    return Settings(
        "http://rpc", "http://f", 84532, "0x" + "11" * 20, b"", None, 1, **extra
    )  # type: ignore[arg-type]


def tag(config: Settings) -> str:
    # confirmed_tag only reads self.settings, so no journal or signer is needed.
    return Settlement.confirmed_tag.fget(type("S", (), {"settings": config})())  # type: ignore[attr-defined]


def test_base_sepolia_defaults_to_safe() -> None:
    assert tag(settings()) == "safe"


def test_override_uses_latest() -> None:
    assert tag(settings(confirmed="latest")) == "latest"
