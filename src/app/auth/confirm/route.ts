import { type NextRequest, NextResponse } from "next/server";
import type { EmailOtpType, User } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { recordAuditLog } from "@/lib/audit";
import { isAllowedStorageImageUrl, sanitizeRedirectPath } from "@/lib/urlSafety";
import { AuditAction } from "@/types";

const VALID_EMAIL_OTP_TYPES = new Set<EmailOtpType>([
  "signup",
  "invite",
  "magiclink",
  "recovery",
  "email_change",
  "email",
]);

function parseEmailOtpType(raw: string | null): EmailOtpType | null {
  if (!raw) return null;
  return VALID_EMAIL_OTP_TYPES.has(raw as EmailOtpType)
    ? (raw as EmailOtpType)
    : null;
}

function resolveAuditActionForOtpType(type: EmailOtpType | null): AuditAction {
  if (!type || type === "signup" || type === "invite") {
    return "AUTH_SIGNUP";
  }
  if (type === "email_change") {
    return "PROFILE_UPDATE";
  }
  return "AUTH_LOGIN";
}

async function syncConfirmedUserProfileMetadata(
  supabase: Awaited<ReturnType<typeof createClient>>,
  user: User
): Promise<void> {
  try {
    const metaBio =
      typeof user.user_metadata?.bio === "string"
        ? user.user_metadata.bio.trim().slice(0, 200)
        : "";
    const metaAvatar =
      typeof user.user_metadata?.avatar_url === "string"
        ? user.user_metadata.avatar_url.trim()
        : "";
    const safeAvatar =
      metaAvatar && isAllowedStorageImageUrl(metaAvatar, ["avatars"])
        ? metaAvatar
        : "";

    if (!metaBio && !safeAvatar) return;

    const { data: existing } = await supabase
      .from("profiles")
      .select("bio, avatar_url")
      .eq("id", user.id)
      .maybeSingle();

    const row = existing as { bio: string | null; avatar_url: string | null } | null;
    if (!row) return;

    const updates: Record<string, string> = {};
    if (!row.bio && metaBio) {
      updates.bio = metaBio;
    }
    if (!row.avatar_url && safeAvatar) {
      updates.avatar_url = safeAvatar;
    }

    if (Object.keys(updates).length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase.from("profiles") as any).update(updates).eq("id", user.id);
    }
  } catch {
    // Non-critical metadata sync
  }
}

export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url);
  const token_hash = searchParams.get("token_hash");
  const type = parseEmailOtpType(searchParams.get("type"));
  const code = searchParams.get("code");
  const next = sanitizeRedirectPath(searchParams.get("next"), "/");

  const supabase = await createClient();

  if (code) {
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error && data.user) {
      await syncConfirmedUserProfileMetadata(supabase, data.user);
      await recordAuditLog({
        actorId: data.user.id,
        action: resolveAuditActionForOtpType(type),
        targetType: "profiles",
        targetId: data.user.id,
        metadata: {
          method: "EMAIL_CONFIRM_CODE",
          otpType: type || "signup",
          email: data.user.email,
        },
      });
      return NextResponse.redirect(`${origin}${next}`);
    }
  }

  if (token_hash && type) {
    const { data, error } = await supabase.auth.verifyOtp({
      type,
      token_hash,
    });
    if (!error && data.user) {
      await syncConfirmedUserProfileMetadata(supabase, data.user);
      await recordAuditLog({
        actorId: data.user.id,
        action: resolveAuditActionForOtpType(type),
        targetType: "profiles",
        targetId: data.user.id,
        metadata: {
          method: "EMAIL_CONFIRM_TOKEN_HASH",
          otpType: type,
          email: data.user.email,
        },
      });
      return NextResponse.redirect(`${origin}${next}`);
    }
  }

  return NextResponse.redirect(
    `${origin}/login?error=${encodeURIComponent("이메일 인증에 실패했거나 만료되었습니다.")}`
  );
}
