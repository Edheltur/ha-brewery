import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

export default defineConfig({
  resolve: { alias: [{ find: /^vue$/, replacement: 'vue/dist/vue.runtime.esm-bundler.js' }] },
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    __VUE_OPTIONS_API__: false,
    __VUE_PROD_DEVTOOLS__: false,
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
  },
  plugins: [vue({
    template: {
      compilerOptions: {
        isCustomElement: (tag) => tag === 'ha-select' || tag === 'brewery-profile-picker-fixture',
      },
    },
  })],
  build: {
    lib: {
      entry: 'src/card.ts',
      formats: ['es'],
      fileName: () => 'brewery-vue-poc.js',
    },
    minify: 'esbuild',
    license: true,
  },
})
