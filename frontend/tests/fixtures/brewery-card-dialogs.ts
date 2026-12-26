export function manageDialog(
  onTestFinished: (cleanup: () => void) => void,
  tag: string,
  withHistory = false,
) {
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  document.body.append(host);
  const listener = async (event: Event) => {
    const { dialogTag, dialogImport, dialogParams } = (
      event as CustomEvent<{
        dialogTag: string;
        dialogImport: () => Promise<unknown>;
        dialogParams: unknown;
      }>
    ).detail;
    if (dialogTag !== tag) return;
    await dialogImport();
    const dialog = Object.assign(document.createElement(dialogTag), { params: dialogParams });
    if (withHistory) {
      const lower = history.state?.dialog;
      if (lower) history.replaceState({ dialog: tag }, "");
      else history.pushState({ dialog: tag }, "");
      dialog.addEventListener("dialog-closed", () => {
        if (history.state?.dialog !== tag) return;
        if (lower) history.replaceState({ dialog: lower }, "");
        else history.back();
      });
    }
    root.append(dialog);
  };
  document.body.addEventListener("show-dialog", listener);
  const current = () =>
    root.querySelector(tag) as (HTMLElement & { closeDialog(): boolean }) | null;
  const pop = () => {
    if (!history.state?.dialog) current()?.closeDialog();
  };
  if (withHistory) window.addEventListener("popstate", pop);
  onTestFinished(() => {
    document.body.removeEventListener("show-dialog", listener);
    window.removeEventListener("popstate", pop);
    host.remove();
  });
  return current;
}

export function manageDeleteDialog(onTestFinished: (cleanup: () => void) => void) {
  return manageDialog(onTestFinished, "brewery-delete-dialog");
}

export function dialogButton(dialog: HTMLElement | null, label: string) {
  return [...(dialog?.shadowRoot?.querySelectorAll("ha-button") ?? [])].find(
    (button) => button.textContent === label,
  );
}
