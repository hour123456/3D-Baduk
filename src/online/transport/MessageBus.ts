import { generateMessageId } from '../topics';
import type {
  OnlineEnvelope,
  OnlineEnvelopePayloadMap,
  OnlineEnvelopeType,
  TransportAdapter,
} from '../types';

const DEFAULT_SEEN_CAPACITY = 1000;

export class TimerBag {
  private readonly timeouts = new Set<ReturnType<typeof setTimeout>>();
  private readonly intervals = new Set<ReturnType<typeof setInterval>>();

  public setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const handle = setTimeout(() => {
      this.timeouts.delete(handle);
      fn();
    }, ms);
    this.timeouts.add(handle);
    return handle;
  }

  public clearTimeout(handle: ReturnType<typeof setTimeout> | null | undefined): void {
    if (!handle) return;
    clearTimeout(handle);
    this.timeouts.delete(handle);
  }

  public setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval> {
    const handle = setInterval(fn, ms);
    this.intervals.add(handle);
    return handle;
  }

  public clearInterval(handle: ReturnType<typeof setInterval> | null | undefined): void {
    if (!handle) return;
    clearInterval(handle);
    this.intervals.delete(handle);
  }

  public clearAll(): void {
    for (const handle of this.timeouts) {
      clearTimeout(handle);
    }
    this.timeouts.clear();
    for (const handle of this.intervals) {
      clearInterval(handle);
    }
    this.intervals.clear();
  }
}

class SeenIdRing {
  private readonly capacity: number;
  private readonly ids = new Set<string>();
  private readonly ring: string[];
  private cursor = 0;

  constructor(capacity = DEFAULT_SEEN_CAPACITY) {
    this.capacity = Math.max(1, capacity);
    this.ring = new Array<string>(this.capacity);
  }

  public markSeen(id: string): boolean {
    if (this.ids.has(id)) return false;
    if (this.ids.size >= this.capacity) {
      const evicted = this.ring[this.cursor];
      if (evicted) {
        this.ids.delete(evicted);
      }
    }
    this.ring[this.cursor] = id;
    this.cursor = (this.cursor + 1) % this.capacity;
    this.ids.add(id);
    return true;
  }

  public clear(): void {
    this.ids.clear();
    this.ring.fill('');
    this.cursor = 0;
  }
}

export class MessageBus {
  private readonly transport: TransportAdapter;
  private readonly getSenderId: () => string;
  private readonly seen: SeenIdRing;
  public readonly timers: TimerBag;

  private readonly rawHandlers = new Set<(topic: string, data: unknown) => void>();
  private readonly envelopeHandlers = new Set<(topic: string, env: OnlineEnvelope) => void>();
  private readonly unsubTransport: () => void;
  private disposed = false;

  constructor(
    transport: TransportAdapter,
    getSenderId: () => string,
    seenCapacity = DEFAULT_SEEN_CAPACITY
  ) {
    this.transport = transport;
    this.getSenderId = getSenderId;
    this.seen = new SeenIdRing(seenCapacity);
    this.timers = new TimerBag();
    this.unsubTransport = this.transport.onMessage((topic, data) => this.dispatch(topic, data));
  }

  public parseEnvelope(data: unknown): OnlineEnvelope | null {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const candidate = data as Partial<OnlineEnvelope>;
    if (
      typeof candidate.msgId !== 'string' ||
      !candidate.msgId ||
      typeof candidate.senderId !== 'string' ||
      !candidate.senderId ||
      typeof candidate.type !== 'string' ||
      !candidate.type
    ) {
      return null;
    }
    return {
      msgId: candidate.msgId,
      senderId: candidate.senderId,
      sentAt: typeof candidate.sentAt === 'number' ? candidate.sentAt : 0,
      type: candidate.type,
      payload: candidate.payload,
    };
  }

  public createEnvelope<K extends OnlineEnvelopeType>(
    type: K,
    payload: OnlineEnvelopePayloadMap[K]
  ): OnlineEnvelope<OnlineEnvelopePayloadMap[K]> {
    return {
      msgId: generateMessageId(),
      senderId: this.getSenderId(),
      sentAt: Date.now(),
      type,
      payload,
    };
  }

  public send<K extends OnlineEnvelopeType>(
    topic: string,
    type: K,
    payload: OnlineEnvelopePayloadMap[K]
  ): OnlineEnvelope<OnlineEnvelopePayloadMap[K]> {
    const env = this.createEnvelope(type, payload);
    this.transport.publish(topic, env);
    return env;
  }

  public sendRaw(topic: string, data: unknown, options?: { retain?: boolean }): void {
    this.transport.publish(topic, data, options);
  }

  public markSeen(msgId: string): boolean {
    return this.seen.markSeen(msgId);
  }

  public onRawMessage(handler: (topic: string, data: unknown) => void): () => void {
    this.rawHandlers.add(handler);
    return () => {
      this.rawHandlers.delete(handler);
    };
  }

  public onEnvelope(handler: (topic: string, env: OnlineEnvelope) => void): () => void {
    this.envelopeHandlers.add(handler);
    return () => {
      this.envelopeHandlers.delete(handler);
    };
  }

  private dispatch(topic: string, data: unknown): void {
    if (this.disposed) return;

    for (const handler of this.rawHandlers) {
      handler(topic, data);
    }

    const env = this.parseEnvelope(data);
    if (!env) return;
    if (!this.seen.markSeen(env.msgId)) return;

    for (const handler of this.envelopeHandlers) {
      handler(topic, env);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.timers.clearAll();
    this.unsubTransport();
    this.rawHandlers.clear();
    this.envelopeHandlers.clear();
    this.seen.clear();
  }
}
