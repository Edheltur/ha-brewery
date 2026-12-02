<script setup lang="ts">
import Card from '../src/Card.vue'
import ProfileOption from '../src/ProfileOption.vue'
import { profiles } from '../src/profiles'

function wrongHandler(event: CustomEvent<{ value: boolean }>) {
  return event.detail.value
}

function wrongCallback(id: number) {
  return id
}
</script>

<template>
  <ha-select label="Тип options" :options.prop="42" value="pale" />
  <ha-select label="Тип value" :options.prop="[]" :value.prop="profiles[0]" />
  <ha-select label="Тип selected" :options.prop="[]" value="pale" @selected="wrongHandler" />
  <ha-select label="Опечатка в свойстве" :options.prop="[]" value="pale" :optoins.prop="[]" />
  <ha-selcet />
  <p>{{ profiles[0].titel }}</p>
  <Card :profiles="profiles" selected-id="pale" :select="wrongCallback" :show-fixture="false" />
  <ProfileOption :profile="profiles[0].title" />
  <brewery-profile-picker-fixture :profiles.prop="profiles" value="pale" />
</template>
