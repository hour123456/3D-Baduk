import type { CachedBoardTopology } from '../core/BoardTopology';

export interface StampRef { value: number; }
export interface BensonScratch {
  readonly area: number;
  readonly visited: Int32Array;
  readonly libStamp: Int32Array;
  readonly stack: Int16Array;
  readonly chainHead: Int16Array;
  readonly chainNext: Int16Array;
  readonly chainLibs: Uint16Array;
  readonly chainIdxOfHead: Int16Array;
  readonly chainList: Int16Array;
  readonly chainElim: Uint8Array;
  readonly chainVitalCount: Int16Array;
  readonly chainStamp: Int32Array;
  readonly regionHead: Int16Array;
  readonly regionNext: Int16Array;
  readonly regionHasEmpty: Uint8Array;
  readonly regionElim: Uint8Array;
  readonly adjStart: Int32Array;
  readonly adjLen: Int16Array;
  readonly adjBuf: Int16Array;
  readonly vitalStart: Int32Array;
  readonly vitalLen: Int16Array;
  readonly vitalBuf: Int16Array;
}

export function createBensonScratch(area: number): BensonScratch {
  return {
    area, visited: new Int32Array(area), libStamp: new Int32Array(area), stack: new Int16Array(area),
    chainHead: new Int16Array(area), chainNext: new Int16Array(area), chainLibs: new Uint16Array(area),
    chainIdxOfHead: new Int16Array(area), chainList: new Int16Array(area), chainElim: new Uint8Array(area),
    chainVitalCount: new Int16Array(area), chainStamp: new Int32Array(area),
    regionHead: new Int16Array(area), regionNext: new Int16Array(area),
    regionHasEmpty: new Uint8Array(area), regionElim: new Uint8Array(area),
    adjStart: new Int32Array(area), adjLen: new Int16Array(area), adjBuf: new Int16Array(area * 4),
    vitalStart: new Int32Array(area), vitalLen: new Int16Array(area), vitalBuf: new Int16Array(area * 4),
  };
}

export function nextStamp(visited: Int32Array, libStamp: Int32Array, stamp: StampRef, extra?: Int32Array): number {
  stamp.value++;
  if (stamp.value >= 0x7fffffff) { visited.fill(0); libStamp.fill(0); extra?.fill(0); stamp.value = 1; }
  return stamp.value;
}

/** Zero-alloc chain head/linked-list/liberty builder for every occupied intersection. */
export function computeChains(board: Uint8Array, topo: CachedBoardTopology, s: BensonScratch, stamp: StampRef): void {
  const { area, neighbors } = topo;
  const { visited, libStamp, stack, chainHead, chainNext, chainLibs, chainStamp } = s;
  const vStamp = nextStamp(visited, libStamp, stamp, chainStamp);
  chainHead.fill(-1);
  chainLibs.fill(0);

  for (let i = 0; i < area; i++) {
    const color = board[i];
    if (color === 0 || visited[i] === vStamp) continue;
    const lStamp = nextStamp(visited, libStamp, stamp, chainStamp);
    let libs = 0, sp = 0, prevStone = -1;
    const head = i;
    stack[sp++] = i; visited[i] = vStamp;
    while (sp > 0) {
      const idx = stack[--sp];
      chainHead[idx] = head;
      if (prevStone !== -1) chainNext[prevStone] = idx;
      prevStone = idx;
      const nb = idx * 4;
      for (let k = 0; k < 4; k++) {
        const n = neighbors[nb + k];
        if (n < 0) break;
        const nc = board[n];
        if (nc === 0) { if (libStamp[n] !== lStamp) { libStamp[n] = lStamp; libs++; } }
        else if (nc === color && visited[n] !== vStamp) { visited[n] = vStamp; stack[sp++] = n; }
      }
    }
    chainNext[prevStone] = -1;
    for (let cur = head; cur !== -1; cur = chainNext[cur]) chainLibs[cur] = libs;
  }
}

/** Zero-alloc Benson pass-alive & Chinese area calculation for V7 planes 18 & 19. */
export function computeChineseArea(
  board: Uint8Array,
  topo: CachedBoardTopology,
  areaOwner: Uint8Array,
  s: BensonScratch,
  stamp: StampRef
): void {
  const { area, neighbors } = topo;
  const {
    visited, libStamp, stack, chainHead, chainNext, chainIdxOfHead, chainList, chainElim,
    chainVitalCount, chainStamp, regionHead, regionNext, regionHasEmpty, regionElim,
    adjStart, adjLen, adjBuf, vitalStart, vitalLen, vitalBuf,
  } = s;
  areaOwner.fill(0);

  for (let color = 1 as 1 | 2; color <= 2; color = (color + 1) as 1 | 2) {
    const opp = color === 1 ? 2 : 1;
    computeChains(board, topo, s, stamp);
    chainIdxOfHead.fill(-1);
    let numChains = 0;
    for (let i = 0; i < area; i++) {
      if (board[i] !== color) continue;
      const h = chainHead[i];
      if (chainIdxOfHead[h] === -1) { chainIdxOfHead[h] = numChains; chainList[numChains++] = h; }
    }
    if (numChains === 0) continue;

    const vs = nextStamp(visited, libStamp, stamp, chainStamp);
    let numRegions = 0, adjCursor = 0, vitalCursor = 0;
    for (let i = 0; i < area; i++) {
      if (board[i] === color || visited[i] === vs) continue;
      const rId = numRegions++, rStamp = nextStamp(visited, libStamp, stamp, chainStamp);
      const rAdjStart = adjCursor;
      let rHasEmpty = 0, rHead = -1, sp = 0;
      stack[sp++] = i; visited[i] = vs;
      while (sp > 0) {
        const idx = stack[--sp];
        regionNext[idx] = rHead; rHead = idx;
        if (board[idx] === 0) rHasEmpty = 1;
        const nb = idx * 4;
        for (let k = 0; k < 4; k++) {
          const n = neighbors[nb + k];
          if (n < 0) break;
          if (board[n] === color) {
            const cIdx = chainIdxOfHead[chainHead[n]];
            if (chainStamp[cIdx] !== rStamp) { chainStamp[cIdx] = rStamp; adjBuf[adjCursor++] = cIdx; }
          } else if (visited[n] !== vs) { visited[n] = vs; stack[sp++] = n; }
        }
      }
      regionHead[rId] = rHead; regionHasEmpty[rId] = rHasEmpty; regionElim[rId] = 0;
      adjStart[rId] = rAdjStart; adjLen[rId] = adjCursor - rAdjStart;

      const rVitalStart = vitalCursor;
      if (rHasEmpty === 1) {
        for (let a = rAdjStart; a < adjCursor; a++) {
          const cIdx = adjBuf[a], cHead = chainList[cIdx];
          let allEmptyAdj = true;
          for (let cell = rHead; cell !== -1; cell = regionNext[cell]) {
            if (board[cell] !== 0) continue;
            let touches = false;
            const nb = cell * 4;
            for (let k = 0; k < 4; k++) {
              const n = neighbors[nb + k];
              if (n < 0) break;
              if (board[n] === color && chainHead[n] === cHead) { touches = true; break; }
            }
            if (!touches) { allEmptyAdj = false; break; }
          }
          if (allEmptyAdj) vitalBuf[vitalCursor++] = cIdx;
        }
      }
      vitalStart[rId] = rVitalStart; vitalLen[rId] = vitalCursor - rVitalStart;
    }

    chainElim.fill(0, 0, numChains);
    chainVitalCount.fill(0, 0, numChains);
    for (let r = 0; r < numRegions; r++) {
      for (let v = vitalStart[r], vEnd = v + vitalLen[r]; v < vEnd; v++) chainVitalCount[vitalBuf[v]]++;
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (let c = 0; c < numChains; c++) {
        if (chainElim[c] || chainVitalCount[c] >= 2) continue;
        chainElim[c] = 1; changed = true;
        for (let r = 0; r < numRegions; r++) {
          if (regionElim[r]) continue;
          let touches = false;
          for (let a = adjStart[r], aEnd = a + adjLen[r]; a < aEnd; a++) {
            if (adjBuf[a] === c) { touches = true; break; }
          }
          if (touches) {
            regionElim[r] = 1;
            for (let v = vitalStart[r], vEnd = v + vitalLen[r]; v < vEnd; v++) chainVitalCount[vitalBuf[v]]--;
          }
        }
      }
    }

    for (let c = 0; c < numChains; c++) {
      if (chainElim[c]) continue;
      for (let cur = chainList[c]; cur !== -1; cur = chainNext[cur]) areaOwner[cur] = color;
    }
    for (let r = 0; r < numRegions; r++) {
      if (regionElim[r]) continue;
      for (let cell = regionHead[r]; cell !== -1; cell = regionNext[cell]) areaOwner[cell] = color;
    }

    const es = nextStamp(visited, libStamp, stamp, chainStamp);
    for (let i = 0; i < area; i++) {
      if (board[i] !== 0 || visited[i] === es) continue;
      let sp = 0, compHead = -1, touchesColor = false, touchesOpp = false;
      stack[sp++] = i; visited[i] = es;
      while (sp > 0) {
        const idx = stack[--sp];
        regionNext[idx] = compHead; compHead = idx;
        const nb = idx * 4;
        for (let k = 0; k < 4; k++) {
          const n = neighbors[nb + k];
          if (n < 0) break;
          const nc = board[n];
          if (nc === 0) { if (visited[n] !== es) { visited[n] = es; stack[sp++] = n; } }
          else if (nc === color) touchesColor = true;
          else if (nc === opp) touchesOpp = true;
        }
      }
      if (touchesColor && !touchesOpp) {
        for (let cell = compHead; cell !== -1; cell = regionNext[cell]) {
          if (areaOwner[cell] === 0) areaOwner[cell] = color;
        }
      }
    }
  }
  for (let i = 0; i < area; i++) {
    if (areaOwner[i] === 0 && board[i] !== 0) areaOwner[i] = board[i];
  }
}
