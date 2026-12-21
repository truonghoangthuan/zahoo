import { describe, expect, it } from "vitest";
import {
  getLatestReleaseNotes,
  getReleaseNotesForVersion,
  parseChangelog,
} from "./changelog";

describe("changelog parser", () => {
  it("parses structured New, Improvements, and Fixes sections with topics and plain bullets", () => {
    const md = `# Changelog

## [Unreleased]
- feat(ignored): should not appear

## [1.3.0] - 2026-12-19

### ✨ New
- **Accent Color**: Choose from 6 curated accent colors.
- Simple bullet without bold topic.

### 💎 Improvements
- **Startup**: Zero flash on lock screen.

### 🐞 Fixes
- **Popover**: Escape closes active popover.
`;

    const releases = parseChangelog(md);
    expect(releases).toHaveLength(1);
    expect(releases[0]).toEqual({
      version: "1.3.0",
      date: "2026-12-19",
      newItems: [
        { topic: "Accent Color", text: "Choose from 6 curated accent colors." },
        { topic: null, text: "Simple bullet without bold topic." },
      ],
      improvements: [
        { topic: "Startup", text: "Zero flash on lock screen." },
      ],
      fixes: [
        { topic: "Popover", text: "Escape closes active popover." },
      ],
    });
  });

  it("handles CRLF line endings, singular headings, and emoji-free headings", () => {
    const md =
      "## [1.4.0] - 2027-01-01\r\n\r\n" +
      "### New\r\n" +
      "- **Voice**: Push-to-talk.\r\n\r\n" +
      "### 💎 Improvement\r\n" +
      "- **Speed**: Faster startup.\r\n\r\n" +
      "### Fixes\r\n" +
      "- **Tray**: Restore on click.\r\n";

    const notes = getReleaseNotesForVersion(md, "1.4.0");
    expect(notes).toEqual({
      version: "1.4.0",
      date: "2027-01-01",
      newItems: [{ topic: "Voice", text: "Push-to-talk." }],
      improvements: [{ topic: "Speed", text: "Faster startup." }],
      fixes: [{ topic: "Tray", text: "Restore on click." }],
    });
  });

  it("falls back to conventional commits and ignores docs/test/chore", () => {
    const md = `## [1.2.0] - 2026-12-10
- feat(phone-drop): add two-way sync (#271)
- perf(timeline): virtualize message list (issue #272)
- refactor(auth,crypto): simplify key unwrap (#273)
- fix(tray): avoid duplicate icon (#274)
- docs: update README
- test: add unit tests
- chore: bump version
`;

    const notes = getReleaseNotesForVersion(md, "1.2.0");
    expect(notes).toEqual({
      version: "1.2.0",
      date: "2026-12-10",
      newItems: [{ topic: "Phone Drop", text: "add two-way sync" }],
      improvements: [
        { topic: "Timeline", text: "virtualize message list" },
        { topic: "Auth, Crypto", text: "simplify key unwrap" },
      ],
      fixes: [{ topic: "Tray", text: "avoid duplicate icon" }],
    });
  });

  it("ignores Unreleased, returns null for missing or empty versions, and returns first non-empty in getLatestReleaseNotes", () => {
    const md = `## [Unreleased]
- feat(draft): unreleased

## [1.3.1]
- docs: release notes typo only

## [1.3.0] - 2026-12-19
### ✨ New
- **Bug Report**: Send feedback from inside Zahoo.
`;

    expect(getReleaseNotesForVersion(md, "Unreleased")).toBeNull();
    expect(getReleaseNotesForVersion(md, "1.3.1")).toBeNull();
    expect(getReleaseNotesForVersion(md, "9.9.9")).toBeNull();
    expect(getLatestReleaseNotes(md)?.version).toBe("1.3.0");
  });
});
