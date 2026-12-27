// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, nextTick } from "vue";
import Card from "../../app/brewery-card.vue";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { installBreweryCardFixture } from "../fixtures/brewery-card";
import { mountCatalog, recipeEntry, selectMenuItem, stout } from "../fixtures/brewery-card-helpers";

import { manageDeleteDialog } from "../fixtures/brewery-card-dialogs";
import { brewSnapshot, brewReport } from "../fixtures/brew-snapshots";

installBreweryCardFixture();

it("reconfirms an updated recipe revision after a delete conflict and refreshes both catalogs", async ({
  onTestFinished,
}) => {
  const dialog = manageDeleteDialog(onTestFinished);
  let current = stout;
  const deletion = Promise.withResolvers<null>();
  const callWS = vi.fn(async (request: { type: string; expected_revision?: number }) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return current ? [recipeEntry(current)] : [];
      case "brewery/batches/list":
        return [];
      case "brewery/recipes/get":
        return current;
      case "brewery/recipes/delete":
        if (request.expected_revision === 1) {
          current = {
            revision: 2,
            recipe: {
              ...stout.recipe,
              beerjson: { ...stout.recipe.beerjson, name: "Revised stout" },
            },
          };
          throw { code: "revision_conflict" };
        }
        return deletion.promise;
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
  const open = async () => {
    await vi.waitFor(() => {
      expect(root.querySelector("ha-icon-button")).toMatchObject({ disabled: false });
    });
    selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
    await vi.waitFor(() => expect(dialog()?.shadowRoot?.querySelector("ha-dialog")).toBeTruthy());
    return dialog()!.shadowRoot!;
  };
  await vi.waitFor(() =>
    expect(
      [...root.querySelectorAll("ha-dropdown-item")].map((item) => item.getAttribute("value")),
    ).toEqual(["reimport", "export", "delete"]),
  );
  const menuTrigger = root.querySelector<HTMLElement>("ha-dropdown ha-icon-button")!;
  const restoreFocus = vi.spyOn(menuTrigger, "focus");
  const cancel = await open();
  expect(cancel.querySelector("[autofocus]")?.textContent).toBe("Cancel");
  dialog()!.closeDialog();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await vi.waitFor(() => expect(restoreFocus).toHaveBeenCalledOnce());
  const deleteCalls = () => callWS.mock.calls.filter(([r]) => r.type === "brewery/recipes/delete");
  expect(deleteCalls()).toHaveLength(0);

  const first = await open();
  expect(first.textContent).toContain("Dry stout");
  first.querySelector<HTMLElement>("[variant=danger]")!.click();
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Revised stout"));
  expect(root.textContent).toContain("The item has changed");

  const second = await open();
  expect(second.textContent).toContain("Revised stout");
  const confirm = second.querySelector<HTMLElement>("[variant=danger]")!;
  confirm.click();
  confirm.click();
  await nextTick();
  expect(deleteCalls()).toEqual([
    [{ type: "brewery/recipes/delete", recipe_id: "stout", expected_revision: 1 }],
    [{ type: "brewery/recipes/delete", recipe_id: "stout", expected_revision: 2 }],
  ]);
  expect(root.querySelector("[inert]")).toBeTruthy();
  deletion.resolve(null);
  await vi.waitFor(() =>
    expect(callWS.mock.calls.filter(([r]) => r.type.endsWith("/list"))).toHaveLength(4),
  );
});

it.each(["absent", "present"] as const)(
  "reconciles recipe deletion from the menu after a lost response: %s",
  async (result) => {
    const dialog = manageDeleteDialog(onTestFinished);
    const reply = Promise.withResolvers<null>();
    const verification = Promise.withResolvers<typeof stout>();
    const updated = {
      revision: 2,
      recipe: {
        ...stout.recipe,
        beerjson: { ...stout.recipe.beerjson, name: "Refreshed stout" },
      },
    };
    let current: typeof stout | undefined = stout;
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return current ? [recipeEntry(current)] : [];
        case "brewery/batches/list":
          return [];
        case "brewery/recipes/get":
          return current === stout ? stout : verification.promise;
        case "brewery/recipes/delete":
          if (current === stout) return reply.promise;
          current = undefined;
          return null;
      }
    });
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
    card.hass = {
      language: "en",
      user: { is_admin: true },
      callWS: callWS as HomeAssistant["callWS"],
      connection: connection as HomeAssistant["connection"],
    };
    const root = card.shadowRoot!;
    const calls = (type: string) => callWS.mock.calls.filter(([r]) => r.type === type);
    const writes = () => calls("brewery/recipes/delete");
    const deletion = (revision: number) => [
      { type: "brewery/recipes/delete", recipe_id: "stout", expected_revision: revision },
    ];
    const removeItem = () =>
      root.querySelector<HTMLElement & { disabled: boolean }>('ha-dropdown-item[value="delete"]');
    async function openConfirmation() {
      await vi.waitFor(() => expect(removeItem()?.disabled).toBe(false));
      selectMenuItem(removeItem()!);
      return vi.waitFor(() => {
        const confirm = dialog()?.shadowRoot?.querySelector<HTMLElement>("[variant=danger]");
        expect(confirm).toBeTruthy();
        return confirm!;
      });
    }

    await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipe-row")!.click();
    const confirm = await openConfirmation();
    expect(writes()).toHaveLength(0);
    confirm.click();
    confirm.click();
    expect(writes()).toEqual([deletion(1)]);

    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    current = result === "present" ? updated : undefined;
    reply.reject(new Error("Connection lost"));
    await nextTick();
    expect(calls("brewery/recipes/get")).toHaveLength(1);
    expect(root.querySelector("[inert]")).toBeTruthy();
    expect(writes()).toEqual([deletion(1)]);

    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
    await vi.waitFor(() => expect(calls("brewery/recipes/get")).toHaveLength(2));
    expect(writes()).toEqual([deletion(1)]);
    if (result === "absent") {
      verification.reject({ code: "recipe_not_found" });
      await vi.waitFor(() => {
        expect(root.querySelector('[role="region"][aria-label="Catalog"] .heading h2')).toBeNull();
        expect(root.querySelector('[role="region"][aria-label="Catalog"]')).toBeTruthy();
        expect(root.textContent).toContain(
          "Home Assistant did not confirm the deletion. The item is now absent.",
        );
      });
      expect(root.querySelector(".recipe-row")).toBeNull();
      expect(writes()).toEqual([deletion(1)]);
      return;
    }

    verification.resolve(updated);
    await vi.waitFor(() => {
      expect(root.querySelector(".heading h2")?.textContent).toBe("Refreshed stout");
      expect(root.textContent).toContain(
        "Home Assistant did not confirm the deletion. Check the current data before trying again.",
      );
      expect(removeItem()?.disabled).toBe(false);
      expect(root.querySelector("ha-dropdown ha-icon-button")).toHaveProperty("disabled", false);
    });
    expect(writes()).toEqual([deletion(1)]);
    const retry = await openConfirmation();
    expect(dialog()?.shadowRoot?.textContent).toContain("Refreshed stout");
    expect(writes()).toEqual([deletion(1)]);
    retry.click();
    await vi.waitFor(() =>
      expect(root.querySelector('[role="region"][aria-label="Catalog"]')).toBeTruthy(),
    );
    expect(writes()).toEqual([deletion(1), deletion(2)]);
  },
);

it.each([
  { status: "planned", link: "none", acknowledged: false },
  { status: "cancelled", link: "none", acknowledged: false },
  { status: "cancelled", link: "prepared", acknowledged: false },
  { status: "cancelled", link: "confirmed", acknowledged: false },
  { status: "completed", link: "prepared", acknowledged: false },
  { status: "completed", link: "confirmed", acknowledged: true },
  { status: "completed", link: "prepared", acknowledged: false, anchor: "fermenter_preparation" },
] as const)(
  "checks $status batch deletion with $link fermentation with and without acknowledgment",
  async ({ status, link, acknowledged, ...scenario }) => {
    const dialog = manageDeleteDialog(onTestFinished);
    let absent = false;
    const planned = {
      batch_id: "b2",
      recipe_id: "stout",
      recipe_name: "Dry stout",
      planned_at: "2090-12-09T14:00:00Z",
      status,
      revision: 1,
    };
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return absent ? [] : [planned];
        case "brewery/brews/get":
          return brewSnapshot({ batch_id: planned.batch_id, revision: 3, stage: "completed" });
        case "brewery/brews/report":
          return brewReport(3, { batch_id: planned.batch_id });
        case "brewery/batches/get":
          if (absent) throw { code: "batch_not_found" };
          return {
            batch: {
              id: planned.batch_id,
              brew:
                status !== "planned"
                  ? {
                      recipe: stout.recipe,
                      planned_at: planned.planned_at,
                      started_at: "2091-01-03T10:00:00Z",
                      journal: [
                        ...(link === "none"
                          ? []
                          : [
                              {
                                type: "anchor" in scenario ? scenario.anchor : "transfer",
                                fermentation_batch_id: "synthetic-request",
                                ...(link === "confirmed"
                                  ? { fermentation_entry_id: "synthetic-entry" }
                                  : {}),
                              },
                            ]),
                        {
                          type: "transition",
                          to: status,
                          occurred_at: "2091-01-03T11:00:00Z",
                        },
                      ],
                    }
                  : { planned_at: planned.planned_at },
            },
            recipe_name: planned.recipe_name,
            ...(status === "planned" ? { edit_form: { data: {}, schema: [] } } : {}),
            completed_brew: status === "completed",
            revision: 3,
          };
        case "brewery/batches/delete":
          absent = true;
          if (acknowledged) return null;
          throw new Error("Connection lost");
      }
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
    const root = card.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();

    await vi.waitFor(() =>
      expect(root.querySelector('ha-dropdown-item[value="delete"]')).toMatchObject({
        disabled: false,
      }),
    );
    if (status === "completed")
      expect(root.querySelector(".batch-actions ha-button")?.textContent).toContain("Brew report");
    selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
    await vi.waitFor(() => expect(dialog()).toBeTruthy());
    expect(dialog()!.shadowRoot!.textContent).toContain("Dry stout");
    expect(dialog()!.shadowRoot!.textContent).toContain(status !== "planned" ? "2091" : "2090");
    if (status !== "planned") {
      expect(dialog()!.shadowRoot!.textContent).toContain("journal and measurements");
    }
    const externalWarning = "the resulting device cannot be linked to the deleted batch";
    expect(dialog()!.shadowRoot!.textContent?.includes(externalWarning)).toBe(link === "prepared");
    if (link === "prepared") {
      const callsBeforeCancel = callWS.mock.calls.length;
      dialog()!.shadowRoot!.querySelector<HTMLElement>('[slot="secondaryAction"]')!.click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(callWS.mock.calls).toHaveLength(callsBeforeCancel);
      selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
      await vi.waitFor(() => expect(dialog()!.shadowRoot!.textContent).toContain(externalWarning));
    }
    dialog()!.shadowRoot!.querySelector<HTMLElement>("[variant=danger]")!.click();
    if (!acknowledged) {
      await vi.waitFor(() =>
        expect(root.textContent).toContain(
          "Home Assistant did not confirm the deletion. The item is now absent.",
        ),
      );
    }
    expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/delete")).toEqual([
      [{ type: "brewery/batches/delete", batch_id: "b2", expected_revision: 3 }],
    ]);
    await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeNull());
    expect(
      callWS.mock.calls.every(([{ type }]) =>
        [
          "brewery/recipes/list",
          "brewery/batches/list",
          "brewery/batches/get",
          "brewery/batches/delete",
          "brewery/brews/get",
          "brewery/brews/report",
        ].includes(type),
      ),
    ).toBe(true);
  },
);

it.each([
  { kind: "recipe", result: "success" },
  { kind: "batch", result: "lost" },
])(
  "keeps a $kind deletion locked across remount until its $result result",
  async ({ kind, result }) => {
    const dialog = manageDeleteDialog(onTestFinished);
    const deletion = Promise.withResolvers<null>();
    const row = kind === "recipe" ? ".recipes ha-list-item-button" : ".batches ha-list-item-button";
    const namespace = kind === "recipe" ? "recipes" : "batches";
    const command = `brewery/${namespace}/delete`;
    const get = `brewery/${namespace}/get`;
    let deleted = false;
    const planned = {
      batch_id: "b2",
      recipe_id: "stout",
      recipe_name: "Dry stout",
      planned_at: "2090-12-09T14:00:00Z",
      status: "planned",
      revision: 1,
    };
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return deleted && kind === "recipe" ? [] : [recipeEntry(stout)];
        case "brewery/batches/list":
          return deleted && kind === "batch" ? [] : [planned];
        case "brewery/recipes/get":
          return stout;
        case "brewery/batches/get":
          return {
            batch: { id: planned.batch_id, brew: { planned_at: planned.planned_at } },
            recipe_name: planned.recipe_name,
            edit_form: { data: {}, schema: [] },
            revision: 3,
          };
        case command:
          return deletion.promise;
      }
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
    const root = card.shadowRoot!;
    const calls = (type: string) => callWS.mock.calls.filter(([request]) => request.type === type);
    const trigger = () =>
      root.querySelector<HTMLElement & { disabled: boolean }>('ha-dropdown-item[value="delete"]');
    await vi.waitFor(() => expect(root.querySelector(row)).toBeTruthy());
    root.querySelector<HTMLElement>(row)!.click();
    await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
    selectMenuItem(trigger()!);
    await vi.waitFor(() => expect(dialog()).toBeTruthy());
    dialog()!.shadowRoot!.querySelector<HTMLElement>("[variant=danger]")!.click();
    await vi.waitFor(() => expect(calls(command)).toHaveLength(1));

    card.remove();
    document.body.append(card);
    await vi.waitFor(() => expect(root.querySelector("[inert]")).toBeTruthy());
    expect(calls(get)).toHaveLength(1);
    expect(!trigger() || trigger()?.disabled || trigger()?.closest("[inert]")).toBeTruthy();
    expect(root.querySelector("ha-button")?.disabled).toBe(true);

    if (result === "success") {
      deleted = true;
      deletion.resolve(null);
      await vi.waitFor(() => expect(calls("brewery/batches/list")).toHaveLength(2));
      await vi.waitFor(() => expect(root.querySelector(row)).toBeNull());
    } else {
      deletion.reject(new Error("Connection lost"));
      await vi.waitFor(() => expect(root.textContent).toContain("Home Assistant did not confirm"));
      expect(calls(get)).toHaveLength(2);
      card.remove();
      document.body.append(card);
      await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
      expect(root.textContent).toContain("Home Assistant did not confirm");
    }
    expect(calls(command)).toHaveLength(1);
  },
);

it("retains a late deletion result without redirecting the other recipe", async () => {
  const dialog = manageDeleteDialog(onTestFinished);
  const deletion = Promise.withResolvers<null>();
  const other = {
    ...stout,
    recipe: {
      ...stout.recipe,
      id: "other",
      beerjson: {
        ...stout.recipe.beerjson,
        name: "Other recipe",
      },
    },
  };
  const callWS = vi.fn(async ({ type, recipe_id }: { type: string; recipe_id?: string }) => {
    if (type === "brewery/recipes/delete") return deletion.promise;
    if (type === "brewery/recipes/get") return recipe_id === "other" ? other : stout;
    return [];
  });
  const navigation = createCardNavigation();
  navigation.push({ name: "recipe", id: "stout" });
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(Card, {
    hass: { language: "en", callWS, user: { is_admin: true } },
    navigation,
    back: navigation.back,
  });
  app.mount(root);
  onTestFinished(() => app.unmount());
  const trigger = () => root.querySelector<HTMLElement & { disabled: boolean }>("ha-icon-button");
  await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
  selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
  await vi.waitFor(() => expect(dialog()).toBeTruthy());
  dialog()!.shadowRoot!.querySelector<HTMLElement>("[variant=danger]")!.click();
  await vi.waitFor(() => expect(root.querySelector("[inert]")).toBeTruthy());

  navigation.replace({ name: "catalog" });
  await vi.waitFor(() =>
    expect(root.querySelector(".empty-heading")?.textContent).toBe("No recipes"),
  );
  navigation.push({ name: "recipe", id: "other" });
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Other recipe"));
  deletion.resolve(null);
  await vi.waitFor(() =>
    expect(
      navigation.deletion({ name: "recipe", id: "stout" }).state.get()["recipe:stout"],
    ).toEqual({
      phase: "deleted",
    }),
  );
  expect(root.querySelector("h2")?.textContent).toBe("Other recipe");
  navigation.push({ name: "recipe", id: "stout" });
  await vi.waitFor(() => expect(navigation.state.get().screen.name).toBe("catalog"));
});

it.each(["success", "error", "localized error", "reconnect"] as const)(
  "keeps the fresh recipe after a stale deletion verification %s",
  async (late) => {
    const dialog = manageDeleteDialog(onTestFinished);
    const first = Promise.withResolvers<typeof stout>();
    const second = Promise.withResolvers<typeof stout>();
    const translation = Promise.withResolvers<() => string>();
    const finalDelete = Promise.withResolvers<null>();
    const translations = vi.fn(() => translation.promise);
    const reads = vi
      .fn()
      .mockResolvedValueOnce(stout)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const writes = vi
      .fn()
      .mockRejectedValueOnce({ code: "revision_conflict" })
      .mockReturnValueOnce(finalDelete.promise);
    const socket = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    const callWS = vi.fn(async (request: { type: string }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [];
        case "brewery/recipes/get":
          return reads();
        case "brewery/recipes/delete":
          return writes(request);
        default:
          throw new Error(request.type);
      }
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"], true, translations);
    card.hass = {
      language: "en",
      user: { is_admin: true },
      callWS: callWS as HomeAssistant["callWS"],
      connection: socket,
      loadBackendTranslation: translations,
    };
    const root = card.shadowRoot!;
    const trigger = () => root.querySelector<HTMLElement & { disabled: boolean }>("ha-icon-button");
    const confirm = async () => {
      await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
      selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
      await vi.waitFor(() =>
        expect(dialog()?.shadowRoot?.querySelector("[variant=danger]")).toBeTruthy(),
      );
      return dialog()!.shadowRoot!.querySelector<HTMLElement>("[variant=danger]")!;
    };
    await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipe-row")!.click();
    (await confirm()).click();
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));

    const failure = {
      code: "catalog_unavailable",
      translation_domain: "brewery",
      translation_key: "catalog_unavailable",
    };
    if (late === "localized error") {
      first.reject(failure);
      await vi.waitFor(() => expect(translations).toHaveBeenCalledOnce());
    }
    if (late === "reconnect") {
      socket.connected = false;
      socket.dispatchEvent(new Event("disconnected"));
      socket.connected = true;
      socket.dispatchEvent(new Event("ready"));
      socket.dispatchEvent(new Event("ready"));
    } else {
      card.remove();
      await nextTick();
      document.body.append(card);
    }
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
    const updated = {
      revision: 2,
      recipe: { ...stout.recipe, beerjson: { ...stout.recipe.beerjson, name: "Fresh stout" } },
    };
    second.resolve(updated);
    await vi.waitFor(() => {
      expect(root.querySelector("h2")?.textContent).toBe("Fresh stout");
      expect(trigger()?.disabled).toBe(false);
    });
    if (late === "error") first.reject(failure);
    else if (late === "localized error") translation.resolve(() => "Stale localized error");
    else first.resolve(stout);

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(root.querySelector("h2")?.textContent).toBe("Fresh stout");
    expect(root.textContent).not.toContain("Stale localized error");
    expect(root.textContent).not.toContain("Could not complete the request");
    if (late === "error") expect(translations).not.toHaveBeenCalled();
    expect(writes).toHaveBeenCalledOnce();
    const next = await confirm();
    expect(writes).toHaveBeenCalledOnce();
    next.click();
    expect(writes).toHaveBeenLastCalledWith({
      type: "brewery/recipes/delete",
      recipe_id: "stout",
      expected_revision: 2,
    });
    finalDelete.resolve(null);
    await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
  },
);
