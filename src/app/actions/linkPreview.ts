import { createPublicClient } from "@/lib/supabase/public";
import { extractInternalPostId, isSafeHttpUrl } from "@/lib/urlSafety";
import { fetchSafeBoundedHtml } from "@/lib/ssrfGuard";

export interface LinkPreviewData {
  url: string;
  title: string | null;
  description: string | null;
  image: string | null;
  siteName: string | null;
  favicon: string | null;
  hostname: string;
}

interface CacheEntry {
  data: LinkPreviewData | null;
  expiresAt: number;
}

const ogCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const MAX_REDIRECTS = 3;
const MAX_HTML_BYTES = 256 * 1024;

function setOgCache(key: string, entry: CacheEntry) {
  if (ogCache.has(key)) {
    ogCache.delete(key);
  } else if (ogCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = ogCache.keys().next().value;
    if (oldestKey !== undefined) {
      ogCache.delete(oldestKey);
    }
  }
  ogCache.set(key, entry);
}

function cleanUrl(rawUrl: string): string | null {
  try {
    let normalized = rawUrl.trim();
    if (!normalized || normalized.length > 2048) return null;
    if (normalized.startsWith("/")) {
      return normalized;
    }
    if (!/^https?:\/\//i.test(normalized)) {
      normalized = "https://" + normalized;
    }
    const parsed = new URL(normalized);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveSafeHttpUrl(
  relativeOrAbsolute: string | null | undefined,
  baseUrl: string
): string | null {
  if (!relativeOrAbsolute) return null;
  try {
    const resolved = new URL(relativeOrAbsolute, baseUrl).toString();
    return isSafeHttpUrl(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : match;
    })
    .replace(/&#(\d+);/g, (match, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : match;
    });
}

function extractMetaTag(html: string, propertyOrName: string): string | null {
  const regex = new RegExp(
    `<meta\\s+(?:[^>]*?\\s+)?(?:property|name)=["']${propertyOrName}["']\\s+content=["']([^"']*)["']`,
    "i"
  );
  const match = html.match(regex);
  if (match && match[1]) {
    return decodeHtmlEntities(match[1].trim());
  }

  const reverseRegex = new RegExp(
    `<meta\\s+(?:[^>]*?\\s+)?content=["']([^"']*)["']\\s+(?:property|name)=["']${propertyOrName}["']`,
    "i"
  );
  const reverseMatch = html.match(reverseRegex);
  if (reverseMatch && reverseMatch[1]) {
    return decodeHtmlEntities(reverseMatch[1].trim());
  }

  return null;
}

interface InternalPostPreviewRow {
  id: number;
  title: string;
  image_urls: string[] | null;
  author: { username: string | null } | null;
}

/**
 * Server-only OpenGraph fetcher (NOT a `"use server"` public action; invoked solely through
 * rate-limited `/api/og-preview`). Uses DNS-pinned sockets on every redirect hop.
 */
export async function fetchLinkPreview(
  rawUrl: string
): Promise<LinkPreviewData | null> {
  // 1. FAST-PATH: Direct DB lookup strictly for internal Mukho Gallery post links
  const internalPostId = extractInternalPostId(rawUrl);
  if (internalPostId !== null) {
    try {
      const supabase = createPublicClient();
      const { data } = await supabase
        .from("posts")
        .select("id, title, image_urls, author:profiles(username)")
        .eq("id", internalPostId)
        .is("deleted_at", null)
        .maybeSingle();

      const post = data as unknown as InternalPostPreviewRow | null;
      if (post) {
        const authorName = post.author?.username || "익명";
        const thumbnail =
          Array.isArray(post.image_urls) && post.image_urls.length > 0
            ? post.image_urls[0]
            : null;
        return {
          url: `/posts/${internalPostId}`,
          title: post.title,
          description: "묵호 커뮤니티 사이트",
          image: thumbnail,
          siteName: `묵갤 • ${authorName}`,
          favicon: "/icons/icon-192.png",
          hostname: "묵갤 (Mukho Gallery)",
        };
      }
    } catch (e) {
      console.warn("[fetchLinkPreview] Internal post lookup notice:", e);
    }
    // Never fall through to self-HTTP loopback when an internal post is deleted or missing
    return null;
  }

  const url = cleanUrl(rawUrl);
  if (!url || url.startsWith("/")) return null;

  const cached = ogCache.get(url);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);

  try {
    const fetched = await fetchSafeBoundedHtml(url, {
      signal: controller.signal,
      maxRedirects: MAX_REDIRECTS,
      maxBytes: MAX_HTML_BYTES,
    });

    if (!fetched || fetched.statusCode < 200 || fetched.statusCode >= 300) {
      setOgCache(url, {
        data: null,
        expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS,
      });
      return null;
    }

    const { finalUrl, html, contentType } = fetched;
    if (
      contentType &&
      !contentType.includes("text/html") &&
      !contentType.includes("application/xhtml+xml") &&
      !contentType.includes("text/plain")
    ) {
      setOgCache(url, { data: null, expiresAt: Date.now() + CACHE_TTL_MS });
      return null;
    }

    if (!html) {
      setOgCache(url, {
        data: null,
        expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS,
      });
      return null;
    }

    const parsedUrl = new URL(finalUrl);
    const hostname = parsedUrl.hostname.replace(/^www\./, "");

    const ogTitle =
      extractMetaTag(html, "og:title") ||
      extractMetaTag(html, "twitter:title");

    let title = ogTitle;
    if (!title) {
      const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
      if (titleMatch && titleMatch[1]) {
        title = decodeHtmlEntities(titleMatch[1].trim());
      }
    }

    const ogDesc =
      extractMetaTag(html, "og:description") ||
      extractMetaTag(html, "description") ||
      extractMetaTag(html, "twitter:description");

    const ogImageRaw =
      extractMetaTag(html, "og:image") ||
      extractMetaTag(html, "og:image:secure_url") ||
      extractMetaTag(html, "twitter:image") ||
      extractMetaTag(html, "twitter:image:src");

    const image = resolveSafeHttpUrl(ogImageRaw, finalUrl);

    const siteName =
      extractMetaTag(html, "og:site_name") ||
      extractMetaTag(html, "application-name") ||
      hostname;

    let faviconRaw: string | null = null;
    const faviconMatch = html.match(
      /<link\s+[^>]*?rel=["'](?:shortcut\s+)?icon["'][^>]*?href=["']([^"']*)["']/i
    );
    if (faviconMatch && faviconMatch[1]) {
      faviconRaw = faviconMatch[1];
    } else {
      faviconRaw = "/favicon.ico";
    }
    const favicon = resolveSafeHttpUrl(faviconRaw, finalUrl);

    if (!title && !ogDesc && !image) {
      setOgCache(url, {
        data: null,
        expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS,
      });
      return null;
    }

    const result: LinkPreviewData = {
      url: finalUrl,
      title: (title || hostname).slice(0, 300),
      description: ogDesc ? ogDesc.slice(0, 500) : null,
      image,
      siteName: siteName ? siteName.slice(0, 100) : hostname,
      favicon,
      hostname,
    };

    setOgCache(url, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
    return result;
  } catch {
    setOgCache(url, {
      data: null,
      expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS,
    });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
