import { afterEach, describe, expect, it, vi } from "vitest";

describe("UserStatusDock popover lifecycle", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("react");
  });

  it("animates with animate-slide-up-fade, ignores trigger mousedown, and closes on outside mousedown and Escape", async () => {
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const effects: Array<{
      deps: unknown[] | undefined;
      fn?: () => void | (() => void);
      cleanup?: () => void;
    }> = [];
    let cursor = 0;
    const sameDeps = (a: unknown[] | undefined, b: unknown[] | undefined) =>
      Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

    vi.resetModules();
    vi.doMock("react", async () => {
      const actual = await vi.importActual<typeof import("react")>("react");
      return {
        ...actual,
        useState: <T,>(init: T | (() => T)) => {
          const idx = cursor++;
          if (!(idx in states)) states[idx] = typeof init === "function" ? (init as () => T)() : init;
          return [
            states[idx] as T,
            (next: T | ((prev: T) => T)) => {
              states[idx] = typeof next === "function" ? (next as (p: T) => T)(states[idx] as T) : next;
            },
          ] as const;
        },
        useRef: <T,>(init: T) => {
          const idx = cursor++;
          if (!(idx in refs)) refs[idx] = { current: init };
          return refs[idx] as { current: T };
        },
        useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
      };
    });

    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const winListeners = new Map<string, Array<(e?: unknown) => void>>();
    const docListeners = new Map<string, Array<(e?: unknown) => void>>();
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (ev: string, fn: (e?: unknown) => void) => {
        winListeners.set(ev, [...(winListeners.get(ev) ?? []), fn]);
      },
      removeEventListener: (ev: string, fn: (e?: unknown) => void) => {
        winListeners.set(ev, (winListeners.get(ev) ?? []).filter((f) => f !== fn));
      },
    };
    (globalThis as Record<string, unknown>).document = {
      addEventListener: (ev: string, fn: (e?: unknown) => void) => {
        docListeners.set(ev, [...(docListeners.get(ev) ?? []), fn]);
      },
      removeEventListener: (ev: string, fn: (e?: unknown) => void) => {
        docListeners.set(ev, (docListeners.get(ev) ?? []).filter((f) => f !== fn));
      },
    };

    const walk = (
      node: unknown,
      visit: (el: { type: unknown; props: Record<string, unknown> }) => void
    ): void => {
      if (Array.isArray(node)) {
        node.forEach((child) => walk(child, visit));
        return;
      }
      if (!node || typeof node !== "object") return;
      const el = node as { type?: unknown; props?: Record<string, unknown> };
      if (el.props) {
        visit({ type: el.type, props: el.props });
        walk(el.props.children, visit);
      }
    };
    const flushEffects = () => {
      for (const eff of effects) {
        if (eff?.fn) {
          const fn = eff.fn;
          eff.fn = undefined;
          eff.cleanup?.();
          eff.cleanup = fn() || undefined;
        }
      }
    };

    try {
      const { UserStatusDock } = await import("./UserStatusDock");
      const render = () => {
        cursor = 0;
        return UserStatusDock({
          user: {
            id: "u1",
            username: "alice",
            display_name: "Alice",
            avatar_url: null,
            identity_fingerprint: "fp1",
          },
          darkMode: true,
          onChangePresence: async () => {},
          onToggleDarkMode: () => {},
          onLockSession: () => {},
          onOpenShortcuts: () => {},
          onOpenProfile: () => {},
        });
      };

      const findDialogAndTrigger = (tree: unknown) => {
        let dialog: { props: Record<string, unknown> } | undefined;
        let trigger: { props: Record<string, unknown> } | undefined;
        walk(tree, (el) => {
          if (el.props.role === "dialog" && el.props["aria-label"] === "Availability status") {
            dialog = el;
          }
          if (el.type === "button" && el.props["aria-label"] === "Availability status") {
            trigger = el;
          }
        });
        return { dialog, trigger };
      };

      let tree = render();
      flushEffects();
      let { dialog, trigger } = findDialogAndTrigger(tree);
      expect(dialog).toBeUndefined();
      expect(trigger).toBeDefined();

      // Open via trigger click
      (trigger!.props.onClick as () => void)();
      tree = render();
      flushEffects();
      ({ dialog, trigger } = findDialogAndTrigger(tree));
      expect(dialog).toBeDefined();
      expect(String(dialog!.props.className)).toContain("animate-slide-up-fade");

      // Wire mock DOM nodes across ALL buttons in DOM order so a duplicate ref overwrites triggerRef.current
      const popoverNode = { contains: (n: unknown) => n === popoverNode };
      const triggerNode = { contains: (n: unknown) => n === triggerNode };
      const otherButtons: Array<{ contains: (n: unknown) => boolean }> = [];
      walk(tree, (el) => {
        if (el.type === "button" && el.props.ref) {
          if (el.props["aria-label"] === "Availability status") {
            (el.props.ref as { current: unknown }).current = triggerNode;
          } else {
            const otherNode = { contains: (n: unknown) => n === otherNode };
            otherButtons.push(otherNode);
            (el.props.ref as { current: unknown }).current = otherNode;
          }
        }
      });
      expect(otherButtons).toHaveLength(0);
      const outsideNode = { contains: () => false };
      (dialog!.props.ref as { current: unknown }).current = popoverNode;

      // Mousedown on trigger must NOT close statusOpen (avoids close-then-reopen race)
      (docListeners.get("mousedown") ?? []).forEach((fn) => fn({ target: triggerNode }));
      tree = render();
      flushEffects();
      expect(findDialogAndTrigger(tree).dialog).toBeDefined();

      // Subsequent trigger click closes cleanly
      (findDialogAndTrigger(tree).trigger!.props.onClick as () => void)();
      tree = render();
      flushEffects();
      expect(findDialogAndTrigger(tree).dialog).toBeUndefined();

      // Re-open and test outside mousedown closes
      (findDialogAndTrigger(tree).trigger!.props.onClick as () => void)();
      tree = render();
      flushEffects();
      expect(findDialogAndTrigger(tree).dialog).toBeDefined();
      const reopened = findDialogAndTrigger(tree);
      (reopened.dialog!.props.ref as { current: unknown }).current = popoverNode;
      (reopened.trigger!.props.ref as { current: unknown }).current = triggerNode;

      (docListeners.get("mousedown") ?? []).forEach((fn) => fn({ target: outsideNode }));
      tree = render();
      flushEffects();
      expect(findDialogAndTrigger(tree).dialog).toBeUndefined();

      // Re-open and test Escape closes
      (findDialogAndTrigger(tree).trigger!.props.onClick as () => void)();
      tree = render();
      flushEffects();
      expect(findDialogAndTrigger(tree).dialog).toBeDefined();

      (winListeners.get("keydown") ?? []).forEach((fn) =>
        fn({
          key: "Escape",
          defaultPrevented: false,
          isComposing: false,
          preventDefault: () => {},
          stopPropagation: () => {},
        })
      );
      tree = render();
      flushEffects();
      expect(findDialogAndTrigger(tree).dialog).toBeUndefined();
    } finally {
      effects.forEach((e) => e?.cleanup?.());
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
  }, 15000);

  it("wraps cleanly at narrow/zoomed widths with flex-wrap, basis-32, and ml-auto action cluster", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { UserStatusDock } = await import("./UserStatusDock");
    const html = renderToStaticMarkup(
      <UserStatusDock
        user={{
          id: "u1",
          username: "alice",
          display_name: "Alice",
          avatar_url: null,
          identity_fingerprint: "fp",
        }}
        darkMode={true}
        onToggleDarkMode={() => {}}
        onOpenProfile={() => {}}
        onOpenShortcuts={() => {}}
        onLockSession={() => {}}
      />
    );
    expect(html).toContain("flex-wrap");
    expect(html).toContain("basis-32");
    expect(html).toContain("ml-auto");
    expect(html).toContain('aria-label="Profile and settings"');
    expect(html).toContain('aria-label="Lock session"');
    expect(html).toContain('aria-label="Dark mode"');
    expect(html).toContain('aria-label="Keyboard shortcuts"');
    expect(html).not.toContain('aria-label="Phone Drop"');
    expect(html).not.toContain('aria-label="Open settings"');
  });
});

describe("UserStatusDock accent color picker", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("react");
  });

  it("opens 6-swatch accent popover, invokes onChangeAccentColor, coordinates with status popover, and closes on Escape/outside/blur", async () => {
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const effects: Array<{
      deps: unknown[] | undefined;
      fn?: () => void | (() => void);
      cleanup?: () => void;
    }> = [];
    let cursor = 0;
    const sameDeps = (a: unknown[] | undefined, b: unknown[] | undefined) =>
      Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

    vi.resetModules();
    vi.doMock("react", async () => {
      const actual = await vi.importActual<typeof import("react")>("react");
      return {
        ...actual,
        useState: <T,>(init: T | (() => T)) => {
          const idx = cursor++;
          if (!(idx in states)) states[idx] = typeof init === "function" ? (init as () => T)() : init;
          return [
            states[idx] as T,
            (next: T | ((prev: T) => T)) => {
              states[idx] = typeof next === "function" ? (next as (p: T) => T)(states[idx] as T) : next;
            },
          ] as const;
        },
        useRef: <T,>(init: T) => {
          const idx = cursor++;
          if (!(idx in refs)) refs[idx] = { current: init };
          return refs[idx] as { current: T };
        },
        useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
      };
    });

    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const winListeners = new Map<string, Array<(e?: unknown) => void>>();
    const docListeners = new Map<string, Array<(e?: unknown) => void>>();
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (ev: string, fn: (e?: unknown) => void) => {
        winListeners.set(ev, [...(winListeners.get(ev) ?? []), fn]);
      },
      removeEventListener: (ev: string, fn: (e?: unknown) => void) => {
        winListeners.set(ev, (winListeners.get(ev) ?? []).filter((f) => f !== fn));
      },
    };
    (globalThis as Record<string, unknown>).document = {
      addEventListener: (ev: string, fn: (e?: unknown) => void) => {
        docListeners.set(ev, [...(docListeners.get(ev) ?? []), fn]);
      },
      removeEventListener: (ev: string, fn: (e?: unknown) => void) => {
        docListeners.set(ev, (docListeners.get(ev) ?? []).filter((f) => f !== fn));
      },
    };

    const walk = (
      node: unknown,
      visit: (el: { type: unknown; props: Record<string, unknown> }) => void
    ): void => {
      if (Array.isArray(node)) {
        node.forEach((child) => walk(child, visit));
        return;
      }
      if (!node || typeof node !== "object") return;
      const el = node as { type?: unknown; props?: Record<string, unknown> };
      if (el.props) {
        visit({ type: el.type, props: el.props });
        walk(el.props.children, visit);
      }
    };
    const flushEffects = () => {
      for (const eff of effects) {
        if (eff?.fn) {
          const fn = eff.fn;
          eff.fn = undefined;
          eff.cleanup?.();
          eff.cleanup = fn() || undefined;
        }
      }
    };

    try {
      const { UserStatusDock } = await import("./UserStatusDock");
      const onChangeAccentColor = vi.fn();
      let currentAccent: "green" | "purple" = "green";
      const render = () => {
        cursor = 0;
        return UserStatusDock({
          user: {
            id: "u1",
            username: "alice",
            display_name: "Alice",
            avatar_url: null,
            identity_fingerprint: "fp1",
          },
          darkMode: true,
          accentColor: currentAccent,
          onChangeAccentColor: (next) => {
            currentAccent = next as "green" | "purple";
            onChangeAccentColor(next);
          },
          onChangePresence: async () => {},
          onToggleDarkMode: () => {},
          onLockSession: () => {},
          onOpenShortcuts: () => {},
          onOpenProfile: () => {},
        });
      };

      const findPopovers = (tree: unknown) => {
        let accentDialog: { props: Record<string, unknown> } | undefined;
        let accentTrigger: { props: Record<string, unknown> } | undefined;
        let statusDialog: { props: Record<string, unknown> } | undefined;
        let statusTrigger: { props: Record<string, unknown> } | undefined;
        const swatches: Array<{ props: Record<string, unknown> }> = [];
        walk(tree, (el) => {
          if (el.props.role === "dialog" && el.props["aria-label"] === "Accent color") {
            accentDialog = el;
          }
          if (el.type === "button" && el.props["aria-label"] === "Accent color") {
            accentTrigger = el;
          }
          if (el.props.role === "dialog" && el.props["aria-label"] === "Availability status") {
            statusDialog = el;
          }
          if (el.type === "button" && el.props["aria-label"] === "Availability status") {
            statusTrigger = el;
          }
          if (
            el.type === "button" &&
            typeof el.props["aria-pressed"] === "boolean" &&
            typeof el.props["aria-label"] === "string" &&
            ["Green", "Blue", "Purple", "Rose", "Amber", "Cyan"].includes(
              el.props["aria-label"] as string
            )
          ) {
            swatches.push(el);
          }
        });
        return { accentDialog, accentTrigger, statusDialog, statusTrigger, swatches };
      };

      let tree = render();
      flushEffects();
      let found = findPopovers(tree);
      expect(found.accentTrigger).toBeDefined();
      expect(found.accentTrigger!.props["aria-expanded"]).toBe(false);
      expect(found.accentDialog).toBeUndefined();

      // Open accent popover
      (found.accentTrigger!.props.onClick as () => void)();
      tree = render();
      flushEffects();
      found = findPopovers(tree);
      expect(found.accentTrigger!.props["aria-expanded"]).toBe(true);
      expect(found.accentDialog).toBeDefined();
      expect(found.swatches.map((s) => s.props["aria-label"])).toEqual([
        "Green",
        "Blue",
        "Purple",
        "Rose",
        "Amber",
        "Cyan",
      ]);
      expect(
        found.swatches.find((s) => s.props["aria-label"] === "Green")?.props["aria-pressed"]
      ).toBe(true);

      // Clicking Purple calls onChangeAccentColor("purple") and keeps popover open
      const purpleBtn = found.swatches.find((s) => s.props["aria-label"] === "Purple")!;
      (purpleBtn.props.onClick as () => void)();
      expect(onChangeAccentColor).toHaveBeenCalledWith("purple");
      tree = render();
      flushEffects();
      found = findPopovers(tree);
      expect(found.accentDialog).toBeDefined();

      // Opening status popover closes accent popover
      (found.statusTrigger!.props.onClick as () => void)();
      tree = render();
      flushEffects();
      found = findPopovers(tree);
      expect(found.statusDialog).toBeDefined();
      expect(found.accentDialog).toBeUndefined();

      // Opening accent popover closes status popover
      (found.accentTrigger!.props.onClick as () => void)();
      tree = render();
      flushEffects();
      found = findPopovers(tree);
      expect(found.accentDialog).toBeDefined();
      expect(found.statusDialog).toBeUndefined();

      // Escape closes accent popover
      (winListeners.get("keydown") ?? []).forEach((fn) =>
        fn({
          key: "Escape",
          defaultPrevented: false,
          isComposing: false,
          preventDefault: () => {},
          stopPropagation: () => {},
        })
      );
      tree = render();
      flushEffects();
      expect(findPopovers(tree).accentDialog).toBeUndefined();

      // Outside mousedown closes accent popover
      (findPopovers(tree).accentTrigger!.props.onClick as () => void)();
      tree = render();
      flushEffects();
      found = findPopovers(tree);
      const popoverNode = { contains: () => false };
      const triggerNode = { contains: () => false };
      (found.accentDialog!.props.ref as { current: unknown }).current = popoverNode;
      (found.accentTrigger!.props.ref as { current: unknown }).current = triggerNode;
      (docListeners.get("mousedown") ?? []).forEach((fn) => fn({ target: {} }));
      tree = render();
      flushEffects();
      expect(findPopovers(tree).accentDialog).toBeUndefined();

      // window.blur closes accent popover
      (findPopovers(tree).accentTrigger!.props.onClick as () => void)();
      tree = render();
      flushEffects();
      expect(findPopovers(tree).accentDialog).toBeDefined();
      (winListeners.get("blur") ?? []).forEach((fn) => fn());
      tree = render();
      flushEffects();
      expect(findPopovers(tree).accentDialog).toBeUndefined();
    } finally {
      effects.forEach((e) => e?.cleanup?.());
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
  }, 15000);
});
