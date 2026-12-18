import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT_COLOR,
  applyAccentColor,
  capturePriorInstallState,
  hadPriorInstallState,
  loadAccentColorPreference,
  loadLastSeenVersion,
  markInitialInstallSeenIfFresh,
  saveAccentColorPreference,
  saveLastSeenVersion,
  shouldAutoShowWhatsNew,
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

describe("post-update What's New version trigger", () => {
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

  it("round-trips last seen version and detects prior install state", () => {
    expect(loadLastSeenVersion()).toBeNull();
    expect(capturePriorInstallState()).toBe(false);
    expect(hadPriorInstallState()).toBe(false);

    localStorage.setItem("bloop:dark-mode", "dark");
    expect(capturePriorInstallState()).toBe(true);
    expect(hadPriorInstallState()).toBe(true);

    saveLastSeenVersion("1.3.0");
    expect(loadLastSeenVersion()).toBe("1.3.0");
  });

  it("evaluates shouldAutoShowWhatsNew for fresh install, pre-1.3.0 upgrade, normal upgrade, same version, and missing notes", () => {
    expect(
      shouldAutoShowWhatsNew({
        currentVersion: "1.3.0",
        lastSeenVersion: null,
        hadPriorInstall: false,
        hasReleaseNotes: true,
      })
    ).toBe(false);

    expect(
      shouldAutoShowWhatsNew({
        currentVersion: "1.3.0",
        lastSeenVersion: null,
        hadPriorInstall: true,
        hasReleaseNotes: true,
      })
    ).toBe(true);

    expect(
      shouldAutoShowWhatsNew({
        currentVersion: "1.3.0",
        lastSeenVersion: "1.2.0",
        hadPriorInstall: true,
        hasReleaseNotes: true,
      })
    ).toBe(true);

    expect(
      shouldAutoShowWhatsNew({
        currentVersion: "1.3.0",
        lastSeenVersion: "1.3.0",
        hadPriorInstall: true,
        hasReleaseNotes: true,
      })
    ).toBe(false);

    expect(
      shouldAutoShowWhatsNew({
        currentVersion: "1.3.0",
        lastSeenVersion: "1.2.0",
        hadPriorInstall: true,
        hasReleaseNotes: false,
      })
    ).toBe(false);
  });

  it("persists current version on fresh install before first sign-in so restarts do not trigger What's New", () => {
    capturePriorInstallState();
    markInitialInstallSeenIfFresh("1.3.0");
    expect(loadLastSeenVersion()).toBe("1.3.0");

    localStorage.clear();
    localStorage.setItem("bloop:dark-mode", "dark");
    capturePriorInstallState();
    markInitialInstallSeenIfFresh("1.3.0");
    expect(loadLastSeenVersion()).toBeNull();
  });
});
