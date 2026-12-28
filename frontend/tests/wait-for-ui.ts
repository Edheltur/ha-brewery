import { vi } from "vitest";

// Poll reactive UI updates promptly without shortening the assertion deadline.
export const waitForUi: typeof vi.waitFor = (callback, options) =>
  vi.waitFor(callback, {
    interval: 10,
    ...(typeof options === "number" ? { timeout: options } : options),
  });
