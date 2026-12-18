import { visibleFields } from "../forms/form-values";
import type { BreweryLocalization } from "../localization";
import {
  createQuantityFormatter,
  createRegionalNumberFormatter,
  quantityUnitLabel,
} from "../quantity-format";
import type { BrewState } from "../websocket/models.jsonschema";
import type { HomeAssistant } from "../websocket/home-assistant";

export type JournalStage = BrewState["journal"][number];
export type JournalEntry = JournalStage["entries"][number];
export type BrewCommand = BrewState["commands"][number];
export type BrewAction = Extract<BrewCommand, { kind: "action" }>;

export type BrewActionDetail = {
  text?: string;
  due?: { datetime: string; label: string };
  status?: boolean;
  warning?: boolean;
};

type Quantity = { value: number; unit: string };
const secondsPerUnit = { sec: 1, min: 60, hr: 3600, day: 86400, week: 604800 };

type TemperedVolume = { volume: Quantity; temperature: Quantity };

function isQuantity(value: unknown): value is Quantity {
  return (
    typeof value === "object" &&
    value !== null &&
    "value" in value &&
    typeof value.value === "number" &&
    "unit" in value &&
    typeof value.unit === "string"
  );
}

export function isTemperedVolume(value: unknown): value is TemperedVolume {
  return (
    typeof value === "object" &&
    value !== null &&
    "volume" in value &&
    isQuantity(value.volume) &&
    "temperature" in value &&
    isQuantity(value.temperature)
  );
}

type DisplayPreferences = {
  language: string;
  numberFormat?: string;
  timeFormat?: NonNullable<HomeAssistant["locale"]>["time_format"];
};

export function brewDisplay(
  i18n: BreweryLocalization,
  preferences: DisplayPreferences,
  zone: string,
) {
  const format = createQuantityFormatter(i18n, preferences.language, preferences.numberFormat);
  const localize = i18n.translateOptional;
  const dateTime = new Intl.DateTimeFormat(preferences.language, {
    timeZone: zone,
    dateStyle: "short",
    timeStyle: "medium",
    hour12:
      preferences.timeFormat === "12" ? true : preferences.timeFormat === "24" ? false : undefined,
  });
  const timeFormat = preferences.timeFormat;
  const plannedTime = new Intl.DateTimeFormat(preferences.language, {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle:
      timeFormat === "24"
        ? "h23"
        : timeFormat === "12"
          ? "h12"
          : timeFormat === "system"
            ? new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hourCycle
            : undefined,
  });
  const [hours, minutes, seconds] = (["hour", "minute", "second"] as const).map(
    (unit) =>
      new Intl.NumberFormat(preferences.language, { style: "unit", unit, unitDisplay: "short" }),
  ) as [Intl.NumberFormat, Intl.NumberFormat, Intl.NumberFormat];

  const clockMinutes = new Intl.NumberFormat(preferences.language, { minimumIntegerDigits: 2 });
  const clockHours = new Intl.NumberFormat(preferences.language);

  function quantity(
    value: unknown,
    context: "source" | "ingredientDose" | "spargeRemainder" = "source",
    labelKey?: string,
  ) {
    if (!isQuantity(value)) return;
    const unit = labelKey
      ? quantityUnitLabel(i18n, value.unit, labelKey)
      : value.unit === "C" || value.unit === "F"
        ? i18n.t(`units.temperature.${value.unit}`)
        : value.unit === "W"
          ? i18n.t("units.power.W")
          : undefined;
    return unit
      ? `${format.quantity({ value: value.value, unit: "1" }, context)} ${unit}`
      : format.quantity({ value: value.value, unit: value.unit }, context);
  }

  const measurementFormats = new Map<string, Intl.NumberFormat>(
    (
      [
        ["sg", 3, 3],
        ["pH", 2, 2],
        ["plato", 0, 1],
        ["brix", 0, 1],
        ["C", 0, 1],
        ["F", 0, 1],
        ["l", 0, 1],
        ["ml", 0, 0],
      ] as const
    ).map(([unit, minimum, maximum]) => [
      unit,
      createRegionalNumberFormatter(preferences.language, preferences.numberFormat, {
        minimumFractionDigits: minimum,
        maximumFractionDigits: maximum,
      }),
    ]),
  );

  function measurement(value: unknown) {
    if (value == null) return "—";
    if (!isQuantity(value) || !Number.isFinite(value.value)) return i18n.t("ui.states.unavailable");
    const decimal = measurementFormats.get(value.unit === "ph" ? "pH" : value.unit);
    if (!decimal) return quantity(value);
    const label =
      value.unit === "C" || value.unit === "F"
        ? i18n.t(`units.temperature.${value.unit}`)
        : value.unit.toLowerCase() === "ph"
          ? ""
          : quantityUnitLabel(i18n, value.unit);
    const step = 10 ** -decimal.resolvedOptions().maximumFractionDigits!;
    const text =
      value.value !== 0 && Math.abs(value.value) < step / 2
        ? `${value.value < 0 ? "> " : "< "}${decimal.format(Math.sign(value.value) * step)}`
        : decimal.format(value.value);
    return label ? `${text} ${label}` : text;
  }

  function requiredLabel(key: string, fallback: string, values?: Record<string, string>) {
    const label = i18n.translateDynamic(key, values);
    return label === key ? fallback : (label ?? fallback);
  }

  function command(stage: string, name: string, amount?: string) {
    const values = { amount: amount ?? "" };
    if (name === "add_sparge_water" && !amount)
      return i18n.t("brew.actions.add_sparge_water") ?? name;
    return (
      localize(`process.stages.${stage}.commands.${name}.title`, values) ??
      requiredLabel(`process.common_commands.${name}.title`, name, values)
    );
  }

  function temperedVolume(pair: TemperedVolume, context: "calculatedWater" | "measuredVolume") {
    return i18n.t("brew.messages.volume_at_reference", {
      volume: format.quantity(pair.volume, context) ?? "",
      temperature: quantity(pair.temperature) ?? "",
    });
  }

  function spargeVolumes(added: number, planned: number, remaining: number) {
    return {
      actual: format.number(added, "l", "calculatedWater"),
      planned: format.quantity({ value: planned, unit: "l" }, "calculatedWater"),
      remaining: format.quantity({ value: remaining, unit: "l" }, "calculatedWater"),
    };
  }

  function volumeAtReference(
    liters: number,
    context: "calculatedWater" | "measuredVolume" = "measuredVolume",
  ) {
    return temperedVolume(
      { volume: { value: liters, unit: "l" }, temperature: { value: 20, unit: "C" } },
      context,
    );
  }

  function hint(key: string, args: Record<string, unknown>) {
    const values: Record<string, string | number> = {};
    for (const [name, value] of Object.entries(args)) {
      if (typeof value === "number") values[name] = value;
      else if (typeof value === "string")
        values[name] =
          name === "vessel"
            ? (localize(`water.vessels.${value}.title`) ?? value)
            : name === "salt"
              ? (localize(`salts.${value}.title`) ?? value)
              : value;
      else {
        const amount = quantity(value, "ingredientDose");
        if (amount !== undefined) values[name] = amount;
      }
    }
    return localize(`process.hints.${key}`, values) ?? i18n.translateDynamic(key, values);
  }

  const fractionalSeconds = new Intl.NumberFormat(preferences.language, {
    style: "unit",
    unit: "second",
    unitDisplay: "short",
    maximumSignificantDigits: 17,
  });

  function timing(action: BrewAction, row: BrewAction["timing"][number]) {
    const field = action.form.schema.find((field) => field.name === "recipe_addition_index");
    const option =
      field && "selector" in field && "select" in field.selector
        ? field.selector.select.options.find(
            ({ value }) => value === String(row.recipe_addition_index),
          )
        : undefined;
    let relative: string | undefined;
    if (row.timing) {
      const { offset, relative_to } = row.timing;
      const direction = offset.value === 0 ? "at" : offset.value < 0 ? "before" : "after";
      const condition = `${direction}_${relative_to}`;
      const duration = offsetDuration(Math.abs(offset.value), secondsPerUnit[offset.unit]);
      relative = requiredLabel(`process.timing.${condition}`, `${condition} · ${duration}`, {
        duration,
      });
    }
    return [option?.label, relative].filter(Boolean).join(" · ");
  }

  function offsetDuration(value: number, unitSeconds: number) {
    // Decompose the decimal offset before converting to seconds, so subtraction
    // of whole minutes cannot magnify binary rounding in the remainder.
    const [mantissa, exponent = "0"] = value.toString().split("e");
    const [whole, fraction = ""] = mantissa.split(".");
    const decimalPlaces = fraction.length - Number(exponent);
    const scale = 10n ** BigInt(Math.max(0, decimalPlaces));
    const ticks =
      BigInt(whole + fraction) * BigInt(unitSeconds) * 10n ** BigInt(Math.max(0, -decimalPlaces));
    const secondTicks = ticks % (60n * scale);
    const second = Number(`${secondTicks}e-${Math.max(0, decimalPlaces)}`);
    return durationParts(Number(ticks / scale), second, fractionalSeconds);
  }

  function durationParts(elapsed: number, second: number, secondFormatter: Intl.NumberFormat) {
    const hour = Math.floor(elapsed / 3600);
    const minute = Math.floor(elapsed / 60) % 60;
    return [
      hour ? hours.format(hour) : "",
      minute ? minutes.format(minute) : "",
      second || (!hour && !minute) ? secondFormatter.format(second) : "",
    ]
      .filter(Boolean)
      .join(" ");
  }

  function duration(elapsed: number) {
    return durationParts(elapsed, Math.floor(elapsed) % 60, seconds);
  }

  const programMinutes = new Intl.NumberFormat(preferences.language, {
    style: "unit",
    unit: "minute",
    unitDisplay: "short",
  });

  const programMinuteUnit = programMinutes
    .formatToParts(0)
    .find(({ type }) => type === "unit")!.value;
  const programSecondUnit = seconds.formatToParts(0).find(({ type }) => type === "unit")!.value;
  const clockSeconds = createRegionalNumberFormatter(
    preferences.language,
    preferences.numberFormat,
    {
      minimumIntegerDigits: 2,
      useGrouping: false,
    },
  );

  function programTime(elapsed: number | null) {
    if (elapsed === null) return { compact: "—", label: "—" };
    // Program timings are whole seconds. A clock remainder avoids a repeating decimal in minutes.
    const minute = format.number(Math.floor(elapsed / 60), "min", "source");
    const second = elapsed % 60;
    const label = `${minute} ${programMinuteUnit}`;
    return second
      ? {
          compact: `${minute}:${clockSeconds.format(second)}`,
          label: `${label} ${format.number(second, "sec", "source")} ${programSecondUnit}`,
        }
      : { compact: minute, label };
  }

  function additionCondition(position: NonNullable<BrewState["additions"]>[number]) {
    const { phase, from_start_seconds: start, to_end_seconds: end, temperature } = position;
    if (phase === "cooling" && start !== null) {
      return [localize("process.stages.cooling.title"), quantity(temperature)]
        .filter(Boolean)
        .join(" · ");
    }
    if (phase === "boil" && (start !== null || end !== null)) {
      const time =
        start !== null && end !== null ? (elapsed: number) => programTime(elapsed).label : duration;
      return [
        start === null ? undefined : `${i18n.t("brew.preparation.from_start")} ${time(start)}`,
        end === null ? undefined : `${i18n.t("brew.preparation.to_end")} ${time(end)}`,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    if (start !== null) return duration(start);
    if (position.step !== null && position.step_offset_seconds !== null) {
      return i18n.t(
        phase === "boil"
          ? "process.timing.before_boil_step_end"
          : "process.timing.after_mash_step_start",
        { step: position.step, duration: duration(position.step_offset_seconds) },
      );
    }
    return i18n.t("process.timing.incomplete");
  }

  return {
    quantity,
    measurement,
    command,
    volumeAtReference,
    spargeVolumes,
    temperedVolume,
    hint,
    timing,
    stage: (name: string) => requiredLabel(`process.stages.${name}.title`, name),
    time: (value: string) =>
      Number.isFinite(Date.parse(value))
        ? dateTime.format(new Date(value))
        : i18n.t("ui.states.unavailable"),
    plannedTime: (value: string) =>
      Number.isFinite(Date.parse(value)) ? plannedTime.format(new Date(value)) : undefined,
    timer: (elapsed: number) =>
      `${clockHours.format(Math.floor(elapsed / 3600))}:${clockMinutes.format(Math.floor(elapsed / 60) % 60)}`,
    duration,
    programTime,
    programMinuteUnit,
    additionCondition,
  };
}

export function journalDisplay(
  i18n: BreweryLocalization,
  preferences: DisplayPreferences,
  zone: string,
) {
  const display = brewDisplay(i18n, preferences, zone);
  const clock = new Intl.DateTimeFormat(preferences.language, {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const clockTime = (instant: string) => clock.format(new Date(instant));

  function icon({ entry }: JournalEntry) {
    switch (entry.type) {
      case "transition":
        return "mdi:arrow-right";
      case "operation_completed":
        return "mdi:check";
      case "note":
        return "mdi:note-text";
      case "sample":
        return "mdi:flask-outline";
      case "measurement":
        return ["volume", "mash_water_volume", "temperature"].includes(entry.metric)
          ? "mdi:thermometer-water"
          : "mdi:flask-outline";
      case "ingredient_added":
        switch (entry.ingredient_kind) {
          case "acid":
            return "mdi:eyedropper";
          case "hop":
            return "mdi:hops";
          case "malt":
            return "mdi:barley";
          default:
            return "mdi:plus";
        }
      case "sparge_water_added":
      case "top_up_water_added":
        return "mdi:water-plus";
      case "boil_conditions":
        return "mdi:fire";
      case "transfer":
        return "mdi:transfer";
    }
  }

  function label(row: JournalEntry) {
    const { entry } = row;
    const t = i18n.translateDynamic;
    if (entry.type === "transition") return display.stage(entry.to);
    if (entry.type === "transfer" && entry.name) return entry.name;
    if (entry.type === "operation_completed") return display.command(entry.stage, entry.action);
    if (entry.type === "measurement")
      return [
        t(`brew.measurements.${entry.metric}.title`),
        "checkpoint" in entry && entry.checkpoint
          ? t(`brew.checkpoints.${entry.checkpoint}.title`)
          : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
    if (entry.type === "sample")
      return [
        t("brew.journal.types.sample.title"),
        entry.checkpoint ? t(`brew.checkpoints.${entry.checkpoint}.title`) : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
    return t(`brew.journal.types.${entry.type}.title`);
  }

  function sourceReading(
    row: JournalEntry,
    value: Quantity,
    kind?: "hydrometer" | "refractometer" | "ph",
  ) {
    if (value.unit !== "brix") return display.quantity(value);
    // Standalone historical readings have no instrument principle in the entry.
    // Their edit form already resolves the scale from the pinned profile.
    const selector =
      kind === undefined
        ? visibleFields(row.form.schema, row.form.data).find(({ name }) => name === "value")
            ?.selector
        : undefined;
    const labelKey =
      kind === "hydrometer"
        ? "units.sugar_mass_fraction"
        : selector && "number" in selector
          ? selector.number.unit_label_key
          : undefined;
    return display.quantity(value, "source", labelKey);
  }

  function densityMessages({ density }: JournalEntry) {
    return [
      density?.warning_key,
      density && "reason_key" in density ? density.reason_key : undefined,
    ].flatMap((key) => (key ? [i18n.translateDynamic(key)] : []));
  }

  function measurementDetail(row: JournalEntry) {
    const { entry, density } = row;
    const { measurement, quantity } = display;
    const sg = density && "sg" in density ? density.sg : undefined;
    // ASBC sucrose polynomial, also used for extract_from_sg in the domain.
    // Keep the exact water reference point in the display.
    const plato =
      sg === undefined
        ? undefined
        : sg === 1
          ? 0
          : ((135.997 * sg - 630.272) * sg + 1111.14) * sg - 616.868;
    const ph =
      entry.type === "sample"
        ? entry.ph?.value
        : entry.type === "measurement" && entry.metric === "ph"
          ? entry.value
          : undefined;
    const readings = (["hydrometer", "refractometer", "ph"] as const).flatMap((kind) => {
      const reading = entry.type === "sample" ? entry[kind] : undefined;
      if (!reading) return [];
      return [
        {
          key: kind as string,
          instrument: i18n.translateDynamic(`instruments.${reading.instrument}.title`),
          amount: sourceReading(row, reading.value, kind),
          temperature: "temperature" in reading ? quantity(reading.temperature) : undefined,
        },
      ];
    });
    let amount: string | undefined;
    let temperature: string | undefined;
    if (entry.type === "measurement") {
      if ("volume" in entry.value) {
        amount = measurement(entry.value.volume);
        temperature = measurement(entry.value.temperature);
      } else if (entry.metric === "density" || entry.metric === "ph") {
        readings.push({
          key: entry.metric,
          instrument:
            "instrument" in entry
              ? i18n.translateDynamic(`instruments.${entry.instrument}.title`)
              : undefined,
          amount: sourceReading(row, entry.value),
          temperature: "temperature" in entry ? quantity(entry.temperature) : undefined,
        });
      } else {
        amount = measurement(entry.value);
      }
    }
    return {
      plato: plato === undefined ? undefined : measurement({ value: plato, unit: "plato" }),
      sg: sg === undefined ? undefined : measurement({ value: sg, unit: "sg" }),
      ph: ph && `${measurement(ph)} pH`,
      amount,
      temperature,
      readings,
      messages: densityMessages(row),
    };
  }

  function facts(
    row: JournalEntry,
    { includeDensity = true, includePh = true, includeNormalized = true, compact = false } = {},
  ) {
    const { entry } = row;
    const { quantity } = display;
    const t = i18n.translateDynamic;
    const densityFacts = () => [
      includeNormalized && row.density && "sg" in row.density
        ? quantity({ value: row.density.sg, unit: "sg" })
        : undefined,
      ...densityMessages(row),
    ];
    const volume = (v: { volume: unknown; temperature: unknown }) => [
      quantity(v.volume),
      quantity(v.temperature),
    ];
    switch (entry.type) {
      case "sample":
        return [
          ...[
            ...(includeDensity ? (["hydrometer", "refractometer"] as const) : []),
            ...(includePh ? (["ph"] as const) : []),
          ].flatMap((kind) => {
            const reading = entry[kind];
            return reading
              ? [
                  t(`instruments.${reading.instrument}.title`),
                  sourceReading(row, reading.value, kind),
                  "temperature" in reading ? quantity(reading.temperature) : undefined,
                ]
              : [];
          }),
          ...(includeDensity ? densityFacts() : []),
        ];
      case "measurement":
        if ("volume" in entry.value) return volume(entry.value);
        return [
          entry.metric === "density" ? sourceReading(row, entry.value) : quantity(entry.value),
          "temperature" in entry ? quantity(entry.temperature) : undefined,
          "instrument" in entry ? t(`instruments.${entry.instrument}.title`) : undefined,
          ...(includeDensity ? densityFacts() : []),
        ];
      case "transfer":
        return [
          ...(entry.volume
            ? volume(entry.volume)
            : [quantity(entry.measured_volume), quantity(entry.temperature)]),
          compact ? undefined : entry.fermentation_device_id,
          row.yeast_name ??
            (entry.yeast_index === null ? t("brew.journal.fields.yeast_unpitched") : undefined),
          entry.yeast_occurred_at
            ? (compact ? clockTime : display.time)(entry.yeast_occurred_at)
            : undefined,
        ];
      case "sparge_water_added":
      case "top_up_water_added":
        return volume(entry.volume);
      case "boil_conditions":
        return [
          quantity({ value: entry.power_w, unit: "W" }),
          entry.lid_open === undefined
            ? undefined
            : t(`brew.journal.fields.lid_position_${entry.lid_open ? "open" : "closed"}`),
        ];
      case "ingredient_added":
        return entry.ingredient_kind === "acid"
          ? [t(`brew.acids.${entry.ingredient}.title`), quantity(entry.amount)]
          : [
              row.ingredient?.name,
              quantity(
                entry.amount ?? (compact ? undefined : row.ingredient?.amount),
                "ingredientDose",
              ),
              row.boil_seconds === undefined ? undefined : display.duration(row.boil_seconds),
            ];
      default:
        return [];
    }
  }
  function summary(row: JournalEntry) {
    return facts(row, { compact: true }).filter(Boolean).join(" · ");
  }

  function description(row: JournalEntry) {
    return [clockTime(row.entry.occurred_at), label(row), summary(row), row.entry.text]
      .filter(Boolean)
      .join(" · ");
  }

  return {
    ...display,
    label,
    facts,
    sourceReading,
    measurementDetail,
    sampleLabels: {
      density: i18n.t("brew.measurements.density.title"),
      acidity: i18n.t("brew.sample.result_acidity"),
      readings: i18n.t("brew.sample.result_readings"),
    },
    icon,
    clockTime,
    summary,
    description,
  };
}
