/**
 * Pure helper utilities for parsing TETR.IO leagueflow series, computing
 * comparison statistics, choosing chart axis scales, and locating hover points.
 * Shared by the frontend app and Node.js unit tests.
 */

export const RESULT_LABELS = Object.freeze({
  1: 'Win',
  2: 'Loss',
  3: 'Win (DQ)',
  4: 'Loss (DQ)',
  5: 'Tie',
  6: 'No Contest',
  7: 'Nullified',
});

export const RANK_ORDER = Object.freeze([
  'x+', 'x', 'u', 'ss', 's+', 's', 's-',
  'a+', 'a', 'a-', 'b+', 'b', 'b-',
  'c+', 'c', 'c-', 'd+', 'd',
]);

export const RANK_COLORS = Object.freeze({
  'x+': '#a763ff',
  x: '#ff45ff',
  u: '#ff3813',
  ss: '#db8b1f',
  's+': '#d8af0e',
  s: '#d6a400',
  's-': '#b59410',
  'a+': '#2fb344',
  a: '#3bb564',
  'a-': '#2b9c76',
  'b+': '#4f86c6',
  b: '#4468b0',
  'b-': '#5c6bc0',
  'c+': '#8f52a1',
  c: '#79558a',
  'c-': '#694e72',
  'd+': '#8b6a75',
  d: '#7a7579',
  z: '#777777',
});

export const PLAYER_PALETTE = Object.freeze([
  '#1f77b4', // classic blue
  '#d62728', // classic red
  '#2ca02c', // classic green
  '#ff7f0e', // classic orange
  '#9467bd', // purple
  '#8c564b', // brown
  '#17becf', // teal
  '#e377c2', // pink
]);

/**
 * Validates and normalizes a TETR.IO username or 24-hex MongoID.
 * @param {string} raw
 * @returns {string|null} normalized lowercase identifier or null if invalid
 */
export function normalizeUsername(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (/^[a-z0-9_-]{3,16}$/.test(cleaned)) return cleaned;
  if (/^[0-9a-f]{24}$/.test(cleaned)) return cleaned;
  return null;
}

/**
 * Parses a TETR.IO `/labs/leagueflow/:user` payload into enriched match points.
 * Each raw point is `[offsetMs, resultCode, playerTr, opponentTr]`.
 * @param {{ startTime?: number, points?: number[][] }|null|undefined} leagueflow
 * @returns {Array<{ ts: number, matchIndex: number, result: number, resultLabel: string, tr: number, opponentTr: number|null, delta: number|null }>}
 */
export function parseLeagueflow(leagueflow) {
  if (!leagueflow || !Array.isArray(leagueflow.points) || leagueflow.points.length === 0) {
    return [];
  }
  const baseTime = Number(leagueflow.startTime) || 0;
  const parsed = [];
  for (let i = 0; i < leagueflow.points.length; i++) {
    const pt = leagueflow.points[i];
    if (!Array.isArray(pt) || pt.length < 3) continue;
    const offset = Number(pt[0]);
    const result = Number(pt[1]);
    const tr = Number(pt[2]);
    const opponentTr = pt.length >= 4 && pt[3] != null ? Number(pt[3]) : null;
    if (!Number.isFinite(offset) || !Number.isFinite(tr)) continue;
    const prevTr = parsed.length > 0 ? parsed[parsed.length - 1].tr : null;
    parsed.push({
      ts: baseTime + offset,
      matchIndex: parsed.length + 1,
      result,
      resultLabel: RESULT_LABELS[result] || `Code ${result}`,
      tr,
      opponentTr: Number.isFinite(opponentTr) ? opponentTr : null,
      delta: prevTr === null ? null : tr - prevTr,
    });
  }
  return parsed;
}

/**
 * Filters a series by an X-axis range `[minX, maxX]`. Includes one point before
 * `minX` and one point after `maxX` when `includeBoundary` is true so lines clip cleanly.
 * @param {Array<object>} points
 * @param {number|null} minX
 * @param {number|null} maxX
 * @param {(p: object) => number} getX
 * @param {boolean} [includeBoundary=false]
 */
export function filterPointsByRange(points, minX, maxX, getX, includeBoundary = false) {
  if (!Array.isArray(points) || points.length === 0) return [];
  if (minX == null && maxX == null) return points;

  const out = [];
  for (let i = 0; i < points.length; i++) {
    const x = getX(points[i]);
    const aboveMin = minX == null || x >= minX;
    const belowMax = maxX == null || x <= maxX;
    if (aboveMin && belowMax) {
      if (includeBoundary && out.length === 0 && i > 0) {
        out.push(points[i - 1]);
      }
      out.push(points[i]);
    } else if (includeBoundary && !belowMax && out.length > 0) {
      out.push(points[i]);
      break;
    }
  }
  return out;
}

/**
 * Summarizes match points inside the active range.
 * @param {Array<{ tr: number, result: number }>} points
 */
export function summarizeSeries(points) {
  if (!Array.isArray(points) || points.length === 0) {
    return {
      count: 0,
      firstTr: null,
      lastTr: null,
      peakTr: null,
      lowestTr: null,
      netChange: null,
      wins: 0,
      losses: 0,
      winRate: null,
    };
  }
  let peakTr = -Infinity;
  let lowestTr = Infinity;
  let wins = 0;
  let losses = 0;

  for (const pt of points) {
    if (pt.tr > peakTr) peakTr = pt.tr;
    if (pt.tr < lowestTr) lowestTr = pt.tr;
    if (pt.result === 1 || pt.result === 3) wins++;
    else if (pt.result === 2 || pt.result === 4) losses++;
  }

  const firstTr = points[0].tr;
  const lastTr = points[points.length - 1].tr;
  const decided = wins + losses;
  return {
    count: points.length,
    firstTr,
    lastTr,
    peakTr,
    lowestTr,
    netChange: lastTr - firstTr,
    wins,
    losses,
    winRate: decided > 0 ? (wins / decided) * 100 : null,
  };
}

/**
 * Computes nice human-friendly axis min, max, step, and tick values.
 * @param {number} rawMin
 * @param {number} rawMax
 * @param {number} [targetTicks=6]
 * @param {number} [clampMin=0]
 * @param {number} [clampMax=25000]
 */
export function computeNiceScale(rawMin, rawMax, targetTicks = 6, clampMin = 0, clampMax = 25000) {
  let min = Number.isFinite(rawMin) ? rawMin : 0;
  let max = Number.isFinite(rawMax) ? rawMax : 25000;
  if (min === max) {
    min -= 500;
    max += 500;
  }
  const pad = Math.max(150, (max - min) * 0.08);
  min = Math.max(clampMin, min - pad);
  max = Math.min(clampMax, max + pad);

  const range = max - min;
  const roughStep = range / Math.max(2, targetTicks - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const norm = roughStep / mag;
  let niceNorm = 1;
  if (norm >= 5) niceNorm = 10;
  else if (norm >= 2.5) niceNorm = 5;
  else if (norm >= 1.5) niceNorm = 2;
  const step = niceNorm * mag;

  const niceMin = Math.max(clampMin, Math.floor(min / step) * step);
  const niceMax = Math.min(clampMax, Math.ceil(max / step) * step);

  const ticks = [];
  for (let v = niceMin; v <= niceMax + step * 0.001; v += step) {
    ticks.push(Math.round(v));
  }
  return { min: niceMin, max: niceMax, step, ticks };
}

/**
 * Binary-searches a sorted points array for the point closest to `targetX`.
 * @param {Array<object>} points
 * @param {number} targetX
 * @param {(p: object) => number} getX
 * @returns {{ point: object, distance: number }|null}
 */
export function findNearestPoint(points, targetX, getX) {
  if (!Array.isArray(points) || points.length === 0) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (getX(points[mid]) < targetX) lo = mid + 1;
    else hi = mid;
  }
  let best = points[lo];
  let bestDist = Math.abs(getX(best) - targetX);
  if (lo > 0) {
    const prev = points[lo - 1];
    const prevDist = Math.abs(getX(prev) - targetX);
    if (prevDist < bestDist) {
      best = prev;
      bestDist = prevDist;
    }
  }
  return { point: best, distance: bestDist };
}

/**
 * Computes start timestamp for preset ranges relative to `nowMs`.
 * @param {'all'|'1y'|'6m'|'3m'|'1m'|'7d'} preset
 * @param {number} [nowMs=Date.now()]
 * @returns {number|null}
 */
export function getPresetStartMs(preset, nowMs = Date.now()) {
  const day = 24 * 60 * 60 * 1000;
  switch (preset) {
    case '7d': return nowMs - 7 * day;
    case '1m': return nowMs - 30 * day;
    case '3m': return nowMs - 90 * day;
    case '6m': return nowMs - 180 * day;
    case '1y': return nowMs - 365 * day;
    case 'all':
    default:
      return null;
  }
}
