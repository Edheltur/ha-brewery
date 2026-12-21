const { git } = require("@ha-brewery/visual-tools");
const tokenize = require("postcss/lib/tokenize");
const { Input, parse: parseCss } = require("postcss");
const { parse: parseVue } = require("vue/compiler-sfc");

function declarations(path, source) {
  if (source === null) return [];
  let blocks = [{ content: source, offset: 0 }];
  if (path.endsWith(".vue")) {
    const { descriptor, errors } = parseVue(source, { filename: path });
    if (errors.length) throw Error(`${path}: ${errors.join(", ")}`);
    blocks = descriptor.styles.map((style) => ({
      content: style.content,
      offset: style.loc.start.line - 1,
    }));
  }
  return blocks.flatMap(({ content, offset }, block) => {
    const result = [];
    parseCss(content, { from: path }).walkDecls((decl) => {
      const parents = [];
      for (let node = decl.parent; node.type !== "root"; node = node.parent) {
        parents.unshift(node.selector ?? `@${node.name} ${node.params}`);
      }
      result.push({
        path,
        line: offset + decl.source.start.line,
        scope: JSON.stringify([block, ...parents]),
        property: decl.prop,
        value: decl.value,
        important: !!decl.important,
      });
    });
    return result;
  });
}

function role(property) {
  if (/^(?:(?:row-|column-)?gap|(?:margin|padding)(?:-|$))/.test(property)) return /^--ha-space-/;
  if (/^border(?:-[\w-]+)?-radius$/.test(property)) return /^--ha-border-radius-/;
  if (property === "font-size" || property === "font") return /^--ha-font-size-/;
  if (property === "color")
    return /^--(?:(?:primary|secondary|disabled|text-primary)-text-color|text-primary-color|ha-color-text-[\w-]+|(?:error|warning|success)-color)$/;
  if (/^background(?:-color)?$/.test(property))
    return /^--(?:(?:card-background|primary-background|secondary-background|divider|error|warning|success)-color|ha-color-(?:surface|fill)-[\w-]+)$/;
  if (/^border(?:-[\w-]+)?(?:-color)?$/.test(property))
    return /^--(?:divider-color|ha-color-border-[\w-]+)$/;
  return null;
}

function functions(value) {
  const lexer = tokenize(new Input(value));
  const roots = [];
  const levels = [roots];
  let word;
  while (!lexer.endOfFile()) {
    const [type, text] = lexer.nextToken();
    if (type === "(" || type === "brackets") {
      const node = { name: word, children: [] };
      levels.at(-1).push(node);
      if (type === "(") levels.push(node.children);
      else node.children.push(...functions(text.slice(1, -1)));
    } else if (type === ")") {
      if (levels.length === 1) throw Error(`Unexpected closing parenthesis: ${value}`);
      levels.pop();
    } else if (type !== "space" && type !== "comment") {
      levels.at(-1).push({ type, text });
    }
    // PostCSS can return commas and arithmetic separators inside a word
    // (for example "--outer,var"). Only the final identifier can name a function.
    word = type === "word" ? /(?:^|[,*/+])([a-z_-][\w-]*)$/i.exec(text)?.[1] : undefined;
  }
  if (levels.length !== 1) throw Error(`Unclosed CSS function: ${value}`);
  return roots;
}

function references(value) {
  function walk(nodes) {
    return nodes.flatMap(({ name, children }) => {
      if (!children) return [];
      if (name?.toLowerCase() !== "var") return walk(children);
      const token = children[0]?.text?.split(",")[0];
      return [/^--[\w-]+$/.test(token ?? "") ? token : "<unresolved var()>", ...walk(children)];
    });
  }
  return walk(functions(value));
}

function inspect(decl, all, registry) {
  const expected = role(decl.property);
  if (!expected) {
    return references(decl.value).length || /^(?:outline|box-shadow)/.test(decl.property)
      ? [`Unknown token role for ${decl.property}`]
      : [];
  }
  function resolve(value, visited) {
    return references(value).flatMap((token) => {
      if (visited.includes(token)) return [`Cyclic alias ${token}`];
      const definitions = all.filter((candidate) => candidate.property === token);
      if (definitions.length) {
        const [alias] = definitions;
        if (
          definitions.length !== 1 ||
          alias.path !== decl.path ||
          alias.scope !== decl.scope ||
          !references(alias.value).length
        ) {
          return [`Ambiguous or literal alias ${token} at ${alias.path}:${alias.line}`];
        }
        return resolve(alias.value, [...visited, token]).map((reason) => `${token} → ${reason}`);
      }
      return expected.test(token) && Object.hasOwn(registry, token)
        ? []
        : [`Unresolved or incompatible token ${token} for ${decl.property}`];
    });
  }
  const tokens = references(decl.value);
  if (
    !tokens.length &&
    /^(?:0(?:[a-z%]+)?|inherit|initial|unset|auto|none|normal)$/i.test(decl.value)
  )
    return [];
  if (!tokens.length) return ["Confirm the literal or native styling for this role"];
  return resolve(decl.value, []);
}

const signature = ({ scope, property, value, important }) =>
  JSON.stringify([scope, property, value, important]);

function inventory(sha) {
  return new Map(
    git("ls-tree", "-r", "--name-only", "-z", sha, "--", "frontend")
      .split("\0")
      .filter((file) => /\.(css|vue)$/.test(file) && !file.includes("/test-fixtures/"))
      .map((file) => [file, declarations(file, git("show", `${sha}:${file}`))]),
  );
}

function audit(base, head, registry = {}) {
  const before = inventory(base);
  const after = base === head ? before : inventory(head);
  const all = [...after.values()].flat();
  const affected = new Set();
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const aliases = (files) =>
      (files.get(file) ?? []).filter(({ property }) => property.startsWith("--"));
    const old = aliases(before);
    const current = aliases(after);
    // Only declarations of the same custom property compete in the cascade.
    for (const name of new Set([...old, ...current].map(({ property }) => property))) {
      const definitions = (list) => list.filter(({ property }) => property === name).map(signature);
      if (JSON.stringify(definitions(old)) !== JSON.stringify(definitions(current)))
        affected.add(name);
    }
  }
  let size;
  do {
    size = affected.size;
    for (const { property, value } of all) {
      if (property.startsWith("--") && references(value).some((token) => affected.has(token))) {
        affected.add(property);
      }
    }
  } while (affected.size !== size);

  const changed = [];
  for (const [file, current] of after) {
    const old = before.get(file) ?? [];
    const key = ({ scope, property }) => JSON.stringify([scope, property]);
    const oldKeys = old.map(key);
    const currentKeys = current.map(key);
    const retained = new Set(currentKeys.filter((item) => oldKeys.includes(item)));
    const common = new Set(
      current.map(signature).filter((entry) => old.some((decl) => signature(decl) === entry)),
    );
    const reordered =
      JSON.stringify(old.map(signature).filter((entry) => common.has(entry))) !==
        JSON.stringify(current.map(signature).filter((entry) => common.has(entry))) ||
      JSON.stringify(oldKeys.filter((item) => retained.has(item))) !==
        JSON.stringify(currentKeys.filter((item) => retained.has(item)));
    const previous = old.map(signature);
    for (const decl of current) {
      const index = previous.indexOf(signature(decl));
      if (index >= 0) previous.splice(index, 1);
      const inheritedChange = references(decl.value).some((token) => affected.has(token));
      if (index >= 0 && !reordered && !inheritedChange) continue;
      const reasons = decl.property.startsWith("--") ? [] : inspect(decl, all, registry);
      if (reordered && !decl.property.startsWith("--"))
        reasons.push("Declaration order changed; review cascade");
      changed.push({ ...decl, reasons, reordered, inheritedChange });
    }
  }
  return changed;
}

module.exports = { audit };
if (require.main === module) {
  const [base, head] = process.argv.slice(2);
  for (const sha of [base, head]) require("node:assert/strict").match(sha, /^[a-f0-9]{40}$/);
  const { file, sha256, registry } = require("./evidence.cjs").haTokens(
    process.env.BREW_HA_FRONTEND,
  );
  const changed = audit(base, head, registry);
  const sources = Object.fromEntries(
    Object.entries(registry).filter(([token]) =>
      changed.some(({ value }) => value.includes(token)),
    ),
  );
  console.log(JSON.stringify({ base, head, file, sha256, sources, changed }, null, 2));
  if (changed.some((entry) => entry.reasons.length)) process.exitCode = 1;
}
