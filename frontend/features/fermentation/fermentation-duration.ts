import type { BreweryLocalization } from "../../shared/localization/localization";
import type { fermentationStatus } from "./fermentation-data";

export function formatFermentationDuration(
  value: ReturnType<typeof fermentationStatus>,
  t: BreweryLocalization["t"],
): string | undefined {
  if (value.status !== "active" && value.status !== "ended") return;
  const seconds = value.duration;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return;

  const minutesLabel = t("brew.fermentation.minutes");
  if (seconds === 0) return `0 ${minutesLabel}`;
  if (seconds < 60) return `< 1 ${minutesLabel}`;

  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  const remainingMinutes = minutes % 60;
  const hourPart = remainingHours ? `${remainingHours} ${t("brew.fermentation.hours")}` : "";
  if (days) {
    return [`${days} ${t("brew.fermentation.days")}`, hourPart].filter(Boolean).join(" ");
  }
  const minutePart = remainingMinutes ? `${remainingMinutes} ${minutesLabel}` : "";
  return [hourPart, minutePart].filter(Boolean).join(" ");
}
