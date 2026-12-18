import mqtt from 'mqtt';
import type { MqttClient } from 'mqtt';
import { generateMessageId, mqttTopicMatches } from '../topics';
import type { OnlineTransportStatus, TransportAdapter } from '../types';

export type { TransportAdapter };
export { mqttTopicMatches };

export interface BrokerEndpoint { url: string; label: string; }
export interface MultiBrokerTransportOptions {
  endpoints?: BrokerEndpoint[];
  connectFn?: typeof mqtt.connect;
  connectTimeoutMs?: number;
  failTimerMs?: number;
  subscribeTimeoutMs?: number;
  maxConsecutiveFailures?: number;
  localBusChannelName?: string;
}

const DEFAULT_ENDPOINTS: readonly BrokerEndpoint[] = [
  { url: 'wss://broker.emqx.io:8084/mqtt', label: '글로벌 서버 #1 (EMQX)' },
  { url: 'wss://broker.hivemq.com:8884/mqtt', label: '글로벌 서버 #2 (HiveMQ)' },
  { url: 'wss://test.mosquitto.org:8081/mqtt', label: '글로벌 서버 #3 (Mosquitto)' },
];
const LOCAL_BUS_NAME = 'sudam_3d_baduk_bus_v1';
interface ViteImportMeta { env?: { VITE_MQTT_BROKER_URL?: string }; }

function resolveConfiguredEndpoints(override?: BrokerEndpoint[]): BrokerEndpoint[] {
  if (override && override.length > 0) return override.slice();
  const list: BrokerEndpoint[] = [];
  const rawPrimary = (import.meta as unknown as ViteImportMeta).env?.VITE_MQTT_BROKER_URL;
  if (typeof rawPrimary === 'string') {
    const trimmed = rawPrimary.trim();
    if (trimmed.startsWith('wss://') || trimmed.startsWith('ws://')) {
      list.push({ url: trimmed, label: '사용자 지정 서버 (Primary)' });
    }
  }
  for (const ep of DEFAULT_ENDPOINTS) {
    if (!list.some((existing) => existing.url === ep.url)) list.push(ep);
  }
  return list;
}

function resolveMqttConnect(): typeof mqtt.connect {
  const mod = mqtt as unknown as { connect?: typeof mqtt.connect; default?: { connect?: typeof mqtt.connect } };
  if (typeof mod.connect === 'function') return mod.connect;
  if (mod.default && typeof mod.default.connect === 'function') return mod.default.connect;
  throw new Error('MQTT browser client connect function not found.');
}

function safeEndClient(client: MqttClient | null): void {
  if (!client) return;
  try {
    client.removeAllListeners?.();
    client.end(true);
  } catch { /* ignore teardown errors */ }
}

export class MultiBrokerTransport implements TransportAdapter {
  private readonly clientTag: string;
  private readonly endpoints: BrokerEndpoint[];
  private readonly connectFnOverride?: typeof mqtt.connect;
  private readonly connectTimeoutMs: number;
  private readonly failTimerMs: number;
  private readonly subscribeTimeoutMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly localBusChannelName: string;

  private client: MqttClient | null = null;
  private localBus: BroadcastChannel | null = null;
  private status: OnlineTransportStatus = 'disconnected';
  private activeBrokerLabel = '연결 대기';
  private activeBrokerIndex = 0;
  private usingLocalFallback = false;
  private consecutiveFailures = 0;
  private rotating = false;
  private connectGeneration = 0;
  private connectPromise: Promise<void> | null = null;
  private activeAttemptCleanup: (() => void) | null = null;

  private readonly activeSubscriptions = new Set<string>();
  private readonly messageHandlers = new Set<(topic: string, data: unknown) => void>();
  private readonly statusHandlers = new Set<(status: OnlineTransportStatus, label: string) => void>();

  constructor(clientId: string, options?: MultiBrokerTransportOptions) {
    this.clientTag = clientId;
    this.endpoints = resolveConfiguredEndpoints(options?.endpoints);
    this.connectFnOverride = options?.connectFn;
    this.connectTimeoutMs = options?.connectTimeoutMs ?? 5500;
    this.failTimerMs = options?.failTimerMs ?? 5800;
    this.subscribeTimeoutMs = options?.subscribeTimeoutMs ?? 4000;
    this.maxConsecutiveFailures = Math.max(1, options?.maxConsecutiveFailures ?? 3);
    this.localBusChannelName = options?.localBusChannelName ?? LOCAL_BUS_NAME;
    this.initLocalBus();
  }

  private initLocalBus(): void {
    if (this.localBus || typeof BroadcastChannel === 'undefined') return;
    try {
      const bus = new BroadcastChannel(this.localBusChannelName);
      bus.onmessage = (ev: MessageEvent) => {
        if (this.client?.connected) return; // Disable duplicate local relay when MQTT is live
        const msg = ev.data as { topic?: string; data?: unknown } | undefined;
        if (!msg || typeof msg.topic !== 'string') return;
        for (const sub of this.activeSubscriptions) {
          if (mqttTopicMatches(sub, msg.topic)) { this.emitMessage(msg.topic, msg.data); break; }
        }
      };
      this.localBus = bus;
    } catch { this.localBus = null; }
  }
  private setStatus(next: OnlineTransportStatus, label?: string): void {
    this.status = next;
    if (label) this.activeBrokerLabel = label;
    for (const fn of this.statusHandlers) fn(this.status, this.activeBrokerLabel);
  }
  private emitMessage(topic: string, data: unknown): void {
    for (const fn of this.messageHandlers) fn(topic, data);
  }
  public isConnected(): boolean {
    return this.status === 'connected' && (Boolean(this.client?.connected) || this.usingLocalFallback);
  }
  public getBrokerLabel(): string { return this.activeBrokerLabel; }

  public async connect(): Promise<void> {
    if (this.isConnected()) return;
    if (this.connectPromise) return this.connectPromise;
    this.initLocalBus();
    const gen = this.connectGeneration;
    const promise = this.connectWithFailover(this.activeBrokerIndex, gen).finally(() => {
      if (this.connectPromise === promise) this.connectPromise = null;
    });
    this.connectPromise = promise;
    return promise;
  }

  private async connectWithFailover(startIndex: number, gen: number): Promise<void> {
    const connectFn = this.connectFnOverride ?? resolveMqttConnect();
    for (let offset = 0; offset < this.endpoints.length; offset++) {
      if (gen !== this.connectGeneration) return;
      const idx = (startIndex + offset) % this.endpoints.length;
      const endpoint = this.endpoints[idx];
      this.setStatus('connecting', endpoint.label);
      const connected = await this.attemptConnect(connectFn, endpoint, idx, gen);
      if (gen !== this.connectGeneration) return;
      if (connected) {
        for (const topic of this.activeSubscriptions) this.client?.subscribe(topic, { qos: 0 });
        return;
      }
    }
    if (gen !== this.connectGeneration) return;
    if (this.localBus) {
      this.usingLocalFallback = true; this.rotating = false;
      this.setStatus('connected', '로컬 브라우저 중계 모드');
      return;
    }
    this.usingLocalFallback = false; this.rotating = false;
    this.setStatus('error', '중계 서버 연결 실패');
    throw new Error('온라인 중계 서버에 연결할 수 없습니다. 인터넷 연결을 확인해 주세요.');
  }
  private attemptConnect(connectFn: typeof mqtt.connect, endpoint: BrokerEndpoint, brokerIndex: number, gen: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const candidate = connectFn(endpoint.url, {
        clientId: `${this.clientTag}_${generateMessageId().slice(-8)}`,
        clean: true, connectTimeout: this.connectTimeoutMs, reconnectPeriod: 3500, keepalive: 30,
      });
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true; clearTimeout(failTimer);
        if (this.activeAttemptCleanup === abort) this.activeAttemptCleanup = null;
        if (!ok) safeEndClient(candidate);
        resolve(ok);
      };
      const abort = (): void => finish(false);
      this.activeAttemptCleanup = abort;
      const failTimer = setTimeout(() => finish(false), this.failTimerMs);
      candidate.once('connect', () => {
        if (settled || gen !== this.connectGeneration) { finish(false); return; }
        this.attachClient(candidate, endpoint.label, brokerIndex);
        finish(true);
      });
      candidate.once('error', () => finish(false));
    });
  }
  private attachClient(client: MqttClient, label: string, brokerIndex: number): void {
    if (this.client && this.client !== client) safeEndClient(this.client);
    this.client = client; this.activeBrokerIndex = brokerIndex;
    this.usingLocalFallback = false; this.consecutiveFailures = 0; this.rotating = false;
    this.setStatus('connected', label);
    client.on('message', (topic: string, payloadBuf: Uint8Array) => {
      const raw = new TextDecoder().decode(payloadBuf).trim();
      if (!raw) { this.emitMessage(topic, null); return; }
      try { this.emitMessage(topic, JSON.parse(raw) as unknown); } catch { /* ignore malformed JSON */ }
    });
    client.on('connect', () => {
      if (this.client !== client || this.status === 'disconnected') return;
      this.usingLocalFallback = false; this.consecutiveFailures = 0; this.rotating = false;
      this.setStatus('connected', label);
      for (const topic of this.activeSubscriptions) client.subscribe(topic, { qos: 0 });
    });
    client.on('offline', () => { if (this.client === client && this.status !== 'disconnected') this.setStatus('reconnecting', label); });
    client.on('reconnect', () => {
      if (this.client !== client || this.status === 'disconnected') return;
      this.setStatus('reconnecting', label);
      this.recordFailureAndMaybeRotate(client);
    });
    client.on('error', () => { if (this.client === client && this.status !== 'disconnected') this.recordFailureAndMaybeRotate(client); });
  }

  private recordFailureAndMaybeRotate(sourceClient: MqttClient): void {
    if (this.rotating || this.connectPromise) return;
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures < this.maxConsecutiveFailures) return;
    this.rotating = true;
    this.consecutiveFailures = 0;
    const nextIndex = (this.activeBrokerIndex + 1) % this.endpoints.length;
    if (this.client === sourceClient) this.client = null;
    safeEndClient(sourceClient);
    const gen = this.connectGeneration;
    const promise = this.connectWithFailover(nextIndex, gen)
      .catch(() => { /* status already set */ })
      .finally(() => { if (this.connectPromise === promise) this.connectPromise = null; });
    this.connectPromise = promise;
  }

  public disconnect(): void {
    this.connectGeneration += 1;
    this.activeAttemptCleanup?.(); this.activeAttemptCleanup = null;
    this.connectPromise = null; this.activeSubscriptions.clear();
    safeEndClient(this.client); this.client = null;
    this.usingLocalFallback = false; this.consecutiveFailures = 0; this.rotating = false;
    if (this.localBus) {
      try { this.localBus.close(); } catch { /* ignore */ }
      this.localBus = null;
    }
    this.setStatus('disconnected', '연결 종료');
  }
  private runWithTimeout(invoke: (done: () => void) => void): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(finish, this.subscribeTimeoutMs);
      invoke(finish);
    });
  }

  public async subscribe(topic: string): Promise<void> {
    this.activeSubscriptions.add(topic);
    const client = this.client;
    if (!client || !client.connected) return;
    await this.runWithTimeout((done) => { client.subscribe(topic, { qos: 0 }, done); });
  }

  public async unsubscribe(topic: string): Promise<void> {
    this.activeSubscriptions.delete(topic);
    const client = this.client;
    if (!client || !client.connected) return;
    await this.runWithTimeout((done) => { client.unsubscribe(topic, done); });
  }

  public publish(topic: string, data: unknown, options?: { retain?: boolean }): void {
    if (this.client?.connected) {
      this.client.publish(topic, data === null ? '' : JSON.stringify(data), { qos: 0, retain: Boolean(options?.retain) });
      return;
    }
    if (this.localBus) {
      try { this.localBus.postMessage({ topic, data }); } catch { /* ignore */ }
    }
  }

  public onMessage(handler: (topic: string, data: unknown) => void): () => void {
    this.messageHandlers.add(handler);
    return () => { this.messageHandlers.delete(handler); };
  }

  public onStatusChange(handler: (status: OnlineTransportStatus, brokerLabel: string) => void): () => void {
    this.statusHandlers.add(handler);
    return () => { this.statusHandlers.delete(handler); };
  }
}
