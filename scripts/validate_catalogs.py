"""Validate brewery schemas, examples, and bundled catalogs."""

if __package__:
    from .catalog_validation import main
else:
    from catalog_validation import main


if __name__ == "__main__":
    raise SystemExit(main())
