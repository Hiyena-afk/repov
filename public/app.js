import {
  PLAYER_PALETTE,
  RANK_COLORS,
  RANK_ORDER,
  computeNiceScale,
  filterPointsByRange,
  findNearestPoint,
  getPresetStartMs,
  normalizeUsername,
  summarizeSeries,
} from '/shared/graphUtils.js';

const STORAGE_KEY = 'tetrio_tr_graph_players_v1';
const MAX_PLAYERS = 8;

const state = {
  players: [], // { username, user, league, points, color, visible, isYou }
  ranks: null,
  rangePreset: 'all',
  xMode: 'time', // 'time' | 'match'
  showRanks: true,
  showDots: false,
  customZoom: null, // { minX, maxX } or null
  hoveredUsername: null,
  drag: null, // { startPx, currPx }
  pointer: null, // { px, py }
};

const els = {
  form: document.getElementById('add-player-form'),
  input: document.getElementById('username-input'),
  addBtn: document.getElementById('add-btn'),
  shareBtn: document.getElementById('share-btn'),
  clearBtn: document.getElementById('clear-btn'),
  demoBtn: document.getElementById('demo-btn'),
  statusMsg: document.getElementById('status-msg'),
  rangeBtns: Array.from(document.querySelectorAll('.range-btn')),
  resetZoomBtn: document.getElementById('reset-zoom-btn'),
  xModeRadios: Array.from(document.querySelectorAll('input[name="x-mode"]')),
  toggleRanks: document.getElementById('toggle-ranks'),
  toggleDots: document.getElementById('toggle-dots'),
  canvasWrap: document.getElementById('canvas-wrap'),
  canvas: document.getElementById('tr-canvas'),
  emptyOverlay: document.getElementById('empty-overlay'),
  tooltip: document.getElementById('chart-tooltip'),
  tbody: document.getElementById('players-tbody'),
  rangeSummaryLabel: document.getElementById('range-summary-label'),
};

const ctx = els.canvas.getContext('2d');
let chartGeom = null; // cached layout & scale info for pointer hit-testing

function setStatus(text, kind = '') {
  els.statusMsg.textContent = text;
  els.statusMsg.className = 'status-msg' + (kind ? ` ${kind}` : '');
}

function formatTr(val) {
  if (val == null || !Number.isFinite(val)) return '—';
  return Math.round(val).toLocaleString('en-US');
}

function formatDelta(val) {
  if (val == null || !Number.isFinite(val)) return '';
  const rounded = Math.round(val);
  return rounded > 0 ? `+${rounded.toLocaleString('en-US')}` : rounded.toLocaleString('en-US');
}

function formatDateShort(ts, spanMs) {
  const d = new Date(ts);
  if (spanMs <= 3 * 24 * 3600 * 1000) {
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) +
      ' ' + d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  if (spanMs <= 120 * 24 * 3600 * 1000) {
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  return d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
}

function formatDateFull(ts) {
  const d = new Date(ts);
  return d.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function nextPaletteColor() {
  const used = new Set(state.players.map((p) => p.color.toLowerCase()));
  for (const c of PLAYER_PALETTE) {
    if (!used.has(c.toLowerCase())) return c;
  }
  return PLAYER_PALETTE[state.players.length % PLAYER_PALETTE.length];
}

function savePlayerList() {
  try {
    const saved = state.players.map((p) => ({
      username: p.username,
      color: p.color,
      visible: p.visible,
      isYou: p.isYou,
    }));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch {
    // ignore storage failures
  }
}

function loadSavedList() {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get('players');
  if (fromUrl) {
    return fromUrl
      .split(',')
      .map((s) => normalizeUsername(s))
      .filter(Boolean)
      .slice(0, MAX_PLAYERS)
      .map((username, idx) => ({
        username,
        color: PLAYER_PALETTE[idx % PLAYER_PALETTE.length],
        visible: true,
        isYou: idx === 0,
      }));
  }

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((item) => item && normalizeUsername(item.username))
      .slice(0, MAX_PLAYERS);
  } catch {
    return [];
  }
}

function syncUrlQuery() {
  const url = new URL(window.location.href);
  if (state.players.length > 0) {
    url.searchParams.set('players', state.players.map((p) => p.username).join(','));
  } else {
    url.searchParams.delete('players');
  }
  window.history.replaceState({}, '', url);
}

async function fetchRanks() {
  try {
    const res = await fetch('/api/ranks');
    const json = await res.json();
    if (json.ok && json.data?.data) {
      state.ranks = json.data.data;
      drawChart();
    }
  } catch {
    // non-fatal; rank lines simply stay hidden
  }
}

async function fetchPlayer(username) {
  const res = await fetch(`/api/player/${encodeURIComponent(username)}`);
  const json = await res.json();
  if (!res.ok || !json.ok) {
    throw new Error(json.error || `Failed to load ${username}`);
  }
  return json.data;
}

async function addUsernames(rawInput, presetMeta = null) {
  const tokens = rawInput
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  if (tokens.length === 0) return;

  els.addBtn.disabled = true;
  const added = [];
  const errors = [];

  for (const token of tokens) {
    if (state.players.length >= MAX_PLAYERS) {
      errors.push(`Limit of ${MAX_PLAYERS} players reached.`);
      break;
    }
    const normalized = normalizeUsername(token);
    if (!normalized) {
      errors.push(`"${token}" is not a valid TETR.IO username.`);
      continue;
    }
    if (state.players.some((p) => p.username === normalized)) {
      errors.push(`${normalized} is already on the graph.`);
      continue;
    }

    setStatus(`Fetching Tetra League history for ${normalized}...`);
    try {
      const data = await fetchPlayer(normalized);
      const canonical = data.user.username.toLowerCase();
      if (state.players.some((p) => p.username === canonical)) {
        errors.push(`${canonical} is already on the graph.`);
        continue;
      }

      const meta = presetMeta && presetMeta.get(canonical);
      state.players.push({
        username: canonical,
        user: data.user,
        league: data.league,
        points: data.points,
        color: meta?.color || nextPaletteColor(),
        visible: meta?.visible ?? true,
        isYou: meta?.isYou ?? state.players.length === 0,
      });
      added.push(canonical);
    } catch (err) {
      errors.push(`${normalized}: ${err.message}`);
    }
  }

  els.addBtn.disabled = false;
  savePlayerList();
  syncUrlQuery();
  renderAll();

  if (errors.length > 0 && added.length === 0) {
    setStatus(errors.join(' '), 'error');
  } else if (errors.length > 0) {
    setStatus(`Added ${added.join(', ')}. Note: ${errors.join(' ')}`, 'error');
  } else if (added.length > 0) {
    const noHistory = state.players
      .filter((p) => added.includes(p.username) && p.points.length === 0)
      .map((p) => p.username);
    if (noHistory.length > 0) {
      setStatus(
        `Added ${added.join(', ')} (note: ${noHistory.join(', ')} has no recorded Tetra League TR points yet).`,
        'ok'
      );
    } else {
      setStatus(`Loaded ${added.join(', ')}.`, 'ok');
    }
  }
}

function getXAccessor() {
  return state.xMode === 'match' ? (p) => p.matchIndex : (p) => p.ts;
}

function getActiveXBounds() {
  if (state.customZoom) {
    return { minX: state.customZoom.minX, maxX: state.customZoom.maxX };
  }
  if (state.xMode === 'time') {
    const startMs = getPresetStartMs(state.rangePreset);
    return { minX: startMs, maxX: null };
  }
  return { minX: null, maxX: null };
}

function getVisibleSeries() {
  const getX = getXAccessor();
  const { minX, maxX } = getActiveXBounds();
  return state.players
    .filter((p) => p.visible && p.points.length > 0)
    .map((p) => ({
      player: p,
      points: filterPointsByRange(p.points, minX, maxX, getX, true),
      strictPoints: filterPointsByRange(p.points, minX, maxX, getX, false),
    }))
    .filter((s) => s.points.length > 0);
}

function drawChart() {
  const rect = els.canvasWrap.getBoundingClientRect();
  const width = Math.max(300, Math.floor(rect.width));
  const height = Math.max(240, Math.floor(rect.height));
  const dpr = window.devicePixelRatio || 1;

  if (els.canvas.width !== Math.floor(width * dpr) || els.canvas.height !== Math.floor(height * dpr)) {
    els.canvas.width = Math.floor(width * dpr);
    els.canvas.height = Math.floor(height * dpr);
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const seriesList = getVisibleSeries();
  const hasAnyPlayers = state.players.length > 0;
  const hasAnyPoints = seriesList.length > 0;

  els.emptyOverlay.classList.toggle('hidden', hasAnyPoints);
  if (!hasAnyPoints) {
    els.emptyOverlay.textContent = hasAnyPlayers
      ? 'No Tetra League TR points found in the selected range.'
      : 'No players plotted yet. Add your TETR.IO username above to view your TR graph.';
    chartGeom = null;
    hideTooltip();
    return;
  }

  const pad = { top: 18, right: state.showRanks ? 48 : 18, bottom: 34, left: 62 };
  const plotW = Math.max(80, width - pad.left - pad.right);
  const plotH = Math.max(80, height - pad.top - pad.bottom);

  const getX = getXAccessor();
  const { minX: boundMinX, maxX: boundMaxX } = getActiveXBounds();

  let dataMinX = Infinity;
  let dataMaxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const { points } of seriesList) {
    for (const pt of points) {
      const x = getX(pt);
      if (x < dataMinX) dataMinX = x;
      if (x > dataMaxX) dataMaxX = x;
      if (pt.tr < minY) minY = pt.tr;
      if (pt.tr > maxY) maxY = pt.tr;
    }
  }

  let xMin = boundMinX != null ? boundMinX : dataMinX;
  let xMax = boundMaxX != null ? boundMaxX : dataMaxX;
  if (xMin === xMax) {
    xMin -= state.xMode === 'time' ? 3600 * 1000 : 1;
    xMax += state.xMode === 'time' ? 3600 * 1000 : 1;
  }

  const yScale = computeNiceScale(minY, maxY, 6, 0, 25000);
  const toPxX = (x) => pad.left + ((x - xMin) / (xMax - xMin)) * plotW;
  const toPxY = (y) => pad.top + ((yScale.max - y) / (yScale.max - yScale.min)) * plotH;
  const fromPxX = (px) => xMin + ((px - pad.left) / plotW) * (xMax - xMin);

  // Plot frame background
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(pad.left, pad.top, plotW, plotH);

  // Horizontal TR grid lines & labels
  ctx.font = '11px Consolas, "Courier New", monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const tick of yScale.ticks) {
    const py = Math.round(toPxY(tick)) + 0.5;
    ctx.strokeStyle = '#ebebea';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, py);
    ctx.lineTo(pad.left + plotW, py);
    ctx.stroke();

    ctx.fillStyle = '#555550';
    ctx.fillText(tick.toLocaleString('en-US'), pad.left - 7, py);
  }

  // Vertical X grid lines & labels
  const xTicksCount = Math.max(3, Math.min(8, Math.floor(plotW / 115)));
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let i = 0; i <= xTicksCount; i++) {
    const frac = i / xTicksCount;
    const valX = xMin + frac * (xMax - xMin);
    const px = Math.round(pad.left + frac * plotW) + 0.5;

    ctx.strokeStyle = '#f0f0ec';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, pad.top);
    ctx.lineTo(px, pad.top + plotH);
    ctx.stroke();

    const label = state.xMode === 'match'
      ? `#${Math.round(valX)}`
      : formatDateShort(valX, xMax - xMin);
    ctx.fillStyle = '#555550';
    ctx.fillText(label, px, pad.top + plotH + 7);
  }

  // Optional Tetra League Rank cutoff dashed lines
  if (state.showRanks && state.ranks) {
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.font = 'bold 10px Consolas, "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    let lastLabelPy = -100;

    for (const rankKey of RANK_ORDER) {
      const entry = state.ranks[rankKey];
      const rankTr = entry?.tr;
      if (!Number.isFinite(rankTr) || rankTr < yScale.min || rankTr > yScale.max) continue;
      const py = Math.round(toPxY(rankTr)) + 0.5;
      const color = RANK_COLORS[rankKey] || '#888888';

      ctx.strokeStyle = color + '55';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      ctx.stroke();

      if (Math.abs(py - lastLabelPy) >= 13) {
        ctx.fillStyle = color;
        ctx.fillText(rankKey.toUpperCase(), pad.left + plotW + 5, py);
        lastLabelPy = py;
      }
    }
    ctx.restore();
  }

  // Clip lines inside plot box
  ctx.save();
  ctx.beginPath();
  ctx.rect(pad.left, pad.top, plotW, plotH);
  ctx.clip();

  for (const { player, points } of seriesList) {
    const isHighlighted = state.hoveredUsername === player.username;
    const isDimmed = state.hoveredUsername && !isHighlighted;

    ctx.save();
    ctx.strokeStyle = player.color;
    ctx.globalAlpha = isDimmed ? 0.25 : 1;
    ctx.lineWidth = isHighlighted ? 2.8 : (player.isYou ? 2.2 : 1.7);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      const px = toPxX(getX(points[i]));
      const py = toPxY(points[i].tr);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();

    const drawDots = state.showDots || points.length <= 45;
    if (drawDots) {
      ctx.fillStyle = player.color;
      const radius = points.length <= 35 ? 3 : 2.2;
      for (const pt of points) {
        const px = toPxX(getX(pt));
        const py = toPxY(pt.tr);
        ctx.beginPath();
        ctx.arc(px, py, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // Drag-to-zoom selection box
  if (state.drag) {
    const x1 = Math.max(pad.left, Math.min(state.drag.startPx, state.drag.currPx));
    const x2 = Math.min(pad.left + plotW, Math.max(state.drag.startPx, state.drag.currPx));
    ctx.fillStyle = 'rgba(51, 85, 136, 0.14)';
    ctx.fillRect(x1, pad.top, x2 - x1, plotH);
    ctx.strokeStyle = 'rgba(51, 85, 136, 0.7)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x1 + 0.5, pad.top + 0.5, Math.max(0, x2 - x1 - 1), plotH - 1);
  }

  ctx.restore();

  // Plot border
  ctx.strokeStyle = '#9e9e96';
  ctx.lineWidth = 1;
  ctx.strokeRect(pad.left + 0.5, pad.top + 0.5, plotW - 1, plotH - 1);

  // Legend inside top-left of chart when multiple players
  if (seriesList.length > 0) {
    ctx.font = '11px Verdana, Tahoma, Arial, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    let lx = pad.left + 8;
    const ly = pad.top + 12;

    for (const { player } of seriesList) {
      const label = player.isYou ? `${player.username} (you)` : player.username;
      const textW = ctx.measureText(label).width;
      if (lx + textW + 24 > pad.left + plotW) break;

      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.fillRect(lx - 3, ly - 8, textW + 20, 16);

      ctx.fillStyle = player.color;
      ctx.fillRect(lx, ly - 4, 9, 9);

      ctx.fillStyle = '#222222';
      ctx.fillText(label, lx + 13, ly + 0.5);
      lx += textW + 26;
    }
  }

  chartGeom = {
    pad,
    plotW,
    plotH,
    xMin,
    xMax,
    yScale,
    toPxX,
    toPxY,
    fromPxX,
    seriesList,
  };

  if (state.pointer && !state.drag) {
    renderHoverCrosshair();
  }
}

function hideTooltip() {
  els.tooltip.classList.add('hidden');
}

function renderHoverCrosshair() {
  if (!chartGeom || !state.pointer) {
    hideTooltip();
    return;
  }
  const { pad, plotW, plotH, fromPxX, toPxX, toPxY, seriesList } = chartGeom;
  const { px, py } = state.pointer;

  if (px < pad.left || px > pad.left + plotW || py < pad.top || py > pad.top + plotH) {
    hideTooltip();
    return;
  }

  const targetX = fromPxX(px);
  const getX = getXAccessor();
  const snapped = [];

  for (const { player, points } of seriesList) {
    const match = findNearestPoint(points, targetX, getX);
    if (match) {
      snapped.push({ player, pt: match.point, ptPxX: toPxX(getX(match.point)), ptPxY: toPxY(match.point.tr) });
    }
  }

  if (snapped.length === 0) {
    hideTooltip();
    return;
  }

  // Draw crosshair line & snapped dots directly on top of chart
  ctx.save();
  ctx.strokeStyle = '#777770';
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  const lineX = Math.round(px) + 0.5;
  ctx.beginPath();
  ctx.moveTo(lineX, pad.top);
  ctx.lineTo(lineX, pad.top + plotH);
  ctx.stroke();
  ctx.restore();

  for (const item of snapped) {
    if (item.ptPxX < pad.left || item.ptPxX > pad.left + plotW) continue;
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = item.player.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(item.ptPxX, item.ptPxY, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // Sort tooltip rows by TR descending
  snapped.sort((a, b) => b.pt.tr - a.pt.tr);

  const headText = state.xMode === 'match'
    ? `Near Match #${Math.round(targetX)}`
    : formatDateFull(targetX);

  let html = `<div class="tt-head">${escapeHtml(headText)}</div>`;
  for (const { player, pt } of snapped) {
    const deltaStr = pt.delta != null ? ` (${formatDelta(pt.delta)})` : '';
    const oppStr = pt.opponentTr != null ? ` vs ${formatTr(pt.opponentTr)}` : '';
    const datePart = state.xMode === 'match' ? ` · ${formatDateShort(pt.ts, 9999999999)}` : '';
    html += `
      <div class="tt-row">
        <span class="tt-player">
          <span class="tt-swatch" style="background:${escapeHtml(player.color)}"></span>
          ${escapeHtml(player.username)}
        </span>
        <span class="tt-val">${formatTr(pt.tr)} TR</span>
      </div>
      <div class="tt-sub">
        #${pt.matchIndex} · ${escapeHtml(pt.resultLabel)}${escapeHtml(deltaStr)}${escapeHtml(oppStr)}${escapeHtml(datePart)}
      </div>
    `;
  }

  els.tooltip.innerHTML = html;
  els.tooltip.classList.remove('hidden');

  const ttRect = els.tooltip.getBoundingClientRect();
  const wrapW = els.canvasWrap.clientWidth;
  const wrapH = els.canvasWrap.clientHeight;
  let left = px + 14;
  if (left + ttRect.width > wrapW - 6) {
    left = px - ttRect.width - 14;
  }
  left = Math.max(6, left);
  let top = Math.max(6, Math.min(wrapH - ttRect.height - 6, py - 18));

  els.tooltip.style.left = `${left}px`;
  els.tooltip.style.top = `${top}px`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderTable() {
  const presetLabels = {
    all: 'All Time',
    '1y': 'Past 1 Year',
    '6m': 'Past 6 Months',
    '3m': 'Past 3 Months',
    '1m': 'Past 1 Month',
    '7d': 'Past 7 Days',
  };
  els.rangeSummaryLabel.textContent = state.customZoom
    ? '(Custom Zoom)'
    : `(${presetLabels[state.rangePreset] || 'All Time'})`;

  if (state.players.length === 0) {
    els.tbody.innerHTML = '<tr class="empty-row"><td colspan="12">No players added.</td></tr>';
    return;
  }

  const getX = getXAccessor();
  const { minX, maxX } = getActiveXBounds();

  els.tbody.innerHTML = '';
  for (const player of state.players) {
    const tr = document.createElement('tr');
    if (!player.visible) tr.classList.add('is-hidden-player');
    tr.dataset.username = player.username;

    const inRange = filterPointsByRange(player.points, minX, maxX, getX, false);
    const stats = summarizeSeries(inRange);
    const rank = (player.league?.rank || 'z').toLowerCase();
    const rankColor = RANK_COLORS[rank] || '#777777';
    const currentTr = player.league?.tr ?? stats.lastTr;

    const netClass = stats.netChange > 0 ? 'pos' : stats.netChange < 0 ? 'neg' : '';
    const netText = stats.netChange == null ? '—' : formatDelta(stats.netChange);
    const wrText = stats.winRate == null ? '—' : `${stats.winRate.toFixed(1)}%`;
    const wlText = stats.count > 0 ? `${stats.wins}-${stats.losses} (${wrText})` : '—';

    const apm = player.league?.apm != null ? player.league.apm.toFixed(1) : '—';
    const pps = player.league?.pps != null ? player.league.pps.toFixed(2) : '—';
    const vs = player.league?.vs != null ? player.league.vs.toFixed(1) : '—';

    tr.innerHTML = `
      <td><input type="checkbox" class="vis-check" ${player.visible ? 'checked' : ''} aria-label="Show ${escapeHtml(player.username)}"></td>
      <td><input type="color" class="color-picker" value="${escapeHtml(player.color)}" aria-label="Line color for ${escapeHtml(player.username)}"></td>
      <td>
        <a class="player-link" href="https://ch.tetr.io/u/${encodeURIComponent(player.username)}" target="_blank" rel="noopener noreferrer">${escapeHtml(player.username)}</a>
        <button type="button" class="you-tag ${player.isYou ? '' : 'muted'}" title="Toggle 'You' highlight">${player.isYou ? 'YOU' : 'set you'}</button>
      </td>
      <td><span class="rank-pill" style="background:${escapeHtml(rankColor)}">${escapeHtml(rank)}</span></td>
      <td class="num">${formatTr(currentTr)}</td>
      <td class="num">${formatTr(stats.peakTr)}</td>
      <td class="num">${formatTr(stats.lowestTr)}</td>
      <td class="num ${netClass}">${netText}</td>
      <td class="num">${stats.count.toLocaleString('en-US')}</td>
      <td class="num">${wlText}</td>
      <td class="num">${apm} / ${pps} / ${vs}</td>
      <td><button type="button" class="btn btn-sm remove-btn">Remove</button></td>
    `;

    tr.querySelector('.vis-check').addEventListener('change', (e) => {
      player.visible = e.target.checked;
      savePlayerList();
      renderAll();
    });

    tr.querySelector('.color-picker').addEventListener('input', (e) => {
      player.color = e.target.value;
      savePlayerList();
      drawChart();
    });

    tr.querySelector('.you-tag').addEventListener('click', () => {
      const nextVal = !player.isYou;
      for (const p of state.players) p.isYou = false;
      player.isYou = nextVal;
      savePlayerList();
      renderAll();
    });

    tr.querySelector('.remove-btn').addEventListener('click', () => {
      state.players = state.players.filter((p) => p.username !== player.username);
      if (state.hoveredUsername === player.username) state.hoveredUsername = null;
      savePlayerList();
      syncUrlQuery();
      renderAll();
      setStatus(`Removed ${player.username}.`);
    });

    tr.addEventListener('mouseenter', () => {
      state.hoveredUsername = player.username;
      drawChart();
    });

    tr.addEventListener('mouseleave', () => {
      if (state.hoveredUsername === player.username) {
        state.hoveredUsername = null;
        drawChart();
      }
    });

    els.tbody.appendChild(tr);
  }
}

function updateToolbarControls() {
  for (const btn of els.rangeBtns) {
    const isMatchMode = state.xMode === 'match';
    btn.disabled = isMatchMode;
    btn.classList.toggle('active', !isMatchMode && !state.customZoom && btn.dataset.range === state.rangePreset);
  }
  els.resetZoomBtn.classList.toggle('hidden', !state.customZoom);
}

function renderAll() {
  updateToolbarControls();
  renderTable();
  drawChart();
}

// Event bindings
els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const val = els.input.value.trim();
  if (!val) return;
  els.input.value = '';
  await addUsernames(val);
});

els.demoBtn.addEventListener('click', async () => {
  state.players = [];
  await addUsernames('turtle, vexsery');
});

els.clearBtn.addEventListener('click', () => {
  state.players = [];
  state.customZoom = null;
  state.hoveredUsername = null;
  savePlayerList();
  syncUrlQuery();
  renderAll();
  setStatus('Cleared all players.');
});

els.shareBtn.addEventListener('click', async () => {
  syncUrlQuery();
  try {
    await navigator.clipboard.writeText(window.location.href);
    setStatus('Copied comparison URL to clipboard.', 'ok');
  } catch {
    setStatus(`Share URL: ${window.location.href}`);
  }
});

for (const btn of els.rangeBtns) {
  btn.addEventListener('click', () => {
    state.rangePreset = btn.dataset.range;
    state.customZoom = null;
    state.pointer = null;
    renderAll();
  });
}

els.resetZoomBtn.addEventListener('click', () => {
  state.customZoom = null;
  state.pointer = null;
  renderAll();
});

for (const radio of els.xModeRadios) {
  radio.addEventListener('change', (e) => {
    state.xMode = e.target.value;
    state.customZoom = null;
    state.pointer = null;
    renderAll();
  });
}

els.toggleRanks.addEventListener('change', (e) => {
  state.showRanks = e.target.checked;
  drawChart();
});

els.toggleDots.addEventListener('change', (e) => {
  state.showDots = e.target.checked;
  drawChart();
});

// Canvas mouse interactions: hover crosshair + drag-to-zoom + double-click reset
els.canvas.addEventListener('mousedown', (e) => {
  if (!chartGeom || e.button !== 0) return;
  const rect = els.canvas.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const { pad, plotW } = chartGeom;
  if (px >= pad.left && px <= pad.left + plotW) {
    state.drag = { startPx: px, currPx: px };
    hideTooltip();
    drawChart();
  }
});

window.addEventListener('mousemove', (e) => {
  const rect = els.canvas.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const py = e.clientY - rect.top;

  if (state.drag) {
    state.drag.currPx = px;
    drawChart();
    return;
  }

  if (px >= 0 && px <= rect.width && py >= 0 && py <= rect.height) {
    state.pointer = { px, py };
    drawChart();
  }
});

window.addEventListener('mouseup', () => {
  if (!state.drag || !chartGeom) return;
  const { startPx, currPx } = state.drag;
  const { pad, plotW, fromPxX } = chartGeom;
  state.drag = null;

  const clampedA = Math.max(pad.left, Math.min(pad.left + plotW, Math.min(startPx, currPx)));
  const clampedB = Math.max(pad.left, Math.min(pad.left + plotW, Math.max(startPx, currPx)));

  if (clampedB - clampedA >= 14) {
    state.customZoom = {
      minX: fromPxX(clampedA),
      maxX: fromPxX(clampedB),
    };
    renderAll();
  } else {
    drawChart();
  }
});

els.canvas.addEventListener('mouseleave', () => {
  if (!state.drag) {
    state.pointer = null;
    drawChart();
  }
});

els.canvas.addEventListener('dblclick', () => {
  if (state.customZoom) {
    state.customZoom = null;
    renderAll();
  }
});

window.addEventListener('resize', () => {
  drawChart();
});

// Initial boot
(async function init() {
  renderAll();
  fetchRanks();

  const saved = loadSavedList();
  if (saved.length > 0) {
    const metaMap = new Map(saved.map((item) => [normalizeUsername(item.username), item]));
    await addUsernames(saved.map((item) => item.username).join(','), metaMap);
  }
})();
