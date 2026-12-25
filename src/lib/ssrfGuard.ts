import net from "node:net";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import crypto from "node:crypto";

export interface LookupAddress {
  address: string;
  family: number;
}

export type LookupFn = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<LookupAddress[]>;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
]);

function expandIpv6ToWords(ip: string): number[] | null {
  let target = ip.toLowerCase();
  const zoneIndex = target.indexOf("%");
  if (zoneIndex !== -1) {
    target = target.slice(0, zoneIndex);
  }

  // Convert embedded trailing IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit hex words
  const lastColon = target.lastIndexOf(":");
  if (lastColon !== -1 && target.slice(lastColon + 1).includes(".")) {
    const ipv4Part = target.slice(lastColon + 1);
    if (net.isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split(".").map((n) => Number.parseInt(n, 10));
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    target = `${target.slice(0, lastColon)}:${high}:${low}`;
  }

  const parts = target.split("::");
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(":").filter(Boolean) : [];
  const right = parts[1] ? parts[1].split(":").filter(Boolean) : [];

  const missing = 8 - (left.length + right.length);
  if (parts.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;

  const fullHex = [
    ...left,
    ...Array<string>(missing).fill("0"),
    ...right,
  ];

  if (fullHex.length !== 8) return null;

  const words: number[] = [];
  for (const hex of fullHex) {
    if (!/^[0-9a-f]{1,4}$/i.test(hex)) return null;
    words.push(Number.parseInt(hex, 16));
  }
  return words;
}

function wordsToIpv4(highWord: number, lowWord: number): string {
  return `${(highWord >> 8) & 0xff}.${highWord & 0xff}.${(lowWord >> 8) & 0xff}.${lowWord & 0xff}`;
}

/**
 * Returns true if the given IP string is private, loopback, link-local,
 * multicast, unspecified, NAT64/6to4/Teredo tunnel, reserved, or unparseable (fail-closed).
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 0) {
    return true;
  }

  if (version === 4) {
    const [a, b, c] = ip.split(".").map((n) => Number.parseInt(n, 10));
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true; // 127.0.0.0/8 (Loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (Link-local / Cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
    if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 Relay)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (Benchmark)
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0.24 (TEST-NET-3)
    if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
    return false;
  }

  const words = expandIpv6ToWords(ip);
  if (!words) {
    return true;
  }

  // :: (unspecified) and ::/96 (deprecated IPv4-compatible IPv6, including ::1)
  if (words.slice(0, 6).every((w) => w === 0)) {
    if (words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
      return true;
    }
    return isPrivateOrReservedIp(wordsToIpv4(words[6], words[7]));
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6) and ::ffff:0:0:0/96 (SIIT IPv4-translated)
  const isIpv4Mapped =
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff;
  const isIpv4Translated =
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0xffff &&
    words[5] === 0;
  if (isIpv4Mapped || isIpv4Translated) {
    return isPrivateOrReservedIp(wordsToIpv4(words[6], words[7]));
  }

  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64 IPv4-IPv6 translation)
  if (words[0] === 0x0064 && words[1] === 0xff9b) {
    if (words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
      return isPrivateOrReservedIp(wordsToIpv4(words[6], words[7]));
    }
    if (words[2] === 1) {
      return true;
    }
  }

  // 2002::/16 (6to4 tunneling embeds IPv4 in words[1..2])
  if (words[0] === 0x2002) {
    return true;
  }

  // 2001::/32 (Teredo tunneling) and 2001:db8::/32 (Documentation)
  if (words[0] === 0x2001 && (words[1] === 0x0000 || words[1] === 0x0db8)) {
    return true;
  }

  // fc00::/7 (Unique local address)
  if ((words[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local)
  if ((words[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (Deprecated site-local)
  if ((words[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((words[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Checks whether a hostname targets localhost, internal DNS suffixes, metadata hosts,
 * or a private/reserved IP literal.
 */
export function isBlockedHostname(hostname: string): boolean {
  const clean = hostname
    .trim()
    .toLowerCase()
    .replace(/\.+$/, "")
    .replace(/^\[/, "")
    .replace(/\]$/, "");

  if (!clean) {
    return true;
  }

  if (
    BLOCKED_HOSTNAMES.has(clean) ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal")
  ) {
    return true;
  }

  if (net.isIP(clean) !== 0) {
    return isPrivateOrReservedIp(clean);
  }

  return false;
}

const defaultLookup: LookupFn = async (hostname, options) => {
  return dns.lookup(hostname, options);
};

export interface ResolvedSafeUrl {
  url: URL;
  addresses: LookupAddress[];
}

/**
 * Validates that a URL is safe for server-side fetching and returns both the parsed URL
 * and the validated public IP addresses for DNS-pinned socket connection (preventing DNS rebinding).
 */
export async function resolveSafePublicUrl(
  rawUrl: string,
  lookupFn: LookupFn = defaultLookup
): Promise<ResolvedSafeUrl> {
  const parsed = new URL(rawUrl);

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Unsupported protocol");
  }

  if (parsed.username || parsed.password) {
    throw new Error("Credentials in URL are not allowed");
  }

  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    throw new Error("Port is not allowed");
  }

  if (isBlockedHostname(parsed.hostname)) {
    throw new Error("Blocked hostname");
  }

  const cleanHost = parsed.hostname
    .trim()
    .replace(/\.+$/, "")
    .replace(/^\[/, "")
    .replace(/\]$/, "");

  const ipFamily = net.isIP(cleanHost);
  if (ipFamily !== 0) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw new Error("Private or reserved IP address");
    }
    return {
      url: parsed,
      addresses: [{ address: cleanHost, family: ipFamily }],
    };
  }

  const resolved = await lookupFn(cleanHost, { all: true, verbatim: true });
  if (!resolved || resolved.length === 0) {
    throw new Error("DNS resolution returned no addresses");
  }

  for (const entry of resolved) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error("Resolved to a private or reserved IP address");
    }
  }

  return { url: parsed, addresses: resolved };
}

/**
 * Validates that a URL is safe for server-side fetching.
 */
export async function assertSafePublicUrl(
  rawUrl: string,
  lookupFn: LookupFn = defaultLookup
): Promise<URL> {
  const { url } = await resolveSafePublicUrl(rawUrl, lookupFn);
  return url;
}

export interface PinnedHtmlFetchResult {
  statusCode: number;
  contentType: string;
  finalUrl: string;
  html: string;
}

function performSinglePinnedRequest(
  targetUrl: URL,
  addresses: LookupAddress[],
  headers: Record<string, string>,
  maxBytes: number,
  signal?: AbortSignal
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error("Request aborted"));
    }

    const isHttps = targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    const req = transport.request(
      targetUrl,
      {
        method: "GET",
        headers,
        signal,
        lookup: (_hostname, lookupOpts, callback) => {
          const wantsAll =
            typeof lookupOpts === "object" &&
            lookupOpts !== null &&
            "all" in lookupOpts &&
            Boolean(lookupOpts.all);
          if (wantsAll) {
            (callback as (err: NodeJS.ErrnoException | null, addrs: LookupAddress[]) => void)(
              null,
              addresses
            );
          } else {
            (
              callback as (
                err: NodeJS.ErrnoException | null,
                address: string,
                family: number
              ) => void
            )(null, addresses[0].address, addresses[0].family);
          }
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;

        // Redirect responses: discard body immediately
        if (
          statusCode === 301 ||
          statusCode === 302 ||
          statusCode === 303 ||
          statusCode === 307 ||
          statusCode === 308
        ) {
          res.resume();
          return resolve({ statusCode, headers: res.headers, body: "" });
        }

        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          return resolve({ statusCode, headers: res.headers, body: "" });
        }

        const contentType = String(res.headers["content-type"] || "");
        if (
          contentType &&
          !contentType.includes("text/html") &&
          !contentType.includes("application/xhtml+xml") &&
          !contentType.includes("text/plain")
        ) {
          res.destroy();
          return resolve({ statusCode, headers: res.headers, body: "" });
        }

        const encoding = String(res.headers["content-encoding"] || "").toLowerCase();
        let stream: NodeJS.ReadableStream = res;
        if (encoding === "gzip" || encoding === "x-gzip") {
          const gunzip = zlib.createGunzip();
          res.pipe(gunzip);
          stream = gunzip;
        } else if (encoding === "deflate") {
          const inflate = zlib.createInflate();
          res.pipe(inflate);
          stream = inflate;
        } else if (encoding === "br") {
          const brotli = zlib.createBrotliDecompress();
          res.pipe(brotli);
          stream = brotli;
        }

        const decoder = new TextDecoder("utf-8", { fatal: false });
        let totalBytes = 0;
        let html = "";
        let settled = false;

        const finish = () => {
          if (settled) return;
          settled = true;
          html += decoder.decode();
          resolve({ statusCode, headers: res.headers, body: html });
        };

        stream.on("data", (chunk: Buffer) => {
          if (settled) return;
          const remaining = maxBytes - totalBytes;
          if (remaining <= 0) {
            finish();
            res.destroy();
            return;
          }

          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          totalBytes += slice.byteLength;
          html += decoder.decode(slice, { stream: true });

          if (html.toLowerCase().includes("</head>") || totalBytes >= maxBytes) {
            finish();
            res.destroy();
          }
        });

        stream.on("end", finish);
        stream.on("close", finish);
        stream.on("error", (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      }
    );

    req.on("error", reject);
    req.end();
  });
}

/**
 * Fetches bounded HTML with DNS-pinned socket connections on every redirect hop,
 * eliminating SSRF DNS rebinding (TOCTOU) attacks.
 */
export async function fetchSafeBoundedHtml(
  initialUrl: string,
  options: {
    signal?: AbortSignal;
    maxRedirects?: number;
    maxBytes?: number;
    lookupFn?: LookupFn;
  } = {}
): Promise<PinnedHtmlFetchResult | null> {
  const maxRedirects = options.maxRedirects ?? 3;
  const maxBytes = options.maxBytes ?? 256 * 1024;
  let currentUrl = initialUrl;

  const requestHeaders = {
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
    "Accept-Encoding": "gzip, deflate, br",
  };

  for (let hops = 0; hops <= maxRedirects; hops++) {
    const { url: safeUrl, addresses } = await resolveSafePublicUrl(
      currentUrl,
      options.lookupFn
    );

    const res = await performSinglePinnedRequest(
      safeUrl,
      addresses,
      requestHeaders,
      maxBytes,
      options.signal
    );

    if (
      res.statusCode === 301 ||
      res.statusCode === 302 ||
      res.statusCode === 303 ||
      res.statusCode === 307 ||
      res.statusCode === 308
    ) {
      const locationHeader = res.headers.location;
      const location = Array.isArray(locationHeader)
        ? locationHeader[0]
        : locationHeader;
      if (!location || hops === maxRedirects) {
        return null;
      }
      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }

    return {
      statusCode: res.statusCode,
      contentType: String(res.headers["content-type"] || ""),
      finalUrl: safeUrl.toString(),
      html: res.body,
    };
  }

  return null;
}

/**
 * Extracts the client IP address prioritizing trusted reverse-proxy headers
 * (Vercel Edge / Cloudflare / Nginx) over spoofable leftmost X-Forwarded-For values.
 */
export function extractClientIp(headersLike: {
  get(name: string): string | null;
}): string {
  const candidates = [
    headersLike.get("x-vercel-forwarded-for"),
    headersLike.get("cf-connecting-ip"),
    headersLike.get("x-real-ip"),
    headersLike.get("x-forwarded-for"),
  ];

  for (const raw of candidates) {
    if (!raw) continue;
    const first = raw.split(",")[0]?.trim();
    if (first && first.length <= 45 && net.isIP(first) !== 0) {
      return first;
    }
  }

  return "127.0.0.1";
}

function getServerHmacSecret(): string {
  return (
    process.env.IP_HASH_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.TURNSTILE_SECRET_KEY ||
    "mukgall-fallback-hmac-secret"
  );
}

/**
 * Computes an HMAC-SHA256 hash of the client IP (and optional scope/date) using a server secret.
 * Excludes client-controlled User-Agent so header rotation cannot bypass deduplication or rate limits,
 * and prevents offline IP rainbow-table reversal.
 */
export function hashClientIpHmac(
  ip: string,
  scope = "",
  secretOverride?: string
): string {
  const secret = secretOverride ?? getServerHmacSecret();
  const payload = scope ? `${ip}:${scope}` : ip;
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

/**
 * Computes a deterministic SHA-256 fingerprint for client IP + User-Agent + optional salt.
 */
export function hashClientFingerprint(
  ip: string,
  userAgent: string,
  salt = ""
): string {
  const payload = salt ? `${ip}-${userAgent}-${salt}` : `${ip}-${userAgent}`;
  return crypto.createHash("sha256").update(payload).digest("hex");
}
