import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SCANNED_EXTENSIONS = new Set([".js", ".html", ".css", ".wasm"]);

const FORBIDDEN_TOKENS = [
  "src-pwa",
  "zahoo-crypto-wasm",
  "zahoo_crypto_wasm",
  "zahoo-pwa-vault",
  "supabase.co",
  "VITE_SUPABASE_URL",
];

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      collectFiles(fullPath, out);
    } else if (SCANNED_EXTENSIONS.has(extname(entry).toLowerCase())) {
      out.push(fullPath);
    }
  }
  return out;
}

export function verifyDesktopDist(distDir) {
  const root = resolve(distDir);
  const violations = [];

  for (const filePath of collectFiles(root)) {
    const content = readFileSync(filePath, "utf8");
    const relPath = relative(root, filePath).replace(/\\/g, "/");
    for (const token of FORBIDDEN_TOKENS) {
      if (content.includes(token)) {
        violations.push(`${relPath}: contains forbidden token "${token}"`);
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const targetDir = process.argv[2] ?? resolve("dist");
  const result = verifyDesktopDist(targetDir);
  if (!result.ok) {
    console.error("Desktop isolation check failed:");
    for (const violation of result.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }
  console.log(`Desktop isolation check passed for ${targetDir}`);
}
