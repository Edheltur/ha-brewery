import { expect, it } from "vitest";
import { createEventTimeFormatter, formatDateTime, zonedWallTime } from "./date-time-format";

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
        locale: { time_format: "12" },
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
        locale: { time_format: "24" },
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
    locale: { time_format: "24" } as const,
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

it("projects an absolute timestamp into Home Assistant wall time", () => {
  expect(zonedWallTime("2026-12-26T07:00:00Z", "Asia/Yekaterinburg")).toBe("2026-12-26T12:00:00");
});

it("formats brewing ranges by the Home Assistant day, including New Year", () => {
  const local = {
    language: "ru",
    locale: { time_format: "24" as const },
    config: { time_zone: "Asia/Yekaterinburg" },
  };
  const now = new Date("2027-01-02T00:00:00Z");
  const range = (start: string, end: string) =>
    formatDateTime(start, local, now, undefined, "default", end);
  const overnight = range("2026-12-31T18:28:25Z", "2026-12-31T21:11:35Z");
  expect(overnight).toMatch(/31 декабря 2026.*23:28.*1 января 2027.*02:11/);
  const sameDay = range("2026-12-31T21:28:25Z", "2027-01-01T04:11:35Z");
  expect(sameDay).toMatch(/1 января.*02:28.*09:11/);
  expect(sameDay?.match(/января/g)).toHaveLength(1);
  expect(sameDay).not.toMatch(/02:28:25|09:11:35/);
});
