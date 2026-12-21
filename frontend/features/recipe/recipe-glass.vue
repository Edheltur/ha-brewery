<script setup lang="ts">
import { computed, useId } from "vue";
import type { Commands } from "../../websocket/models.jsonschema";

const props = defineProps<{
  glass: Commands["brewery/recipes/list"]["result"][number]["glass"];
  fill?: string;
}>();
const silhouettes = {
  pint: ["M5 3H35L30 43Q20 46 10 43Z"],
  nonic: ["M5 3H35L34 9Q39 12 34 16L29 43H11L6 16Q1 12 6 9Z"],
  pilsner: ["M6 3H34L23 36H17Z", "M17 36V41L9 44H31L23 41V36"],
  weizen: ["M7 3H33Q38 14 28 25Q22 34 27 44H13Q18 34 12 25Q2 14 7 3Z"],
  tulip: ["M9 3H31Q25 11 32 19Q40 31 20 36Q0 31 8 19Q15 11 9 3Z", "M20 36V43M10 44H30"],
  goblet: ["M2 6H38Q38 29 20 34Q2 29 2 6Z", "M20 34V43M7 44H33"],
  snifter: ["M11 4H29Q29 12 35 20Q42 35 20 37Q-2 35 5 20Q11 12 11 4Z", "M20 37V43M10 44H30"],
  stein: ["M5 4H29V43H5Z", "M29 10H34Q39 10 39 16V29Q39 35 29 35"],
  stange: ["M12 2H28V44H12Z"],
};
const outline = computed(() => silhouettes[props.glass]);
const clip = useId();
</script>

<template>
  <svg aria-hidden="true" focusable="false" width="32" height="40" viewBox="0 0 40 48">
    <g v-if="fill">
      <clipPath :id="clip"><path :d="outline[0]" /></clipPath>
      <g :clip-path="'url(#' + clip + ')'">
        <path d="M0 10H40V48H0Z" :fill="fill" />
        <path d="M0 5H40V12Q30 14 20 11Q10 9 0 12Z" fill="#f4ead6" />
      </g>
    </g>
    <path
      v-for="line in outline"
      :key="line"
      :d="line"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
</template>
