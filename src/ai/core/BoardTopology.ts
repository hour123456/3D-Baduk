export interface CachedBoardTopology {
  readonly size: number;
  readonly area: number;
  /** Orthogonal neighbors packed as [idx * 4 + 0..3], terminated with -1. */
  readonly neighbors: Int16Array;
  /** Number of valid orthogonal neighbors for each intersection (2..4). */
  readonly neighborCounts: Uint8Array;
  /**
   * 8-way dihedral symmetry lookup table matching KataGo's convention:
   * `symTable[sym * area + origIdx] = transformedIdx`.
   */
  readonly symTable: Int16Array;
  /**
   * Inverse mapping so `invSymTable[sym * area + transformedIdx] = origIdx`.
   */
  readonly invSymTable: Int16Array;
}

const TOPOLOGY_CACHE = new Map<number, CachedBoardTopology>();

function buildNeighbors(size: number, area: number): {
  neighbors: Int16Array;
  neighborCounts: Uint8Array;
} {
  const neighbors = new Int16Array(area * 4).fill(-1);
  const neighborCounts = new Uint8Array(area);
  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    for (let x = 0; x < size; x++) {
      const idx = rowOff + x;
      const base = idx * 4;
      let k = 0;
      if (x > 0) neighbors[base + k++] = idx - 1;
      if (x < size - 1) neighbors[base + k++] = idx + 1;
      if (y > 0) neighbors[base + k++] = idx - size;
      if (y < size - 1) neighbors[base + k++] = idx + size;
      neighborCounts[idx] = k;
    }
  }
  return { neighbors, neighborCounts };
}

function buildSymTables(size: number, area: number): {
  symTable: Int16Array;
  invSymTable: Int16Array;
} {
  const symTable = new Int16Array(8 * area);
  const invSymTable = new Int16Array(8 * area);
  for (let sym = 0; sym < 8; sym++) {
    const transpose = (sym & 4) !== 0;
    const flipX = (sym & 2) !== 0;
    const flipY = (sym & 1) !== 0;
    const base = sym * area;
    for (let y = 0; y < size; y++) {
      const rowOff = y * size;
      for (let x = 0; x < size; x++) {
        let sx = flipX ? size - 1 - x : x;
        let sy = flipY ? size - 1 - y : y;
        if (transpose) {
          const tmp = sx;
          sx = sy;
          sy = tmp;
        }
        const origIdx = rowOff + x;
        const dstIdx = sy * size + sx;
        symTable[base + origIdx] = dstIdx;
        invSymTable[base + dstIdx] = origIdx;
      }
    }
  }
  return { symTable, invSymTable };
}

export function normalizeSymmetry(symmetry: number): number {
  return ((symmetry % 8) + 8) % 8;
}

/**
 * Retrieve cached orthogonal topology and 8-way dihedral symmetry tables for `size`.
 * Zero circular dependencies; allocated once per board size.
 */
export function getBoardTopology(size: number): CachedBoardTopology {
  const cached = TOPOLOGY_CACHE.get(size);
  if (cached) return cached;

  const area = size * size;
  const { neighbors, neighborCounts } = buildNeighbors(size, area);
  const { symTable, invSymTable } = buildSymTables(size, area);

  const topo: CachedBoardTopology = {
    size,
    area,
    neighbors,
    neighborCounts,
    symTable,
    invSymTable,
  };
  TOPOLOGY_CACHE.set(size, topo);
  return topo;
}

export function applySymmetry(
  topo: CachedBoardTopology,
  sym: number,
  origIdx: number
): number {
  return topo.symTable[normalizeSymmetry(sym) * topo.area + origIdx];
}

export function computeBoardSymmetry(
  size: number,
  sym: number,
  x: number,
  y: number
): number {
  const s = normalizeSymmetry(sym);
  let sx = (s & 2) !== 0 ? size - 1 - x : x;
  let sy = (s & 1) !== 0 ? size - 1 - y : y;
  if ((s & 4) !== 0) {
    const tmp = sx;
    sx = sy;
    sy = tmp;
  }
  return sy * size + sx;
}
