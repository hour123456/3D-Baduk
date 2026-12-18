export type BadukRulesetKey = 'korean' | 'chinese';
export type OmokRulesetKey = 'renju' | 'freestyle';

/**
 * Bounded O(1) LRU cache backed by `Map` insertion order.
 */
export class LruCache<V> {
  private readonly map = new Map<string, V>();
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  public get size(): number {
    return this.map.size;
  }

  public get(key: string): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  public has(key: string): boolean {
    return this.map.has(key);
  }

  public set(key: string, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.capacity) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  public delete(key: string): boolean {
    return this.map.delete(key);
  }

  public clear(): void {
    this.map.clear();
  }
}

/**
 * Composite key for Baduk NN evaluations isolating board size, ruleset, komi,
 * side-to-move, simple ko point, and whether the opponent just passed.
 */
export function buildBadukCacheKey(
  boardHash: string | bigint,
  size: number,
  ruleset: BadukRulesetKey,
  komi: number,
  color: 1 | 2,
  koIdx: number,
  opponentPassed: boolean
): string {
  const hashStr = typeof boardHash === 'bigint' ? boardHash.toString(16) : boardHash;
  const komiHalf = Math.round(komi * 2);
  const passFlag = opponentPassed ? 1 : 0;
  return `b|${size}|${ruleset}|${komiHalf}|${color}|${koIdx}|${passFlag}|${hashStr}`;
}

/**
 * Composite key for Omok NN / transposition evaluations isolating board size,
 * ruleset (renju vs freestyle), and side-to-move.
 */
export function buildOmokCacheKey(
  boardHash: string | bigint,
  size: number,
  omokRuleset: OmokRulesetKey,
  color: 1 | 2
): string {
  const hashStr = typeof boardHash === 'bigint' ? boardHash.toString(16) : boardHash;
  return `o|${size}|${omokRuleset}|${color}|${hashStr}`;
}
