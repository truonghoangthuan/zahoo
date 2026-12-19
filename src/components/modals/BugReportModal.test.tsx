import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BugReportModal } from "./BugReportModal";

function setupHookHarness() {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let cursor = 0;

  vi.resetModules();
  (globalThis as Record<string, unknown>).__APP_VERSION__ = "1.3.0";
  vi.doMock("react", async () => {
    const actual = await vi.importActual<typeof import("react")>("react");
    return {
      ...actual,
      useId: () => "bug-report-title",
      useRef: <T,>(init: T) => {
        const idx = cursor++;
        if (!(idx in refs)) refs[idx] = { current: init };
        return refs[idx] as { current: T };
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = cursor++;
        if (!(idx in states)) {
          states[idx] = typeof init === "function" ? (init as () => T)() : init;
        }
        return [
          states[idx] as T,
          (next: T | ((prev: T) => T)) => {
            states[idx] =
              typeof next === "function" ? (next as (p: T) => T)(states[idx] as T) : next;
          },
        ] as const;
      },
    };
  });
  vi.doMock("../../hooks/useDialogFocusAndEscape", () => ({
    useDialogFocusAndEscape: vi.fn(),
  }));

  return {
    resetCursor: () => {
      cursor = 0;
    },
  };
}

function walk(
  node: unknown,
  visit: (el: { type: unknown; props: Record<string, unknown> }) => void
): void {
  if (Array.isArray(node)) {
    node.forEach((c) => walk(c, visit));
    return;
  }
  if (!node || typeof node !== "object") return;
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  if (el.props) {
    visit({ type: el.type, props: el.props });
    walk(el.props.children, visit);
  }
}

describe("BugReportModal", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("react");
    vi.doUnmock("../../hooks/useDialogFocusAndEscape");
  });

  it("displays read-only diagnostics notice stating no messages, keys, or passwords are sent", () => {
    (globalThis as Record<string, unknown>).__APP_VERSION__ = "1.3.0";
    const html = renderToStaticMarkup(
      <BugReportModal onSubmit={async () => {}} onClose={() => {}} />
    );
    expect(html).toContain("No messages, keys, or passwords are sent");
    expect(html).toContain("Zahoo v1.3.0");
  });

  it("rejects too-short or whitespace-only title/description without invoking onSubmit", async () => {
    const harness = setupHookHarness();
    const { BugReportModal: Modal } = await import("./BugReportModal");
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const render = () => {
      harness.resetCursor();
      return Modal({ onSubmit, onClose: () => {} });
    };

    const getControls = (tree: unknown) => {
      let titleInput: { props: Record<string, unknown> } | undefined;
      let descInput: { props: Record<string, unknown> } | undefined;
      let form: { props: Record<string, unknown> } | undefined;
      let alert: string | undefined;
      walk(tree, (el) => {
        if (el.type === "input") titleInput = el;
        if (el.type === "textarea") descInput = el;
        if (el.type === "form") form = el;
        if (el.props.role === "alert") alert = String(el.props.children);
      });
      return { titleInput, descInput, form, alert };
    };

    let tree = render();
    let controls = getControls(tree);
    (controls.titleInput!.props.onChange as (e: unknown) => void)({
      target: { value: "   ab   " },
    });
    (controls.descInput!.props.onChange as (e: unknown) => void)({
      target: { value: "   short   " },
    });
    tree = render();
    controls = getControls(tree);
    await (controls.form!.props.onSubmit as (e: unknown) => Promise<void>)({
      preventDefault: () => {},
    });
    tree = render();
    controls = getControls(tree);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(controls.alert).toBeDefined();
  });

  it("submits trimmed values and transitions to confirmation view with Done button", async () => {
    const harness = setupHookHarness();
    const { BugReportModal: Modal } = await import("./BugReportModal");
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const render = () => {
      harness.resetCursor();
      return Modal({ onSubmit, onClose });
    };

    let tree = render();
    let titleInput: { props: Record<string, unknown> } | undefined;
    let descInput: { props: Record<string, unknown> } | undefined;
    let form: { props: Record<string, unknown> } | undefined;
    walk(tree, (el) => {
      if (el.type === "input") titleInput = el;
      if (el.type === "textarea") descInput = el;
      if (el.type === "form") form = el;
    });

    (titleInput!.props.onChange as (e: unknown) => void)({
      target: { value: "  Crash on startup  " },
    });
    (descInput!.props.onChange as (e: unknown) => void)({
      target: { value: "  App closes immediately after unlock.  " },
    });
    tree = render();
    walk(tree, (el) => {
      if (el.type === "form") form = el;
    });
    await (controlsSubmit(form!));

    expect(onSubmit).toHaveBeenCalledWith(
      "Crash on startup",
      "App closes immediately after unlock."
    );

    tree = render();
    let doneBtn: { props: Record<string, unknown> } | undefined;
    let textContent = "";
    walk(tree, (el) => {
      if (typeof el.props.children === "string") textContent += el.props.children;
      if (el.type === "button" && el.props.children === "Done") doneBtn = el;
    });
    expect(textContent).toContain("Bug report submitted");
    expect(doneBtn).toBeDefined();
    (doneBtn!.props.onClick as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("preserves typed title and description when onSubmit rejects", async () => {
    const harness = setupHookHarness();
    const { BugReportModal: Modal } = await import("./BugReportModal");
    const onSubmit = vi.fn().mockRejectedValue(new Error("Rate limit exceeded"));
    const render = () => {
      harness.resetCursor();
      return Modal({ onSubmit, onClose: () => {} });
    };

    let tree = render();
    let titleInput: { props: Record<string, unknown> } | undefined;
    let descInput: { props: Record<string, unknown> } | undefined;
    let form: { props: Record<string, unknown> } | undefined;
    walk(tree, (el) => {
      if (el.type === "input") titleInput = el;
      if (el.type === "textarea") descInput = el;
      if (el.type === "form") form = el;
    });

    (titleInput!.props.onChange as (e: unknown) => void)({
      target: { value: "My typed title" },
    });
    (descInput!.props.onChange as (e: unknown) => void)({
      target: { value: "My detailed reproduction steps." },
    });
    tree = render();
    walk(tree, (el) => {
      if (el.type === "form") form = el;
    });
    await controlsSubmit(form!);

    tree = render();
    let alertText = "";
    walk(tree, (el) => {
      if (el.type === "input") titleInput = el;
      if (el.type === "textarea") descInput = el;
      if (el.props.role === "alert") alertText = String(el.props.children);
    });
    expect(alertText).toContain("Rate limit exceeded");
    expect(titleInput!.props.value).toBe("My typed title");
    expect(descInput!.props.value).toBe("My detailed reproduction steps.");
  });

  it("allows 120-character emoji titles without UTF-16 maxLength truncation", async () => {
    const harness = setupHookHarness();
    const { BugReportModal: Modal } = await import("./BugReportModal");
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const render = () => {
      harness.resetCursor();
      return Modal({ onSubmit, onClose: () => {} });
    };

    let tree = render();
    let titleInput: { props: Record<string, unknown> } | undefined;
    let descInput: { props: Record<string, unknown> } | undefined;
    let form: { props: Record<string, unknown> } | undefined;
    walk(tree, (el) => {
      if (el.type === "input") titleInput = el;
      if (el.type === "textarea") descInput = el;
      if (el.type === "form") form = el;
    });

    expect(titleInput!.props.maxLength).toBeUndefined();
    expect(descInput!.props.maxLength).toBeUndefined();

    const emojiTitle = "😀".repeat(120);
    (titleInput!.props.onChange as (e: unknown) => void)({
      target: { value: emojiTitle },
    });
    (descInput!.props.onChange as (e: unknown) => void)({
      target: { value: "Valid description with emoji 🎉." },
    });
    tree = render();
    walk(tree, (el) => {
      if (el.type === "form") form = el;
    });
    await controlsSubmit(form!);
    expect(onSubmit).toHaveBeenCalledWith(emojiTitle, "Valid description with emoji 🎉.");
  });

  it("blocks Escape, backdrop click, and close button while submission is in flight", async () => {
    const harness = setupHookHarness();
    const { useDialogFocusAndEscape } = await import(
      "../../hooks/useDialogFocusAndEscape"
    );
    const { BugReportModal: Modal } = await import("./BugReportModal");

    let resolveSubmit!: () => void;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        })
    );
    const onClose = vi.fn();
    const render = () => {
      harness.resetCursor();
      return Modal({ onSubmit, onClose });
    };

    let tree = render();
    let titleInput: { props: Record<string, unknown> } | undefined;
    let descInput: { props: Record<string, unknown> } | undefined;
    let form: { props: Record<string, unknown> } | undefined;
    walk(tree, (el) => {
      if (el.type === "input") titleInput = el;
      if (el.type === "textarea") descInput = el;
      if (el.type === "form") form = el;
    });

    (titleInput!.props.onChange as (e: unknown) => void)({
      target: { value: "Valid title" },
    });
    (descInput!.props.onChange as (e: unknown) => void)({
      target: { value: "Valid detailed description." },
    });
    tree = render();
    walk(tree, (el) => {
      if (el.type === "form") form = el;
    });

    const submitPromise = controlsSubmit(form!);
    tree = render();

    let closeBtn: { props: Record<string, unknown> } | undefined;
    const backdrop = tree as { props: Record<string, unknown> };
    walk(tree, (el) => {
      if (el.type === "button" && el.props["aria-label"] === "Close bug report") {
        closeBtn = el;
      }
    });

    expect(closeBtn!.props.disabled).toBe(true);
    (backdrop.props.onClick as () => void)();
    (closeBtn!.props.onClick as () => void)();
    const escapeCalls = (useDialogFocusAndEscape as ReturnType<typeof vi.fn>).mock.calls;
    const latestOpts = escapeCalls[escapeCalls.length - 1][1] as { onEscape: () => void };
    latestOpts.onEscape();
    expect(onClose).not.toHaveBeenCalled();

    resolveSubmit();
    await submitPromise;
  });
});

async function controlsSubmit(form: { props: Record<string, unknown> }) {
  await (form.props.onSubmit as (e: unknown) => Promise<void>)({
    preventDefault: () => {},
  });
}
