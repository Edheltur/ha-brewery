// @vitest-environment happy-dom
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import PassportSelect from "../../features/hops/passport-select.vue";
import HopPassportPicker from "../../features/hops/hop-passport-picker.vue";
import type { HopPassport } from "../../features/hops/hop-passport";
import type { HomeAssistant } from "../../websocket/home-assistant";

import { installBreweryCardFixture } from "../fixtures/brewery-card";
import { dialogButton, manageDeleteDialog } from "../fixtures/brewery-card-dialogs";
import { waitForUi } from "../wait-for-ui";
import { PassportSubscription } from "../fixtures/passport-subscription";

installBreweryCardFixture();
beforeAll(() => customElements.define("ha-country-picker", class extends HTMLElement {}));
const previewCommand = "brewery/hop_packages/preview";

const list = "brewery/hop_packages/list";
const create = "brewery/hop_packages/create";
const update = "brewery/hop_packages/update";
const remove = "brewery/hop_packages/delete";

function passport(id: string, revision = 1): HopPassport {
  return {
    package: { id, facts: { name: "Northern Brewer", observed_on: "2026-12-26" } },
    revision,
    presets: { home_temperature_c: -18, home_packaging: "vacuum", retail_packaging: "vacuum" },
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});

async function flush() {
  await vi.dynamicImportSettled();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}
async function mount(
  call: (request: Record<string, unknown>) => unknown,
  admin = false,
  options: { initialName?: string; controlPreview?: boolean; autoEvents?: boolean } = {},
) {
  const dialog = manageDeleteDialog(onTestFinished);
  const request = vi.fn(async (message: Record<string, unknown>) => {
    const result = await call(message);
    if (options.autoEvents !== false && [create, update, remove].includes(String(message.type)))
      connection.commit(result as HopPassport | null, message.package_id);
    return result;
  });
  const connection = new PassportSubscription();
  connection.read = request;
  const client = shallowRef<HomeAssistant>({
    language: "en",
    connection,
    user: { id: "brewer", is_admin: admin },
    callWS: <T>(message: Record<string, unknown>) =>
      (message.type === previewCommand && !options.controlPreview
        ? Promise.resolve({ unavailable_reason: "missing_start" })
        : request(message)) as Promise<T>,
  });
  const context = shallowRef("addition:1");
  const selectedId = shallowRef<string>();
  const picked = vi.fn();
  const closed = vi.fn();
  const picker = shallowRef<InstanceType<typeof HopPassportPicker>>();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(HopPassportPicker, {
        ref: picker,
        hass: client.value,
        contextKey: context.value,
        selectedId: selectedId.value,
        initialName: options.initialName,
        onSelect: picked,
        onClose: closed,
      }),
  });
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  await flush();

  async function click(name: string, index = 0, waitForPreview = true) {
    const buttons = [...host.querySelectorAll<HTMLElement>("ha-button")].filter(
      (el) => el.textContent?.trim() === name && !el.closest('[style*="display: none"]'),
    );
    expect(buttons[index], name).toBeDefined();
    if (
      name === "Save" &&
      waitForPreview &&
      !options.controlPreview &&
      (buttons[index] as HTMLElement & { disabled?: boolean }).disabled
    ) {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(350);
      else await waitForUi(() => expect(buttons[index]).toHaveProperty("disabled", false));
    }
    buttons[index].click();
    await flush();
  }
  async function input(selector: string, value: string) {
    const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    expect(field, selector).toBeTruthy();
    field!.value = value;
    field!.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
  }
  async function back() {
    picker.value?.back();
    await flush();
  }
  async function edit(index = 0) {
    host.querySelectorAll<HTMLElement>("ha-icon-button")[index].click();
    await flush();
  }
  async function answerDeletion(label: "Delete" | "Cancel") {
    await waitForUi(() => expect(dialogButton(dialog(), label)).toBeDefined());
    dialogButton(dialog(), label)!.click();
    await flush();
  }
  return {
    host,
    request,
    context,
    selectedId,
    client,
    picked,
    closed,
    click,
    input,
    back,
    edit,
    dialog,
    answerDeletion,
  };
}

it("keeps the picker's draft and selection through external updates and deletion", async () => {
  const original = passport("original");
  const other = passport("other");
  other.package.facts.name = "Cascade";
  const ui = await mount(() => [original, other]);
  const connection = ui.client.value.connection as PassportSubscription;
  ui.selectedId.value = "original";
  await ui.edit();
  await ui.input(".passport-editor > label ha-input", "Unsaved draft");

  const changed = structuredClone(original);
  changed.package.facts.name = "External update";
  changed.revision = 2;
  connection.publish([changed, other]);
  await flush();
  expect(ui.host.querySelector(".passport-choice[aria-current='true']")?.textContent).toContain(
    "External update",
  );
  connection.publish([other]);
  await flush();
  expect(ui.host.querySelector<HTMLInputElement>(".passport-editor > label ha-input")?.value).toBe(
    "Unsaved draft",
  );
  expect(ui.picked).not.toHaveBeenCalled();
  await ui.click("Cancel");
  expect(ui.host.querySelector(".passport-choice")?.textContent).toContain("Cascade");
  expect(ui.host.querySelector(".passport-choice[aria-current='true']")).toBeNull();
  expect(ui.selectedId.value).toBe("original");
  expect(ui.closed).not.toHaveBeenCalled();
  await ui.back();
  expect(ui.closed).toHaveBeenCalledOnce();
  expect(ui.request.mock.calls.map(([message]) => message.type)).toEqual([list]);
});

it("selects colliding passports by ID and saves a comma AA with month precision and explicit origin", async () => {
  const first = passport("first");
  const second = passport("second");
  first.package.facts.declared_aa_pct = 5.01;
  const ui = await mount((message) =>
    message.type === list
      ? [first, second]
      : {
          ...passport("new"),
          package: { id: "new", facts: message.facts },
        },
  );
  expect(ui.host.textContent).toContain("Label AA unknown");
  expect(ui.host.querySelectorAll("code")).toHaveLength(0);
  expect([...ui.host.querySelectorAll("li strong")].map((item) => item.textContent)).toEqual([
    "Northern Brewer · №1",
    "Northern Brewer · №2",
  ]);
  await ui.edit(1);
  expect(ui.picked).not.toHaveBeenCalled();
  await ui.click("Cancel");
  ui.host.querySelectorAll<HTMLElement>(".passport-choice")[1].click();
  await flush();
  expect(ui.picked).toHaveBeenLastCalledWith(second);
  expect(ui.host.textContent).not.toContain("Permanently delete");
  await ui.click("New passport");
  await ui.input(".passport-editor > label ha-input", "Northern Brewer");
  await ui.input(".decimal input", "5,04");
  await ui.input("input[aria-label='Retail repacking']", "2026-12");
  const hemisphere = [
    ...ui.host.querySelectorAll<HTMLSelectElement>(".passport-editor select"),
  ].find((item) => [...item.options].some((option) => option.value === "north"))!;
  hemisphere.value = "north";
  hemisphere.dispatchEvent(new Event("change"));
  await flush();
  await ui.click("Save");
  expect(ui.request).toHaveBeenLastCalledWith({
    type: create,
    facts: {
      name: "Northern Brewer",
      observed_on: expect.any(String),
      declared_aa_pct: 5.04,
      retail_repacked: { precision: "month", value: "2026-12", source: "reported" },
      growing_origin: { hemisphere: "north" },
    },
  });
  const saved = [...ui.host.querySelectorAll("ul.passports > li")];
  const index = saved.findIndex((entry) => entry.textContent?.includes("Label AA 5.04 %"));
  expect(index).toBeGreaterThanOrEqual(0);
  expect(saved.some((entry) => entry.textContent?.includes("Label AA 5.01 %"))).toBe(true);
  await ui.edit(index);
  expect(ui.host.querySelector<HTMLInputElement>(".decimal input")?.value).toBe("5.04");
});

it("keeps a pending or unknown create mounted on Back until reconciliation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const reply = Promise.withResolvers<HopPassport>();
  let rows: HopPassport[] = [];
  const ui = await mount((message) => {
    if (message.type === list) return rows;
    expect(message.type).toBe(create);
    rows = [
      {
        ...passport("created"),
        package: { id: "created", facts: message.facts as HopPassport["package"]["facts"] },
      },
    ];
    return reply.promise;
  });
  await ui.click("New passport");
  await ui.back();
  expect(ui.host.querySelector("textarea")).toBeNull();
  expect(ui.closed).not.toHaveBeenCalled();
  await ui.click("New passport");
  await ui.input(".passport-editor > label ha-input", "Pending create");
  await ui.click("Save");
  await ui.back();
  expect(ui.host.querySelector<HTMLInputElement>(".passport-editor > label ha-input")?.value).toBe(
    "Pending create",
  );
  await vi.advanceTimersByTimeAsync(15_000);
  await ui.back();
  expect(ui.closed).not.toHaveBeenCalled();
  await ui.click("Read current passports");
  reply.resolve(passport("obsolete ACK"));
  await flush();
  expect(ui.host.textContent).not.toContain("obsolete ACK");
  await ui.back();
  expect(ui.closed).not.toHaveBeenCalled();
  await ui.back();
  expect(ui.closed).toHaveBeenCalledOnce();
  expect(ui.request.mock.calls.map(([message]) => message.type)).toEqual([list, create, list]);
});

it("reads after a lost update ACK and ignores the reconciled answer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const first = passport("first");
  let current = first;
  const late = Promise.withResolvers<HopPassport>();
  const ui = await mount((message) => {
    if (message.type === list) return [current];
    expect(message).toMatchObject({ type: update, package_id: "first", expected_revision: 1 });
    current = {
      ...first,
      revision: 2,
      package: { id: "first", facts: { ...first.package.facts, declared_aa_pct: 0 } },
    };
    return late.promise;
  }, true);
  await ui.edit();
  await ui.input(".decimal input", "0");
  await ui.click("Save");
  await vi.advanceTimersByTimeAsync(15_000);
  await flush();
  expect(ui.host.textContent).toContain("The outcome is unknown");
  expect(ui.request).toHaveBeenCalledTimes(2);
  await ui.click("Read current passports");
  expect(ui.request.mock.calls.map(([request]) => request.type)).toEqual([list, update, list]);
  expect(ui.host.textContent).toContain("Label AA 0 %");
  late.resolve(passport("outdated"));
  await flush();
  expect(ui.host.textContent).not.toContain("outdated");
  expect(ui.picked).not.toHaveBeenCalled();
});

it.each(["context", "user"] as const)(
  "isolates a pending write after changing %s",
  async (change) => {
    const first = passport("first");
    const second = passport("second", 7);
    second.package.facts.name = "Passport B";
    const late = Promise.withResolvers<HopPassport>();
    const listB = Promise.withResolvers<HopPassport[]>();
    let inB = false;
    const ui = await mount(
      (message) => (message.type === list ? (inB ? listB.promise : [first]) : late.promise),
      true,
      { autoEvents: false },
    );
    await ui.edit();
    await ui.input(".decimal input", "0");
    await ui.click("Save");
    expect(ui.request.mock.calls.map(([message]) => message.type)).toEqual([list, update]);
    expect(ui.host.querySelector(".passport-editor")).toBeTruthy();

    inB = true;
    ui.selectedId.value = "second";
    if (change === "context") ui.context.value = "addition:2";
    else ui.client.value = { ...ui.client.value, user: { id: "another", is_admin: true } };
    await flush();
    expect(ui.request.mock.calls.map(([message]) => message.type)).toEqual([list, update, list]);
    listB.resolve([second]);
    await flush();
    const choice = () => ui.host.querySelector<HTMLElement>(".passport-choice");
    expect(choice()?.textContent).toContain("Passport B");
    expect(choice()?.getAttribute("aria-current")).toBe("true");
    await ui.edit();
    const editor = () =>
      ui.host.querySelector<HTMLInputElement>(".passport-editor > label ha-input");
    await ui.input(".passport-editor > label ha-input", "Draft B");
    late.resolve({
      ...first,
      revision: 2,
      package: { ...first.package, facts: { ...first.package.facts, name: "Late ACK A" } },
    });
    await flush();
    expect(editor()?.value).toBe("Draft B");
    expect(choice()?.textContent).toContain("Passport B");
    expect(choice()?.getAttribute("aria-current")).toBe("true");
    expect(ui.host.textContent).not.toContain("Late ACK A");
    expect(ui.picked).not.toHaveBeenCalled();
    expect(ui.request.mock.calls.map(([message]) => message.type)).toEqual([list, update, list]);
    await ui.click("Cancel");
    choice()!.click();
    expect(ui.picked).toHaveBeenCalledExactlyOnceWith(second);
  },
);

it("confirms deletion, preserves the passport after refusal and disables deletion after rights change", async () => {
  const row = passport("first", 3);
  const ui = await mount((message) => {
    if (message.type === list) return [row];
    expect(message).toEqual({ type: remove, package_id: "first", expected_revision: 3 });
    throw { code: "unauthorized" };
  }, true);
  await ui.edit();
  await ui.click("Delete");
  expect(ui.request).toHaveBeenCalledTimes(1);
  await ui.answerDeletion("Cancel");
  expect(ui.request).toHaveBeenCalledTimes(1);
  await ui.click("Delete");
  await ui.answerDeletion("Delete");
  expect(ui.host.textContent).toContain("The server rejected the request");
  expect(ui.host.querySelector("li strong")?.textContent).toBe("Northern Brewer");
  ui.client.value = { ...ui.client.value, user: { id: "brewer", is_admin: false } };
  await flush();
  expect(
    [...ui.host.querySelectorAll("ha-button")].some(
      (item) => item.textContent?.trim() === "Delete",
    ),
  ).toBe(false);
});

it("names the saved passport, retains the draft on cancellation, and drops a stale confirmation", async () => {
  const row = passport("first", 3);
  row.package.facts.declared_aa_pct = 5.01;
  row.package.facts.purchased = { value: "2026-10-15", precision: "day", source: "reported" };
  const duplicate = { ...row, package: { ...row.package, id: "second" } };
  const ui = await mount(({ type }) => {
    if (type !== list) throw Error(String(type));
    return [duplicate, row];
  }, true);
  await ui.edit(1);
  const input = ".passport-editor > label ha-input";
  await ui.input(input, "Unsaved Cascade");
  await ui.click("Delete");
  const label = ui.dialog()?.shadowRoot?.querySelector("li")?.textContent;
  expect(label).toMatch(/Northern Brewer · №1.*5\.01 %.*10\/15\/2026/);
  expect(label).not.toContain("Unsaved Cascade");
  await ui.answerDeletion("Cancel");
  expect(ui.host.querySelector<HTMLInputElement>(input)?.value).toBe("Unsaved Cascade");

  await ui.click("Delete");
  const confirm = dialogButton(ui.dialog(), "Delete")!;
  ui.client.value = { ...ui.client.value, user: { id: "different-admin", is_admin: true } };
  await flush();
  expect(ui.dialog()).toBeNull();
  confirm.click();
  expect(ui.request.mock.calls.every(([request]) => request.type === list)).toBe(true);
});

it("reads back a revision conflict and keeps the editor draft", async () => {
  const before = passport("first", 3);
  const after = {
    ...before,
    revision: 4,
    package: {
      ...before.package,
      facts: { ...before.package.facts, name: "Externally updated" },
    },
  };
  let current = before;
  const ui = await mount((message) => {
    if (message.type === list) return [current];
    expect(message).toEqual({ type: remove, package_id: "first", expected_revision: 3 });
    current = after;
    throw { code: "revision_conflict" };
  }, true);
  await ui.edit();
  const field = ".passport-editor > label ha-input";
  await ui.input(field, "Draft");
  await ui.click("Delete");
  await ui.answerDeletion("Delete");
  expect(ui.request.mock.calls.map(([message]) => message.type)).toEqual([list, remove, list]);
  expect(ui.host.querySelector<HTMLInputElement>(field)?.value).toBe("Draft");
  expect(ui.host.querySelector("li strong")?.textContent).toBe("Externally updated");
  expect(ui.dialog()).toBeNull();
});

it.each([
  [update, "before"],
  [update, "after"],
  [remove, "before"],
  [remove, "after"],
])(
  "reconciles %s on a replacement ready connection with old ACK %s the read",
  async (command, ack) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const row = passport("first");
    const readyConnection = (read: PassportSubscription["read"]) =>
      Object.assign(new PassportSubscription(), { read });
    const reply = Promise.withResolvers<HopPassport | null>();
    const freshRead = Promise.withResolvers<HopPassport[]>();
    const ui = await mount((message) => (message.type === list ? [row] : reply.promise), true);
    ui.client.value = { ...ui.client.value, connection: readyConnection(ui.request) };
    await flush();
    if (command === update) {
      await ui.edit();
      await ui.input(".passport-editor > label ha-input", "Draft on A");
      await ui.click("Save");
    } else {
      await ui.edit();
      await ui.click("Delete");
      await ui.answerDeletion("Delete");
    }
    expect(ui.request.mock.calls.filter(([request]) => request.type === command)).toEqual([
      [expect.objectContaining({ type: command, package_id: "first", expected_revision: 1 })],
    ]);

    const requestB = vi.fn((_message: Record<string, unknown>) => freshRead.promise);
    ui.client.value = {
      ...ui.client.value,
      connection: readyConnection(() => freshRead.promise),
      callWS: <T>(message: Record<string, unknown>) => requestB(message) as Promise<T>,
    };
    await flush();
    expect(ui.host.textContent).toContain("The outcome is unknown");
    expect(requestB).not.toHaveBeenCalled();
    await ui.back();
    expect(ui.closed).not.toHaveBeenCalled();
    const resolveOld = async () => {
      reply.resolve(
        command === update
          ? {
              ...row,
              revision: 2,
              package: { ...row.package, facts: { ...row.package.facts, name: "Old ACK from A" } },
            }
          : null,
      );
      await flush();
    };
    if (ack === "before") {
      await resolveOld();
      expect(ui.host.textContent).toContain("The outcome is unknown");
      expect(ui.host.querySelector("li strong")?.textContent).toBe("Northern Brewer");
    }

    await ui.click("Read current passports");
    const fresh = {
      ...row,
      package: { ...row.package, facts: { ...row.package.facts, name: "Read from B" } },
    };
    freshRead.resolve([fresh]);
    await flush();
    if (ack === "after") await resolveOld();
    expect(requestB.mock.calls).toEqual([[{ type: list }]]);
    expect(ui.request.mock.calls.filter(([request]) => request.type !== list)).toHaveLength(1);
    expect(ui.host.querySelector("li strong")?.textContent).toBe("Read from B");
    if (command === update) {
      expect(
        ui.host.querySelector<HTMLInputElement>(".passport-editor > label ha-input")?.value,
      ).toBe("Draft on A");
    } else {
      expect(ui.dialog()).toBeNull();
      expect(ui.host.querySelector(".passport-editor")).toBeTruthy();
    }
  },
);

it("formats aging estimates with HA numbers while preserving declared AA", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const first = passport("first");
  const second = passport("second");
  first.package.facts.declared_aa_pct = 13.64488861;
  second.package.facts.declared_aa_pct = 13.64512345;
  let rows = [first, second];
  const ui = await mount(
    (message) => {
      if (message.type === list) return structuredClone(rows);
      if (message.type === update) {
        const updated = {
          ...second,
          revision: 2,
          package: { id: "second", facts: message.facts as HopPassport["package"]["facts"] },
        };
        rows = [first, updated];
        return structuredClone(updated);
      }
      const facts = message.facts as HopPassport["package"]["facts"];
      return {
        evaluated_on: facts.observed_on,
        aging: {
          start: facts.observed_on,
          purchase: facts.observed_on,
          period_days: [0, 0, 0],
          factor: 0.9803940892907503,
          remaining_aa: facts.declared_aa_pct! / 100,
          reported_intervals: [],
        },
      };
    },
    false,
    { controlPreview: true },
  );
  ui.client.value = { ...ui.client.value, locale: { number_format: "decimal_comma" } };
  await flush();
  const status = () =>
    ui.host.querySelector(".passport-editor p[role=status]")?.textContent?.trim();
  const labels = () =>
    [...ui.host.querySelectorAll(".passport-choice")].map((choice) => choice.textContent);
  const aa = () =>
    ui.host.querySelector<HTMLInputElement>(".passport-editor .decimal input")?.value;
  expect(labels()).toEqual([
    expect.stringContaining("Label AA 13,64488861 %"),
    expect.stringContaining("Label AA 13,64512345 %"),
  ]);
  await ui.edit();
  expect(aa()).toBe("13,64488861");
  await vi.advanceTimersByTimeAsync(350);
  await flush();
  const estimate = status();
  expect(estimate).toMatch(/F 0,9804.*13,6 %/s);
  await ui.click("Cancel");
  await ui.edit(1);
  expect(aa()).toBe("13,64512345");
  await vi.advanceTimersByTimeAsync(350);
  await flush();
  expect(status()).toBe(estimate);
  await ui.input(".decimal input", "13,64732109");
  await vi.advanceTimersByTimeAsync(350);
  await ui.click("Save");
  expect(ui.request.mock.calls.filter(([request]) => request.type === update)).toEqual([
    [
      {
        type: update,
        package_id: "second",
        expected_revision: 1,
        facts: { ...second.package.facts, declared_aa_pct: 13.64732109 },
      },
    ],
  ]);
  ui.context.value = "addition:readback";
  await flush();
  expect(ui.request).toHaveBeenLastCalledWith({ type: list });
  expect(labels()).toEqual([
    expect.stringContaining("Label AA 13,64488861 %"),
    expect.stringContaining("Label AA 13,64732109 %"),
  ]);
  await ui.edit(1);
  expect(aa()).toBe("13,64732109");
  await ui.click("Cancel");
  ui.host.querySelectorAll<HTMLElement>(".passport-choice")[1]!.click();
  await flush();
  expect(ui.picked).toHaveBeenLastCalledWith(rows[1]);
});

it("preserves reported month dates and home packaging when editing", async () => {
  let row = passport("first");
  const original: HopPassport["package"]["facts"] = {
    ...row.package.facts,
    purchased: { precision: "day", value: "2026-12-15", source: "reported" },
    retail_repacked: {
      precision: "month",
      value: "2026-11",
      source: "reported",
    },
    harvest_year: { value: 2025, source: "reported" },
    growing_origin: { country_code: "US" },
    form: { kind: "unsupported", label: " Cryo ", source: "reported" },
    industrial_packed: { precision: "month", value: "2025-11", source: "reported" },
    retail_storage: { temperature_c: 4 },
    home_storage: { temperature_c: 4, packaging: "air" },
  };
  row.package.facts = original;
  const ui = await mount((message) => {
    if (message.type === list) return [row];
    row = {
      ...row,
      revision: row.revision + 1,
      package: {
        ...row.package,
        facts: message.facts as HopPassport["package"]["facts"],
      },
    };
    return row;
  });
  await ui.edit();
  await ui.input(".decimal input", "0");
  await ui.input("input[aria-label='Purchase']", "2026-10-15");
  await ui.input("input[aria-label='Purchase']", "2026-12-15");
  await ui.click("Save");
  expect(row.package.facts).toEqual({ ...original, declared_aa_pct: 0 });
  await ui.edit();
  await ui.input("input[aria-label='Purchase']", "2027-01-15");
  const clear = ui.host.querySelector<HTMLElement>(
    "ha-icon-button[label='Clear date · Retail repacking']",
  );
  expect(clear).toBeTruthy();
  clear!.click();
  await flush();
  await ui.click("Save");
  const { retail_repacked: _, ...remaining } = original;
  expect(row.package.facts).toEqual({
    ...remaining,
    declared_aa_pct: 0,
    purchased: { precision: "day", value: "2027-01-15", source: "reported" },
  });
  await ui.edit();
  ui.host.querySelector<HTMLElement>("ha-icon-button[label='Clear date · Purchase']")!.click();
  await flush();
  const homePackaging = [...ui.host.querySelectorAll("label")].find((label) =>
    label.textContent?.startsWith("Home packaging"),
  );
  expect(homePackaging?.querySelector("select")?.value).toBe("air");
});

it("prefills Magnum once and keeps only applicable origin facts", async () => {
  const match = (slug: string, countries: string[]) => ({
    name: "Magnum",
    key: { slug, source: "listehoublon", version: "fixture" },
    countries,
    aa_pct: { kind: "point", value: 13 },
  });
  const matches = [match("multi", ["Allemagne", "Australie"]), match("german", ["Allemagne"])];
  const ui = await mount(
    (message) => {
      if (message.type === list) return [];
      if (message.type === "brewery/hop_packages/search") return matches;
      expect(message.type).toBe(create);
      return { ...passport("created"), package: { id: "created", facts: message.facts } };
    },
    false,
    { initialName: "Magnum" },
  );
  await ui.click("New passport");
  const name = ".passport-editor > label ha-input";
  expect(ui.host.querySelector<HTMLInputElement>(name)?.value).toBe("Magnum");
  expect(ui.host.querySelector<HTMLInputElement>(".decimal input")?.value).toBe("");
  expect(ui.host.querySelector(".selected-card")).toBeNull();
  const country = () => ui.host.querySelector<HTMLInputElement>("ha-country-picker")!;
  const hemisphere = () =>
    [...ui.host.querySelectorAll<HTMLSelectElement>(".passport-editor select")].find((item) =>
      [...item.options].some((option) => option.value === "north"),
    );
  const choose = async (value: string) => {
    country().dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
    await flush();
  };
  const select = async (index: number) => {
    const pencil = ui.host.querySelector<HTMLElement>(".selected-card ha-icon-button");
    if (pencil) {
      pencil.click();
      await flush();
    } else await ui.click("Find variety card");
    ui.host.querySelectorAll<HTMLElement>(".candidates ha-list-item-button")[index].click();
    await flush();
  };
  await select(0);
  expect(country().value || "").toBe("");
  await select(1);
  expect(country().value).toBe("DE");
  expect(hemisphere()).toBeUndefined();
  await choose("US");
  expect(country().value).toBe("US");
  expect(hemisphere()).toBeUndefined();
  await choose("AU");
  expect(hemisphere()).toBeUndefined();
  await choose("BR");
  expect(hemisphere()?.value).toBe("__brewery_unspecified__");
  hemisphere()!.value = "south";
  hemisphere()!.dispatchEvent(new Event("change"));
  await flush();
  await ui.input(name, "Magnum hand-labelled");
  await select(1);
  expect(country().value).toBe("BR");
  expect(hemisphere()?.value).toBe("south");
  ui.host.querySelector<HTMLElement>("ha-icon-button[label='Clear country']")!.click();
  await flush();
  expect(country().value || "").toBe("");
  expect(hemisphere()?.value).toBe("__brewery_unspecified__");
  await select(1);
  expect(country().value || "").toBe("");
  ui.host.querySelector<HTMLElement>("ha-icon-button[label='Remove variety card']")!.click();
  await flush();
  ui.client.value = { ...ui.client.value, language: "en" };
  await flush();
  expect(ui.host.querySelector<HTMLInputElement>(name)?.value).toBe("Magnum hand-labelled");
  await ui.click("Save");
  expect(ui.request).toHaveBeenLastCalledWith({
    type: create,
    facts: { name: "Magnum hand-labelled", observed_on: expect.any(String) },
    selection: null,
  });
});

it("ignores a held preview from passport A after opening passport B", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const held = Promise.withResolvers<unknown>();
  const aging = (factor: number) => ({
    evaluated_on: "2026-12-26",
    aging: {
      factor,
      start: "2026-12-01",
      purchase: "2026-12-10",
      remaining_aa: null,
      reported_intervals: [],
      period_days: [9, 0, 16],
    },
  });
  const ui = await mount(
    (request) => {
      if (request.type === list) return [passport("A"), passport("B")];
      return request.package_id === "A" ? held.promise : aging(0.82);
    },
    false,
    { controlPreview: true },
  );
  await ui.edit(0);
  await vi.advanceTimersByTimeAsync(500);
  expect(ui.host.querySelector(".estimate-row ha-spinner")).toBeTruthy();
  await ui.click("Cancel");
  await ui.edit(1);
  await vi.advanceTimersByTimeAsync(350);
  const status = () => ui.host.querySelector(".estimate-row [role=status]")?.textContent;
  expect(status()).toContain("0.82");
  held.resolve(aging(0.61));
  await vi.advanceTimersByTimeAsync(500);
  expect(status()).toContain("0.82");
  expect(ui.host.querySelector(".estimate-row ha-spinner")).toBeNull();
});

it.each(["aging", "refused"] as const)(
  "refreshes midnight preview, then saves after %s",
  async (outcome) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-12-31T18:59:50Z"));
    const preview = "brewery/hop_packages/preview";
    const old = Promise.withResolvers<unknown>();
    const current = Promise.withResolvers<unknown>();
    let saved: HopPassport | undefined;
    const before = "2026-12-31";
    const after = "2027-01-01";
    const aging = (date: string, factor: number) => ({
      evaluated_on: date,
      aging: {
        start: date,
        purchase: date,
        period_days: [0, 0, 0],
        factor,
        remaining_aa: null,
        reported_intervals: [],
      },
    });
    const ui = await mount(
      (message) => {
        if (message.type === list) return saved ? [saved] : [];
        const facts = message.facts as HopPassport["package"]["facts"];
        if (message.type === preview) {
          if (saved) return aging(facts.observed_on, 0.83);
          if (facts.observed_on === before && !facts.notes) return aging(before, 0.71);
          return (facts.observed_on === before ? old : current).promise;
        }
        expect(message.type).toBe(create);
        saved = { ...passport("created"), package: { id: "created", facts } };
        return saved;
      },
      false,
      { controlPreview: true },
    );
    ui.client.value = { ...ui.client.value, config: { time_zone: "Asia/Yekaterinburg" } };
    await flush();
    await ui.click("New passport");
    await ui.input(".passport-editor > label ha-input", "Magnum");
    await vi.advanceTimersByTimeAsync(350);
    expect(ui.request).toHaveBeenLastCalledWith({
      type: preview,
      facts: { name: "Magnum", observed_on: before },
    });
    const status = () =>
      ui.host.querySelector(".passport-editor [role=status]")?.textContent?.trim();
    expect(status()).toContain("0.71");
    await vi.advanceTimersByTimeAsync(150);
    expect(ui.host.querySelector(".estimate-row ha-spinner")).toBeNull();
    await ui.input("textarea", "Draft before midnight");
    await vi.advanceTimersByTimeAsync(350);
    expect(ui.request).toHaveBeenLastCalledWith({
      type: preview,
      facts: { name: "Magnum", observed_on: before, notes: "Draft before midnight" },
    });
    vi.setSystemTime(new Date("2026-12-31T19:00:10Z"));
    await ui.click("Save");
    const saveButton = [
      ...ui.host.querySelectorAll<HTMLElement & { disabled: boolean; loading: boolean }>(
        "ha-button",
      ),
    ].find((button) => button.textContent?.trim() === "Save")!;
    expect(saveButton.disabled).toBe(true);
    expect(status()).toContain("0.71");
    expect(saveButton.loading).toBe(false);
    await ui.click("Save");
    const spinner = () => ui.host.querySelector(".estimate-row ha-spinner");
    await vi.advanceTimersByTimeAsync(499);
    expect(spinner()).toBeNull();
    expect(status()).toContain("0.71");
    await vi.advanceTimersByTimeAsync(1);
    expect(spinner()).toBeTruthy();
    expect(ui.request).toHaveBeenLastCalledWith({
      type: preview,
      facts: { name: "Magnum", observed_on: after, notes: "Draft before midnight" },
    });
    expect([...ui.host.querySelectorAll("option")].some((option) => option.value === "2027")).toBe(
      true,
    );
    if (outcome === "aging") current.resolve(aging(after, 0.83));
    else current.reject(Error("preview refused"));
    await flush();
    expect(status()).toContain(outcome === "aging" ? "0.83" : "unavailable");
    expect(spinner()).toBeNull();
    old.resolve(aging(before, 0.64));
    await flush();
    expect(status()).not.toContain("0.64");
    if (outcome === "refused")
      expect(ui.host.textContent).toContain("save the passport without the estimate");
    if (outcome === "aging") {
      const basis = ui.host.querySelector<HTMLElement & { header: string }>(
        ".passport-editor ha-expansion-panel",
      );
      expect(basis).toMatchObject({ header: "Calculation basis" });
      expect(basis?.textContent).toContain("industrial storage conditions up to purchase");
      await ui.input("input[aria-label='Retail repacking']", "2026-12");
      // A reported month is distinct from an unknown date even when the preview gives zero retail days.
      await vi.advanceTimersByTimeAsync(350);
      await flush();
      expect(basis?.isConnected).toBe(true);
      expect(
        ui.host.querySelector(".passport-editor ha-expansion-panel")?.textContent,
      ).not.toContain("industrial storage conditions up to purchase");
      ui.host
        .querySelector<HTMLElement>("ha-icon-button[label='Clear date · Retail repacking']")!
        .click();
      await vi.advanceTimersByTimeAsync(350);
      await flush();
    }
    expect(saveButton.disabled).toBe(false);
    expect(saveButton.loading).toBe(false);
    expect(ui.request.mock.calls.some(([request]) => request.type === create)).toBe(false);
    await ui.click("Save");
    expect(ui.request).toHaveBeenLastCalledWith({
      type: create,
      facts: { name: "Magnum", observed_on: after, notes: "Draft before midnight" },
    });
    vi.setSystemTime(new Date("2027-01-02T19:00:10Z"));
    await ui.edit();
    await ui.input("textarea", "Updated notes");
    await vi.advanceTimersByTimeAsync(350);
    expect(ui.request).toHaveBeenLastCalledWith({
      type: preview,
      package_id: "created",
      expected_revision: 1,
      facts: { name: "Magnum", observed_on: after, notes: "Updated notes" },
    });
  },
);

it("retains a new draft across a replaced list read and starts creation with current IDs", async () => {
  const obsolete = Promise.withResolvers<HopPassport[]>();
  const replacement = Promise.withResolvers<HopPassport[]>();
  let rows = [passport("initial")];
  const operations = [obsolete, replacement];
  let reads = 0;
  const ui = await mount((request) => {
    if (request.type === list) {
      reads++;
      return reads === 1 ? rows : (operations.shift()?.promise ?? rows);
    }
    expect(request.type).toBe(create);
    rows = [
      {
        ...passport("present-after-reconnect"),
        package: {
          id: "present-after-reconnect",
          facts: request.facts as HopPassport["package"]["facts"],
        },
      },
    ];
    throw { code: "connection_lost" };
  });
  const commands = () => ui.request.mock.calls.map(([request]) => request.type);
  const listeners = new EventTarget();
  const socket = Object.assign(new PassportSubscription(), {
    read: ui.request,
    addEventListener: listeners.addEventListener.bind(listeners),
    removeEventListener: listeners.removeEventListener.bind(listeners),
  });
  await ui.click("New passport");
  await ui.input(".passport-editor > label ha-input", "Retained draft");

  ui.client.value = { ...ui.client.value, connection: socket };
  await flush();
  expect(reads).toBe(2);
  socket.connected = false;
  listeners.dispatchEvent(new Event("disconnected"));
  socket.connected = true;
  listeners.dispatchEvent(new Event("ready"));
  listeners.dispatchEvent(new Event("ready"));
  await flush();
  expect(reads).toBe(3);
  const save = () =>
    [...ui.host.querySelectorAll("ha-button")].find((item) => item.textContent?.trim() === "Save");
  expect(save()).toHaveProperty("disabled", true);
  await ui.click("Save", 0, false);
  expect(commands()).toEqual([list, list, list]);

  replacement.reject({ code: "unauthorized" });
  obsolete.resolve([passport("obsolete")]);
  await flush();
  expect(ui.host.textContent).toContain("Access to hop passports was denied.");
  expect(save()).toHaveProperty("disabled", true);
  expect(ui.host.querySelector<HTMLInputElement>(".passport-editor > label ha-input")?.value).toBe(
    "Retained draft",
  );

  rows = [passport("present-after-reconnect")];
  await ui.click("Read current passports");
  await ui.click("Save");
  await ui.click("Read current passports");
  await waitForUi(() => expect(save()).toHaveProperty("disabled", false));
  expect(commands()).toEqual([list, list, list, list, create, list]);
  await ui.click("Cancel");
  expect(ui.host.querySelector(".passport-choice")?.textContent).toContain("Retained draft");
  await ui.click("New passport");
  expect(save()).toHaveProperty("disabled", false);
});

it("allows cancelling an unverified draft and confirms an empty list after retry", async () => {
  const held = Promise.withResolvers<HopPassport[]>();
  const lateRetry = Promise.withResolvers<HopPassport[]>();
  let reads = 0;
  const ui = await mount(() => {
    reads++;
    if (reads === 1) return [passport("initial")];
    if (reads === 2) return held.promise;
    if (reads === 4) throw { code: "unauthorized" };
    if (reads === 5) return lateRetry.promise;
    return [];
  });
  await ui.click("New passport");
  ui.client.value = {
    ...ui.client.value,
    connection: Object.assign(new PassportSubscription(), { read: ui.request }),
  };
  await flush();
  await ui.click("Cancel");
  expect(reads).toBe(2);
  expect(ui.host.textContent).not.toContain("No saved packages");
  held.reject({ code: "unauthorized" });
  await flush();
  await ui.click("Read current passports");
  expect(ui.host.textContent).toContain("No saved packages");
  expect(ui.host.querySelector(".passport-choice")).toBeNull();
  expect(reads).toBe(3);
  await ui.click("Cancel");
  expect(ui.closed).toHaveBeenCalledOnce();
  ui.context.value = "addition:2";
  await flush();
  const button = () =>
    Array.from(ui.host.querySelectorAll("ha-button")).find(
      (item) => item.textContent?.trim() === "Read current passports",
    );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await ui.click("Read current passports");
  const oldButton = button();
  expect(oldButton).toMatchObject({ disabled: true, loading: false });
  await vi.advanceTimersByTimeAsync(499);
  ui.context.value = "addition:3";
  await flush();
  lateRetry.resolve([passport("late")]);
  await vi.advanceTimersByTimeAsync(501);
  expect(reads).toBe(6);
  expect(oldButton?.isConnected).toBe(false);
  expect(oldButton).toHaveProperty("loading", false);
  expect(button()).toBeUndefined();
  expect(ui.host.textContent).toContain("No saved packages");
  expect(ui.host.querySelector(".passport-choice")).toBeNull();
});

it("reports safe list diagnostics and recovers the Magnum picker through a read-only retry", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const held = Promise.withResolvers<HopPassport[]>();
  const row = passport("magnum");
  row.package.facts.name = "Magnum";
  const privateDetails = "/private/brewery.db: passport notes and traceback";
  const replies = [
    () => {
      throw { code: "invalid_storage", message: privateDetails };
    },
    () => {
      throw { code: "hop_packages_unavailable", message: privateDetails };
    },
    () => held.promise,
    () => {
      throw { code: privateDetails, message: privateDetails };
    },
    () => {
      throw { type: "result", success: false, error: { code: 3, message: privateDetails } };
    },
    () => {
      throw new DOMException(privateDetails, "AbortError");
    },
    () => [row],
  ];
  const ui = await mount((request) => {
    expect(request.type).toBe(list);
    return replies.shift()!();
  }, true);
  const retry = () => ui.click("Read current passports");
  const alert = () => ui.host.querySelector(".list-error[role=alert]");
  function expectDiagnostic(message: string, code: string) {
    expect(alert()?.textContent).toContain(message);
    expect(alert()?.querySelector("code")?.textContent).toBe(code);
    expect(ui.host.textContent).not.toContain(privateDetails);
    expect(ui.host.textContent).not.toContain("No saved packages");
    expect(ui.host.querySelector(".passport-choice")).toBeNull();
    expect(
      [...ui.host.querySelectorAll("ha-button")].find((item) =>
        ["New passport", "Новый паспорт"].includes(item.textContent?.trim() ?? ""),
      ),
    ).toHaveProperty("disabled", true);
  }

  expectDiagnostic("Saved hop passport data is invalid.", "invalid_storage");
  await retry();
  expectDiagnostic("Hop passport storage is unavailable.", "hop_packages_unavailable");
  await retry();
  await vi.advanceTimersByTimeAsync(14_999);
  expectDiagnostic("Hop passport storage is unavailable.", "hop_packages_unavailable");
  await vi.advanceTimersByTimeAsync(1);
  expectDiagnostic("Reading hop passports timed out.", "local_timeout");
  await retry();
  held.resolve([passport("obsolete")]);
  await flush();
  expectDiagnostic("Could not read hop passports.", "unknown_error");
  ui.client.value = { ...ui.client.value, language: "ru" };
  await flush();
  expectDiagnostic("Не удалось прочитать паспорта хмеля.", "unknown_error");
  ui.client.value = { ...ui.client.value, language: "en" };
  await flush();
  await retry();
  expectDiagnostic("Connection to Home Assistant was lost.", "connection_lost");
  const priorAlert = alert();
  await retry();
  expect(alert()).toBe(priorAlert);
  await retry();
  expect(alert()).toBeNull();
  const choice = ui.host.querySelector<HTMLElement>(".passport-choice")!;
  expect(choice.textContent).toContain("Magnum");
  choice.click();
  expect(ui.picked).toHaveBeenCalledExactlyOnceWith(row);
  expect(ui.request.mock.calls).toEqual(Array.from({ length: 7 }, () => [{ type: list }]));
});

it("reports a socket close during a list read and refreshes once on ready", async () => {
  const obsolete = Promise.withResolvers<HopPassport[]>();
  const interrupted = Promise.withResolvers<HopPassport[]>();
  const recovered = Promise.withResolvers<HopPassport[]>();
  const reads = [obsolete, interrupted, recovered];
  const ui = await mount((request) => {
    expect(request.type).toBe(list);
    return reads.shift()!.promise;
  });
  const listeners = new EventTarget();
  const socket = Object.assign(new PassportSubscription(), {
    read: ui.request,
    addEventListener: listeners.addEventListener.bind(listeners),
    removeEventListener: listeners.removeEventListener.bind(listeners),
  });
  const code = () => ui.host.querySelector(".list-error code")?.textContent;
  ui.client.value = { ...ui.client.value, connection: socket };
  await flush();
  expect(ui.request).toHaveBeenCalledTimes(2);
  expect(code()).toBeUndefined();

  // The rejection and event are synchronous with one another in HA 9.8.0.
  socket.connected = false;
  interrupted.reject({ type: "result", success: false, error: { code: 3 } });
  listeners.dispatchEvent(new Event("disconnected"));
  await flush();
  expect(code()).toBe("connection_lost");
  expect(ui.host.textContent).not.toContain("No saved packages");
  await ui.click("New passport");
  await ui.click("Read current passports");
  expect(ui.host.querySelector(".passport-editor")).toBeNull();
  expect(ui.request).toHaveBeenCalledTimes(2);

  socket.connected = true;
  listeners.dispatchEvent(new Event("ready"));
  listeners.dispatchEvent(new Event("ready"));
  obsolete.resolve([passport("obsolete")]);
  await flush();
  expect(code()).toBe("connection_lost");
  expect(ui.host.querySelector(".passport-choice")).toBeNull();
  expect(ui.host.textContent).not.toContain("No saved packages");

  recovered.resolve([passport("current")]);
  await flush();
  listeners.dispatchEvent(new Event("ready"));
  await flush();
  expect(code()).toBeUndefined();
  expect(ui.host.querySelectorAll(".passport-choice")).toHaveLength(1);
  ui.host.querySelector<HTMLElement>(".passport-choice")!.click();
  expect(ui.picked).toHaveBeenCalledExactlyOnceWith(passport("current"));
  expect(ui.request.mock.calls).toEqual([[{ type: list }], [{ type: list }], [{ type: list }]]);
});

it("disables the native picker and notes during a passport write", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const reply = Promise.withResolvers<HopPassport>();
  const row = passport("pending");
  const ui = await mount((message) => {
    if (message.type === list) return [row];
    expect(message.type).toBe(update);
    return reply.promise;
  }, true);
  await ui.edit();
  const picker = ui.host.querySelector<HTMLSelectElement>(".passport-editor select")!;
  const notes = ui.host.querySelector<HTMLTextAreaElement>(".passport-editor textarea")!;
  expect(picker.disabled).toBe(false);
  expect(notes.disabled).toBe(false);
  picker.value = "cone";
  picker.dispatchEvent(new Event("change"));
  await ui.input("textarea", "First line\nSecond line");
  await ui.click("Save");
  expect(picker.disabled).toBe(true);
  expect(notes.disabled).toBe(true);
  expect(picker.value).toBe("cone");
  expect(notes.value).toBe("First line\nSecond line");
  const writes = ui.request.mock.calls.filter(([message]) => message.type === update);
  expect(writes).toHaveLength(1);
  expect(writes[0][0].facts).toMatchObject({
    form: { kind: "cone", source: "reported" },
    notes: "First line\nSecond line",
  });
  reply.resolve({
    ...row,
    revision: 2,
    package: { ...row.package, facts: writes[0][0].facts as HopPassport["package"]["facts"] },
  });
  await flush();
  await ui.edit();
  expect(ui.host.querySelector<HTMLSelectElement>(".passport-editor select")?.value).toBe("cone");
  expect(ui.host.querySelector<HTMLTextAreaElement>(".passport-editor textarea")?.value).toBe(
    "First line\nSecond line",
  );
});

it("keeps the cold picker focused and carries its value into the registered HA picker", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const value = shallowRef("");
  const change = vi.fn((next: string) => {
    value.value = next;
  });
  const app = createApp(() =>
    h(PassportSelect, {
      hass: { language: "en", callWS: vi.fn() },
      label: "Amount",
      value: value.value,
      options: [
        { value: "", label: "Unspecified" },
        { value: "0", label: "Zero" },
      ],
      onChange: change,
    }),
  );
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  await flush();
  const native = host.querySelector("select")!;
  expect(native.selectedOptions[0].textContent).toBe("Unspecified");
  native.focus();
  native.value = "0";
  native.dispatchEvent(new Event("change"));
  await flush();
  expect(change).toHaveBeenLastCalledWith("0");

  customElements.define("ha-select", class extends HTMLElement {});
  await flush();
  expect(document.activeElement).toBe(native);
  expect(host.querySelector("select")).toBe(native);
  native.blur();
  await flush();
  const picker = host.querySelector<HTMLElement & { value: string }>("ha-select")!;
  expect(picker.value).toBe("0");
  picker.dispatchEvent(
    new CustomEvent("selected", { detail: { value: "__brewery_unspecified__" } }),
  );
  await flush();
  expect(change.mock.calls).toEqual([["0"], [""]]);
});
