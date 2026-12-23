const IPV4_OCTET_RE = /^(0|[1-9]\d*)$/;
const HEX_SEGMENT_RE = /^[0-9a-fA-F]{1,4}$/;
const CTRL_OR_WS_RE = /[\x00-\x20\x7f-\x9f]/;

function parseIpv4(raw: string): number[] | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isForbiddenIpv4(octets: number[]): boolean {
  const [a, b, c] = octets;
  return (
    // Loopback 127.0.0.0/8
    a === 127 ||
    // Private 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    // Link-local 169.254.0.0/16
    (a === 169 && b === 254) ||
    // Unspecified / "this network" 0.0.0.0/8
    a === 0 ||
    // Multicast 224.0.0.0/4
    (a >= 224 && a <= 239) ||
    // Documentation 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    // CGNAT 100.64.0.0/10
    (a === 100 && (b & 0b1100_0000) === 64) ||
    // IETF protocol assignments 192.0.0.0/24
    (a === 192 && b === 0 && c === 0) ||
    // Benchmarking 198.18.0.0/15
    (a === 198 && (b === 18 || b === 19)) ||
    // Reserved & broadcast 240.0.0.0/4
    a >= 240
  );
}

function parseIpv6(raw: string): number[] | null {
  if (!raw.includes(":")) return null;
  const halves = raw.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string, allowTrailingIpv4: boolean): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (allowTrailingIpv4 && i === tokens.length - 1 && tok.includes(".")) {
        const v4 = parseIpv4(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!HEX_SEGMENT_RE.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (halves.length === 1) {
    const segs = parseSide(halves[0], true);
    return segs && segs.length === 8 ? segs : null;
  }

  const left = parseSide(halves[0], false);
  const right = parseSide(halves[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isIpLiteral(host: string): boolean {
  const unbracketed = host.replace(/^\[/, "").replace(/\]$/, "");
  return parseIpv4(unbracketed) !== null || parseIpv6(unbracketed) !== null;
}

export function isForbiddenIp(ip: string): boolean {
  const unbracketed = ip.trim().replace(/^\[/, "").replace(/\]$/, "");
  const v4 = parseIpv4(unbracketed);
  if (v4) {
    return isForbiddenIpv4(v4);
  }

  const segs = parseIpv6(unbracketed);
  if (!segs) {
    return true;
  }

  const firstFiveZero =
    segs[0] === 0 &&
    segs[1] === 0 &&
    segs[2] === 0 &&
    segs[3] === 0 &&
    segs[4] === 0;

  // IPv4-mapped IPv6 ::ffff:0:0/96
  if (firstFiveZero && segs[5] === 0xffff) {
    return isForbiddenIpv4([
      (segs[6] >> 8) & 0xff,
      segs[6] & 0xff,
      (segs[7] >> 8) & 0xff,
      segs[7] & 0xff,
    ]);
  }

  const firstSixZero = firstFiveZero && segs[5] === 0;
  const isLoopback = firstSixZero && segs[6] === 0 && segs[7] === 1;
  const isUnspecified = firstSixZero && segs[6] === 0 && segs[7] === 0;
  const isMulticast = (segs[0] & 0xff00) === 0xff00;
  const isUniqueLocal = (segs[0] & 0xfe00) === 0xfc00;
  const isLinkLocal = (segs[0] & 0xffc0) === 0xfe80;
  // NAT64 well-known prefix 64:ff9b::/96
  const isNat64 =
    segs[0] === 0x0064 &&
    segs[1] === 0xff9b &&
    segs[2] === 0 &&
    segs[3] === 0 &&
    segs[4] === 0 &&
    segs[5] === 0;
  // 6to4 2002::/16
  const is6to4 = segs[0] === 0x2002;
  // Teredo 2001:0000::/32
  const isTeredo = segs[0] === 0x2001 && segs[1] === 0x0000;
  // Deprecated site-local fec0::/10
  const isSiteLocal = (segs[0] & 0xffc0) === 0xfec0;

  return (
    isLoopback ||
    isUnspecified ||
    isMulticast ||
    isUniqueLocal ||
    isLinkLocal ||
    isNat64 ||
    is6to4 ||
    isTeredo ||
    isSiteLocal ||
    // Deprecated IPv4-compatible ::/96
    firstSixZero
  );
}

export function validatePreviewUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    Array.from(trimmed).length > 2048 ||
    CTRL_OR_WS_RE.test(trimmed) ||
    /\s/.test(trimmed)
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }

  const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return null;
  }

  const unbracketed = host.replace(/^\[/, "").replace(/\]$/, "");
  if (isIpLiteral(unbracketed) && isForbiddenIp(unbracketed)) {
    return null;
  }

  return parsed;
}
