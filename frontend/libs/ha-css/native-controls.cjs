const { parse } = require("vue/compiler-sfc");

const alternatives = new Map([
  ["button", "ha-button or ha-icon-button"],
  ["select", "ha-select or ha-selector"],
  ["textarea", "ha-textarea or ha-selector"],
  ["input", "ha-input, ha-checkbox or the shared form controls"],
  ["details", "ha-expansion-panel"],
  ["summary", "ha-expansion-panel"],
]);
const marker = "ha-native-allow";

function* literalBranches(node) {
  switch (node?.type) {
    case "StringLiteral":
      yield node.value;
      break;
    case "TemplateLiteral":
      if (!node.expressions.length) yield node.quasis[0].value.cooked;
      break;
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      yield* literalBranches(node.expression);
      break;
    case "ConditionalExpression":
      yield* literalBranches(node.consequent);
      yield* literalBranches(node.alternate);
      break;
    case "LogicalExpression":
      if (node.operator !== "&&") yield* literalBranches(node.left);
      yield* literalBranches(node.right);
      break;
  }
}

function attribute(node, name) {
  const prop = node.props.find(
    (part) =>
      (part.type === 6 && part.name === name) ||
      (part.type === 7 && part.name === "bind" && part.arg?.isStatic && part.arg.content === name),
  );
  return prop?.type === 7 ? prop.exp : prop?.value;
}

function* controls(node) {
  const tag = node.tag.toLowerCase();
  if (tag === "component") {
    const target = attribute(node, "is");
    const branches = target?.type === 2 ? [target.content] : literalBranches(target?.ast);
    for (const branch of branches) {
      const native = branch.toLowerCase();
      if (alternatives.has(native)) {
        yield { tag: native, signature: `component[is=${target.content}] -> ${native}` };
      }
    }
  } else if (alternatives.has(tag)) {
    const type = tag === "input" && attribute(node, "type");
    let signature = tag;
    if (type?.type === 4) signature += `[:type=${type.content}]`;
    if (type?.type === 2) {
      signature += `[type=${type.content}]`;
      if (type.content === "file" && node.props.some((p) => p.type === 6 && p.name === "hidden")) {
        signature += "[hidden]";
      }
      if (
        type.content === "radio" &&
        node.props.some(
          (prop) =>
            prop.type === 6 &&
            prop.name === "class" &&
            prop.value?.content.split(/\s+/).includes("visually-hidden"),
        )
      ) {
        signature += "[class~=visually-hidden]";
      }
    }
    yield { tag, signature };
  }
}

function lintNativeControls(inputs) {
  const errors = [];
  for (const [path, source] of inputs) {
    if (!path.endsWith(".vue")) continue;
    const { descriptor } = parse(source, {
      filename: path,
      templateParseOptions: { comments: true },
    });
    function report(node, message) {
      const { line, column } = node.loc.start;
      errors.push(`${path}:${line}:${column} ha-native-controls: ${message}`);
    }

    function visit(parent) {
      const children = parent.children.filter((node) => node.type !== 2 || node.content.trim());
      for (const [index, node] of children.entries()) {
        if (node.type === 3 && node.content.trim().startsWith(marker)) {
          const directive = /^ha-native-allow (.+?) \| (\S.*)$/s.exec(node.content.trim());
          const next = children[index + 1];
          const matches =
            next?.type === 1 &&
            [...controls(next)].filter(({ signature }) => signature === directive?.[1]).length;
          if (!directive || matches !== 1) {
            report(
              node,
              "invalid or unused exception; specify one exact adjacent control and a reason",
            );
          }
        }
        if (node.type !== 1) continue;

        const previous = children[index - 1];
        const directive =
          previous?.type === 3 &&
          /^ha-native-allow (.+?) \| (\S.*)$/s.exec(previous.content.trim());
        const findings = [...controls(node)];
        for (const { tag, signature } of findings) {
          if (
            signature === directive?.[1] &&
            findings.filter((control) => control.signature === signature).length === 1
          )
            continue;
          report(node, `<${tag}> (${signature}); use ${alternatives.get(tag)}`);
        }
        visit(node);
      }
    }
    if (descriptor.template?.ast) visit(descriptor.template.ast);
  }
  return errors;
}

module.exports = { lintNativeControls };
