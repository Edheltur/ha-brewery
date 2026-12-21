const { readdirSync, readFileSync } = require("node:fs");
const { lint, registry } = require("@ha-brewery/ha-css");
function* files(dir) {
  for (const file of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name, "en"),
  )) {
    const path = dir + "/" + file.name;
    if (file.isDirectory()) {
      if (
        !["test-fixtures", "node_modules", "dist", "coverage", "__tests__"].includes(file.name) &&
        ![
          "frontend/libs/ha-css",
          "frontend/libs/visual-tools",
          "frontend/libs/document-mapper",
        ].includes(path)
      )
        yield* files(path);
    } else if (
      /\.(vue|css|[cm]?[jt]s)$/.test(path) &&
      !/(?:\.(?:test|typecheck)\.[cm]?[jt]s|^frontend\/(?:vite.config.ts|lovelace-elements.typecheck.vue))$/.test(
        path,
      )
    )
      yield [path, readFileSync(path, "utf8")];
  }
}
const inputs = new Map(files("frontend"));
if (
  ![...inputs.keys()].some((p) => p.endsWith(".vue")) ||
  ![...inputs.keys()].some((p) => p.endsWith(".css"))
)
  throw Error("Missing frontend Vue or CSS sources");
const errors = lint(inputs, registry);
for (const error of errors) console.error(error);
console.log("HA CSS", registry.version, inputs.size, "files,", errors.length, "errors");
if (errors.length) process.exitCode = 1;
