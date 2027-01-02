/** Decimal coefficient and scale of a finite, nonnegative JSON number. */
function decimal(value: number): [bigint, number] {
  const [mantissa, exponent = "0"] = value.toString().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return [BigInt(whole + fraction), Number(exponent) - fraction.length];
}

export function bottleDose(mass: number, portion: number, bottle: number) {
  if (![mass, portion, bottle].every(Number.isFinite) || mass < 0 || portion <= 0 || bottle <= 0)
    return;
  if (bottle > portion) return { kind: "oversize" } as const;

  const [m, me] = decimal(mass);
  const [p, pe] = decimal(portion);
  const [b, be] = decimal(bottle);
  const scale = 1 + me + be - pe;
  const numerator = m * b * 10n ** BigInt(Math.max(0, scale));
  const denominator = p * 10n ** BigInt(Math.max(0, -scale));
  if (numerator > 0n && numerator < denominator) return { kind: "small" } as const;
  const tenths = (2n * numerator + denominator) / (2n * denominator);
  return { kind: "dose", grams: Number(`${tenths / 10n}.${tenths % 10n}`) } as const;
}
