export const ionScales = {
  calcium: { symbol: "Ca²⁺", maximum: 300 },
  magnesium: { symbol: "Mg²⁺", maximum: 60 },
  sodium: { symbol: "Na⁺", maximum: 150 },
  chloride: { symbol: "Cl⁻", maximum: 300 },
  sulfate: { symbol: "SO₄²⁻", maximum: 600 },
  bicarbonate: { symbol: "HCO₃⁻", maximum: 350 },
  potassium: { symbol: "K⁺", maximum: 100 },
} as const;

export const ions = Object.keys(ionScales) as (keyof typeof ionScales)[];
