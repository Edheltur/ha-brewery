"""Normalize measured liquid volumes using the density of water."""

from math import floor
from typing import TYPE_CHECKING, ReadOnly, TypedDict, final

from ..models.generated.vendor.beerjson.measureable_units import (  # noqa: TID252
    TemperatureUnitType,
    VolumeUnitType,
)
from .quantities import Volume, _finite_number, _QuantityInput, temperature_c

if TYPE_CHECKING:
    from ..models.generated.tempered_volume import TemperedVolumeType  # noqa: TID252
    from ..models.generated.vendor.beerjson.measureable_units import (  # noqa: TID252
        TemperatureType,
        VolumeType,
    )

REFERENCE_TEMPERATURE_C = 20

# NIST, Standard Density and Volumetric Tables, Table 34, at integer °C.
# https://nvlpubs.nist.gov/nistpubs/Legacy/circ/nbscircular19e2.pdf#page=37
_WATER_DENSITY = (
    0.99987,
    0.99993,
    0.99997,
    0.99999,
    1.00000,
    0.99999,
    0.99997,
    0.99993,
    0.99988,
    0.99981,
    0.99973,
    0.99963,
    0.99952,
    0.99940,
    0.99927,
    0.99913,
    0.99897,
    0.99880,
    0.99862,
    0.99843,
    0.99823,
    0.99802,
    0.99780,
    0.99756,
    0.99732,
    0.99707,
    0.99681,
    0.99654,
    0.99626,
    0.99597,
    0.99567,
    0.99537,
    0.99505,
    0.99473,
    0.99440,
    0.99406,
    0.99371,
    0.99336,
    0.99299,
    0.99262,
    0.99224,
    0.99186,
    0.99147,
    0.99107,
    0.99066,
    0.99024,
    0.98982,
    0.98940,
    0.98896,
    0.98852,
    0.98807,
    0.98762,
    0.98715,
    0.98669,
    0.98621,
    0.98573,
    0.98524,
    0.98478,
    0.98425,
    0.98375,
    0.98324,
    0.98272,
    0.98220,
    0.98167,
    0.98113,
    0.98059,
    0.98005,
    0.97950,
    0.97894,
    0.97838,
    0.97781,
    0.97723,
    0.97666,
    0.97607,
    0.97548,
    0.97489,
    0.97428,
    0.97368,
    0.97307,
    0.97245,
    0.97183,
    0.97120,
    0.97057,
    0.96994,
    0.96930,
    0.96865,
    0.96800,
    0.96734,
    0.96668,
    0.96601,
    0.96534,
    0.96467,
    0.96399,
    0.96330,
    0.96261,
    0.96192,
    0.96122,
    0.96051,
    0.95981,
    0.95909,
    0.95838,
    0.95765,
    0.95693,
)
MAX_TEMPERATURE_C = len(_WATER_DENSITY) - 1


def _density(temperature_c: float) -> float:
    temperature_c = _finite_number(temperature_c)
    if not 0 <= temperature_c <= MAX_TEMPERATURE_C:
        raise ValueError("Expected a water temperature between 0 and 102 °C")
    lower = floor(temperature_c)
    density = _WATER_DENSITY[lower]
    if temperature_c == lower:
        return density
    return density + (temperature_c - lower) * (_WATER_DENSITY[lower + 1] - density)


def recalculate_volume_l(
    liters: float, source_c: float, target_c: float = REFERENCE_TEMPERATURE_C
) -> float:
    """Convert between temperatures using mass conservation and interpolation."""
    liters = _finite_number(liters)
    if liters < 0:
        raise ValueError("Expected a nonnegative volume")
    return _finite_number(liters * (_density(source_c) / _density(target_c)))


class _TemperedVolumeInput(TypedDict):
    volume: ReadOnly[_QuantityInput[VolumeUnitType]]
    temperature: ReadOnly[_QuantityInput[TemperatureUnitType]]


@final
class TemperedVolume:
    """A liquid volume that can be compared only after explicit normalization."""

    __slots__ = ("_temperature", "_temperature_c", "_volume")

    def __init__(self, data: _TemperedVolumeInput) -> None:
        self._volume = Volume(data["volume"])
        if data["volume"]["value"] < 0:
            raise ValueError("Expected a nonnegative volume")
        self._temperature_c = temperature_c(data["temperature"])
        _density(self._temperature_c)
        self._temperature: TemperatureType = {
            "value": data["temperature"]["value"],
            "unit": data["temperature"]["unit"],
        }

    def to_dict(self) -> TemperedVolumeType:
        """Return an independent document with the original measurements."""
        return {
            "volume": self._volume.to_dict(),
            "temperature": self._temperature.copy(),
        }

    def liters_at(self, target_c: float) -> float:
        """Return the equivalent volume in liters at the specified temperature."""
        return recalculate_volume_l(
            self._volume.magnitude_in("l"), self._temperature_c, target_c
        )


def with_temperature(volume: VolumeType, temperature: float) -> TemperedVolumeType:
    """Pair a volume with its context temperature in degrees Celsius."""
    return {"volume": volume, "temperature": {"value": temperature, "unit": "C"}}
