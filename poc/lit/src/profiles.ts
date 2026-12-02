export interface WaterProfile {
  id: string;
  name: string;
  matchesStyle: boolean;
}

export const profiles: WaterProfile[] = [
  { id: "pilsen", name: "Пльзень", matchesStyle: true },
  { id: "dublin", name: "Дублин", matchesStyle: false },
];
