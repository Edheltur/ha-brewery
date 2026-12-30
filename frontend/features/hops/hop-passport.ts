import type { Commands } from "../../websocket/models.jsonschema";

type PackageCommand = Commands["brewery/hop_packages/create"];
export type HopPassport = PackageCommand["result"];
export type HopFacts = PackageCommand["request"]["facts"];
export type HopSelection = PackageCommand["request"]["selection"];
export type HopCandidate = Commands["brewery/hop_packages/search"]["result"][number];
export type HopDate = NonNullable<HopFacts["retail_repacked"] | HopFacts["purchased"]>;

export function passportDisplayKey(facts: HopFacts) {
  return JSON.stringify([
    facts.name,
    facts.declared_aa_pct,
    facts.growing_origin?.country_code,
    facts.harvest_year?.value,
    facts.retail_repacked?.value,
    facts.purchased?.value,
  ]);
}

export type PassportNumbers = ReadonlyMap<string, { name: string; number: number }>;

export function passportNameNumbers(passports: readonly HopPassport["package"][]): PassportNumbers {
  const groups = new Map<string, Set<string>>();
  for (const {
    id,
    facts: { name },
  } of passports) {
    const group = groups.get(name) ?? new Set<string>();
    group.add(id);
    groups.set(name, group);
  }
  const numbers = new Map<string, { name: string; number: number }>();
  for (const [name, group] of groups) {
    if (group.size < 2) continue;
    [...group].sort().forEach((id, index) => numbers.set(id, { name, number: index + 1 }));
  }
  return numbers;
}

const agingReasons = {
  brew_before_purchase: "purchase_after_observation",
  retail_after_purchase_or_observation: "retail_after_limit",
  industrial_after_retail_purchase_or_observation: "industrial_after_limit",
  date_before_harvest_year: "before_harvest",
  missing_purchase: "missing_purchase",
  missing_start: "missing_start",
} as const;

export function hopAgingReason(reason?: string) {
  return reason && Object.hasOwn(agingReasons, reason)
    ? agingReasons[reason as keyof typeof agingReasons]
    : undefined;
}

export function samePassportValue(first: unknown, second: unknown): boolean {
  if (first === second) return true;
  if (!first || !second || typeof first !== "object" || typeof second !== "object") return false;
  const entries = Object.entries(first);
  return (
    entries.length === Object.keys(second).length &&
    entries.every(
      ([key, value]) =>
        Object.hasOwn(second, key) &&
        samePassportValue(value, (second as Record<string, unknown>)[key]),
    )
  );
}

export function validCalendar(value: string) {
  const match = /^(\d{4})-(0[1-9]|1[0-2])(?:-(\d{2}))?$/.exec(value);
  if (!match || match[1] === "0000") return false;
  if (!match[3]) return true;
  const day = Number(match[3]);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day > 0 && day <= days[month - 1];
}

export function passportDateToday(timeZone?: string) {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  return ["year", "month", "day"]
    .map((type) => parts.find((part) => part.type === type)?.value)
    .join("-");
}

export const passportTimeoutMs = 15_000;

export class PassportReadTimeout extends Error {}

export function readPassportDeadline<T>(request: Promise<T>) {
  let timeout: ReturnType<typeof setTimeout>;
  const timed = new Promise<never>((_, reject) => {
    timeout = setTimeout(
      () => reject(new PassportReadTimeout("Passport read timed out")),
      passportTimeoutMs,
    );
  });
  return Promise.race([request, timed]).finally(() => clearTimeout(timeout));
}
