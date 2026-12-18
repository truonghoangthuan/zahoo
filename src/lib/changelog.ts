export interface ChangelogItem {
  topic: string | null;
  text: string;
}

export interface ReleaseNotes {
  version: string;
  date: string | null;
  newItems: ChangelogItem[];
  improvements: ChangelogItem[];
  fixes: ChangelogItem[];
}

type SectionKey = "newItems" | "improvements" | "fixes";

const VERSION_HEADER_RE = /^## \[([^\]]+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?\s*$/;
const SECTION_HEADER_RE = /^###\s+(.+?)\s*$/;
const SECTION_KIND_RE = /(?:^|\s)(new|improvements?|fixes?)\s*$/i;
const STRUCTURED_BULLET_RE = /^-\s+\*\*([^*]+)\*\*:\s*(.+)$/;
const PLAIN_BULLET_RE = /^-\s+(.+)$/;
const CONVENTIONAL_BULLET_RE = /^-\s+(feat|perf|refactor|fix)(?:\(([^)]+)\))?:\s*(.+)$/i;
const PR_SUFFIX_RE = /\s*\((?:issue\s*)?#\d+\)\s*$/i;

function formatScopeTopic(rawScope: string): string {
  return rawScope
    .split(",")
    .map((part) =>
      part
        .trim()
        .split(/[-_\s]+/)
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(" ")
    )
    .filter(Boolean)
    .join(", ");
}

function resolveSectionKind(headingText: string): SectionKey | null {
  const match = headingText.match(SECTION_KIND_RE);
  if (!match) return null;
  const word = match[1].toLowerCase();
  if (word === "new") return "newItems";
  if (word.startsWith("improvement")) return "improvements";
  if (word.startsWith("fix")) return "fixes";
  return null;
}

function parseStructuredBullet(line: string): ChangelogItem | null {
  const boldMatch = line.match(STRUCTURED_BULLET_RE);
  if (boldMatch) {
    return { topic: boldMatch[1].trim(), text: boldMatch[2].trim() };
  }
  const plainMatch = line.match(PLAIN_BULLET_RE);
  if (plainMatch) {
    return { topic: null, text: plainMatch[1].trim() };
  }
  return null;
}

function parseVersionBlock(
  version: string,
  date: string | null,
  lines: string[]
): ReleaseNotes | null {
  const newItems: ChangelogItem[] = [];
  const improvements: ChangelogItem[] = [];
  const fixes: ChangelogItem[] = [];

  const hasStructuredHeadings = lines.some((line) => {
    const m = line.match(SECTION_HEADER_RE);
    return m ? resolveSectionKind(m[1]) !== null : false;
  });

  if (hasStructuredHeadings) {
    let activeSection: SectionKey | null = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      const headerMatch = line.match(SECTION_HEADER_RE);
      if (headerMatch) {
        activeSection = resolveSectionKind(headerMatch[1]);
        continue;
      }
      if (!activeSection) continue;
      const item = parseStructuredBullet(line);
      if (item) {
        if (activeSection === "newItems") newItems.push(item);
        else if (activeSection === "improvements") improvements.push(item);
        else fixes.push(item);
      }
    }
  } else {
    for (const rawLine of lines) {
      const line = rawLine.trim();
      const convMatch = line.match(CONVENTIONAL_BULLET_RE);
      if (!convMatch) continue;
      const kind = convMatch[1].toLowerCase();
      const scope = convMatch[2] ? formatScopeTopic(convMatch[2]) : null;
      const text = convMatch[3].replace(PR_SUFFIX_RE, "").trim();
      if (!text) continue;
      const item: ChangelogItem = { topic: scope || null, text };
      if (kind === "feat") newItems.push(item);
      else if (kind === "perf" || kind === "refactor") improvements.push(item);
      else if (kind === "fix") fixes.push(item);
    }
  }

  if (newItems.length === 0 && improvements.length === 0 && fixes.length === 0) {
    return null;
  }
  return { version, date, newItems, improvements, fixes };
}

export function parseChangelog(rawMarkdown: string): ReleaseNotes[] {
  const normalized = rawMarkdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const releases: ReleaseNotes[] = [];

  let currentVersion: string | null = null;
  let currentDate: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (!currentVersion || currentVersion.toLowerCase() === "unreleased") return;
    const parsed = parseVersionBlock(currentVersion, currentDate, currentLines);
    if (parsed) releases.push(parsed);
  };

  for (const line of lines) {
    const match = line.match(VERSION_HEADER_RE);
    if (match) {
      flush();
      currentVersion = match[1].trim();
      currentDate = match[2] ?? null;
      currentLines = [];
    } else if (currentVersion !== null) {
      currentLines.push(line);
    }
  }
  flush();

  return releases;
}

export function getReleaseNotesForVersion(
  rawMarkdown: string,
  version: string
): ReleaseNotes | null {
  const target = version.trim();
  if (!target || target.toLowerCase() === "unreleased") return null;
  return parseChangelog(rawMarkdown).find((r) => r.version === target) ?? null;
}

export function getLatestReleaseNotes(rawMarkdown: string): ReleaseNotes | null {
  return parseChangelog(rawMarkdown)[0] ?? null;
}
