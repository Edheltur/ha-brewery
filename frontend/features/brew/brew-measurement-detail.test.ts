// @vitest-environment happy-dom
import { expect, it, onTestFinished } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import { createBreweryLocalization } from "../../shared/localization/localization";
import { fact } from "../../tests/fixtures/brew-report";
import { journalDisplay, type JournalEntry } from "./brew-display";
import BrewMeasurementDetail from "./brew-measurement-detail.vue";

it.each([
  { language: "en", labels: ["Gravity", "Acidity", "Raw readings"], radix: "." },
  { language: "ru", labels: ["Плотность", "Кислотность", "Исходные показания"], radix: "," },
])(
  "renders present sample facts in $language without losing source precision or zero",
  async ({ language, labels, radix }) => {
    const localization = createBreweryLocalization();
    await localization.setLocale(language);
    const display = journalDisplay(localization.state.get(), { language }, "UTC");
    const entry = {
      type: "sample",
      id: "sample",
      stage: "mashing",
      occurred_at: "2026-12-15T17:50:00Z",
      hydrometer: {
        instrument: "as3_0_25",
        value: { value: 2.1234, unit: "brix" },
        temperature: { value: 22.125, unit: "C" },
      },
      ph: { instrument: "ph818", value: { value: 5.004, unit: "pH" } },
    } as const;
    const { hydrometer, ph, ...base } = entry;
    const warning = "ui.density.outside_recommended_temperature";
    const row = shallowRef<JournalEntry>({
      ...fact({
        ...entry,
        refractometer: {
          instrument: "refractometer_brix_atc_32",
          value: { value: 13.2, unit: "brix" },
        },
      }),
      density: { sg: 1.0068, warning_key: warning },
    });
    const app = createApp(() => h(BrewMeasurementDetail, { row: row.value, display }));
    const root = document.createElement("div");
    app.mount(root);
    onTestFinished(() => app.unmount());

    const text = (selector: string) =>
      Array.from(root.querySelectorAll(selector), (node) =>
        node.textContent!.replace(/\s+/gu, " ").trim(),
      );
    const summaryLabels = () => text(".sample-results dt");
    const readings = () => text(".readings dd");

    expect(summaryLabels()).toEqual(labels.slice(0, 2));
    expect(text(".readings-heading")).toEqual([labels[2]]);
    expect(text(".sample-results strong")).toEqual([`1${radix}7 °P`, `5${radix}00 pH`]);
    expect(text(".sample-results dd > span")).toEqual([`1${radix}007 SG`]);
    expect(readings()).toEqual([
      `2${radix}1234 % · 22${radix}125 °C`,
      `13${radix}2 °Bx`,
      `5${radix}004 pH`,
    ]);

    expect(root.querySelectorAll(`[data-code="${warning}"]`)).toHaveLength(1);
    expect(text(".warning .accessible")[0]).toContain(localization.state.get().t(warning));

    row.value = {
      ...fact({ ...base, hydrometer: { ...hydrometer, value: { value: 0, unit: "brix" } } }),
      density: { sg: 1 },
    };
    await nextTick();
    expect(summaryLabels()).toEqual([labels[0]]);
    expect(text(".sample-results strong")).toEqual(["0 °P"]);
    expect(text(".sample-results dd > span")).toEqual([`1${radix}000 SG`]);
    expect(readings()).toEqual([`0 % · 22${radix}125 °C`]);

    row.value = fact({ ...base, ph });
    await nextTick();
    expect(summaryLabels()).toEqual([labels[1]]);
    expect(readings()).toEqual([`5${radix}004 pH`]);

    const reason = "ui.density.temperature_outside_correction";
    row.value = { ...fact({ ...base, hydrometer }), density: { reason_key: reason } };
    await nextTick();
    expect(summaryLabels()).toEqual([]);
    expect(readings()).toEqual([`2${radix}1234 % · 22${radix}125 °C`]);
    expect(root.querySelectorAll(`[data-code="${reason}"]`)).toHaveLength(1);
    expect(text(".warning .accessible")[0]).toContain(localization.state.get().t(reason));
    expect(text(".warning")).toHaveLength(2);

    row.value = fact({
      ...base,
      hydrometer: {
        instrument: "stevenson_reeves_s1500",
        value: { value: Number("1.0524811234567893"), unit: "sg" },
        temperature: { value: 20, unit: "C" },
      },
      refractometer: {
        instrument: "refractometer_brix_atc_32",
        value: { value: 1e-40, unit: "brix" },
      },
    });
    await nextTick();
    expect(text(".reading-amount")).toEqual([
      `1${radix}0524811234567892 SG`,
      `0${radix}${"0".repeat(39)}1 °Bx`,
    ]);
    expect(text(".reading-amount > :last-child")).toEqual(["2 SG", "1 °Bx"]);

    const joint = row.value;
    row.value = { ...joint, density: { sg: 1.0142, warning_key: warning } };
    await nextTick();
    expect(text(".sample-results dd > span")).toEqual([`1${radix}014 SG`]);
    expect(text(".warning")).toHaveLength(1);
    expect(text(".warning .accessible")[0]).toContain(
      localization.state.get().translateDynamic("instruments.stevenson_reeves_s1500.title"),
    );

    for (const code of [
      "ui.density.reading_outside_table",
      "ui.density.invalid_corrected_density",
    ]) {
      row.value = { ...joint, density: { reason_key: code, warning_key: warning } };
      await nextTick();
      expect(root.querySelectorAll("[data-code]")).toHaveLength(2);
      expect(root.querySelectorAll(`[data-code="${code}"]`)).toHaveLength(1);
      expect(text(".sample-results strong")).toEqual([]);
    }
  },
);

it.each(["en", "ru"])(
  "distinguishes same-name historical anchors and grain positions in %s",
  async (language) => {
    const localization = createBreweryLocalization();
    await localization.setLocale(language);
    const display = journalDisplay(localization.state.get(), { language }, "UTC");
    const occurred_at = "2026-12-15T17:50:00Z";
    const base = { name: "A", occurred_at, yeast_index: null };
    const anchors = [
      {
        ...fact({ ...base, type: "transfer", stage: "transfer", id: "one" }),
        portion_label: "A · #1",
      },
      {
        ...fact({
          ...base,
          type: "fermenter_preparation",
          stage: "prepare_in_fermenter",
          id: "two",
        }),
        portion_label: "A · #2",
      },
    ];
    expect(anchors.map(display.label)).toEqual(["A · #1", "A · #2"]);
    const grain = { kind: "malt" as const, name: "Crystal" };
    const unsuitable = {
      ...fact({
        type: "operation_completed",
        action: "clarify_steeping",
        id: "one",
        stage: "mixing",
        occurred_at,
        steeping: { ingredient_index: 0, suitable: false },
      }),
      ingredient: grain,
    };
    const steeped = {
      ...fact({
        type: "operation_completed",
        action: "record_steeping",
        id: "two",
        stage: "mixing",
        occurred_at,
        steeping: { ingredient_index: 1, suitable: true, temperature_c: 68, duration_seconds: 900 },
      }),
      ingredient: grain,
    };
    expect(display.summary(unsuitable)).toContain("Crystal · #1");
    expect(display.summary(unsuitable)).toContain(language === "ru" ? "Не подходит" : "Unsuitable");
    expect(display.summary(steeped)).toContain("Crystal · #2");
    expect(display.summary(steeped)).toContain("68");
  },
);
