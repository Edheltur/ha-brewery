const tag = "brewery-delete-dialog";

type Confirmation = {
  title: string;
  text: string;
  cancel: string;
  confirm: string;
  signal: AbortSignal;
  items?: string[];
  status?: string;
  variant?: "brand" | "danger";
  waitForHistory?: boolean;
  accept: () => void;
  closed: (accepted: boolean) => void;
};

class ConfirmationDialog extends HTMLElement {
  readonly dialogNext = true;
  params?: Confirmation;
  #dialog?: HTMLElementTagNameMap["ha-dialog"];
  #finished = false;
  #accepted = false;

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
    text.style.overflowWrap = "anywhere";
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
    confirm.setAttribute("variant", params.variant ?? "danger");
    confirm.textContent = params.confirm;
    confirm.addEventListener("click", () => {
      if (!dialog.open || params.signal.aborted) return;
      this.#accepted = true;
      this.closeDialog();
      if (!params.waitForHistory) params.accept();
    });
    footer.append(cancel, confirm);
    dialog.append(text);
    if (params.items?.length) {
      const list = document.createElement("ul");
      for (const item of params.items) {
        const row = document.createElement("li");
        row.style.overflowWrap = "anywhere";
        row.textContent = item;
        list.append(row);
      }
      dialog.append(list);
    }
    if (params.status) {
      const status = document.createElement("p");
      status.setAttribute("role", "status");
      status.textContent = params.status;
      dialog.append(status);
    }
    dialog.append(footer);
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
    const params = this.params!;
    params.signal.removeEventListener("abort", this.closeDialog);
    const settled = () => {
      const accepted = this.#accepted && !params.signal.aborted;
      if (accepted && params.waitForHistory) params.accept();
      params.closed(accepted);
    };
    const view = this.ownerDocument.defaultView;
    this.dispatchEvent(new CustomEvent("dialog-closed", { detail: { dialog: this.localName } }));
    this.remove();
    // HA replaces the marker synchronously when another dialog remains open.
    // Only the last dialog leaves its own marker until the browser goes back.
    if (params.waitForHistory && view?.history.state?.dialog === this.localName)
      view.addEventListener("popstate", settled, { once: true });
    else settled();
  };
}

export function confirmDeletion(trigger: HTMLElement, params: Confirmation) {
  if (!customElements.get(tag)) customElements.define(tag, ConfirmationDialog);
  showConfirmation(trigger, tag, params);
}

const transitionTag = "brewery-transition-dialog";

export function confirmBrewTransition(trigger: HTMLElement, params: Confirmation) {
  if (!customElements.get(transitionTag))
    customElements.define(transitionTag, class extends ConfirmationDialog {});
  showConfirmation(trigger, transitionTag, { ...params, waitForHistory: true });
}

function showConfirmation(trigger: HTMLElement, dialogTag: string, params: Confirmation) {
  trigger.dispatchEvent(
    new CustomEvent("show-dialog", {
      bubbles: true,
      composed: true,
      detail: {
        dialogTag,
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

export function actionFocusAvailable(trigger: HTMLElement) {
  const { activeElement, body } = trigger.ownerDocument;
  const root = trigger.getRootNode();
  return (
    activeElement === body ||
    activeElement === trigger ||
    (root instanceof ShadowRoot && root.activeElement === trigger)
  );
}
