import { fermentableAppearanceKind, ingredientAppearance } from "../recipe/ingredient-appearance";
import { createEventTimeFormatter } from "../../shared/formatting/date-time-format";
import { visibleFields } from "../../shared/forms/form-values";
import type { BreweryLocalization } from "../../shared/localization/localization";
import {
  calculatedIngredientContext,
  createQuantityFormatter,
  createRegionalNumberFormatter,
  quantityUnitLabel,
} from "../../shared/formatting/quantity-format";
import type { BrewState } from "../../websocket/models.jsonschema";
import type { HomeAssistant } from "../../websocket/home-assistant";

export type JournalStage = BrewState["journal"][number];
export type JournalEntry = JournalStage["entries"][number];
export type BrewCommand = BrewState["commands"][number];
export type BrewAction = Extract<BrewCommand, { kind: "action" }>;

export type BrewActionDetail = {
  text?: string;
  due?: { datetime: string; label: string };
  diagnostic?: ReturnType<typeof densityDiagnostic>;
  blockingReason?: boolean;
};

export function warningDescription(i18n: BreweryLocalization, message: string) {
  return `${i18n.translateDynamic("brew.messages.warning_label")} · ${message}`;
}

export function densityDiagnostic(i18n: BreweryLocalization, code: string, instrument?: string) {
  const full = i18n.translateDynamic(code) ?? code;
  const short = i18n.translateOptional(`${code}_short`) ?? full;
  const qualify = (message: string) => (instrument ? `${instrument} · ${message}` : message);
  return { code, text: qualify(short), description: qualify(full) };
}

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
  soda = false,
) {
  const format = createQuantityFormatter(i18n, preferences.language, preferences.numberFormat);
  const localize = i18n.translateOptional;
  const eventTime = createEventTimeFormatter(preferences.language, zone);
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
    context: Parameters<typeof format.quantity>[1] = "source",
    labelKey?: string,
  ) {
    if (!isQuantity(value)) return;
    if (!labelKey && !(context === "source" && value.unit === "pH")) {
      return format.quantity(value, context);
    }
    const unit = labelKey ? quantityUnitLabel(i18n, value.unit, labelKey) : "pH";
    return `${format.number(value.value, value.unit, context)} ${unit}`;
  }

  function measurement(value: unknown) {
    if (value == null) return "—";
    if (!isQuantity(value) || !Number.isFinite(value.value)) return i18n.t("ui.states.unavailable");
    return quantity(value, "measurement");
  }

  function requiredLabel(key: string, fallback: string, values?: Record<string, string>) {
    const label = i18n.translateDynamic(key, values);
    return label === key ? fallback : (label ?? fallback);
  }

  function command(stage: string, name: string, amount?: string) {
    if (name === "add_gravity_ingredient")
      return stage === "boil"
        ? (i18n.t("brew.messages.add_extract") ?? name)
        : requiredLabel("brew.journal.types.gravity_ingredient_added.title", name);
    const values = { amount: amount ?? "" };
    if (name === "add_sparge_water" && !amount)
      return i18n.t("brew.actions.add_sparge_water") ?? name;
    return (
      localize(`process.stages.${stage}.commands.${name}.title`, values) ??
      requiredLabel(`process.common_commands.${name}.title`, name, values)
    );
  }

  function temperedVolume(
    pair: TemperedVolume,
    context: "calculatedWater" | "measuredVolume" | "topUp",
  ) {
    return i18n.t("brew.messages.volume_at_reference", {
      volume: format.quantity(pair.volume, context) ?? "",
      temperature: quantity(pair.temperature, "brewReport") ?? "",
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
    return [option?.label, relativeTiming(row.timing)].filter(Boolean).join(" · ");
  }

  function relativeTiming(timing: BrewAction["timing"][number]["timing"] | undefined) {
    if (!timing) return undefined;
    const { offset, relative_to } = timing;
    const direction = offset.value === 0 ? "at" : offset.value < 0 ? "before" : "after";
    const condition = `${direction}_${relative_to}`;
    const duration = offsetDuration(Math.abs(offset.value), secondsPerUnit[offset.unit]);
    return requiredLabel(`process.timing.${condition}`, `${condition} · ${duration}`, { duration });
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

  function boilSchedule(elapsed: number | null, due: string | null | undefined) {
    if (elapsed === null) return undefined;
    const offset = programTime(elapsed).label;
    const clock = due && Number.isFinite(Date.parse(due)) ? plannedTime.format(new Date(due)) : "";
    return {
      text: [offset, clock].filter(Boolean).join(" · "),
      accessible: [
        i18n.t("brew.messages.boil_planned_offset", { offset }),
        clock && i18n.t("brew.messages.boil_planned_clock", { clock }),
      ]
        .filter(Boolean)
        .join(" · "),
    };
  }

  type ManualAddition = NonNullable<BrewState["manual_additions"]>[number];
  function authorCondition(timing: ManualAddition["timing"], phase?: ManualAddition["phase"]) {
    const time = quantity(timing.time);
    let timeLabel = time;
    if (time && timing.use === "add_to_boil" && timing.step === undefined) {
      timeLabel =
        timing.time?.value === 0
          ? i18n.t("brew.preparation.manual_at_boil_end")
          : i18n.t("brew.preparation.manual_before_boil_end", { time });
    } else if (time && phase) {
      const anchor = phase === "boil" || phase === "cooling" ? "to_end" : "from_start";
      timeLabel = `${i18n.t(`brew.preparation.${anchor}`)} ${time}`;
    }
    return [
      timeLabel,
      timing.step === undefined
        ? undefined
        : i18n.t("brew.preparation.manual_step", { step: timing.step }),
      timing.duration &&
        i18n.t("brew.preparation.manual_duration", { duration: quantity(timing.duration) ?? "" }),
      quantity(timing.pH),
      quantity(timing.specific_gravity),
      timing.continuous && i18n.t("brew.preparation.manual_continuous"),
    ]
      .filter(Boolean)
      .join(" · ");
  }

  function interpretedMash(timing: ManualAddition["timing"], phase?: ManualAddition["phase"]) {
    return phase === "mixing" && timing.use === "add_to_mash"
      ? i18n.t("brew.preparation.interpreted_mash")
      : undefined;
  }

  function additionCondition(position: NonNullable<BrewState["additions"]>[number]) {
    const { phase, from_start_seconds: start, to_end_seconds: end, temperature } = position;
    if (position.author_condition) {
      const condition = position.author_condition;
      const interpreted = interpretedMash(condition, phase);
      const manual =
        start === null &&
        (!interpreted ||
          Boolean(
            condition.time ||
            condition.duration ||
            condition.pH ||
            condition.specific_gravity ||
            condition.continuous ||
            condition.step !== undefined,
          ));
      return [
        authorCondition(condition, phase),
        interpreted,
        manual && i18n.t("brew.preparation.manual_timing"),
      ]
        .filter(Boolean)
        .join(" · ");
    }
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
    if (phase === "mixing" || phase === "heating") return "";
    return i18n.t("process.timing.incomplete");
  }

  return {
    quantity,
    authorCondition,
    interpretedMash,
    measurement,
    command,
    volumeAtReference,
    spargeVolumes,
    temperedVolume,
    hint,
    timing,
    stage: (name: string) => {
      if (soda && name === "mixing") return requiredLabel("carbonation.juice_mixing", name);
      return name === "mixing" || name === "heating"
        ? requiredLabel(`brew.preparation.${name}`, name)
        : requiredLabel(`process.stages.${name}.title`, name);
    },
    eventTime: (value: string) => eventTime(value) ?? "—",
    plannedTime: (value: string) =>
      Number.isFinite(Date.parse(value)) ? plannedTime.format(new Date(value)) : undefined,
    timer: (elapsed: number) =>
      `${clockHours.format(Math.floor(elapsed / 3600))}:${clockMinutes.format(Math.floor(elapsed / 60) % 60)}`,
    duration,
    programTime,
    boilSchedule,
    relativeTiming,
    programMinuteUnit,
    additionCondition,
    additionAmount: (addition: NonNullable<BrewState["additions"]>[number]) =>
      quantity(addition.amount, addition.kind === "malt" ? "grain" : "ingredientDose"),
  };
}

export function journalDisplay(
  i18n: BreweryLocalization,
  preferences: DisplayPreferences,
  zone: string,
  soda = false,
) {
  const display = brewDisplay(i18n, preferences, zone, soda);
  // Only format the initial planned dose. BreweryForm keeps the exact number until edited.
  function plannedDoseFormatter({ entry, ingredient }: JournalEntry) {
    const plan = ingredient?.amount;
    if (
      entry.type !== "ingredient_added" ||
      entry.ingredient_kind === "acid" ||
      !isQuantity(plan) ||
      entry.amount?.unit !== plan.unit ||
      entry.amount.value !== plan.value
    )
      return undefined;
    const { language, numberFormat } = preferences;
    const format = createQuantityFormatter(i18n, language, numberFormat, {
      useGrouping: false,
      numberingSystem: "latn",
    });
    const context = calculatedIngredientContext(
      plan.unit,
      entry.ingredient_kind === "malt" ? "grain" : "ingredientDose",
    );
    return (value: number) => format.number(value, plan.unit, context);
  }

  function icon({ entry, ingredient }: JournalEntry) {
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
      case "gravity_ingredient_added":
        return "mdi:plus";
      case "ingredient_added":
        switch (entry.ingredient_kind) {
          case "acid":
            return "mdi:eyedropper";
          case "hop":
            return "mdi:hops";
          case "malt":
            return "mdi:barley";
          case "fermentable":
            return ingredientAppearance(
              fermentableAppearanceKind(
                typeof ingredient?.type === "string" ? ingredient.type : undefined,
              ),
              false,
            ).icon;
          default:
            return "mdi:plus";
        }
      case "mash_water_added":
      case "sparge_water_added":
      case "top_up_water_added":
        return "mdi:water-plus";
      case "boil_conditions":
        return "mdi:fire";
      case "transfer":
        return "mdi:transfer";
      case "fermenter_preparation":
        return "mdi:beaker-outline";
    }
  }

  function label(row: JournalEntry) {
    const title = entryLabel(row);
    const { entry } = row;
    const portion = row.portion_label ?? entry.portion;
    if ((entry.type === "transfer" || entry.type === "fermenter_preparation") && row.portion_label)
      return row.portion_label;
    return portion && !("portion_name" in entry)
      ? [title, portion].filter(Boolean).join(" · ")
      : title;
  }

  function entryLabel(row: JournalEntry) {
    const { entry } = row;
    const t = i18n.translateDynamic;
    if (entry.type === "transition") {
      const stage = display.stage(entry.to);
      return entry.water_composition
        ? [stage, t(`carbonation.water_composition_${entry.water_composition}`)]
            .filter(Boolean)
            .join(" · ")
        : stage;
    }
    if (entry.type === "measurement" && "automatic" in entry && entry.automatic)
      return t("brew.preparation.automatic_temperature");
    if ((entry.type === "transfer" || entry.type === "fermenter_preparation") && entry.name)
      return entry.name;
    if (entry.type === "operation_completed" && entry.action === "insert_chiller")
      return t("brew.preparation.chiller_installed");
    if (entry.type === "operation_completed" && entry.portion_name)
      return [display.command(entry.stage, entry.action), row.portion_label ?? entry.portion_name]
        .filter(Boolean)
        .join(" · ");
    if (entry.type === "operation_completed") return display.command(entry.stage, entry.action);
    if (
      entry.type === "measurement" &&
      (entry.stage === "water_mineralization" || entry.stage === "water_cooling") &&
      (entry.metric === "volume" || entry.metric === "temperature")
    ) {
      return i18n.t(`brew.journal.fields.${entry.metric}`);
    }
    if (entry.type === "measurement")
      return [
        i18n.translateOptional(`brew.fact_labels.${entry.metric}`) ??
          t(`brew.measurements.${entry.metric}.title`),
        "checkpoint" in entry && entry.checkpoint
          ? t(`brew.checkpoints.${entry.checkpoint}.title`)
          : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
    if (entry.type === "sparge_water_added" && ["mixing", "cooling"].includes(entry.stage))
      return display.command(entry.stage, "add_dilution_water");
    if (entry.type === "sample") {
      const checkpoint =
        entry.checkpoint &&
        i18n.translateOptional(`brew.fact_labels.${entry.stage}_${entry.checkpoint}_sample`);
      return (
        checkpoint ??
        [
          t("brew.fact_labels.sample"),
          entry.checkpoint ? t(`brew.checkpoints.${entry.checkpoint}.title`) : undefined,
        ]
          .filter(Boolean)
          .join(" · ")
      );
    }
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

  function densityMessages({ entry, density }: JournalEntry) {
    const warning = density?.warning_key;
    const reason = density && "reason_key" in density ? density.reason_key : undefined;
    // The sample recommendation is for its hydrometer. If neither instrument
    // normalizes, the server returns the first attempted instrument's reason.
    const primary =
      entry.type === "sample"
        ? (entry.hydrometer ?? entry.refractometer)?.instrument
        : "instrument" in entry
          ? entry.instrument
          : undefined;
    const recommendation = entry.type === "sample" ? entry.hydrometer?.instrument : primary;
    const message = (code: string, instrument?: string) =>
      densityDiagnostic(
        i18n,
        code,
        instrument && i18n.translateDynamic(`instruments.${instrument}.title`),
      );
    return [
      ...(warning && recommendation && warning !== reason
        ? [message(warning, recommendation)]
        : []),
      ...(reason ? [message(reason, primary)] : []),
    ];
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
        amount = quantity(entry.value.volume, "sourceReading");
        temperature = quantity(entry.value.temperature, "sourceReading");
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
        amount = quantity(entry.value, "sourceReading");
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
        ? display.measurement({ value: row.density.sg, unit: "sg" })
        : undefined,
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
      case "fermenter_preparation":
        return [
          ...(entry.type === "transfer" && entry.volume
            ? volume(entry.volume)
            : [quantity(entry.measured_volume), quantity(entry.temperature)]),
          compact || entry.type !== "transfer" ? undefined : entry.fermentation_device_id,
          row.yeast_name ??
            (entry.yeast_index === null ? t("brew.journal.fields.yeast_unpitched") : undefined),
          entry.yeast_occurred_at ? display.eventTime(entry.yeast_occurred_at) : undefined,
        ];
      case "mash_water_added":
      case "sparge_water_added":
        return volume(entry.volume);
      case "top_up_water_added":
        return [
          ...volume(entry.volume),
          entry.from_reserve ? t("brew.journal.fields.from_reserve") : undefined,
        ];
      case "boil_conditions":
        return [
          quantity({ value: entry.power_w, unit: "W" }),
          entry.lid_open === undefined
            ? undefined
            : t(`brew.journal.fields.lid_position_${entry.lid_open ? "open" : "closed"}`),
        ];
      case "gravity_ingredient_added":
        return [entry.name, quantity(entry.amount)];
      case "ingredient_added":
        return entry.ingredient_kind === "acid"
          ? [t(`brew.acids.${entry.ingredient}.title`), quantity(entry.amount, "liquidAcidDose")]
          : [
              row.actual_hop_name ?? row.ingredient?.name,
              quantity(
                entry.amount ?? (compact ? undefined : row.ingredient?.amount),
                "ingredientDose",
              ),
              row.boil_seconds === undefined ? undefined : display.duration(row.boil_seconds),
            ];
      case "operation_completed":
        if (!entry.steeping) return [];
        const position = [row.ingredient?.name, `#${entry.steeping.ingredient_index + 1}`]
          .filter(Boolean)
          .join(" · ");
        return entry.steeping.suitable
          ? [
              position,
              t("brew.journal.fields.suitable"),
              quantity({ value: entry.steeping.temperature_c, unit: "C" }),
              entry.steeping.duration_seconds === undefined
                ? undefined
                : display.duration(entry.steeping.duration_seconds),
            ]
          : [position, t("brew.journal.fields.unsuitable")];
      default:
        return [];
    }
  }
  function summary(row: JournalEntry) {
    return facts(row, { compact: true }).filter(Boolean).join(" · ");
  }

  function description(row: JournalEntry) {
    return [display.eventTime(row.entry.occurred_at), label(row), summary(row), row.entry.text]
      .filter(Boolean)
      .join(" · ");
  }

  return {
    ...display,
    plannedDoseFormatter,
    label,
    facts,
    sourceReading,
    measurementDetail,
    densityMessages,
    normalizedUnavailable:
      i18n.translateDynamic("brew.messages.normalized_density_unavailable") ?? "",
    warningDescription: (message: string) => warningDescription(i18n, message),
    sampleLabels: {
      density: i18n.t("brew.measurements.density.title"),
      acidity: i18n.t("brew.sample.result_acidity"),
      readings: i18n.t("brew.sample.result_readings"),
    },
    icon,
    summary,
    description,
  };
}
