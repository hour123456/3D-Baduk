export interface PuctNodeBase {
  moveIdx: number;
  prior: number;
  visits: number;
  valueSum: number;
  valueSqSum?: number;
  children: PuctNodeBase[] | null;
}

export interface PuctSelectionConfig {
  cPuct: number;
  cPuctLog: number;
  fpuReductionMax: number;
  fpuAtRoot?: number;
  isRoot?: boolean;
  /** Optional RAVE equivalence weight (0 disables). */
  raveEquiv?: number;
}

export interface PuctRaveNode extends PuctNodeBase {
  amafVisits?: number;
  amafValueSum?: number;
}

const DEFAULT_CPUCT_BASE = 19652;

/**
 * KataGo-style dynamic exploration constant scaling logarithmically with parent visits.
 */
export function computeDynamicCPuct(
  parentVisits: number,
  cPuct: number,
  cPuctLog: number,
  base = DEFAULT_CPUCT_BASE
): number {
  return cPuct + cPuctLog * Math.log((parentVisits + base + 1) / base);
}

/**
 * Parent-relative First Play Urgency (FPU) with reduction proportional to sqrt(visitedPriorSum).
 */
export function computeParentFpu(
  parentValue: number,
  visitedPriorSum: number,
  fpuReductionMax: number
): number {
  const clampedPrior = visitedPriorSum < 0 ? 0 : visitedPriorSum > 1 ? 1 : visitedPriorSum;
  return parentValue - fpuReductionMax * Math.sqrt(clampedPrior);
}

/**
 * Select child maximizing Q + U under dynamic cPuct and parent-relative FPU.
 */
export function selectPuctChild<T extends PuctRaveNode>(
  parentVisits: number,
  parentValue: number,
  children: readonly T[],
  cfg: PuctSelectionConfig
): T | null {
  const count = children.length;
  if (count === 0) return null;

  let visitedPriorSum = 0;
  for (let i = 0; i < count; i++) {
    if (children[i].visits > 0) {
      visitedPriorSum += children[i].prior;
    }
  }

  const fpuReduction =
    cfg.isRoot && cfg.fpuAtRoot !== undefined ? cfg.fpuAtRoot : cfg.fpuReductionMax;
  const fpuValue = computeParentFpu(parentValue, visitedPriorSum, fpuReduction);
  const cPuct = computeDynamicCPuct(parentVisits, cfg.cPuct, cfg.cPuctLog);
  const sqrtParent = Math.sqrt(parentVisits > 0 ? parentVisits : 1);
  const exploreBase = cPuct * sqrtParent;
  const raveEquiv = cfg.raveEquiv ?? 0;

  let best: T = children[0];
  let bestScore = -Infinity;

  for (let i = 0; i < count; i++) {
    const ch = children[i];
    const v = ch.visits;
    let q = v > 0 ? ch.valueSum / v : fpuValue;

    if (raveEquiv > 0) {
      const av = ch.amafVisits ?? 0;
      if (av > 0) {
        const amafQ = (ch.amafValueSum ?? 0) / av;
        const beta = av / (v + av + (v * av) / raveEquiv);
        q = (1.0 - beta) * q + beta * amafQ;
      }
    }

    const score = q + (exploreBase * ch.prior) / (1 + v);
    if (score > bestScore) {
      bestScore = score;
      best = ch;
    }
  }

  return best;
}

/**
 * Lower Confidence Bound (LCB) score matching KataGo conservative visit selection.
 * Returns a strongly negative fallback when visits fall below `minVisits`.
 */
export function computeLcbScore(
  node: PuctNodeBase,
  maxVisits: number,
  stdevs = 2.6,
  minVisitRatio = 0.16,
  minFloorVisits = 3,
  minVariance = 0.015
): number {
  if (node.visits <= 0) return -1e9;
  const minVisits = Math.max(minFloorVisits, Math.ceil(maxVisits * minVisitRatio));
  if (node.visits < minVisits) {
    return -1e6 + node.visits;
  }
  const mean = node.valueSum / node.visits;
  const sqMean = node.valueSqSum !== undefined ? node.valueSqSum / node.visits : mean * mean + minVariance;
  const variance = Math.max(minVariance, sqMean - mean * mean);
  return mean - stdevs * Math.sqrt(variance / node.visits);
}

function sampleStandardNormal(rng: () => number): number {
  let u1 = rng();
  if (u1 < 1e-12) u1 = 1e-12;
  const u2 = rng();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

/**
 * Marsaglia-Tsang Gamma(alpha, 1) sampler for Dirichlet root exploration noise.
 */
export function sampleGamma(alpha: number, rng: () => number = Math.random): number {
  if (alpha <= 0) return 0;
  if (alpha < 1.0) {
    let u = rng();
    if (u < 1e-12) u = 1e-12;
    return sampleGamma(alpha + 1.0, rng) * Math.pow(u, 1.0 / alpha);
  }
  const d = alpha - 1.0 / 3.0;
  const c = 1.0 / Math.sqrt(9.0 * d);
  while (true) {
    const x = sampleStandardNormal(rng);
    let v = 1.0 + c * x;
    if (v <= 0) continue;
    v = v * v * v;
    let u = rng();
    if (u < 1e-12) u = 1e-12;
    if (u < 1.0 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1.0 - v + Math.log(v))) return d * v;
  }
}

/**
 * Blend Dirichlet noise into child priors in-place: `p' = (1 - eps) * p + eps * dir`.
 */
export function applyDirichletNoise<T extends PuctNodeBase>(
  children: readonly T[],
  alpha: number,
  epsilon: number,
  rng: () => number = Math.random
): void {
  const n = children.length;
  if (n <= 1 || epsilon <= 0 || alpha <= 0) return;
  const noise = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const g = sampleGamma(alpha, rng);
    noise[i] = g;
    sum += g;
  }
  if (sum <= 0) return;
  const invSum = 1.0 / sum;
  const keep = 1.0 - epsilon;
  for (let i = 0; i < n; i++) {
    children[i].prior = keep * children[i].prior + epsilon * noise[i] * invSum;
  }
}

/**
 * Sample a root child proportional to `(visits / maxVisits) ^ (1 / temperature)`
 * among children with `visits >= maxVisits * minRatio`.
 */
export function sampleMoveByTemperature<T extends PuctNodeBase>(
  children: readonly T[],
  temperature: number,
  minRatio = 0.0,
  rng: () => number = Math.random
): T | null {
  const n = children.length;
  if (n === 0) return null;

  let maxVisits = 0;
  let best = children[0];
  for (let i = 0; i < n; i++) {
    const v = children[i].visits;
    if (v > maxVisits) {
      maxVisits = v;
      best = children[i];
    }
  }
  if (maxVisits <= 0) return best;
  if (temperature <= 0.02) return best;

  const invT = 1.0 / temperature;
  const threshold = maxVisits * minRatio;
  const weights = new Float64Array(n);
  let wSum = 0;
  let firstEligible = -1;

  for (let i = 0; i < n; i++) {
    const v = children[i].visits;
    if (v > 0 && v >= threshold) {
      const w = Math.pow(v / maxVisits, invT);
      weights[i] = w;
      wSum += w;
      if (firstEligible < 0) firstEligible = i;
    }
  }
  if (wSum <= 0 || firstEligible < 0) return best;

  let draw = rng() * wSum;
  for (let i = firstEligible; i < n; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    draw -= w;
    if (draw <= 0) return children[i];
  }
  return children[firstEligible];
}

/**
 * Cross-move subtree reuse: descend `root` along a sequence of played `moveIdx` values.
 * Returns `null` if any step is missing from the expanded tree.
 */
export function advanceRoot<T extends PuctNodeBase>(
  root: T | null,
  moveSequence: readonly number[]
): T | null {
  let cur: PuctNodeBase | null = root;
  for (let i = 0; i < moveSequence.length; i++) {
    if (!cur || !cur.children) return null;
    const target = moveSequence[i];
    let matched: PuctNodeBase | null = null;
    const children = cur.children;
    for (let c = 0; c < children.length; c++) {
      if (children[c].moveIdx === target) {
        matched = children[c];
        break;
      }
    }
    if (!matched) return null;
    cur = matched;
  }
  return cur as T | null;
}
