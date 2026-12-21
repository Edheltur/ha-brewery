const { execFileSync } = require("node:child_process");
const tokenize = require("postcss/lib/tokenize");
const { Input, parse: parseCss } = require("postcss");
const { parse: parseVue } = require("vue/compiler-sfc");

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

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

function audit(base, head, exceptions = [], registry = {}) {
  const before = inventory(base);
  const after = base === head ? before : inventory(head);
  const all = [...after.values()].flat();
  const affected = new Set();
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const aliases = (files) =>
      (files.get(file) ?? []).filter(({ property }) => property.startsWith("--"));
    const old = aliases(before);
    const current = aliases(after);
    if (JSON.stringify(old.map(signature)) !== JSON.stringify(current.map(signature))) {
      for (const { property } of [...old, ...current]) affected.add(property);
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
      const exception = exceptions.find(
        (item) =>
          item.path === file &&
          item.line === decl.line &&
          item.property === decl.property &&
          item.value === decl.value &&
          item.reason?.trim(),
      );
      changed.push({
        ...decl,
        reasons,
        reordered,
        inheritedChange,
        ...(exception && { exception: exception.reason }),
      });
    }
  }
  return changed;
}

function mechanical(base, head, spec, registry) {
  const definition = registry[spec.token];
  const changed = git("diff", "--name-only", base, head)
    .trim()
    .split("\n")
    .filter(
      (file) =>
        !file.includes("/test-fixtures/") &&
        !file.startsWith("docs/") &&
        !file.startsWith(".github/workflows/"),
    );
  const old = git("show", `${base}:${spec.file}`);
  const next = git("show", `${head}:${spec.file}`);
  const literal = `${spec.property}: ${spec.value};`;
  const replacement = `${spec.property}: var(${spec.token}, ${spec.value});`;
  const sameStructure =
    old.split(literal).length === 2 && old.replace(literal, replacement) === next;
  return {
    ...spec,
    definition,
    changed,
    sameStructure,
    eligible:
      changed.length === 1 &&
      changed[0] === spec.file &&
      sameStructure &&
      definition?.value === spec.value &&
      !!role(spec.property)?.test(spec.token),
  };
}

module.exports = { audit, git, mechanical };
