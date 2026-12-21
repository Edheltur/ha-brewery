const { list } = require("postcss");
const { declarations } = require("./source.cjs");
const registry = require("./registry.cjs");
const colors = {
  text: ["text", "accent", "status"],
  surface: ["surface", "divider", "accent", "status"],
  border: ["border", "divider", "accent", "status"],
  shadow: ["text", "border", "divider", "accent", "status"],
};
function role(p) {
  if (/^(?:(?:row-|column-|grid-(?:row-|column-)?)?gap|(?:margin|padding)(?:-|$))/.test(p))
    return "spacing";
  if (/^border(?:-[\w-]+)?-radius$/.test(p)) return "radius";
  if (/^font(-size)?$/.test(p)) return "typography";
  if (/^(?:color|fill|stroke|caret-color|text-decoration(?:-color)?)$/.test(p)) return "text";
  if (/^background(-color|-image)?$/.test(p)) return "surface";
  if (
    /^(?:border(?:-(?:inline|block))?(?:-(?:top|right|left|bottom|start|end))?|outline|column-rule)(-color)?$/.test(
      p,
    )
  )
    return "border";
  if (/^(box|text)-shadow$/.test(p)) return "shadow";
}
const location = (d) => d.path + ":" + d.line + ":" + d.column;
function lint(files, { tokens, parts, version, reserves, hosts } = registry) {
  if (!version || !Object.keys(parts).length || !Object.keys(tokens).length)
    throw Error("Empty HA registry");
  const errors = [],
    all = [],
    owners = new Map(),
    used = new Set();
  function report(d, rule, reason) {
    if (
      rule !== "local-custom-properties" &&
      d.disable?.value.match(/^ha-lint-disable-next-line (ha-[a-z-]+) -- \S.+$/)?.[1] ===
        "ha-" + rule
    ) {
      used.add(d.disable);
      return;
    }
    errors.push(location(d) + " ha-" + rule + " " + d.property + ": " + d.value + " — " + reason);
  }
  for (const [path, source] of files) {
    try {
      all.push(...declarations(path, source));
    } catch (e) {
      errors.push(
        path +
          ":" +
          (e.line ?? e.loc?.start?.line ?? 1) +
          ":" +
          (e.column ?? e.loc?.start?.column ?? 1) +
          " parse " +
          e.message,
      );
    }
  }
  for (const d of all) {
    const p = d.property;
    if (p === "<dynamic name>" || p === "css-text" || p.includes("\\"))
      report(d, "local-custom-properties", "expected static property names");
    if (hosts[p] && d.selector) {
      for (const selector of list.comma(d.selector)) {
        const host = /^(?::where\()?(ha-[\w-]+)\)?(?:[.#:]|\[|$)/.exec(
          selector.split(/[\s>+~]+/).at(-1),
        )?.[1];
        if (host && host !== hosts[p])
          report(d, "token-role", "expected " + hosts[p] + " API, got " + host);
      }
    }
    if (!p.startsWith("--") || tokens[p]) continue;
    if (p.startsWith("--ha-")) report(d, "token-exists", "unknown HA API");
    if (!owners.has(p)) owners.set(p, []);
    const definitions = owners.get(p);
    if (definitions.length && definitions[0].path !== d.path)
      report(d, "local-custom-properties", "already owned by " + location(definitions[0]));
    definitions.push(d);
  }
  for (const d of all) {
    const p = d.property;
    if (d.directive) continue;
    if (d.property.startsWith("--") && tokens[p] && !hosts[p])
      report(d, "token-role", "theme scale is read-only, use a local variable");
    if (p === "selector") {
      for (const selector of list.comma(d.value)) {
        if (!/::part\b/i.test(selector)) continue;
        const match =
          /(?:^|[ >+~])(?::where\()?(ha-[\w-]+)\)?(?:[.#][\w-]+|\[[^\]]+\]|:focus-within|:is\([.\w, -]+\))*::part\(([\w-]+)\)(?!.*::part)/i.exec(
            selector,
          );
        if (!match || !parts[match[1]]?.includes(match[2]))
          report(d, "component-parts", "expected unambiguous HA host and public part: " + selector);
      }
      continue;
    }
    const expected = role(p) ?? tokens[p]?.[0];

    function inspect(value, want, trail = [], reserve) {
      const issue = (rule, why) =>
        report(
          d,
          rule,
          (want ?? "local reference") +
            " expected: " +
            why +
            (trail.length
              ? " via " + trail.map((a) => a.property + " at " + location(a)).join(" → ")
              : ""),
        );
      const rule = colors[want] ? "colors" : want;
      // PostCSS handles lists. Reduce only our supported function subset, inside out.
      const calls = [];
      let flat = value.replace(/\/\*[^]*?\*\//g, " ");
      if (!value.trim() && want) return issue(rule, "empty controlled value");
      if (flat.includes("§") || (flat.includes("\\") && (want || flat.includes("--"))))
        return issue("token-exists", "unsupported escaped value");
      while (/\([^()]*\)/.test(flat))
        flat = flat.replace(
          /([\w-]*)\(([^()]*)\)/g,
          (_, name, args) => "§" + (calls.push({ name: name.toLowerCase(), args }) - 1) + "§",
        );
      function check(text, need, backup, math = false) {
        const terms = list.comma(text).flatMap((v) => list.space(v.replace(/([*/+])/g, " $1 ")));
        if (backup && terms.length !== 1)
          issue("token-fallback", backup + " requires a single matching reserve");
        let font = p === "font" && need === "typography" && !math && !backup;
        for (const word of terms) {
          if (font && /^(italic|normal|bold|small-caps|[1-9]00)$/.test(word)) continue;
          const call = calls[/^§(\d+)§$/.exec(word)?.[1]];
          if (call?.name === "var") {
            const [name, ...fallback] = list.comma(call.args);
            const token = tokens[name];
            if (!/^--[\w-]+$/.test(name))
              issue("local-custom-properties", "static var() name required");
            else if (token) {
              const [actual, fixed] = token;
              if (need && !(colors[need] ?? [need]).includes(actual))
                issue("token-role", "incompatible " + name);
              if (
                backup &&
                !reserves[backup]?.includes(name) &&
                (tokens[backup][0] !== actual ||
                  (!colors[need] && tokens[backup][1] !== fixed) ||
                  (actual === "status" && backup !== name))
              )
                issue("token-fallback", "incompatible " + name + " for " + backup);
            } else {
              const defs = owners.get(name);
              if (!defs) issue("token-exists", "undefined " + name);
              else if (defs[0].path !== d.path)
                issue("local-custom-properties", name + " belongs to " + location(defs[0]));
              else if (trail.some((a) => a.property === name))
                issue("token-role", "cyclic " + name);
              else for (const a of defs) inspect(a.value, need, [...trail, a], backup);
            }
            if (fallback.length)
              check(
                fallback.join(","),
                need ?? (token?.[0] === "status" ? "text" : token?.[0]),
                token ? name : backup,
              );
            else if (call.args.endsWith(",")) issue("token-fallback", "empty fallback");
          } else if (backup) {
            if (call) check(call.args, undefined);
            if (!tokens[backup].slice(1).includes(word))
              issue("token-fallback", backup + " does not allow " + word);
          } else if (call) {
            if (need && need !== "size" && !["calc", "min", "max", "clamp", ""].includes(call.name))
              issue(rule, "unsupported " + call.name + "()");
            check(call.args, need, undefined, true);
          } else if (word.includes("§") || /var\(/i.test(word))
            issue("token-exists", "unsupported reference " + word);
          else if (need && need !== "size") {
            const zero = /^[+-]?0(?:\.0+)?(?:[a-z]+|%)?$/i.test(word);
            const valid =
              /^(inherit|initial|unset|revert|revert-layer)$/.test(word) ||
              (math && (/^[+*/-]$/.test(word) || /^-?\d+(?:\.\d+)?$/.test(word))) ||
              (need === "spacing" &&
                (zero ||
                  (word === "auto" && p.startsWith("margin")) ||
                  (word === "normal" && p.endsWith("gap")))) ||
              (need === "radius" && (zero || word === "50%" || word === "/")) ||
              (p === "text-decoration" &&
                !trail.length &&
                (zero ||
                  /^(underline|overline|line-through|blink|solid|double|dotted|dashed|wavy|auto|from-font|[.\d]+(?:px|rem|em|%))$/i.test(
                    word,
                  ))) ||
              (colors[need] &&
                (/^(transparent|currentColor)$/i.test(word) ||
                  (word === "none" && !p.endsWith("color")) ||
                  (["border", "shadow"].includes(need) &&
                    !p.endsWith("color") &&
                    (zero ||
                      /^(inset|solid|dashed|dotted|double|hidden|thin|medium|thick|-?[.\d]+(?:px|rem|em))$/.test(
                        word,
                      )))));
            if (!valid) issue(rule, "unexpected " + word);
          }
          if (font) {
            // Line height and family do not carry the size role, but references remain file-local.
            font = false;
            need = undefined;
          }
        }
      }
      check(flat, want, reserve);
    }
    inspect(d.value, expected);
  }
  for (const d of all)
    if (d.directive && !used.has(d))
      report(d, "directive", "invalid or unused single-rule exception");
  return errors.sort();
}
module.exports = { lint, registry, declarations };
