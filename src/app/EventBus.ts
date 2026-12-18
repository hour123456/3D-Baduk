export type EventListener<T> = (payload: T) => void;

/**
 * Lightweight typed pub/sub bus with isolated listener execution.
 * Used for transient imperative UI notifications (toasts, modals, chat bubbles).
 */
export class EventBus<EventMap extends object> {
  private readonly listeners = new Map<keyof EventMap, Set<EventListener<unknown>>>();

  public on<K extends keyof EventMap>(event: K, listener: EventListener<EventMap[K]>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as EventListener<unknown>;
    set.add(wrapped);
    return () => this.off(event, listener);
  }

  public once<K extends keyof EventMap>(event: K, listener: EventListener<EventMap[K]>): () => void {
    const off = this.on(event, (payload) => {
      off();
      listener(payload);
    });
    return off;
  }

  public off<K extends keyof EventMap>(event: K, listener: EventListener<EventMap[K]>): void {
    const set = this.listeners.get(event);
    if (!set) return;
    set.delete(listener as EventListener<unknown>);
    if (set.size === 0) {
      this.listeners.delete(event);
    }
  }

  public emit<K extends keyof EventMap>(
    event: K,
    ...args: EventMap[K] extends undefined ? [payload?: EventMap[K]] : [payload: EventMap[K]]
  ): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;
    const payload = args[0] as EventMap[K];
    const snapshot = Array.from(set);
    for (const listener of snapshot) {
      try {
        (listener as EventListener<EventMap[K]>)(payload);
      } catch (err) {
        console.error(`[EventBus] listener failed for "${String(event)}"`, err);
      }
    }
  }

  public clear(): void {
    this.listeners.clear();
  }
}
