import type { AIDifficulty } from '../../rules/types';
import type { AISearchRequest } from '../types';

export interface OmokProfile {
  readonly maxVisits: number;
  readonly timeBudgetMs: number;
  readonly maxRootChildren: number;
  readonly maxInnerChildren: number;
  readonly rootPolicyTemperature: number;
  readonly chosenMoveTemperature: number;
  readonly wideRootNoise: number;
  readonly useLcb: boolean;
  readonly lcbStdevs: number;
  readonly tacticalVerifyDepth: number;
  readonly tacticalVerifyTopK: number;
  readonly tacticalVerifyBudgetMs: number;
  readonly enableVcf: boolean;
  readonly vcfDepth: number;
  readonly useOpenFourShortcut: boolean;
  readonly immediateWinProb: number;
  readonly urgentBlockProb: number;
  readonly open3DefenseMult: number;
  readonly forkWeightMult: number;
  readonly useSplitPatterns: boolean;
  readonly useOpponentVcfDefense: boolean;
  readonly casualLapseProb: number;
}

/**
 * Calibrated Omok/Renju profiles:
 * - Lv.1..3 remain casual-friendly (>=50% baseline human winrate) with monotonic strength.
 * - Lv.4..5 enable LCB, ID-VCF, opponent-VCF counter-defense (Lv.5), and odd-depth alpha-beta.
 */
export const OMOK_PROFILES: Record<AIDifficulty, OmokProfile> = {
  1: {
    maxVisits: 6,
    timeBudgetMs: 90,
    maxRootChildren: 16,
    maxInnerChildren: 10,
    rootPolicyTemperature: 2.6,
    chosenMoveTemperature: 1.9,
    wideRootNoise: 0.28,
    useLcb: false,
    lcbStdevs: 0,
    tacticalVerifyDepth: 0,
    tacticalVerifyTopK: 0,
    tacticalVerifyBudgetMs: 0,
    enableVcf: false,
    vcfDepth: 0,
    useOpenFourShortcut: false,
    immediateWinProb: 0.65,
    urgentBlockProb: 0.3,
    open3DefenseMult: 0.35,
    forkWeightMult: 0.2,
    useSplitPatterns: false,
    useOpponentVcfDefense: false,
    casualLapseProb: 0,
  },
  2: {
    maxVisits: 16,
    timeBudgetMs: 180,
    maxRootChildren: 14,
    maxInnerChildren: 10,
    rootPolicyTemperature: 2.2,
    chosenMoveTemperature: 1.75,
    wideRootNoise: 0.2,
    useLcb: false,
    lcbStdevs: 0,
    tacticalVerifyDepth: 0,
    tacticalVerifyTopK: 0,
    tacticalVerifyBudgetMs: 0,
    enableVcf: false,
    vcfDepth: 0,
    useOpenFourShortcut: false,
    immediateWinProb: 1.0,
    urgentBlockProb: 1.0,
    open3DefenseMult: 0.38,
    forkWeightMult: 0.18,
    useSplitPatterns: false,
    useOpponentVcfDefense: false,
    casualLapseProb: 0,
  },
  3: {
    maxVisits: 42,
    timeBudgetMs: 320,
    maxRootChildren: 14,
    maxInnerChildren: 10,
    rootPolicyTemperature: 1.35,
    chosenMoveTemperature: 0.85,
    wideRootNoise: 0.08,
    useLcb: false,
    lcbStdevs: 0,
    tacticalVerifyDepth: 0,
    tacticalVerifyTopK: 0,
    tacticalVerifyBudgetMs: 0,
    enableVcf: false,
    vcfDepth: 0,
    useOpenFourShortcut: false,
    immediateWinProb: 1.0,
    urgentBlockProb: 1.0,
    open3DefenseMult: 0.52,
    forkWeightMult: 0.28,
    useSplitPatterns: false,
    useOpponentVcfDefense: false,
    casualLapseProb: 0.78,
  },
  4: {
    maxVisits: 180,
    timeBudgetMs: 820,
    maxRootChildren: 16,
    maxInnerChildren: 10,
    rootPolicyTemperature: 1.0,
    chosenMoveTemperature: 0,
    wideRootNoise: 0,
    useLcb: true,
    lcbStdevs: 1.55,
    tacticalVerifyDepth: 5,
    tacticalVerifyTopK: 10,
    tacticalVerifyBudgetMs: 520,
    enableVcf: true,
    vcfDepth: 10,
    useOpenFourShortcut: true,
    immediateWinProb: 1.0,
    urgentBlockProb: 1.0,
    open3DefenseMult: 1.0,
    forkWeightMult: 1.0,
    useSplitPatterns: false,
    useOpponentVcfDefense: false,
    casualLapseProb: 0,
  },
  5: {
    maxVisits: 420,
    timeBudgetMs: 1400,
    maxRootChildren: 18,
    maxInnerChildren: 12,
    rootPolicyTemperature: 1.0,
    chosenMoveTemperature: 0,
    wideRootNoise: 0,
    useLcb: true,
    lcbStdevs: 1.65,
    tacticalVerifyDepth: 5,
    tacticalVerifyTopK: 12,
    tacticalVerifyBudgetMs: 750,
    enableVcf: true,
    vcfDepth: 18,
    useOpenFourShortcut: true,
    immediateWinProb: 1.0,
    urgentBlockProb: 1.0,
    open3DefenseMult: 1.0,
    forkWeightMult: 1.0,
    useSplitPatterns: true,
    useOpponentVcfDefense: true,
    casualLapseProb: 0,
  },
};

/**
 * Resolves the effective profile for a request.
 * When `includeHints` is true, upgrades to at least Lv.4 strength and strips all softening/noise.
 */
export function resolveOmokProfile(req: AISearchRequest): OmokProfile {
  const effectiveDiff = req.includeHints
    ? (Math.max(4, req.difficulty) as AIDifficulty)
    : req.difficulty;
  const base = OMOK_PROFILES[effectiveDiff];
  if (!req.includeHints) {
    return base;
  }
  return {
    ...base,
    maxVisits: req.difficulty <= 3 ? 160 : base.maxVisits,
    timeBudgetMs: req.difficulty <= 3 ? 280 : base.timeBudgetMs,
    chosenMoveTemperature: 0,
    wideRootNoise: 0,
    casualLapseProb: 0,
    immediateWinProb: 1.0,
    urgentBlockProb: 1.0,
    useOpenFourShortcut: true,
    enableVcf: true,
    vcfDepth: Math.max(10, base.vcfDepth),
    open3DefenseMult: 1.0,
    forkWeightMult: 1.0,
    useSplitPatterns: true,
    useLcb: true,
  };
}
