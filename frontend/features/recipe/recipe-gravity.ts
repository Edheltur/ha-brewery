type Amount = { value: number; unit: string };

// Match extract_from_sg and gravity_sg in brewery/domain/density.py.
// Reverse the same unrounded polynomial for recipe extract without a wort correction factor.
function extractFromSg(sg: number) {
  return ((135.997 * sg - 630.272) * sg + 1111.14) * sg - 616.868;
}

export function gravityDisplay(amount: Amount): { primary: Amount; secondary?: Amount } {
  const { value, unit } = amount;
  if (unit === "sg" && value > 0) {
    const plato = value === 1 ? 0 : extractFromSg(value);
    if (Number.isFinite(plato)) {
      return { primary: { value: plato, unit: "plato" }, secondary: amount };
    }
  }
  if ((unit === "plato" || unit === "brix") && value >= 0 && value <= extractFromSg(1.5)) {
    let low = 1;
    let high = 1.5;
    for (let iteration = 0; value !== 0 && iteration < 52; iteration++) {
      const middle = (low + high) / 2;
      if (extractFromSg(middle) < value) low = middle;
      else high = middle;
    }
    return {
      primary: { value, unit: "plato" },
      secondary: { value: value === 0 ? 1 : (low + high) / 2, unit: "sg" },
    };
  }
  return { primary: amount };
}
