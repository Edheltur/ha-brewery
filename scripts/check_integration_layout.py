"""Check which Python modules may live at the root of the integration."""

from pathlib import Path

_INTEGRATION = Path("custom_components/brewery")
# Entity platforms and integration hooks in Home Assistant 2026.11.0.
_ALLOWED_ROOT_MODULES = frozenset(
    {
        "__init__.py",
        "ai_task.py",
        "air_quality.py",
        "alarm_control_panel.py",
        "analytics.py",
        "application_credentials.py",
        "assist_satellite.py",
        "backup.py",
        "binary_sensor.py",
        "button.py",
        "calendar.py",
        "camera.py",
        "climate.py",
        "condition.py",
        "config.py",
        "config_flow.py",
        "conversation.py",
        "cover.py",
        "date.py",
        "datetime.py",
        "device_action.py",
        "device_condition.py",
        "device_tracker.py",
        "device_trigger.py",
        "diagnostics.py",
        "energy.py",
        "event.py",
        "fan.py",
        "geo_location.py",
        "group.py",
        "hardware.py",
        "humidifier.py",
        "image.py",
        "image_processing.py",
        "infrared.py",
        "intent.py",
        "lawn_mower.py",
        "light.py",
        "llm.py",
        "lock.py",
        "logbook.py",
        "media_player.py",
        "media_source.py",
        "notify.py",
        "number.py",
        "onboarding.py",
        "radio_frequency.py",
        "recorder.py",
        "remote.py",
        "repairs.py",
        "reproduce_state.py",
        "scene.py",
        "select.py",
        "sensor.py",
        "significant_change.py",
        "silabs_multiprotocol.py",
        "siren.py",
        "stt.py",
        "switch.py",
        "system_health.py",
        "text.py",
        "time.py",
        "todo.py",
        "trigger.py",
        "tts.py",
        "update.py",
        "vacuum.py",
        "valve.py",
        "wake_word.py",
        "water_heater.py",
        "weather.py",
    }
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
