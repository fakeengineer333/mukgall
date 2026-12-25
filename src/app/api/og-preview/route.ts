import { NextRequest, NextResponse } from "next/server";
import { fetchLinkPreview } from "@/app/actions/linkPreview";
import { checkRateLimit } from "@/lib/ratelimit";
import { extractClientIp, hashClientIpHmac } from "@/lib/ssrfGuard";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const targetUrl = searchParams.get("url");

  if (!targetUrl || targetUrl.length > 2048) {
    return NextResponse.json(
      { error: "Missing or invalid url parameter" },
      { status: 400 }
    );
  }

  const clientIp = extractClientIp(request.headers);
  const ipHash = hashClientIpHmac(clientIp, "og_preview");

  const rateLimitRes = await checkRateLimit(`og_preview:${ipHash}`, 30, 60);
  if (!rateLimitRes.success) {
    return NextResponse.json(
      { error: "Too many preview requests" },
      { status: 429 }
    );
  }

  try {
    const data = await fetchLinkPreview(targetUrl);
    return NextResponse.json(data, {
      headers: {
        "Cache-Control": data
          ? "public, s-maxage=86400, stale-while-revalidate=43200"
          : "public, max-age=60, s-maxage=60",
      },
    });
  } catch {
    return NextResponse.json(null, {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
      },
    });
  }
}
