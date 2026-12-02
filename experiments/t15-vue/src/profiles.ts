export interface WaterProfile {
  id: string
  title: string
  matchesStyle: boolean
}

export const profiles: WaterProfile[] = [
  { id: 'pale', title: 'Светлый эль', matchesStyle: true },
  { id: 'dark', title: 'Тёмный эль', matchesStyle: false },
]
