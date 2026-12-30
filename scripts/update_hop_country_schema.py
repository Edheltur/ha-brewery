"""Generate passport country enums from the pinned HA picker and Natural Earth."""

import hashlib
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

PICKER_SHA = "f08b9ee05b98a329e11598a829c499ad1f332febae7ec9df14a3f1187abd3cf1"
MAP_SHA = "57da82be755f4afccd8f3b14251bb2752f5df1395f47d2d86f817470c4a48862"


def pinned(path: str, expected: str) -> str:
    """Read a source only when its digest matches."""
    data = Path(path).read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"Unexpected source revision: {path}")
    return data.decode("utf-8")


def latitudes(coordinates):
    """Walk GeoJSON polygon and multipolygon positions."""
    if isinstance(coordinates[0], (float, int)):
        yield coordinates[1]
    else:
        for part in coordinates:
            yield from latitudes(part)


def main(picker: str, geometry: str) -> None:
    """Regenerate the schema enums without downloading or installing anything."""
    country_array = pinned(picker, PICKER_SHA).split("export const COUNTRIES = [", 1)[1]
    allowed = sorted(set(re.findall(r'"([A-Z]{2})"', country_array.split("]", 1)[0])))
    bounds = defaultdict(list)
    for feature in json.loads(pinned(geometry, MAP_SHA))["features"]:
        properties = feature["properties"]
        # Map Units assigns UMI the US fallback despite its separate ISO code UM.
        code = "UM" if properties["ADM0_A3"] == "UMI" else properties["ISO_A2_EH"]
        if code in allowed:
            values = list(latitudes(feature["geometry"]["coordinates"]))
            bounds[code].extend((min(values), max(values)))
    enums = {
        "HopCountryCode": allowed,
        "NorthernHopCountry": sorted(
            code for code, values in bounds.items() if min(values) >= 0 < max(values)
        ),
        "SouthernHopCountry": sorted(
            code for code, values in bounds.items() if min(values) < 0 >= max(values)
        ),
    }
    path = Path("custom_components/brewery/schemas/hop-package.json")
    schema = path.read_text(encoding="utf-8")
    for definition, values in enums.items():
        pattern = rf'("{definition}": \{{[^}}]*"enum": )\[[^\]]*\]'
        schema, count = re.subn(
            pattern, lambda match, values=values: match[1] + json.dumps(values), schema
        )
        if count != 1:
            raise ValueError(f"Expected one enum for {definition}")
    path.write_text(schema, encoding="utf-8")


if __name__ == "__main__":
    main(*sys.argv[1:])
