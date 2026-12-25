"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient, isServiceRoleConfigured } from "@/lib/supabase/admin";
import { recordAuditLog } from "@/lib/audit";
import { checkRateLimit } from "@/lib/ratelimit";
import { batchSignChatImageUrls } from "@/lib/postViews";
import {
  escapeLikePattern,
  extractChatImagePath,
  extractChatImageRoomId,
  isAllowedStorageImageUrl,
  isValidUuid,
  toCanonicalChatImageUrl,
} from "@/lib/urlSafety";
import { Profile, Message, ChatRoom, Database } from "@/types";

const MAX_CHAT_MESSAGE_LENGTH = 2000;
const MAX_ROOM_NAME_LENGTH = 100;
const MAX_INVITE_PARTICIPANTS = 50;

export async function searchUsersAction(query: string): Promise<Profile[]> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) return [];

  const rateLimit = await checkRateLimit(`chat_search:${user.id}`, 30, 60);
  if (!rateLimit.success) return [];

  const trimmed = query.trim().slice(0, 50);
  if (!trimmed) return [];

  const escaped = escapeLikePattern(trimmed);
  const { data } = await supabase
    .from("profiles")
    .select("*")
    .ilike("username", `%${escaped}%`)
    .neq("id", user.id)
    .limit(10);

  return (data || []) as unknown as Profile[];
}

interface CreateChatRoomParams {
  isGroup: boolean;
  targetUserIds: string[];
  name?: string;
}

export async function createChatRoomAction({
  isGroup,
  targetUserIds,
  name,
}: CreateChatRoomParams): Promise<{
  success: boolean;
  roomId?: string;
  error?: string;
}> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { success: false, error: "로그인이 필요합니다." };
  }

  const rateLimit = await checkRateLimit(`chat_room_create:${user.id}`, 10, 60);
  if (!rateLimit.success) {
    return {
      success: false,
      error: "대화방 생성 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.",
    };
  }

  const cleanTargets = Array.from(
    new Set(
      (Array.isArray(targetUserIds) ? targetUserIds : []).filter(
        (uid) => isValidUuid(uid) && uid !== user.id
      )
    )
  );

  if (cleanTargets.length > MAX_INVITE_PARTICIPANTS) {
    return {
      success: false,
      error: `한 번에 초대할 수 있는 인원은 최대 ${MAX_INVITE_PARTICIPANTS}명입니다.`,
    };
  }

  const isSelfChat = !isGroup && cleanTargets.length === 0;

  if (isGroup && cleanTargets.length === 0) {
    return {
      success: false,
      error: "대화할 상대를 최소 1명 이상 선택해주세요.",
    };
  }

  const { data: myProfile } = await supabase
    .from("profiles")
    .select("username")
    .eq("id", user.id)
    .single();

  const myUsername =
    (myProfile as { username?: string } | null)?.username || "사용자";

  const trimmedName = name?.trim() || "";
  if (trimmedName.length > MAX_ROOM_NAME_LENGTH) {
    return {
      success: false,
      error: `대화방 이름은 최대 ${MAX_ROOM_NAME_LENGTH}자까지 가능합니다.`,
    };
  }

  const roomName = isGroup
    ? trimmedName || `${myUsername}님의 그룹 대화방`
    : null;

  // 1. Primary path: atomic create_chat_room RPC (handles self-chat, 1:1 re-entry, and group creation)
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: rpcRes, error: rpcErr } = await (supabase as any).rpc(
      "create_chat_room",
      {
        p_is_group: Boolean(isGroup),
        p_name: roomName,
        p_participant_ids: cleanTargets,
      }
    );

    if (!rpcErr && rpcRes) {
      const parsed = typeof rpcRes === "string" ? JSON.parse(rpcRes) : rpcRes;
      if (parsed.success && parsed.room_id) {
        await recordAuditLog({
          actorId: user.id,
          action: "CHAT_ROOM_CREATE",
          targetType: "chat_rooms",
          targetId: parsed.room_id,
          metadata: {
            isGroup: Boolean(isGroup),
            isSelfChat,
            participantCount: cleanTargets.length + 1,
            roomName,
          },
        });

        revalidatePath("/chat");
        return { success: true, roomId: parsed.room_id };
      }
      if (parsed.error) {
        return { success: false, error: parsed.error };
      }
    }
  } catch (e) {
    console.warn("[Chat] RPC create_chat_room notice:", e);
  }

  // 2. Fallback path when latest SQL migration is not yet applied
  const adminClient = createAdminClient();
  const activeClient = isServiceRoleConfigured() ? adminClient : supabase;

  if (isSelfChat) {
    // Only reuse rooms whose TOTAL participant rows (including departed) === 1
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: myRooms } = await (activeClient.from("chat_participants") as any)
      .select("room_id, left_at, chat_rooms!inner(is_group)")
      .eq("user_id", user.id)
      .eq("chat_rooms.is_group", false);

    if (myRooms && myRooms.length > 0) {
      const roomIds = (myRooms as { room_id: string }[]).map((r) => r.room_id);
      const { data: allParts } = await activeClient
        .from("chat_participants")
        .select("room_id")
        .in("room_id", roomIds);

      const totalCounts = new Map<string, number>();
      for (const row of (allParts || []) as { room_id: string }[]) {
        totalCounts.set(row.room_id, (totalCounts.get(row.room_id) || 0) + 1);
      }

      const existingSelfRoomId = roomIds.find(
        (rid) => totalCounts.get(rid) === 1
      );
      if (existingSelfRoomId) {
        const myRow = (
          myRooms as { room_id: string; left_at: string | null }[]
        ).find((r) => r.room_id === existingSelfRoomId);
        if (myRow?.left_at) {
          const nowIso = new Date().toISOString();
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (activeClient.from("chat_participants") as any)
            .update({ left_at: null, joined_at: nowIso, last_read_at: nowIso })
            .eq("room_id", existingSelfRoomId)
            .eq("user_id", user.id);
        }
        return { success: true, roomId: existingSelfRoomId };
      }
    }
  } else if (!isGroup && cleanTargets.length === 1) {
    const targetId = cleanTargets[0];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: myRooms } = await (activeClient.from("chat_participants") as any)
      .select("room_id, left_at, chat_rooms!inner(is_group)")
      .eq("user_id", user.id)
      .eq("chat_rooms.is_group", false);

    if (myRooms && myRooms.length > 0) {
      const roomIds = (myRooms as { room_id: string }[]).map((r) => r.room_id);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: existingTarget } = await (activeClient.from("chat_participants") as any)
        .select("room_id, left_at")
        .in("room_id", roomIds)
        .eq("user_id", targetId)
        .limit(1);

      if (
        existingTarget &&
        (existingTarget as { room_id: string; left_at: string | null }[]).length > 0
      ) {
        const matched = (
          existingTarget as { room_id: string; left_at: string | null }[]
        )[0];
        const myRow = (
          myRooms as { room_id: string; left_at: string | null }[]
        ).find((r) => r.room_id === matched.room_id);
        const nowIso = new Date().toISOString();

        if (myRow?.left_at) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (activeClient.from("chat_participants") as any)
            .update({ left_at: null, joined_at: nowIso, last_read_at: nowIso })
            .eq("room_id", matched.room_id)
            .eq("user_id", user.id);
        }
        if (matched.left_at) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (activeClient.from("chat_participants") as any)
            .update({ left_at: null, joined_at: nowIso, last_read_at: nowIso })
            .eq("room_id", matched.room_id)
            .eq("user_id", targetId);
        }

        revalidatePath("/chat");
        return { success: true, roomId: matched.room_id };
      }
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: newRoom, error: roomErr } = await (activeClient.from("chat_rooms") as any)
    .insert({
      name: roomName,
      is_group: Boolean(isGroup),
      created_by: user.id,
    })
    .select()
    .single();

  if (roomErr || !newRoom) {
    return { success: false, error: `채팅방 생성 실패: ${roomErr?.message}` };
  }

  const roomId = newRoom.id;
  const participantIds = isSelfChat ? [user.id] : [user.id, ...cleanTargets];
  const nowIso = new Date().toISOString();
  const participantsToInsert = participantIds.map((uid) => ({
    room_id: roomId,
    user_id: uid,
    joined_at: nowIso,
    last_read_at: nowIso,
  }));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: partErr } = await (activeClient.from("chat_participants") as any).insert(participantsToInsert);
  if (partErr) {
    return { success: false, error: `참여자 등록 실패: ${partErr.message}` };
  }

  const systemContent = isSelfChat
    ? "나와의 채팅방이 생성되었습니다."
    : isGroup
    ? `${myUsername}님이 단체 대화방을 개설했습니다.`
    : "대화가 시작되었습니다.";

  if (isServiceRoleConfigured()) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adminClient.from("messages") as any).insert({
      room_id: roomId,
      sender_id: user.id,
      content: systemContent,
      message_type: "SYSTEM",
    });
  }

  await recordAuditLog({
    actorId: user.id,
    action: "CHAT_ROOM_CREATE",
    targetType: "chat_rooms",
    targetId: roomId,
    metadata: {
      isGroup: Boolean(isGroup),
      isSelfChat,
      participantCount: participantIds.length,
      roomName,
    },
  });

  revalidatePath("/chat");
  return { success: true, roomId };
}

interface SendMessageParams {
  roomId: string;
  content?: string;
  imageUrl?: string;
  messageType?: "TEXT" | "IMAGE";
}

export async function sendMessageAction({
  roomId,
  content,
  imageUrl,
  messageType = "TEXT",
}: SendMessageParams): Promise<{
  success: boolean;
  error?: string;
  message?: Message & { sender?: Profile | null };
}> {
  if (!isValidUuid(roomId)) {
    return { success: false, error: "유효하지 않은 대화방입니다." };
  }

  // Runtime enforcement: prevent spoofing SYSTEM messages
  if (messageType !== "TEXT" && messageType !== "IMAGE") {
    return { success: false, error: "허용되지 않은 메시지 유형입니다." };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { success: false, error: "로그인이 필요합니다." };
  }

  const trimmedContent = content?.trim() || "";
  if (trimmedContent.length > MAX_CHAT_MESSAGE_LENGTH) {
    return {
      success: false,
      error: `메시지는 최대 ${MAX_CHAT_MESSAGE_LENGTH}자까지 입력 가능합니다.`,
    };
  }

  if (messageType === "TEXT" && !trimmedContent) {
    return { success: false, error: "메시지 내용을 입력해주세요." };
  }

  let canonicalImageUrl: string | null = null;
  if (messageType === "IMAGE") {
    if (!imageUrl || !isAllowedStorageImageUrl(imageUrl, ["chat-images"])) {
      return { success: false, error: "허용되지 않은 이미지 주소입니다." };
    }
    const objectPath = extractChatImagePath(imageUrl);
    const imageRoomId = extractChatImageRoomId(objectPath);
    if (
      !objectPath ||
      !imageRoomId ||
      imageRoomId.toLowerCase() !== roomId.toLowerCase()
    ) {
      return {
        success: false,
        error: "해당 대화방에 업로드된 이미지만 전송할 수 있습니다.",
      };
    }
    canonicalImageUrl = toCanonicalChatImageUrl(objectPath);
  }

  const rateLimitResult = await checkRateLimit(`chat_msg:${user.id}`, 30, 60);
  if (!rateLimitResult.success) {
    return { success: false, error: "메시지 전송 요청이 너무 빠릅니다." };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: participant } = await (supabase.from("chat_participants") as any)
    .select("left_at")
    .eq("room_id", roomId)
    .eq("user_id", user.id)
    .single();

  if (!participant || participant.left_at !== null) {
    return { success: false, error: "대화방에 참여 중이지 않습니다." };
  }

  const messageData = {
    room_id: roomId,
    sender_id: user.id,
    content: trimmedContent || null,
    image_url: canonicalImageUrl,
    message_type: messageType,
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: insertedMsg, error } = await (supabase.from("messages") as any)
    .insert(messageData)
    .select("*, sender:profiles(*)")
    .single();

  if (error || !insertedMsg) {
    return {
      success: false,
      error: error?.message || "메시지 전송에 실패했습니다.",
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (supabase.from("chat_participants") as any)
    .update({ last_read_at: new Date().toISOString() })
    .eq("room_id", roomId)
    .eq("user_id", user.id);

  const typedMsg = insertedMsg as Message & { sender?: Profile | null };
  if (typedMsg.image_url) {
    const signedMap = await batchSignChatImageUrls(supabase, [
      typedMsg.image_url,
    ]);
    typedMsg.image_url =
      signedMap.get(typedMsg.image_url) || imageUrl || typedMsg.image_url;
  }

  return { success: true, message: typedMsg };
}

export async function leaveChatRoomAction(
  roomId: string
): Promise<{ success: boolean; error?: string }> {
  if (!isValidUuid(roomId)) {
    return { success: false, error: "유효하지 않은 대화방입니다." };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { success: false, error: "로그인이 필요합니다." };
  }

  // 1. Atomic leave_chat_room RPC
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: rpcRes, error: rpcErr } = await (supabase as any).rpc(
      "leave_chat_room",
      { p_room_id: roomId }
    );
    if (!rpcErr && rpcRes) {
      const parsed = typeof rpcRes === "string" ? JSON.parse(rpcRes) : rpcRes;
      if (!parsed.success) {
        return {
          success: false,
          error: parsed.error || "대화방 나가기에 실패했습니다.",
        };
      }

      await recordAuditLog({
        actorId: user.id,
        action: "CHAT_ROOM_LEAVE",
        targetType: "chat_rooms",
        targetId: roomId,
      });

      revalidatePath("/chat");
      return { success: true };
    }
  } catch (e) {
    console.warn("[Chat] RPC leave_chat_room notice:", e);
  }

  // 2. Fallback if leave_chat_room RPC is not yet deployed
  const { data: myPart } = await supabase
    .from("chat_participants")
    .select("left_at")
    .eq("room_id", roomId)
    .eq("user_id", user.id)
    .maybeSingle();

  const participantRow = myPart as { left_at: string | null } | null;
  if (!participantRow || participantRow.left_at !== null) {
    return { success: false, error: "대화방에 참여 중이지 않습니다." };
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("username")
    .eq("id", user.id)
    .single();

  const username =
    (profile as { username?: string } | null)?.username || "사용자";

  if (isServiceRoleConfigured()) {
    const adminClient = createAdminClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adminClient.from("messages") as any).insert({
      room_id: roomId,
      sender_id: user.id,
      content: `${username}님이 대화방을 나갔습니다.`,
      message_type: "SYSTEM",
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase.from("chat_participants") as any)
    .update({ left_at: new Date().toISOString() })
    .eq("room_id", roomId)
    .eq("user_id", user.id);

  if (error) {
    return { success: false, error: error.message };
  }

  await recordAuditLog({
    actorId: user.id,
    action: "CHAT_ROOM_LEAVE",
    targetType: "chat_rooms",
    targetId: roomId,
  });

  revalidatePath("/chat");
  return { success: true };
}

export async function updateLastReadAction(roomId: string): Promise<void> {
  try {
    if (!isValidUuid(roomId)) return;
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) return;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (supabase.from("chat_participants") as any)
      .update({ last_read_at: new Date().toISOString() })
      .eq("room_id", roomId)
      .eq("user_id", user.id)
      .is("left_at", null);
  } catch (err) {
    console.warn("[Chat] Update last read failed:", err);
  }
}

export async function updateChatRoomAction({
  roomId,
  name,
  avatarUrl,
}: {
  roomId: string;
  name: string;
  avatarUrl?: string | null;
}): Promise<{ success: boolean; error?: string }> {
  if (!isValidUuid(roomId)) {
    return { success: false, error: "유효하지 않은 대화방입니다." };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { success: false, error: "로그인이 필요합니다." };
  }

  const rateLimit = await checkRateLimit(`chat_room_update:${user.id}`, 10, 60);
  if (!rateLimit.success) {
    return {
      success: false,
      error: "설정 변경 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.",
    };
  }

  const trimmedName = name.trim();
  if (!trimmedName || trimmedName.length > MAX_ROOM_NAME_LENGTH) {
    return {
      success: false,
      error: `대화방 이름은 1자 이상 ${MAX_ROOM_NAME_LENGTH}자 이하로 입력해주세요.`,
    };
  }

  let canonicalAvatarUrl: string | null = null;
  if (avatarUrl && avatarUrl.trim()) {
    if (!isAllowedStorageImageUrl(avatarUrl, ["chat-images"])) {
      return { success: false, error: "허용되지 않은 대표 이미지 주소입니다." };
    }
    const objectPath = extractChatImagePath(avatarUrl);
    const imageRoomId = extractChatImageRoomId(objectPath);
    if (
      !objectPath ||
      !imageRoomId ||
      imageRoomId.toLowerCase() !== roomId.toLowerCase()
    ) {
      return {
        success: false,
        error: "해당 대화방의 이미지만 대표 이미지로 지정할 수 있습니다.",
      };
    }
    canonicalAvatarUrl = toCanonicalChatImageUrl(objectPath);
  }

  // Verify room is group, user is creator, and user has not left the room
  const [{ data: room, error: fetchErr }, { data: myPart }] = await Promise.all(
    [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase.from("chat_rooms") as any)
        .select("created_by, is_group")
        .eq("id", roomId)
        .maybeSingle(),
      supabase
        .from("chat_participants")
        .select("left_at")
        .eq("room_id", roomId)
        .eq("user_id", user.id)
        .maybeSingle(),
    ]
  );

  const partRow = myPart as { left_at: string | null } | null;
  if (fetchErr || !room || !partRow || partRow.left_at !== null) {
    return { success: false, error: "대화방을 찾을 수 없거나 참여 중이 아닙니다." };
  }

  if (!room.is_group || room.created_by !== user.id) {
    return { success: false, error: "그룹 대화방의 방장만 설정을 변경할 수 있습니다." };
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: rpcRes, error: rpcErr } = await (supabase as any).rpc(
      "update_chat_room",
      {
        p_room_id: roomId,
        p_name: trimmedName,
        p_avatar_url: canonicalAvatarUrl,
      }
    );

    if (!rpcErr && rpcRes) {
      const parsed = typeof rpcRes === "string" ? JSON.parse(rpcRes) : rpcRes;
      if (parsed.success) {
        await recordAuditLog({
          actorId: user.id,
          action: "CHAT_ROOM_UPDATE",
          targetType: "chat_rooms",
          targetId: roomId,
          metadata: { name: trimmedName, hasAvatar: Boolean(canonicalAvatarUrl) },
        });
        revalidatePath(`/chat/${roomId}`);
        revalidatePath("/chat");
        return { success: true };
      }
      if (parsed.error) {
        return { success: false, error: parsed.error };
      }
    }
  } catch (e) {
    console.warn("[updateChatRoom] RPC notice:", e);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: updateErr } = await (supabase.from("chat_rooms") as any)
    .update({
      name: trimmedName,
      avatar_url: canonicalAvatarUrl,
    })
    .eq("id", roomId);

  if (updateErr) {
    return { success: false, error: updateErr.message };
  }

  if (isServiceRoleConfigured()) {
    const { data: profile } = await supabase
      .from("profiles")
      .select("username")
      .eq("id", user.id)
      .single();

    const updaterName =
      (profile as { username?: string } | null)?.username || "방장";
    const adminClient = createAdminClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adminClient.from("messages") as any).insert({
      room_id: roomId,
      sender_id: user.id,
      content: `${updaterName}님이 대화방 정보를 변경했습니다.`,
      message_type: "SYSTEM",
    });
  }

  await recordAuditLog({
    actorId: user.id,
    action: "CHAT_ROOM_UPDATE",
    targetType: "chat_rooms",
    targetId: roomId,
    metadata: { name: trimmedName, hasAvatar: Boolean(canonicalAvatarUrl) },
  });

  revalidatePath(`/chat/${roomId}`);
  revalidatePath("/chat");
  return { success: true };
}

export async function fetchOlderMessagesAction({
  roomId,
  beforeTimestamp,
  limit = 30,
}: {
  roomId: string;
  beforeTimestamp: string;
  limit?: number;
}): Promise<(Message & { sender?: Profile | null })[]> {
  if (!isValidUuid(roomId) || !beforeTimestamp) return [];

  const boundedLimit = Number.isFinite(limit)
    ? Math.min(Math.max(1, Math.trunc(limit)), 50)
    : 30;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) return [];

  // Fail closed if user is not an active participant
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: myPart } = await (supabase.from("chat_participants") as any)
    .select("joined_at, left_at")
    .eq("room_id", roomId)
    .eq("user_id", user.id)
    .maybeSingle();

  if (!myPart || myPart.left_at !== null || !myPart.joined_at) {
    return [];
  }

  const { data } = await supabase
    .from("messages")
    .select("*, sender:profiles(*)")
    .eq("room_id", roomId)
    .lt("created_at", beforeTimestamp)
    .gte("created_at", myPart.joined_at)
    .order("created_at", { ascending: false })
    .limit(boundedLimit);

  const ordered = (
    (data || []) as unknown as (Message & { sender?: Profile | null })[]
  ).reverse();

  const signedMap = await batchSignChatImageUrls(
    supabase,
    ordered.map((m) => m.image_url)
  );

  return ordered.map((m) => ({
    ...m,
    image_url: m.image_url
      ? signedMap.get(m.image_url) || m.image_url
      : null,
  }));
}

interface ParticipantWithProfile {
  room_id: string;
  user_id: string;
  joined_at: string;
  left_at: string | null;
  profile: Profile | null;
}

type MessageRow = Database["public"]["Tables"]["messages"]["Row"];

interface ChatRoomSummaryRow {
  room_id: string;
  last_message: MessageRow | null;
  unread_count: number;
}

export async function fetchUserChatRoomsAction(): Promise<ChatRoom[]> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: myParts } = await (supabase.from("chat_participants") as any)
    .select("room_id, joined_at, last_read_at, left_at")
    .eq("user_id", user.id)
    .is("left_at", null);

  const myParticipations = (myParts || []) as {
    room_id: string;
    joined_at: string;
    last_read_at: string;
    left_at: string | null;
  }[];

  if (myParticipations.length === 0) return [];

  const roomIds = myParticipations.map((p) => p.room_id);

  // Note: allPartsRes intentionally includes departed rows so a 1:1 room whose partner left
  // never loses its partner profile or gets misclassified as a self-chat room.
  const [roomsRes, allPartsRes, summaryRes] = await Promise.all([
    supabase
      .from("chat_rooms")
      .select("*")
      .in("id", roomIds)
      .order("created_at", { ascending: false }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase.from("chat_participants") as any)
      .select("room_id, user_id, joined_at, left_at, profile:profiles(*)")
      .in("room_id", roomIds),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc("get_user_chat_rooms_summary"),
  ]);

  const roomsData = (roomsRes.data || []) as unknown as ChatRoom[];
  const allParticipants = (allPartsRes.data || []) as ParticipantWithProfile[];

  const signedAvatarMap = await batchSignChatImageUrls(
    supabase,
    roomsData.map((r) => r.avatar_url)
  );

  const summaryMap = new Map<string, ChatRoomSummaryRow>();
  if (!summaryRes.error && Array.isArray(summaryRes.data)) {
    for (const row of summaryRes.data as ChatRoomSummaryRow[]) {
      summaryMap.set(row.room_id, row);
    }
  } else {
    const fallbackSummaries = await Promise.all(
      myParticipations.map(async (part): Promise<ChatRoomSummaryRow> => {
        const joinedAt = part.joined_at || "1970-01-01T00:00:00Z";
        const lastRead = part.last_read_at || "1970-01-01T00:00:00Z";

        const [lastMsgRes, unreadRes] = await Promise.all([
          supabase
            .from("messages")
            .select("*")
            .eq("room_id", part.room_id)
            .gte("created_at", joinedAt)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
          supabase
            .from("messages")
            .select("id", { count: "exact", head: true })
            .eq("room_id", part.room_id)
            .neq("sender_id", user.id)
            .gt("created_at", lastRead)
            .gte("created_at", joinedAt),
        ]);

        return {
          room_id: part.room_id,
          last_message: (lastMsgRes.data as MessageRow | null) || null,
          unread_count: unreadRes.count || 0,
        };
      })
    );

    for (const item of fallbackSummaries) {
      summaryMap.set(item.room_id, item);
    }
  }

  return roomsData
    .map((room) => {
      const roomAllParticipants = allParticipants.filter(
        (p) => p.room_id === room.id
      );
      const roomActiveParticipants = roomAllParticipants.filter(
        (p) => p.left_at === null
      );
      const otherParticipant = roomAllParticipants.find(
        (p) => p.user_id !== user.id
      );
      const isSelfChat =
        Boolean(room.is_self) ||
        (!room.is_group &&
          roomAllParticipants.length === 1 &&
          !otherParticipant);
      const myProfileObj =
        roomAllParticipants.find((p) => p.user_id === user.id)?.profile || null;
      const summary = summaryMap.get(room.id);

      const signedAvatar = room.avatar_url
        ? signedAvatarMap.get(room.avatar_url) || room.avatar_url
        : null;

      return {
        ...room,
        is_self: isSelfChat,
        avatar_url: signedAvatar,
        name: isSelfChat ? myProfileObj?.username || "나" : room.name,
        otherUser: isSelfChat
          ? myProfileObj
          : otherParticipant?.profile || null,
        participantCount: roomActiveParticipants.length,
        last_message: summary?.last_message || null,
        unread_count: isSelfChat ? 0 : summary?.unread_count || 0,
      };
    })
    .sort((a, b) => {
      const timeA = a.last_message?.created_at
        ? new Date(a.last_message.created_at).getTime()
        : new Date(a.created_at).getTime();
      const timeB = b.last_message?.created_at
        ? new Date(b.last_message.created_at).getTime()
        : new Date(b.created_at).getTime();
      return timeB - timeA;
    });
}
