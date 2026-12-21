const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");
const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";
const tags = ["wa-select", "wa-option", "ha-select", "ha-input", "ha-control-select-menu"];

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox", "--no-proxy-server", "--single-process", "--no-zygote", "--disable-gpu"],
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const checkpoints = {};
    const record = async (label) => {
      checkpoints[label] = await page.evaluate(
        (names) =>
          Object.fromEntries(names.map((name) => [name, Boolean(customElements.get(name))])),
        tags,
      );
    };
    await page.goto(url + "?brew");
    const card = page.locator("brewery-card");
    await card.locator(".batches ha-list-item-button").waitFor();
    await record("coldCard");
    await card.locator(".batches ha-list-item-button").click();
    await card.getByText("Open brew", { exact: true }).click();
    await card.locator(".commands").waitFor();
    await record("brewOpened");
    const factory = await page.evaluate(async () => {
      const { load } = await import("/runtime.js");
      const entry = Object.entries(load.m).find(([, fn]) =>
        fn.toString().includes('("ha-control-select-menu")'),
      );
      if (entry) load(entry[0]);
      return entry?.[0];
    });
    await record("controlSelectMenuLoaded");
    await page.reload();
    await card.locator(".batches ha-list-item-button").waitFor();
    await record("reload");
    console.log(
      JSON.stringify({ chromium: browser.version(), checkpoints, factory, errors }, null, 2),
    );
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
