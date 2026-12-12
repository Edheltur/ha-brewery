type Haptic = "light" | "selection" | "success" | "warning" | "failure";

export function forwardHaptic(source: HTMLElement | null, type: Haptic) {
  if (source?.isConnected) {
    source.dispatchEvent(
      new CustomEvent("haptic", { detail: type, bubbles: true, composed: true }),
    );
  }
}
