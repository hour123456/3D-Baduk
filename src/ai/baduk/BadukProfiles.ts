import type { AIDifficulty, BoardSize } from '../../rules/types';
import type { HeuristicLevel } from './GoPriors';

export interface BadukDifficultyProfile {
  maxSimulations: number;
  timeBudgetMs: number;
  nnEvalBudget: number;
  rootPolicyTemperature: number;
  nnWeight: number;
  wideRootNoise: number;
  cPuct: number;
  cPuctLog: number;
  fpuReductionMax: number;
  useLcb: boolean;
  ownershipBlend: number;
  raveEquiv: number;
  temperature: number;
  minRatio: number;
  heuristicLevel: HeuristicLevel;
  useLgrf: boolean;
  rolloutTacticsProb: number;
  rolloutDepthFactor: number;
  casualErrorProb: number;
  casualErrorBand: number;
  maxChildren9: number;
  maxChildren13: number;
  maxChildren19: number;
}

export const SCORE_UTILITY_FACTOR = 0.08;

/**
 * Calibrated 5-tier Baduk profiles:
 * - Lv.1..3: casual-friendly (`>=50%` human winrate target)
 * - Lv.4..5: competitive KataGo NN + LCB + LGRF-1 + full tactics (`<50%` human winrate target)
 */
export const BADUK_DIFFICULTY_PROFILES: Record<AIDifficulty, BadukDifficultyProfile> = {
  1: {
    maxSimulations: 40,
    timeBudgetMs: 150,
    nnEvalBudget: 1,
    rootPolicyTemperature: 3.1,
    nnWeight: 0.18,
    wideRootNoise: 0.30,
    cPuct: 2.3,
    cPuctLog: 0.45,
    fpuReductionMax: 0.14,
    useLcb: false,
    ownershipBlend: 0.04,
    raveEquiv: 0,
    temperature: 2.3,
    minRatio: 0.02,
    heuristicLevel: 'novice',
    useLgrf: false,
    rolloutTacticsProb: 0.16,
    rolloutDepthFactor: 0.45,
    casualErrorProb: 0.52,
    casualErrorBand: 18,
    maxChildren9: 42,
    maxChildren13: 50,
    maxChildren19: 48,
  },
  2: {
    maxSimulations: 80,
    timeBudgetMs: 230,
    nnEvalBudget: 2,
    rootPolicyTemperature: 2.35,
    nnWeight: 0.30,
    wideRootNoise: 0.20,
    cPuct: 1.85,
    cPuctLog: 0.45,
    fpuReductionMax: 0.20,
    useLcb: false,
    ownershipBlend: 0.08,
    raveEquiv: 0,
    temperature: 1.55,
    minRatio: 0.04,
    heuristicLevel: 'elementary',
    useLgrf: false,
    rolloutTacticsProb: 0.40,
    rolloutDepthFactor: 0.58,
    casualErrorProb: 0.35,
    casualErrorBand: 10,
    maxChildren9: 40,
    maxChildren13: 46,
    maxChildren19: 44,
  },
  3: {
    maxSimulations: 120,
    timeBudgetMs: 330,
    nnEvalBudget: 3,
    rootPolicyTemperature: 1.90,
    nnWeight: 0.43,
    wideRootNoise: 0.14,
    cPuct: 1.55,
    cPuctLog: 0.45,
    fpuReductionMax: 0.25,
    useLcb: false,
    ownershipBlend: 0.12,
    raveEquiv: 80,
    temperature: 1.15,
    minRatio: 0.06,
    heuristicLevel: 'casual',
    useLgrf: false,
    rolloutTacticsProb: 0.62,
    rolloutDepthFactor: 0.70,
    casualErrorProb: 0.38,
    casualErrorBand: 8,
    maxChildren9: 38,
    maxChildren13: 44,
    maxChildren19: 44,
  },
  4: {
    maxSimulations: 260,
    timeBudgetMs: 650,
    nnEvalBudget: 10,
    rootPolicyTemperature: 1.05,
    nnWeight: 0.78,
    wideRootNoise: 0.0,
    cPuct: 1.15,
    cPuctLog: 0.45,
    fpuReductionMax: 0.35,
    useLcb: true,
    ownershipBlend: 0.52,
    raveEquiv: 800,
    temperature: 0.0,
    minRatio: 0.6,
    heuristicLevel: 'full',
    useLgrf: true,
    rolloutTacticsProb: 0.96,
    rolloutDepthFactor: 0.90,
    casualErrorProb: 0.0,
    casualErrorBand: 0,
    maxChildren9: 36,
    maxChildren13: 48,
    maxChildren19: 60,
  },
  5: {
    maxSimulations: 520,
    timeBudgetMs: 1100,
    nnEvalBudget: 20,
    rootPolicyTemperature: 1.0,
    nnWeight: 0.80,
    wideRootNoise: 0.0,
    cPuct: 1.10,
    cPuctLog: 0.45,
    fpuReductionMax: 0.35,
    useLcb: true,
    ownershipBlend: 0.58,
    raveEquiv: 1200,
    temperature: 0.0,
    minRatio: 1.0,
    heuristicLevel: 'master',
    useLgrf: true,
    rolloutTacticsProb: 1.0,
    rolloutDepthFactor: 1.0,
    casualErrorProb: 0.0,
    casualErrorBand: 0,
    maxChildren9: 42,
    maxChildren13: 56,
    maxChildren19: 76,
  },
};

/**
 * Resolves the effective profile. When `includeHints` is true, always escalates
 * to at least Lv.4, zeroes temperature/noise/casualError, and enables LCB + full tactics.
 */
export function resolveBadukProfile(
  difficulty: AIDifficulty,
  includeHints?: boolean
): BadukDifficultyProfile {
  const clamped = Math.min(5, Math.max(1, difficulty)) as AIDifficulty;
  if (!includeHints) return BADUK_DIFFICULTY_PROFILES[clamped];
  const base = BADUK_DIFFICULTY_PROFILES[Math.max(4, clamped) as AIDifficulty];
  return {
    ...base,
    rootPolicyTemperature: 1.0,
    wideRootNoise: 0.0,
    temperature: 0.0,
    minRatio: 1.0,
    useLgrf: true,
    useLcb: true,
    rolloutTacticsProb: 1.0,
    casualErrorProb: 0.0,
    casualErrorBand: 0,
  };
}

export function isCompetitiveProfile(
  profile: BadukDifficultyProfile,
  includeHints?: boolean
): boolean {
  return (
    includeHints === true ||
    profile.heuristicLevel === 'full' ||
    profile.heuristicLevel === 'master'
  );
}

export function getMaxRootWidth(profile: BadukDifficultyProfile, size: BoardSize): number {
  if (size === 19) return profile.maxChildren19;
  if (size === 13) return profile.maxChildren13;
  return profile.maxChildren9;
}

export function computeKataGoUtility(
  winrate: number,
  scoreLead: number,
  boardSize: number
): number {
  const winLoss = 2.0 * winrate - 1.0;
  const scoreUtility = SCORE_UTILITY_FACTOR * (2.0 / Math.PI) * Math.atan(scoreLead / boardSize);
  return winLoss + scoreUtility;
}
