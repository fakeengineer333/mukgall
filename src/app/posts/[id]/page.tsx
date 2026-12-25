import { cache } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { headers } from "next/headers";
import { after } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getAuthProfile, getAuthUser } from "@/lib/auth";
import { recordPostViewServer } from "@/lib/postViews";
import { extractClientIp, hashClientIpHmac } from "@/lib/ssrfGuard";
import { PostDetailView } from "@/components/gallery/PostDetailView";
import { Post, Comment } from "@/types";

interface PostPageProps {
  params: Promise<{ id: string }>;
}

function parseValidPostId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

const getPostById = cache(async (postId: number) => {
  const supabase = await createClient();
  return supabase
    .from("posts")
    .select("*, author:profiles(*)")
    .eq("id", postId)
    .single();
});

export async function generateMetadata({
  params,
}: PostPageProps): Promise<Metadata> {
  const resolvedParams = await params;
  const postId = parseValidPostId(resolvedParams.id);
  if (postId === null) {
    return { title: "게시글" };
  }

  const { data: post, error } = await getPostById(postId);
  const typedPost = post as unknown as Post | null;

  if (error || !typedPost || typedPost.deleted_at) {
    return { title: "게시글을 찾을 수 없습니다" };
  }

  const normalizedContent = (typedPost.content || "")
    .replace(/\s+/g, " ")
    .trim();
  const description = normalizedContent
    ? normalizedContent.length > 140
      ? `${normalizedContent.slice(0, 140)}...`
      : normalizedContent
    : "묵호 커뮤니티 사이트";

  return {
    title: typedPost.title,
    description,
    openGraph: {
      title: `${typedPost.title} - 묵호 갤러리`,
      description,
      images:
        Array.isArray(typedPost.image_urls) && typedPost.image_urls.length > 0
          ? [typedPost.image_urls[0]]
          : undefined,
    },
  };
}

export default async function PostDetailPage({ params }: PostPageProps) {
  const resolvedParams = await params;
  const postId = parseValidPostId(resolvedParams.id);

  if (postId === null) {
    notFound();
  }

  const supabase = await createClient();

  const [
    userProfile,
    user,
    { data: post, error },
    { data: comments },
    headersList,
  ] = await Promise.all([
    getAuthProfile(),
    getAuthUser(),
    getPostById(postId),
    supabase
      .from("comments")
      .select("*, author:profiles(*)")
      .eq("post_id", postId)
      .order("created_at", { ascending: true }),
    headers(),
  ]);

  if (error || !post) {
    notFound();
  }

  const typedPost = post as unknown as Post;
  const isAdmin = userProfile?.role === "ADMIN";

  if (typedPost.deleted_at && !isAdmin) {
    notFound();
  }

  // Only count views on active (non-deleted) posts
  if (!typedPost.deleted_at) {
    const clientIp = extractClientIp(headersList);
    const today = new Date().toISOString().slice(0, 10);
    const ipHash = hashClientIpHmac(clientIp, `view:${today}`);
    const viewerUserId = user?.id || null;

    after(() => recordPostViewServer(postId, ipHash, viewerUserId));
  }

  const typedComments = (comments || []) as unknown as Comment[];

  return (
    <div className="py-4">
      <PostDetailView
        post={typedPost}
        comments={typedComments}
        currentUserId={user?.id || null}
        currentUserRole={userProfile?.role || null}
        currentUserProfile={userProfile || null}
      />
    </div>
  );
}
