import { Injectable, Logger } from '@nestjs/common';
import type { Server } from 'socket.io';
import type { RoleValue } from '../../shared/auth/roles';
import type { ChatChannelView, ChatMessageView, ChatPresenceView } from './dto/chat.dto';

/** What the gateway stores on an authenticated socket. */
export interface ChatSocketUser {
  userId: string;
  organizationId: string;
  role: RoleValue;
  displayName: string;
}

export interface ChatSocketData {
  user: ChatSocketUser;
  /** channelId → gameId of every channel this socket joined (to evict by game). */
  channelGames?: Record<string, string>;
}

export const CHANNEL_ROOM_PREFIX = 'chat:channel:';

export const channelRoom = (channelId: string): string => `${CHANNEL_ROOM_PREFIX}${channelId}`;

/** Every socket of one user, as a member of one organization (the token's org). */
export const memberRoom = (organizationId: string, userId: string): string =>
  `chat:member:${organizationId}:${userId}`;

/**
 * Owns the Socket.IO server handle and every outbound emit. Sits between
 * {@link ChatService} and {@link ChatGateway} so the service can broadcast
 * without depending on the gateway that depends on it.
 *
 * Every write path goes through here, so a message sent over REST reaches the
 * open sockets exactly like one sent over the socket itself.
 */
@Injectable()
export class ChatRealtimeService {
  private readonly logger = new Logger(ChatRealtimeService.name);
  private server: Server | null = null;

  bind(server: Server): void {
    this.server = server;
  }

  messageCreated(message: ChatMessageView): void {
    this.server?.to(channelRoom(message.channelId)).emit('message:new', message);
  }

  /**
   * A hidden or removed message goes out without its body: moderating it must
   * not deliver the text again — to everyone in the room, including whoever
   * joined after it was sent and never saw it. Restoring sends it whole.
   */
  messageModerated(message: ChatMessageView): void {
    const payload =
      message.status === 'visible'
        ? message
        : { id: message.id, channelId: message.channelId, status: message.status };
    this.server?.to(channelRoom(message.channelId)).emit('message:moderated', payload);
  }

  /** Channel renamed/archived — open clients update their sidebar without a refetch. */
  channelUpdated(channel: ChatChannelView): void {
    this.server?.to(channelRoom(channel.id)).emit('channel:updated', channel);
  }

  typing(channelId: string, user: ChatSocketUser): void {
    this.server?.to(channelRoom(channelId)).emit('user:typing', {
      channelId,
      userId: user.userId,
      displayName: user.displayName,
    });
  }

  /**
   * Who is in the channel right now. `fetchSockets()` asks every node through
   * the Redis adapter, so this stays correct with more than one replica. A
   * user with two tabs open is one member.
   */
  async presence(channelId: string): Promise<ChatPresenceView> {
    if (!this.server) return { channelId, members: [] };

    const sockets = await this.server.in(channelRoom(channelId)).fetchSockets();
    const byUserId = new Map<string, { userId: string; displayName: string }>();
    for (const socket of sockets) {
      const user = (socket.data as ChatSocketData).user;
      if (user) byUserId.set(user.userId, { userId: user.userId, displayName: user.displayName });
    }
    return { channelId, members: [...byUserId.values()] };
  }

  async broadcastPresence(channelId: string): Promise<void> {
    if (!this.server) return;
    this.server.to(channelRoom(channelId)).emit('channel:presence', await this.presence(channelId));
  }

  /**
   * The user lost the membership the socket was opened with (removed,
   * disabled): drop every socket they have on that organization, on every
   * replica (Redis adapter). Otherwise they would keep receiving the rooms'
   * messages until the token expired. Best effort: the membership change is
   * already committed, so a failure here is logged, not thrown.
   */
  async disconnectMember(organizationId: string, userId: string): Promise<void> {
    if (!this.server) return;
    try {
      this.server.in(memberRoom(organizationId, userId)).disconnectSockets(true);
    } catch (err) {
      this.logger.warn(`could not disconnect chat sockets of ${userId}: ${String(err)}`);
    }
  }

  /**
   * A game's chat stopped being visible to people outside the owning studio
   * (draft, archived) or to everyone (deleted): take those sockets out of the
   * game's channel rooms and tell them, then refresh the presence of what is
   * left. `keepOrganizationId` is the org whose members keep access; null
   * evicts everyone. Best effort, like {@link disconnectMember}.
   */
  async revokeGameChannels(gameId: string, keepOrganizationId: string | null): Promise<void> {
    if (!this.server) return;
    try {
      const touched = new Set<string>();
      for (const socket of await this.server.fetchSockets()) {
        const data = socket.data as Partial<ChatSocketData>;
        if (!data.user || data.user.organizationId === keepOrganizationId) continue;
        for (const [channelId, channelGameId] of Object.entries(data.channelGames ?? {})) {
          const room = channelRoom(channelId);
          if (channelGameId !== gameId || !socket.rooms.has(room)) continue;
          socket.leave(room);
          socket.emit('channel:revoked', { channelId });
          touched.add(channelId);
        }
      }
      await Promise.all([...touched].map((channelId) => this.broadcastPresence(channelId)));
    } catch (err) {
      this.logger.warn(`could not revoke chat rooms of game ${gameId}: ${String(err)}`);
    }
  }
}
