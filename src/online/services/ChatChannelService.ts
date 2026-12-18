import { BLACK, PlayerColor, WHITE } from '../../rules/types';
import type { ProfileManager } from '../../profile/ProfileManager';
import { directTopic, spectatorChatTopic } from '../topics';
import type { MessageBus } from '../transport/MessageBus';
import type {
  LegacyChatPayload,
  OnlineEnvelope,
  OnlineRoleInfo,
  OnlineSessionPhase,
  OnlineSessionRole,
  PlayerChatPayload,
  SpectatorChatPayload,
} from '../types';

export interface ChatChannelServiceOptions {
  getPhase: () => OnlineSessionPhase;
  getSessionRole: () => OnlineSessionRole;
  getActiveRoomCode: () => string | null;
  getRoleInfo: () => OnlineRoleInfo | null;
  getPlayerChatToken: () => string | undefined;
  onRemoteChat: (senderName: string, senderColor: PlayerColor, text: string) => void;
  onRemotePlayerChat?: (senderName: string, senderColor: PlayerColor, text: string) => void;
  onRemoteSpectatorChat?: (senderName: string, senderId: string, text: string) => void;
}

export class ChatChannelService {
  private readonly profile: ProfileManager;
  private readonly bus: MessageBus;
  private readonly opts: ChatChannelServiceOptions;

  constructor(
    profile: ProfileManager,
    bus: MessageBus,
    opts: ChatChannelServiceOptions
  ) {
    this.profile = profile;
    this.bus = bus;
    this.opts = opts;
  }

  public sendPlayerChat(text: string): boolean {
    const roomCode = this.opts.getActiveRoomCode();
    const role = this.opts.getRoleInfo();
    const token = this.opts.getPlayerChatToken();
    if (
      this.opts.getPhase() !== 'in_game' ||
      this.opts.getSessionRole() !== 'player' ||
      !roomCode ||
      !role ||
      !role.opponentId ||
      !token
    ) {
      return false;
    }

    const trimmed = text.trim().slice(0, 120);
    if (!trimmed) return false;

    // Strictly 1:1 unicast to opponent's directTopic with secret token
    this.bus.send(directTopic(role.opponentId), 'player_chat', {
      roomCode,
      token,
      senderName: this.profile.getNickname(),
      senderColor: role.myColor,
      text: trimmed,
    });
    return true;
  }

  public sendSpectatorChat(text: string): boolean {
    const roomCode = this.opts.getActiveRoomCode();
    if (
      this.opts.getPhase() !== 'spectating' ||
      this.opts.getSessionRole() !== 'spectator' ||
      !roomCode
    ) {
      return false;
    }

    const trimmed = text.trim().slice(0, 120);
    if (!trimmed) return false;

    // Strictly isolated spectator-only channel
    this.bus.send(spectatorChatTopic(roomCode), 'spectator_chat', {
      roomCode,
      senderName: this.profile.getNickname(),
      text: trimmed,
    });
    return true;
  }

  public sendChat(text: string): void {
    const role = this.opts.getSessionRole();
    if (role === 'spectator') {
      this.sendSpectatorChat(text);
    } else if (role === 'player') {
      this.sendPlayerChat(text);
    }
  }

  public handlePlayerEnvelope(env: OnlineEnvelope): void {
    if (env.type !== 'player_chat') return;
    const role = this.opts.getRoleInfo();
    const roomCode = this.opts.getActiveRoomCode();
    const expectedToken = this.opts.getPlayerChatToken();
    if (
      this.opts.getPhase() !== 'in_game' ||
      this.opts.getSessionRole() !== 'player' ||
      !role ||
      !role.opponentId ||
      env.senderId !== role.opponentId ||
      !roomCode ||
      !expectedToken
    ) {
      return;
    }

    const p = env.payload as Partial<PlayerChatPayload> | null;
    if (!p || p.roomCode !== roomCode || p.token !== expectedToken || typeof p.text !== 'string') {
      return;
    }
    if (!p.text.trim()) return;

    const color = p.senderColor ?? (role.myColor === BLACK ? WHITE : BLACK);
    const senderName = p.senderName || role.opponentName;
    this.opts.onRemotePlayerChat?.(senderName, color, p.text);
    this.opts.onRemoteChat(senderName, color, p.text);
  }

  public handleSpectatorEnvelope(env: OnlineEnvelope): void {
    if (env.type !== 'spectator_chat') return;
    const roomCode = this.opts.getActiveRoomCode();
    if (
      !roomCode ||
      this.opts.getPhase() !== 'spectating' ||
      this.opts.getSessionRole() !== 'spectator'
    ) {
      return;
    }

    const p = env.payload as Partial<SpectatorChatPayload> | null;
    if (!p || p.roomCode !== roomCode || typeof p.text !== 'string' || !p.text.trim()) return;
    this.opts.onRemoteSpectatorChat?.(p.senderName || '관전자', env.senderId, p.text);
  }

  public handleLegacyRoomChat(env: OnlineEnvelope): void {
    if (env.type !== 'chat') return;
    const role = this.opts.getRoleInfo();
    // Normal spectators NEVER receive player chat; players accept ONLY authenticated opponent
    if (
      this.opts.getPhase() !== 'in_game' ||
      this.opts.getSessionRole() !== 'player' ||
      !role ||
      !role.opponentId ||
      env.senderId !== role.opponentId
    ) {
      return;
    }

    const p = env.payload as Partial<LegacyChatPayload> | null;
    if (!p || typeof p.text !== 'string' || !p.text.trim()) return;
    const color = p.senderColor ?? (role.myColor === BLACK ? WHITE : BLACK);
    const senderName = p.senderName || role.opponentName;
    this.opts.onRemotePlayerChat?.(senderName, color, p.text);
    this.opts.onRemoteChat(senderName, color, p.text);
  }

  public dispose(): void {
    // Stateless service; no timers or listeners held
  }
}
