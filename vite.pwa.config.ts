import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { defineConfig, type Plugin } from "vite";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const pkg = JSON.parse(
  readFileSync(resolve(rootDir, "package.json"), "utf8")
) as { version: string };

function resolveSupabaseOrigins(rawUrl: string | undefined): {
  httpOrigin: string;
  wsOrigin: string;
} {
  if (!rawUrl || !rawUrl.trim()) {
    return { httpOrigin: "", wsOrigin: "" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid VITE_SUPABASE_URL: ${rawUrl}`);
  }
  const isLocalhost =
    parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocalhost)) {
    throw new Error(
      `VITE_SUPABASE_URL must use https:// (or http://localhost for dev), got: ${parsed.protocol}//${parsed.host}`
    );
  }
  const httpOrigin = parsed.origin;
  const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  const wsOrigin = `${wsProtocol}//${parsed.host}`;
  return { httpOrigin, wsOrigin };
}

const desktopClientPath = resolve(rootDir, "src/lib/client.ts").replace(/\\/g, "/");
const desktopClientBase = resolve(rootDir, "src/lib/client").replace(/\\/g, "/");
const pwaClientPath = resolve(rootDir, "src-pwa/pwa-client.ts");
const e2ePwaMockClientPath = resolve(rootDir, "e2e/mocks/pwa-client-mock.ts");

function pwaClientAliasPlugin(): Plugin {
  const activeClientPath =
    process.env.E2E_PWA_MOCK === "1" ? e2ePwaMockClientPath : pwaClientPath;
  return {
    name: "zahoo-pwa-client-alias",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || source === activeClientPath) return null;
      const resolved = await this.resolve(source, importer, {
        ...options,
        skipSelf: true,
      });
      if (!resolved) return null;
      const cleanId = resolved.id.split("?")[0]!.replace(/\\/g, "/");
      if (cleanId === desktopClientPath || cleanId === desktopClientBase || cleanId === `${desktopClientBase}.tsx`) {
        return activeClientPath;
      }
      return null;
    },
  };
}

function pwaAssetsPlugin(): Plugin {
  const outDir = resolve(rootDir, "dist-pwa");
  return {
    name: "zahoo-pwa-assets",
    apply: "build",
    async closeBundle() {
      // 1. Copy public/theme-init.js (zero inline scripts under strict CSP).
      const themeInitSrc = resolve(rootDir, "public/theme-init.js");
      if (existsSync(themeInitSrc)) {
        copyFileSync(themeInitSrc, resolve(outDir, "theme-init.js"));
      }

      // 2. Substitute Supabase origins into _headers.
      const headersPath = resolve(outDir, "_headers");
      if (existsSync(headersPath)) {
        const { httpOrigin, wsOrigin } = resolveSupabaseOrigins(
          process.env.VITE_SUPABASE_URL
        );
        const raw = readFileSync(headersPath, "utf8");
        const replaced = raw
          .replace("__SUPABASE_HTTP_ORIGIN__", httpOrigin)
          .replace("__SUPABASE_WS_ORIGIN__", wsOrigin)
          .replace(/\s+;/g, ";")
          .replace(/connect-src 'self'\s+;/g, "connect-src 'self';");
        writeFileSync(headersPath, replaced, "utf8");
      }

      // 3. Compile Service Worker to dist-pwa/sw.js.
      await esbuild({
        entryPoints: [resolve(rootDir, "src-pwa/sw.ts")],
        bundle: true,
        format: "iife",
        target: "es2022",
        outfile: resolve(outDir, "sw.js"),
        define: {
          __APP_VERSION__: JSON.stringify(pkg.version),
        },
        minify: true,
      });
    },
  };
}

export default defineConfig({
  root: resolve(rootDir, "src-pwa"),
  publicDir: resolve(rootDir, "src-pwa/public"),
  plugins: [pwaClientAliasPlugin(), react(), tailwindcss(), pwaAssetsPlugin()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: resolve(rootDir, "dist-pwa"),
    emptyOutDir: true,
    target: "es2022",
  },
  server: {
    port: 1421,
    strictPort: true,
  },
});
