const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { test } = require("node:test");
const { launch, pixels } = require("./index.cjs");

test("exact RGBA metadata and diff across PNG encodings, alpha and dimensions", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.route("http://127.0.0.1/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>Pixels</title>" }),
    );
    await page.goto("http://127.0.0.1/");
    async function encode(width, bytes) {
      const png = await page.evaluate(
        ({ width, bytes }) => {
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = 1;
          const ctx = canvas.getContext("2d");
          ctx.putImageData(new ImageData(Uint8ClampedArray.from(bytes), width, 1), 0, 0);
          return canvas.toDataURL().split(",")[1];
        },
        { width, bytes },
      );
      return Buffer.from(png, "base64");
    }
    const color = [255, 0, 0, 255];
    const left = await encode(2, [...color, ...color]);
    const frame = (width, bytes) => ({
      width,
      height: 1,
      rgba256: createHash("sha256").update(Buffer.from(bytes)).digest("hex"),
    });
    const first = frame(2, [...color, ...color]);
    const equal = { frames: [first, first], total: 0 };
    assert.deepEqual(await pixels(page, left), { frames: [first] });
    assert.deepEqual(await pixels(page, left, Buffer.from(left)), equal);
    // Insert a valid tEXt chunk immediately before IEND without touching the image data.
    const text = Buffer.from("000000037445587458005946f89500", "hex");
    const reencoded = Buffer.concat([left.subarray(0, -12), text, left.subarray(-12)]);
    assert.ok(!left.equals(reencoded));
    assert.deepEqual(await pixels(page, left, reencoded), equal);

    async function check(right, expected, total, mask, geometry = false) {
      const actual = await pixels(page, left, right, geometry);
      assert.deepEqual(
        { frames: actual.frames, total: actual.total },
        {
          frames: [first, expected],
          total,
        },
      );
      const decoded = await page.evaluate(async (png) => {
        const image = new Image();
        image.src = "data:image/png;base64," + png;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        return Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
      }, actual.png);
      assert.deepEqual(decoded, mask);
    }
    const clear = [0, 0, 0, 0];
    const changed = [255, 0, 86, 255];
    await check(left, first, 0, [...clear, ...clear], true);
    const delta = [0, 255, 0, 255, 255, 0, 0, 128];
    await check(await encode(2, delta), frame(2, delta), 2, [...changed, ...changed]);
    await check(await encode(1, color), frame(1, color), 1, [...clear, ...changed]);
    await check(
      await encode(3, [...color, ...color, ...clear]),
      frame(3, [...color, ...color, ...clear]),
      0,
      [...clear, ...clear, ...clear],
    );
  } finally {
    await browser.close();
  }
});
