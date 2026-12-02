import { defineConfigWithVueTs, vueTsConfigs } from "@vue/eslint-config-typescript";
import vue from "eslint-plugin-vue";

export default defineConfigWithVueTs(
  { files: ["frontend/**/*.{ts,vue}"] },
  vue.configs["flat/essential"],
  vueTsConfigs.recommended,
);
