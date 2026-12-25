const CONTROL_CHARS_REGEX = /[\r\n\t\0]/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AllowedStorageBucket = "avatars" | "gallery-images" | "chat-images";

const ALL_STORAGE_BUCKETS: readonly AllowedStorageBucket[] = [
  "avatars",
  "gallery-images",
  "chat-images",
];

/**
 * Validates that a string is a canonical UUID.
 */
export function isValidUuid(value: string | null | undefined): boolean {
  if (!value || typeof value !== "string") return false;
  return UUID_REGEX.test(value.trim());
}

/**
 * Validates that a redirect target is a safe relative internal path.
 * Rejects protocol-relative URLs (//evil.com), backslash prefixes (/\evil.com),
 * absolute URLs, and control characters.
 */
export function sanitizeRedirectPath(
  raw: string | null | undefined,
  fallback = "/"
): string {
  if (!raw || typeof raw !== "string") {
    return fallback;
  }

  if (CONTROL_CHARS_REGEX.test(raw)) {
    return fallback;
  }

  const trimmed = raw.trim();
  if (
    !trimmed ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\")
  ) {
    return fallback;
  }

  try {
    const resolved = new URL(trimmed, "http://localhost");
    if (resolved.origin !== "http://localhost") {
      return fallback;
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return fallback;
  }
}

/**
 * Escapes PostgreSQL LIKE/ILIKE wildcard characters (%, _, \) so user input is matched literally.
 */
export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

/**
 * Strips characters that can break or inject extra clauses into PostgREST .or() filter strings,
 * and escapes LIKE wildcards.
 */
export function sanitizePostgrestFilterValue(raw: string): string {
  return raw
    .trim()
    .replace(/[,()"'\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

/**
 * Parses a positive integer (>= 1) from query/route parameters, bounded by maxValue.
 */
export function parsePositiveInt(
  raw: string | undefined | null,
  fallback = 1,
  maxValue = 10000
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, maxValue);
}

/**
 * Validates that a URL uses strictly http: or https: protocol (blocks javascript:, data:, file:, etc.).
 */
export function isSafeHttpUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  if (CONTROL_CHARS_REGEX.test(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validates that an uploaded image URL belongs to the configured Supabase Storage origin
 * and one of the permitted storage buckets, preventing next/image unconfigured-host crashes
 * and javascript:/data:/external tracking URL injection.
 */
export function isAllowedStorageImageUrl(
  rawUrl: string | null | undefined,
  allowedBuckets: readonly AllowedStorageBucket[] = ALL_STORAGE_BUCKETS,
  supabaseUrl?: string
): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  if (CONTROL_CHARS_REGEX.test(rawUrl)) return false;

  const trimmed = rawUrl.trim();
  if (!trimmed) return false;

  const configuredSupabase =
    supabaseUrl ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";

  try {
    const parsed = new URL(trimmed);

    if (
      configuredSupabase &&
      !configuredSupabase.includes("placeholder.supabase.co")
    ) {
      const expected = new URL(configuredSupabase);
      if (
        parsed.protocol !== expected.protocol ||
        parsed.host.toLowerCase() !== expected.host.toLowerCase()
      ) {
        return false;
      }
    } else {
      if (parsed.protocol !== "https:") return false;
      const host = parsed.hostname.toLowerCase();
      if (!host.endsWith(".supabase.co") || host === "supabase.co") {
        return false;
      }
    }

    // Must point to /storage/v1/object/(public|sign)/<bucket>/<non-empty-path>
    const match = parsed.pathname.match(
      /^\/storage\/v1\/object\/(?:public|sign)\/([a-z0-9-]+)\/(.+)$/i
    );
    if (!match) return false;

    const bucket = match[1].toLowerCase() as AllowedStorageBucket;
    const objectPath = match[2];
    if (!allowedBuckets.includes(bucket)) return false;
    if (!objectPath || objectPath.includes("..")) return false;

    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts the internal object path inside the `chat-images` bucket from a public URL,
 * signed URL, or raw object path. Returns null if not a valid chat-images reference.
 */
export function extractChatImagePath(
  rawUrlOrPath: string | null | undefined
): string | null {
  if (!rawUrlOrPath || typeof rawUrlOrPath !== "string") return null;
  const trimmed = rawUrlOrPath.trim();
  if (!trimmed || CONTROL_CHARS_REGEX.test(trimmed) || trimmed.includes("..")) {
    return null;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const match = parsed.pathname.match(
        /^\/storage\/v1\/object\/(?:public|sign)\/chat-images\/(.+)$/i
      );
      if (!match?.[1]) return null;
      return decodeURIComponent(match[1]);
    } catch {
      return null;
    }
  }

  // Raw path formats: "<roomId>/<file>" or "rooms/<roomId>/<file>"
  const cleanPath = trimmed.replace(/^chat-images\//, "");
  const segments = cleanPath.split("/").filter(Boolean);
  if (segments.length >= 2 && isValidUuid(segments[0])) {
    return segments.join("/");
  }
  if (
    segments.length >= 3 &&
    segments[0] === "rooms" &&
    isValidUuid(segments[1])
  ) {
    return segments.join("/");
  }

  return null;
}

/**
 * Extracts the room UUID associated with a `chat-images` object path.
 */
export function extractChatImageRoomId(
  objectPath: string | null | undefined
): string | null {
  if (!objectPath) return null;
  const segments = objectPath.split("/").filter(Boolean);
  if (segments.length >= 2 && isValidUuid(segments[0])) {
    return segments[0];
  }
  if (
    segments.length >= 3 &&
    segments[0] === "rooms" &&
    isValidUuid(segments[1])
  ) {
    return segments[1];
  }
  return null;
}

/**
 * Builds the canonical storage reference URL for a `chat-images` object path
 * (without ephemeral signed tokens) for clean persistence in the database.
 */
export function toCanonicalChatImageUrl(
  objectPath: string,
  supabaseUrl?: string
): string {
  const base = (
    supabaseUrl ??
    process.env.NEXT_PUBLIC_SUPABASE_URL ??
    "https://placeholder.supabase.co"
  ).replace(/\/+$/, "");
  const clean = objectPath.replace(/^\/+/, "");
  return `${base}/storage/v1/object/public/chat-images/${clean}`;
}

/**
 * Checks whether cookies contain a Supabase auth token cookie (standard or chunked).
 */
export function hasSupabaseAuthCookie(
  cookiesList: readonly { name: string }[]
): boolean {
  return cookiesList.some(
    (c) => c.name.startsWith("sb-") && c.name.includes("-auth-token")
  );
}

/**
 * Extracts an internal Mukgall post ID only if the URL is a relative post path
 * or matches the configured application hostname.
 */
export function extractInternalPostId(
  rawUrl: string,
  appUrl?: string
): number | null {
  if (!rawUrl || typeof rawUrl !== "string") {
    return null;
  }

  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("//")) {
    return null;
  }

  // Relative post path (/posts/123 or posts/123)
  if (trimmed.startsWith("/posts/") || trimmed.startsWith("posts/")) {
    const relMatch = trimmed.match(/^\/?posts\/(\d+)\/?(?:[?#].*)?$/);
    if (relMatch?.[1]) {
      const id = Number.parseInt(relMatch[1], 10);
      return Number.isSafeInteger(id) && id > 0 ? id : null;
    }
    return null;
  }

  // Absolute URL: must match the app hostname
  const configuredAppUrl = appUrl ?? process.env.NEXT_PUBLIC_APP_URL;
  if (!configuredAppUrl) {
    return null;
  }

  try {
    const targetUrl = new URL(trimmed);
    if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
      return null;
    }

    const expectedAppUrl = new URL(configuredAppUrl);
    if (
      targetUrl.hostname.toLowerCase() !== expectedAppUrl.hostname.toLowerCase()
    ) {
      return null;
    }

    const pathMatch = targetUrl.pathname.match(/^\/posts\/(\d+)\/?$/);
    if (pathMatch?.[1]) {
      const id = Number.parseInt(pathMatch[1], 10);
      return Number.isSafeInteger(id) && id > 0 ? id : null;
    }
  } catch {
    return null;
  }

  return null;
}
