async function observeMechanical(card, assessment, candidate) {
  if (!assessment?.eligible) return [];
  return Promise.all(
    assessment.replacements.map(async (spec) => {
      const target = card.locator(spec.selector);
      if ((await target.count()) !== 1) return { spec, error: "Expected exactly one consumer" };
      const evidence = await target.evaluate(
        (node, { spec, candidate }) => {
          const { rule, context, property, token, value, computed, important, replacement } = spec;
          const read = () => {
            const css = getComputedStyle(node);
            return Object.fromEntries(computed.map((name) => [name, css.getPropertyValue(name)]));
          };
          const structure = (element) => [
            element.localName,
            element.getAttribute("role"),
            Array.from(element.children, structure),
            element.shadowRoot ? Array.from(element.shadowRoot.children, structure) : null,
          ];
          const root = node.getRootNode();
          const sheets = [...root.styleSheets, ...root.adoptedStyleSheets];
          const matches = [];
          const scope = candidate ? spec.scopes?.after : spec.scopes?.before;
          const normalize = (selector) => {
            if (!scope) return selector.trim();
            const marker = `[${scope}]`;
            return selector.includes(marker) ? selector.replaceAll(marker, "").trim() : null;
          };
          const expected = candidate ? replacement : value;
          const priority = important ? "important" : "";
          function visit(rules, parents) {
            for (const item of rules) {
              if (
                item.selectorText &&
                normalize(item.selectorText) === rule &&
                node.matches(item.selectorText) &&
                item.style.getPropertyValue(property) === expected &&
                item.style.getPropertyPriority(property) === priority &&
                JSON.stringify(parents) === JSON.stringify(context)
              )
                matches.push(item);
              if (item.cssRules && !item.selectorText)
                visit(item.cssRules, [
                  ...parents,
                  item.cssText.slice(0, item.cssText.indexOf("{")).trim(),
                ]);
            }
          }
          for (const sheet of sheets) visit(sheet.cssRules, []);
          const result = {
            selector: spec.selector,
            property,
            token,
            computed: read(),
            dom: structure(node),
            rootValue: getComputedStyle(document.documentElement).getPropertyValue(token).trim(),
            consumerValue: getComputedStyle(node).getPropertyValue(token).trim(),
            rules: matches.map((match) => match.selectorText),
          };
          if (matches.length !== 1)
            return { ...result, error: "Consumer has no unique matching browser declaration" };
          // Perturb the actual rule, not the element. A masked declaration must not get credit.
          const style = matches[0].style;
          const marker = `${Number.parseFloat(value) + 1}px`;
          try {
            style.setProperty(property, marker, priority);
            result.ruleProbe = { expected: marker, actual: read() };
          } finally {
            style.setProperty(property, expected, priority);
          }
          return result;
        },
        { spec, candidate },
      );
      return evidence;
    }),
  );
}

module.exports = { observeMechanical };
