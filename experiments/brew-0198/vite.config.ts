import { resolve } from "node:path";
import vue from "@vitejs/plugin-vue";
import { defineConfig, mergeConfig } from "vite";
import baseline from "../../frontend/vite.config";

const variant = process.env.BREW_POC ?? "baseline";
const vendor = {
  fork: "@home-assistant/webawesome",
  upstream: "@awesome.me/webawesome",
}[variant];

export default defineConfig(
  mergeConfig(
    { ...baseline, plugins: [] },
    {
      build: { outDir: resolve(import.meta.dirname, "build", variant) },
      plugins: [
        vue({ template: { compilerOptions: { isCustomElement: (tag) => /^(ha|wa)-/.test(tag) } } }),
        {
          name: "brew-0198",
          enforce: "pre",
          transform(source, id) {
            if (variant === "baseline") return;
            if (vendor && id.endsWith("/frontend/brewery-card.ts")) {
              return `import "${resolve(import.meta.dirname, "node_modules", vendor, "dist/components/select/select.js")}";\n${source}`;
            }
            if (!id.endsWith("/frontend/forms/brewery-form.vue")) return;
            const script = `
function pocSelect(row, event) {
  selectorChanged(row, {
    currentTarget: event.currentTarget,
    detail: { value: event.detail?.item?.value ?? event.currentTarget.value },
  });
}
`;
            const select = vendor
              ? `
            <wa-select
              v-if="row.field.name === 'hydrometer_instrument'"
              class="poc-wa"
              appearance="outlined"
              :label.prop="row.label"
              :value.prop="draft[row.field.name] ?? ''"
              :required.prop="row.field.required ?? false"
              :with-clear.prop="!row.field.required"
              :disabled.prop="pending === true"
              @change="pocSelect(row, $event)"
            >
              <wa-option v-for="option in row.config.select.options" :key="option.value" :value.prop="option.value">{{ option.label }}</wa-option>
            </wa-select>`
              : `
            <ha-control-select-menu
              v-if="row.field.name === 'hydrometer_instrument'"
              class="poc-menu"
              show-arrow
              :label.prop="row.label"
              :options.prop="row.config.select.options"
              :value.prop="draft[row.field.name]"
              :required.prop="row.field.required ?? false"
              :disabled.prop="pending === true"
              @wa-select="pocSelect(row, $event)"
            />`;
            // Keep the experiment in this build plugin, leaving the shared source untouched.
            const match = "<ha-selector\n              v-if=\"stateOf('selector') === 'ready'\"";
            if (!source.includes(match)) throw new Error("Brewery form selector markup changed");
            return source
              .replace("</script>", script + "</script>")
              .replace(match, select + match.replace("v-if", "v-else-if"))
              .replace(
                "</style>",
                `
.poc-wa {
  display: block;
  --wa-form-control-label-color: var(--primary-text-color);
  --wa-form-control-value-color: var(--primary-text-color);
  --wa-form-control-border-color: var(--divider-color);
  --wa-form-control-border-width: 1px;
  --wa-form-control-border-radius: var(--ha-border-radius-md, 8px);
  --wa-form-control-height: 48px;
  --wa-form-control-padding-inline: var(--ha-space-3, 12px);
  --wa-focus-ring-color: var(--primary-color, #03a9f4);
  --wa-font-family-body: inherit;
}
.poc-menu {
  display: block;
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-border-radius-md, 8px);
  --control-select-menu-background-opacity: 0;
  --control-select-menu-height: 46px;
  --control-select-menu-padding: var(--ha-space-1, 4px) var(--ha-space-3, 12px);
  --control-select-menu-border-radius: inherit;
}
</style>`,
              );
          },
        },
      ],
    },
  ),
);
