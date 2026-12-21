const fs = require("node:fs");
const path = require("node:path");
const { babelParse, parse, walk } = require("vue/compiler-sfc");

const code = /\.(?:[cm]?[jt]sx?|vue)$/;
// Vite's default order, plus the existing Vue and explicit CJS/MTS/CTS support.
const runtimeExtensions = [
  ".mjs",
  ".js",
  ".mts",
  ".ts",
  ".jsx",
  ".tsx",
  ".json",
  ".cts",
  ".cjs",
  ".vue",
];
const typeExtensions = [
  ".ts",
  ".tsx",
  ".d.ts",
  ...runtimeExtensions.filter((ext) => ![".ts", ".tsx"].includes(ext)),
];
const jsSubstitutions = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx", ".ts", ".d.ts"],
  ".mjs": [".mts", ".d.mts"],
  ".cjs": [".cts", ".d.cts"],
};
const testFile = /\.(?:(?:test|fixture|mock)\.ts|typecheck\.(?:ts|vue))$/;
const allowed = {
  app: ["app", "features", "shared", "domain", "websocket", "libs"],
  features: ["features", "shared", "domain", "websocket", "libs"],
  shared: ["shared", "domain", "websocket", "libs"],
  domain: ["domain", "libs"],
  websocket: ["websocket", "domain", "libs"],
  libs: ["libs"],
};
const tooling = new Set(["ha-css", "visual-tools", "document-mapper"]);

function isTest(file) {
  return (
    file.startsWith("tests/") ||
    file.split("/").includes("__tests__") ||
    /^libs\/[^/]+\/tests\//.test(file) ||
    testFile.test(file)
  );
}

function area(file) {
  return file === "brewery-card.ts" ? "app" : file.split("/")[0];
}

function* files(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", "dist", "coverage"].includes(entry.name)) yield* files(file);
    } else if (entry.isFile()) yield file;
  }
}

function literal(node) {
  if (node?.type === "StringLiteral") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions.length) {
    return node.quasis[0].value.cooked;
  }
}

function* references(file, source) {
  const blocks = file.endsWith(".vue")
    ? (() => {
        const { descriptor, errors } = parse(source, { filename: file });
        if (errors.length) throw Error(`${file}: ${errors.join(", ")}`);
        return [descriptor.script, descriptor.scriptSetup].filter(Boolean);
      })()
    : [{ content: source, loc: { start: { line: 1 } } }];
  for (const block of blocks) {
    if (block.src) yield { spec: block.src, line: block.loc.start.line };
    const ast = babelParse(block.content, {
      sourceType: "unambiguous",
      plugins: [
        ...(/\.[cm]?tsx?$/.test(file) || /tsx?$/.test(block.lang) ? ["typescript"] : []),
        ...(/\.[jt]sx$/.test(file) || /jsx$|tsx$/.test(block.lang) ? ["jsx"] : []),
      ],
      createImportExpressions: true,
    });
    const dependencies = [];
    function add(node, spec, typeOnly = false, excluded) {
      if (spec)
        dependencies.push({
          spec,
          typeOnly,
          glob: excluded !== undefined,
          excluded,
          line: block.loc.start.line + node.loc.start.line - 1,
        });
    }
    walk(ast, {
      enter(node) {
        switch (node.type) {
          case "ImportDeclaration":
          case "ExportNamedDeclaration":
          case "ExportAllDeclaration":
            add(
              node,
              literal(node.source),
              node.importKind === "type" ||
                node.exportKind === "type" ||
                Boolean(
                  node.specifiers?.length &&
                  node.specifiers.every(
                    (item) => item.importKind === "type" || item.exportKind === "type",
                  ),
                ),
            );
            break;
          case "TSImportType":
            add(node, literal(node.argument), true);
            break;
          case "TSImportEqualsDeclaration":
            add(node, literal(node.moduleReference.expression), node.importKind === "type");
            break;
          case "ImportExpression":
            add(node, literal(node.source));
            break;
          case "CallExpression": {
            const { callee, arguments: args } = node;
            if (callee.type === "Identifier" && callee.name === "require")
              add(node, literal(args[0]));
            if (
              callee.type === "MemberExpression" &&
              !callee.computed &&
              callee.property.name === "glob" &&
              callee.object.type === "MetaProperty" &&
              callee.object.meta.name === "import"
            ) {
              const nodes = args[0]?.type === "ArrayExpression" ? args[0].elements : [args[0]];
              const patterns = nodes.map(literal);
              if (patterns.some((pattern) => pattern === undefined)) break;
              const excluded = patterns.filter((pattern) => pattern.startsWith("!"));
              for (const pattern of patterns) {
                if (!pattern.startsWith("!"))
                  add(
                    node,
                    pattern,
                    false,
                    excluded.map((p) => p.slice(1)),
                  );
              }
            }
            break;
          }
        }
      },
    });
    yield* dependencies;
  }
}

function check(all, packages) {
  const errors = [];
  const graph = new Map();
  function localPath(file, spec) {
    if (spec.startsWith("/frontend/")) return spec.slice("/frontend/".length);
    if (spec.startsWith("."))
      return path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
  }
  function resolve(file, reference) {
    const { glob, excluded } = reference;
    // Vite queries select the representation of the same source file.
    const spec = glob ? reference.spec : reference.spec.replace(/(?<=.)[?#].*$/, "");
    const target = localPath(file, spec);
    if (target !== undefined) {
      if (glob) {
        const exclusions = excluded.map((pattern) => localPath(file, pattern)).filter(Boolean);
        return [...all.keys()].filter(
          (item) =>
            path.matchesGlob(item, target) &&
            !exclusions.some((pattern) => path.matchesGlob(item, pattern)),
        );
      }
      const ext = path.posix.extname(target);
      const substitutions = (Object.hasOwn(jsSubstitutions, ext) ? jsSubstitutions[ext] : []).map(
        (replacement) => target.slice(0, -ext.length) + replacement,
      );
      // TS resolves type references to source/declarations first. For runtime edges,
      // prefer the actual Vite file and keep declaration fallback behind value files.
      const candidates = reference.typeOnly ? [...substitutions, target] : [target];
      const extensions = reference.typeOnly ? typeExtensions : runtimeExtensions;
      if (!reference.typeOnly) candidates.push(...substitutions.slice(0, -1));
      for (const base of [target, target + "/index"])
        candidates.push(...extensions.map((extension) => base + extension));
      if (!reference.typeOnly)
        candidates.push(...substitutions.slice(-1), target + ".d.ts", target + "/index.d.ts");
      return [candidates.find((item) => all.has(item))].filter(Boolean);
    }
    const [scope, name] = spec.split("/");
    const packageName = spec.startsWith("@") ? scope + "/" + name : scope;
    const pkg = packages.get(packageName);
    if (!pkg) return [];
    const suffix = spec.slice(packageName.length + 1);
    return suffix ? resolve(file, { spec: "/frontend/" + pkg.dir + "/" + suffix }) : [pkg.entry];
  }
  for (const [file, source] of all) {
    if (!code.test(file)) continue;
    const from = area(file);
    const test = isTest(file);
    const fromTooling = from === "libs" && tooling.has(file.split("/")[1]);
    if (!allowed[from] && !test) continue;
    const edges = new Set();
    if (!test) graph.set(file, edges);
    for (const ref of references(file, source)) {
      for (const target of resolve(file, ref)) {
        const to = area(target);
        let reason;
        if (
          from === "libs" &&
          ((allowed[to] && to !== "libs") || to === "tests" || to === "assets")
        ) {
          reason = "library depends on application";
        } else if (!test && isTest(target)) {
          reason = "production depends on test";
        } else if (!test && !fromTooling && to === "libs" && tooling.has(target.split("/")[1])) {
          reason = "production depends on tooling";
        } else if (!test && allowed[to] && !allowed[from].includes(to)) {
          reason = `${from} cannot depend on ${to}`;
        }
        if (reason) errors.push(`${file}:${ref.line}: ${reason} (${target})`);
        else if (!test && !ref.typeOnly && code.test(target)) edges.add(target);
      }
    }
  }

  const visited = new Set();
  const active = new Set();
  function visit(file) {
    if (active.has(file)) {
      const stack = [...active];
      errors.push(
        "Runtime import cycle: " + [...stack.slice(stack.indexOf(file)), file].join(" -> "),
      );
    }
    if (visited.has(file)) return;
    visited.add(file);
    active.add(file);
    for (const target of graph.get(file) ?? []) visit(target);
    active.delete(file);
  }
  for (const file of graph.keys()) visit(file);
  return errors;
}

if (require.main === module) {
  const all = new Map(
    [...files("frontend")]
      .sort()
      .map((file) => [
        file.slice("frontend/".length),
        code.test(file) ? fs.readFileSync(file, "utf8") : "",
      ]),
  );
  const packages = new Map();
  for (const file of all.keys()) {
    if (!/^libs\/[^/]+\/package\.json$/.test(file)) continue;
    const { name, exports, main } = JSON.parse(fs.readFileSync("frontend/" + file, "utf8"));
    const dir = path.posix.dirname(file);
    packages.set(name, { dir, entry: path.posix.join(dir, exports ?? main ?? "package.json") });
  }
  const errors = check(all, packages);
  for (const error of errors) console.error(error);
  console.log("Frontend imports:", errors.length, "errors");
  if (errors.length) process.exitCode = 1;
}

module.exports = { check };
