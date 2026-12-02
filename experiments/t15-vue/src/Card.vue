<script setup lang="ts">
import { computed } from 'vue'
import ProfileOption from './ProfileOption.vue'
import type { HaSelectedEvent, HaSelectOption } from './elements'
import type { WaterProfile } from './profiles'

const props = defineProps<{
  profiles: WaterProfile[]
  selectedId: string
  select: (id: string) => void
  showFixture: boolean
}>()

const options = computed<HaSelectOption[]>(() => props.profiles.map((profile) => ({
  value: profile.id,
  label: profile.matchesStyle ? `${profile.title} · подходит стилю` : profile.title,
})))
const selected = computed(() => props.profiles.find((profile) => profile.id === props.selectedId))

function onSelected(event: HaSelectedEvent) {
  // A retained select node can still dispatch after Vue unmounts it.
  if (!(event.currentTarget instanceof HTMLElement) || !event.currentTarget.isConnected) return

  const id = event.detail.value
  if (typeof id === 'string') props.select(id)
}
</script>

<template>
  <ha-select label="Профиль воды" :options.prop="options" :value.prop="selectedId" @selected="onSelected" />
  <p v-if="selected" class="selection">Выбран профиль: {{ selected.title }}</p>
  <brewery-profile-picker-fixture v-if="showFixture && selected" :profiles.prop="profiles" :value.prop="selected">
    <ul>
      <li v-for="profile in profiles" :key="profile.id"><ProfileOption :profile="profile" /></li>
    </ul>
  </brewery-profile-picker-fixture>
</template>
