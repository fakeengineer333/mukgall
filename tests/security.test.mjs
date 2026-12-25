import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  sanitizeRedirectPath,
  sanitizePostgrestFilterValue,
  parsePositiveInt,
  extractInternalPostId,
  hasSupabaseAuthCookie,
  escapeLikePattern,
  isSafeHttpUrl,
  isAllowedStorageImageUrl,
  extractChatImagePath,
  extractChatImageRoomId,
  isValidUuid,
} from "../src/lib/urlSafety.ts";
import {
  isPrivateOrReservedIp,
  isBlockedHostname,
  assertSafePublicUrl,
  resolveSafePublicUrl,
  fetchSafeBoundedHtml,
  extractClientIp,
  hashClientIpHmac,
  hashClientFingerprint,
} from "../src/lib/ssrfGuard.ts";
import { isServiceRoleConfigured } from "../src/lib/supabase/admin.ts";

describe("urlSafety utilities", () => {
  it("allows safe internal relative paths in sanitizeRedirectPath", () => {
    assert.equal(sanitizeRedirectPath("/"), "/");
    assert.equal(sanitizeRedirectPath("/posts/123"), "/posts/123");
    assert.equal(
      sanitizeRedirectPath("/?view=chat&tab=all#top"),
      "/?view=chat&tab=all#top"
    );
  });

  it("blocks open redirect attempts and control characters in sanitizeRedirectPath", () => {
    assert.equal(sanitizeRedirectPath(null), "/");
    assert.equal(sanitizeRedirectPath(undefined), "/");
    assert.equal(sanitizeRedirectPath(""), "/");
    assert.equal(sanitizeRedirectPath("//evil.com"), "/");
    assert.equal(sanitizeRedirectPath("/\\evil.com"), "/");
    assert.equal(sanitizeRedirectPath("https://evil.com/login"), "/");
    assert.equal(sanitizeRedirectPath("javascript:alert(1)"), "/");
    assert.equal(sanitizeRedirectPath("/posts/1\r\nSet-Cookie: a=b"), "/");
    assert.equal(sanitizeRedirectPath("/posts/1\0"), "/");
    assert.equal(sanitizeRedirectPath("https://evil.com", "/login"), "/login");
  });

  it("sanitizes PostgREST .or() filter values and escapes LIKE wildcards", () => {
    assert.equal(sanitizePostgrestFilterValue("  hello, world() "), "hello world");
    assert.equal(
      sanitizePostgrestFilterValue("a,title.ilike.%admin%"),
      "a title.ilike.%admin%"
    );
    assert.equal(sanitizePostgrestFilterValue(`"quoted"'\\'`), "quoted");
    assert.equal(sanitizePostgrestFilterValue("x".repeat(150)).length, 100);
    assert.equal(escapeLikePattern("user_1%test\\a"), "user\\_1\\%test\\\\a");
  });

  it("parses positive integers safely with fallback and upper bound", () => {
    assert.equal(parsePositiveInt("1"), 1);
    assert.equal(parsePositiveInt("12"), 12);
    assert.equal(parsePositiveInt("0"), 1);
    assert.equal(parsePositiveInt("-5"), 1);
    assert.equal(parsePositiveInt("abc"), 1);
    assert.equal(parsePositiveInt(undefined, 3), 3);
    assert.equal(parsePositiveInt("999999999", 1, 1000), 1000);
  });

  it("validates HTTP/HTTPS URLs and blocks unsafe schemes", () => {
    assert.equal(isSafeHttpUrl("https://example.com/a.png"), true);
    assert.equal(isSafeHttpUrl("http://example.com/favicon.ico"), true);
    assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
    assert.equal(isSafeHttpUrl("data:text/html,<script>alert(1)</script>"), false);
    assert.equal(isSafeHttpUrl("file:///etc/passwd"), false);
  });

  it("validates Supabase storage image URLs and extracts chat-images room paths", () => {
    const sbUrl = "https://proj123.supabase.co";
    assert.equal(
      isAllowedStorageImageUrl(
        "https://proj123.supabase.co/storage/v1/object/public/gallery-images/17000-pic.webp",
        ["gallery-images"],
        sbUrl
      ),
      true
    );
    assert.equal(
      isAllowedStorageImageUrl(
        "https://proj123.supabase.co/storage/v1/object/sign/chat-images/550e8400-e29b-41d4-a716-446655440000/1.png?token=abc",
        ["chat-images"],
        sbUrl
      ),
      true
    );
    // Reject foreign Supabase projects, external hosts, wrong bucket, traversal, javascript:
    assert.equal(
      isAllowedStorageImageUrl(
        "https://otherproj.supabase.co/storage/v1/object/public/gallery-images/1.webp",
        ["gallery-images"],
        sbUrl
      ),
      false
    );
    assert.equal(
      isAllowedStorageImageUrl(
        "https://evil.com/x.png",
        ["gallery-images"],
        sbUrl
      ),
      false
    );
    assert.equal(
      isAllowedStorageImageUrl(
        "https://proj123.supabase.co/storage/v1/object/public/avatars/1.png",
        ["gallery-images"],
        sbUrl
      ),
      false
    );
    assert.equal(
      isAllowedStorageImageUrl("javascript:alert(1)", ["gallery-images"], sbUrl),
      false
    );

    const roomUuid = "550e8400-e29b-41d4-a716-446655440000";
    assert.equal(isValidUuid(roomUuid), true);
    assert.equal(isValidUuid("not-a-uuid"), false);

    const msgPath = extractChatImagePath(
      `https://proj123.supabase.co/storage/v1/object/sign/chat-images/${roomUuid}/123-img.png?token=xyz`
    );
    assert.equal(msgPath, `${roomUuid}/123-img.png`);
    assert.equal(extractChatImageRoomId(msgPath), roomUuid);

    const avatarPath = extractChatImagePath(
      `https://proj123.supabase.co/storage/v1/object/public/chat-images/rooms/${roomUuid}/avatar.webp`
    );
    assert.equal(avatarPath, `rooms/${roomUuid}/avatar.webp`);
    assert.equal(extractChatImageRoomId(avatarPath), roomUuid);
  });

  it("extracts internal post IDs only for relative paths or matching app hostname", () => {
    assert.equal(extractInternalPostId("/posts/42"), 42);
    assert.equal(extractInternalPostId("posts/42?ref=chat#top"), 42);
    assert.equal(
      extractInternalPostId("https://mukgall.example.com/posts/99", "https://mukgall.example.com"),
      99
    );
    assert.equal(
      extractInternalPostId("https://evil.com/posts/99", "https://mukgall.example.com"),
      null
    );
    assert.equal(extractInternalPostId("//evil.com/posts/99"), null);
    assert.equal(extractInternalPostId("/posts/abc"), null);
  });

  it("detects Supabase auth token cookies including chunked variants", () => {
    assert.equal(hasSupabaseAuthCookie([]), false);
    assert.equal(
      hasSupabaseAuthCookie([{ name: "theme" }, { name: "mukgall_liked_posts" }]),
      false
    );
    assert.equal(
      hasSupabaseAuthCookie([{ name: "sb-abcdefgh-auth-token" }]),
      true
    );
    assert.equal(
      hasSupabaseAuthCookie([{ name: "sb-abcdefgh-auth-token.0" }]),
      true
    );
  });
});

describe("ssrfGuard & admin key utilities", () => {
  it("identifies private, loopback, metadata, CGNAT, NAT64, 6to4, Teredo, and reserved IPv4/IPv6 addresses", () => {
    assert.equal(isPrivateOrReservedIp("127.0.0.1"), true);
    assert.equal(isPrivateOrReservedIp("10.0.0.1"), true);
    assert.equal(isPrivateOrReservedIp("172.16.5.4"), true);
    assert.equal(isPrivateOrReservedIp("192.168.1.1"), true);
    assert.equal(isPrivateOrReservedIp("192.88.99.1"), true);
    assert.equal(isPrivateOrReservedIp("169.254.169.254"), true);
    assert.equal(isPrivateOrReservedIp("100.64.0.1"), true);
    assert.equal(isPrivateOrReservedIp("0.0.0.0"), true);
    assert.equal(isPrivateOrReservedIp("224.0.0.1"), true);
    assert.equal(isPrivateOrReservedIp("255.255.255.255"), true);

    assert.equal(isPrivateOrReservedIp("::"), true);
    assert.equal(isPrivateOrReservedIp("::1"), true);
    assert.equal(isPrivateOrReservedIp("::127.0.0.1"), true);
    assert.equal(isPrivateOrReservedIp("fc00::1"), true);
    assert.equal(isPrivateOrReservedIp("fd12:3456::1"), true);
    assert.equal(isPrivateOrReservedIp("fe80::1"), true);
    assert.equal(isPrivateOrReservedIp("fec0::1"), true);
    assert.equal(isPrivateOrReservedIp("ff02::1"), true);
    assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
    assert.equal(isPrivateOrReservedIp("::ffff:7f00:1"), true);
    assert.equal(isPrivateOrReservedIp("64:ff9b::127.0.0.1"), true);
    assert.equal(isPrivateOrReservedIp("64:ff9b::169.254.169.254"), true);
    assert.equal(isPrivateOrReservedIp("2002:7f00:0001::"), true);
    assert.equal(isPrivateOrReservedIp("2001:0000:4136:e378:8000:63bf:3fff:fdd2"), true);
    assert.equal(isPrivateOrReservedIp("2001:db8::1"), true);
    assert.equal(isPrivateOrReservedIp("not-an-ip"), true);

    assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);
    assert.equal(isPrivateOrReservedIp("1.1.1.1"), false);
    assert.equal(isPrivateOrReservedIp("2606:4700:4700::1111"), false);
    assert.equal(isPrivateOrReservedIp("::ffff:1.1.1.1"), false);
    assert.equal(isPrivateOrReservedIp("64:ff9b::1.1.1.1"), false);
  });

  it("blocks internal hostnames and private IP literals", () => {
    assert.equal(isBlockedHostname("localhost"), true);
    assert.equal(isBlockedHostname("LOCALHOST."), true);
    assert.equal(isBlockedHostname("api.localhost"), true);
    assert.equal(isBlockedHostname("printer.local"), true);
    assert.equal(isBlockedHostname("db.internal"), true);
    assert.equal(isBlockedHostname("metadata.google.internal"), true);
    assert.equal(isBlockedHostname("127.0.0.1"), true);
    assert.equal(isBlockedHostname("[::1]"), true);
    assert.equal(isBlockedHostname("example.com"), false);
  });

  it("enforces protocol, credentials, port, and DNS resolution in assertSafePublicUrl & resolveSafePublicUrl", async () => {
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const privateLookup = async () => [{ address: "10.0.0.5", family: 4 }];
    const mixedLookup = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ];

    const okUrl = await assertSafePublicUrl("https://example.com/article", publicLookup);
    assert.equal(okUrl.hostname, "example.com");

    const resolved = await resolveSafePublicUrl("https://example.com/article", publicLookup);
    assert.equal(resolved.addresses[0].address, "93.184.216.34");

    await assert.rejects(() => assertSafePublicUrl("file:///etc/passwd", publicLookup));
    await assert.rejects(() => assertSafePublicUrl("https://user:pass@example.com/", publicLookup));
    await assert.rejects(() => assertSafePublicUrl("https://example.com:8080/", publicLookup));
    await assert.rejects(() => assertSafePublicUrl("http://127.0.0.1/admin", publicLookup));
    await assert.rejects(() => assertSafePublicUrl("https://rebind.example.com/", privateLookup));
    await assert.rejects(() => assertSafePublicUrl("https://mixed.example.com/", mixedLookup));
    await assert.rejects(() => assertSafePublicUrl("https://empty.example.com/", async () => []));
  });

  it("prevents DNS rebinding on redirect hops in fetchSafeBoundedHtml", async () => {
    let lookupCalls = 0;
    const rebindingLookup = async (host) => {
      lookupCalls += 1;
      if (host === "evil-redirect.example.com") {
        return [{ address: "169.254.169.254", family: 4 }];
      }
      return [{ address: "127.0.0.1", family: 4 }];
    };

    await assert.rejects(() =>
      fetchSafeBoundedHtml("http://evil-redirect.example.com/", {
        lookupFn: rebindingLookup,
      })
    );
    assert.equal(lookupCalls, 1);
    void http;
  });

  it("prioritizes trusted proxy headers in extractClientIp and computes keyed HMAC hashes", () => {
    const headers = new Headers({
      "x-forwarded-for": "8.8.8.8, 1.1.1.1",
      "x-real-ip": "9.9.9.9",
      "x-vercel-forwarded-for": "203.0.114.55",
    });
    assert.equal(extractClientIp(headers), "203.0.114.55");

    const spoofedInvalid = new Headers({
      "x-forwarded-for": "not-an-ip",
    });
    assert.equal(extractClientIp(spoofedInvalid), "127.0.0.1");

    const hmacA = hashClientIpHmac("203.0.114.55", "post_like", "secret-1");
    const hmacB = hashClientIpHmac("203.0.114.55", "post_like", "secret-1");
    const hmacOtherSecret = hashClientIpHmac("203.0.114.55", "post_like", "secret-2");
    assert.equal(hmacA.length, 64);
    assert.equal(hmacA, hmacB);
    assert.notEqual(hmacA, hmacOtherSecret);

    const h1 = hashClientFingerprint("1.2.3.4", "Mozilla/5.0");
    assert.equal(h1.length, 64);
  });

  it("supports both JWT service_role keys and sb_secret_ keys in isServiceRoleConfigured", () => {
    const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    try {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiJ9.anon.sig";

      process.env.SUPABASE_SERVICE_ROLE_KEY = "eyJhbGciOiJIUzI1NiJ9.service.sig";
      assert.equal(isServiceRoleConfigured(), true);

      process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_abcdefghijklmnopqrstuvwxyz123456";
      assert.equal(isServiceRoleConfigured(), true);

      process.env.SUPABASE_SERVICE_ROLE_KEY = "your-service-role-key";
      assert.equal(isServiceRoleConfigured(), false);

      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      assert.equal(isServiceRoleConfigured(), false);
    } finally {
      if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
      if (prevAnon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
  });
});
