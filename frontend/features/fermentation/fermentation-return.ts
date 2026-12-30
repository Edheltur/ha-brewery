import { watch } from "vue";

// The HA route can unmount the Brewery card while its native form is open.
type ReturnIntent = {
  origin: string;
  navigationIdentity?: string;
  actor: string;
  batch: string;
  portion: string;
  identity: string;
};

export const fermentationReturn: { intent?: ReturnIntent; claim?: ReturnIntent } = {};
// Called only for a confirmed batch on the active Brewery card.
export function reconcileActiveFermentationBatch(
  actor: string,
  batch: string,
  navigationIdentity?: string,
  explicit = false,
) {
  for (const slot of ["intent", "claim"] as const) {
    const intent = fermentationReturn[slot];
    if (
      !explicit &&
      intent &&
      new URL(intent.origin).pathname === window.location.pathname &&
      intent.navigationIdentity !== navigationIdentity &&
      intent.actor === actor
    )
      continue;
    if (intent && (intent.actor !== actor || intent.batch !== batch)) {
      fermentationReturn[slot] = undefined;
    }
  }
}

export function watchActiveFermentationBatch(
  batch: () => string | undefined,
  actor: () => string | undefined,
  active: () => boolean,
  navigationIdentity?: string,
) {
  watch(
    [batch, actor, active],
    ([batch, actor, active]) => {
      if (batch && actor && active)
        reconcileActiveFermentationBatch(actor, batch, navigationIdentity);
    },
    { immediate: true, flush: "sync" },
  );
}

// The list supplies a confirmed batch and all of its portions at once.
export function reconcileFermentationReturn(
  actor: string | undefined,
  batch: string,
  navigationIdentity?: string,
  hasUnlinkedPortion?: (id: string) => boolean,
) {
  const intent = fermentationReturn.intent;
  if (
    intent?.origin === window.location.href &&
    intent.navigationIdentity === navigationIdentity &&
    ((actor !== undefined && intent.actor !== actor) ||
      intent.batch !== batch ||
      hasUnlinkedPortion?.(intent.portion) === false)
  ) {
    fermentationReturn.intent = undefined;
  }
}
