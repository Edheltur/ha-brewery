const assert = require("node:assert/strict");

module.exports = async function checkWorkLayout(editor, width, selectors) {
  const result = await editor.evaluate(async (surface, selectors) => {
    const card = surface.getRootNode().host;
    const previous = [card.style.fontSize, card.style.getPropertyValue("--ha-font-size-m")];
    card.style.fontSize = "28px";
    card.style.setProperty("--ha-font-size-m", "28px");
    try {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const container = surface.getBoundingClientRect();
      const problems = [];
      const checked = {};
      for (const selector of selectors) {
        const elements = [...surface.querySelectorAll(selector)];
        checked[selector] = elements.length;
        for (const element of elements) {
          const shadow = element.shadowRoot;
          const control = shadow?.querySelector("wa-button, wa-input")?.shadowRoot ?? shadow;
          const native = control?.querySelector("button, input");
          const label = control?.querySelector('[part~="label"]');
          const region = (native ?? element).getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(element);
          const font = parseFloat(getComputedStyle(native ?? element).fontSize);
          const minFont = element.matches("dd.hint") ? 14 : 28;
          const text = element.textContent.trim();
          if (
            region.width <= 0 ||
            region.left < container.left - 1 ||
            region.right > container.right + 1 ||
            font < minFont ||
            [...range.getClientRects()].some(
              (rect) =>
                rect.width && (rect.left < region.left - 1 || rect.right > region.right + 1),
            ) ||
            [element, native, label].some(
              (part) =>
                part?.clientWidth &&
                (part.scrollWidth > part.clientWidth + 1 ||
                  part.scrollHeight > part.clientHeight + 1),
            )
          ) {
            problems.push({ selector, text, font, width: region.width });
          }
        }
      }
      return {
        width: card.getBoundingClientRect().width,
        overflow: surface.scrollWidth - surface.clientWidth,
        problems,
        checked,
      };
    } finally {
      card.style.fontSize = previous[0];
      card.style.setProperty("--ha-font-size-m", previous[1]);
    }
  }, selectors);
  assert.equal(result.width, width);
  assert.ok(result.overflow <= 1, JSON.stringify(result));
  assert.deepEqual(result.problems, []);
  for (const count of Object.values(result.checked)) assert.ok(count > 0);
};
