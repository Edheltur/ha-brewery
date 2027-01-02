"""Home Assistant WebSocket handlers for carbonation."""

from __future__ import annotations

from contextlib import suppress
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from homeassistant.auth.const import GROUP_ID_READ_ONLY
from homeassistant.auth.permissions.const import POLICY_READ
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, Unauthorized
from homeassistant.helpers import entity_registry as er

from ..documents import carbonation_process  # noqa: TID252
from ..documents.carbonation_sessions import (  # noqa: TID252
    AssignmentConflict,
    CarbonationSessions,
    LivePressureRequest,
    validate_priming_source_time,
)
from ..documents.schema_loader import packaged_loader  # noqa: TID252
from ..documents.soda import soda_mixture, soda_water, water_carbonation_basis  # noqa: TID252
from ..domain.calculations.carbonation import (  # noqa: TID252
    NoNonnegativeGaugePressure,
    equilibrium_carbonation_vols,
    equilibrium_gauge_pressure,
)
from ..domain.calculations.forced_co2 import forced_co2_preview  # noqa: TID252
from ..domain.calculations.priming import calculate_priming  # noqa: TID252
from ..domain.calculations.water_carbonation import (  # noqa: TID252
    water_equilibrium_gauge_bar,
    water_equilibrium_vols,
)
from ..domain.carbonation_history import RegulatorSetting, regulator_segments  # noqa: TID252
from ..domain.efsm import StageExitConfirmationRequired  # noqa: TID252
from ..domain.efsm.transfer import transferred_volume_l, transfers  # noqa: TID252
from ..domain.quantities import GaugePressure, Volume  # noqa: TID252
from ..domain.storage.sqlite import RevisionConflictError, StoredDocument  # noqa: TID252
from .spunding import (
    LIVE_PRESSURE_REQUEST,
    MAX_PRESSURE,
    RECORD_PRESSURE,
    SPUNDING,
    pressure_bar,
)
from .websocket_common import _storage

if TYPE_CHECKING:
    from ..domain.storage.sqlite import DocumentStore  # noqa: TID252
    from ..models.generated.batch import Batch  # noqa: TID252


async def _carbonation_basis(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> str | None:
    if "batch_id" not in msg:
        return "beer"
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return None

    def read(store: DocumentStore) -> str | None:
        document = store.read("batch", msg["batch_id"])
        return (
            water_carbonation_basis(packaged_loader().batch_payload(document.payload))
            if document is not None
            else None
        )

    basis = await storage.async_run(read)
    if basis is None:
        connection.send_error(msg["id"], "batch_not_found", "Batch was not found")
    return basis


def _calculate_carbonation(msg: dict[str, Any], basis: str) -> dict[str, object]:
    if basis in {"unqualified_water", "unqualified_juice"}:
        return {"recommendation_reason": basis}
    raw_fraction = msg.get("co2_fraction")
    if basis == "pure_water":
        if raw_fraction is None:
            return {"recommendation_reason": "unknown_gas"}
        if isinstance(raw_fraction, bool) or not 0 <= raw_fraction <= 1:
            return {"recommendation_reason": "outside_model"}
    fraction = float(raw_fraction) if raw_fraction is not None else 0.0
    result: dict[str, object] = {}
    target = msg.get("target_vols")
    value = msg.get("temperature_c")

    def recommend(celsius: float, vols: float) -> float:
        if basis == "pure_water":
            return water_equilibrium_gauge_bar(celsius, vols, co2_fraction=fraction)
        return equilibrium_gauge_pressure(
            {"value": celsius, "unit": "C"},
            {"value": vols, "unit": "vols"},
        ).to_dict()["value"]

    if target is not None and value is not None:
        try:
            result["recommended_pressure_bar"] = recommend(value, target)
        except NoNonnegativeGaugePressure:
            result["recommendation_reason"] = "negative_pressure"
        except TypeError, ValueError:
            result["recommendation_reason"] = "outside_model"
    elif "temperatures_c" not in msg:
        result["recommendation_reason"] = "missing_inputs"
    if target is not None and "temperatures_c" in msg:
        pressures: list[float | None] = []
        for celsius in msg["temperatures_c"]:
            try:
                pressures.append(recommend(celsius, target))
            except TypeError, ValueError:
                pressures.append(None)
        result["pressure_series_bar"] = pressures
    if value is not None and "pressure_bar" in msg:
        with suppress(TypeError, ValueError):
            result["equilibrium_estimate_vols"] = (
                water_equilibrium_vols(
                    value, msg["pressure_bar"], co2_fraction=fraction
                )
                if basis == "pure_water"
                else equilibrium_carbonation_vols(
                    {"value": value, "unit": "C"},
                    GaugePressure({"value": msg["pressure_bar"], "unit": "bar"}),
                )
            )
    return result


@websocket_api.async_response
async def _async_carbonation_calculate(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    basis = await _carbonation_basis(hass, connection, msg)
    if basis is None:
        return

    connection.send_result(
        msg["id"], await hass.async_add_executor_job(_calculate_carbonation, msg, basis)
    )


@websocket_api.async_response
async def _async_forced_co2_preview(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    basis = await _carbonation_basis(hass, connection, msg)
    if basis is None:
        return
    try:
        result = await hass.async_add_executor_job(
            forced_co2_preview, msg["inputs"], basis
        )
    except (TypeError, ValueError, OverflowError) as error:
        connection.send_error(msg["id"], "invalid_carbonation", str(error))
        return
    connection.send_result(msg["id"], result)


@websocket_api.async_response
async def _async_priming_preview(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if "source_at" in msg["priming"]:
        try:
            validate_priming_source_time(msg["priming"]["source_at"], msg["started_at"])
        except ValueError:
            connection.send_result(
                msg["id"], {"model": "priming-v1", "reason": "invalid_source_time"}
            )
            return
    try:
        result = calculate_priming(
            msg["priming"], msg.get("volume_l"), msg.get("target_vols")
        )
    except ValueError as error:
        connection.send_error(msg["id"], "invalid_carbonation", str(error))
        return
    connection.send_result(msg["id"], result)


@websocket_api.async_response
async def _async_carbonation_pressure(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    device = _spunding_devices(hass).get(msg["source_id"], {})
    kind = msg["kind"]
    if kind not in {"setpoint", "reading"} or not (
        entity_id := device.get(f"{kind}_entity")
    ):
        connection.send_error(
            msg["id"], "invalid_carbonation", "Spunding entity unavailable"
        )
        return
    token = LIVE_PRESSURE_REQUEST.set(
        LivePressureRequest(
            msg["batch_id"],
            msg["session_id"],
            msg["assignment_id"],
            msg["expected_revision"],
            msg["fact_id"],
            msg.get("temperature_c"),
            msg.get("temperature_assignment_id"),
            msg.get("temperature_at"),
        )
    )
    try:
        pressure = pressure_bar(msg["pressure_bar"])
        domain, service, key = (
            ("number", "set_value", "value")
            if kind == "setpoint"
            else ("brewery", RECORD_PRESSURE, "pressure")
        )
        await hass.services.async_call(
            domain,
            service,
            {"entity_id": entity_id, key: pressure},
            blocking=True,
            context=connection.context(msg),
        )
    except Unauthorized:
        connection.send_error(
            msg["id"], "unauthorized", "Spunding entity control denied"
        )
        return
    except AssignmentConflict:
        connection.send_error(
            msg["id"], "spunding_assignment_conflict", "Spunding assignment changed"
        )
        return
    except RevisionConflictError:
        connection.send_error(msg["id"], "revision_conflict", "The batch changed")
        return
    except HomeAssistantError, ValueError:
        connection.send_error(
            msg["id"], "invalid_carbonation", "Could not publish the pressure"
        )
        return
    finally:
        LIVE_PRESSURE_REQUEST.reset(token)
    connection.send_result(msg["id"])


def _spunding_devices(hass: HomeAssistant) -> dict[str, dict[str, Any]]:
    registry = er.async_get(hass)
    devices: dict[str, dict[str, Any]] = {}
    for entry in hass.config_entries.async_entries("brewery"):
        for subentry in entry.get_subentries_of_type(SPUNDING):
            source_id = subentry.subentry_id
            device: dict[str, Any] = {"id": source_id, "name": subentry.title}
            for platform, kind in (("number", "setpoint"), ("sensor", "reading")):
                entity_id = registry.async_get_entity_id(
                    platform, "brewery", f"{source_id}_{kind}"
                )
                if entity_id is not None:
                    device[f"{kind}_entity"] = entity_id
            if (maximum := subentry.data.get(MAX_PRESSURE)) is not None:
                device["maximum_bar"] = maximum
            devices[source_id] = device
    return devices


def _regulator_intervals(batch: Batch) -> dict[str, list[dict[str, object]]]:
    now = datetime.now(UTC)
    return {
        session["id"]: [
            {
                "started_at": interval.started_at.isoformat(),
                "ended_at": interval.ended_at.isoformat(),
                "pressure_bar": interval.pressure_bar,
            }
            for interval in regulator_segments(
                (
                    RegulatorSetting(item.at, item.pressure_bar)
                    for item in carbonation_process.supply_observations(session)
                ),
                until=datetime.fromisoformat(session["ended_at"])
                if "ended_at" in session
                else now,
            )
        ]
        for session in batch.get("carbonations", ())
        if "started_at" in session
    }


def _carbonation_estimates(batch: Batch) -> tuple[dict[str, float], dict[str, str]]:
    basis = water_carbonation_basis(batch)
    estimates: dict[str, float] = {}
    reasons: dict[str, str] = {}
    for session in batch.get("carbonations", ()):
        final = session.get("final_measurements")
        if (
            "ended_at" not in session
            or not final
            or not {"pressure_bar", "temperature_c"} <= final.keys()
        ):
            continue
        key = session["id"]
        try:
            if basis == "beer":
                estimates[key] = equilibrium_carbonation_vols(
                    {"value": final["temperature_c"], "unit": "C"},
                    GaugePressure({"value": final["pressure_bar"], "unit": "bar"}),
                )
            elif basis in {"unqualified_water", "unqualified_juice"}:
                reasons[key] = basis
            elif (fraction := final.get("co2_fraction")) is None:
                reasons[key] = "unknown_gas"
            else:
                estimates[key] = water_equilibrium_vols(
                    final["temperature_c"], final["pressure_bar"], co2_fraction=fraction
                )
        except TypeError, ValueError:
            reasons[key] = "outside_model"
    return estimates, reasons


def _gas_inventory(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection
) -> list[dict[str, str | float]]:
    inventory: list[dict[str, str | float]] = []
    for state in hass.states.async_all("sensor"):
        unit = state.attributes.get("unit_of_measurement")
        if unit not in ("g", "kg"):
            continue
        entry = er.async_get(hass).async_get(state.entity_id)
        if (
            entry is None
            or entry.platform != "gas_management"
            or entry.translation_key != "gas_remaining"
            or not connection.user.permissions.check_entity(
                state.entity_id, POLICY_READ
            )
        ):
            continue
        with suppress(ValueError):
            mass_g = float(state.state) * (1000 if unit == "kg" else 1)
            if 0 <= mass_g < float("inf"):
                inventory.append({"entity_id": state.entity_id, "mass_g": mass_g})
    return inventory


def _carbonation_volume(batch: Batch) -> dict[str, float]:
    brew = batch["brew"]
    if "recipe" not in brew:
        return {}
    if brew["recipe"]["beerjson"]["type"] == "soda":
        juice = bool(brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"])
        reading = soda_mixture(brew) if juice else soda_water(brew)
        if reading is None:
            return {}
        key = "prepared_mixture_l" if juice else "prepared_water_l"
        return {key: Volume(reading.to_dict()["volume"]).magnitude_in("l")}
    if len(transfers(brew)) == 1 and (volume := transferred_volume_l(brew)) is not None:
        return {"transferred_volume_l": volume}
    return {}


@websocket_api.async_response
async def _async_carbonation(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    msg_id = msg["id"]
    if (storage := _storage(hass, connection, msg_id)) is None:
        return
    batch_id = msg["batch_id"]
    saving = msg["type"] == "brewery/carbonation/save"
    executing = msg["type"] == "brewery/carbonation/execute"
    if (saving or executing) and any(
        group.id == GROUP_ID_READ_ONLY for group in connection.user.groups
    ):
        connection.send_error(
            msg_id, "unauthorized", "Batch changes require write access"
        )
        return

    devices = _spunding_devices(hass)
    sensors = (
        {
            state.entity_id
            for state in hass.states.async_all("sensor")
            if state.attributes.get("device_class") == "temperature"
        }
        if saving or executing
        else set()
    )

    def operation(store: DocumentStore) -> dict[str, Any] | None:
        loader = packaged_loader()
        history = CarbonationSessions(store, loader)
        if executing:
            document = history.execute(
                batch_id,
                msg["session_id"],
                msg["command"],
                msg["payload"],
                expected_revision=msg["expected_revision"],
                confirm_skips=msg["confirm_skips"],
                available_valves=set(devices),
                available_sensors=sensors,
                clock=lambda: datetime.now(UTC),
            )
        elif saving:
            document = history.save(
                batch_id,
                msg["session_id"],
                msg.get("session"),
                expected_revision=msg["expected_revision"],
                available_valves=set(devices),
                available_sensors=sensors,
                forced_co2_inputs=msg.get("forced_co2_inputs"),
            )
        else:
            stored = store.read("batch", batch_id)
            if stored is None:
                return None
            document = StoredDocument(
                loader.batch_payload(stored.payload), stored.revision
            )
        for source_id, owner in history.current_owners(datetime.now(UTC)).items():
            if source_id in devices:
                devices[source_id]["occupied_by"] = owner
        estimates, estimate_reasons = _carbonation_estimates(document.payload)
        result: dict[str, object] = {
            **{
                f"{method}_processes": {
                    row["id"]: projected
                    for row in document.payload.get("carbonations", ())
                    if row["method"] == method
                    and (
                        projected := carbonation_process.projection(
                            row, datetime.now(UTC)
                        )
                    )
                    is not None
                }
                for method in ("forced", "spunding", "priming")
            },
            "supply_observations": {
                row["id"]: observations[-1].project()
                for row in document.payload.get("carbonations", ())
                if (observations := carbonation_process.supply_observations(row))
            },
            "regulator_intervals": _regulator_intervals(document.payload),
            "final_estimates_vols": estimates,
            **(
                {"final_estimate_reasons": estimate_reasons} if estimate_reasons else {}
            ),
            "batch": document.payload,
            "revision": document.revision,
            "devices": list(devices.values()),
        }
        result.update(_carbonation_volume(document.payload))
        return result

    try:
        result = await storage.async_run(operation)
    except AssignmentConflict:
        connection.send_error(
            msg_id, "spunding_assignment_conflict", "Spunding device already assigned"
        )
        return
    except RevisionConflictError:
        connection.send_error(msg_id, "revision_conflict", "The batch changed")
        return
    except StageExitConfirmationRequired:
        connection.send_error(
            msg_id, "confirmation_required", "Pressure measurement skipped"
        )
        return
    except (ValueError, KeyError) as error:
        connection.send_error(msg_id, "invalid_carbonation", str(error))
        return
    if result is None:
        connection.send_error(msg_id, "batch_not_found", "Batch not found")
    else:
        if any(
            row.get("method") == "forced" and row.get("started_at")
            for row in result["batch"].get("carbonations", ())
        ):
            result["gas_inventory"] = _gas_inventory(hass, connection)
        connection.send_result(msg_id, result)
