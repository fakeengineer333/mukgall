import { createClient } from "@/lib/supabase/client";
import { extractChatImagePath } from "@/lib/urlSafety";

export type StorageBucket = "avatars" | "gallery-images" | "chat-images";

const ALLOWED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const CHAT_SIGNED_URL_TTL_SECONDS = 60 * 60 * 6; // 6 hours

/**
 * Upload a file to a Supabase Storage bucket.
 * For private `chat-images`, returns a short-lived signed URL for immediate rendering.
 */
export async function uploadImageToStorage(
  bucket: StorageBucket,
  path: string,
  file: File | Blob
): Promise<{ url: string | null; path?: string; error: string | null }> {
  try {
    if (file.type && !ALLOWED_IMAGE_MIMES.has(file.type)) {
      return {
        url: null,
        error: "JPG, PNG, WebP, GIF 형식의 이미지만 업로드할 수 있습니다.",
      };
    }

    const maxBytes = bucket === "avatars" ? 5 * 1024 * 1024 : 10 * 1024 * 1024;
    if (file.size > maxBytes) {
      return {
        url: null,
        error: `파일 크기는 최대 ${Math.floor(maxBytes / (1024 * 1024))}MB까지 허용됩니다.`,
      };
    }

    const supabase = createClient();

    // Sanitize path and prevent directory traversal
    const sanitizedPath = path
      .replace(/[^a-zA-Z0-9/._-]/g, "_")
      .replace(/\.{2,}/g, "_")
      .replace(/^\/+/, "");

    const { data, error } = await supabase.storage
      .from(bucket)
      .upload(sanitizedPath, file, {
        cacheControl: "3600",
        upsert: false,
      });

    if (error) {
      console.error(`[Storage Error] Upload to ${bucket} failed:`, error);
      return { url: null, error: error.message };
    }

    if (bucket === "chat-images") {
      const { data: signedData } = await supabase.storage
        .from("chat-images")
        .createSignedUrl(data.path, CHAT_SIGNED_URL_TTL_SECONDS);

      if (signedData?.signedUrl) {
        return { url: signedData.signedUrl, path: data.path, error: null };
      }
    }

    const {
      data: { publicUrl },
    } = supabase.storage.from(bucket).getPublicUrl(data.path);

    return { url: publicUrl, path: data.path, error: null };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Unknown storage upload error";
    console.error(`[Storage Exception] Upload to ${bucket} failed:`, err);
    return { url: null, error: message };
  }
}

/**
 * Resolves a single `chat-images` reference into a signed URL on the client
 * (used for incoming Realtime messages/room avatar updates).
 */
export async function resolveClientChatImageUrl(
  rawUrl: string | null | undefined
): Promise<string | null> {
  if (!rawUrl) return null;
  // Already a signed URL with token
  if (
    rawUrl.includes("/storage/v1/object/sign/chat-images/") &&
    rawUrl.includes("token=")
  ) {
    return rawUrl;
  }

  const objectPath = extractChatImagePath(rawUrl);
  if (!objectPath) return null;

  try {
    const supabase = createClient();
    const { data, error } = await supabase.storage
      .from("chat-images")
      .createSignedUrl(objectPath, CHAT_SIGNED_URL_TTL_SECONDS);

    if (!error && data?.signedUrl) {
      return data.signedUrl;
    }
  } catch {
    // Fallback below
  }

  return rawUrl;
}
