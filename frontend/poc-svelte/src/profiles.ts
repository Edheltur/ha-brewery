export interface WaterProfile {
  readonly id: string;
  readonly title: string;
  readonly bjcp_styles: readonly string[];
}

export const recipeStyle = "5C";
export const profiles: readonly WaterProfile[] = [
  { id: "pilsen", title: "Пльзень, светлый лагер", bjcp_styles: ["3B", "4A"] },
  { id: "dortmund_historic", title: "Дортмунд, исторический", bjcp_styles: ["5C"] },
];
