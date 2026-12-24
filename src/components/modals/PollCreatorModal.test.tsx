import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PollCreatorModal, validatePollDraft } from "./PollCreatorModal";

describe("PollCreatorModal", () => {
  it("validates question (1-200 chars) and options (2-6 items, 1-80 chars each)", () => {
    expect(validatePollDraft("   ", ["A", "B"]).ok).toBe(false);
    expect(validatePollDraft("q".repeat(201), ["A", "B"]).ok).toBe(false);
    expect(validatePollDraft("Lunch?", ["Only one"]).ok).toBe(false);
    expect(
      validatePollDraft(
        "Lunch?",
        Array.from({ length: 7 }, (_, i) => `Opt ${i}`)
      ).ok
    ).toBe(false);
    expect(validatePollDraft("Lunch?", ["Tacos", "   "]).ok).toBe(false);
    expect(validatePollDraft("Lunch?", ["Tacos", "x".repeat(81)]).ok).toBe(false);
    expect(validatePollDraft("  Lunch?  ", ["  Tacos ", " Sushi "])).toEqual({
      ok: true,
      question: "Lunch?",
      options: ["Tacos", "Sushi"],
    });
  });

  it("renders question input, two initial options, multiple-choice switch, and disabled submit when empty", () => {
    const html = renderToStaticMarkup(
      <PollCreatorModal onCreate={async () => {}} onClose={() => {}} />
    );
    expect(html).toContain("Create Group Poll");
    expect(html).toContain('aria-label="Option 1"');
    expect(html).toContain('aria-label="Option 2"');
    expect(html).toContain('aria-label="Allow multiple choices"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain("ui-switch-thumb");
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
    expect(html).toContain("fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-50");
    expect(html).toContain("bg-black/60 backdrop-blur-xs");
  });
});
