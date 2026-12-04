import { createLocalization } from "./index";

export function checkMessageKeys() {
  const { state } = createLocalization<{ card: { title: string }; labels: Record<string, string> }>(
    {},
    "en",
  );
  const { t, translateDynamic } = state.get();
  t("card.title");
  // @ts-expect-error Fixed message keys are checked against the supplied catalog.
  t("card.titel");
  // @ts-expect-error Open dictionaries use the dynamic contract.
  t("labels.some_label");
  translateDynamic("labels.some_label");
}
