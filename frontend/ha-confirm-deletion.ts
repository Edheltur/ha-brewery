const tag = "brewery-delete-dialog";

type Confirmation = {
  title: string;
  text: string;
  cancel: string;
  confirm: string;
  signal: AbortSignal;
  accept: () => void;
  closed: () => void;
};

class DeleteDialog extends HTMLElement {
  readonly dialogNext = true;
  params?: Confirmation;
  #dialog?: HTMLElementTagNameMap["ha-dialog"];
  #finished = false;

  connectedCallback() {
    const params = this.params!;
    if (params.signal.aborted) {
      this.#finish();
      return;
    }
    const root = this.attachShadow({ mode: "open" });
    const dialog = (this.#dialog = document.createElement("ha-dialog"));
    dialog.setAttribute("type", "alert");
    dialog.setAttribute("header-title", params.title);
    dialog.setAttribute("prevent-scrim-close", "");
    const text = document.createElement("p");
    text.textContent = params.text;
    const footer = document.createElement("ha-dialog-footer");
    footer.slot = "footer";
    const cancel = document.createElement("ha-button");
    cancel.slot = "secondaryAction";
    cancel.setAttribute("appearance", "plain");
    cancel.setAttribute("autofocus", "");
    cancel.textContent = params.cancel;
    cancel.addEventListener("click", this.closeDialog);
    const confirm = document.createElement("ha-button");
    confirm.slot = "primaryAction";
    confirm.setAttribute("variant", "danger");
    confirm.textContent = params.confirm;
    confirm.addEventListener("click", () => {
      if (!dialog.open || params.signal.aborted) return;
      this.closeDialog();
      params.accept();
    });
    footer.append(cancel, confirm);
    dialog.append(text, footer);
    dialog.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        this.closeDialog();
      },
      { capture: true },
    );
    dialog.addEventListener("closed", this.#finish, { once: true });
    params.signal.addEventListener("abort", this.closeDialog, { once: true });
    dialog.open = true;
    root.append(dialog);
  }

  closeDialog = () => {
    if (this.#dialog) this.#dialog.open = false;
    return true;
  };

  #finish = () => {
    if (this.#finished) return;
    this.#finished = true;
    this.params?.signal.removeEventListener("abort", this.closeDialog);
    this.dispatchEvent(new CustomEvent("dialog-closed", { detail: { dialog: tag } }));
    this.remove();
    this.params?.closed();
  };
}

export function confirmDeletion(trigger: HTMLElement, params: Confirmation) {
  if (!customElements.get(tag)) customElements.define(tag, DeleteDialog);
  trigger.dispatchEvent(
    new CustomEvent("show-dialog", {
      bubbles: true,
      composed: true,
      detail: {
        dialogTag: tag,
        dialogImport: () => Promise.resolve(),
        dialogParams: params,
      },
    }),
  );
}

type HaButtonUpdate = HTMLElement & { updateComplete?: Promise<unknown>; disabled?: boolean };

export async function restoreDeletionFocus(trigger: HaButtonUpdate, isCurrent: () => boolean) {
  function available() {
    return isCurrent() && trigger.isConnected && !trigger.disabled;
  }
  if (!available()) return;
  await trigger.updateComplete;
  const button = trigger.shadowRoot?.querySelector<HaButtonUpdate>("ha-button");
  await button?.updateComplete;
  if (available() && !button?.disabled) trigger.focus();
}
