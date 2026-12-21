export function colorSwatch({ value, unit }: { value: number; unit: string }) {
  if (value < 0 || (unit !== "SRM" && unit !== "EBC")) return undefined;
  // Same EBC/SRM ratio as BJCP recipe ranges. Grain Lovibond has no wort swatch.
  const srm = unit === "EBC" ? value / 1.97 : value;
  // Illustrative sRGB attenuation. Blue and green fade faster than red as SRM rises.
  const channels = [0.975, 0.88, 0.7].map((factor) => Math.round(255 * factor ** srm));
  return `rgb(${channels.join(" ")})`;
}
