const GO_LETTERS = 'ABCDEFGHJKLMNOPQRST';

const DIFFICULTY_SETTINGS = {
  1: { maxVisits: 2, rootPolicyTemperature: 2.4, wideRootNoise: 0.20 },
  2: { maxVisits: 5, rootPolicyTemperature: 1.75, wideRootNoise: 0.12 },
  3: { maxVisits: 12, rootPolicyTemperature: 1.35, wideRootNoise: 0.06 },
  4: { maxVisits: 80, rootPolicyTemperature: 1.0, wideRootNoise: 0.0 },
  5: { maxVisits: 220, rootPolicyTemperature: 1.0, wideRootNoise: 0.0 },
};

function clamp01(value) {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.5));
}

function mapRuleset(ruleset) {
  return ruleset === 'chinese' ? 'chinese' : 'korean';
}

function coordToGtp(coord, size) {
  if (!coord) return 'pass';
  const col = GO_LETTERS[coord.x];
  if (!col) return 'pass';
  const row = size - coord.y;
  return `${col}${row}`;
}

function gtpToCoord(gtp, size) {
  if (!gtp || typeof gtp !== 'string') return null;
  const trimmed = gtp.trim().toUpperCase();
  if (trimmed === 'PASS' || trimmed === 'RESIGN') return null;
  const x = GO_LETTERS.indexOf(trimmed[0]);
  const row = parseInt(trimmed.slice(1), 10);
  const y = size - row;
  if (x < 0 || x >= size || !Number.isInteger(row) || y < 0 || y >= size) {
    return null;
  }
  return { x, y };
}

function isLegalBoardMove(board, size, koPoint, coord) {
  if (!coord) return true;
  if (coord.x < 0 || coord.x >= size || coord.y < 0 || coord.y >= size) return false;
  if (board[coord.y * size + coord.x] !== 0) return false;
  if (koPoint && koPoint.x === coord.x && koPoint.y === coord.y) return false;
  return true;
}

function sampleWeighted(items, rng) {
  if (items.length === 0) return null;
  let total = 0;
  for (let i = 0; i < items.length; i++) total += Math.max(0, items[i].weight);
  if (total <= 0) return items[0];
  let r = rng() * total;
  for (let i = 0; i < items.length; i++) {
    r -= Math.max(0, items[i].weight);
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

function selectSoftenedCasualMove(raw, board, size, koPoint, difficulty, rng = Math.random) {
  const moveInfos = Array.isArray(raw.moveInfos) ? raw.moveInfos : [];
  const policy = Array.isArray(raw.policy) ? raw.policy : null;

  // Respect pass when KataGo's top move is PASS
  if (moveInfos.length > 0 && String(moveInfos[0].move).toUpperCase() === 'PASS') {
    return null;
  }

  const seen = new Set();
  const candidates = [];

  for (let i = 0; i < moveInfos.length; i++) {
    const info = moveInfos[i];
    const coord = gtpToCoord(info.move, size);
    if (!coord || !isLegalBoardMove(board, size, koPoint, coord)) continue;
    const idx = coord.y * size + coord.x;
    if (seen.has(idx)) continue;
    seen.add(idx);
    candidates.push({
      coord,
      prior: Number(info.prior) || 0.01,
      visits: Number(info.visits) || 1,
      winrate: typeof info.winrate === 'number' ? info.winrate : 0.5,
      rank: i,
    });
  }

  if (policy && policy.length >= size * size) {
    const policyEntries = [];
    for (let idx = 0; idx < size * size; idx++) {
      const p = policy[idx];
      if (!(p > 0)) continue;
      const x = idx % size;
      const y = (idx - x) / size;
      if (!isLegalBoardMove(board, size, koPoint, { x, y })) continue;
      policyEntries.push({ idx, x, y, p });
    }
    policyEntries.sort((a, b) => b.p - a.p);
    const limit = difficulty === 1 ? 18 : difficulty === 2 ? 12 : 8;
    for (let i = 0; i < Math.min(limit, policyEntries.length); i++) {
      const e = policyEntries[i];
      if (seen.has(e.idx)) continue;
      seen.add(e.idx);
      candidates.push({
        coord: { x: e.x, y: e.y },
        prior: e.p,
        visits: 0,
        winrate: 0.5,
        rank: candidates.length,
      });
    }
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0].coord;

  if (difficulty === 1) {
    const pool = candidates.slice(0, Math.min(16, candidates.length));
    const weighted = pool.map((c, idx) => ({
      coord: c.coord,
      weight: Math.pow(Math.max(0.005, c.prior), 0.45) + (idx >= 2 ? 0.08 : 0.02),
    }));
    return sampleWeighted(weighted, rng)?.coord ?? candidates[0].coord;
  }

  if (difficulty === 2) {
    const pool = candidates.slice(0, Math.min(10, candidates.length));
    if (pool.length >= 3 && rng() < 0.30) {
      const sub = pool.slice(2, Math.min(8, pool.length));
      const weighted = sub.map((c) => ({
        coord: c.coord,
        weight: Math.pow(Math.max(0.005, c.prior), 0.7) + 0.03,
      }));
      return sampleWeighted(weighted, rng)?.coord ?? pool[0].coord;
    }
    const weighted = pool.map((c) => ({
      coord: c.coord,
      weight: Math.pow(Math.max(0.005, c.prior), 0.75) + c.visits * 0.04,
    }));
    return sampleWeighted(weighted, rng)?.coord ?? pool[0].coord;
  }

  const pool = candidates.slice(0, Math.min(7, candidates.length));
  if (pool.length >= 3 && rng() < 0.24) {
    const sub = pool.slice(1, Math.min(6, pool.length));
    const weighted = sub.map((c) => ({
      coord: c.coord,
      weight: Math.pow(Math.max(0.005, c.prior), 0.9) + c.visits * 0.08,
    }));
    return sampleWeighted(weighted, rng)?.coord ?? pool[0].coord;
  }
  const weighted = pool.slice(0, 4).map((c) => ({
    coord: c.coord,
    weight: Math.pow(Math.max(0.005, c.prior), 1.0) + c.visits * 0.15,
  }));
  return sampleWeighted(weighted, rng)?.coord ?? pool[0].coord;
}

function buildKataGoQuery(id, reqPayload) {
  const size = Number(reqPayload.size) || 19;
  const color = reqPayload.color === 2 ? 2 : 1;
  const board = reqPayload.board || [];
  const ruleset = mapRuleset(reqPayload.ruleset);
  const komi = Number.isFinite(Number(reqPayload.komi)) ? Number(reqPayload.komi) : 6.5;
  const difficulty = Math.min(5, Math.max(1, Number(reqPayload.difficulty) || 3));
  const isHint = Boolean(reqPayload.includeHints);
  const effectiveDiff = isHint ? Math.max(4, difficulty) : difficulty;
  const profile = DIFFICULTY_SETTINGS[effectiveDiff] || DIFFICULTY_SETTINGS[3];

  const initialStones = [];
  const moves = [];
  let initialPlayer = color === 1 ? 'B' : 'W';

  const hasHistory = Array.isArray(reqPayload.moveHistory) && reqPayload.moveHistory.length > 0;
  const hasExplicitInit = Array.isArray(reqPayload.initialStones) && reqPayload.initialStones.length > 0;

  if (hasHistory) {
    if (hasExplicitInit) {
      for (const st of reqPayload.initialStones) {
        if (st && st.coord) initialStones.push([st.color === 2 ? 'W' : 'B', coordToGtp(st.coord, size)]);
      }
    }
    for (const mv of reqPayload.moveHistory) {
      moves.push([mv.color === 2 ? 'W' : 'B', coordToGtp(mv.coord, size)]);
    }
    initialPlayer = reqPayload.moveHistory[0].color === 2 ? 'W' : 'B';
  } else if (hasExplicitInit) {
    for (const st of reqPayload.initialStones) {
      if (st && st.coord) initialStones.push([st.color === 2 ? 'W' : 'B', coordToGtp(st.coord, size)]);
    }
  } else {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const v = board[y * size + x];
        if (v === 1) initialStones.push(['B', coordToGtp({ x, y }, size)]);
        else if (v === 2) initialStones.push(['W', coordToGtp({ x, y }, size)]);
      }
    }
  }

  const query = {
    id,
    boardXSize: size,
    boardYSize: size,
    rules: ruleset,
    komi,
    initialPlayer,
    moves,
    maxVisits: profile.maxVisits,
    rootPolicyTemperature: profile.rootPolicyTemperature,
    includePolicy: !isHint && effectiveDiff <= 3,
    overrideSettings: {
      reportAnalysisWinratesAs: 'SIDETOMOVE',
      wideRootNoise: profile.wideRootNoise,
    },
  };
  if (initialStones.length > 0) query.initialStones = initialStones;

  return { query, effectiveDiff, isHint };
}

function buildTerminateMessage(id) {
  return { id, action: 'terminate' };
}

function buildVersionQuery(id = 'ktg_version') {
  return { id, action: 'query_version' };
}

function parseKataGoResponse(raw, reqPayload, elapsedMs = 1, rng = Math.random) {
  if (!raw || typeof raw !== 'object' || raw.error) return null;
  const size = Number(reqPayload.size) || 19;
  const board = reqPayload.board || [];
  const koPoint = reqPayload.koPoint || null;
  const difficulty = Math.min(5, Math.max(1, Number(reqPayload.difficulty) || 3));
  const isHint = Boolean(reqPayload.includeHints);
  const effectiveDiff = isHint ? Math.max(4, difficulty) : difficulty;

  const rootInfo = raw.rootInfo || {};
  const moveInfos = Array.isArray(raw.moveInfos) ? raw.moveInfos : [];
  const winrate = clamp01(typeof rootInfo.winrate === 'number' ? rootInfo.winrate : 0.5);
  const scoreLead = typeof rootInfo.scoreLead === 'number' ? rootInfo.scoreLead : undefined;
  const totalSimulations =
    typeof rootInfo.visits === 'number'
      ? rootInfo.visits
      : moveInfos.reduce((acc, m) => acc + (Number(m.visits) || 0), 0);

  let chosenCoord = null;
  if (!isHint && effectiveDiff <= 3) {
    chosenCoord = selectSoftenedCasualMove(raw, board, size, koPoint, effectiveDiff, rng);
  } else {
    for (const info of moveInfos) {
      const c = gtpToCoord(info.move, size);
      if (c === null) { chosenCoord = null; break; }
      if (isLegalBoardMove(board, size, koPoint, c)) { chosenCoord = c; break; }
    }
  }

  const topSuggestions = [];
  for (const info of moveInfos) {
    if (topSuggestions.length >= 3) break;
    const c = gtpToCoord(info.move, size);
    if (!c || !isLegalBoardMove(board, size, koPoint, c)) continue;
    topSuggestions.push({
      coord: c,
      winrate: clamp01(typeof info.winrate === 'number' ? info.winrate : winrate),
      visits: Number(info.visits) || 0,
    });
  }

  return {
    coord: chosenCoord,
    winrate,
    simulations: Math.max(1, totalSimulations),
    elapsedMs: Math.max(1, elapsedMs),
    topSuggestions: topSuggestions.length > 0 ? topSuggestions : undefined,
    engineBackend: 'katago-native',
    scoreLead,
  };
}

module.exports = {
  GO_LETTERS,
  DIFFICULTY_SETTINGS,
  mapRuleset,
  coordToGtp,
  gtpToCoord,
  isLegalBoardMove,
  selectSoftenedCasualMove,
  buildKataGoQuery,
  buildTerminateMessage,
  buildVersionQuery,
  parseKataGoResponse,
};
