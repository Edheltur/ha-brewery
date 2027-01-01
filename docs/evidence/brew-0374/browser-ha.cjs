const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.BREW_CHROMIUM });
  try {
    const page = await browser.newPage({ viewport: { width: 384, height: 1100 } });
    const capture = [];
    await page.route("**/fixture.js", async (route) => {
      const res = await route.fetch();
      const body = (await res.text()).replace(
        "const client = {\n  callWS,",
        'const client = {\n  callWS: async message => {\n if (!/^brewery\\/batches\\/(get|preview_hop_calculation|search_hop_calculation|calculate_current_hop_range|cancel_hop_range|save_hop_plan)$/.test(message.type)) return callWS(message);\n const result = await (await fetch("/local-ha", { method:"POST", body:JSON.stringify(message) })).json();\n if (!result.success) throw result.error;\n return result.result; },',
      );
      await route.fulfill({ response: res, body });
    });
    await page.route("**/local-ha", async (route) => {
      const request = route.request().postDataJSON();
      const response = await fetch("http://127.0.0.1:48188/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      const reply = await response.json();
      capture.push({ request, reply });
      await route.fulfill({ json: reply });
    });
    await page.goto("http://127.0.0.1:48189/ha-brewery/preview/?scene=hop-plan-ready");
    const card = page.locator("brewery-card");
    await card.locator(".current-range").waitFor();
    await card.locator(".hop-search").click();
    await card.locator(".recommendation").waitFor();
    console.log(await card.locator(".recommendation").innerText());
    const apply = card.getByRole("button", { name: "Apply doses", exact: true });
    await apply.click({ timeout: 8000 });
    await card.locator(".current-range").waitFor();
    const writesBeforeSave = capture.filter(({ request }) =>
      request.type.endsWith("/save_hop_plan"),
    ).length;
    assert.equal(writesBeforeSave, 0);
    console.log(JSON.stringify({ writesBeforeSave }));
    await card.getByRole("button", { name: "Save", exact: true }).click();
    await card.locator(".summary-bitterness").waitFor();
    console.log(JSON.stringify({ summary: await card.locator(".summary-bitterness").innerText() }));
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
