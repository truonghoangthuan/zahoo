export const MAX_PREVIEW_BYTES = 512 * 1024;

export interface LinkPreviewDto {
  url: string;
  title: string;
  description: string | null;
  site_name: string | null;
}

const CTRL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const CTRL_OR_WS_RE = /[\x00-\x20\x7f-\x9f]|\s/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function decodeHtmlEntities(input: string): string {
  let out = "";
  let rest = input;
  while (true) {
    const amp = rest.indexOf("&");
    if (amp === -1) break;
    out += rest.slice(0, amp);
    const after = rest.slice(amp + 1);
    const semi = after.indexOf(";");
    if (semi !== -1 && semi <= 12) {
      const entity = after.slice(0, semi);
      let decoded: string | null = null;
      if (entity === "amp") decoded = "&";
      else if (entity === "lt") decoded = "<";
      else if (entity === "gt") decoded = ">";
      else if (entity === "quot") decoded = '"';
      else if (
        entity === "apos" ||
        entity === "#39" ||
        entity === "#x27" ||
        entity === "#X27"
      ) {
        decoded = "'";
      } else if (entity === "nbsp") {
        decoded = " ";
      } else if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const hex = entity.slice(2);
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const code = parseInt(hex, 16);
          if (code >= 0 && code <= 0x10ffff) {
            decoded = String.fromCodePoint(code);
          }
        }
      } else if (entity.startsWith("#")) {
        const dec = entity.slice(1);
        if (/^[0-9]+$/.test(dec)) {
          const code = parseInt(dec, 10);
          if (code >= 0 && code <= 0x10ffff) {
            decoded = String.fromCodePoint(code);
          }
        }
      }

      if (decoded !== null) {
        out += decoded;
        rest = after.slice(semi + 1);
        continue;
      }
    }
    out += "&";
    rest = after;
  }
  out += rest;
  return out;
}

function cleanTextField(raw: string, maxChars: number): string | null {
  const decoded = decodeHtmlEntities(raw);
  const noCtrl = decoded.replace(CTRL_RE, " ");
  const collapsed = noCtrl.split(/\s+/).filter(Boolean).join(" ").trim();
  if (!collapsed) return null;
  const truncated = Array.from(collapsed).slice(0, maxChars).join("").trim();
  return truncated ? truncated : null;
}

function isValidTrimmedField(
  value: string,
  minChars: number,
  maxChars: number,
): boolean {
  const len = Array.from(value).length;
  if (len < minChars || len > maxChars) return false;
  if (value !== value.trim()) return false;
  CTRL_RE.lastIndex = 0;
  return !CTRL_RE.test(value);
}

function validateLinkPreview(lp: LinkPreviewDto): boolean {
  const urlChars = Array.from(lp.url).length;
  if (urlChars === 0 || urlChars > 2048 || CTRL_OR_WS_RE.test(lp.url)) {
    return false;
  }
  const lower = lp.url.toLowerCase();
  if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
    return false;
  }
  if (!isValidTrimmedField(lp.title, 1, 200)) {
    return false;
  }
  if (lp.description !== null && !isValidTrimmedField(lp.description, 1, 300)) {
    return false;
  }
  if (lp.site_name !== null && !isValidTrimmedField(lp.site_name, 1, 100)) {
    return false;
  }
  return true;
}

function extractAttr(tag: string, attrName: string): string | null {
  const lower = tag.toLowerCase();
  const needle = `${attrName}=`;
  let searchFrom = 0;
  while (true) {
    const pos = lower.indexOf(needle, searchFrom);
    if (pos === -1) return null;
    const boundaryOk = pos === 0 || /\s/.test(lower[pos - 1]);
    if (!boundaryOk) {
      searchFrom = pos + needle.length;
      continue;
    }
    const valStart = pos + needle.length;
    if (valStart >= tag.length) return null;
    const quote = tag[valStart];
    if (quote === '"' || quote === "'") {
      const endPos = tag.indexOf(quote, valStart + 1);
      if (endPos === -1) return null;
      return tag.slice(valStart + 1, endPos);
    }
    let endPos = valStart;
    while (endPos < tag.length && !/\s/.test(tag[endPos]) && tag[endPos] !== ">") {
      endPos++;
    }
    return tag.slice(valStart, endPos);
  }
}

export function parseHtmlLinkPreview(
  url: string,
  htmlBytes: Uint8Array,
): LinkPreviewDto | null {
  const slice =
    htmlBytes.byteLength > MAX_PREVIEW_BYTES
      ? htmlBytes.subarray(0, MAX_PREVIEW_BYTES)
      : htmlBytes;
  const html = utf8Decoder.decode(slice);
  const lower = html.toLowerCase();
  const endHead = lower.indexOf("</head>");
  const headSlice = endHead === -1 ? html : html.slice(0, endHead);
  const headLower = headSlice.toLowerCase();

  let ogTitle: string | null = null;
  let twitterTitle: string | null = null;
  let ogDesc: string | null = null;
  let twitterDesc: string | null = null;
  let metaDesc: string | null = null;
  let ogSiteName: string | null = null;

  let pos = 0;
  while (true) {
    const start = headLower.indexOf("<meta", pos);
    if (start === -1) break;
    const end = headSlice.indexOf(">", start);
    if (end === -1) break;
    const tag = headSlice.slice(start, end + 1);
    const key = (extractAttr(tag, "property") ?? extractAttr(tag, "name"))
      ?.trim()
      .toLowerCase();
    const content = extractAttr(tag, "content");
    if (key && content !== null) {
      if (key === "og:title" && ogTitle === null) {
        ogTitle = cleanTextField(content, 200);
      } else if (key === "twitter:title" && twitterTitle === null) {
        twitterTitle = cleanTextField(content, 200);
      } else if (key === "og:description" && ogDesc === null) {
        ogDesc = cleanTextField(content, 300);
      } else if (key === "twitter:description" && twitterDesc === null) {
        twitterDesc = cleanTextField(content, 300);
      } else if (key === "description" && metaDesc === null) {
        metaDesc = cleanTextField(content, 300);
      } else if (key === "og:site_name" && ogSiteName === null) {
        ogSiteName = cleanTextField(content, 100);
      }
    }
    pos = end + 1;
  }

  let htmlTitle: string | null = null;
  const openStart = headLower.indexOf("<title");
  if (openStart !== -1) {
    const gtPos = headSlice.indexOf(">", openStart);
    if (gtPos !== -1) {
      const contentStart = gtPos + 1;
      const closePos = headLower.indexOf("</title>", contentStart);
      if (closePos !== -1) {
        htmlTitle = cleanTextField(headSlice.slice(contentStart, closePos), 200);
      }
    }
  }

  const title = ogTitle ?? twitterTitle ?? htmlTitle;
  if (!title) return null;

  const preview: LinkPreviewDto = {
    url: url.trim(),
    title,
    description: ogDesc ?? twitterDesc ?? metaDesc ?? null,
    site_name: ogSiteName ?? null,
  };
  return validateLinkPreview(preview) ? preview : null;
}
