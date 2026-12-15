import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeNiceScale,
  filterPointsByRange,
  findNearestPoint,
  getPresetStartMs,
  normalizeUsername,
  parseLeagueflow,
  summarizeSeries,
} from '../src/graphUtils.js';
import { TetrioClient } from '../src/tetrioClient.js';
import { createAppServer } from '../server.js';

test('normalizeUsername validates and normalizes usernames and IDs', () => {
  assert.equal(normalizeUsername('  Osk  '), 'osk');
  assert.equal(normalizeUsername('player_1-a'), 'player_1-a');
  assert.equal(normalizeUsername('62296d5a07acc4e1283167da'), '62296d5a07acc4e1283167da');
  assert.equal(normalizeUsername('ab'), null);
  assert.equal(normalizeUsername('bad name!'), null);
  assert.equal(normalizeUsername('../etc'), null);
});

test('parseLeagueflow parses timestamps, deltas, and outcomes', () => {
  const pts = parseLeagueflow({
    startTime: 1000000,
    points: [
      [0, 1, 15000, 14900],
      [5000, 2, 14850, 15100],
      [12000, 3, 15020, 14800],
      [20000, 6, 15020, 15050],
    ],
  });

  assert.equal(pts.length, 4);
  assert.deepEqual(pts[0], {
    ts: 1000000,
    matchIndex: 1,
    result: 1,
    resultLabel: 'Win',
    tr: 15000,
    opponentTr: 14900,
    delta: null,
  });
  assert.equal(pts[1].ts, 1005000);
  assert.equal(pts[1].delta, -150);
  assert.equal(pts[1].resultLabel, 'Loss');
  assert.equal(pts[2].delta, 170);
  assert.equal(pts[2].resultLabel, 'Win (DQ)');
  assert.equal(pts[3].resultLabel, 'No Contest');

  assert.deepEqual(parseLeagueflow(null), []);
  assert.deepEqual(parseLeagueflow({ startTime: 0, points: [] }), []);
});

test('filterPointsByRange handles strict and boundary-inclusive clipping', () => {
  const pts = [
    { ts: 10, tr: 1000 },
    { ts: 20, tr: 1100 },
    { ts: 30, tr: 1200 },
    { ts: 40, tr: 1300 },
  ];
  const strict = filterPointsByRange(pts, 15, 35, (p) => p.ts, false);
  assert.deepEqual(strict.map((p) => p.ts), [20, 30]);

  const withBounds = filterPointsByRange(pts, 15, 35, (p) => p.ts, true);
  assert.deepEqual(withBounds.map((p) => p.ts), [10, 20, 30, 40]);
});

test('summarizeSeries computes peak, low, net change, and win rate', () => {
  const summary = summarizeSeries([
    { tr: 15000, result: 1 },
    { tr: 15300, result: 1 },
    { tr: 15100, result: 2 },
    { tr: 15100, result: 6 }, // no contest excluded from W/L rate
  ]);
  assert.equal(summary.count, 4);
  assert.equal(summary.peakTr, 15300);
  assert.equal(summary.lowestTr, 15000);
  assert.equal(summary.netChange, 100);
  assert.equal(summary.wins, 2);
  assert.equal(summary.losses, 1);
  assert.ok(Math.abs(summary.winRate - (200 / 3)) < 0.001);

  const empty = summarizeSeries([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.peakTr, null);
});

test('computeNiceScale produces clean bounded ticks', () => {
  const scale = computeNiceScale(18200, 21400, 6, 0, 25000);
  assert.ok(scale.min <= 18200);
  assert.ok(scale.max >= 21400);
  assert.ok(scale.ticks.length >= 3);
  assert.ok(scale.min >= 0 && scale.max <= 25000);

  const flat = computeNiceScale(15000, 15000, 6, 0, 25000);
  assert.ok(flat.min < 15000 && flat.max > 15000);
});

test('findNearestPoint snaps to closest X coordinate', () => {
  const pts = [{ ts: 100 }, { ts: 200 }, { ts: 500 }];
  assert.equal(findNearestPoint(pts, 140, (p) => p.ts).point.ts, 100);
  assert.equal(findNearestPoint(pts, 160, (p) => p.ts).point.ts, 200);
  assert.equal(findNearestPoint(pts, 900, (p) => p.ts).point.ts, 500);
  assert.equal(findNearestPoint([], 100, (p) => p.ts), null);
});

test('getPresetStartMs computes expected offsets', () => {
  const now = 1_700_000_000_000;
  assert.equal(getPresetStartMs('all', now), null);
  assert.equal(getPresetStartMs('7d', now), now - 7 * 86400 * 1000);
});

test('TetrioClient caches responses and handles errors', async () => {
  let calls = 0;
  const mockFetch = async (url) => {
    calls++;
    const future = Date.now() + 60_000;
    if (url.endsWith('/users/missing')) {
      return new Response(JSON.stringify({ success: false, error: { msg: 'No such user!' } }), { status: 200 });
    }
    if (url.endsWith('/users/alice')) {
      return new Response(JSON.stringify({
        success: true,
        data: { _id: '123', username: 'alice', country: 'US' },
        cache: { cached_until: future },
      }), { status: 200 });
    }
    if (url.endsWith('/users/alice/summaries/league')) {
      return new Response(JSON.stringify({
        success: true,
        data: { tr: 18500, rank: 'ss', apm: 72.5, pps: 2.1, vs: 150.2 },
        cache: { cached_until: future },
      }), { status: 200 });
    }
    if (url.endsWith('/labs/leagueflow/alice')) {
      return new Response(JSON.stringify({
        success: true,
        data: { startTime: 1000, points: [[0, 1, 18000, 17900], [500, 1, 18500, 18200]] },
        cache: { cached_until: future },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  };

  const client = new TetrioClient({ fetchImpl: mockFetch, minGapMs: 0 });
  const data1 = await client.getPlayerData('Alice');
  assert.equal(data1.user.username, 'alice');
  assert.equal(data1.league.tr, 18500);
  assert.equal(data1.points.length, 2);
  assert.equal(calls, 3);

  // Second fetch should hit cache with 0 extra HTTP requests
  const data2 = await client.getPlayerData('alice');
  assert.equal(data2.points[1].tr, 18500);
  assert.equal(calls, 3);

  await assert.rejects(() => client.getPlayerData('missing'), (err) => err.status === 404);
  await assert.rejects(() => client.getPlayerData('x'), (err) => err.status === 400);
});

test('HTTP server serves static assets and API routes', async () => {
  const fakeClient = {
    async getPlayerData(username) {
      if (username === 'baduser') {
        const err = new Error('No such user!');
        err.status = 404;
        throw err;
      }
      return { user: { username }, league: { tr: 20000, rank: 'u' }, points: [] };
    },
    async getLeagueRanks() {
      return { data: { u: { tr: 20500 } } };
    },
  };

  const server = createAppServer(fakeClient);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('TETRA LEAGUE TR GRAPH'));

    const sharedRes = await fetch(`${base}/shared/graphUtils.js`);
    assert.equal(sharedRes.status, 200);

    const playerRes = await fetch(`${base}/api/player/turtle`);
    assert.equal(playerRes.status, 200);
    const playerJson = await playerRes.json();
    assert.equal(playerJson.ok, true);
    assert.equal(playerJson.data.user.username, 'turtle');

    const missingRes = await fetch(`${base}/api/player/baduser`);
    assert.equal(missingRes.status, 404);

    const ranksRes = await fetch(`${base}/api/ranks`);
    assert.equal(ranksRes.status, 200);
    const ranksJson = await ranksRes.json();
    assert.equal(ranksJson.data.data.u.tr, 20500);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
