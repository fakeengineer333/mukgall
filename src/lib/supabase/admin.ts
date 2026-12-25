import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";

let warnedMissingServiceRole = false;

export function isServiceRoleConfigured(): boolean {
  const rawKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const anonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "placeholder-anon-key").trim();
  if (!rawKey || rawKey.includes("placeholder") || rawKey === anonKey) {
    return false;
  }

  // Support both legacy JWT service_role keys (3 segments) and modern Supabase sb_secret_* keys
  const isJwtFormat = rawKey.split(".").length === 3;
  const isOpaqueSecretKey = rawKey.startsWith("sb_secret_") && rawKey.length > 20;
  return isJwtFormat || isOpaqueSecretKey;
}

export function createAdminClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://placeholder.supabase.co";
  const rawKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "placeholder-anon-key";

  const hasServiceRole = isServiceRoleConfigured();
  if (!hasServiceRole && !warnedMissingServiceRole && process.env.NODE_ENV !== "test") {
    warnedMissingServiceRole = true;
    console.warn(
      "[Supabase Admin] SUPABASE_SERVICE_ROLE_KEY is missing or invalid. Privileged operations requiring service_role may fail."
    );
  }

  const keyToUse = hasServiceRole ? (rawKey as string) : anonKey;

  return createSupabaseClient<Database>(supabaseUrl, keyToUse, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}
