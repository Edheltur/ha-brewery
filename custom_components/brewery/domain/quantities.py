"""Physical quantities and unit conversions for brewery calculations."""

from collections.abc import Mapping
from decimal import Context, Decimal, localcontext
from math import isfinite
from types import MappingProxyType
from typing import ReadOnly, Self, TypedDict, TypeIs, cast, final, get_args

from pint import Quantity, UnitRegistry

from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
    MassType,
    MassUnitType,
    PressureType,
    PressureUnitType,
    TemperatureUnitType,
    UnitType,
    VolumeType,
    VolumeUnitType,
)

_REGISTRY = UnitRegistry()
_DECIMAL_REGISTRY = UnitRegistry(non_int_type=Decimal)


_MASS_UNITS = frozenset(get_args(MassUnitType.__value__))


def is_mass(amount: MassType | VolumeType | UnitType) -> TypeIs[MassType]:
    """Identify mass quantities in BeerJSON ingredient amounts."""
    return amount["unit"] in _MASS_UNITS


class _QuantityInput[UnitCode: str](TypedDict):
    value: ReadOnly[float]
    unit: ReadOnly[UnitCode]


def _finite_number(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError("Expected a numeric magnitude or scalar")
    try:
        if isfinite(value):
            return value
    except OverflowError as error:
        raise ValueError("Expected a finite number in binary64 range") from error
    raise ValueError("Expected a finite number")


class _Quantity[UnitCode: str]:
    _units: Mapping[UnitCode, str]
    __slots__ = ("_quantity", "_unit")

    def __init__(self, data: _QuantityInput[UnitCode]) -> None:
        self._unit = data["unit"]
        self._quantity: Quantity = _REGISTRY.Quantity(
            _finite_number(data["value"]), self._pint_unit(self._unit)
        )

    def _pint_unit(self, unit: UnitCode) -> str:
        try:
            return self._units[unit]
        except (KeyError, TypeError) as error:
            raise ValueError(
                f"Unsupported {type(self).__name__} unit: {unit!r}"
            ) from error

    def _result(self, quantity: Quantity, unit: UnitCode) -> Self:
        _finite_number(quantity.magnitude)
        result = object.__new__(type(self))
        result._quantity = quantity
        result._unit = unit
        return result

    def to(self, unit: UnitCode) -> Self:
        """Return a value converted to the specified BeerJSON unit."""
        return self._result(self._quantity.to(self._pint_unit(unit)), unit)

    def magnitude_in(self, unit: UnitCode) -> float:
        """Return the magnitude expressed in the specified BeerJSON unit."""
        return _finite_number(self._quantity.to(self._pint_unit(unit)).magnitude)

    def __add__(self, other: Self) -> Self:
        if type(other) is not type(self):
            return NotImplemented
        return self._result(self._quantity + other._quantity, self._unit)

    def __sub__(self, other: Self) -> Self:
        if type(other) is not type(self):
            return NotImplemented
        return self._result(self._quantity - other._quantity, self._unit)

    def __mul__(self, scalar: float) -> Self:
        return self._result(self._quantity * _finite_number(scalar), self._unit)

    def __rmul__(self, scalar: float) -> Self:
        return self * scalar

    def __truediv__(self, scalar: float) -> Self:
        return self._result(self._quantity / _finite_number(scalar), self._unit)

    def __eq__(self, other: object) -> bool:
        if type(other) is not type(self):
            return NotImplemented
        return cast("bool", self._quantity == other._quantity)

    def __lt__(self, other: Self) -> bool:
        if type(other) is not type(self):
            return NotImplemented
        return cast("bool", self._quantity < other._quantity)

    def __le__(self, other: Self) -> bool:
        if type(other) is not type(self):
            return NotImplemented
        return cast("bool", self._quantity <= other._quantity)


@final
class Mass(_Quantity[MassUnitType]):
    """Mass expressed in a BeerJSON mass unit."""

    __slots__ = ()
    _units: Mapping[MassUnitType, str] = MappingProxyType(
        {
            "mg": "milligram",
            "g": "gram",
            "kg": "kilogram",
            "lb": "pound",
            "oz": "ounce",
        }
    )

    def decimal_magnitude_in(self, unit: MassUnitType) -> Decimal:
        """Convert mass using decimal arithmetic for precision-sensitive dosing."""
        magnitude = Decimal(str(_finite_number(self._quantity.magnitude)))
        with localcontext(Context()):
            converted = _DECIMAL_REGISTRY.Quantity(
                magnitude, self._pint_unit(self._unit)
            ).to(self._pint_unit(unit))
        return converted.magnitude

    def to_dict(self) -> MassType:
        """Return a fresh BeerJSON mass document."""
        return {"value": _finite_number(self._quantity.magnitude), "unit": self._unit}


@final
class Volume(_Quantity[VolumeUnitType]):
    """Volume expressed in a BeerJSON volume unit."""

    __slots__ = ()
    _units: Mapping[VolumeUnitType, str] = MappingProxyType(
        {
            "ml": "milliliter",
            "l": "liter",
            "tsp": "teaspoon",
            "tbsp": "tablespoon",
            "floz": "US_fluid_ounce",
            "cup": "US_liquid_cup",
            "pt": "US_pint",
            "qt": "US_liquid_quart",
            "gal": "US_liquid_gallon",
            "bbl": "beer_barrel",
            "ifloz": "imperial_fluid_ounce",
            "ipt": "imperial_pint",
            "iqt": "imperial_quart",
            "igal": "imperial_gallon",
            "ibbl": "imperial_barrel",
        }
    )

    def to_dict(self) -> VolumeType:
        """Return a fresh BeerJSON volume document."""
        return {"value": _finite_number(self._quantity.magnitude), "unit": self._unit}


@final
class GaugePressure(_Quantity[PressureUnitType]):
    """Pressure relative to atmosphere, expressed in a BeerJSON pressure unit."""

    __slots__ = ()
    _units: Mapping[PressureUnitType, str] = MappingProxyType(
        {"bar": "bar", "kPa": "kilopascal", "psi": "psi"}
    )

    def to_dict(self) -> PressureType:
        """Return a fresh BeerJSON pressure document."""
        return {"value": _finite_number(self._quantity.magnitude), "unit": self._unit}


def temperature_c(temperature: _QuantityInput[TemperatureUnitType]) -> float:
    """Convert a BeerJSON temperature to Celsius."""
    value = _finite_number(temperature["value"])
    match temperature["unit"]:
        case "C":
            return value
        case "F":
            # Use the offset from freezing to avoid cancellation at 32 °F.
            delta = _REGISTRY.Quantity(value - 32, "delta_degF")
            return _finite_number(delta.to("delta_degC").magnitude)
    raise ValueError("Unsupported temperature unit")
