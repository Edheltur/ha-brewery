const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");
const root = process.env.BREW_LIVE_URL || "http://127.0.0.1:8198";
const tags = [
  "wa-select",
  "wa-option",
  "wa-icon",
  "wa-popup",
  "ha-select",
  "ha-input",
  "ha-control-select-menu",
];

(async () => {
  // The target must be a disposable local HA with onboarding pending.
  assert.equal(new URL(root).hostname, "127.0.0.1");
  const user = await fetch(root + "/api/onboarding/users", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "brewprobe",
      password: crypto.randomUUID(),
      name: "Brew probe",
      language: "en",
      client_id: root + "/",
    }),
  });
  assert.equal(user.status, 200);
  const { auth_code } = await user.json();
  const response = await fetch(root + "/auth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: auth_code,
      client_id: root + "/",
    }),
  });
  assert.equal(response.status, 200);
  const token = await response.json();
  for (const [step, data] of Object.entries({
    core_config: {},
    analytics: {},
    integration: { client_id: root + "/", redirect_uri: root + "/" },
  })) {
    await fetch(root + "/api/onboarding/" + step, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token.access_token,
      },
      body: JSON.stringify(data),
    });
  }
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox", "--no-proxy-server", "--single-process", "--no-zygote", "--disable-gpu"],
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("response", (response) => {
      if (response.status() >= 400 && response.url().includes("/local/poc/"))
        errors.push(response.status() + " " + response.url());
    });
    page.on("requestfailed", (request) => {
      if (request.url().includes("/local/poc/"))
        errors.push(request.failure().errorText + " " + request.url());
    });
    await page.addInitScript(
      ({ root, token }) => {
        localStorage.setItem(
          "hassTokens",
          JSON.stringify({
            hassUrl: root,
            clientId: root + "/",
            ...token,
            expires: Date.now() + token.expires_in * 1000,
          }),
        );
      },
      { root, token },
    );
    const checkpoints = {};
    async function record(name) {
      checkpoints[name] = await page.evaluate(
        (tags) => ({
          path: location.pathname,
          frontend: document.querySelector("home-assistant")?.hass?.config?.version,
          card: Boolean(customElements.get("brewery-card")),
          elements: Object.fromEntries(tags.map((tag) => [tag, Boolean(customElements.get(tag))])),
        }),
        tags,
      );
    }
    await page.goto(root + "/lovelace-brew/0");
    try {
      await page.locator("brewery-card").waitFor({ timeout: 15000 });
      await record("coldDashboard");
      await page.goto(root + "/config/dashboard");
      await page.locator("home-assistant").waitFor({ timeout: 15000 });
      await record("settings");
      await page.goto(root + "/lovelace-brew/0");
      await page.locator("brewery-card").waitFor({ timeout: 15000 });
      await record("return");
    } catch (error) {
      errors.push(error.message);
      await record("failed");
    }
    console.log(JSON.stringify({ chromium: browser.version(), checkpoints, errors }, null, 2));
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
