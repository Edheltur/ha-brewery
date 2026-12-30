// The HA route can unmount the Brewery card while its native form is open.
export const fermentationReturn: {
  intent?: { origin: string; actor: string; batch: string; portion: string; identity: string };
} = {};
// Called only for a confirmed batch on the active Brewery card.
export function reconcileActiveFermentationBatch(actor: string, batch: string) {
  const intent = fermentationReturn.intent;
  if (intent && (intent.actor !== actor || intent.batch !== batch)) {
    fermentationReturn.intent = undefined;
  }
}

// The list supplies a confirmed batch and all of its portions at once.
export function reconcileFermentationReturn(
  actor: string | undefined,
  batch: string,
  hasUnlinkedPortion?: (id: string) => boolean,
) {
  const intent = fermentationReturn.intent;
  if (
    intent?.origin === window.location.href &&
    ((actor !== undefined && intent.actor !== actor) ||
      intent.batch !== batch ||
      hasUnlinkedPortion?.(intent.portion) === false)
  ) {
    fermentationReturn.intent = undefined;
  }
}
