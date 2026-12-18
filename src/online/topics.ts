export const TOPIC_PREFIX = 'sudam-3d-baduk-v1';

const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_MASK = 31; // ROOM_CODE_CHARS.length === 32 (exact power of 2, zero modulo bias)

export function presenceTopic(): string {
  return `${TOPIC_PREFIX}/presence/all`;
}

export function lobbyRoomsPrefix(): string {
  return `${TOPIC_PREFIX}/lobby/rooms/`;
}

export function lobbyRoomTopic(roomCode: string): string {
  return `${TOPIC_PREFIX}/lobby/rooms/${roomCode}`;
}

export function lobbyRoomsWildcardTopic(): string {
  return `${TOPIC_PREFIX}/lobby/rooms/+`;
}

export function lobbyRoomsReqTopic(): string {
  return `${TOPIC_PREFIX}/lobby/rooms_req`;
}

export function quickMatchTopic(): string {
  return `${TOPIC_PREFIX}/lobby/quickmatch`;
}

export function directTopic(clientId: string): string {
  return `${TOPIC_PREFIX}/direct/${clientId}`;
}

export function roomTopic(roomCode: string): string {
  return `${TOPIC_PREFIX}/room/${roomCode}`;
}

export function spectatorChatTopic(roomCode: string): string {
  return `${TOPIC_PREFIX}/room/${roomCode}/spectator_chat`;
}

export function adminBansTopic(): string {
  return `${TOPIC_PREFIX}/admin/bans`;
}

export function adminClosedRoomsTopic(): string {
  return `${TOPIC_PREFIX}/admin/closed_rooms`;
}

export function adminEventsTopic(): string {
  return `${TOPIC_PREFIX}/admin/events`;
}

export function normalizeRoomCode(raw: string): string | null {
  const cleaned = raw.replace(/[\s\-_]/g, '').toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(cleaned)) return null;
  return cleaned;
}

export function mqttTopicMatches(pattern: string, topic: string): boolean {
  if (pattern === topic) return true;
  const pParts = pattern.split('/');
  const tParts = topic.split('/');

  for (let i = 0; i < pParts.length; i++) {
    const p = pParts[i];
    if (p === '#') return true;
    if (i >= tParts.length) return false;
    if (p !== '+' && p !== tParts[i]) return false;
  }
  return pParts.length === tParts.length;
}

function fillRandomBytes(length: number): Uint8Array {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
    throw new Error('CSPRNG crypto.getRandomValues() is unavailable in this environment.');
  }
  const bytes = new Uint8Array(length);
  cryptoApi.getRandomValues(bytes);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function generateRoomCode(length = 6): string {
  if (!Number.isInteger(length) || length < 4 || length > 8) {
    throw new RangeError('Room code length must be an integer between 4 and 8.');
  }
  const bytes = fillRandomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ROOM_CODE_CHARS[bytes[i] & ROOM_CODE_MASK];
  }
  return out;
}

/** Generates a 128-bit cryptographically secure hex token (32 chars). */
export function generateChatToken(): string {
  return bytesToHex(fillRandomBytes(16));
}

/** Generates a CSPRNG envelope message identifier. */
export function generateMessageId(): string {
  return `${Date.now().toString(36)}_${bytesToHex(fillRandomBytes(12))}`;
}
