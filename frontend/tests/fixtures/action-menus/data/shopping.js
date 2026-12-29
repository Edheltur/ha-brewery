import { buttonStyles, batchShopping } from "./scenario.js";
let preparationIce = false;
let heldPreparationRead = batchShopping ? { enabled: false } : undefined;
export let preparationRevision = 5;

export const shoppingControls = {
  refreshPreparationWithIce(enabled) {
    heldPreparationRead = { enabled };
    this.reconnect();
  },
};
export function preparationFields() {
  return {
    ...(batchShopping && { diagnostics: [] }),
    ...((buttonStyles || batchShopping) && {
      recipe_revision: 1,
      water_plan_status: "manual",
      preparation_tasks: [
        ...(preparationIce ? [{ kind: "freeze_prechiller_ice", recipe_name: "Dry stout" }] : []),
        { kind: "collect_ro_water", recipe_name: "Dry stout", water_l: 26.125 },
      ],
    }),
  };
}
export function pendingPreparation() {
  if (heldPreparationRead) {
    const { enabled } = heldPreparationRead;
    heldPreparationRead = undefined;
    return new Promise((resolve) => {
      window.fixture.releasePreparationRead = () => {
        delete window.fixture.releasePreparationRead;
        preparationIce = enabled;
        preparationRevision++;
        resolve();
      };
    });
  }
}

export const shoppingHandlers = {
  "brewery/batches/send_preparation"(msg) {
    if (!buttonStyles && !batchShopping) throw Error(msg.type);
    return new Promise((resolve, reject) => {
      window.rejectPreparation = () => reject({ code: "planning_conflict" });
      window.acceptPreparation = (failed = []) =>
        resolve({
          entity_id: "todo.brewery",
          added: msg.selected.filter((kind) => !failed.includes(kind)),
          failed,
        });
    });
  },
  "config/entity_registry/list"() {
    return batchShopping
      ? [{ entity_id: "todo.groceries", platform: "shopping_list", disabled_by: null }]
      : [];
  },
  call_service(msg) {
    if (batchShopping && msg.domain === "todo" && msg.service === "add_item") {
      if (window.rejectNextShopping) {
        window.rejectNextShopping = false;
        throw { code: "service_exception" };
      }
      if (window.holdShopping) {
        return new Promise((resolve) => {
          window.acceptShopping = () => resolve({});
        });
      }
      return {};
    }
    throw Error(msg.type);
  },
};
