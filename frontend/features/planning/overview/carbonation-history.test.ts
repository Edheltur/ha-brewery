import { describe, expect, it, vi } from "vitest";
import type { HomeAssistant } from "../../../websocket/home-assistant";
import { assignedTemperature } from "./carbonation-history";

describe("temperature history by assignment", () => {
  it("uses only the selected sensor and complete hourly buckets inside its half-open interval", async () => {
    const start = "2026-12-27T08:30:00Z";
    const end = "2026-12-27T12:00:00Z";
    const source = "sensor.beer_a";
    const hour = (value: string) => Date.parse(`2026-12-27T${value}:00Z`);
    const callWS = vi.fn(async (request: { type: string }) => {
      if (request.type === "history/history_during_period") {
        return {
          [source]: [
            { lu: hour("08:29") / 1000, s: "90" },
            { lu: hour("10:30") / 1000, s: "50" },
            { lu: hour("11:00") / 1000, s: "unavailable" },
            { lu: hour("11:30") / 1000, s: "53.6" },
            { lu: hour("12:00") / 1000, s: "99" },
          ],
          "sensor.beer_b": [{ lu: hour("10:30") / 1000, s: "84" }],
        };
      }
      return {
        [source]: [
          { start: hour("08:00"), end: hour("09:00"), mean: 17 },
          { start: hour("09:00"), end: hour("10:00"), mean: 9.5 },
          { start: hour("10:00"), end: hour("11:00"), mean: 10.1 },
        ],
      };
    });
    const hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      states: { [source]: { state: "70", attributes: { unit_of_measurement: "°F" } } },
    };
    const history = await assignedTemperature(
      hass,
      {
        id: "assignment-a",
        source_id: source,
        started_at: start,
        ended_at: end,
      },
      "2026-12-27T14:00:00Z",
    );
    expect(callWS).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        start_time: start,
        end_time: new Date(end).toISOString(),
        entity_ids: [source],
        include_start_time_state: false,
      }),
    );
    expect(callWS).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        statistic_ids: [source],
        units: { temperature: "°C" },
      }),
    );
    expect(history.raw.map((point) => point.x)).toEqual([
      hour("10:30"),
      hour("11:00"),
      hour("11:30"),
    ]);
    expect(history.raw[0]?.y).toBe(10);
    expect(history.raw[1]?.y).toBeNull();
    expect(history.raw[2]?.y).toBeCloseTo(12);
    expect(history.hourly).toEqual([{ x: hour("09:00"), y: 9.5 }]);
  });
});
