import { headers } from "next/headers";
import { createAdminClient } from "@/lib/supabase/admin";
import { extractClientIp } from "@/lib/ssrfGuard";
import { AuditAction, Json } from "@/types";

interface RecordAuditLogParams {
  actorId?: string | null;
  action: AuditAction | string;
  targetType: string;
  targetId: string;
  metadata?: Record<string, unknown> | Json;
}

export async function recordAuditLog({
  actorId = null,
  action,
  targetType,
  targetId,
  metadata = {},
}: RecordAuditLogParams): Promise<void> {
  try {
    const headersList = await headers();
    const ipAddress = extractClientIp(headersList);
    const userAgent = (headersList.get("user-agent") || "unknown").slice(0, 500);

    const supabaseAdmin = createAdminClient();

    const { error } = await supabaseAdmin.from("audit_logs").insert({
      actor_id: actorId,
      action,
      target_type: targetType,
      target_id: String(targetId),
      ip_address: ipAddress,
      user_agent: userAgent,
      metadata: metadata as Json,
    } as never);

    if (error) {
      console.error("[AuditLog Error] Failed to write audit log:", error);
    }
  } catch (err) {
    console.error("[AuditLog Exception] Unexpected error logging audit:", err);
  }
}
