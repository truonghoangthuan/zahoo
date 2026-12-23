import { useMemo, useState } from "react";
import { handleExternalLinkClick } from "../../lib/client";
import { Check, Copy } from "lucide-react";
import {
  isJumboEmojiMessage,
  parseMessageBlocks,
  splitMessageTextIntoSpoilerSegments,
} from "../../lib/formatting";
import {
  splitMessageTextIntoFormatSegments,
  splitMessageTextIntoLinkSegments,
  splitTextForSearchHighlight,
} from "../../lib/ui-polish";

function CodeBlock({
  language,
  code,
  isOwn,
}: {
  language: string | null;
  code: string;
  isOwn: boolean;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <div
      data-no-dblclick-reply="true"
      className={`my-1.5 rounded-xl overflow-hidden border text-xs ${
        isOwn
          ? "border-white/20 bg-black/30"
          : "border-[var(--border-default)] bg-[var(--bg-canvas)]"
      }`}
    >
      <div
        className={`flex items-center justify-between px-2.5 py-1 border-b text-xs font-mono ${
          isOwn
            ? "border-white/15 bg-black/20 text-white/80"
            : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]"
        }`}
      >
        <span>{language || "code"}</span>
        <button
          type="button"
          onClick={async (e) => {
            e.stopPropagation();
            try {
              await navigator.clipboard.writeText(code);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            } catch {
              // Clipboard unavailable.
            }
          }}
          className="ui-focus-ring inline-flex items-center gap-1 min-h-7 rounded px-2 py-0.5 hover:opacity-80 motion-safe:active:scale-[0.97] transition-transform"
        >
          {copied ? (
            <>
              <Check className="w-3 h-3 text-[var(--status-online)]" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="p-2.5 overflow-x-auto font-mono text-xs leading-[1.45] select-text">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function InlineLinkAndFormatSegments({
  text,
  searchQuery,
  isOwn,
}: {
  text: string;
  searchQuery: string;
  isOwn: boolean;
}) {
  const segments = useMemo(
    () =>
      splitMessageTextIntoLinkSegments(text).map((segment) => {
        if (segment.isLink) {
          return { kind: "link" as const, text: segment.text };
        }
        return {
          kind: "text" as const,
          formatSegments: splitMessageTextIntoFormatSegments(segment.text).map((fseg) => ({
            ...fseg,
            highlighted: splitTextForSearchHighlight(fseg.text, searchQuery),
          })),
        };
      }),
    [text, searchQuery]
  );

  return (
    <>
      {segments.map((segment, i) =>
        segment.kind === "link" ? (
          <a
            key={i}
            href={segment.text}
            target="_blank"
            rel="noopener noreferrer"
            data-no-dblclick-reply="true"
            onClick={(e) => handleExternalLinkClick(e, segment.text)}
            className={`underline underline-offset-2 [overflow-wrap:break-word] ${
              isOwn ? "text-white hover:text-white/80" : "text-[var(--accent-text)] hover:opacity-80"
            }`}
          >
            {segment.text}
          </a>
        ) : (
          <span key={i}>
            {segment.formatSegments.map((fseg, k) => {
              const highlighted = fseg.highlighted.map((hseg, j) =>
                hseg.isMatch ? (
                  <mark key={j} className="rounded-sm px-0.5 bg-[var(--status-warning)] text-[#111322]">
                    {hseg.text}
                  </mark>
                ) : (
                  <span key={j}>{hseg.text}</span>
                )
              );
              const formatClassName = [
                fseg.bold && "font-semibold",
                fseg.italic && "italic",
                fseg.strikethrough && "line-through",
                fseg.code &&
                  `font-mono text-[0.85em] px-1 py-0.5 rounded ${
                    isOwn ? "bg-black/20" : "bg-[var(--bg-canvas)]"
                  }`,
              ]
                .filter(Boolean)
                .join(" ");
              return (
                <span key={k} className={formatClassName || undefined}>
                  {highlighted}
                </span>
              );
            })}
          </span>
        )
      )}
    </>
  );
}

export function SpoilerSpan({
  text,
  searchQuery,
  isOwn,
  resetVersion,
}: {
  text: string;
  searchQuery: string;
  isOwn: boolean;
  resetVersion: number;
}) {
  const [revealed, setRevealed] = useState(false);
  const [prevResetVersion, setPrevResetVersion] = useState(resetVersion);
  if (prevResetVersion !== resetVersion) {
    setPrevResetVersion(resetVersion);
    if (revealed) {
      setRevealed(false);
    }
  }

  return (
    <button
      type="button"
      data-no-dblclick-reply="true"
      data-spoiler-masked={revealed ? undefined : "true"}
      data-spoiler-revealed={revealed ? "true" : undefined}
      aria-pressed={revealed}
      aria-label={revealed ? "Hide spoiler" : "Reveal spoiler"}
      onClick={(e) => {
        e.stopPropagation();
        setRevealed((v) => !v);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      className={`ui-focus-ring inline-block align-baseline rounded px-1 py-0.5 transition-colors cursor-pointer select-none ${
        revealed
          ? isOwn
            ? "bg-white/20 text-white select-text"
            : "bg-[var(--bg-hover)] text-[var(--text-primary)] select-text"
          : isOwn
          ? "bg-white/30 text-transparent hover:bg-white/35"
          : "bg-[var(--text-muted)]/35 text-transparent hover:bg-[var(--text-muted)]/45"
      }`}
    >
      <span aria-hidden={!revealed} className={revealed ? undefined : "invisible"}>
        {revealed ? (
          <InlineLinkAndFormatSegments text={text} searchQuery={searchQuery} isOwn={isOwn} />
        ) : (
          text
        )}
      </span>
    </button>
  );
}

function InlineFormattedLine({
  text,
  searchQuery,
  isOwn,
  spoilerResetVersion,
}: {
  text: string;
  searchQuery: string;
  isOwn: boolean;
  spoilerResetVersion: number;
}) {
  const spoilerSegments = useMemo(() => splitMessageTextIntoSpoilerSegments(text), [text]);

  return (
    <>
      {spoilerSegments.map((seg, idx) =>
        seg.type === "spoiler" ? (
          <SpoilerSpan
            key={idx}
            text={seg.text}
            searchQuery={searchQuery}
            isOwn={isOwn}
            resetVersion={spoilerResetVersion}
          />
        ) : (
          <InlineLinkAndFormatSegments
            key={idx}
            text={seg.text}
            searchQuery={searchQuery}
            isOwn={isOwn}
          />
        )
      )}
    </>
  );
}

export function FormattedMessageText({
  text,
  searchQuery = "",
  isOwn = false,
  jumbo = false,
  spoilerResetVersion = 0,
}: {
  text: string;
  searchQuery?: string;
  isOwn?: boolean;
  jumbo?: boolean;
  spoilerResetVersion?: number;
}) {
  const isJumbo = useMemo(() => jumbo && isJumboEmojiMessage(text), [jumbo, text]);
  const blocks = useMemo(() => (isJumbo ? [] : parseMessageBlocks(text)), [isJumbo, text]);

  if (isJumbo) {
    return (
      <div className="text-[2.25rem] leading-[1.2] tracking-wide select-text py-0.5">
        {text.trim()}
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {blocks.map((block, idx) => {
        if (block.type === "code_block") {
          return <CodeBlock key={idx} language={block.language} code={block.code} isOwn={isOwn} />;
        }
        if (block.type === "blockquote") {
          return (
            <blockquote
              key={idx}
              className={`pl-2.5 border-l-2 whitespace-pre-wrap break-words select-text ${
                isOwn
                  ? "border-white/60 text-white/90"
                  : "border-[var(--accent-primary)] text-[var(--text-muted)]"
              }`}
            >
              <InlineFormattedLine
                text={block.text}
                searchQuery={searchQuery}
                isOwn={isOwn}
                spoilerResetVersion={spoilerResetVersion}
              />
            </blockquote>
          );
        }
        return (
          <p key={idx} className="whitespace-pre-wrap break-words select-text">
            <InlineFormattedLine
              text={block.text}
              searchQuery={searchQuery}
              isOwn={isOwn}
              spoilerResetVersion={spoilerResetVersion}
            />
          </p>
        );
      })}
    </div>
  );
}
