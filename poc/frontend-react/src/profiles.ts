export interface WaterProfile {
  id: string;
  title: string;
  matchesStyle: boolean;
}

export const profiles: readonly WaterProfile[] = [
  { id: "pale_malty", title: "Светлое солодовое", matchesStyle: false },
  { id: "pale_hoppy", title: "Светлое охмелённое", matchesStyle: true },
];

export function profileLabel(profile: WaterProfile): string {
  return profile.matchesStyle ? `${profile.title} — подходит стилю` : profile.title;
}
