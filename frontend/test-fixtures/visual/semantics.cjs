const { execFileSync } = require("node:child_process");
const { parse: parseCss } = require("postcss");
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

function references(value) {
  return [
    ...value
      .replace(/\/\*[\s\S]*?\*\/|"[^"]*"|'[^']*'/g, "")
      .matchAll(/\bvar\(\s*(--[\w-]+)(?=\s*[,)]|$)/gi),
  ].map((match) => match[1]);
}

function inspect(decl, all) {
  const expected = role(decl.property);
  if (!expected)
    return /^(?:(?:min-|max-)?(?:width|height|inline-size|block-size))$/.test(decl.property) &&
      references(decl.value).length
      ? ["Confirm the component's public size API"]
      : [];
  function resolve(value, visited) {
    return references(value).flatMap((token) => {
      if (visited.includes(token)) return [`Cyclic alias ${token}`];
      const definitions = all.filter((candidate) => candidate.property === token);
      if (definitions.length) {
        const [alias] = definitions;
        if (
          definitions.length !== 1 ||
          alias.scope !== decl.scope ||
          !references(alias.value).length
        ) {
          return [`Ambiguous or literal alias ${token} at ${alias.path}:${alias.line}`];
        }
        return resolve(alias.value, [...visited, token]).map((reason) => `${token} → ${reason}`);
      }
      return expected.test(token)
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

function audit(base, head, exceptions = []) {
  const paths = git(
    "diff",
    "--name-only",
    "--diff-filter=AM",
    "--no-renames",
    "-z",
    base,
    head,
    "--",
    "frontend",
  )
    .split("\0")
    .filter((path) => /\.(css|vue)$/.test(path) && !path.includes("/test-fixtures/"));
  const added = new Set(
    git("diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", base, head).split("\0"),
  );
  const changed = [];
  for (const path of paths) {
    const before = declarations(path, added.has(path) ? null : git("show", `${base}:${path}`));
    const after = declarations(path, git("show", `${head}:${path}`));
    const signature = ({ scope, property, value, important }) =>
      JSON.stringify([scope, property, value, important]);
    const old = before.map(signature);
    const isAlias = (decl) => decl.property.startsWith("--");
    const oldAliases = before.filter(isAlias);
    const newAliases = after.filter(isAlias);
    const affectedAliases = new Set(
      [
        ...oldAliases.filter(
          (decl) => !newAliases.some((next) => signature(next) === signature(decl)),
        ),
        ...newAliases.filter(
          (decl) => !oldAliases.some((prior) => signature(prior) === signature(decl)),
        ),
      ].map(({ property }) => property),
    );
    while (true) {
      const size = affectedAliases.size;
      for (const alias of newAliases) {
        if (references(alias.value).some((token) => affectedAliases.has(token))) {
          affectedAliases.add(alias.property);
        }
      }
      if (size === affectedAliases.size) break;
    }
    for (const decl of after) {
      const index = old.indexOf(signature(decl));
      if (index >= 0) old.splice(index, 1);
      if (index >= 0 && !references(decl.value).some((token) => affectedAliases.has(token)))
        continue;
      const reasons = inspect(decl, after);
      const exception = exceptions.find(
        (item) =>
          item.path === path &&
          item.line === decl.line &&
          item.property === decl.property &&
          item.value === decl.value &&
          item.reason?.trim(),
      );
      changed.push({ ...decl, reasons, ...(exception && { exception: exception.reason }) });
    }
  }
  return changed;
}

module.exports = { audit, git };
