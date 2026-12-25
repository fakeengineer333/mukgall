"use server";

import { z } from "zod";
import { headers, cookies } from "next/headers";
import { revalidatePath, updateTag } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient, isServiceRoleConfigured } from "@/lib/supabase/admin";
import { recordAuditLog } from "@/lib/audit";
import { checkRateLimit } from "@/lib/ratelimit";
import { verifyTurnstileToken } from "@/lib/turnstile";
import { extractClientIp, hashClientIpHmac } from "@/lib/ssrfGuard";
import { isAllowedStorageImageUrl } from "@/lib/urlSafety";
import { recordPostViewServer } from "@/lib/postViews";
import { POSTS_LIST_TAG } from "@/lib/publicQueries";
import { Post, Comment } from "@/types";

const LIKED_POSTS_COOKIE = "mukgall_liked_posts";
const MAX_LIKED_COOKIE_IDS = 40;

const postSchema = z.object({
  title: z
    .string()
    .min(2, "제목은 최소 2자 이상이어야 합니다.")
    .max(200, "제목은 최대 200자까지 가능합니다."),
  content: z
    .string()
    .min(1, "내용을 입력해주세요.")
    .max(20000, "본문은 최대 20,000자까지 작성 가능합니다."),
  image_urls: z
    .array(
      z
        .string()
        .refine(
          (u) => isAllowedStorageImageUrl(u, ["gallery-images"]),
          "허용되지 않은 이미지 주소입니다."
        )
    )
    .max(20, "이미지는 최대 20장까지 등록할 수 있습니다.")
    .optional()
    .default([]),
});

export interface PostFormState {
  error?: string | null;
  success?: boolean;
  postId?: number;
}

function parseLikedIdsCookie(raw: string | undefined): number[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isSafeInteger(n) && n > 0)
    .slice(-MAX_LIKED_COOKIE_IDS);
}

export async function createPostAction(
  prevState: PostFormState,
  formData: FormData
): Promise<PostFormState> {
  const headersList = await headers();
  const clientIp = extractClientIp(headersList);

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "로그인이 필요합니다." };
  }

  const rateLimitResult = await checkRateLimit(`post_create:${user.id}`, 5, 60);
  if (!rateLimitResult.success) {
    return {
      error: "게시글 작성 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.",
    };
  }

  const turnstileToken = formData.get("turnstile_token") as string | null;
  const isTurnstileValid = await verifyTurnstileToken(turnstileToken, clientIp);
  if (!isTurnstileValid) {
    return {
      error:
        "보안 검증(Turnstile)에 실패했습니다. 새로고침 후 다시 시도해주세요.",
    };
  }

  const title = ((formData.get("title") as string) || "").trim();
  const content = (formData.get("content") as string) || "";
  const imageUrlsRaw = (formData.get("image_urls") as string) || "[]";

  let imageUrls: unknown = [];
  try {
    imageUrls = JSON.parse(imageUrlsRaw);
  } catch {
    return { error: "이미지 목록 형식이 올바르지 않습니다." };
  }

  const validated = postSchema.safeParse({
    title,
    content,
    image_urls: imageUrls,
  });

  if (!validated.success) {
    return {
      error:
        validated.error.issues[0]?.message || "입력 정보가 올바르지 않습니다.",
    };
  }

  const isNoticeRaw =
    formData.get("is_notice") === "true" || formData.get("is_notice") === "on";
  const { data: userProfile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();

  const isAdmin = (userProfile as { role?: string } | null)?.role === "ADMIN";
  const isNotice = isAdmin ? isNoticeRaw : false;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: newPost, error } = await (supabase.from("posts") as any)
    .insert({
      author_id: user.id,
      title: validated.data.title,
      content: validated.data.content,
      image_urls: validated.data.image_urls,
      is_notice: isNotice,
      like_count: 0,
    })
    .select()
    .single();

  if (error || !newPost) {
    return {
      error: `게시글 등록 실패: ${error?.message || "알 수 없는 오류"}`,
    };
  }

  await recordAuditLog({
    actorId: user.id,
    action: "POST_CREATE",
    targetType: "posts",
    targetId: String(newPost.id),
    metadata: {
      title: validated.data.title,
      imageCount: validated.data.image_urls.length,
      isNotice,
    },
  });

  updateTag(POSTS_LIST_TAG);
  revalidatePath("/");
  redirect(`/posts/${newPost.id}`);
}

export async function updatePostAction(
  prevState: PostFormState,
  formData: FormData
): Promise<PostFormState> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "로그인이 필요합니다." };
  }

  const rateLimit = await checkRateLimit(`post_update:${user.id}`, 10, 60);
  if (!rateLimit.success) {
    return {
      error: "게시글 수정 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.",
    };
  }

  const postId = Number(formData.get("post_id"));
  if (!Number.isSafeInteger(postId) || postId <= 0) {
    return { error: "유효하지 않은 게시글 번호입니다." };
  }

  const title = ((formData.get("title") as string) || "").trim();
  const content = (formData.get("content") as string) || "";
  const imageUrlsRaw = (formData.get("image_urls") as string) || "[]";

  let imageUrls: unknown = [];
  try {
    imageUrls = JSON.parse(imageUrlsRaw);
  } catch {
    return { error: "이미지 목록 형식이 올바르지 않습니다." };
  }

  const validated = postSchema.safeParse({
    title,
    content,
    image_urls: imageUrls,
  });

  if (!validated.success) {
    return {
      error:
        validated.error.issues[0]?.message || "입력 정보가 올바르지 않습니다.",
    };
  }

  // Fetch active (non-deleted) post via authenticated client (respects RLS)
  const { data: post, error: fetchErr } = await supabase
    .from("posts")
    .select("id, author_id, is_notice, deleted_at")
    .eq("id", postId)
    .is("deleted_at", null)
    .maybeSingle();

  const typedPost = post as Pick<
    Post,
    "id" | "author_id" | "is_notice" | "deleted_at"
  > | null;

  if (fetchErr || !typedPost || typedPost.deleted_at !== null) {
    return { error: "삭제되었거나 존재하지 않는 게시글입니다." };
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();

  const isAdmin = (profile as { role?: string } | null)?.role === "ADMIN";
  if (typedPost.author_id !== user.id && !isAdmin) {
    return { error: "게시글 수정 권한이 없습니다. (작성자 본인만 수정 가능)" };
  }

  const isNoticeRaw =
    formData.get("is_notice") === "true" || formData.get("is_notice") === "on";
  const isNoticeToUpdate = isAdmin ? isNoticeRaw : Boolean(typedPost.is_notice);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase.from("posts") as any)
    .update({
      title: validated.data.title,
      content: validated.data.content,
      image_urls: validated.data.image_urls,
      is_notice: isNoticeToUpdate,
      updated_at: new Date().toISOString(),
    })
    .eq("id", postId)
    .is("deleted_at", null);

  if (error) {
    return { error: `게시글 수정 실패: ${error.message}` };
  }

  await recordAuditLog({
    actorId: user.id,
    action: "POST_UPDATE",
    targetType: "posts",
    targetId: String(postId),
    metadata: {
      title: validated.data.title,
      imageCount: validated.data.image_urls.length,
      isNotice: isNoticeToUpdate,
    },
  });

  updateTag(POSTS_LIST_TAG);
  revalidatePath(`/posts/${postId}`);
  revalidatePath("/");
  redirect(`/posts/${postId}`);
}

export async function recommendPostAction(
  postId: number
): Promise<{ success: boolean; error?: string; newLikeCount?: number }> {
  try {
    if (!Number.isSafeInteger(postId) || postId <= 0) {
      return { success: false, error: "유효하지 않은 게시글입니다." };
    }

    const cookieStore = await cookies();
    const legacyCookieKey = `recommended_post_${postId}`;
    const likedIds = parseLikedIdsCookie(
      cookieStore.get(LIKED_POSTS_COOKIE)?.value
    );

    if (likedIds.includes(postId) || cookieStore.get(legacyCookieKey)) {
      if (cookieStore.get(legacyCookieKey)) {
        cookieStore.delete(legacyCookieKey);
      }
      return { success: false, error: "이미 추천한 게시글입니다." };
    }

    const headersList = await headers();
    const clientIp = extractClientIp(headersList);
    const ipHash = hashClientIpHmac(clientIp, "post_like");

    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    const idKey = user ? user.id : `ip:${ipHash}`;
    const rateLimitRes = await checkRateLimit(
      `post_recommend:${idKey}`,
      20,
      60
    );
    if (!rateLimitRes.success) {
      return { success: false, error: "추천 요청이 너무 빠릅니다." };
    }

    const rpcClient = isServiceRoleConfigured() ? createAdminClient() : supabase;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: rpcRes, error: rpcErr } = await (rpcClient as any).rpc(
      "increment_post_like",
      {
        p_post_id: postId,
        p_ip_hash: ipHash,
        p_user_id: user?.id || null,
      }
    );

    if (rpcErr) {
      if (rpcErr.code === "23505") {
        return { success: false, error: "이미 추천한 게시글입니다." };
      }
      return {
        success: false,
        error: "추천 처리 중 오류가 발생했습니다.",
      };
    }

    if (!rpcRes) {
      return { success: false, error: "추천 처리 결과를 확인할 수 없습니다." };
    }

    const parsed = typeof rpcRes === "string" ? JSON.parse(rpcRes) : rpcRes;
    if (!parsed.success) {
      return { success: false, error: parsed.error || "추천할 수 없습니다." };
    }

    const nextIds = [...likedIds.filter((id) => id !== postId), postId].slice(
      -MAX_LIKED_COOKIE_IDS
    );
    cookieStore.set(LIKED_POSTS_COOKIE, nextIds.join(","), {
      maxAge: 60 * 60 * 24 * 30,
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
    });

    updateTag(POSTS_LIST_TAG);
    revalidatePath(`/posts/${postId}`);
    revalidatePath("/");
    return { success: true, newLikeCount: parsed.new_like_count };
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "추천 처리 중 오류가 발생했습니다.";
    return { success: false, error: message };
  }
}

export async function deletePostAction(
  postId: number
): Promise<{ success: boolean; error?: string }> {
  if (!Number.isSafeInteger(postId) || postId <= 0) {
    return { success: false, error: "유효하지 않은 게시글입니다." };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { success: false, error: "로그인이 필요합니다." };
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();

  const isAdmin = (profile as { role?: string } | null)?.role === "ADMIN";
  const db = isServiceRoleConfigured() ? createAdminClient() : supabase;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: post, error: fetchErr } = await (db.from("posts") as any)
    .select("id, author_id, deleted_at")
    .eq("id", postId)
    .maybeSingle();

  if (fetchErr || !post) {
    return { success: false, error: "게시글을 찾을 수 없습니다." };
  }

  if (post.deleted_at !== null) {
    return { success: false, error: "이미 삭제된 게시글입니다." };
  }

  if (post.author_id !== user.id && !isAdmin) {
    return {
      success: false,
      error: "본인이 작성한 게시글만 삭제할 수 있습니다.",
    };
  }

  const updateData = { deleted_at: new Date().toISOString() };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: updateErr } = await (supabase.from("posts") as any)
    .update(updateData)
    .eq("id", postId)
    .is("deleted_at", null);

  if (updateErr) {
    return { success: false, error: `게시글 삭제 실패: ${updateErr.message}` };
  }

  await recordAuditLog({
    actorId: user.id,
    action: "POST_DELETE",
    targetType: "posts",
    targetId: String(postId),
    metadata: { is_admin: isAdmin },
  });

  updateTag(POSTS_LIST_TAG);
  revalidatePath("/");
  return { success: true };
}

export async function restorePostAction(
  postId: number
): Promise<{ success: boolean; error?: string }> {
  if (!Number.isSafeInteger(postId) || postId <= 0) {
    return { success: false, error: "유효하지 않은 게시글입니다." };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { success: false, error: "로그인이 필요합니다." };
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();

  const isAdmin = (profile as { role?: string } | null)?.role === "ADMIN";
  if (!isAdmin) {
    return { success: false, error: "관리자만 복구할 수 있습니다." };
  }

  const db = isServiceRoleConfigured() ? createAdminClient() : supabase;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (db.from("posts") as any)
    .update({ deleted_at: null })
    .eq("id", postId);

  if (error) {
    return { success: false, error: error.message };
  }

  await recordAuditLog({
    actorId: user.id,
    action: "POST_RESTORE",
    targetType: "posts",
    targetId: String(postId),
  });

  updateTag(POSTS_LIST_TAG);
  revalidatePath("/");
  revalidatePath(`/posts/${postId}`);
  return { success: true };
}

export async function incrementViewCount(postId: number): Promise<void> {
  try {
    if (!Number.isSafeInteger(postId) || postId <= 0) return;

    const headersList = await headers();
    const clientIp = extractClientIp(headersList);
    const rateLimit = await checkRateLimit(`post_view:${clientIp}`, 60, 60);
    if (!rateLimit.success) return;

    const today = new Date().toISOString().slice(0, 10);
    const ipHash = hashClientIpHmac(clientIp, `view:${today}`);

    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    await recordPostViewServer(postId, ipHash, user?.id || null);
  } catch (err) {
    console.warn("[ViewCount] Exception incrementing post view:", err);
  }
}

export async function fetchUserActivityAction(): Promise<{
  posts: Post[];
  comments: Comment[];
}> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) return { posts: [], comments: [] };

  const [userPostsRes, userCommentsRes] = await Promise.all([
    supabase
      .from("posts")
      .select("*")
      .eq("author_id", user.id)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(100),
    supabase
      .from("comments")
      .select("*")
      .eq("author_id", user.id)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(100),
  ]);

  return {
    posts: (userPostsRes.data || []) as Post[],
    comments: (userCommentsRes.data || []) as Comment[],
  };
}
