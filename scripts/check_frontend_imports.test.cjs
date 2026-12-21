const assert = require("node:assert/strict");
const { test } = require("node:test");
const { check } = require("./check_frontend_imports.cjs");

const vue = (source) => '<script setup lang="ts">\n' + source + "\n</script>";
const inspect = (files, packages = []) => check(new Map(Object.entries(files)), new Map(packages));

test("type imports, SFCs and static re-exports obey the same layer boundaries", () => {
  const errors = inspect({
    "brewery-card.ts": "",
    "features/page.vue": vue('import type { Card } from "../brewery-card";'),
    "domain/model.ts": 'export type { Value } from "../shared/value";',
    "websocket/api.ts": 'type Result = import("../features/state").Result;',
    "features/state.ts": "",
    "shared/value.ts": "",
  });
  assert.equal(errors.length, 3);
  assert.match(errors.join("\n"), /features\/page.vue:2: features cannot depend on app/);
  assert.match(errors.join("\n"), /domain cannot depend on shared/);
  assert.match(errors.join("\n"), /websocket cannot depend on features/);
});

test("production and workspace code cannot reach test fixtures or tooling", () => {
  const errors = inspect(
    {
      "features/page.vue": vue(`
      export type { Data } from "./data.fixture";
      import { value } from "./value.mock";
      const other = import(\`./__tests__/other\`);
      const json = import.meta.glob("./__tests__/*.json");
      import "@ha-brewery/visual-tools";
    `),
      "features/data.fixture.ts": "",
      "features/value.mock.ts": "",
      "features/__tests__/other.ts": "",
      "features/__tests__/other.json": "",
      "libs/library/index.ts": 'import "../../shared/helper"; import "@ha-brewery/visual-tools";',
      "libs/library/tests/example.ts": 'import "../../../tests/fixtures/example";',
      "libs/visual-tools/index.cjs": "",
      "shared/helper.ts": "",
      "tests/fixtures/example.ts": 'import "../../features/page.vue";',
    },
    [
      [
        "@ha-brewery/visual-tools",
        { dir: "libs/visual-tools", entry: "libs/visual-tools/index.cjs" },
      ],
    ],
  );
  assert.equal(errors.length, 8);
  assert.equal(errors.filter((error) => error.includes("production depends on test")).length, 4);
  assert.equal(
    errors.filter((error) => error.includes("library depends on application")).length,
    2,
  );
  assert.equal(errors.filter((error) => error.includes("production depends on tooling")).length, 2);
});

test("cycles use files and value edges, including Vue and literal dynamic imports", () => {
  const files = {
    "shared/ha/a.ts": 'import "../forms/b.vue";',
    "shared/forms/b.vue": vue('import type { A } from "../ha/a"; import "../ha/c";'),
    "shared/ha/c.ts": 'export type { D } from "../forms/d";',
    "shared/forms/d.ts": 'import { type C } from "../ha/c";',
  };
  assert.deepEqual(inspect(files), []);
  const errors = inspect({
    ...files,
    "shared/ha/c.ts": 'export { type D, value } from "../forms/d";',
    "shared/forms/d.ts": 'const back = import("../ha/a");',
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Runtime import cycle: .*forms\/b.vue.*ha\/c.ts.*forms\/d.ts/);
});

test("Vite queries resolve to their files and glob exclusions apply before checking", () => {
  const files = {
    "shared/view.ts": `const files = import.meta.glob(["./state*.ts", "!./state.mock.ts"]);
      import "./view.fixture.vue";
import "../tests/fixtures/example.json?raw";`,
    "shared/state.mock.ts": "",
    "shared/view.fixture.vue": vue("const ready = true;"),
    "tests/fixtures/example.json": "{}",
  };
  const errors = inspect(files);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /production depends on test \(tests\/fixtures\/example.json\)/);
});

test("TS declaration imports check boundaries for files, indexes and JS specifiers", () => {
  const errors = inspect({
    "features/page.vue": vue(`
      import type { First } from "./__tests__/first";
      import type { Second } from "./__tests__/second";
      import type { Third } from "./__tests__/third.js";
      import type { Fourth } from "./__tests__/fourth.mjs";
      import type { Fifth } from "./__tests__/fifth.cjs";
      import type { Sixth } from "./__tests__/sixth.jsx";
    `),
    "features/__tests__/first.d.ts": "",
    "features/__tests__/second/index.d.ts": "",
    "features/__tests__/third.d.ts": "",
    "features/__tests__/fourth.d.mts": "",
    "features/__tests__/fifth.d.cts": "",
    "features/__tests__/sixth.d.ts": "",
    "domain/model.ts": 'import type { Contract } from "../shared/contract";',
    "shared/contract.d.ts": "",
  });
  assert.equal(errors.filter((error) => error.includes("production depends on test")).length, 6);
  assert.match(errors[6], /domain cannot depend on shared \(shared\/contract\.d\.ts\)/);
});

test("Vite extensionless fixture imports resolve in extension order before index fallback", () => {
  const errors = inspect({
    "features/page.vue": `
      <script>
      import data from "./__tests__/data";
      import view from "./__tests__/view";
      const other = import("./__tests__/other");
      </script>
    `,
    "features/__tests__/data.json": "{}",
    "features/__tests__/data/index.ts": "",
    "features/__tests__/view/index.jsx": "",
    "features/__tests__/other/index.mjs": "",
  });
  assert.deepEqual(
    errors.map((error) => error.split(" (")[1]),
    [
      "features/__tests__/data.json)",
      "features/__tests__/view/index.jsx)",
      "features/__tests__/other/index.mjs)",
    ],
  );
});

test("ordinary imports pass and resolved JavaScript modules contribute value edges", () => {
  const files = {
    "features/page.ts": 'import "./helper.js"; import "../shared/view";',
    "features/helper.tsx": "",
    "shared/view/index.jsx": 'const helper = import("./helper");',
    "shared/view/helper.mjs": "",
  };
  assert.deepEqual(inspect(files), []);
  const errors = inspect({
    ...files,
    "shared/view/helper.mjs": 'import "./index";',
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Runtime import cycle: .*view\/index.jsx.*view\/helper.mjs/);
});
