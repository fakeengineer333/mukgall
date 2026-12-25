"use server";

import { z } from "zod";
import { revalidatePath, updateTag } from "next/cache";
import { cookies, headers } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient, isServiceRoleConfigured } from "@/lib/supabase/admin";
import { recordAuditLog } from "@/lib/audit";
import { checkRateLimit } from "@/lib/ratelimit";
import { extractClientIp, hashClientIpHmac } from "@/lib/ssrfGuard";
import { isAllowedStorageImageUrl } from "@/lib/urlSafety";
import { POSTS_LIST_TAG } from "@/lib/publicQueries";

const LIKED_COMMENTS_COOKIE = "mukgall_liked_comments";
const MAX_LIKED_COOKIE_IDS = 40;

const commentSchema = z.object({
  content: z.string().max(1000, "댓글은 최대 1,000자까지 작성 가능합니다."),
  image_url: z
    .string()
    .refine(
      (u) => isAllowedStorageImageUrl(u, ["gallery-images"]),
      "허용되지 않은 댓글 이미지 주소입니다."
    )
    .nullable()
    .optional(),
});

export interface CommentState {
  error?: string | null;
  success?: boolean;
}

function parseLikedIdsCookie(raw: string | undefined): number[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isSafeInteger(n) && n > 0)
    .slice(-MAX_LIKED_COOKIE_IDS);
}

export async function createCommentAction(
  postId: number,
  prevState: CommentState,
  formData: FormData
): Promise<CommentState> {
  if (!Number.isSafeInteger(postId) || postId <= 0) {
    return { error: "유효하지 않은 게시글입니다." };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "댓글 작성을 위해 로그인이 필요합니다." };
  }

  const rateLimitResult = await checkRateLimit(
    `comment_create:${user.id}`,
    15,
    60
  );
  if (!rateLimitResult.success) {
    return {
      error: "댓글 작성 요청이 너무 많습니다. 잠시 후 다시 작성해주세요.",
    };
  }

  const content = ((formData.get("content") as string) || "").trim();
  const imageUrlRaw = (formData.get("image_url") as string) || null;
  const imageUrl =
    imageUrlRaw && imageUrlRaw.trim() ? imageUrlRaw.trim() : null;

  if (!content && !imageUrl) {
    return { error: "댓글 내용이나 이미지를 입력해주세요." };
  }

  const validated = commentSchema.safeParse({ content, image_url: imageUrl });
  if (!validated.success) {
    return {
      error:
        validated.error.issues[0]?.message || "입력값이 올바르지 않습니다.",
    };
  }

  // Ensure target post exists and is not soft-deleted
  const { data: targetPost } = await supabase
    .from("posts")
    .select("id")
    .eq("id", postId)
    .is("deleted_at", null)
    .maybeSingle();

  if (!targetPost) {
    return { error: "삭제되었거나 존재하지 않는 게시글입니다." };
  }

  const insertPayload = {
    post_id: postId,
    author_id: user.id,
    content: validated.data.content,
    image_url: validated.data.image_url ?? null,
    like_count: 0,
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: newComment, error } = await (supabase.from("comments") as any)
    .insert(insertPayload)
    .select()
    .single();

  if (error || !newComment) {
    return {
      error: `댓글 작성 실패: ${error?.message || "알 수 없는 오류"}`,
    };
  }

  await recordAuditLog({
    actorId: user.id,
    action: "COMMENT_CREATE",
    targetType: "comments",
    targetId: String(newComment.id),
    metadata: {
      postId,
      contentPreview: validated.data.content.slice(0, 50),
      hasImage: Boolean(validated.data.image_url),
    },
  });

  updateTag(POSTS_LIST_TAG);
  revalidatePath(`/posts/${postId}`);
  return { success: true, error: null };
}

export async function recommendCommentAction(
  commentId: number,
  postId: number
): Promise<{ success: boolean; error?: string; newLikeCount?: number }> {
  try {
    if (
      !Number.isSafeInteger(commentId) ||
      commentId <= 0 ||
      !Number.isSafeInteger(postId) ||
      postId <= 0
    ) {
      return { success: false, error: "유효하지 않은 댓글입니다." };
    }

    const cookieStore = await cookies();
    const legacyCookieKey = `recommended_comment_${commentId}`;
    const likedIds = parseLikedIdsCookie(
      cookieStore.get(LIKED_COMMENTS_COOKIE)?.value
    );

    if (likedIds.includes(commentId) || cookieStore.get(legacyCookieKey)) {
      if (cookieStore.get(legacyCookieKey)) {
        cookieStore.delete(legacyCookieKey);
      }
      return { success: false, error: "이미 추천한 댓글입니다." };
    }

    const headersList = await headers();
    const clientIp = extractClientIp(headersList);
    const ipHash = hashClientIpHmac(clientIp, "comment_like");

    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    const rateKey = user
      ? `recommend_comment:${user.id}`
      : `recommend_comment:ip:${ipHash}`;
    const rateLimit = await checkRateLimit(rateKey, 20, 60);
    if (!rateLimit.success) {
      return {
        success: false,
        error: "추천 요청이 너무 빠릅니다. 잠시 후 다시 시도해주세요.",
      };
    }

    const rpcClient = isServiceRoleConfigured() ? createAdminClient() : supabase;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: rpcRes, error: rpcErr } = await (rpcClient as any).rpc(
      "increment_comment_like",
      {
        p_comment_id: commentId,
        p_ip_hash: ipHash,
        p_user_id: user?.id || null,
      }
    );

    if (rpcErr) {
      if (rpcErr.code === "23505") {
        return { success: false, error: "이미 추천한 댓글입니다." };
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

    const nextIds = [
      ...likedIds.filter((id) => id !== commentId),
      commentId,
    ].slice(-MAX_LIKED_COOKIE_IDS);
    cookieStore.set(LIKED_COMMENTS_COOKIE, nextIds.join(","), {
      maxAge: 60 * 60 * 24 * 30,
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
    });

    revalidatePath(`/posts/${postId}`);
    return { success: true, newLikeCount: parsed.new_like_count };
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "추천 처리 중 오류가 발생했습니다.";
    return { success: false, error: message };
  }
}

export async function deleteCommentAction(
  commentId: number,
  postId: number
): Promise<{ success: boolean; error?: string }> {
  if (
    !Number.isSafeInteger(commentId) ||
    commentId <= 0 ||
    !Number.isSafeInteger(postId) ||
    postId <= 0
  ) {
    return { success: false, error: "유효하지 않은 요청입니다." };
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
  const { data: comment, error: fetchErr } = await (db.from("comments") as any)
    .select("id, author_id, deleted_at")
    .eq("id", commentId)
    .maybeSingle();

  if (fetchErr || !comment) {
    return { success: false, error: "댓글을 찾을 수 없습니다." };
  }

  if (comment.deleted_at !== null) {
    return { success: false, error: "이미 삭제된 댓글입니다." };
  }

  if (comment.author_id !== user.id && !isAdmin) {
    return {
      success: false,
      error: "본인이 작성한 댓글만 삭제할 수 있습니다.",
    };
  }

  const updateData = { deleted_at: new Date().toISOString() };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: updateErr } = await (supabase.from("comments") as any)
    .update(updateData)
    .eq("id", commentId)
    .is("deleted_at", null);

  if (updateErr) {
    return { success: false, error: `댓글 삭제 실패: ${updateErr.message}` };
  }

  await recordAuditLog({
    actorId: user.id,
    action: "COMMENT_DELETE",
    targetType: "comments",
    targetId: String(commentId),
    metadata: { postId, is_admin: isAdmin },
  });

  updateTag(POSTS_LIST_TAG);
  revalidatePath(`/posts/${postId}`);
  return { success: true };
}

export async function restoreCommentAction(
  commentId: number,
  postId: number
): Promise<{ success: boolean; error?: string }> {
  if (
    !Number.isSafeInteger(commentId) ||
    commentId <= 0 ||
    !Number.isSafeInteger(postId) ||
    postId <= 0
  ) {
    return { success: false, error: "유효하지 않은 요청입니다." };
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
    return { success: false, error: "관리자만 댓글을 복구할 수 있습니다." };
  }

  const db = isServiceRoleConfigured() ? createAdminClient() : supabase;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (db.from("comments") as any)
    .update({ deleted_at: null })
    .eq("id", commentId);

  if (error) {
    return { success: false, error: error.message };
  }

  await recordAuditLog({
    actorId: user.id,
    action: "COMMENT_RESTORE",
    targetType: "comments",
    targetId: String(commentId),
    metadata: { postId },
  });

  updateTag(POSTS_LIST_TAG);
  revalidatePath(`/posts/${postId}`);
  return { success: true };
}
