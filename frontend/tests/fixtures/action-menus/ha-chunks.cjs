const fs = require("node:fs");
const path = require("node:path");
const { parseAst } = require("rollup/parseAst");

const [directory, app, ...roots] = process.argv.slice(2);
const modules = new Map();

function indexFactories(factories, chunk) {
  if (factories?.type !== "ObjectExpression") {
    throw Error(`Expected HA module factories in ${chunk ?? app}`);
  }
  for (const { key, value } of factories.properties) {
    if (!Number.isInteger(key?.value) || value?.type !== "FunctionExpression") {
      throw Error(`Unexpected HA module factory in ${chunk ?? app}`);
    }
    const dependencies = [];
    const requireName = value.params[2]?.name;
    if (requireName) {
      function visit(node) {
        if (node.type === "CallExpression" && node.callee.name === requireName) {
          const [id] = node.arguments;
          if (Number.isInteger(id?.value)) dependencies.push(id.value);
        }
        for (const child of Object.values(node)) {
          if (Array.isArray(child)) {
            for (const item of child) if (item?.type) visit(item);
          } else if (child?.type) visit(child);
        }
      }
      visit(value.body);
    }
    // The pinned runtime's initial factories take precedence over chunk registrations.
    if (!modules.has(key.value)) modules.set(key.value, { chunk, dependencies });
  }
}

function parse(name) {
  return parseAst(fs.readFileSync(path.join(directory, name), "utf8")).body;
}

const runtime = parse(app).find((node) => node.type === "VariableDeclaration");
indexFactories(runtime?.declarations.find(({ id }) => id.name === "a")?.init);

for (const name of fs.readdirSync(directory).sort()) {
  if (!/^\d+\.[\da-f]+\.js$/.test(name)) continue;
  const exportNode = parse(name).find(
    (node) => node.declaration?.declarations?.[0]?.id.name === "__webpack_modules__",
  );
  indexFactories(exportNode?.declaration.declarations[0].init, name);
}

// The runtime retains its original async imports. Preload only the chunks
// supplying factories reachable through synchronous require calls.
const pending = new Set(roots.map(Number));
const chunks = new Set();
for (const id of pending) {
  const factory = modules.get(id);
  if (!factory) throw Error(`Missing HA factory ${id} in pinned frontend`);
  if (factory.chunk) chunks.add(factory.chunk);
  for (const dependency of factory.dependencies) pending.add(dependency);
}
console.log(JSON.stringify([...chunks].sort()));
