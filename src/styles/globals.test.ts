// @ts-expect-error -- node:fs types not included in browser tsconfig.json
import { readFileSync } from "node:fs";
// @ts-expect-error -- node:url types not included in browser tsconfig.json
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  fileURLToPath(new URL("./globals.css", import.meta.url)),
  "utf8"
);

describe("globals.css Batch 1 design-system contract", () => {
  it("defines --status-alert-hover (#B91C1C) and --status-offline (#64748B) in light and dark themes and wires danger hover", () => {
    expect(css.match(/--status-alert-hover:\s*#B91C1C;/gi)).toHaveLength(2);
    expect(css.match(/--status-offline:\s*#64748B;/gi)).toHaveLength(2);
    expect(css).toMatch(
      /\.ui-btn-danger:hover:not\(:disabled\)\s*\{\s*background-color:\s*var\(--status-alert-hover\);/
    );
  });

  it("applies default padding-inline and gap to text/icon buttons without widening square icon-only buttons", () => {
    expect(css).toMatch(
      /\.ui-btn-primary,\s*\.ui-btn-secondary,\s*\.ui-btn-ghost,\s*\.ui-btn-danger\s*\{[^}]*padding-inline:\s*0\.75rem;[^}]*gap:\s*0\.375rem;/s
    );
    const iconBtnBlock = css.match(/\.ui-icon-btn\s*\{[^}]*\}/)?.[0] ?? "";
    const iconBtnSmBlock = css.match(/\.ui-icon-btn-sm\s*\{[^}]*\}/)?.[0] ?? "";
    expect(iconBtnBlock).not.toContain("padding-inline");
    expect(iconBtnSmBlock).not.toContain("padding-inline");
  });

  it("restores pointer cursor on enabled interactive controls and styles native select options", () => {
    expect(css).toMatch(/button:not\(:disabled\)[^{]*\{\s*cursor:\s*pointer;\s*\}/s);
    expect(css).toMatch(
      /select\s+option\s*\{[^}]*background-color:\s*var\(--bg-surface-elevated\);[^}]*color:\s*var\(--text-primary\);/s
    );
  });

  it("replaces clipped double outline on .ui-input with smooth focus-ring box-shadow halo", () => {
    const focusVisibleOutline = css.match(/\.ui-input:focus-visible\s*\{[^}]*\}/)?.[0] ?? "";
    expect(focusVisibleOutline).not.toContain("outline: 2px solid");
    expect(css).toMatch(
      /\.ui-input:focus,\s*\.ui-input:focus-visible\s*\{[^}]*outline:\s*none;[^}]*border-color:\s*var\(--focus-ring\);[^}]*box-shadow:\s*0 0 0 3px color-mix\(in srgb,\s*var\(--focus-ring\)\s*22%,\s*transparent\);/s
    );
  });

  it("defines .ui-switch and .ui-switch-thumb without stripping checked thumb translateX under prefers-reduced-motion", () => {
    expect(css).toMatch(/\.ui-switch\[aria-checked="true"\]\s*\.ui-switch-thumb\s*\{[^}]*translateX\(1rem\)/s);
    const reducedMotion = css.split("@media (prefers-reduced-motion: reduce)")[1] ?? "";
    expect(reducedMotion).toContain(".ui-switch");
    expect(reducedMotion).not.toMatch(/\.ui-switch-thumb[^{]*\{[^}]*transform:\s*none/s);
  });

  it("enables class-based .dark variant for Tailwind v4 utilities", () => {
    expect(css).toMatch(/@import\s+"tailwindcss";\s*@custom-variant\s+dark\s+\(&:where\(\.dark,\s*\.dark\s+\*\)\);/);
  });

  it("scopes base cursor and select option rules inside @layer base so @layer utilities wins", () => {
    expect(css).toMatch(/@layer\s+base\s*\{[\s\S]*button:not\(:disabled\)[\s\S]*select\s+option[\s\S]*\}/);
  });

  it("defines Alabaster & Ink light theme tokens and Obsidian Stone dark theme tokens", () => {
    const lightBlock = css.match(/:root\s*\{[\s\S]*?\}/)?.[0] ?? "";
    expect(lightBlock).toContain("--bg-canvas: #F3F1EC;");
    expect(lightBlock).toContain("--bg-surface: #FFFFFF;");
    expect(lightBlock).toContain("--bg-bubble: #1A2E28;");
    expect(lightBlock).toContain("--accent-primary: #1A2E28;");
    expect(lightBlock).toContain("--seal-accent: #7A5C35;");
    expect(lightBlock).toContain("--status-warning-text: #A14705;");
    expect(lightBlock).toContain("--shadow-sheet:");

    const darkBlock = css.match(/\.dark\s*\{[\s\S]*?\}/)?.[0] ?? "";
    expect(darkBlock).toContain("--bg-canvas: #101211;");
    expect(darkBlock).toContain("--bg-surface: #161918;");
    expect(darkBlock).toContain("--bg-bubble: #1F3D34;");
    expect(darkBlock).toContain("--seal-accent: #D4B483;");
    expect(darkBlock).toContain("--shadow-sheet:");
  });

  it("uses Windows-native Segoe UI Variable font stack without unbundled Inter/Geist", () => {
    expect(css).toMatch(/font-family:\s*"Segoe UI Variable Text"/);
    expect(css).not.toContain('"Inter"');
    expect(css).not.toContain('"Geist"');
  });

  it("defines .ui-btn-sm in @layer components with 1.75rem min-height", () => {
    const componentsLayer = css.match(/@layer\s+components\s*\{[\s\S]*\}/)?.[0] ?? "";
    expect(componentsLayer).toMatch(/\.ui-btn-sm\s*\{[^}]*min-height:\s*1\.75rem;/s);
  });

  it("defines light and dark accent override blocks for all 5 non-default presets", () => {
    const requiredVars = [
      "--bg-bubble",
      "--accent-primary",
      "--accent-primary-hover",
      "--accent-text",
      "--focus-ring",
    ];
    for (const id of ["blue", "purple", "rose", "amber", "cyan"]) {
      const lightMatch = css.match(
        new RegExp(`html\\[data-accent="${id}"\\]\\s*\\{([\\s\\S]*?)\\}`)
      );
      const darkMatch = css.match(
        new RegExp(`html\\.dark\\[data-accent="${id}"\\]\\s*\\{([\\s\\S]*?)\\}`)
      );
      expect(lightMatch, `missing html[data-accent="${id}"]`).not.toBeNull();
      expect(darkMatch, `missing html.dark[data-accent="${id}"]`).not.toBeNull();
      for (const v of requiredVars) {
        expect(lightMatch![1]).toContain(v);
        expect(darkMatch![1]).toContain(v);
      }
    }
  });
});
