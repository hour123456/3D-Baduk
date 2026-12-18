import { ProfileManager, sanitizeNickname } from '../../profile/ProfileManager';
import { mqttTopicMatches } from '../topics';
import { OnlineMatchCallbacks } from '../OnlineMatchManager';
import { OnlineTransport, OnlineTransportStatus } from '../types';

export class InMemoryBrokerHub {
  public clients = new Set<MockTransport>();
  public retained = new Map<string, unknown>();

  public broadcast(sender: MockTransport, topic: string, data: unknown, retain: boolean): void {
    if (retain) {
      if (data === null) this.retained.delete(topic);
      else this.retained.set(topic, data);
    }
    for (const c of this.clients) {
      if (c === sender) continue;
      c.deliverIfSubscribed(topic, data);
    }
  }
}

export class MockTransport implements OnlineTransport {
  private hub: InMemoryBrokerHub;
  private connected = false;
  private subs = new Set<string>();
  private msgHandlers = new Set<(topic: string, data: unknown) => void>();
  private statusHandlers = new Set<(s: OnlineTransportStatus, l: string) => void>();

  public connectHook?: () => Promise<void> | void;
  public subscribeHook?: (topic: string) => Promise<void> | void;

  constructor(hub: InMemoryBrokerHub) {
    this.hub = hub;
    this.hub.clients.add(this);
  }

  public async connect(): Promise<void> {
    if (this.connectHook) await this.connectHook();
    this.connected = true;
    for (const h of this.statusHandlers) h('connected', 'MockHub');
  }

  public disconnect(): void {
    this.connected = false;
    this.subs.clear();
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public getBrokerLabel(): string {
    return 'MockHub';
  }

  public async subscribe(topic: string): Promise<void> {
    this.subs.add(topic);
    if (this.subscribeHook) await this.subscribeHook(topic);
    if (!this.subs.has(topic)) return;
    for (const [retTopic, retVal] of this.hub.retained.entries()) {
      if (mqttTopicMatches(topic, retTopic)) {
        for (const fn of this.msgHandlers) fn(retTopic, retVal);
      }
    }
  }

  public async unsubscribe(topic: string): Promise<void> {
    this.subs.delete(topic);
  }

  public publish(topic: string, data: unknown, options?: { retain?: boolean }): void {
    const clone = data === null ? null : JSON.parse(JSON.stringify(data));
    this.hub.broadcast(this, topic, clone, Boolean(options?.retain));
  }

  public deliverIfSubscribed(topic: string, data: unknown): void {
    for (const pattern of this.subs) {
      if (mqttTopicMatches(pattern, topic)) {
        for (const fn of this.msgHandlers) fn(topic, data);
        break;
      }
    }
  }

  public onMessage(handler: (topic: string, data: unknown) => void): () => void {
    this.msgHandlers.add(handler);
    return () => this.msgHandlers.delete(handler);
  }

  public onStatusChange(
    handler: (status: OnlineTransportStatus, brokerLabel: string) => void
  ): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  public getSubscriptions(): string[] {
    return Array.from(this.subs);
  }

  public getListenerCounts(): { message: number; status: number } {
    return {
      message: this.msgHandlers.size,
      status: this.statusHandlers.size,
    };
  }
}

export function makeFakeProfile(
  clientId: string,
  nickname: string,
  accountId: string = clientId
): ProfileManager {
  let currentNick = nickname;
  return {
    getProfile: () => ({ clientId, accountId, nickname: currentNick }),
    getClientId: () => clientId,
    getAccountId: () => accountId,
    getNickname: () => currentNick,
    setNickname: (n: string) => {
      currentNick = sanitizeNickname(n) || currentNick;
      return currentNick;
    },
    onChange: () => () => {},
  } as unknown as ProfileManager;
}

export function makeBaseCallbacks(
  overrides: Partial<OnlineMatchCallbacks> = {}
): OnlineMatchCallbacks {
  return {
    onStatusChange: () => {},
    onPhaseChange: () => {},
    onOpenRoomsUpdated: () => {},
    onWaitingRoomReady: () => {},
    onMatchStart: () => {},
    onRemoteMove: () => {},
    onRemotePass: () => {},
    onRemoteDeadToggle: () => {},
    onScoreAgreementChanged: () => {},
    onScoreBothAgreed: () => {},
    onRemoteScoreResume: () => {},
    onRemoteResign: () => {},
    onRemoteTimeout: () => {},
    onUndoRequested: () => {},
    onUndoResolved: () => {},
    onRematchRequested: () => {},
    onRematchDeclined: () => {},
    onRemoteChat: () => {},
    onOpponentLeft: () => {},
    onLatencyUpdated: () => {},
    onSyncRequested: () => null,
    onSyncSnapshotReceived: () => {},
    onError: () => {},
    ...overrides,
  };
}

export function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}
