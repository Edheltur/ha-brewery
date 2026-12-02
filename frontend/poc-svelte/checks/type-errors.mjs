import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const target = new URL("../src/Invalid.svelte", import.meta.url);
const card = readFileSync(new URL("../src/Card.svelte", import.meta.url), "utf8");
const probes = [
  ["options", "{options}", 'options="bad"', /SelectOption\[\]/],
  ["value", "value={$selectedId}", "value={42}", /number.*string/],
  ["event", "{@attach listenSelected}", 'onselected={(event: CustomEvent<{ value: boolean }>) => void event}', /SelectedEvent/],
  ["callback", "select(id);", "select(true);", /boolean.*string/],
  ["object field", "profile={selected}", "profile={selected.titel}", /titel/],
  ["component prop", "matches={selected.bjcp_styles.includes(recipeStyle)}", 'matches="yes"', /string.*boolean/],
  ["attribute", "label=", "lable=", /lable/],
  ["tag", /ha-select(?=[ >])/g, "ha-selekt", null],
];

try {
  for (const [name, before, after, diagnostic] of probes) {
    const source = card.replace(before, after);
    if (source === card) throw new Error(`Probe did not change source: ${name}`);
    writeFileSync(target, source);
    const result = spawnSync("npm", ["run", "check"], { encoding: "utf8" });
    if (result.error) throw result.error;
    const matches = diagnostic
      ? result.status === 1 && result.stdout.split("\n").some((line) => line.startsWith("Error:") && diagnostic.test(line))
      : result.status === 0;
    if (!matches) throw new Error(`${name}: ${result.stdout}\n${result.stderr}`);
    console.log(`${name}: ${diagnostic ? "rejected" : "accepted"}`);
  }
} finally {
  rmSync(target, { force: true });
}
