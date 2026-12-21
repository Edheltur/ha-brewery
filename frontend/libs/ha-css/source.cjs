const { parse } = require("postcss");
const { parse: parseVue, babelParse, walk } = require("vue/compiler-sfc");

// Keep original offsets even for multiple blocks and inline declarations.
function declarations(path, source) {
  const result = [];
  function entry(offset, property, value, extra = {}) {
    const lines = source.slice(0, offset).split("\n");
    const item = {
      path,
      line: lines.length,
      column: lines.at(-1).length + 1,
      property,
      value,
      ...extra,
    };
    result.push(item);
    return item;
  }
  function directive(text, offset, target) {
    if (/ha-lint-/.test(text)) {
      const d = entry(offset, "directive", text, { directive: true });
      if (target && d.line + 1 === target.line) target.disable = d;
    }
  }
  function css(content, offset) {
    let root;
    try {
      root = parse(content, { from: path });
    } catch (error) {
      if (error.input?.offset != null) {
        const at = entry(offset + error.input.offset, "parse", "");
        error.line = at.line;
        error.column = at.column;
      }
      throw error;
    }
    const items = new Map();
    root.walk((node) => {
      const at = offset + node.source.start.offset;
      if (node.type === "decl")
        items.set(
          node,
          entry(at, node.prop.startsWith("--") ? node.prop : node.prop.toLowerCase(), node.value, {
            selector: node.parent.selector,
          }),
        );
      if (node.type === "rule" && /::part\b/i.test(node.selector))
        items.set(node, entry(at, "selector", node.selector));
      if (node.type === "atrule" && node.name === "property") entry(at, node.params, "");
    });
    root.walkComments((c) =>
      directive(c.text, offset + c.source.start.offset, items.get(c.next())),
    );
  }
  function literal(n) {
    if (n?.type === "TemplateLiteral" && !n.expressions.length) return n.quasis[0].value.cooked;
    if (["StringLiteral", "NumericLiteral"].includes(n?.type)) return String(n.value);
  }
  function key(n) {
    return !n.computed && n.key?.type === "Identifier" ? n.key.name : literal(n.key);
  }
  function assign(name, n, at, offset, comments) {
    if (n?.type === "ConditionalExpression") {
      for (const v of [n.consequent, n.alternate]) assign(name, v, at, offset);
      return;
    }
    const property = name?.startsWith("--")
      ? name
      : name?.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
    const value = literal(n);
    if (name === "cssText" && value != null) return css(value, offset + n.start + 1);
    const item = entry(at, property ?? "<dynamic name>", value ?? "<dynamic>");
    if (value == null && n)
      walk(n, {
        enter(part) {
          if (part.type === "StringLiteral" || part.type === "TemplateLiteral") {
            const fragment = literal(part) ?? part.quasis.map((q) => q.value.raw).join("?");
            if (/var\(/i.test(fragment)) entry(offset + part.start, "reference", fragment);
          }
        },
      });
    for (const c of comments ?? []) directive(c.value.trim(), offset + c.start, item);
  }
  // Object v-bind carries attributes. Only its style value is a declaration map.
  function binding(n, offset, attributes = false) {
    if (!n) return entry(offset, "<dynamic name>", "style");
    const visit = (child) => binding(child, offset, attributes);
    if (n.type === "ConditionalExpression") {
      visit(n.consequent);
      return visit(n.alternate);
    }
    if (n.type === "LogicalExpression") {
      if (n.operator !== "&&") visit(n.left);
      return visit(n.right);
    }
    if (n.type === "ArrayExpression") return n.elements.forEach(visit);
    if (n.type === "SpreadElement") return visit(n.argument);
    if (n.type === "ObjectExpression")
      return n.properties.forEach((p) => {
        if (p.type === "SpreadElement") return visit(p.argument);
        if (attributes) {
          if (key(p) === "style") binding(p.value, offset);
        } else assign(key(p), p.value, offset + p.start, offset, p.leadingComments);
      });
    if (attributes) {
      // Do not infer the result of a helper or follow arbitrary bindings like $attrs.
      walk(n, {
        enter(part) {
          if (
            (part.type === "ObjectProperty" || part.type === "ObjectMethod") &&
            key(part) === "style"
          )
            entry(offset + part.start, "<dynamic name>", "unsupported v-bind style");
        },
      });
      return;
    }
    if (literal(n) != null) return css(literal(n), offset + n.start + 1);
    entry(offset + n.start, "<dynamic name>", ":style");
  }
  function template(node) {
    const start = result.length;
    for (const p of node.props ?? []) {
      if (p.name === "style" && p.value) css(p.value.content, p.value.loc.start.offset + 1);
      if (p.name === "bind" && (!p.arg || p.arg.content === "style")) {
        if (!p.exp) entry(p.loc.start.offset, "<dynamic name>", ":style");
        else
          binding(
            babelParse("(" + p.exp.content + ")", { plugins: ["typescript"] }).program.body[0]
              .expression,
            p.exp.loc.start.offset - 1,
            !p.arg,
          );
      }
    }
    for (const item of result.slice(start)) item.selector = node.tag;
    node.children?.forEach(template);
  }
  function script(content, offset) {
    const ast = babelParse(content, {
      sourceType: "module",
      plugins: ["typescript"],
      dts: path.endsWith(".d.ts"),
    });
    walk(ast, {
      enter(n, parent) {
        const at = offset + n.start;
        const method = n.callee?.property?.name ?? literal(n.callee?.property);
        if (["setProperty", "removeProperty", "getPropertyValue"].includes(method)) {
          const name = literal(n.arguments[0]);
          if (!name) entry(at, "<dynamic name>", method);
          else if (method === "setProperty")
            assign(name, n.arguments[1], at, offset, n.leadingComments);
          else if (name.startsWith("--")) entry(at, "reference", "var(" + name + ")");
          this.skip();
        } else if (n.type === "AssignmentExpression" && n.left.object?.property?.name === "style") {
          assign(key({ key: n.left.property, computed: n.left.computed }), n.right, at, offset);
          this.skip();
        } else if (
          n.type === "ObjectProperty" &&
          (key(n)?.startsWith("--") ||
            (n.computed && content.slice(n.key.start, n.key.end).includes("--")))
        ) {
          assign(key(n), n.value, at, offset);
          this.skip();
        } else if (
          ["StringLiteral", "TemplateLiteral"].includes(n.type) &&
          parent?.type !== "ImportDeclaration"
        ) {
          const text = literal(n) ?? n.quasis.map((q) => q.value.raw).join("?");
          if (/var\(/i.test(text)) entry(at, "reference", text);
        }
      },
    });
  }
  if (path.endsWith(".vue")) {
    const { descriptor: d, errors } = parseVue(source, { filename: path });
    if (errors.length) throw errors[0];
    if (d.template?.src || (d.template?.lang && d.template.lang !== "html"))
      throw Error("Unsupported template");
    if (d.template?.ast) template(d.template.ast);
    for (const block of [...d.styles, d.script, d.scriptSetup].filter(Boolean)) {
      if (block.src || (block.type === "style" && block.lang && block.lang !== "css"))
        throw Error("Unsupported external block or style language");
      (block.type === "style" ? css : script)(block.content, block.loc.start.offset);
    }
  } else if (path.endsWith(".css")) css(source, 0);
  else script(source, 0);
  const directives = new Set(result.filter((d) => d.directive).map((d) => d.line));
  for (const m of source.matchAll(/(?:\/\*|\/\/|<!--)\s*ha-lint-/g)) {
    if (!directives.has(source.slice(0, m.index).split("\n").length))
      entry(m.index, "directive", m[0], { directive: true });
  }
  return result;
}
module.exports = { declarations };
