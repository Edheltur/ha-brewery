import type { TestContext } from "vitest";
import type { App } from "vue";
import { createBreweryLocalization } from "../localization/localization";

export async function englishFormLocalization() {
  const localization = createBreweryLocalization();
  await localization.setLocale("en");
  return localization;
}

export function mountForm(app: App, onTestFinished: TestContext["onTestFinished"]) {
  const root = document.createElement("div");
  document.body.append(root);
  onTestFinished(() => {
    try {
      app.unmount();
    } finally {
      root.remove();
    }
  });
  app.mount(root);
  return root;
}
