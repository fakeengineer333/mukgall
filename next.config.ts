import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

function getSupabaseHostConfig(): {
  protocol: "http" | "https";
  hostname: string;
  port?: string;
  httpOrigin: string;
  wsOrigin: string;
} {
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (rawUrl && !rawUrl.includes("placeholder.supabase.co")) {
    try {
      const parsed = new URL(rawUrl);
      const protocol = parsed.protocol === "http:" ? "http" : "https";
      const wsProtocol = protocol === "http" ? "ws" : "wss";
      return {
        protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        httpOrigin: parsed.origin,
        wsOrigin: `${wsProtocol}://${parsed.host}`,
      };
    } catch {
      // Fallback below
    }
  }

  return {
    protocol: "https",
    hostname: "**.supabase.co",
    httpOrigin: "https://*.supabase.co",
    wsOrigin: "wss://*.supabase.co",
  };
}

const supabaseHost = getSupabaseHostConfig();

const cspDirectives = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data: https: http:",
  "font-src 'self' data:",
  `connect-src 'self' ${supabaseHost.httpOrigin} ${supabaseHost.wsOrigin} https://*.supabase.co wss://*.supabase.co https://challenges.cloudflare.com`,
  "frame-src 'self' https://www.youtube-nocookie.com https://www.youtube.com https://challenges.cloudflare.com",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ...(isDev ? [] : ["upgrade-insecure-requests"]),
];

const securityHeaders = [
  {
    key: "Content-Security-Policy",
    value: cspDirectives.join("; "),
  },
  {
    key: "X-Frame-Options",
    value: "DENY",
  },
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "Referrer-Policy",
    value: "strict-origin-when-cross-origin",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
  ...(isDev
    ? []
    : [
        {
          key: "Strict-Transport-Security",
          value: "max-age=63072000; includeSubDomains; preload",
        },
      ]),
];

const nextConfig: NextConfig = {
  compress: true,
  experimental: {
    optimizePackageImports: ["lucide-react"],
  },
  images: {
    remotePatterns: [
      {
        protocol: supabaseHost.protocol,
        hostname: supabaseHost.hostname,
        ...(supabaseHost.port ? { port: supabaseHost.port } : {}),
      },
    ],
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
