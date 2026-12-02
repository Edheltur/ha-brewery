import type { WaterProfile } from './profiles'

export interface HaSelectOption {
  value: string | number
  label: string
}

export type HaSelectedEvent = CustomEvent<{ value: string | number }>

declare module 'vue' {
  interface GlobalComponents {
    'ha-select': new () => {
      $props: { options: HaSelectOption[]; value: string | number; label: string }
      $emit: (event: 'selected', payload: HaSelectedEvent) => void
    }
    'brewery-profile-picker-fixture': new () => {
      $props: { profiles: WaterProfile[]; value: WaterProfile }
    }
  }
}
