// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { nextTick } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { HopPassport } from "../../features/hops/hop-passport";
import { createBreweryCard, installBreweryCardFixture } from "../fixtures/brewery-card";
import { waitForUi } from "../wait-for-ui";

installBreweryCardFixture();

import { dialogButton, manageDeleteDialog } from "../fixtures/brewery-card-dialogs";

const list = "brewery/hop_packages/list";
const create = "brewery/hop_packages/create";
const update = "brewery/hop_packages/update";
const remove = "brewery/hop_packages/delete";

async function confirmRemove(dialog: ReturnType<typeof manageDeleteDialog>) {
  await waitForUi(() => expect(dialogButton(dialog(), "Delete")).toBeDefined());
  dialogButton(dialog(), "Delete")!.click();
}

class Connection extends EventTarget {
  connected = true;
  subscribeMessage = vi.fn(async () => async () => {});
  setConnected(connected: boolean) {
    this.connected = connected;
    this.dispatchEvent(new Event(connected ? "ready" : "disconnected"));
  }
}

function passport(id: string, name: string): HopPassport {
  return {
    package: { id, facts: { name, observed_on: "2026-12-29" } },
    revision: 1,
    presets: { home_temperature_c: -18, home_packaging: "vacuum", retail_packaging: "vacuum" },
  };
}

function mount(
  respond: (message: Record<string, unknown>) => unknown,
  {
    panel = false,
    user = "brewer",
    key,
    preview = false,
    admin = false,
    connection,
  }: {
    panel?: boolean;
    user?: string;
    key?: string;
    preview?: boolean;
    admin?: boolean;
    connection?: Connection;
  } = {},
) {
  const request = vi.fn(async (message: Record<string, unknown>) => respond(message));
  const card = createBreweryCard("brewery-hop-packages-card");
  card.setConfig({ navigation_session_key: key });
  card.layout = panel ? "panel" : "sections";
  card.preview = preview;
  const hass: HomeAssistant = {
    language: "en",
    user: { id: user, is_admin: admin },
    connection,
    callWS: <T>(message: Record<string, unknown>) =>
      (message.type === "brewery/hop_packages/preview"
        ? Promise.resolve({ unavailable_reason: "missing_start" })
        : request(message)) as Promise<T>,
  };
  card.hass = hass;
  document.body.append(card);
  const root = card.shadowRoot!;
  const button = (label: string) =>
    [...root.querySelectorAll<HTMLElement & { disabled?: boolean }>("ha-button")].find(
      (el) => el.textContent?.trim() === label && !el.closest('[style*="display: none"]'),
    );
  async function click(label: string) {
    await waitForUi(() => {
      expect(button(label), label).toBeDefined();
      expect(button(label)?.disabled).toBeFalsy();
    });
    button(label)!.click();
    await nextTick();
  }
  async function name(value: string) {
    await waitForUi(() => expect(root.querySelector(".passport-editor")).toBeTruthy());
    const input = root.querySelector<HTMLInputElement>(".passport-editor > label ha-input")!;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    return input;
  }
  return { card, hass, root, request, button, click, name };
}

it("registers an independent card and refreshes another instance without remounting", async () => {
  expect(window.customCards).toContainEqual(
    expect.objectContaining({ type: "brewery-hop-packages-card" }),
  );
  let rows = [passport("first", "Northern Brewer")];
  const refresh = Promise.withResolvers<never>();
  let refuseRead = false;
  const first = mount((message) => {
    if (message.type === create) {
      const row = passport("new", (message.facts as { name: string }).name);
      rows = [...rows, row];
      return row;
    }
    return rows;
  });
  const second = mount(() => (refuseRead ? refresh.promise : rows));
  await waitForUi(() => expect(second.root.textContent).toContain("Northern Brewer"));
  expect(second.root.textContent).not.toContain("Without passport");
  await first.click("New passport");
  await first.name("Cascade");
  await first.click("Save");
  await waitForUi(() => expect(first.root.querySelector(".passport-editor")).toBeNull());
  await waitForUi(() => expect(document.activeElement).toBe(first.card));
  expect(second.root.textContent).not.toContain("Cascade");
  const refreshButton = second.button("Refresh")!;
  refreshButton.focus();
  refuseRead = true;
  await second.click("Refresh");
  refreshButton.click();
  expect(second.request.mock.calls).toEqual([[{ type: list }], [{ type: list }]]);
  expect(second.button("New passport")?.disabled).toBe(true);
  expect(second.root.textContent).toContain("Northern Brewer");
  expect(document.activeElement).toBe(second.card);
  refresh.reject({ code: "invalid_storage" });
  await waitForUi(() => expect(second.root.textContent).toContain("invalid_storage"));
  refuseRead = false;
  await second.click("Read current passports");
  await waitForUi(() => expect(second.root.textContent).toContain("Cascade"));
  expect(document.activeElement).toBe(second.card);
  expect(second.button("Refresh")).toBe(refreshButton);
  expect(second.root.textContent).not.toContain("invalid_storage");
  expect(second.request.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ type: list }]));
  expect(first.request.mock.calls.map(([message]) => message.type)).toEqual([list, create]);
});

it.each([create, update, remove])("guards cold recovery after %s", async (command) => {
  const dialog = manageDeleteDialog(onTestFinished);
  const reply = Promise.withResolvers<HopPassport>();
  const before = passport("server-id", "Northern Brewer");
  const row = { ...passport("server-id", "Cascade"), revision: 2 };
  const initial = command === create ? [] : [before];
  const current = command === remove ? [] : [row];
  const clock = vi.spyOn(Date, "now");
  onTestFinished(() => clock.mockRestore());
  const connection = new Connection();
  let serverRows = initial;
  const first = mount(
    (message) => {
      if (message.type === list) return serverRows;
      if (message.type === create) {
        row.package.facts = message.facts as HopPassport["package"]["facts"];
        serverRows = [row];
      }
      return reply.promise;
    },
    { key: "shared", admin: true, connection },
  );
  await waitForUi(() => expect(first.button("New passport")?.disabled).toBe(false));
  if (command === create) await first.click("New passport");
  else first.root.querySelector<HTMLElement>(".passport-choice")!.click();
  if (command === remove) {
    await first.click("Delete");
    await confirmRemove(dialog);
  } else {
    await first.name("Cascade");
    await first.click("Save");
  }
  await waitForUi(() =>
    expect(first.request.mock.calls.map(([message]) => message.type)).toEqual([list, command]),
  );
  const marker = Object.keys(sessionStorage).find((key) => key.includes(":passport-write:"))!;
  expect(sessionStorage.getItem(marker)).toBe("1");
  if (command === create) {
    const collision = mount(() => [], { key: "shared", admin: true });
    await waitForUi(() => expect(collision.button("New passport")?.disabled).toBe(false));
    expect(collision.button("I checked the result")).toBeUndefined();
    expect(collision.request.mock.calls).toEqual([[{ type: list }]]);
    collision.card.remove();
    collision.card.hass = { ...collision.hass, user: { id: "disposed", is_admin: true } };

    connection.setConnected(false);
    connection.setConnected(true);
    await waitForUi(() => expect(first.button("I checked the result")).toBeDefined());
    expect(first.root.querySelector(".passport-editor")).toBeNull();
    expect(first.button("New passport")?.disabled).toBe(true);
    expect(first.request.mock.calls.map(([message]) => message.type)).toEqual([list, create, list]);
    expect(sessionStorage.getItem(marker)).toBe("1");
  }
  first.card.remove();

  const other = mount(() => [row], { key: "shared", user: "other" });
  await waitForUi(() => expect(other.root.textContent).toContain("Cascade"));
  await waitForUi(() => expect(other.button("New passport")?.disabled).toBe(false));

  clock.mockReturnValue(Date.now() + 300_001);
  const freshRead = Promise.withResolvers<HopPassport[]>();
  const restored = mount(() => freshRead.promise, { key: "shared", admin: true });
  await waitForUi(() => expect(restored.button("New passport")?.disabled).toBe(true));
  expect(restored.button("I checked the result")).toBeUndefined();
  freshRead.resolve(current);
  await waitForUi(() => expect(restored.button("I checked the result")).toBeDefined());
  expect(restored.root.querySelector(".passport-editor")).toBeNull();
  expect(restored.button("New passport")?.disabled).toBe(true);
  expect(restored.request.mock.calls).toEqual([[{ type: list }]]);
  reply.resolve(row);
  await nextTick();
  expect(sessionStorage.getItem(marker)).toBe("1");
  await restored.click("I checked the result");
  await waitForUi(() => expect(restored.button("New passport")?.disabled).toBe(false));
  expect(sessionStorage.getItem(marker)).toBeNull();
  expect(restored.request.mock.calls).toEqual([[{ type: list }]]);
});

it("uses the Panel history for the editor and leaves preview read-only", async ({
  onTestFinished,
}) => {
  const original = history.state;
  history.replaceState({ haRoot: true }, "");
  history.pushState({ haPanel: true }, "");
  onTestFinished(() => history.replaceState(original, ""));
  const preview = mount(() => [passport("preview", "Saaz")], { panel: true, preview: true });
  await waitForUi(() => expect(preview.root.textContent).toContain("Saaz"));
  expect(preview.button("New passport")).toBeUndefined();
  expect(preview.root.querySelector("ha-list-item-button")).toBeNull();

  const held = Promise.withResolvers<never>();
  const panel = mount(
    (message) => (message.type === list ? [passport("panel", "Cascade")] : held.promise),
    { panel: true },
  );
  await waitForUi(() => expect(panel.root.textContent).toContain("Cascade"));
  panel.root.querySelector<HTMLElement>(".passport-choice")!.click();
  await waitForUi(() => expect(panel.root.querySelector(".passport-editor")).not.toBeNull());
  expect(history.state["ha-brewery/navigation"].key).toBeGreaterThan(0);
  history.back();
  await waitForUi(() => expect(panel.root.querySelector(".passport-editor")).toBeNull());
  expect(panel.request.mock.calls).toEqual([[{ type: list }]]);
  history.back();
  await waitForUi(() => expect(history.state).toEqual({ haRoot: true }));
  expect(panel.root.querySelector(".passport-editor")).toBeNull();
  history.forward();
  await waitForUi(() => expect(history.state?.haPanel).toBe(true));

  await panel.click("New passport");
  await panel.name("Saaz");
  await panel.click("Save");
  const editorPosition = history.state;
  const pop = vi.fn();
  window.addEventListener("popstate", pop);
  onTestFinished(() => window.removeEventListener("popstate", pop));
  history.back();
  await waitForUi(() => expect(pop).toHaveBeenCalledTimes(2));
  expect(history.state).toEqual(editorPosition);
  expect(Boolean(panel.root.querySelector(".passport-editor"))).toBe(true);
  expect(panel.request.mock.calls.map(([message]) => message.type)).toEqual([list, create]);
});

it("reuses the live editor and reconciles a sent update once after reconnect", async () => {
  const connection = new Connection();
  const old = passport("id", "Northern Brewer");
  let rows = [old];
  const reply = Promise.withResolvers<HopPassport>();
  const ui = mount(
    (message) => {
      if (message.type === update) {
        rows = [
          {
            ...old,
            package: { id: "id", facts: message.facts as HopPassport["package"]["facts"] },
            revision: 2,
          },
        ];
        return reply.promise;
      }
      return rows;
    },
    { connection, key: "transfer" },
  );
  await waitForUi(() => expect(ui.root.textContent).toContain("Northern Brewer"));
  ui.root.querySelector<HTMLElement>(".passport-choice")!.click();
  const input = await ui.name("Saaz");
  connection.setConnected(false);
  await nextTick();
  await waitForUi(() => expect(ui.button("Save")?.disabled).toBe(true));
  connection.setConnected(true);
  await waitForUi(() => expect(ui.button("Save")?.disabled).toBe(false));
  expect(ui.root.querySelector(".passport-editor > label ha-input")).toBe(input);
  expect(input.value).toBe("Saaz");

  await ui.click("Save");
  expect(ui.request).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: update,
      package_id: "id",
      expected_revision: 1,
    }),
  );
  ui.card.remove();
  connection.setConnected(false);
  connection.setConnected(true);
  expect(ui.request.mock.calls.map(([message]) => message.type)).toEqual([list, list, update]);
  const fresh = Promise.withResolvers<HopPassport[]>();
  const replacement = mount(() => fresh.promise, { connection, key: "transfer" });
  await waitForUi(() =>
    expect(replacement.root.querySelector(".passport-editor > label ha-input")).toBe(input),
  );
  expect(input.value).toBe("Saaz");
  expect(replacement.button("Save")?.disabled).toBe(true);
  fresh.resolve(rows);
  await waitForUi(() => expect(replacement.root.textContent).toContain("Saaz"));
  expect(replacement.root.querySelector(".passport-editor")).toBeNull();
  expect(ui.root.querySelector(".passport-card")).toBeNull();
  expect(replacement.request.mock.calls).toEqual([[{ type: list }]]);
  ui.card.hass = { ...ui.hass, user: { id: "old-host", is_admin: true } };
  reply.resolve(old);
  await nextTick();
  expect(replacement.root.textContent).toContain("Saaz");
  expect(replacement.request.mock.calls).toEqual([[{ type: list }]]);
});

it("keeps revisions from each instance and refreshes the other after update and delete", async () => {
  const dialog = manageDeleteDialog(onTestFinished);
  let rows = [passport("id", "Northern Brewer")];
  const respond = (message: Record<string, unknown>) => {
    if (message.type === list) return rows;
    const row = rows[0]!;
    if (message.expected_revision !== row.revision) throw { code: "revision_conflict" };
    if (message.type === remove) {
      rows = [];
      return null;
    }
    expect(message.type).toBe(update);
    const saved = {
      ...row,
      revision: row.revision + 1,
      package: { ...row.package, facts: message.facts as HopPassport["package"]["facts"] },
    };
    rows = [saved];
    return saved;
  };
  const first = mount(respond, { admin: true });
  const second = mount(respond);
  for (const card of [first, second]) {
    await waitForUi(() => expect(card.root.textContent).toContain("Northern Brewer"));
    card.root.querySelector<HTMLElement>(".passport-choice")!.click();
  }
  expect(second.button("Delete")).toBeUndefined();
  await first.name("Cascade");
  await second.name("Saaz");
  await first.click("Save");
  await waitForUi(() => expect(first.root.textContent).toContain("Cascade"));
  await second.click("Save");
  await waitForUi(() => expect(second.button("Save")?.disabled).toBe(true));
  expect(second.request.mock.calls.map(([message]) => message.type)).toEqual([list, update, list]);
  expect(second.request.mock.calls[1][0].expected_revision).toBe(1);
  expect(rows[0]?.package.facts.name).toBe("Cascade");
  await second.click("Cancel");
  await second.click("Refresh");
  await waitForUi(() => expect(second.root.textContent).toContain("Cascade"));

  first.root.querySelector<HTMLElement>(".passport-choice")!.click();
  await first.click("Delete");
  await confirmRemove(dialog);
  await waitForUi(() => expect(first.root.querySelector(".passport-choice")).toBeNull());
  expect(first.request).toHaveBeenLastCalledWith({
    type: remove,
    package_id: "id",
    expected_revision: 2,
  });
  expect(second.root.textContent).toContain("Cascade");
  await second.click("Refresh");
  await waitForUi(() => expect(second.root.querySelector(".passport-choice")).toBeNull());
  expect(second.request.mock.calls.map(([message]) => message.type)).toEqual([
    list,
    update,
    list,
    list,
    list,
  ]);
});

it("requires explicit verification even if a create is absent from the fresh list", async () => {
  const connection = new Connection();
  const reply = Promise.withResolvers<HopPassport>();
  const ui = mount((message) => (message.type === list ? [] : reply.promise), {
    connection,
    key: "absent",
  });
  await ui.click("New passport");
  await ui.name("Saaz");
  await ui.click("Save");
  connection.setConnected(false);
  connection.setConnected(true);
  await waitForUi(() => expect(ui.button("I checked the result")).toBeDefined());
  expect(ui.button("New passport")?.disabled).toBe(true);
  expect(ui.root.querySelector(".passport-editor")).toBeNull();
  reply.resolve(passport("late", "Late ACK"));
  await nextTick();
  expect(ui.root.textContent).not.toContain("Late ACK");
  await ui.click("I checked the result");
  await waitForUi(() => expect(ui.button("New passport")?.disabled).toBe(false));
  expect(ui.request.mock.calls.map(([message]) => message.type)).toEqual([list, create, list]);
});

it("invalidates held delete across a downgrade and isolates a different user", async () => {
  const dialog = manageDeleteDialog(onTestFinished);
  const row = passport("old", "Saaz");
  const reply = Promise.withResolvers<null>();
  const read = Promise.withResolvers<HopPassport[]>();
  let firstRead = true;
  const ui = mount(
    (message) => {
      if (message.type === remove) return reply.promise;
      if (!firstRead) return read.promise;
      firstRead = false;
      return [row];
    },
    { admin: true, key: "rights" },
  );
  await waitForUi(() => expect(ui.root.textContent).toContain("Saaz"));
  ui.root.querySelector<HTMLElement>(".passport-choice")!.click();
  await ui.click("Delete");
  await confirmRemove(dialog);
  const admin = ui.hass;
  ui.card.hass = { ...admin, user: { id: "brewer", is_admin: false } };
  await waitForUi(() =>
    expect(ui.request.mock.calls.map(([message]) => message.type)).toEqual([list, remove, list]),
  );
  expect(ui.button("Delete")).toBeUndefined();
  const next = vi.fn(async () => [passport("other", "Cascade")]);
  ui.card.hass = {
    ...admin,
    user: { id: "other", is_admin: false },
    callWS: <T>() => next() as Promise<T>,
  };
  await waitForUi(() => expect(ui.root.textContent).toContain("Cascade"));
  expect(ui.button("I checked the result")).toBeUndefined();
  expect(ui.root.querySelector(".passport-editor")).toBeNull();
  read.resolve([]);
  reply.resolve(null);
  await nextTick();
  expect(ui.root.textContent).toContain("Cascade");
  expect(next).toHaveBeenCalledOnce();
  expect(ui.request.mock.calls.map(([message]) => message.type)).toEqual([list, remove, list]);
});
