const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const os = require("node:os");
const { git, build, launch } = require("@ha-brewery/visual-tools");
const { buildEvidence, fileDigest } = require("./evidence.cjs");
async function serve(card, servers) {
  const frontend = process.env.BREW_HA_FRONTEND;
  assert.ok(frontend, "Set BREW_HA_FRONTEND to the installed hass_frontend directory");
  const child = spawn(
    "python",
    [
      path.join(__dirname, "../fixtures/action-menus/serve.py"),
      path.resolve(frontend),
      "--card",
      card,
      "--port",
      "0",
      "--numeric-rows",
      "--close-http-connections",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  servers.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(Error(`Fixture server startup timed out: ${stderr}`)),
      7500,
    );
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timeout);
      reject(Error(`Fixture server exited (${code}): ${stderr}`));
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("\n")) {
        clearTimeout(timeout);
        resolve(Number(stdout.trim()));
      }
    });
  });
  assert.ok(Number.isInteger(port) && port > 0, "Invalid fixture server port");
  return `http://127.0.0.1:${port}/`;
}

async function withCards(revisions, run) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "brew-visual-"));
  const servers = [];
  let browser;
  try {
    const fixtureFiles = {
      "fixture.js": "../fixtures/action-menus/fixture.js",
      "recipe-notes.json": "../fixtures/recipe-notes.json",
      "index.html": "../fixtures/action-menus/index.html",
      "process.json": "../../../custom_components/brewery/data/processes/all_grain.json",
      "locales/ru.json": "../../../custom_components/brewery/data/locales/ru.json",
      "locales/en.json": "../../../custom_components/brewery/data/locales/en.json",
    };
    const fixtureInputs = Object.fromEntries(
      Object.entries(fixtureFiles).map(([url, file]) => [
        url,
        fileDigest(path.resolve(__dirname, file)),
      ]),
    );

    const cards = new Map();
    for (const sha of new Set(revisions)) {
      const directory = build(sha, work, "frontend/vite.config.ts", "dist/card");
      const manifest = buildEvidence(sha, directory);
      manifest.lockfile = git("rev-parse", sha + ":package-lock.json").trim();
      const url = await serve(directory, servers);
      cards.set(sha, { url, manifest });
    }
    browser = await launch();
    return await run(
      browser,
      revisions.map((sha) => cards.get(sha)),
      fixtureInputs,
    );
  } finally {
    for (const server of servers) server.kill();
    try {
      await browser?.close();
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
}
module.exports = { withCards };
