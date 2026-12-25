"use server";

import { z } from "zod";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient, isServiceRoleConfigured } from "@/lib/supabase/admin";
import { recordAuditLog } from "@/lib/audit";
import { checkRateLimit } from "@/lib/ratelimit";
import { extractClientIp } from "@/lib/ssrfGuard";
import {
  escapeLikePattern,
  isAllowedStorageImageUrl,
  isValidUuid,
  sanitizeRedirectPath,
} from "@/lib/urlSafety";

const RESERVED_USERNAMES = [
  "묵호",
  "mukho",
  "admin",
  "운영자",
  "관리자",
  "administrator",
  "root",
];

function isReservedUsername(username: string): boolean {
  const clean = username.trim().toLowerCase();
  return RESERVED_USERNAMES.some(
    (reserved) => clean === reserved.toLowerCase()
  );
}

const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

const usernameFieldSchema = z
  .string()
  .min(2, "닉네임은 최소 2자 이상이어야 합니다.")
  .max(20, "닉네임은 최대 20자까지 가능합니다.")
  .regex(
    /^[a-zA-Z0-9가-힣_-]+$/,
    "닉네임에는 영문, 한글, 숫자, -, _만 사용할 수 있습니다."
  );

const avatarFieldSchema = z
  .string()
  .refine(
    (val) => val === "" || isAllowedStorageImageUrl(val, ["avatars"]),
    "허용되지 않은 프로필 이미지 주소입니다."
  )
  .optional();

const loginSchema = z.object({
  email: z
    .string()
    .email("올바른 이메일 주소를 입력해주세요.")
    .regex(
      EMAIL_REGEX,
      "올바른 이메일 형식(예: user@example.com)을 입력해주세요."
    ),
  password: z.string().min(6, "비밀번호는 최소 6자 이상이어야 합니다."),
});

const signupSchema = z.object({
  email: z
    .string()
    .email("올바른 이메일 주소를 입력해주세요.")
    .regex(
      EMAIL_REGEX,
      "올바른 이메일 형식(예: user@example.com)을 입력해주세요."
    ),
  password: z.string().min(6, "비밀번호는 최소 6자 이상이어야 합니다."),
  username: usernameFieldSchema,
  bio: z
    .string()
    .max(200, "한 줄 소개는 최대 200자까지 가능합니다.")
    .optional(),
  avatar_url: avatarFieldSchema,
});

export interface AuthState {
  error?: string | null;
  success?: boolean;
  needsVerification?: boolean;
  email?: string;
  username?: string;
  bio?: string;
  avatar_url?: string;
}

export async function checkUsernameAvailabilityAction(
  username: string,
  currentUserId?: string
): Promise<{ available: boolean; message: string }> {
  const headersList = await headers();
  const clientIp = extractClientIp(headersList);
  const ipLimit = await checkRateLimit(`check_username_ip:${clientIp}`, 30, 60);
  if (!ipLimit.success) {
    return {
      available: false,
      message: "요청이 너무 많습니다. 잠시 후 다시 시도해주세요.",
    };
  }

  const trimmed = username.trim();
  if (!trimmed) {
    return { available: false, message: "닉네임을 입력해주세요." };
  }

  if (trimmed.length < 2 || trimmed.length > 20) {
    return {
      available: false,
      message: "닉네임은 2자 이상 20자 이하여야 합니다.",
    };
  }

  if (!/^[a-zA-Z0-9가-힣_-]+$/.test(trimmed)) {
    return {
      available: false,
      message: "영문, 한글, 숫자, -, _만 사용할 수 있습니다.",
    };
  }

  if (isReservedUsername(trimmed)) {
    return {
      available: false,
      message: "생성할 수 없는 닉네임입니다.",
    };
  }

  const supabase = await createClient();
  let query = supabase
    .from("profiles")
    .select("id")
    .ilike("username", escapeLikePattern(trimmed));

  if (currentUserId && isValidUuid(currentUserId)) {
    query = query.neq("id", currentUserId);
  }

  const { data } = await query.maybeSingle();

  if (data) {
    return { available: false, message: "이미 사용 중인 닉네임입니다." };
  }

  return { available: true, message: "사용 가능한 닉네임입니다." };
}

export async function checkEmailAvailabilityAction(
  email: string
): Promise<{ available: boolean; message: string }> {
  const headersList = await headers();
  const clientIp = extractClientIp(headersList);
  const ipLimit = await checkRateLimit(`check_email_ip:${clientIp}`, 15, 60);
  if (!ipLimit.success) {
    return {
      available: false,
      message: "확인 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.",
    };
  }

  const trimmed = email.trim();
  if (!trimmed) {
    return { available: false, message: "이메일을 입력해주세요." };
  }

  if (!EMAIL_REGEX.test(trimmed)) {
    return {
      available: false,
      message: "올바른 이메일 형식(예: user@example.com)을 입력해주세요.",
    };
  }

  if (isServiceRoleConfigured()) {
    try {
      const adminClient = createAdminClient();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: exists, error } = await (adminClient as any).rpc(
        "check_email_exists",
        {
          p_email: trimmed,
        }
      );

      if (!error && typeof exists === "boolean") {
        if (exists) {
          return { available: false, message: "이미 가입된 이메일입니다." };
        }
        return { available: true, message: "가입 가능한 이메일입니다." };
      }
    } catch (e) {
      console.warn("[checkEmailAvailability] RPC check notice:", e);
    }
  }

  return { available: true, message: "가입 가능한 이메일입니다." };
}

export async function loginAction(
  prevState: AuthState,
  formData: FormData
): Promise<AuthState> {
  const email = (formData.get("email") as string)?.trim();
  const password = formData.get("password") as string;
  const redirectTo = sanitizeRedirectPath(
    formData.get("redirectTo") as string | null,
    "/"
  );

  const validated = loginSchema.safeParse({ email, password });
  if (!validated.success) {
    return {
      error:
        validated.error.issues[0]?.message || "입력값이 올바르지 않습니다.",
    };
  }

  const headersList = await headers();
  const clientIp = extractClientIp(headersList);

  // Compound Rate Limiting on Login: per-IP + per-email
  const [ipLimit, emailLimit] = await Promise.all([
    checkRateLimit(`login_ip:${clientIp}`, 20, 60),
    checkRateLimit(`login:${email.toLowerCase()}`, 10, 60),
  ]);

  if (!ipLimit.success || !emailLimit.success) {
    return {
      error: "로그인 시도가 너무 많습니다. 1분 후 다시 시도해주세요.",
    };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error) {
    if (error.message.toLowerCase().includes("email not confirmed")) {
      return {
        error:
          "이메일 인증이 완료되지 않았습니다. 이메일에서 인증 링크 또는 코드를 확인해주세요.",
        needsVerification: true,
        email,
      };
    }
    return {
      error: "이메일 또는 비밀번호가 올바르지 않습니다.",
    };
  }

  if (data.user) {
    await recordAuditLog({
      actorId: data.user.id,
      action: "AUTH_LOGIN",
      targetType: "profiles",
      targetId: data.user.id,
      metadata: { email: data.user.email },
    });
  }

  revalidatePath("/", "layout");
  redirect(redirectTo);
}

export async function signupAction(
  prevState: AuthState,
  formData: FormData
): Promise<AuthState> {
  const email = (formData.get("email") as string)?.trim();
  const password = formData.get("password") as string;
  const username = (formData.get("username") as string)?.trim();
  const bio = ((formData.get("bio") as string) || "").trim();
  const avatar_url = ((formData.get("avatar_url") as string) || "").trim();
  const redirectTo = sanitizeRedirectPath(
    formData.get("redirectTo") as string | null,
    "/"
  );

  const validated = signupSchema.safeParse({
    email,
    password,
    username,
    bio,
    avatar_url: avatar_url || undefined,
  });

  if (!validated.success) {
    return {
      error:
        validated.error.issues[0]?.message || "입력값이 올바르지 않습니다.",
    };
  }

  const headersList = await headers();
  const clientIp = extractClientIp(headersList);

  const [ipLimit, emailLimit] = await Promise.all([
    checkRateLimit(`signup_ip:${clientIp}`, 10, 300),
    checkRateLimit(`signup:${email.toLowerCase()}`, 5, 300),
  ]);

  if (!ipLimit.success || !emailLimit.success) {
    return {
      error: "회원가입 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.",
    };
  }

  if (isReservedUsername(username)) {
    return {
      error: "생성할 수 없는 닉네임입니다.",
    };
  }

  const supabase = await createClient();

  // Case-insensitive literal duplicate check (escaping LIKE wildcards _ and %)
  const { data: existingProfile } = await supabase
    .from("profiles")
    .select("id")
    .ilike("username", escapeLikePattern(username))
    .maybeSingle();

  if (existingProfile) {
    return {
      error: "이미 사용 중인 닉네임입니다. 다른 닉네임을 입력해주세요.",
    };
  }

  if (isServiceRoleConfigured()) {
    try {
      const adminClient = createAdminClient();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: exists } = await (adminClient as any).rpc(
        "check_email_exists",
        {
          p_email: email,
        }
      );
      if (exists === true) {
        return { error: "이미 가입된 이메일 주소입니다. 로그인해주세요." };
      }
    } catch {}
  }

  const userRole = "USER";
  const safeAvatarUrl =
    avatar_url && isAllowedStorageImageUrl(avatar_url, ["avatars"])
      ? avatar_url
      : null;

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      data: {
        username,
        bio: bio || null,
        avatar_url: safeAvatarUrl,
        role: userRole,
      },
      emailRedirectTo: `${appUrl}/auth/callback?next=${encodeURIComponent(redirectTo)}`,
    },
  });

  if (error) {
    if (
      error.message.toLowerCase().includes("already registered") ||
      error.message.toLowerCase().includes("user already exists")
    ) {
      return { error: "이미 가입된 이메일 주소입니다. 로그인해주세요." };
    }
    return { error: error.message || "회원가입에 실패했습니다." };
  }

  if (
    data.user &&
    Array.isArray(data.user.identities) &&
    data.user.identities.length === 0
  ) {
    return { error: "이미 가입된 이메일 주소입니다. 로그인해주세요." };
  }

  if (data.user) {
    if (!data.session) {
      return {
        success: true,
        needsVerification: true,
        email,
        username,
        bio,
        avatar_url: safeAvatarUrl || "",
      };
    }

    if (isServiceRoleConfigured()) {
      const supabaseAdmin = createAdminClient();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: upsertErr } = await (supabaseAdmin.from("profiles") as any).upsert({
        id: data.user.id,
        username,
        role: userRole,
        bio: bio || null,
        avatar_url: safeAvatarUrl,
      });
      if (upsertErr) {
        console.warn("[Signup] Profile upsert warning:", upsertErr.message);
      }
    }

    await recordAuditLog({
      actorId: data.user.id,
      action: "AUTH_SIGNUP",
      targetType: "profiles",
      targetId: data.user.id,
      metadata: { email, username, role: userRole },
    });

    revalidatePath("/", "layout");
    redirect(redirectTo);
  }

  return { error: "회원가입 처리 중 문제가 발생했습니다." };
}

export async function verifySignupOtpAction(
  prevState: AuthState,
  formData: FormData
): Promise<AuthState> {
  const email = (formData.get("email") as string)?.trim();
  const token = (formData.get("token") as string)?.trim();
  const redirectTo = sanitizeRedirectPath(
    formData.get("redirectTo") as string | null,
    "/"
  );

  if (!email || !token || !EMAIL_REGEX.test(email)) {
    return {
      ...prevState,
      error: "이메일과 인증 코드를 올바르게 입력해주세요.",
    };
  }

  const headersList = await headers();
  const clientIp = extractClientIp(headersList);
  const [ipLimit, emailLimit] = await Promise.all([
    checkRateLimit(`verify_otp_ip:${clientIp}`, 15, 300),
    checkRateLimit(`verify_otp:${email.toLowerCase()}`, 10, 300),
  ]);

  if (!ipLimit.success || !emailLimit.success) {
    return {
      ...prevState,
      error: "인증 시도가 너무 많습니다. 잠시 후 다시 시도해주세요.",
    };
  }

  const supabase = await createClient();

  let { data, error } = await supabase.auth.verifyOtp({
    email,
    token,
    type: "signup",
  });

  if (error) {
    const fallbackRes = await supabase.auth.verifyOtp({
      email,
      token,
      type: "email",
    });
    data = fallbackRes.data;
    error = fallbackRes.error;
  }

  if (error || !data.user) {
    return {
      ...prevState,
      error: "인증 코드가 올바르지 않거나 만료되었습니다.",
    };
  }

  const user = data.user;

  // Prefer server-stored user_metadata from signupAction over client hidden inputs
  const metaUsername =
    typeof user.user_metadata?.username === "string"
      ? user.user_metadata.username.trim()
      : "";
  const metaBio =
    typeof user.user_metadata?.bio === "string"
      ? user.user_metadata.bio.trim().slice(0, 200)
      : null;
  const metaAvatarRaw =
    typeof user.user_metadata?.avatar_url === "string"
      ? user.user_metadata.avatar_url.trim()
      : "";
  const safeAvatarUrl =
    metaAvatarRaw && isAllowedStorageImageUrl(metaAvatarRaw, ["avatars"])
      ? metaAvatarRaw
      : null;

  // Fetch existing profile created by handle_new_user trigger so we never overwrite an existing role or valid username with unvalidated data
  const { data: existingProfile } = await supabase
    .from("profiles")
    .select("id, username, role, bio, avatar_url")
    .eq("id", user.id)
    .maybeSingle();

  const typedExisting = existingProfile as {
    id: string;
    username: string;
    role: "USER" | "ADMIN";
    bio: string | null;
    avatar_url: string | null;
  } | null;

  let finalUsername = typedExisting?.username || metaUsername;
  if (
    !typedExisting &&
    (!usernameFieldSchema.safeParse(finalUsername).success ||
      isReservedUsername(finalUsername))
  ) {
    finalUsername = `user_${user.id.slice(0, 8)}`;
  }

  if (!typedExisting) {
    const { data: dup } = await supabase
      .from("profiles")
      .select("id")
      .ilike("username", escapeLikePattern(finalUsername))
      .neq("id", user.id)
      .maybeSingle();
    if (dup) {
      finalUsername = `${finalUsername.slice(0, 13)}_${user.id.slice(0, 6)}`;
    }
  }

  if (isServiceRoleConfigured()) {
    const supabaseAdmin = createAdminClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: upsertErr } = await (supabaseAdmin.from("profiles") as any).upsert({
      id: user.id,
      username: finalUsername,
      role: typedExisting?.role || "USER",
      bio: typedExisting?.bio ?? metaBio,
      avatar_url: typedExisting?.avatar_url ?? safeAvatarUrl,
    });
    if (upsertErr) {
      console.warn("[VerifyOtp] Profile sync warning:", upsertErr.message);
    }
  }

  await recordAuditLog({
    actorId: user.id,
    action: "AUTH_SIGNUP",
    targetType: "profiles",
    targetId: user.id,
    metadata: {
      email,
      username: finalUsername,
      role: typedExisting?.role || "USER",
      method: "OTP_VERIFIED",
    },
  });

  revalidatePath("/", "layout");
  redirect(redirectTo);
}

export async function resendSignupOtpAction(
  email: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const cleanEmail = email.trim().toLowerCase();
    if (!EMAIL_REGEX.test(cleanEmail)) {
      return { success: false, error: "올바른 이메일 주소를 입력해주세요." };
    }

    const headersList = await headers();
    const clientIp = extractClientIp(headersList);

    const [ipLimit, emailLimit] = await Promise.all([
      checkRateLimit(`resend_otp_ip:${clientIp}`, 6, 300),
      checkRateLimit(`resend_otp:${cleanEmail}`, 3, 300),
    ]);

    if (!ipLimit.success || !emailLimit.success) {
      return {
        success: false,
        error: "인증 코드 재발송 요청이 너무 많습니다. 5분 후 다시 시도해주세요.",
      };
    }

    const supabase = await createClient();
    const { error } = await supabase.auth.resend({
      type: "signup",
      email: cleanEmail,
    });

    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "인증 코드 재발송 중 오류가 발생했습니다.";
    return { success: false, error: message };
  }
}

export async function logoutAction(): Promise<void> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (user) {
    await recordAuditLog({
      actorId: user.id,
      action: "AUTH_LOGOUT",
      targetType: "profiles",
      targetId: user.id,
      metadata: { email: user.email },
    });
  }

  await supabase.auth.signOut();
  revalidatePath("/", "layout");
  redirect("/");
}
