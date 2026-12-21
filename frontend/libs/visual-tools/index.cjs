const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

function build(sha, work, config, destination) {
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(git("rev-parse", sha + "^{commit}").trim(), sha);
  const checkout = path.join(work, sha);
  fs.mkdirSync(checkout);
  const archive = path.join(work, sha + ".tar");
  git("archive", "--output", archive, sha);
  run("tar", ["-xf", archive, "-C", checkout]);
  fs.unlinkSync(archive);
  if (process.env.BREW_VISUAL_NODE_MODULES) {
    // Check the actual installation's worktree, which can differ from the runner.
    const modules = fs.realpathSync(process.env.BREW_VISUAL_NODE_MODULES);
    const root = path.dirname(modules);
    assert.deepEqual(
      fs.readFileSync(path.join(checkout, "package-lock.json")),
      fs.readFileSync(path.join(root, "package-lock.json")),
    );
    // npm workspaces are live links. Never substitute a different revision of a library.
    assert.equal(git("-C", root, "diff", "--name-only", sha, "--", "frontend/libs"), "");
    fs.symlinkSync(modules, path.join(checkout, "node_modules"));
  } else {
    run("npm", ["ci", "--ignore-scripts"], checkout);
  }
  run(
    "npm",
    ["exec", "--no", "--", "vite", "build", "--logLevel", "warn", "--config", config],
    checkout,
  );
  return path.join(checkout, destination);
}

async function pixels(page, before, after, geometryChanged = false) {
  const equal = after?.equals(before) ?? false;
  return page.evaluate(
    async ({ before, after, equal, geometryChanged }) => {
      async function decode(data) {
        const image = new Image();
        image.src = "data:image/png;base64," + data;
        await image.decode();
        return image;
      }
      const left = await decode(before);
      const right = after ? await decode(after) : left;
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(left.width, right.width);
      canvas.height = Math.max(left.height, right.height);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const data = (image) => {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      };
      const a = data(left);
      async function describe(image, frame) {
        const { width, height } = image;
        const raw =
          width === canvas.width && height === canvas.height
            ? frame
            : ctx.getImageData(0, 0, width, height);
        const digest = await crypto.subtle.digest("SHA-256", raw.data);
        return { width, height, rgba256: new Uint8Array(digest).toHex() };
      }
      const first = await describe(left, a);
      if (!after && !equal) return { frames: [first] };

      let frames = [first, first];
      let total = 0;
      let mask;
      if (!equal) {
        const b = data(right);
        frames = [first, await describe(right, b)];
        const leftWords = new Uint32Array(a.data.buffer, a.data.byteOffset, a.data.length / 4);
        const rightWords = new Uint32Array(b.data.buffer, b.data.byteOffset, b.data.length / 4);
        let difference = 0;
        while (difference < leftWords.length && leftWords[difference] === rightWords[difference])
          difference++;
        if (difference < leftWords.length) {
          mask = ctx.createImageData(canvas.width, canvas.height);
          const words = new Uint32Array(
            mask.data.buffer,
            mask.data.byteOffset,
            mask.data.length / 4,
          );
          const [changed] = new Uint32Array(Uint8Array.of(255, 0, 86, 255).buffer);
          for (let index = difference; index < words.length; index++) {
            if (leftWords[index] !== rightWords[index]) {
              words[index] = changed;
              total++;
            }
          }
        }
      }
      if (!mask && !geometryChanged && left.width === right.width && left.height === right.height)
        return { frames, total };
      ctx.putImageData(mask ?? ctx.createImageData(canvas.width, canvas.height), 0, 0);
      return { frames, total, png: canvas.toDataURL().split(",")[1] };
    },
    {
      before: before.toString("base64"),
      after: equal ? undefined : after?.toString("base64"),
      equal,
      geometryChanged,
    },
  );
}

function launch(args = ["--disable-gpu", "--disable-lcd-text"]) {
  const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");
  return chromium.launch({
    executablePath: process.env.BREW_CHROMIUM,
    args,
  });
}
module.exports = { git, build, launch, pixels };
