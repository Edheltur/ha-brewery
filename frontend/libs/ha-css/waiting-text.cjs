const { parse } = require("vue/compiler-sfc");

const waitingKey =
  /["'`](?:ui\.states\.loading|ui\.common\.loading|ui\.planning\.grain_preview_pending)["'`]/u;
const waitingText =
  /^(?:loading|saving|calculating|please wait|загрузка|сохранение|расч[её]т|подождите)\s*(?:…|\.{3})?$/iu;
const classTokens = (node) =>
  node.props
    .find((prop) => prop.type === 6 && prop.name === "class")
    ?.value?.content.split(/\s+/) ?? [];

function lintWaitingText(inputs) {
  const errors = [];
  for (const [path, source] of inputs) {
    if (!path.endsWith(".vue")) continue;
    const { descriptor } = parse(source, { filename: path });
    function walk(node, protectedText = false) {
      if (node.type === 1) {
        const classes = classTokens(node);
        protectedText ||=
          classes.includes("visually-hidden") ||
          (classes.includes("sr") &&
            [
              "frontend/features/planning/technology/grain/grain-summary.vue",
              "frontend/features/brew/brew-operation-row.vue",
            ].includes(path)) ||
          (path === "frontend/shared/components/recipe-screen.vue" &&
            node.tag === "div" &&
            classes.includes("loading") &&
            node.props.some(
              (prop) => prop.name === "if" && prop.exp?.content === "initial && showLoader",
            ));
        if (!protectedText) {
          for (const prop of node.props) {
            if (prop.type !== 7 || !prop.exp) continue;
            const name = prop.arg?.isStatic && prop.arg.content;
            const accessibleStatus =
              name === "status" && ["BrewOperationRow", "BrewReadinessGroup"].includes(node.tag);
            if (
              !accessibleStatus &&
              (["text", "html"].includes(prop.name) ||
                (prop.name === "bind" &&
                  ["value", "label", "placeholder", "status"].includes(name))) &&
              isWaiting(prop.exp.content)
            )
              report(prop);
          }
        }
      }
      if (
        !protectedText &&
        ((node.type === 2 && waitingText.test(node.content.trim())) ||
          (node.type === 5 && isWaiting(node.content.content)))
      )
        report(node);
      for (const child of node.children ?? []) walk(child, protectedText);
    }
    function report(node) {
      errors.push(`${path}:${node.loc.start.line}: visible waiting text (§ 5.3)`);
    }
    if (descriptor.template?.ast) walk(descriptor.template.ast);
  }
  return errors;
}

function isWaiting(expression) {
  return (
    waitingKey.test(expression) ||
    [...expression.matchAll(/(["'`])([^"'`]+)\1/gu)].some((match) =>
      waitingText.test(match[2].trim()),
    )
  );
}

module.exports = { lintWaitingText };
