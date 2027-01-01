const timing = {
  step: null,
  step_offset_seconds: null,
  temperature: null,
  to_end_seconds: null,
};

export const preparationProgram = {
  mash_water: { value: 25, unit: "l" },
  heating_temperature: { value: 73, unit: "C" },
  mash: {
    seconds: 4200,
    rests: [
      { name: "Saccharification", seconds: 3600, temperature: { value: 67, unit: "C" } },
      { name: "Mash-out", seconds: 600, temperature: { value: 76, unit: "C" } },
    ],
  },
  other_additions: [
    {
      stage: "mashing",
      additions: ["Chocolate Malt", "Roasted Barley"].map((name, index) => ({
        ...timing,
        name,
        kind: "malt",
        phase: "mash",
        command: "add_malt",
        color: { value: 900 + index * 400, unit: "EBC" },
        index: index + 2,
        number: index + 1,
        amount: { value: 250, unit: "g" },
        from_start_seconds: 2700,
      })),
    },
    {
      stage: "cooling",
      additions: [
        {
          ...timing,
          name: "Hallertauer Mittelfrüh (whole cone, whirlpool addition)",
          kind: "hop",
          phase: "cooling",
          command: "add_hop",
          index: 2,
          number: 1,
          amount: { value: 30, unit: "g" },
          from_start_seconds: null,
          author_condition: {
            use: "add_to_boil",
            time: { value: 0, unit: "min" },
            duration: { value: 10, unit: "min" },
            pH: { value: 5.2, unit: "pH" },
          },
        },
      ],
    },
  ],
  boil: {
    seconds: 3600,
    additions: [
      { name: "Magnum", kind: "hop", command: "add_hop", grams: 20.3, start: 0, index: 0 },
      {
        name: "Lactose",
        kind: "fermentable",
        command: "add_fermentable",
        grams: 625,
        start: 50,
        index: 0,
      },
      {
        name: "East Kent Golding",
        kind: "hop",
        command: "add_hop",
        grams: 15,
        start: 50,
        index: 1,
      },
    ].map(({ name, kind, command, grams, start, index }, row) => ({
      ...timing,
      name,
      kind,
      phase: "boil",
      command,
      index,
      number: row + 1,
      amount: { value: grams, unit: "g" },
      from_start_seconds: start * 60,
      to_end_seconds: (60 - start) * 60,
    })),
  },
};
