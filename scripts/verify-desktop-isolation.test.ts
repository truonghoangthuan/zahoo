import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyDesktopDist } from "./verify-desktop-isolation.mjs";

const tempDirs: string[] = [];

function makeTempDist(): string {
  const dir = mkdtempSync(join(tmpdir(), "zahoo-dist-test-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "assets"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("verifyDesktopDist", () => {
  it("passes on a clean desktop dist directory", () => {
    const dir = makeTempDist();
    writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>Zahoo</body></html>");
    writeFileSync(join(dir, "assets", "app.js"), "console.log('desktop-only');");
    writeFileSync(join(dir, "assets", "app.css"), "body { color: white; }");

    const result = verifyDesktopDist(dir);
    expect(result).toEqual({ ok: true, violations: [] });
  });

  it("reports offending file and forbidden pattern across scanned extensions", () => {
    const forbiddenCases = [
      { file: "assets/chunk.js", token: "src-pwa" },
      { file: "assets/crypto.js", token: "zahoo-crypto-wasm" },
      { file: "assets/crypto.wasm", token: "zahoo_crypto_wasm" },
      { file: "assets/vault.js", token: "zahoo-pwa-vault" },
      { file: "index.html", token: "https://example.supabase.co" },
      { file: "assets/style.css", token: "VITE_SUPABASE_URL" },
    ];

    for (const { file, token } of forbiddenCases) {
      const dir = makeTempDist();
      writeFileSync(join(dir, file), `/* ${token} */`);
      const result = verifyDesktopDist(dir);
      expect(result.ok).toBe(false);
      expect(result.violations.length).toBeGreaterThan(0);
      expect(result.violations.some((v: string) => v.includes(file.replace("/", "\\")) || v.includes(file))).toBe(true);
      expect(result.violations.some((v: string) => v.includes(token === "https://example.supabase.co" ? "supabase.co" : token))).toBe(true);
    }
  });
});
