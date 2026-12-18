export interface PlayerProfile {
  clientId: string;
  accountId: string;
  nickname: string;
}

const LOCAL_STORAGE_KEY = 'sudam_player_profile_v1';
const LOCAL_ACCOUNT_KEY = 'sudam_account_id_v1';
const SESSION_CLIENT_KEY = 'sudam_tab_client_id_v1';
const SESSION_NICK_KEY = 'sudam_tab_nickname_v1';

// Accepts legacy `acc_<16hex>` / `acc_<ts>_<rand>` and `sd_<16hex>` / `sd_<ts>_<rand>`,
// while rejecting empty suffixes and MQTT wildcards/separators (`+`, `#`, `/`).
const ACCOUNT_ID_PATTERN = /^acc_[a-zA-Z0-9_-]{8,36}$/;
const CLIENT_ID_PATTERN = /^sd_[a-zA-Z0-9_-]{8,36}$/;

const BADUK_TITLES = ['수담기사', '반상명인', '오석기성', '청풍국수', '묘수탐구', '초읽기달인'];

type StorageHost = {
  window?: { localStorage?: Storage; sessionStorage?: Storage };
  localStorage?: Storage;
  sessionStorage?: Storage;
};

function getSafeStorage(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    const host = globalThis as unknown as StorageHost;
    return host.window?.[kind] ?? host[kind] ?? null;
  } catch {
    return null;
  }
}

function readStorageItem(kind: 'localStorage' | 'sessionStorage', key: string): string | null {
  try {
    return getSafeStorage(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorageItemIfChanged(
  kind: 'localStorage' | 'sessionStorage',
  key: string,
  value: string
): void {
  try {
    const storage = getSafeStorage(kind);
    if (!storage) return;
    if (storage.getItem(key) === value) return;
    storage.setItem(key, value);
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function isValidAccountId(id: string | null | undefined): id is string {
  return typeof id === 'string' && ACCOUNT_ID_PATTERN.test(id);
}

export function isValidClientId(id: string | null | undefined): id is string {
  return typeof id === 'string' && CLIENT_ID_PATTERN.test(id);
}

export function sanitizeNickname(raw: string): string {
  const stripped = raw
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(stripped);
  return chars.slice(0, 14).join('').trim();
}

function generatePrefixedId(prefix: 'sd' | 'acc'): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `${prefix}_${cryptoObj.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10).padEnd(6, '0');
  return `${prefix}_${ts}_${rand}`;
}

export function generateRandomClientId(): string {
  return generatePrefixedId('sd');
}

export function generateRandomAccountId(): string {
  return generatePrefixedId('acc');
}

export function generateDefaultNickname(): string {
  const prefix = BADUK_TITLES[Math.floor(Math.random() * BADUK_TITLES.length)];
  const num = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}_${num}`;
}

export class ProfileManager {
  private clientId: string;
  private accountId: string;
  private nickname: string;
  private listeners = new Set<(nickname: string) => void>();

  constructor() {
    this.clientId = this.loadOrCreateClientId();
    this.accountId = this.loadOrCreateAccountId();
    this.nickname = this.loadOrCreateNickname();
  }

  private loadOrCreateAccountId(): string {
    const existing = readStorageItem('localStorage', LOCAL_ACCOUNT_KEY);
    if (isValidAccountId(existing)) {
      return existing;
    }
    const created = generateRandomAccountId();
    writeStorageItemIfChanged('localStorage', LOCAL_ACCOUNT_KEY, created);
    return created;
  }

  private loadOrCreateClientId(): string {
    const existing = readStorageItem('sessionStorage', SESSION_CLIENT_KEY);
    if (isValidClientId(existing)) {
      return existing;
    }
    const created = generateRandomClientId();
    writeStorageItemIfChanged('sessionStorage', SESSION_CLIENT_KEY, created);
    return created;
  }

  private loadOrCreateNickname(): string {
    const tabNick = readStorageItem('sessionStorage', SESSION_NICK_KEY);
    if (tabNick) {
      const cleanTab = sanitizeNickname(tabNick);
      if (cleanTab.length > 0) return cleanTab;
    }

    const raw = readStorageItem('localStorage', LOCAL_STORAGE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { nickname?: unknown };
        if (typeof parsed?.nickname === 'string') {
          const clean = sanitizeNickname(parsed.nickname);
          if (clean.length > 0) {
            writeStorageItemIfChanged('sessionStorage', SESSION_NICK_KEY, clean);
            return clean;
          }
        }
      } catch {
        // Ignore malformed persisted profile JSON
      }
    }

    const fallback = generateDefaultNickname();
    this.persistNickname(fallback);
    return fallback;
  }

  private persistNickname(nick: string): void {
    writeStorageItemIfChanged('sessionStorage', SESSION_NICK_KEY, nick);
    writeStorageItemIfChanged('localStorage', LOCAL_STORAGE_KEY, JSON.stringify({ nickname: nick }));
  }

  public getProfile(): PlayerProfile {
    return {
      clientId: this.clientId,
      accountId: this.accountId,
      nickname: this.nickname,
    };
  }

  public getClientId(): string {
    return this.clientId;
  }

  public getAccountId(): string {
    return this.accountId;
  }

  public getNickname(): string {
    return this.nickname;
  }

  public setNickname(rawInput: string): string {
    const cleaned = sanitizeNickname(rawInput);
    const next = cleaned.length > 0 ? cleaned : this.nickname;
    if (next === this.nickname) {
      return this.nickname;
    }
    this.nickname = next;
    this.persistNickname(next);

    for (const listener of this.listeners) {
      try {
        listener(this.nickname);
      } catch {
        // Isolate subscriber errors
      }
    }
    return this.nickname;
  }

  public onChange(listener: (nickname: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
