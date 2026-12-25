import { createAdminClient } from "@/lib/supabase/admin";
import { extractChatImagePath } from "@/lib/urlSafety";

const CHAT_SIGNED_URL_TTL_SECONDS = 60 * 60 * 6; // 6 hours

/**
 * Records a post view strictly on the server using the service_role client.
 * Kept outside `"use server"` modules so it is never exposed as a public Server Action endpoint.
 */
export async function recordPostViewServer(
  postId: number,
  ipHash: string,
  userId: string | null
): Promise<void> {
  if (!Number.isSafeInteger(postId) || postId <= 0 || !ipHash) return;
  try {
    const adminClient = createAdminClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adminClient as any).rpc("increment_post_view", {
      p_post_id: postId,
      p_user_id: userId,
      p_ip_hash: ipHash,
    });
  } catch (err) {
    console.warn("[ViewCount] Exception incrementing post view:", err);
  }
}

interface StorageSignCapableClient {
  storage: {
    from(bucket: string): {
      createSignedUrls(
        paths: string[],
        expiresIn: number
      ): Promise<{
        data: { path: string | null; signedUrl: string | null; error: string | null }[] | null;
        error: { message: string } | null;
      }>;
    };
  };
}

/**
 * Batch-signs an array of `chat-images` URLs/paths in a single Storage API call.
 * Returns a Map from original input string -> signed URL.
 */
export async function batchSignChatImageUrls(
  supabase: StorageSignCapableClient,
  rawUrls: (string | null | undefined)[]
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const pathToOriginals = new Map<string, string[]>();

  for (const raw of rawUrls) {
    if (!raw) continue;
    if (
      raw.includes("/storage/v1/object/sign/chat-images/") &&
      raw.includes("token=")
    ) {
      result.set(raw, raw);
      continue;
    }

    const objectPath = extractChatImagePath(raw);
    if (!objectPath) continue;

    const existing = pathToOriginals.get(objectPath) || [];
    existing.push(raw);
    pathToOriginals.set(objectPath, existing);
  }

  const uniquePaths = Array.from(pathToOriginals.keys());
  if (uniquePaths.length === 0) {
    return result;
  }

  try {
    const { data, error } = await supabase.storage
      .from("chat-images")
      .createSignedUrls(uniquePaths, CHAT_SIGNED_URL_TTL_SECONDS);

    if (!error && Array.isArray(data)) {
      for (const entry of data) {
        if (entry.path && entry.signedUrl && !entry.error) {
          const originals = pathToOriginals.get(entry.path) || [];
          for (const orig of originals) {
            result.set(orig, entry.signedUrl);
          }
        }
      }
    }
  } catch (err) {
    console.warn("[ChatStorage] Batch sign URLs warning:", err);
  }

  return result;
}
