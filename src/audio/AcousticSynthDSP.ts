/**
 * AcousticSynthDSP
 * Physical modeling synthesis for Baduk acoustics: Hertzian contact pulses,
 * damped modal partials, Kaya dual-contact snaps, mineral slide grain, and room IR.
 * Every buffer receives a 0.25ms onset ramp, 3ms cosine end-taper, and peak normalization.
 */

export interface ModalPartial { freq: number; amp: number; decaySec: number; phase?: number; }
type PartialTuple = readonly [number, number, number, number?];

export interface SynthBufferBanks {
  slateClack: AudioBuffer[]; shellClack: AudioBuffer[]; bowlWoodTap: AudioBuffer[];
  slideGrain: AudioBuffer[]; boardCenterSnap: AudioBuffer[]; boardEdgeSnap: AudioBuffer[]; lidWoodDrop: AudioBuffer[];
}

export function createEmptyBanks(): SynthBufferBanks {
  return { slateClack: [], shellClack: [], bowlWoodTap: [], slideGrain: [], boardCenterSnap: [], boardEdgeSnap: [], lidWoodDrop: [] };
}

const SLATE_MODES: readonly PartialTuple[] = [
  [1980, 0.34, 0.0095, 0.2], [2680, 0.42, 0.0078, 0.7], [4120, 0.31, 0.0052, 1.3],
  [6380, 0.21, 0.0034, 2.1], [9450, 0.11, 0.0021, 0.4], [580, 0.14, 0.011, 0],
];
const SHELL_MODES: readonly PartialTuple[] = [
  [2240, 0.32, 0.009, 0.1], [3020, 0.44, 0.0074, 0.9], [4680, 0.34, 0.0049, 1.5],
  [7250, 0.24, 0.0032, 2.4], [10800, 0.13, 0.0019, 0.8], [640, 0.12, 0.01, 0],
];
const BOWL_MODES: readonly PartialTuple[] = [
  [285, 0.38, 0.032], [468, 0.45, 0.026, 0.4], [785, 0.29, 0.018, 1.1],
  [1320, 0.18, 0.011, 1.8], [2450, 0.11, 0.0055, 0.5],
];
const LID_MODES: readonly PartialTuple[] = [
  [375, 0.36, 0.024], [690, 0.44, 0.019, 0.5], [1290, 0.31, 0.012, 1.2],
  [2380, 0.22, 0.006, 2.0], [4150, 0.14, 0.0035, 0.7],
];
const CENTER_MODES: readonly PartialTuple[] = [
  [156, 0.46, 0.046], [258, 0.52, 0.032, 0.3], [472, 0.38, 0.021, 0.8],
  [890, 0.29, 0.013, 1.4], [1760, 0.33, 0.0068, 0.6], [3120, 0.27, 0.0039, 1.9], [5280, 0.14, 0.0023, 0.2],
];
const EDGE_MODES: readonly PartialTuple[] = [
  [192, 0.32, 0.035], [328, 0.48, 0.026, 0.3], [615, 0.42, 0.018, 0.9],
  [1140, 0.34, 0.011, 1.5], [2150, 0.36, 0.0058, 0.7], [3680, 0.29, 0.0035, 2.1], [5850, 0.16, 0.0021, 0.4],
];

const scaleModes = (modes: readonly PartialTuple[], d: number): ModalPartial[] =>
  modes.map(([freq, amp, decaySec, phase]) => ({ freq: freq * d, amp, decaySec, phase }));

const nextRand = (s: { seed: number }): number => {
  s.seed = (s.seed * 1664525 + 1013904223) >>> 0;
  return (s.seed / 0xffffffff) * 2 - 1;
};

/** 3ms cosine end-taper + safe peak normalization (zero tail DC click, zero clipping). */
export function applyCosineEndTaperAndNormalize(data: Float32Array, sr: number, targetPeak = 0.9, taperMs = 3): void {
  const len = data.length;
  if (len === 0) return;
  const taperSamples = Math.min(len, Math.max(8, Math.floor((taperMs / 1000) * sr)));
  const startIdx = len - taperSamples;
  for (let k = 0; k < taperSamples; k++) data[startIdx + k] *= 0.5 * (1 + Math.cos((Math.PI * (k + 1)) / taperSamples));

  let peak = 0;
  for (let i = 0; i < len; i++) {
    const abs = Math.abs(data[i]);
    if (abs > peak) peak = abs;
  }
  if (peak > 1e-6) {
    const scale = targetPeak / peak;
    for (let i = 0; i < len; i++) data[i] *= scale;
  }
  data[len - 1] = 0;
}

export function renderModalImpactBuffer(
  ctx: AudioContext,
  durationSec: number,
  contactPulseSec: number,
  contactGain: number,
  partials: ModalPartial[],
  noiseBurstGain = 0,
  noiseFreqHz = 2800,
  targetPeak = 0.88
): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.max(32, Math.floor(sr * durationSec));
  const buf = ctx.createBuffer(1, len, sr);
  const out = buf.getChannelData(0);

  const pulseSamples = Math.max(4, Math.floor(contactPulseSec * sr));
  for (let i = 0; i < pulseSamples && i < len; i++) out[i] += contactGain * Math.pow(Math.sin((Math.PI * i) / pulseSamples), 1.5);

  const attackSamples = Math.max(3, Math.floor(0.00025 * sr));
  for (const p of partials) {
    const omega = (2 * Math.PI * p.freq) / sr;
    const phase0 = p.phase ?? 0;
    const decay = Math.exp(-1 / (p.decaySec * sr));
    let env = p.amp;
    for (let i = 0; i < len; i++) {
      out[i] += (i < attackSamples ? i / attackSamples : 1) * env * Math.sin(omega * i + phase0);
      env *= decay;
      if (env < 1e-5) break;
    }
  }

  if (noiseBurstGain > 0) {
    let y1 = 0;
    let y2 = 0;
    const r = 0.86;
    const a1 = -2 * r * Math.cos((2 * Math.PI * noiseFreqHz) / sr);
    const rng = { seed: Math.floor((partials[0]?.freq ?? 425) * 997) >>> 0 };
    const burstLen = Math.min(len, Math.floor(sr * 0.018));
    for (let i = 0; i < burstLen; i++) {
      const env = (i < attackSamples ? i / attackSamples : 1) * Math.exp(-i / (sr * 0.0032)) * noiseBurstGain;
      const y = nextRand(rng) * (1 - r) - a1 * y1 - r * r * y2;
      y2 = y1;
      y1 = y;
      out[i] += y * env;
    }
  }

  applyCosineEndTaperAndNormalize(out, sr, targetPeak, 3);
  return buf;
}

export function buildGobanSnapBuffer(ctx: AudioContext, isCenter: boolean, variant: number): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.floor(sr * 0.22);
  const buf = ctx.createBuffer(1, len, sr);
  const out = buf.getChannelData(0);
  const d = 0.965 + variant * 0.014;
  const snapOffset = Math.floor((0.0016 + (variant % 4) * 0.00042) * sr);

  const rim = renderModalImpactBuffer(
    ctx, 0.04, 0.00032, 0.26,
    scaleModes([[isCenter ? 310 : 390, 0.16, 0.016], [1680, 0.22, 0.0055, 0.4], [3350, 0.18, 0.0032, 1.1]], d),
    0.08, 2900, 0.45
  ).getChannelData(0);
  for (let i = 0; i < rim.length && i < len; i++) out[i] += rim[i];

  const body = renderModalImpactBuffer(
    ctx, 0.19, 0.00048, 0.64, scaleModes(isCenter ? CENTER_MODES : EDGE_MODES, d),
    0.24, (isCenter ? 2650 : 3200) * d, 0.9
  ).getChannelData(0);
  for (let i = 0; i < body.length && i + snapOffset < len; i++) out[i + snapOffset] += body[i];

  applyCosineEndTaperAndNormalize(out, sr, 0.92, 3);
  return buf;
}

export function buildMineralSlideBuffer(ctx: AudioContext, durationSec: number, centerHz: number): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.max(32, Math.floor(sr * durationSec));
  const buf = ctx.createBuffer(1, len, sr);
  const out = buf.getChannelData(0);
  let y1 = 0;
  let y2 = 0;
  const r = 0.91;
  const a1 = -2 * r * Math.cos((2 * Math.PI * centerHz) / sr);
  const rng = { seed: Math.floor(centerHz * 73) >>> 0 };
  for (let i = 0; i < len; i++) {
    const u = i / len;
    const env = Math.sin(Math.PI * u) * Math.exp(-u * 1.8) * (0.65 + 0.35 * Math.sin(2 * Math.PI * u * 11));
    const y = nextRand(rng) * (1 - r) - a1 * y1 - r * r * y2;
    y2 = y1;
    y1 = y;
    out[i] = y * env;
  }
  applyCosineEndTaperAndNormalize(out, sr, 0.45, 3);
  return buf;
}

export function buildTraditionalRoomIR(ctx: AudioContext): AudioBuffer {
  const sr = ctx.sampleRate;
  const length = Math.floor(sr * 0.34);
  const buffer = ctx.createBuffer(2, length, sr);
  const taps: ReadonlyArray<readonly [number, number, number]> = [
    [4.2, 0.42, 0.31], [8.7, -0.28, 0.36], [13.5, 0.24, -0.22], [19.8, 0.18, 0.21], [27.4, -0.14, 0.15],
  ];
  const rng = { seed: 135792468 };
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < length; i++) {
      const t = i / sr;
      const env = Math.exp(-t / 0.068) * 0.55 + Math.exp(-t / 0.14) * 0.18;
      const white = nextRand(rng) * env * (t < 0.003 ? t / 0.003 : 1);
      lp += Math.max(0.08, 0.48 - t * 1.1) * (white - lp);
      data[i] = lp * 0.45;
    }
    for (const [ms, gL, gR] of taps) {
      const idx = Math.floor((ms / 1000) * sr);
      if (idx < length - 8) {
        const g = ch === 0 ? gL : gR;
        data[idx] += g * 0.5;
        data[idx + 1] += g * 0.32;
        data[idx + 2] += g * 0.14;
      }
    }
    applyCosineEndTaperAndNormalize(data, sr, 0.85, 3);
  }
  return buffer;
}

const buildSlateClack = (ctx: AudioContext, v: number): AudioBuffer => {
  const d = 0.94 + v * 0.018;
  return renderModalImpactBuffer(ctx, 0.065, 0.00028, 0.52, scaleModes(SLATE_MODES, d), 0.16, 3400 * d, 0.88);
};
const buildShellClack = (ctx: AudioContext, v: number): AudioBuffer => {
  const d = 0.95 + v * 0.017;
  return renderModalImpactBuffer(ctx, 0.065, 0.00024, 0.54, scaleModes(SHELL_MODES, d), 0.15, 4100 * d, 0.88);
};

/** Synchronously renders 2 critical placement/clack buffers (<8ms startup). */
export function synthesizeCriticalBuffers(ctx: AudioContext, banks: SynthBufferBanks): void {
  if (banks.slateClack.length === 0) banks.slateClack.push(buildSlateClack(ctx, 0));
  if (banks.shellClack.length === 0) banks.shellClack.push(buildShellClack(ctx, 0));
}

/** Queues the remaining 40 modal/snap/lid/slide buffers for incremental idle synthesis. */
export function buildDeferredSynthesisTasks(ctx: AudioContext, banks: SynthBufferBanks): Array<() => void> {
  const tasks: Array<() => void> = [];
  for (let v = 1; v < 8; v++) tasks.push(() => { banks.slateClack.push(buildSlateClack(ctx, v)); });
  for (let v = 1; v < 8; v++) tasks.push(() => { banks.shellClack.push(buildShellClack(ctx, v)); });
  for (let v = 0; v < 6; v++) {
    tasks.push(() => { banks.boardCenterSnap.push(buildGobanSnapBuffer(ctx, true, v)); });
    tasks.push(() => { banks.boardEdgeSnap.push(buildGobanSnapBuffer(ctx, false, v)); });
  }
  for (let v = 0; v < 5; v++) {
    const d = 0.95 + v * 0.025;
    tasks.push(() => { banks.bowlWoodTap.push(renderModalImpactBuffer(ctx, 0.14, 0.00065, 0.42, scaleModes(BOWL_MODES, d), 0.12, 1650 * d, 0.85)); });
  }
  for (let v = 0; v < 5; v++) {
    const d = 0.96 + v * 0.022;
    tasks.push(() => { banks.lidWoodDrop.push(renderModalImpactBuffer(ctx, 0.12, 0.00048, 0.48, scaleModes(LID_MODES, d), 0.14, 2300 * d, 0.86)); });
  }
  for (let v = 0; v < 4; v++) tasks.push(() => { banks.slideGrain.push(buildMineralSlideBuffer(ctx, 0.09 + v * 0.025, 2200 + v * 320)); });
  return tasks;
}
