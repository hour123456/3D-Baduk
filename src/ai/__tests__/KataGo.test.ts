import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { describe, it, expect, afterAll } from 'vitest';
import {
  getKataGoModelSync,
  hydrateKataGoModelFromBytes,
  isGzipBytes,
  isKtgmBytes,
} from '../katago/KataGoModelStore';
import {
  encodeKataGoV7Inputs,
  NUM_KATAGO_GLOBAL_FEATURES,
  NUM_KATAGO_SPATIAL_FEATURES,
  type KataGoInputPosition,
} from '../katago/KataGoEncoder';
import {
  evaluateKataGoPosition,
  evaluateKataGoPositionJsFallback,
  isWasmSimdActive,
} from '../katago/KataGoNet';
import {
  encodeKataOmokInputs,
  evaluateKataOmokPosition,
  KATA_OMOK_GLOBAL_FEATURES,
  KATA_OMOK_INPUT_PLANES,
} from '../omok/KataOmokNet';
import { BadukMctsEngine } from '../baduk/BadukMctsEngine';
import { FastBoard } from '../baduk/FastBoard';
import { GomokuEngineAI } from '../omok/GomokuEngineAI';
import { AIController } from '../AIController';
import type { AISearchRequest, MainToWorkerMessage, WorkerToMainMessage } from '../types';
import { checkRenjuForbidden } from '../../rules/GomokuEngine';
import { BLACK, WHITE, EMPTY, type BoardSize, type Coord, type PlayerColor } from '../../rules/types';

const KTG_PATH = path.resolve(process.cwd(), 'public', 'models', 'katago-b6c96.ktg');
const VENDOR_KATAGO_DIR = path.resolve(process.cwd(), 'vendor', 'katago');
const VENDOR_KATAGO_EXE = path.join(VENDOR_KATAGO_DIR, 'katago.exe');
const VENDOR_KATAGO_MODEL = path.join(VENDOR_KATAGO_DIR, 'kata1-b6c96.txt.gz');
const VENDOR_KATAGO_CFG = path.join(VENDOR_KATAGO_DIR, 'analysis.cfg');
const HAS_NATIVE_KATAGO =
  fs.existsSync(VENDOR_KATAGO_EXE) &&
  fs.existsSync(VENDOR_KATAGO_MODEL) &&
  fs.existsSync(VENDOR_KATAGO_CFG);

const requireCjs = createRequire(import.meta.url);

interface KataGoProtocolModule {
  GO_LETTERS: string;
  DIFFICULTY_SETTINGS: Record<number, { maxVisits: number; rootPolicyTemperature: number; wideRootNoise: number }>;
  mapRuleset: (ruleset: string) => string;
  coordToGtp: (coord: Coord | null, size: number) => string;
  gtpToCoord: (gtp: string, size: number) => Coord | null;
  isLegalBoardMove: (board: ArrayLike<number>, size: number, koPoint: Coord | null, coord: Coord | null) => boolean;
  selectSoftenedCasualMove: (
    raw: Record<string, unknown>,
    board: ArrayLike<number>,
    size: number,
    koPoint: Coord | null,
    difficulty: number,
    rng?: () => number
  ) => Coord | null;
  buildKataGoQuery: (id: string, reqPayload: Record<string, unknown>) => {
    query: Record<string, unknown>;
    effectiveDiff: number;
    isHint: boolean;
  };
  buildTerminateMessage: (id: string) => { id: string; action: string };
  buildVersionQuery: (id?: string) => { id: string; action: string };
  parseKataGoResponse: (
    raw: Record<string, unknown>,
    reqPayload: Record<string, unknown>,
    elapsedMs?: number,
    rng?: () => number
  ) => {
    coord: Coord | null;
    winrate: number;
    simulations: number;
    elapsedMs: number;
    topSuggestions?: Array<{ coord: Coord; winrate: number; visits: number }>;
    engineBackend: string;
    scoreLead?: number;
  } | null;
}

interface KataGoBridgeModule {
  coordToGtp: (coord: Coord | null, size: number) => string;
  gtpToCoord: (gtp: string, size: number) => Coord | null;
  getKataGoStatus: () => { nativeAvailable: boolean; modelName: string };
  prewarmKataGo: () => Promise<{ ok: boolean; version?: string; modelName: string }>;
  analyzeBadukMove: (payload: Record<string, unknown>) => Promise<{
    available: boolean;
    result?: {
      coord: Coord | null;
      winrate: number;
      simulations: number;
      elapsedMs: number;
      topSuggestions?: Array<{ coord: Coord; winrate: number; visits: number }>;
      engineBackend?: string;
      scoreLead?: number;
    };
  }>;
  analyzePosition: KataGoBridgeModule['analyzeBadukMove'];
  cancelActiveAnalysis: () => void;
  readBundledWebWeights: (extraCandidatePaths?: string[]) => Promise<Uint8Array | null>;
  shutdownKataGo: () => void;
}

const protocol = requireCjs('../../../electron/core/katago-protocol.cjs') as KataGoProtocolModule;

function listRunningKataGoPids(): number[] {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq katago.exe', '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      const pids: number[] = [];
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/^"katago\.exe","(\d+)"/i);
        if (m) pids.push(Number(m[1]));
      }
      return pids;
    } catch {
      return [];
    }
  }
  return [];
}

function forceKillPid(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 2000,
      });
    } catch {
      // ignore
    }
  }
}

interface NativeAnalysisResponse {
  id: string;
  rootInfo?: {
    winrate?: number;
    scoreLead?: number;
    currentPlayer?: string;
    visits?: number;
  };
  moveInfos?: Array<{
    move: string;
    prior?: number;
    winrate?: number;
    visits?: number;
  }>;
  policy?: number[];
  error?: string;
}

class NativeParitySession {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = '';
  private pending = new Map<
    string,
    { resolve: (msg: NativeAnalysisResponse) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor() {
    this.proc = spawn(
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
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf('\n');
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line) as NativeAnalysisResponse & { isDuringSearch?: boolean; warning?: string };
            const entry = this.pending.get(msg.id);
            if (entry && !msg.isDuringSearch && !(msg.warning && !msg.moveInfos && !msg.error)) {
              clearTimeout(entry.timer);
              this.pending.delete(msg.id);
              entry.resolve(msg);
            }
          } catch {
            // ignore non-JSON lines
          }
        }
        nl = this.buffer.indexOf('\n');
      }
    });
    this.proc.stderr.on('data', () => {
      // drain stderr
    });
    this.proc.on('exit', (code) => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`Native KataGo exited early with code ${code}`));
      }
      this.pending.clear();
    });
  }

  public query(payload: Record<string, unknown>, timeoutMs = 20_000): Promise<NativeAnalysisResponse> {
    const id = String(payload.id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Native KataGo parity query ${id} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  public close(): void {
    const pid = this.proc.pid;
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
    forceKillPid(pid);
  }
}

function buildPositionFromMoves(
  size: BoardSize,
  ruleset: 'korean' | 'chinese',
  komi: number,
  initialStones: Array<{ color: PlayerColor; coord: Coord }>,
  moveHistory: Array<{ color: PlayerColor; coord: Coord | null }>,
  pla: PlayerColor
): KataGoInputPosition {
  const fb = new FastBoard(size);
  for (const st of initialStones) {
    fb.grid[st.coord.y * size + st.coord.x] = st.color;
  }
  for (const mv of moveHistory) {
    if (mv.coord) {
      const caps = fb.play(mv.coord.y * size + mv.coord.x, mv.color);
      expect(caps).toBeGreaterThanOrEqual(0);
    } else {
      fb.applyPass();
    }
  }
  const last = moveHistory.length > 0 ? moveHistory[moveHistory.length - 1] : null;
  return {
    board: new Uint8Array(fb.grid),
    size,
    pla,
    ruleset,
    komi,
    koPoint: fb.koIdx >= 0 ? { x: fb.koIdx % size, y: Math.floor(fb.koIdx / size) } : null,
    captures: { black: fb.capturesBlack, white: fb.capturesWhite },
    initialStones: initialStones.length > 0 ? initialStones : undefined,
    moveHistory: moveHistory.length > 0 ? moveHistory : undefined,
    lastMove: last?.coord ?? null,
    opponentPassed: last !== null && last.coord === null,
  };
}

function extractTop5Indices(
  area: number,
  size: number,
  probs: Float32Array | number[],
  moveInfos?: Array<{ move: string }>
): number[] {
  if (probs.length >= area) {
    return Array.from({ length: area }, (_, idx) => ({ idx, p: probs[idx] }))
      .sort((a, b) => b.p - a.p)
      .slice(0, 5)
      .map((e) => e.idx);
  }
  if (Array.isArray(moveInfos)) {
    return moveInfos
      .map((m) => protocol.gtpToCoord(m.move, size))
      .filter((c): c is Coord => c !== null)
      .slice(0, 5)
      .map((c) => c.y * size + c.x);
  }
  return [];
}

function createSeededRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const baselineKataGoPids = new Set(listRunningKataGoPids());

describe('KataGo & KataOmok Neural Engine Integration (v6)', () => {
  afterAll(() => {
    if (HAS_NATIVE_KATAGO) {
      const bridge = requireCjs('../../../electron/core/katago-bridge.cjs') as KataGoBridgeModule;
      bridge.shutdownKataGo();
    }
  });

  it('keeps WASM inactive on module import until first eval, and hydrates gzipped .ktg + raw KTGM bytes', () => {
    expect(isWasmSimdActive()).toBe(false);

    const model = getKataGoModelSync();
    expect(model).not.toBeNull();
    expect(model!.modelName).toBe('b6c96-s175395328-d26788732');
    expect(model!.version).toBe(8);
    expect(model!.numBlocks).toBe(6);
    expect(model!.trunkChannels).toBe(96);

    const gzBytes = new Uint8Array(fs.readFileSync(KTG_PATH));
    expect(isGzipBytes(gzBytes)).toBe(true);
    expect(isKtgmBytes(gzBytes)).toBe(false);

    const fromGz = hydrateKataGoModelFromBytes(gzBytes);
    expect(fromGz.modelName).toBe('b6c96-s175395328-d26788732');
    expect(fromGz.version).toBe(8);
    expect(fromGz.numBlocks).toBe(6);
    expect(fromGz.trunkChannels).toBe(96);

    const rawBytes = new Uint8Array(zlib.gunzipSync(gzBytes));
    expect(isGzipBytes(rawBytes)).toBe(false);
    expect(isKtgmBytes(rawBytes)).toBe(true);
    expect(String.fromCharCode(rawBytes[0], rawBytes[1], rawBytes[2], rawBytes[3])).toBe('KTGM');

    const fromRaw = hydrateKataGoModelFromBytes(rawBytes);
    expect(fromRaw.modelName).toBe('b6c96-s175395328-d26788732');
    expect(fromRaw.version).toBe(8);
    expect(fromRaw.numBlocks).toBe(6);
    expect(fromRaw.trunkChannels).toBe(96);
  });

  it('encodes V7 inputs and evaluates 9x9 and 19x19 positions with valid masked policy, winrate, scoreLead, and ownership', () => {
    for (const size of [9, 19] as const) {
      const area = size * size;
      const board = new Uint8Array(area);
      board[2 * size + 2] = BLACK;
      board[2 * size + (size - 3)] = WHITE;
      board[(size - 3) * size + 2] = BLACK;

      const legalMask = new Uint8Array(area).fill(1);
      legalMask[0] = 0;

      const pos: KataGoInputPosition = {
        board,
        size,
        pla: WHITE,
        ruleset: size === 9 ? 'korean' : 'chinese',
        komi: size === 9 ? 6.5 : 7.5,
        koPoint: null,
        captures: { black: 0, white: 0 },
        moveHistory: [
          { color: BLACK, coord: { x: 2, y: 2 } },
          { color: WHITE, coord: { x: size - 3, y: 2 } },
          { color: BLACK, coord: { x: 2, y: size - 3 } },
        ],
        lastMove: { x: 2, y: size - 3 },
        opponentPassed: false,
      };

      const { binInputs, globalInputs } = encodeKataGoV7Inputs(pos, 0);
      expect(binInputs.length).toBe(NUM_KATAGO_SPATIAL_FEATURES * area);
      expect(globalInputs.length).toBe(NUM_KATAGO_GLOBAL_FEATURES);

      const out = evaluateKataGoPosition(pos, legalMask, 0);
      expect(out).not.toBeNull();
      expect(out!.policyProbs.length).toBe(area + 1);

      let policySum = 0;
      for (let i = 0; i <= area; i++) {
        const p = out!.policyProbs[i];
        expect(Number.isFinite(p)).toBe(true);
        expect(p).toBeGreaterThanOrEqual(0);
        policySum += p;
      }
      expect(policySum).toBeCloseTo(1.0, 4);
      expect(out!.policyProbs[2 * size + 2]).toBe(0);
      expect(out!.policyProbs[2 * size + (size - 3)]).toBe(0);
      expect(out!.policyProbs[(size - 3) * size + 2]).toBe(0);
      expect(out!.policyProbs[0]).toBe(0);

      expect(Number.isFinite(out!.winrate)).toBe(true);
      expect(out!.winrate).toBeGreaterThanOrEqual(0);
      expect(out!.winrate).toBeLessThanOrEqual(1);
      expect(Number.isFinite(out!.scoreLead)).toBe(true);

      expect(out!.ownership.length).toBe(area);
      for (let i = 0; i < area; i++) {
        expect(Number.isFinite(out!.ownership[i])).toBe(true);
        expect(out!.ownership[i]).toBeGreaterThanOrEqual(-1);
        expect(out!.ownership[i]).toBeLessThanOrEqual(1);
      }
    }
    expect(isWasmSimdActive()).toBe(true);
  });

  it('maintains WASM SIMD vs JS fallback parity (<1e-4) and meets KataGo/KataOmok latency budgets', () => {
    const perfLines: string[] = [];

    for (const size of [9, 13, 19] as const) {
      const pos = buildPositionFromMoves(
        size,
        size === 19 ? 'chinese' : 'korean',
        size === 19 ? 7.5 : 6.5,
        [],
        [
          { color: BLACK, coord: { x: 2, y: 2 } },
          { color: WHITE, coord: { x: size - 3, y: 2 } },
          { color: BLACK, coord: { x: 2, y: size - 3 } },
          { color: WHITE, coord: { x: Math.floor(size / 2), y: Math.floor(size / 2) } },
        ],
        BLACK
      );

      for (const sym of [0, 5]) {
        const wasmOut = evaluateKataGoPosition(pos, undefined, sym)!;
        const jsOut = evaluateKataGoPositionJsFallback(pos, undefined, sym)!;

        let maxDiff = Math.max(
          Math.abs(wasmOut.winrate - jsOut.winrate),
          Math.abs(wasmOut.scoreLead - jsOut.scoreLead)
        );
        for (let i = 0; i < wasmOut.policyProbs.length; i++) {
          const d = Math.abs(wasmOut.policyProbs[i] - jsOut.policyProbs[i]);
          if (d > maxDiff) maxDiff = d;
        }
        for (let i = 0; i < wasmOut.ownership.length; i++) {
          const d = Math.abs(wasmOut.ownership[i] - jsOut.ownership[i]);
          if (d > maxDiff) maxDiff = d;
        }
        expect(maxDiff).toBeLessThan(1e-4);
        perfLines.push(`${size}x${size} sym${sym} diff=${maxDiff.toExponential(2)}`);
      }

      // Warmup + timed latency
      evaluateKataGoPosition(pos, undefined, 0);
      evaluateKataGoPosition(pos, undefined, 0);
      const iters = size === 19 ? 5 : 8;
      const samples: number[] = [];
      for (let i = 0; i < iters; i++) {
        const t0 = performance.now();
        evaluateKataGoPosition(pos, undefined, 0);
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      const medianMs = samples[Math.floor(samples.length / 2)];
      perfLines.push(`${size}x${size} median=${medianMs.toFixed(2)}ms`);

      const ciScale = process.env.CI ? 3 : 1;
      if (size === 9) expect(medianMs).toBeLessThan(12 * ciScale);
      if (size === 19) expect(medianMs).toBeLessThan(45 * ciScale);
    }

    // KataOmokNet latency (<0.35ms)
    const omokBoard = new Uint8Array(15 * 15);
    omokBoard[7 * 15 + 7] = BLACK;
    omokBoard[7 * 15 + 8] = WHITE;
    omokBoard[6 * 15 + 7] = BLACK;
    omokBoard[8 * 15 + 8] = WHITE;
    omokBoard[6 * 15 + 6] = BLACK;
    omokBoard[6 * 15 + 8] = WHITE;
    for (let i = 0; i < 40; i++) {
      evaluateKataOmokPosition(omokBoard, 15, BLACK, 'renju', { x: 8, y: 6 });
    }
    const omokIters = 200;
    const tOmok = performance.now();
    for (let i = 0; i < omokIters; i++) {
      evaluateKataOmokPosition(omokBoard, 15, BLACK, 'renju', { x: 8, y: 6 });
    }
    const omokAvgMs = (performance.now() - tOmok) / omokIters;
    const ciScale = process.env.CI ? 3 : 1;
    expect(omokAvgMs).toBeLessThan(0.35 * ciScale);
    perfLines.push(`KataOmokNet avg=${omokAvgMs.toFixed(4)}ms`);

    console.info(`[KataGo Perf & Parity] ${perfLines.join(' | ')}`);
  });

  it.runIf(HAS_NATIVE_KATAGO)(
    'matches vendor/katago/katago.exe across 9x9 Korean, 19x19 Chinese, handicap, ladder, and opponent-passed',
    async () => {
      const cases: Array<{
        name: string;
        pos: KataGoInputPosition;
        initialPlayer: 'B' | 'W';
      }> = [
        {
          name: '9x9_korean',
          initialPlayer: 'B',
          pos: buildPositionFromMoves(
            9,
            'korean',
            6.5,
            [],
            [
              { color: BLACK, coord: { x: 4, y: 4 } },
              { color: WHITE, coord: { x: 2, y: 2 } },
              { color: BLACK, coord: { x: 6, y: 6 } },
            ],
            WHITE
          ),
        },
        {
          name: '19x19_chinese',
          initialPlayer: 'B',
          pos: buildPositionFromMoves(
            19,
            'chinese',
            7.5,
            [],
            [
              { color: BLACK, coord: { x: 15, y: 3 } },
              { color: WHITE, coord: { x: 3, y: 15 } },
              { color: BLACK, coord: { x: 15, y: 15 } },
            ],
            WHITE
          ),
        },
        {
          name: '9x9_handicap',
          initialPlayer: 'W',
          pos: buildPositionFromMoves(
            9,
            'korean',
            0.5,
            [
              { color: BLACK, coord: { x: 2, y: 2 } },
              { color: BLACK, coord: { x: 6, y: 6 } },
              { color: BLACK, coord: { x: 6, y: 2 } },
            ],
            [
              { color: WHITE, coord: { x: 4, y: 4 } },
              { color: BLACK, coord: { x: 2, y: 6 } },
            ],
            WHITE
          ),
        },
        {
          name: '9x9_ladder',
          initialPlayer: 'B',
          pos: buildPositionFromMoves(
            9,
            'korean',
            6.5,
            [],
            [
              { color: BLACK, coord: { x: 2, y: 1 } },
              { color: WHITE, coord: { x: 2, y: 2 } },
              { color: BLACK, coord: { x: 1, y: 2 } },
              { color: WHITE, coord: { x: 6, y: 6 } },
              { color: BLACK, coord: { x: 1, y: 3 } },
              { color: WHITE, coord: { x: 3, y: 2 } },
              { color: BLACK, coord: { x: 3, y: 1 } },
              { color: WHITE, coord: { x: 2, y: 3 } },
              { color: BLACK, coord: { x: 2, y: 4 } },
            ],
            WHITE
          ),
        },
        {
          name: '9x9_opponent_passed',
          initialPlayer: 'B',
          pos: buildPositionFromMoves(
            9,
            'korean',
            6.5,
            [],
            [
              { color: BLACK, coord: { x: 4, y: 4 } },
              { color: WHITE, coord: { x: 2, y: 2 } },
              { color: BLACK, coord: { x: 6, y: 6 } },
              { color: WHITE, coord: null },
            ],
            BLACK
          ),
        },
      ];

      const session = new NativeParitySession();
      const summary: string[] = [];
      try {
        for (const tc of cases) {
          const { pos } = tc;
          const area = pos.size * pos.size;
          const webOut = evaluateKataGoPosition(pos, undefined, 0);
          expect(webOut).not.toBeNull();

          const query: Record<string, unknown> = {
            id: `parity_${tc.name}`,
            boardXSize: pos.size,
            boardYSize: pos.size,
            rules: pos.ruleset,
            komi: pos.komi,
            initialPlayer: tc.initialPlayer,
            moves: (pos.moveHistory ?? []).map((m) => [
              m.color === BLACK ? 'B' : 'W',
              protocol.coordToGtp(m.coord, pos.size),
            ]),
            maxVisits: 1,
            includePolicy: true,
            overrideSettings: {
              nnRandomize: false,
              reportAnalysisWinratesAs: 'SIDETOMOVE',
            },
          };
          if (pos.initialStones && pos.initialStones.length > 0) {
            query.initialStones = pos.initialStones.map((s) => [
              s.color === BLACK ? 'B' : 'W',
              protocol.coordToGtp(s.coord, pos.size),
            ]);
          }

          const nativeRes = await session.query(query);
          expect(nativeRes.error).toBeUndefined();
          expect(nativeRes.rootInfo?.winrate).toBeTypeOf('number');
          expect(nativeRes.rootInfo?.scoreLead).toBeTypeOf('number');

          const wrDiff = Math.abs(webOut!.winrate - nativeRes.rootInfo!.winrate!);
          const slDiff = Math.abs(webOut!.scoreLead - nativeRes.rootInfo!.scoreLead!);
          const webTop5 = extractTop5Indices(area, pos.size, webOut!.policyProbs);
          const nativeTop5 = extractTop5Indices(area, pos.size, nativeRes.policy ?? [], nativeRes.moveInfos);
          const overlap = webTop5.filter((idx) => nativeTop5.includes(idx)).length;

          summary.push(`${tc.name}(wr=${wrDiff.toFixed(4)},sl=${slDiff.toFixed(3)},top5=${overlap}/5)`);
          expect(wrDiff, `${tc.name} wrDiff`).toBeLessThanOrEqual(0.03);
          expect(slDiff, `${tc.name} scoreLeadDiff`).toBeLessThanOrEqual(1.5);
          expect(overlap, `${tc.name} top5 overlap`).toBeGreaterThanOrEqual(4);
        }
        console.info(`[Native Parity] ${summary.join(' | ')}`);
      } finally {
        session.close();
      }
    },
    45_000
  );

  it('unit-tests electron/core/katago-protocol.cjs (GTP codec, query builder, casual softening vs deterministic hints)', () => {
    // GTP codec (including I-skip)
    expect(protocol.coordToGtp({ x: 0, y: 0 }, 19)).toBe('A19');
    expect(protocol.coordToGtp({ x: 7, y: 0 }, 19)).toBe('H19');
    expect(protocol.coordToGtp({ x: 8, y: 0 }, 19)).toBe('J19');
    expect(protocol.coordToGtp({ x: 18, y: 18 }, 19)).toBe('T1');
    expect(protocol.coordToGtp({ x: 8, y: 0 }, 9)).toBe('J9');
    expect(protocol.coordToGtp(null, 9)).toBe('pass');
    expect(protocol.gtpToCoord('H19', 19)).toEqual({ x: 7, y: 0 });
    expect(protocol.gtpToCoord('j19', 19)).toEqual({ x: 8, y: 0 });
    expect(protocol.gtpToCoord('I10', 19)).toBeNull();
    expect(protocol.gtpToCoord('pass', 9)).toBeNull();
    expect(protocol.gtpToCoord('resign', 9)).toBeNull();
    expect(protocol.gtpToCoord('Z99', 19)).toBeNull();
    expect(protocol.mapRuleset('chinese')).toBe('chinese');
    expect(protocol.mapRuleset('korean')).toBe('korean');

    // Legality helper
    const board9 = new Uint8Array(81);
    board9[0] = BLACK;
    expect(protocol.isLegalBoardMove(board9, 9, { x: 1, y: 0 }, { x: 0, y: 0 })).toBe(false);
    expect(protocol.isLegalBoardMove(board9, 9, { x: 1, y: 0 }, { x: 1, y: 0 })).toBe(false);
    expect(protocol.isLegalBoardMove(board9, 9, null, { x: 2, y: 0 })).toBe(true);
    expect(protocol.isLegalBoardMove(board9, 9, null, null)).toBe(true);
    expect(protocol.buildTerminateMessage('q1')).toEqual({ id: 'q1', action: 'terminate' });
    expect(protocol.buildVersionQuery('v1')).toEqual({ id: 'v1', action: 'query_version' });

    // Query builder with initialStones + moveHistory
    const reqBase = {
      board: board9,
      size: 9,
      color: WHITE,
      ruleset: 'korean',
      komi: 0.5,
      koPoint: null,
      difficulty: 2,
      initialStones: [{ color: BLACK, coord: { x: 2, y: 2 } }],
      moveHistory: [
        { color: WHITE, coord: { x: 4, y: 4 } },
        { color: BLACK, coord: null },
      ],
    };
    const qCasual = protocol.buildKataGoQuery('id_casual', reqBase);
    expect(qCasual.effectiveDiff).toBe(2);
    expect(qCasual.isHint).toBe(false);
    expect(qCasual.query.includePolicy).toBe(true);
    expect(qCasual.query.initialPlayer).toBe('W');
    expect(qCasual.query.initialStones).toEqual([['B', 'C7']]);
    expect(qCasual.query.moves).toEqual([
      ['W', 'E5'],
      ['B', 'pass'],
    ]);
    expect((qCasual.query.overrideSettings as Record<string, unknown>).reportAnalysisWinratesAs).toBe('SIDETOMOVE');
    expect((qCasual.query.overrideSettings as Record<string, unknown>).wideRootNoise).toBeGreaterThan(0);

    const qHint = protocol.buildKataGoQuery('id_hint', { ...reqBase, includeHints: true });
    expect(qHint.effectiveDiff).toBe(4);
    expect(qHint.isHint).toBe(true);
    expect(qHint.query.includePolicy).toBe(false);
    expect((qHint.query.overrideSettings as Record<string, unknown>).wideRootNoise).toBe(0);

    // Casual softening (Lv.1..3) vs deterministic argmax (Lv.4..5 & includeHints)
    const fakeBoard = new Uint8Array(81);
    fakeBoard[0] = BLACK; // A9 occupied (illegal)
    const rawResp = {
      rootInfo: { winrate: 0.61, scoreLead: 2.3, visits: 80 },
      moveInfos: [
        { move: 'A9', prior: 0.5, winrate: 0.9, visits: 40 }, // illegal occupied
        { move: 'B8', prior: 0.35, winrate: 0.62, visits: 25 }, // ko point (illegal)
        { move: 'E5', prior: 0.25, winrate: 0.61, visits: 20 }, // legal top-1
        { move: 'C7', prior: 0.2, winrate: 0.57, visits: 12 },
        { move: 'G3', prior: 0.16, winrate: 0.55, visits: 8 },
        { move: 'D4', prior: 0.12, winrate: 0.52, visits: 5 },
        { move: 'F6', prior: 0.1, winrate: 0.5, visits: 3 },
      ],
    };
    const parseReq = { board: fakeBoard, size: 9, koPoint: { x: 1, y: 1 } };

    // Deterministic argmax for Lv.4, Lv.5, and Lv.1..3 with includeHints: true
    for (const req of [
      { ...parseReq, difficulty: 4, includeHints: false },
      { ...parseReq, difficulty: 5, includeHints: false },
      { ...parseReq, difficulty: 1, includeHints: true },
      { ...parseReq, difficulty: 2, includeHints: true },
      { ...parseReq, difficulty: 3, includeHints: true },
    ]) {
      const parsed = protocol.parseKataGoResponse(rawResp, req, 12, () => 0.99);
      expect(parsed).not.toBeNull();
      expect(parsed!.engineBackend).toBe('katago-native');
      expect(parsed!.coord).toEqual({ x: 4, y: 4 }); // E5, skipping illegal A9 & ko B8
      expect(parsed!.scoreLead).toBeCloseTo(2.3, 4);
      expect(parsed!.topSuggestions?.length).toBe(3);
      expect(parsed!.topSuggestions![0].coord).toEqual({ x: 4, y: 4 });
    }

    // Lv.1..3 casual softening samples legal alternatives (non-top-1 observed)
    for (const diff of [1, 2, 3]) {
      const rng = createSeededRng(100 + diff);
      const picked = new Set<string>();
      for (let i = 0; i < 40; i++) {
        const res = protocol.parseKataGoResponse(rawResp, { ...parseReq, difficulty: diff, includeHints: false }, 5, rng);
        expect(res?.coord).not.toBeNull();
        expect(res?.coord).not.toEqual({ x: 0, y: 0 });
        expect(res?.coord).not.toEqual({ x: 1, y: 1 });
        picked.add(`${res!.coord!.x},${res!.coord!.y}`);
      }
      expect(picked.size).toBeGreaterThanOrEqual(2);
    }

    // Respects PASS and rejects error payloads
    const passRes = protocol.parseKataGoResponse(
      { rootInfo: { winrate: 0.9, visits: 10 }, moveInfos: [{ move: 'PASS', winrate: 0.9, visits: 10 }] },
      { board: new Uint8Array(81), size: 9, difficulty: 1, includeHints: false },
      2,
      () => 0.5
    );
    expect(passRes?.coord).toBeNull();
    expect(protocol.parseKataGoResponse({ error: 'bad query' }, parseReq)).toBeNull();
  });

  it('validates KataOmokNet policy/Renju-forbidden masking and v6 engine backend contracts', () => {
    const size = 15;
    const area = size * size;

    const board33 = new Uint8Array(area);
    board33[7 * size + 5] = BLACK;
    board33[7 * size + 6] = BLACK;
    board33[5 * size + 7] = BLACK;
    board33[6 * size + 7] = BLACK;
    board33[1 * size + 1] = WHITE;
    board33[1 * size + 2] = WHITE;
    expect(checkRenjuForbidden(board33, size, 7, 7).reason).toBe('DOUBLE_THREE');

    const enc33 = encodeKataOmokInputs(board33, size, BLACK, 'renju', { x: 2, y: 1 });
    expect(enc33.binInputs.length).toBe(KATA_OMOK_INPUT_PLANES * area);
    expect(enc33.globalInputs.length).toBe(KATA_OMOK_GLOBAL_FEATURES);
    expect(enc33.forbiddenMask[7 * size + 7]).toBe(1);

    const eval33 = evaluateKataOmokPosition(board33, size, BLACK, 'renju', { x: 2, y: 1 });
    expect(eval33.policyProbs[7 * size + 7]).toBe(0);
    expect(eval33.policyProbs[7 * size + 5]).toBe(0);
    let sum33 = 0;
    for (let i = 0; i < area; i++) sum33 += eval33.policyProbs[i];
    expect(sum33).toBeCloseTo(1.0, 4);

    const badukAi = new BadukMctsEngine();
    const goBoard = new Uint8Array(81);
    goBoard[4 * 9 + 4] = BLACK;
    const goRes = badukAi.chooseMove({
      board: goBoard,
      size: 9,
      color: WHITE,
      ruleset: 'korean',
      komi: 6.5,
      koPoint: null,
      captures: { black: 0, white: 0 },
      lastMove: { x: 4, y: 4 },
      opponentPassed: false,
      moveCount: 1,
      positionHashes: [],
      difficulty: 3,
      gameType: 'baduk',
    });
    expect(goRes.engineBackend).toBe('katago-neural');
    expect(Number.isFinite(goRes.scoreLead)).toBe(true);

    const omokAi = new GomokuEngineAI();
    const omokRes = omokAi.chooseMove({
      board: board33,
      size: 15,
      color: BLACK,
      ruleset: 'korean',
      komi: 0,
      koPoint: null,
      captures: { black: 0, white: 0 },
      lastMove: { x: 2, y: 1 },
      opponentPassed: false,
      moveCount: 6,
      positionHashes: [],
      difficulty: 3,
      gameType: 'omok',
      omokRuleset: 'renju',
    });
    expect(omokRes.engineBackend).toBe('katago-omok-puct');
    expect(omokRes.coord).not.toEqual({ x: 7, y: 7 });
    expect(omokRes.coord).not.toBeNull();
  });

  it.runIf(HAS_NATIVE_KATAGO)(
    'integrates electron/core/katago-bridge.cjs (prewarm, analyze, mid-search cancel, weights, shutdown -> 0 stray katago.exe)',
    async () => {
      const bridge = requireCjs('../../../electron/core/katago-bridge.cjs') as KataGoBridgeModule;

      try {
        const status = bridge.getKataGoStatus();
        expect(status.nativeAvailable).toBe(true);
        expect(status.modelName).toContain('KataGo');

        const prewarm = await bridge.prewarmKataGo();
        expect(prewarm.ok).toBe(true);
        expect(prewarm.version).toBeTruthy();

        const board9 = new Uint8Array(81);
        const initialStones9 = [
          { color: WHITE, coord: { x: 2, y: 2 } },
          { color: WHITE, coord: { x: 6, y: 2 } },
          { color: WHITE, coord: { x: 2, y: 6 } },
          { color: WHITE, coord: { x: 6, y: 6 } },
          { color: WHITE, coord: { x: 4, y: 4 } },
          { color: WHITE, coord: { x: 4, y: 2 } },
          { color: BLACK, coord: { x: 0, y: 0 } },
        ];
        for (const st of initialStones9) board9[st.coord.y * 9 + st.coord.x] = st.color;

        const resWhite = await bridge.analyzeBadukMove({
          gameType: 'baduk',
          board: board9,
          size: 9,
          color: WHITE,
          ruleset: 'korean',
          komi: 6.5,
          koPoint: null,
          difficulty: 4,
          initialStones: initialStones9,
        });
        expect(resWhite.available).toBe(true);
        expect(resWhite.result?.engineBackend).toBe('katago-native');
        expect(resWhite.result!.winrate).toBeGreaterThan(0.8);

        const resBlack = await bridge.analyzeBadukMove({
          gameType: 'baduk',
          board: board9,
          size: 9,
          color: BLACK,
          ruleset: 'korean',
          komi: 6.5,
          koPoint: null,
          difficulty: 4,
          initialStones: initialStones9,
        });
        expect(resBlack.available).toBe(true);
        expect(resBlack.result!.winrate).toBeLessThan(0.2);

        // Mid-search cancel on heavy 19x19 Lv.5 search
        const board19 = new Uint8Array(361);
        board19[3 * 19 + 15] = BLACK;
        const cancelPromise = bridge.analyzeBadukMove({
          gameType: 'baduk',
          board: board19,
          size: 19,
          color: WHITE,
          ruleset: 'chinese',
          komi: 7.5,
          koPoint: null,
          difficulty: 5,
          moveHistory: [{ color: BLACK, coord: { x: 15, y: 3 } }],
        });
        const tCancel = performance.now();
        await new Promise((r) => setTimeout(r, 15));
        bridge.cancelActiveAnalysis();
        const cancelledRes = await cancelPromise;
        const cancelElapsed = performance.now() - tCancel;
        expect(cancelledRes.available).toBe(false);
        expect(cancelElapsed).toBeLessThan(5000);

        // Bridge recovers cleanly after cancel
        const res19 = await bridge.analyzeBadukMove({
          gameType: 'baduk',
          board: board19,
          size: 19,
          color: WHITE,
          ruleset: 'chinese',
          komi: 7.5,
          koPoint: null,
          difficulty: 4,
          moveHistory: [{ color: BLACK, coord: { x: 15, y: 3 } }],
        });
        expect(res19.available).toBe(true);
        expect(res19.result?.coord).not.toBeNull();
        expect(board19[res19.result!.coord!.y * 19 + res19.result!.coord!.x]).toBe(EMPTY);

        const webWeights = await bridge.readBundledWebWeights();
        expect(webWeights).not.toBeNull();
        expect(webWeights!.length).toBeGreaterThan(1_000_000);
        expect(isGzipBytes(webWeights!)).toBe(true);
      } finally {
        bridge.shutdownKataGo();
      }

      // Confirm 0 newly surviving katago.exe processes
      await new Promise((r) => setTimeout(r, 150));
      const surviving = listRunningKataGoPids().filter((pid) => !baselineKataGoPids.has(pid));
      expect(surviving).toEqual([]);
    },
    45_000
  );

  it('verifies AIController native boot skips eager Worker/weights and cooperative cancel finishes <15ms with 0 respawns', async () => {
    const origWindow = (globalThis as { window?: unknown }).window;
    const origWorker = (globalThis as { Worker?: unknown }).Worker;
    const origCoiDesc = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');

    let workerSpawnCount = 0;
    let workerTerminateCount = 0;
    let weightReadCount = 0;
    let prewarmCount = 0;
    let analyzeCount = 0;
    let postedMessages: Array<MainToWorkerMessage> = [];
    let lastWorkerInstance: MockWorker | null = null;

    class MockWorker {
      public onmessage: ((ev: MessageEvent<WorkerToMainMessage>) => void) | null = null;
      public onerror: ((ev: unknown) => void) | null = null;
      constructor() {
        workerSpawnCount++;
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        lastWorkerInstance = this;
      }
      postMessage(msg: MainToWorkerMessage): void {
        postedMessages.push(msg);
      }
      terminate(): void {
        workerTerminateCount++;
      }
    }

    const baseReq: AISearchRequest = {
      board: new Uint8Array(81),
      size: 9,
      color: BLACK,
      ruleset: 'korean',
      komi: 6.5,
      koPoint: null,
      captures: { black: 0, white: 0 },
      lastMove: null,
      opponentPassed: false,
      moveCount: 0,
      positionHashes: [],
      difficulty: 3,
      gameType: 'baduk',
    };

    try {
      (globalThis as { Worker?: unknown }).Worker = MockWorker;
      (globalThis as { window?: unknown }).window = {
        electronAPI: {
          isElectron: true,
          saveSgf: async () => ({ canceled: true }),
          openSgf: async () => ({ canceled: true }),
          toggleFullscreen: async () => false,
          katagoStatus: async () => ({ nativeAvailable: true, modelName: 'MockKataGo' }),
          katagoPrewarm: async () => {
            prewarmCount++;
            return true;
          },
          katagoAnalyze: async () => {
            analyzeCount++;
            return {
              available: true,
              result: {
                coord: { x: 4, y: 4 },
                winrate: 0.52,
                simulations: 12,
                elapsedMs: 5,
                engineBackend: 'katago-native',
              },
            };
          },
          katagoCancel: async () => true,
          readKataGoWeights: async () => {
            weightReadCount++;
            return new Uint8Array([1, 2, 3, 4]);
          },
        },
      };

      // 1) Native boot skips eager worker spawn and weight copy
      const nativeCtrl = new AIController();
      expect(await nativeCtrl.prewarmNative()).toBe(true);
      expect(prewarmCount).toBe(1);
      expect(workerSpawnCount).toBe(0);
      expect(weightReadCount).toBe(0);

      const nativeMove = await nativeCtrl.requestMove(baseReq);
      expect(analyzeCount).toBe(1);
      expect(nativeMove?.engineBackend).toBe('katago-native');
      expect(workerSpawnCount).toBe(0);
      expect(weightReadCount).toBe(0);
      expect(nativeCtrl.workerRespawnCount).toBe(0);
      nativeCtrl.dispose();

      // 2) Cooperative cancel without SAB (postMessage cancel, <15ms, 0 respawns)
      Object.defineProperty(globalThis, 'crossOriginIsolated', { value: false, configurable: true });
      const omokCtrl = new AIController();
      const omokReq: AISearchRequest = { ...baseReq, size: 15, board: new Uint8Array(225), gameType: 'omok' };
      const pending1 = omokCtrl.requestMove(omokReq);
      await Promise.resolve();
      const t0 = performance.now();
      omokCtrl.cancelPending();
      const res1 = await pending1;
      const cancelMs = performance.now() - t0;

      expect(res1).toBeNull();
      expect(cancelMs).toBeLessThan(15);
      expect(workerSpawnCount).toBe(1);
      expect(workerTerminateCount).toBe(0);
      expect(omokCtrl.workerRespawnCount).toBe(0);
      expect(postedMessages.some((m) => 'type' in m && m.type === 'cancel')).toBe(true);

      // Follow-up request reuses same worker
      const pending2 = omokCtrl.requestMove(omokReq);
      await Promise.resolve();
      expect(workerSpawnCount).toBe(1);
      expect(omokCtrl.workerRespawnCount).toBe(0);
      const searchMsg = postedMessages.filter((m) => 'type' in m && m.type === 'search').at(-1);
      expect(searchMsg && 'id' in searchMsg).toBe(true);
      (lastWorkerInstance as MockWorker | null)?.onmessage?.({
        data: {
          type: 'result',
          id: (searchMsg as { id: number }).id,
          result: {
            coord: { x: 7, y: 7 },
            winrate: 0.54,
            simulations: 1,
            elapsedMs: 1,
            engineBackend: 'katago-omok-puct',
          },
        },
      } as MessageEvent<WorkerToMainMessage>);
      expect((await pending2)?.coord).toEqual({ x: 7, y: 7 });
      omokCtrl.dispose();
      expect(workerTerminateCount).toBe(1);

      // 3) Cooperative cancel WITH crossOriginIsolated + SharedArrayBuffer cancelFlag
      postedMessages = [];
      Object.defineProperty(globalThis, 'crossOriginIsolated', { value: true, configurable: true });
      const sabCtrl = new AIController();
      const pendingSab = sabCtrl.requestMove(omokReq);
      await Promise.resolve();
      const sabSearch = postedMessages.find((m) => 'type' in m && m.type === 'search') as {
        type: 'search';
        id: number;
        cancelFlag?: SharedArrayBuffer;
      };
      expect(sabSearch?.cancelFlag).toBeInstanceOf(SharedArrayBuffer);
      const flagView = new Int32Array(sabSearch.cancelFlag!, 0, 1);
      expect(Atomics.load(flagView, 0)).toBe(0);
      const tSab = performance.now();
      sabCtrl.cancelPending();
      expect(Atomics.load(flagView, 0)).toBe(1);
      expect(await pendingSab).toBeNull();
      expect(performance.now() - tSab).toBeLessThan(15);
      expect(sabCtrl.workerRespawnCount).toBe(0);
      expect(workerTerminateCount).toBe(1); // unchanged from prior dispose()
      sabCtrl.dispose();
      expect(workerTerminateCount).toBe(2);
    } finally {
      if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = origWindow;
      if (origWorker === undefined) delete (globalThis as { Worker?: unknown }).Worker;
      else (globalThis as { Worker?: unknown }).Worker = origWorker;
      if (origCoiDesc) Object.defineProperty(globalThis, 'crossOriginIsolated', origCoiDesc);
      else delete (globalThis as { crossOriginIsolated?: unknown }).crossOriginIsolated;
    }
  });
});
