import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT_COLOR,
  applyAccentColor,
  loadAccentColorPreference,
  saveAccentColorPreference,
} from "./preferences";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe("accent color preferences", () => {
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;

  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = createMemoryStorage();
  });

  afterEach(() => {
    if (prevStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  });

  it("defaults to green and ignores unknown/corrupted localStorage values", () => {
    expect(loadAccentColorPreference()).toBe(DEFAULT_ACCENT_COLOR);
    localStorage.setItem("bloop:accent-color", "neon-invalid");
    expect(loadAccentColorPreference()).toBe("green");
  });

  it("round-trips every curated accent preset", () => {
    for (const preset of ACCENT_PRESETS) {
      saveAccentColorPreference(preset.id);
      expect(loadAccentColorPreference()).toBe(preset.id);
    }
    expect(ACCENT_PRESETS.map((p) => p.id)).toEqual([
      "green",
      "blue",
      "purple",
      "rose",
      "amber",
      "cyan",
    ]);
  });

  it("sets data-accent for non-default colors and removes it for green", () => {
    const attrs = new Map<string, string>();
    const fakeRoot = {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
    } as unknown as HTMLElement;

    applyAccentColor("purple", fakeRoot);
    expect(attrs.get("data-accent")).toBe("purple");

    applyAccentColor("green", fakeRoot);
    expect(attrs.has("data-accent")).toBe(false);
  });
});
