export type IngredientColor = Readonly<{ value: number; unit: string }>;

const neutral = { light: "#626970", dark: "#ACB5BF" };

const appearances = {
  malt: { icon: "mdi:barley", light: "#916712", dark: "#E3B550" },
  hop: { icon: "mdi:hops", light: "#397332", dark: "#8EC678" },
  culture: { icon: "mdi:bacteria-outline", light: "#8051A7", dark: "#CBA1EA" },
  miscellaneous: { icon: "mdi:flask-outline", ...neutral },
  sugar: { icon: "mdi:cube-outline", ...neutral },
  dryExtract: { icon: "mdi:sack-outline", ...neutral },
  liquidExtract: { icon: "mdi:bottle-tonic-outline", ...neutral },
  water: { icon: "mdi:water", light: "#176F9B", dark: "#73C5EE" },
  shopping: { icon: "mdi:cart-outline", light: "#626970", dark: "#ACB5BF" },
};

export type IngredientKind = keyof typeof appearances;

export function fermentableAppearanceKind(type: string | undefined): IngredientKind {
  switch (type) {
    case "grain":
      return "malt";
    case "sugar":
      return "sugar";
    case "dry extract":
      return "dryExtract";
    case "extract":
      return "liquidExtract";
    default:
      return "miscellaneous";
  }
}

export function additionAppearanceKind(addition: {
  kind: "malt" | "fermentable" | "hop" | "miscellaneous";
  fermentable_type?: string;
}): IngredientKind {
  return addition.kind === "fermentable"
    ? fermentableAppearanceKind(addition.fermentable_type)
    : addition.kind;
}

// Use a display-only scale. Changing theme shifts lightness and preserves hue and order.
function grainColor(color: IngredientColor | undefined, dark: boolean) {
  if (!color || !Number.isFinite(color.value) || color.value < 0) return undefined;
  const scale =
    color.unit === "EBC" ? 1 / 1.97 : color.unit === "SRM" || color.unit === "Lovi" ? 1 : 0;
  if (!scale) return undefined;
  const fraction = Math.min(1, Math.log1p(color.value * scale) / Math.log1p(500));
  const lightness = (dark ? 0.84 : 0.62) - 0.23 * fraction;
  const chroma = 0.12 - 0.055 * fraction;
  const hue = 95 - 46 * fraction;
  return `oklch(${lightness.toFixed(5)} ${chroma.toFixed(5)} ${hue.toFixed(3)})`;
}

export function ingredientAppearance(kind: IngredientKind, dark: boolean, color?: IngredientColor) {
  const appearance = appearances[kind];
  return {
    icon: appearance.icon,
    color:
      (kind === "malt" ? grainColor(color, dark) : undefined) ??
      (dark ? appearance.dark : appearance.light),
  };
}
