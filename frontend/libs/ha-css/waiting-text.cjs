const { parse } = require("vue/compiler-sfc");

const locales = [
  require("../../../custom_components/brewery/data/locales/en.json"),
  require("../../../custom_components/brewery/data/locales/ru.json"),
];
const waitingKeys = new Set([
  "ui.states.loading",
  "ui.common.loading",
  "ui.planning.grain_preview_pending",
  "hop_plan.searching",
  "hop_plan.range_pending",
  "hop_plan.preview_initial",
  "hop_plan.preview_updating",
  "hop_passport.observation_refreshing",
  "water.messages.profile_checking",
  "brew.hop_refinement.calculate",
  "brew.hop_refinement.save",
  "brew.fermentation.checking",
  "brew.fermentation.working",
  "brew.report.hops.pending",
  "brew.report.hops.checking",
]);
const waitingText =
  /^(?:loading|saving|calculating|please wait|загрузка|сохранение|расч[её]т|подождите)\s*(?:…|\.{3})?$/iu;
const waitingMessages = new Set([
  "Adding items…",
  "Adding preparation tasks…",
  "Добавление покупок…",
  "Добавляем задачи подготовки…",
]);
for (const key of waitingKeys) {
  // HA owns this key. The Brewery RU/EN loading strings already cover its literal forms.
  if (key === "ui.common.loading") continue;
  for (const locale of locales) {
    const message = key.split(".").reduce((branch, name) => branch?.[name], locale);
    if (typeof message !== "string") throw Error(`Missing waiting message: ${key}`);
    waitingMessages.add(message);
  }
}
const visibleAttributes = ["value", "label", "placeholder", "status"];
const hiddenStatusPath = "frontend/features/planning/technology/grain/grain-summary.vue";
const commandStatusCallers = new Map([
  ["frontend/features/brew/brew-controls.vue", ["BrewReadinessGroup", "BrewOperationRow"]],
  ["frontend/features/brew/brew-addition-row.vue", ["BrewOperationRow"]],
]);
const isLiteral = (text) => waitingText.test(text.trim()) || waitingMessages.has(text.trim());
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
        const initial =
          path === "frontend/shared/components/recipe-screen.vue" &&
          node.tag === "div" &&
          classes.includes("loading") &&
          node.props.some(
            (prop) => prop.name === "if" && prop.exp?.content === "initial && showLoader",
          );
        const grainStatus =
          path === hiddenStatusPath &&
          node.tag === "span" &&
          classes.includes("sr") &&
          node.props.some(
            (prop) => prop.type === 6 && prop.name === "role" && prop.value?.content === "status",
          );
        for (const prop of node.props) {
          if (
            prop.type === 6 &&
            visibleAttributes.includes(prop.name) &&
            prop.value &&
            isLiteral(prop.value.content)
          )
            report(prop);
          if (prop.type !== 7 || !prop.exp) continue;
          const name = prop.arg?.isStatic && prop.arg.content;
          const commandStatus =
            name === "status" &&
            commandStatusCallers.get(path)?.includes(node.tag) &&
            /^i18n\.t\(["']ui\.states\.loading["']\)$/u.test(prop.exp.content);
          if (
            !commandStatus &&
            (["text", "html"].includes(prop.name) ||
              (prop.name === "bind" && visibleAttributes.includes(name))) &&
            isWaiting(prop.exp.content)
          )
            report(prop);
        }
        // Only direct text in these two known status nodes is exempt.
        for (const child of node.children ?? []) walk(child, initial || grainStatus);
        return;
      }
      if (
        !protectedText &&
        ((node.type === 2 && isLiteral(node.content)) ||
          (node.type === 5 && isWaiting(node.content.content)))
      )
        report(node);
      for (const child of node.children ?? []) walk(child);
    }
    function report(node) {
      errors.push(`${path}:${node.loc.start.line}: visible waiting text (§ 5.3)`);
    }
    if (descriptor.template?.ast) walk(descriptor.template.ast);
  }
  return errors;
}

function isWaiting(expression) {
  return [...expression.matchAll(/(["'`])([^"'`]+)\1/gu)].some(
    (match) => waitingKeys.has(match[2]) || isLiteral(match[2]),
  );
}

module.exports = { lintWaitingText, waitingMessages };
