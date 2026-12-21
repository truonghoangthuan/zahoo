import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReleaseNotes } from "../../lib/changelog";
import { WhatsNewModal } from "./WhatsNewModal";

const SAMPLE_NOTES: ReleaseNotes = {
  version: "1.3.0",
  date: "2026-12-19",
  newItems: [
    { topic: "Accent Color", text: "Choose from 6 curated accent colors." },
  ],
  improvements: [
    { topic: "Lock Screen", text: "Follows your selected accent color." },
  ],
  fixes: [
    { topic: "Popover", text: "Closes cleanly on Escape." },
  ],
};

describe("WhatsNewModal", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("react");
    vi.doUnmock("../../hooks/useDialogFocusAndEscape");
  });

  it("renders version header, non-empty sections, and bold topic labels", () => {
    const html = renderToStaticMarkup(
      <WhatsNewModal notes={SAMPLE_NOTES} onClose={() => {}} />
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("v1.3.0");
    expect(html).toContain("✨ New");
    expect(html).toContain("💎 Improvements");
    expect(html).toContain("🐞 Fixes");
    expect(html).toContain("Accent Color:");
    expect(html).toContain("Choose from 6 curated accent colors.");
    expect(html).toContain("Got it");
  });

  it("omits sections with zero items", () => {
    const notesWithoutImprovements: ReleaseNotes = {
      ...SAMPLE_NOTES,
      improvements: [],
    };
    const html = renderToStaticMarkup(
      <WhatsNewModal notes={notesWithoutImprovements} onClose={() => {}} />
    );
    expect(html).toContain("✨ New");
    expect(html).not.toContain("💎 Improvements");
    expect(html).toContain("🐞 Fixes");
  });

  it("wires useDialogFocusAndEscape and calls onClose from Got it, Close button, and backdrop", async () => {
    const useDialogFocusAndEscape = vi.fn();
    vi.resetModules();
    vi.doMock("react", async () => {
      const actual = await vi.importActual<typeof import("react")>("react");
      return {
        ...actual,
        useId: () => "whats-new-title",
        useRef: <T,>(init: T) => ({ current: init }),
      };
    });
    vi.doMock("../../hooks/useDialogFocusAndEscape", () => ({
      useDialogFocusAndEscape,
    }));

    const { WhatsNewModal: MockedModal } = await import("./WhatsNewModal");
    const onClose = vi.fn();
    const tree = MockedModal({ notes: SAMPLE_NOTES, onClose });

    expect(useDialogFocusAndEscape).toHaveBeenCalledTimes(1);
    expect(useDialogFocusAndEscape.mock.calls[0][1]).toEqual({ onEscape: onClose });

    const buttons: Array<{ props: Record<string, unknown> }> = [];
    let backdrop: { props: Record<string, unknown> } | undefined;
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (!node || typeof node !== "object") return;
      const el = node as { type?: unknown; props?: Record<string, unknown> };
      const props = el.props;
      if (!props) return;
      if (!backdrop && el.type === "div" && typeof props.onClick === "function") {
        backdrop = { props };
      }
      if (el.type === "button") {
        buttons.push({ props });
      }
      walk(props.children);
    };
    walk(tree);

    const closeBtn = buttons.find((b) => b.props["aria-label"] === "Close what's new");
    const gotItBtn = buttons.find((b) => b.props.children === "Got it");
    expect(closeBtn).toBeDefined();
    expect(gotItBtn).toBeDefined();
    expect(backdrop).toBeDefined();

    (gotItBtn!.props.onClick as () => void)();
    (closeBtn!.props.onClick as () => void)();
    (backdrop!.props.onClick as () => void)();
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});
