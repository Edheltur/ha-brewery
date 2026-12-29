import { expect, it } from "vitest";
import { beerJsonFilename } from "./beerjson-filename";

it("keeps the calendar date in the HA zone across midnight", () => {
  const start = "2026-10-25T22:30:00Z";
  expect(beerJsonFilename("Тёмный стаут", start, "Europe/Riga")).toBe(
    "Тёмный стаут — 2026-10-26.json",
  );
  expect(beerJsonFilename("Тёмный стаут", start, "Pacific/Honolulu")).toBe(
    "Тёмный стаут — 2026-10-25.json",
  );
  expect(beerJsonFilename("Тёмный стаут", "2026-10-25T22:30:00", "Europe/Riga")).toBe(
    "Тёмный стаут.json",
  );
});

it("names an evening UTC export by its next calendar day in Yekaterinburg", () => {
  const zone = "Asia/Yekaterinburg";
  expect(beerJsonFilename("Кармелита", "2026-12-29T19:07:45Z", zone)).toBe(
    "Кармелита — 2026-12-30.json",
  );
  expect(beerJsonFilename("Кармелита", "2026-12-29T19:07:45", zone)).toBe("Кармелита.json");
  expect(beerJsonFilename("Кармелита", "2026-13-29T19:07:45Z", zone)).toBe("Кармелита.json");
});

it("limits UTF-8 bytes without cutting a code point or the suffix", () => {
  const name = "Тёмный / стаут: " + "Я🍺 ".repeat(100);
  const filename = beerJsonFilename(name, "2026-10-25T22:30:00Z", "Europe/Riga");
  const encoded = new TextEncoder().encode(filename);
  expect(encoded.length).toBeLessThanOrEqual(200);
  expect(new TextDecoder().decode(encoded)).toBe(filename);
  expect(filename).toMatch(/^Тёмный _ стаут_ (?:Я🍺 )*Я🍺? — 2026-10-26\.json$/u);
});

it("keeps the filename usable for empty and reserved stems", () => {
  expect(beerJsonFilename(" .. ", undefined, "UTC")).toBe("BeerJSON.json");
  expect(beerJsonFilename("CON.txt", undefined, "UTC")).toBe("_CON.txt.json");
});
