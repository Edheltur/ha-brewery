const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { git } = require("./semantics.cjs");
function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

function build(sha, work) {
  const checkout = path.join(work, sha);
  fs.mkdirSync(checkout);
  const archive = path.join(work, sha + ".tar");
  git("archive", "--output", archive, sha);
  run("tar", ["-xf", archive, "-C", checkout]);
  fs.unlinkSync(archive);
  if (process.env.BREW_VISUAL_NODE_MODULES) {
    // Reuse a prepared installation only if the lockfile is identical.
    assert.deepEqual(
      fs.readFileSync(path.join(checkout, "package-lock.json")),
      fs.readFileSync("package-lock.json"),
    );
    // npm workspaces are live links. Never substitute a different revision of a library.
    assert.equal(git("diff", "--name-only", sha, "--", "frontend/libs"), "");
    fs.symlinkSync(
      path.resolve(process.env.BREW_VISUAL_NODE_MODULES),
      path.join(checkout, "node_modules"),
    );
  } else {
    run("npm", ["ci", "--ignore-scripts"], checkout);
  }
  run(
    "npm",
    [
      "exec",
      "--no",
      "--",
      "vite",
      "build",
      "--logLevel",
      "warn",
      "--config",
      "frontend/vite.config.ts",
    ],
    checkout,
  );
  return path.join(checkout, "dist/card");
}

async function serve(card, servers) {
  const frontend = process.env.BREW_HA_FRONTEND;
  assert.ok(frontend, "Set BREW_HA_FRONTEND to the installed hass_frontend directory");
  const child = spawn(
    "python",
    [
      path.join(__dirname, "../action-menus/serve.py"),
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

module.exports = { build, serve };
