import { cache } from "react";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { after } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient, isServiceRoleConfigured } from "@/lib/supabase/admin";
import { getAuthUser } from "@/lib/auth";
import { batchSignChatImageUrls } from "@/lib/postViews";
import { isValidUuid } from "@/lib/urlSafety";
import { ChatRoomHeader } from "@/components/chat/ChatRoomHeader";
import { ChatMessageList } from "@/components/chat/ChatMessageList";
import { ChatMessageInput } from "@/components/chat/ChatMessageInput";
import { ChatRoom, Message, Profile } from "@/types";

interface ChatRoomPageProps {
  params: Promise<{ id: string }>;
}

interface RawChatParticipantRow {
  user_id: string;
  last_read_at: string;
  joined_at: string;
  left_at: string | null;
  profile: Profile | null;
}

const getChatRoomMeta = cache(async (roomId: string) => {
  const supabase = await createClient();
  const [roomRes, rawParticipantsRes] = await Promise.all([
    supabase.from("chat_rooms").select("*").eq("id", roomId).maybeSingle(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase.from("chat_participants") as any)
      .select("user_id, last_read_at, joined_at, left_at, profile:profiles(*)")
      .eq("room_id", roomId),
  ]);

  return {
    roomRes,
    allParticipants: (rawParticipantsRes.data || []) as RawChatParticipantRow[],
  };
});

export async function generateMetadata({
  params,
}: ChatRoomPageProps): Promise<Metadata> {
  const resolvedParams = await params;
  const roomId = resolvedParams.id;
  if (!isValidUuid(roomId)) {
    return { title: "대화방" };
  }

  const [user, { roomRes, allParticipants }] = await Promise.all([
    getAuthUser(),
    getChatRoomMeta(roomId),
  ]);

  const room = roomRes.data;
  const myPart = user
    ? allParticipants.find((p) => p.user_id === user.id && p.left_at === null)
    : null;
  if (!room || !myPart) {
    return { title: "대화방" };
  }

  const typedRoom = room as unknown as ChatRoom;
  const isGroup = typedRoom.is_group;
  const other = allParticipants.find((p) => p.user_id !== user?.id);
  const isSelfChat =
    Boolean(typedRoom.is_self) ||
    (!isGroup && allParticipants.length === 1 && !other);

  let roomTitle = "대화방";
  if (isSelfChat) {
    roomTitle = myPart.profile?.username || "나와의 채팅";
  } else if (isGroup) {
    roomTitle = typedRoom.name || "그룹 대화방";
  } else {
    roomTitle = other?.profile?.username || "1:1 대화";
  }

  return {
    title: roomTitle,
  };
}

export default async function ChatRoomPage({ params }: ChatRoomPageProps) {
  const resolvedParams = await params;
  const roomId = resolvedParams.id;

  if (!isValidUuid(roomId)) {
    notFound();
  }

  const [supabase, user] = await Promise.all([createClient(), getAuthUser()]);

  if (!user) {
    redirect(`/login?redirectTo=/chat/${roomId}`);
  }

  const metaRes = await getChatRoomMeta(roomId);
  const { roomRes, allParticipants } = metaRes;

  const myParticipation = allParticipants.find((p) => p.user_id === user.id);
  if (!myParticipation || myParticipation.left_at !== null) {
    redirect("/chat");
  }

  const room = roomRes.data;
  if (roomRes.error || !room) {
    notFound();
  }

  const joinedAt = myParticipation.joined_at || "1970-01-01T00:00:00Z";
  const { data: rawMessagesData } = await supabase
    .from("messages")
    .select("*, sender:profiles(*)")
    .eq("room_id", roomId)
    .gte("created_at", joinedAt)
    .order("created_at", { ascending: false })
    .limit(30);

  const activeParticipantsRows = allParticipants.filter(
    (p) => p.left_at === null
  );
  const otherParticipantRow = allParticipants.find(
    (p) => p.user_id !== user.id
  );

  const typedRoom = room as unknown as ChatRoom;
  const isSelfChat =
    Boolean(typedRoom.is_self) ||
    (!typedRoom.is_group &&
      allParticipants.length === 1 &&
      !otherParticipantRow);

  const participants = activeParticipantsRows.map((p) => ({
    ...(p.profile as Profile),
    id: p.user_id,
    user_id: p.user_id,
    last_read_at: p.last_read_at,
    joined_at: p.joined_at,
  })) as (Profile & { joined_at?: string })[];

  const initialParticipants = activeParticipantsRows.map((p) => ({
    user_id: p.user_id,
    last_read_at: p.last_read_at || p.joined_at || "1970-01-01T00:00:00Z",
    username: p.profile?.username,
    avatar_url: p.profile?.avatar_url ?? null,
  }));

  const rawOrderedMessages = (
    (rawMessagesData || []) as unknown as (Message & {
      sender?: Profile | null;
    })[]
  ).reverse();

  // Batch-sign private chat-images URLs (both message attachments and group room avatar)
  const signedMap = await batchSignChatImageUrls(supabase, [
    typedRoom.avatar_url,
    ...rawOrderedMessages.map((m) => m.image_url),
  ]);

  const signedRoom: ChatRoom = {
    ...typedRoom,
    is_self: isSelfChat,
    avatar_url: typedRoom.avatar_url
      ? signedMap.get(typedRoom.avatar_url) || typedRoom.avatar_url
      : null,
  };

  const initialMessages = rawOrderedMessages.map((m) => ({
    ...m,
    image_url: m.image_url ? signedMap.get(m.image_url) || m.image_url : null,
  }));

  const currentUserProfile = participants.find((p) => p.id === user.id) || null;
  const partnerProfile = !typedRoom.is_group && !isSelfChat
    ? otherParticipantRow?.profile || null
    : null;

  if (isServiceRoleConfigured()) {
    const currentUserId = user.id;
    const readAt = new Date().toISOString();
    after(async () => {
      try {
        const adminClient = createAdminClient();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (adminClient.from("chat_participants") as any)
          .update({ last_read_at: readAt })
          .eq("room_id", roomId)
          .eq("user_id", currentUserId)
          .is("left_at", null);
      } catch {
        // Non-critical background read timestamp update
      }
    });
  }

  return (
    <div className="flex flex-col h-[calc(100dvh-8.5rem)] sm:h-[calc(100dvh-9rem)] -mx-4 -mt-4 sm:mx-auto sm:-mt-2 sm:max-w-2xl sm:rounded-2xl border-0 sm:border border-zinc-800 bg-zinc-950 sm:shadow-2xl overflow-hidden">
      <ChatRoomHeader
        room={signedRoom}
        participants={participants}
        partnerProfile={partnerProfile}
        currentUserId={user.id}
      />

      <ChatMessageList
        roomId={roomId}
        initialMessages={initialMessages}
        initialParticipants={initialParticipants}
        currentUserId={user.id}
        currentUserProfile={currentUserProfile}
      />

      <ChatMessageInput
        roomId={roomId}
        currentUserId={user.id}
        currentUserProfile={currentUserProfile}
      />
    </div>
  );
}
