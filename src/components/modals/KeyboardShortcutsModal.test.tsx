import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { KeyboardShortcutsModal } from "./KeyboardShortcutsModal";

describe("KeyboardShortcutsModal", () => {
  it("renders accessible dialog semantics and close button attributes", () => {
    const html = renderToStaticMarkup(<KeyboardShortcutsModal onClose={() => {}} />);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    const labelledBy = html.match(/aria-labelledby="([^"]+)"/)?.[1];
    expect(labelledBy).toBeDefined();
    expect(html).toContain(`<h2 id="${labelledBy}"`);
    expect(html).toContain('aria-label="Close keyboard shortcuts"');
    expect(html).toContain("fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-50");
    expect(html).toContain("bg-black/60 backdrop-blur-xs");
    expect(html).toContain("animate-scale-in");
  });
});
