const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.BREW_CHROMIUM });
  try {
    for (const width of [320, 360, 768]) {
      for (const lang of ["en", "ru"]) {
        for (const theme of ["light", "dark"]) {
          if (width === 768 && (lang !== "en" || theme !== "light")) continue;
          const page = await browser.newPage({ viewport: { width, height: 1100 } });
          for (const scene of ["recommendation", "saved"]) {
            await page.goto(
              `http://127.0.0.1:48189/ha-brewery/preview/?scene=hop-plan-${scene}&lang=${lang}&theme=${theme}&size=28`,
            );
            const card = page.locator("brewery-card");
            const part = card.locator(scene === "saved" ? ".hop-summary" : ".editor");
            await card
              .locator(scene === "saved" ? ".summary-bitterness" : ".recommendation")
              .waitFor();
            const focus =
              scene === "saved"
                ? card.locator(".hop-editor-trigger").getByRole("button")
                : part
                    .getByRole("textbox", { name: lang === "ru" ? "Навеска" : "Dose", exact: true })
                    .first();
            await focus.focus();
            assert.ok(await focus.evaluate((node) => node.getRootNode().activeElement === node));
            const metrics = await part.evaluate((root) => {
              const box = (node) => {
                const { left, right, top, bottom } = node.getBoundingClientRect();
                return [left, right, top, bottom].map((value) => Math.round(value * 10) / 10);
              };
              const visible = (node) => node.getClientRects().length;
              const blocks = [
                ...root.querySelectorAll(
                  ".dose, .summary-bitterness, .summary-line, .recommendation",
                ),
              ]
                .filter(visible)
                .map((node) => [node.className, box(node), node.clientWidth, node.scrollWidth]);
              const fields = [...root.querySelectorAll(".dose-fields ha-input")]
                .filter(visible)
                .map((host) => {
                  const input = host.shadowRoot
                    .querySelector("wa-input")
                    .shadowRoot.querySelector("input");
                  const font = getComputedStyle(input);
                  const canvas = document.createElement("canvas").getContext("2d");
                  canvas.font = `${font.fontSize} ${font.fontFamily}`;
                  return {
                    host: box(host),
                    input: box(input),
                    size: font.fontSize,
                    text: canvas.measureText(input.value).width,
                    available: input.clientWidth,
                  };
                });
              return { outer: box(root), font: getComputedStyle(root).fontSize, blocks, fields };
            });
            const inside = (a, b) => a[0] >= b[0] - 1 && a[1] <= b[1] + 1;
            assert.equal(metrics.font, "28px");
            assert.ok(metrics.outer[0] >= 0 && metrics.outer[1] <= width);
            assert.ok(
              metrics.blocks.every(
                ([, rect, client, scroll]) => inside(rect, metrics.outer) && scroll <= client + 1,
              ),
            );
            const overlaps = (a, b) =>
              Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > 1 &&
              Math.min(a[3], b[3]) - Math.max(a[2], b[2]) > 1;
            assert.ok(
              metrics.blocks.every(([, a], index) =>
                metrics.blocks.slice(index + 1).every(([, b]) => !overlaps(a, b)),
              ),
            );
            assert.ok(
              metrics.fields.every(
                ({ host, input, size, text, available }) =>
                  inside(input, host) && size === "28px" && text <= available,
              ),
            );
            console.log(JSON.stringify({ width, lang, theme, scene, focus: true, ...metrics }));
          }
          await page.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
