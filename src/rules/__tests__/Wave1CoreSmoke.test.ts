import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADMIN_KEY_VERSION,
  ADMIN_ENCRYPT_PUBLIC_JWK,
  ADMIN_SIGN_PUBLIC_JWK,
} from '../../online/crypto/adminPublicKeys';
import {
  canonicalizePayload,
  detectPublicIp,
  encryptIpForAdmin,
  hashIpAddress,
  matchActiveBan,
  maskIpForLabel,
  pruneExpiredBans,
  verifyAdminSignature,
} from '../../online/crypto/adminVerifier';
import {
  decryptIpWithPrivateJwk,
  signPayloadWithPrivateJwk,
} from '../../online/crypto/adminSigner';
import { MultiBrokerTransport } from '../../online/transport/MultiBrokerTransport';
import { MessageBus, TimerBag } from '../../online/transport/MessageBus';
import { generateChatToken, generateRoomCode } from '../../online/topics';
import type { OnlineTransport, OnlineTransportStatus } from '../../online/types';
import {
  LruCache,
  buildBadukCacheKey,
  buildOmokCacheKey,
} from '../../ai/core/LruCache';
import { areKataGoJsWeightsReleased, getKataGoModelSync } from '../../ai/katago/KataGoModelStore';
import {
  evaluateKataGoPosition,
  evaluateKataGoPositionJsFallback,
  isWasmSimdActive,
  releaseKataGoRuntimeWeights,
} from '../../ai/katago/KataGoNet';
import type { KataGoInputPosition } from '../../ai/katago/KataGoEncoder';
import { BLACK, WHITE } from '../../rules/types';

const VENDOR_KATAGO_DIR = path.resolve(process.cwd(), 'vendor', 'katago');
const VENDOR_KATAGO_EXE = path.join(VENDOR_KATAGO_DIR, 'katago.exe');
const VENDOR_KATAGO_MODEL = path.join(VENDOR_KATAGO_DIR, 'kata1-b6c96.txt.gz');
const VENDOR_KATAGO_CFG = path.join(VENDOR_KATAGO_DIR, 'analysis.cfg');
const HAS_NATIVE_KATAGO =
  fs.existsSync(VENDOR_KATAGO_EXE) &&
  fs.existsSync(VENDOR_KATAGO_MODEL) &&
  fs.existsSync(VENDOR_KATAGO_CFG);

const GO_LETTERS = 'ABCDEFGHJKLMNOPQRST';

function coordToGtp(coord: { x: number; y: number }, size: number): string {
  return `${GO_LETTERS[coord.x]}${size - coord.y}`;
}

function gtpToIdx(gtp: string, size: number): number {
  const trimmed = gtp.trim().toUpperCase();
  if (trimmed === 'PASS') return size * size;
  const x = GO_LETTERS.indexOf(trimmed[0]);
  const y = size - parseInt(trimmed.slice(1), 10);
  return y * size + x;
}

function topIndices(probs: Float32Array, k: number): number[] {
  const entries = Array.from(probs, (p, i) => ({ i, p }));
  entries.sort((a, b) => b.p - a.p);
  return entries.slice(0, k).map((e) => e.i);
}

function countVendorKatagoPids(): Set<number> {
  if (process.platform !== 'win32') return new Set();
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-CimInstance Win32_Process -Filter "Name=\'katago.exe\'" | Select-Object -ExpandProperty ProcessId',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const ids = new Set<number>();
    for (const line of out.split(/\r?\n/)) {
      const n = parseInt(line.trim(), 10);
      if (Number.isInteger(n) && n > 0) ids.add(n);
    }
    return ids;
  } catch {
    return new Set();
  }
}

class StubTransport implements OnlineTransport {
  private msgHandlers = new Set<(topic: string, data: unknown) => void>();
  public async connect(): Promise<void> {}
  public disconnect(): void {}
  public isConnected(): boolean {
    return true;
  }
  public getBrokerLabel(): string {
    return 'stub';
  }
  public async subscribe(): Promise<void> {}
  public async unsubscribe(): Promise<void> {}
  public publish(topic: string, data: unknown): void {
    this.emit(topic, data);
  }
  public emit(topic: string, data: unknown): void {
    for (const fn of this.msgHandlers) fn(topic, data);
  }
  public onMessage(handler: (topic: string, data: unknown) => void): () => void {
    this.msgHandlers.add(handler);
    return () => this.msgHandlers.delete(handler);
  }
  public onStatusChange(_handler: (s: OnlineTransportStatus, label: string) => void): () => void {
    return () => {};
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Wave 1 Online Core & Crypto Smoke', () => {
  it('adminPublicKeys v1 contains zero private JWK fields', () => {
    expect(ADMIN_KEY_VERSION).toBe(1);
    const forbiddenFields = ['d', 'p', 'q', 'dp', 'dq', 'qi'];
    for (const field of forbiddenFields) {
      expect(field in ADMIN_SIGN_PUBLIC_JWK).toBe(false);
      expect(field in ADMIN_ENCRYPT_PUBLIC_JWK).toBe(false);
    }
  });

  it('adminVerifier + adminSigner perform ECDSA P-256 & RSA-OAEP-256 roundtrip and ban helpers work', async () => {
    // Ephemeral roundtrip exercising adminSigner exports directly
    const ecdsaPair = await webcrypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const signPriv = await webcrypto.subtle.exportKey('jwk', ecdsaPair.privateKey);
    const payload = { b: 2, a: 1, nested: { z: true, y: 'ok' } };
    expect(canonicalizePayload(payload)).toBe('{"a":1,"b":2,"nested":{"y":"ok","z":true}}');
    const ephSig = await signPayloadWithPrivateJwk(payload, signPriv);
    const ephOk = await webcrypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      ecdsaPair.publicKey,
      Buffer.from(ephSig, 'base64'),
      new TextEncoder().encode(canonicalizePayload(payload))
    );
    expect(ephOk).toBe(true);

    const rsaPair = await webcrypto.subtle.generateKey(
      { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['encrypt', 'decrypt']
    );
    const rsaPriv = await webcrypto.subtle.exportKey('jwk', rsaPair.privateKey);
    const cipherBuf = await webcrypto.subtle.encrypt(
      { name: 'RSA-OAEP' },
      rsaPair.publicKey,
      new TextEncoder().encode('198.51.100.7')
    );
    const decrypted = await decryptIpWithPrivateJwk(Buffer.from(cipherBuf).toString('base64'), rsaPriv);
    expect(decrypted).toBe('198.51.100.7');

    // If local admin keys file exists, verify against shipped v1 public keys too
    const keysFile = path.resolve(process.cwd(), 'electron/admin-keys.local.json');
    if (fs.existsSync(keysFile)) {
      const keys = JSON.parse(fs.readFileSync(keysFile, 'utf8')) as {
        signPrivateJwk: JsonWebKey;
        decryptPrivateJwk: JsonWebKey;
      };
      const sig = await signPayloadWithPrivateJwk(payload, keys.signPrivateJwk);
      expect(await verifyAdminSignature(payload, sig)).toBe(true);
      expect(await verifyAdminSignature({ ...payload, a: 99 }, sig)).toBe(false);
      const encIp = await encryptIpForAdmin('203.0.113.9');
      expect(await decryptIpWithPrivateJwk(encIp, keys.decryptPrivateJwk)).toBe('203.0.113.9');
    }

    const ipHash = await hashIpAddress('203.0.113.9');
    expect(ipHash.length).toBe(64);
    expect(maskIpForLabel('203.0.113.9')).toBe('203.0.*.*');
    const now = 1_000_000;
    const bans = pruneExpiredBans(
      [
        {
          banId: 'expired',
          targetType: 'ip',
          ipHash,
          reason: 'old',
          createdAt: now - 5000,
          expiresAt: now - 1,
        },
        {
          banId: 'active',
          targetType: 'ip',
          ipHash,
          reason: 'active',
          createdAt: now - 1000,
          expiresAt: now + 60_000,
        },
      ],
      now
    );
    expect(bans.length).toBe(1);
    expect(matchActiveBan(bans, { ipHash }, now)?.banId).toBe('active');
  });

  it('detectPublicIp backs off temporarily on failure and retries cleanly instead of sticking on local-network', async () => {
    vi.useFakeTimers();
    let callCount = 0;
    const fetchMock = vi.fn(async () => {
      callCount++;
      if (callCount <= 2) {
        throw new Error('offline');
      }
      return {
        ok: true,
        json: async () => ({ ip: '203.0.113.77' }),
      } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = await detectPublicIp({ forceRefresh: true, timeoutMs: 200 });
    expect(first).toBe('local-network');
    expect(callCount).toBe(2); // tried ipify + cloudflare

    // Before 5s backoff expires, cached fallback is returned without hitting network
    const withinBackoff = await detectPublicIp({ timeoutMs: 200 });
    expect(withinBackoff).toBe('local-network');
    expect(callCount).toBe(2);

    // After 5s backoff expires, retries and resolves real IP
    vi.advanceTimersByTime(5100);
    const retried = await detectPublicIp({ timeoutMs: 200 });
    expect(retried).toBe('203.0.113.77');
    expect(callCount).toBe(3);
  });

  it('MultiBrokerTransport local-bus fallback reports isConnected()===true, relays messages, and disconnects cleanly', async () => {
    const channelName = `sudam_wave1_test_${generateChatToken().slice(0, 8)}`;
    const failingConnect = (() => {
      const listeners = new Map<string, Array<() => void>>();
      const fakeClient = {
        connected: false,
        once(ev: string, fn: () => void) {
          const arr = listeners.get(ev) ?? [];
          arr.push(fn);
          listeners.set(ev, arr);
          if (ev === 'error') queueMicrotask(() => fn());
          return fakeClient;
        },
        removeAllListeners() {
          listeners.clear();
          return fakeClient;
        },
        end() {
          return fakeClient;
        },
      };
      return fakeClient;
    }) as unknown as Parameters<typeof MultiBrokerTransport.prototype.connect> extends never
      ? never
      : NonNullable<ConstructorParameters<typeof MultiBrokerTransport>[1]>['connectFn'];

    const t1 = new MultiBrokerTransport('client_1', {
      endpoints: [{ url: 'wss://invalid.example/mqtt', label: 'bad' }],
      connectFn: failingConnect,
      failTimerMs: 100,
      localBusChannelName: channelName,
    });
    const t2 = new MultiBrokerTransport('client_2', {
      endpoints: [{ url: 'wss://invalid.example/mqtt', label: 'bad' }],
      connectFn: failingConnect,
      failTimerMs: 100,
      localBusChannelName: channelName,
    });

    await t1.connect();
    await t2.connect();
    expect(t1.isConnected()).toBe(true);
    expect(t2.isConnected()).toBe(true);

    const received: unknown[] = [];
    t2.onMessage((_topic, data) => received.push(data));
    await t2.subscribe('sudam-3d-baduk-v1/test/+');
    t1.publish('sudam-3d-baduk-v1/test/hello', { ok: true });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(received).toEqual([{ ok: true }]);

    t1.disconnect();
    t2.disconnect();
    expect(t1.isConnected()).toBe(false);
    expect(t2.isConnected()).toBe(false);
  });

  it('MessageBus enforces 1,000-entry dedup ring and TimerBag.clearAll cancels pending timers', () => {
    vi.useFakeTimers();
    const transport = new StubTransport();
    const bus = new MessageBus(transport, () => 'sd_tester001');

    expect(bus.markSeen('m_0')).toBe(true);
    expect(bus.markSeen('m_0')).toBe(false);
    for (let i = 1; i <= 999; i++) {
      expect(bus.markSeen(`m_${i}`)).toBe(true);
    }
    // Still inside 1000-entry ring
    expect(bus.markSeen('m_0')).toBe(false);
    // 1001st unique ID evicts m_0
    expect(bus.markSeen('m_1000')).toBe(true);
    expect(bus.markSeen('m_0')).toBe(true);

    const bag = new TimerBag();
    const fired = vi.fn();
    bag.setTimeout(fired, 50);
    bag.setInterval(fired, 25);
    bag.clearAll();
    vi.advanceTimersByTime(500);
    expect(fired).not.toHaveBeenCalled();

    bus.dispose();
  });

  it('CSPRNG generateRoomCode and generateChatToken produce valid unique outputs', () => {
    const code = generateRoomCode(6);
    expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    expect(() => generateRoomCode(3)).toThrow(RangeError);
    expect(() => generateRoomCode(9)).toThrow(RangeError);

    const t1 = generateChatToken();
    const t2 = generateChatToken();
    expect(t1).toMatch(/^[0-9a-f]{32}$/);
    expect(t2).toMatch(/^[0-9a-f]{32}$/);
    expect(t1).not.toBe(t2);
  });
});

describe('Wave 1 KataGo Core & LruCache Smoke', () => {
  it('lazily initializes WASM SIMD only on first evaluation', () => {
    // Check before any evaluateKataGoPosition call in this file
    expect(isWasmSimdActive()).toBe(false);
    const model = getKataGoModelSync();
    expect(model).not.toBeNull();
    expect(model!.modelName).toBe('b6c96-s175395328-d26788732');
  });

  it('LruCache evicts LRU entries and isolates opponentPassed and omokRuleset keys', () => {
    const cache = new LruCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1); // refresh 'a'
    cache.set('c', 3); // evicts 'b'
    expect(cache.has('b')).toBe(false);
    expect(cache.get('a')).toBe(1);
    expect(cache.get('c')).toBe(3);

    const kFalse = buildBadukCacheKey(123n, 9, 'korean', 6.5, BLACK, -1, false);
    const kTrue = buildBadukCacheKey(123n, 9, 'korean', 6.5, BLACK, -1, true);
    expect(kFalse).not.toBe(kTrue);

    const renjuKey = buildOmokCacheKey(123n, 15, 'renju', BLACK);
    const freeKey = buildOmokCacheKey(123n, 15, 'freestyle', BLACK);
    expect(renjuKey).not.toBe(freeKey);
  });

  it('meets WASM speed targets (9x9 < 12ms, 19x19 < 45ms) and matches JS fallback < 1e-4', () => {
    const pos9: KataGoInputPosition = {
      board: new Uint8Array(81),
      size: 9,
      pla: BLACK,
      ruleset: 'korean',
      komi: 6.5,
      koPoint: null,
      moveHistory: [{ color: BLACK, coord: { x: 2, y: 2 } }],
      lastMove: { x: 2, y: 2 },
      opponentPassed: false,
      captures: { black: 0, white: 0 },
    };
    pos9.board[2 * 9 + 2] = BLACK;
    pos9.board[6 * 9 + 6] = WHITE;

    const pos19: KataGoInputPosition = {
      board: new Uint8Array(361),
      size: 19,
      pla: WHITE,
      ruleset: 'chinese',
      komi: 7.5,
      koPoint: null,
      moveHistory: [{ color: BLACK, coord: { x: 3, y: 3 } }],
      lastMove: { x: 3, y: 3 },
      opponentPassed: false,
      captures: { black: 0, white: 0 },
    };
    pos19.board[3 * 19 + 3] = BLACK;

    // Warmup triggers lazy WASM init
    const w9 = evaluateKataGoPosition(pos9, undefined, 0)!;
    const w19 = evaluateKataGoPosition(pos19, undefined, 0)!;
    expect(isWasmSimdActive()).toBe(true);

    // Speed benchmark (min/avg over 3 calls after warmup to avoid GC jitter)
    const t9Start = performance.now();
    for (let i = 0; i < 3; i++) evaluateKataGoPosition(pos9, undefined, 0);
    const avg9Ms = (performance.now() - t9Start) / 3;

    const t19Start = performance.now();
    for (let i = 0; i < 3; i++) evaluateKataGoPosition(pos19, undefined, 0);
    const avg19Ms = (performance.now() - t19Start) / 3;

    const ciScale = process.env.CI ? 3 : 1;
    expect(avg9Ms).toBeLessThan(12 * ciScale);
    expect(avg19Ms).toBeLessThan(45 * ciScale);

    // Numerical parity: WASM vs JS fallback < 1e-4
    const j9 = evaluateKataGoPositionJsFallback(pos9, undefined, 0)!;
    const j19 = evaluateKataGoPositionJsFallback(pos19, undefined, 0)!;
    let maxDiff9 = Math.abs(w9.winrate - j9.winrate);
    for (let i = 0; i < w9.policyProbs.length; i++) {
      maxDiff9 = Math.max(maxDiff9, Math.abs(w9.policyProbs[i] - j9.policyProbs[i]));
    }
    let maxDiff19 = Math.abs(w19.winrate - j19.winrate);
    for (let i = 0; i < w19.policyProbs.length; i++) {
      maxDiff19 = Math.max(maxDiff19, Math.abs(w19.policyProbs[i] - j19.policyProbs[i]));
    }
    console.info(
      `[Wave1Bench] 9x9=${avg9Ms.toFixed(2)}ms 19x19=${avg19Ms.toFixed(2)}ms maxDiff9=${maxDiff9.toExponential(2)} maxDiff19=${maxDiff19.toExponential(2)}`
    );
    expect(maxDiff9).toBeLessThan(1e-4);
    expect(maxDiff19).toBeLessThan(1e-4);
  });

  it('matches native vendor/katago/katago.exe parity and leaves 0 stray katago.exe processes', async () => {
    if (!HAS_NATIVE_KATAGO) return;

    const pidsBefore = countVendorKatagoPids();
    const board = new Uint8Array(81);
    board[2 * 9 + 2] = BLACK;
    board[2 * 9 + 6] = WHITE;
    board[6 * 9 + 2] = BLACK;

    const pos: KataGoInputPosition = {
      board,
      size: 9,
      pla: WHITE,
      ruleset: 'korean',
      komi: 6.5,
      koPoint: null,
      moveHistory: [
        { color: BLACK, coord: { x: 2, y: 2 } },
        { color: WHITE, coord: { x: 6, y: 2 } },
        { color: BLACK, coord: { x: 2, y: 6 } },
      ],
      lastMove: { x: 2, y: 6 },
      opponentPassed: false,
      captures: { black: 0, white: 0 },
    };

    const webOut = evaluateKataGoPosition(pos, undefined, 0)!;
    const query = {
      id: 'wave1-parity-9',
      moves: [
        ['B', coordToGtp({ x: 2, y: 2 }, 9)],
        ['W', coordToGtp({ x: 6, y: 2 }, 9)],
        ['B', coordToGtp({ x: 2, y: 6 }, 9)],
      ],
      rules: 'korean',
      komi: 6.5,
      boardXSize: 9,
      boardYSize: 9,
      includePolicy: true,
      maxVisits: 1,
    };

    let spawnedPid: number | undefined;
    const nativeResp = await new Promise<{
      rootInfo?: { winrate?: number; scoreLead?: number };
      policy?: number[];
    }>((resolve, reject) => {
      const proc = spawn(
        VENDOR_KATAGO_EXE,
        [
          'analysis',
          '-model',
          VENDOR_KATAGO_MODEL,
          '-config',
          VENDOR_KATAGO_CFG,
          '-override-config',
          'nnRandomize=false,ignorePreRootHistory=false',
        ],
        { cwd: VENDOR_KATAGO_DIR, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      spawnedPid = proc.pid;
      let buf = '';
      let settled = false;
      const done = (err?: Error, val?: { rootInfo?: { winrate?: number; scoreLead?: number }; policy?: number[] }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { proc.stdin.end(); } catch { /* ignore */ }
        try { proc.kill(); } catch { /* ignore */ }
        if (err) reject(err);
        else resolve(val!);
      };
      const timer = setTimeout(() => done(new Error('katago parity timeout')), 20_000);
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            try {
              const msg = JSON.parse(line) as {
                id?: string;
                isDuringSearch?: boolean;
                warning?: string;
                rootInfo?: { winrate?: number; scoreLead?: number };
                policy?: number[];
              };
              if (msg.id === query.id && !msg.isDuringSearch && !(msg.warning && !msg.policy)) {
                done(undefined, msg);
                return;
              }
            } catch { /* ignore */ }
          }
          nl = buf.indexOf('\n');
        }
      });
      proc.stderr.on('data', () => {});
      proc.on('error', (err) => done(err));
      proc.on('exit', (code) => {
        if (!settled) done(new Error(`katago exited early (${code})`));
      });
      proc.stdin.write(`${JSON.stringify(query)}\n`);
    });

    const nativeWr = nativeResp.rootInfo?.winrate ?? NaN;
    const nativeSl = nativeResp.rootInfo?.scoreLead ?? NaN;
    expect(Math.abs(webOut.winrate - nativeWr)).toBeLessThanOrEqual(0.03);
    expect(Math.abs(webOut.scoreLead - nativeSl)).toBeLessThanOrEqual(1.5);

    const nativePolicy = new Float32Array(nativeResp.policy ?? []);
    const webTop5 = new Set(topIndices(webOut.policyProbs, 5));
    const nativeTop5 = topIndices(nativePolicy, 5);
    const overlap = nativeTop5.filter((i) => webTop5.has(i)).length;
    expect(overlap).toBeGreaterThanOrEqual(4);
    expect(gtpToIdx('PASS', 9)).toBe(81);

    // Wait briefly for OS process table cleanup and assert our spawned katago.exe did not leak
    await new Promise((resolve) => setTimeout(resolve, 250));
    const pidsAfter = countVendorKatagoPids();
    const stray =
      spawnedPid !== undefined && pidsAfter.has(spawnedPid) ? [spawnedPid] : [];
    const concurrentNew = Array.from(pidsAfter).filter(
      (pid) => !pidsBefore.has(pid) && pid !== spawnedPid
    );
    console.info(
      `[Wave1Parity] wrDiff=${Math.abs(webOut.winrate - nativeWr).toFixed(4)} slDiff=${Math.abs(webOut.scoreLead - nativeSl).toFixed(3)} top5=${overlap}/5 stray=${stray.length} concurrent=${concurrentNew.length}`
    );
    expect(spawnedPid).toBeDefined();
    expect(stray).toEqual([]);
  }, 30_000);

  it('releaseKataGoRuntimeWeights drops JS weights while keeping WASM & JS fallback evaluations intact', () => {
    const pos: KataGoInputPosition = {
      board: new Uint8Array(81),
      size: 9,
      pla: BLACK,
      ruleset: 'korean',
      komi: 6.5,
      koPoint: null,
      moveHistory: [],
      lastMove: null,
      opponentPassed: false,
      captures: { black: 0, white: 0 },
    };
    const before = evaluateKataGoPosition(pos, undefined, 0)!;
    const model = getKataGoModelSync()!;
    const released = releaseKataGoRuntimeWeights();
    expect(released).toBe(true);
    expect(areKataGoJsWeightsReleased(model)).toBe(true);

    const afterWasm = evaluateKataGoPosition(pos, undefined, 0)!;
    const afterJs = evaluateKataGoPositionJsFallback(pos, undefined, 0)!;
    expect(Math.abs(afterWasm.winrate - before.winrate)).toBeLessThan(1e-6);
    expect(Math.abs(afterJs.winrate - before.winrate)).toBeLessThan(1e-4);
  });
});
