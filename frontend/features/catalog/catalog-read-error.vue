<script setup lang="ts">
import type { CatalogFailure } from "../../shared/components/recipe-screen-ui";

defineProps<{
  failure: CatalogFailure;
  fallback?: string;
  stale?: string;
  retry?: string;
  blocked: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();
</script>

<template>
  <ha-alert alert-type="error" role="alert">
    {{ failure.message ?? fallback }}
    <code v-if="failure.path !== undefined && !failure.message">{{ failure.path }}</code>
    <div v-if="stale">{{ stale }}</div>
  </ha-alert>
  <ha-button appearance="plain" :aria-disabled="blocked" @click="!blocked && emit('retry')">
    {{ retry }}
  </ha-button>
</template>
