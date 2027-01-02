const assert = require("node:assert/strict");
const { mkdir } = require("node:fs/promises");
const { join } = require("node:path");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

const [base, output, fixtureBase] = process.argv.slice(2);

async function contrast(locator, name) {
  await locator.waitFor();
  const colors = await locator.evaluate((node) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const rgb = (color) => {
      context.fillStyle = color;
      context.clearRect(0, 0, 1, 1);
      context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    };
    const { color: foreground, fontSize, fontWeight } = getComputedStyle(node);
    const backgrounds = [];
    for (
      let current = node;
      current;
      current = current.assignedSlot || current.parentElement || current.getRootNode().host
    ) {
      const color = getComputedStyle(current).backgroundColor;
      const rgba = rgb(color);
      if (rgba[3]) backgrounds.push(rgba);
      if (rgba[3] === 255) break;
    }
    const blend = (below, above) =>
      below.map((channel, i) => (channel * (255 - above[3]) + above[i] * above[3]) / 255);
    const background = backgrounds.reverse().reduce(blend, [255, 255, 255]);
    const luminance = (channels) =>
      channels.reduce((sum, channel, i) => {
        const srgb = channel / 255;
        const linear = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
        return sum + linear * [0.2126, 0.7152, 0.0722][i];
      }, 0);
    const l1 = luminance(blend(background, rgb(foreground)));
    const l2 = luminance(background);
    return {
      foreground,
      background: background.map(Math.round),
      ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
      fontSize: parseFloat(fontSize),
      fontWeight: Number(fontWeight),
    };
  });
  const large = colors.fontSize >= 24 || (colors.fontSize >= 18.67 && colors.fontWeight >= 700);
  assert.ok(colors.ratio >= (large ? 3 : 4.5), `${name}: ${JSON.stringify(colors)}`);
  return colors;
}

async function checkTabs(card) {
  const tabs = card.locator(".batch-tabs ha-tab-group-tab");
  await tabs.nth(1).waitFor();
  return tabs.evaluateAll((nodes) => {
    const [first, second] = nodes.map((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect();
    });
    return second.left - first.right;
  });
}

async function checkEmpty(state, heading, icon, description) {
  await state.getByRole("heading", { name: heading, exact: true }).waitFor();
  assert.equal(await state.locator("ha-icon").evaluate((node) => node.icon), icon);
  if (description) await state.getByText(description, { exact: true }).waitFor();
  else assert.equal(await state.locator("p").count(), 0);
  assert.ok(
    await state.evaluate((node) => {
      const bounds = node.getBoundingClientRect();
      const text = [...node.querySelectorAll("h2, h3, p")];
      return (
        bounds.height < 300 &&
        text.every((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return [...range.getClientRects()].every(
            (rect) =>
              rect.left >= bounds.left - 1 &&
              rect.right <= bounds.right + 1 &&
              rect.top >= bounds.top &&
              rect.bottom <= bounds.bottom,
          );
        })
      );
    }),
    heading,
  );
  return {
    heading: await contrast(state.getByRole("heading"), heading),
    ...(description ? { description: await contrast(state.locator("p"), description) } : {}),
  };
}

async function carbonation(browser, width, language, theme, batch) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  try {
    page.setDefaultTimeout(15000);
    const url = new URL(fixtureBase);
    url.search = new URLSearchParams({
      batch,
      lang: language,
      standaloneTheme: "",
      ordinaryCard: "",
      emptyCarbonation: "",
      carbonationHistoryOff: "",
    });
    if (theme === "dark") url.searchParams.set("dark", "");
    await page.goto(url.href);
    const card = page.locator("brewery-card");
    await card.locator(".batches ha-list-item-button").first().click();
    await card.evaluate((node) => {
      document.documentElement.style.fontSize = "28px";
      document.documentElement.style.setProperty("--ha-font-size-scale", "2");
      node.style.fontSize = "28px";
    });
    await card.locator("#batch-tab-carbonation").click();
    const panel = card.locator("#batch-panel-carbonation");
    const state = panel.locator(".empty-state");
    const completed = batch === "completed";
    const ru = language === "ru";
    const heading = completed
      ? ru
        ? "Нет сеансов карбонизации"
        : "No carbonation sessions"
      : ru
        ? "Карбонизация пока недоступна"
        : "Carbonation is not yet available";
    const description = completed
      ? undefined
      : ru
        ? "Завершите варку, чтобы перейти к карбонизации"
        : "Complete the brew to open carbonation";
    const samples = await checkEmpty(state, heading, "mdi:chart-bubble", description);
    const newSession = panel.getByRole("button", {
      name: ru ? "Новый сеанс" : "New session",
      exact: true,
    });
    if (completed) {
      await newSession.click();
      await panel.getByText(ru ? "Прайминг" : "Priming", { exact: true }).waitFor();
      await state.waitFor({ state: "detached" });
      await card.locator(".navigation ha-button").first().click();
      await state.waitFor();
    } else {
      assert.equal(await newSession.count(), 0);
    }
    assert.equal(
      await card.evaluate(
        () =>
          calls.filter(({ type }) => /^brewery\/carbonation\/(save|pressure|delete)$/.test(type))
            .length,
      ),
      0,
    );
    await state.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: join(output, `carbonation-${batch}-${language}-${theme}-${width}.png`),
    });
    console.log(JSON.stringify({ batch, language, theme, width, samples }));
  } finally {
    await page.close();
  }
}

async function profile(browser, width, language, theme, scene) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  try {
    page.setDefaultTimeout(15000);
    const url = new URL(base);
    url.search = new URLSearchParams({ scene, lang: language, theme, width, size: 28 });
    await page.goto(url.href);
    await page.locator(`html[data-scene="${scene}"]`).waitFor();
    const card = page.locator("brewery-card, brewery-hop-packages-card");
    assert.deepEqual(
      await card.evaluate((node) => ({
        width: innerWidth,
        size: getComputedStyle(node).fontSize,
        language: document.documentElement.lang,
      })),
      { width, size: "28px", language },
    );
    const name = `${scene}-${language}-${theme}-${width}`;
    const samples = {};
    if (scene === "hop-plan-limit") {
      const activeTab = card.locator("#batch-tab-technology");
      samples.activeTab = await contrast(activeTab.locator('[part~="base"]'), `${name} tab`);
      samples.inactiveTab = await contrast(
        card.locator('#batch-tab-overview [part~="base"]'),
        `${name} inactive tab`,
      );
      samples.tabSpacing = await checkTabs(card);
      assert.ok(samples.tabSpacing >= 8, `${name} tab label gap: ${samples.tabSpacing}px`);
      await page.screenshot({ path: join(output, `${name}-tabs.png`) });
      const heading = card.locator(".editor-heading").getByRole("heading", {
        name: language === "ru" ? "Охмеление" : "Hopping",
        exact: true,
      });
      await heading.scrollIntoViewIfNeeded();
      samples.heading = await contrast(heading, `${name} heading`);
      samples.value = await contrast(card.locator(".bitterness strong").first(), `${name} value`);
      const field = card.locator(".editor .dose ha-input").first();
      const input = field.locator("input");
      samples.input = await contrast(input, `${name} HA input`);
      assert.equal(await field.getAttribute("appearance"), "outlined");
      assert.ok((await field.boundingBox()).height >= 44);
      await input.focus();
      assert.equal(await input.evaluate((node) => node === node.getRootNode().activeElement), true);
      await field.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `${name}-input.png`) });
      const search = card.getByRole("button", {
        name: language === "ru" ? "Подобрать навески" : "Find hop doses",
        exact: true,
      });
      samples.button = await contrast(search, `${name} HA button`);
      await search.scrollIntoViewIfNeeded();
    } else if (scene.endsWith("-empty")) {
      const ru = language === "ru";
      const fermentation = scene === "fermentation-empty";
      const state = card.locator(".empty-state:visible");
      Object.assign(
        samples,
        await checkEmpty(
          state,
          fermentation
            ? ru
              ? "Нет ферментеров"
              : "No fermenters"
            : ru
              ? "Нет сохранённых упаковок"
              : "No saved packages",
          fermentation ? "mdi:flask-empty-outline" : "mdi:hops",
          fermentation
            ? ru
              ? "Ферментеры появятся после записи перелива"
              : "Fermenters will appear after you record a transfer"
            : undefined,
        ),
      );
      if (!fermentation) {
        const add = card.getByRole("button", {
          name: ru ? "Новый паспорт" : "New passport",
          exact: true,
        });
        await add.waitFor();
        assert.equal(await add.isEnabled(), true);
        samples.button = await contrast(add, `${name} HA button`);
      }
      await state.scrollIntoViewIfNeeded();
    } else {
      const priming = card.locator("fieldset.carbonation");
      samples.heading = await contrast(
        priming.getByRole("heading", { name: /Bottle-conditioned portion/ }),
        `${name} heading`,
      );
      samples.dose = await contrast(
        priming.getByText(/^104 (?:g|г)$/, { exact: true }),
        `${name} dose`,
      );
      samples.added = await contrast(
        priming.locator(
          '.metric-card:has(dt:text-is("' +
            (language === "ru" ? "Внесено" : "Added") +
            '")) > dd:first-of-type',
        ),
        `${name} actual mass`,
      );
      await priming
        .locator(".metric-card")
        .filter({ hasText: /^(Added|Внесено)/ })
        .scrollIntoViewIfNeeded();
    }
    assert.equal(
      samples.heading.background.every((channel) => channel < 128),
      theme === "dark",
      `${name}: document theme background`,
    );
    await page.screenshot({ path: join(output, `${name}.png`) });
    console.log(JSON.stringify({ scene, language, theme, width, samples }));
  } finally {
    await page.close();
  }
}

(async () => {
  await mkdir(output, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.BREW_CHROMIUM });
  try {
    for (const width of [320, 360])
      for (const language of ["ru", "en"])
        for (const theme of ["dark", "light"]) {
          for (const scene of [
            "hop-plan-limit",
            "priming-saved",
            "fermentation-empty",
            "hop-packages-empty",
          ])
            await profile(browser, width, language, theme, scene);
          for (const batch of ["planned", "completed"])
            await carbonation(browser, width, language, theme, batch);
        }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
