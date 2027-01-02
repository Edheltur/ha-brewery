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

// ci.sh owns a fresh directory for this sequential run. Only HEAD repeats.
function prepareCard(sha, work) {
  const cache = process.env.BREW_VISUAL_CACHE;
  const shared = cache && sha === process.env.HEAD && process.env.BREW_VISUAL_NODE_MODULES;
  const record = shared && path.join(cache, sha + ".json");
  if (record && fs.existsSync(record)) {
    const manifest = buildEvidence(sha, path.join(cache, sha, "dist/card"));
    assert.deepEqual(manifest, JSON.parse(fs.readFileSync(record, "utf8")));
    console.log("Reuse verified card", sha);
    return manifest;
  }
  const directory = build(sha, shared ? cache : work, "frontend/vite.config.ts", "dist/card");
  const manifest = buildEvidence(sha, directory);
  if (record) fs.writeFileSync(record, JSON.stringify(manifest), { flag: "wx" });
  return manifest;
}

async function withCards(revisions, run) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "brew-visual-"));
  const servers = [];
  let browser;
  try {
    const fixtureFiles = {
      "connection.js": "../fixtures/action-menus/connection.js",
      "fixture.js": "../fixtures/action-menus/fixture.js",
      "recipe-notes.json": "../fixtures/recipe-notes.json",
      "index.html": "../fixtures/action-menus/index.html",
      "fixture_assets.py": "../fixtures/action-menus/fixture_assets.py",
      "ha-chunks.cjs": "../fixtures/action-menus/ha-chunks.cjs",
      "ha-chunks.json": "../fixtures/action-menus/ha-chunks.json",
      "ha-frontend.txt": "../fixtures/action-menus/ha-frontend.txt",
      "process.json": "../../../custom_components/brewery/data/processes/brewing/all_grain.json",
      "locales/ru.json": "../../../custom_components/brewery/data/locales/ru.json",
      "locales/en.json": "../../../custom_components/brewery/data/locales/en.json",
    };
    const data = "../fixtures/action-menus/data";
    for (const name of fs.readdirSync(path.resolve(__dirname, data)).sort()) {
      if (name.endsWith(".js")) fixtureFiles["data/" + name] = data + "/" + name;
    }
    const fixtureInputs = Object.fromEntries(
      Object.entries(fixtureFiles).map(([url, file]) => [
        url,
        fileDigest(path.resolve(__dirname, file)),
      ]),
    );

    const cards = new Map();
    for (const sha of new Set(revisions)) {
      const manifest = prepareCard(sha, work);
      manifest.lockfile = git("rev-parse", sha + ":package-lock.json").trim();
      const url = await serve(manifest.directory, servers);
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
