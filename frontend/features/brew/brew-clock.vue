<script setup lang="ts">
import { useBrewClock } from "./brew-clock";

const elapsed = useBrewClock();
</script>

<template>
  <slot :elapsed="elapsed" />
</template>
