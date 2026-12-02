"""Check which Python modules may live at the root of the integration."""

from pathlib import Path

_INTEGRATION = Path("custom_components/brewery")
_ALLOWED_ROOT_MODULES = frozenset(
    {"__init__.py", "backup.py", "config_flow.py", "sensor.py"}
)


def main() -> int:
    """Report each Python module outside the root allowlist."""
    root = Path(__file__).resolve().parents[1]
    unexpected = sorted(
        path
        for path in (root / _INTEGRATION).iterdir()
        if path.is_file()
        and path.suffix == ".py"
        and path.name not in _ALLOWED_ROOT_MODULES
    )
    for path in unexpected:
        print(
            f"{path.relative_to(root)}: move this module into a package, "
            "or add its name to the allowlist if Home Assistant loads it by name."
        )
    return int(bool(unexpected))


if __name__ == "__main__":
    raise SystemExit(main())
