const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const tokenize = require("postcss/lib/tokenize");
const { Input, parse: parseCss } = require("postcss");
const { parse: parseVue } = require("vue/compiler-sfc");

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function declarations(path, source, locations = false) {
  if (source === null) return [];
  let blocks = [{ content: source, offset: 0, start: 0 }];
  if (path.endsWith(".vue")) {
    const { descriptor, errors } = parseVue(source, { filename: path });
    if (errors.length) throw Error(`${path}: ${errors.join(", ")}`);
    blocks = descriptor.styles.map((style) => ({
      content: style.content,
      offset: style.loc.start.line - 1,
      start: style.loc.start.offset,
    }));
  }
  return blocks.flatMap(({ content, offset, start }, block) => {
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
        ...(locations && {
          start: start + decl.source.start.offset,
          end: start + decl.source.end.offset,
        }),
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

function computedProperties(property) {
  if (property === "gap") return ["row-gap", "column-gap"];
  if (property === "border-radius")
    return ["top-left", "top-right", "bottom-right", "bottom-left"].map(
      (corner) => `border-${corner}-radius`,
    );
  if (/^(margin|padding)$/.test(property))
    return ["top", "right", "bottom", "left"].map((side) => `${property}-${side}`);
  if (/^(margin|padding)-(inline|block)$/.test(property))
    return [`${property}-start`, `${property}-end`];
  return [property];
}

function mechanical(base, head, specs, registry) {
  if (!Array.isArray(specs) || !specs.length)
    return { eligible: false, replacements: [], reasons: ["Expected a list of replacements"] };
  const changed = git("diff", "--name-only", "--no-renames", "-z", base, head)
    .split("\0")
    .filter(
      (file) =>
        file &&
        !file.includes("/test-fixtures/") &&
        !file.startsWith("docs/") &&
        !file.startsWith(".github/workflows/"),
    );
  const declared = [...new Set(specs.map((spec) => spec.file))];
  const reasons = [];
  if (JSON.stringify([...changed].sort()) !== JSON.stringify([...declared].sort()))
    reasons.push("Changed files differ from the replacement list");
  const replacements = [];
  for (const file of declared.filter((name) => changed.includes(name))) {
    if (!/\.(?:vue|css)$/.test(file)) {
      reasons.push(`Unsupported source: ${file}`);
      continue;
    }
    let old, next;
    try {
      old = git("show", `${base}:${file}`);
      next = git("show", `${head}:${file}`);
    } catch {
      reasons.push(`Missing source in one revision: ${file}`);
      continue;
    }
    const entries = declarations(file, old, true);
    const styles = file.endsWith(".vue") ? parseVue(old, { filename: file }).descriptor.styles : [];
    // The pinned Vite Vue plugin uses the root-relative filename plus source in production.
    // A changed compiler convention fails closed when the browser lacks this scope.
    const scopeId = (source) =>
      "data-v-" + createHash("sha256").update(file).update(source).digest("hex").slice(0, 8);
    const edits = new Map();
    for (const spec of specs.filter((item) => item.file === file)) {
      const { block, context = [], rule, property, occurrence = 1, value, token, selector } = spec;
      const scope = JSON.stringify([block, ...context, rule]);
      const matches = entries.filter(
        (entry) => entry.scope === scope && entry.property === property,
      );
      const entry = matches[occurrence - 1];
      const definition = registry[token];
      if (
        !entry ||
        !Number.isInteger(occurrence) ||
        (matches.length > 1 && spec.occurrence === undefined) ||
        edits.has(entry.start) ||
        entry.value !== value ||
        definition?.value !== value ||
        !role(property)?.test(token) ||
        !/^\d+(?:\.\d+)?px$/.test(value) ||
        typeof selector !== "string" ||
        !selector.trim()
      ) {
        reasons.push(
          `Invalid or duplicate declaration address: ${file} ${scope} ${property} #${occurrence}`,
        );
        continue;
      }
      const text = old.slice(entry.start, entry.end);
      const prefix = /^[-\w]+\s*:\s*/.exec(text)?.[0];
      if (!prefix || !text.slice(prefix.length).startsWith(value)) {
        reasons.push(`Unsupported raw declaration: ${file}:${entry.line}`);
        continue;
      }
      const from = entry.start + prefix.length;
      const replacement = `var(${token}, ${value})`;
      edits.set(entry.start, { from, end: from + value.length, replacement });
      replacements.push({
        ...spec,
        context,
        occurrence,
        line: entry.line,
        important: entry.important,
        scopes: styles[block]?.scoped ? { before: scopeId(old), after: scopeId(next) } : null,
        definition,
        replacement,
        computed: computedProperties(property),
      });
    }
    let expected = old;
    for (const { from, end, replacement } of [...edits.values()].sort((a, b) => b.from - a.from))
      expected = expected.slice(0, from) + replacement + expected.slice(end);
    if (expected !== next) reasons.push(`Unlisted or missing source delta: ${file}`);
  }
  const triples = replacements.flatMap(({ selector, computed, token }) =>
    computed.map((property) => JSON.stringify([selector, property, token])),
  );
  if (new Set(triples).size !== triples.length)
    reasons.push("Computed consumer evidence is reused across replacements");
  return {
    changed,
    replacements,
    reasons,
    eligible: !reasons.length && replacements.length === specs.length,
  };
}

module.exports = { audit, git, mechanical };
