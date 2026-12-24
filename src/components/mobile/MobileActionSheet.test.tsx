import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ContextMenuItem } from "../common/ContextMenu";
import {
  handleActionSheetItemSelect,
  handleActionSheetReactionSelect,
  MobileActionSheet,
} from "./MobileActionSheet";

function makeItems(overrides?: Partial<Record<string, () => void>>): ContextMenuItem[] {
  return [
    { id: "reply", label: "Reply", onSelect: overrides?.reply ?? vi.fn() },
    { id: "copy", label: "Copy text", onSelect: overrides?.copy ?? vi.fn() },
    {
      id: "remove",
      label: "Remove message",
      danger: true,
      onSelect: overrides?.remove ?? vi.fn(),
    },
  ];
}

describe("MobileActionSheet", () => {
  it("renders nothing when closed", () => {
    const html = renderToStaticMarkup(
      <MobileActionSheet
        open={false}
        quickReactionEmojis={["👍", "❤️", "😂"]}
        onSelectReaction={vi.fn()}
        items={makeItems()}
        onClose={vi.fn()}
      />
    );
    expect(html).toBe("");
  });

  it("renders modal dialog with pb-safe, quick reaction buttons (>= 44x44px), + trigger, and min-h-11 action rows", () => {
    const html = renderToStaticMarkup(
      <MobileActionSheet
        open
        quickReactionEmojis={["👍", "❤️", "😂"]}
        onSelectReaction={vi.fn()}
        onOpenMoreEmojis={vi.fn()}
        items={makeItems()}
        onClose={vi.fn()}
      />
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("pb-safe");
    expect(html).toContain('aria-label="React with 👍"');
    expect(html).toContain('aria-label="React with ❤️"');
    expect(html).toContain('aria-label="React with 😂"');
    expect(html).toContain('aria-label="More reactions"');
    expect(html).toContain("min-h-11 min-w-11");
    expect(html).toContain("Reply");
    expect(html).toContain("Copy text");
    expect(html).toContain("Remove message");
    expect(html).toContain("min-h-11 w-full");
    expect(html).toContain("data-testid=\"mobile-action-sheet-backdrop\"");
  });

  it("hides reaction row when onSelectReaction is omitted", () => {
    const html = renderToStaticMarkup(
      <MobileActionSheet
        open
        quickReactionEmojis={["👍"]}
        items={makeItems()}
        onClose={vi.fn()}
      />
    );

    expect(html).not.toContain('aria-label="React with 👍"');
    expect(html).not.toContain('aria-label="More reactions"');
    expect(html).toContain("Reply");
  });

  it("invokes onSelectReaction and closes the sheet when a reaction is selected", () => {
    const onSelectReaction = vi.fn();
    const onClose = vi.fn();
    handleActionSheetReactionSelect("❤️", onSelectReaction, onClose);
    expect(onSelectReaction).toHaveBeenCalledWith("❤️");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("invokes item onSelect and closes when an action row is selected (ignoring disabled items)", () => {
    const onReply = vi.fn();
    const onDisabled = vi.fn();
    const onClose = vi.fn();

    handleActionSheetItemSelect({ id: "reply", label: "Reply", onSelect: onReply }, onClose);
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    handleActionSheetItemSelect(
      { id: "pin", label: "Pin", disabled: true, onSelect: onDisabled },
      onClose
    );
    expect(onDisabled).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
