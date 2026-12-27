import { expect, it } from "vitest";
import {
  createEventTimeFormatter,
  formatDateTime,
  instantFromWallTime,
  zonedWallTime,
} from "./date-time-format";

const hass = {
  language: "en-GB",
  config: { time_zone: "Europe/Riga" },
};

it.each([
  ["2026-01-03T08:30:46Z", true],
  ["2025-12-21T08:30:46Z", true],
  ["2025-12-20T08:30:46Z", false],
  ["2026-01-16T08:30:46Z", true],
  ["2026-01-17T08:30:46Z", false],
])("uses the local date of %s relative to the HA calendar", (timestamp, nearby) => {
  // It is already January 3 in Riga.
  const text = formatDateTime(timestamp, hass, new Date("2026-01-02T22:30Z"));
  expect(text).toContain("10:30");
  expect(text).not.toContain(":46");
  expect(text).toMatch(nearby ? /day/ : /202[56]/);
  expect(text).not.toMatch(nearby ? /202[56]/ : /day/);
});

it("uses the long format at fourteen calendar days across a 23-hour day", () => {
  const text = formatDateTime("2026-04-04T10:00Z", hass, new Date("2026-03-21T11:00Z"));
  expect(text).toContain("2026");
  expect(text).not.toContain("Saturday");
});

it("picks the format again when the same timestamp is displayed on another day", () => {
  const timestamp = "2026-01-17T08:30:00Z";
  expect(formatDateTime(timestamp, hass, new Date("2026-01-03T00:00Z"))).toContain("2026");
  expect(formatDateTime(timestamp, hass, new Date("2026-01-04T00:00Z"))).toContain("Saturday");
});

it("honors the HA hour preference independently of the language", () => {
  const timestamp = "2026-12-07T14:05:46Z";
  const config = { time_zone: "Asia/Yekaterinburg" };
  const now = new Date(timestamp);
  const russian = { language: "ru", config };
  expect(formatDateTime(timestamp, russian, now)).toBe("понедельник, 7 декабря в 19:05");
  expect(
    formatDateTime(
      timestamp,
      {
        ...russian,
        locale: { number_format: "language", time_format: "12" },
      },
      now,
    ),
  ).toMatch(/7:05\s*PM/i);
  expect(
    formatDateTime(
      timestamp,
      {
        language: "en-US",
        config,
        locale: { number_format: "language", time_format: "24" },
      },
      now,
    ),
  ).toContain("19:05");
});

it("projects the same read timestamp into the renewed HA zone across midnight", () => {
  const timestamp = "2026-12-19T20:17:42Z";
  const now = new Date(timestamp);
  const local = {
    language: "ru",
    config: { time_zone: "Asia/Yekaterinburg" },
    locale: { number_format: "language", time_format: "24" } as const,
  };
  const reread = { ...local, config: { time_zone: "UTC" } };
  expect(formatDateTime(timestamp, local, now)).toMatch(/20 декабря.*01:17$/);
  expect(formatDateTime(timestamp, reread, now)).toMatch(/19 декабря.*20:17$/);
  expect(formatDateTime(timestamp, reread, now, local.config.time_zone)).toMatch(
    /20 декабря.*01:17$/,
  );
  expect(createEventTimeFormatter("ru", local.config.time_zone)(timestamp)).toBe("01:17");
  expect(createEventTimeFormatter("ru", reread.config.time_zone)(timestamp)).toBe("20:17");
});

it("keeps local event labels at minute precision at midnight and during DST overlap", () => {
  const local = createEventTimeFormatter("en-US", "Asia/Yekaterinburg");
  expect(local("2026-12-19T18:59:59Z")).toBe("23:59");
  expect(local("2026-12-19T19:00:00Z")).toBe("00:00");
  expect(local("2026-12-19T19:00:59Z")).toBe("00:00");
  const overlap = createEventTimeFormatter("en-US", "Europe/Berlin");
  expect(overlap("2026-10-25T00:30:01Z")).toBe("02:30");
  expect(overlap("2026-10-25T01:30:59Z")).toBe("02:30");
});

it("converts HA wall time independently of the browser and preserves an existing DST instant", () => {
  expect(zonedWallTime("2026-12-26T07:00:00Z", "Asia/Yekaterinburg")).toBe("2026-12-26T12:00:00");
  expect(instantFromWallTime("2026-12-26T12:00", "Asia/Yekaterinburg")).toBe(
    "2026-12-26T07:00:00.000Z",
  );
  expect(instantFromWallTime("2026-12-26T11:59:59", "Asia/Yekaterinburg")).toBe(
    "2026-12-26T06:59:59.000Z",
  );
  expect(() => instantFromWallTime("2026-03-29T02:30", "Europe/Berlin")).toThrow();
  expect(() => instantFromWallTime("2026-10-25T02:30", "Europe/Berlin")).toThrow();
  expect(instantFromWallTime("2026-10-25T02:30", "Europe/Berlin", "2026-10-25T01:30:00Z")).toBe(
    "2026-10-25T01:30:00Z",
  );
});
