<script setup lang="ts">
import type { WaterProfile } from './profiles'

defineProps<{ profile: WaterProfile }>()
</script>

<template>
  <span>{{ profile.title }}<template v-if="profile.matchesStyle"> · подходит стилю</template></span>
</template>
