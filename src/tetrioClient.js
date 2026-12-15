import crypto from 'node:crypto';
import { normalizeUsername, parseLeagueflow } from './graphUtils.js';

const TETRIO_API_BASE = 'https://ch.tetr.io/api';
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MIN_REQUEST_GAP_MS = 180;

/**
 * Client for the public TETR.IO Tetra Channel API with response caching,
 * in-flight request deduplication, and polite request pacing.
 */
export class TetrioClient {
  /**
   * @param {object} [options]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {number} [options.minGapMs]
   * @param {string} [options.userAgent]
   */
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.minGapMs = options.minGapMs ?? MIN_REQUEST_GAP_MS;
    this.userAgent = options.userAgent || 'tetrio-tr-graph/1.0 (+local-tool)';
    this.sessionId = `trgraph-${crypto.randomUUID()}`;
    this.cache = new Map();
    this.inFlight = new Map();
    this.queueTail = Promise.resolve();
    this.lastRequestAt = 0;
  }

  /**
   * Schedules an upstream fetch with minimum spacing so rapid bursts stay polite.
   * @param {string} path
   */
  async _fetchJson(path) {
    const now = Date.now();
    const cached = this.cache.get(path);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    if (this.inFlight.has(path)) {
      return this.inFlight.get(path);
    }

    const run = (async () => {
      const ticket = this.queueTail.then(async () => {
        const waitMs = this.lastRequestAt + this.minGapMs - Date.now();
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        this.lastRequestAt = Date.now();
      });
      this.queueTail = ticket.catch(() => {});
      await ticket;

      const url = `${TETRIO_API_BASE}${path}`;
      const res = await this.fetchImpl(url, {
        headers: {
          'User-Agent': this.userAgent,
          'X-Session-ID': this.sessionId,
          Accept: 'application/json',
        },
      });

      if (!res.ok) {
        const err = new Error(`TETR.IO API returned HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }

      const json = await res.json();
      const cachedUntil = Number(json?.cache?.cached_until);
      const expiresAt = Number.isFinite(cachedUntil) && cachedUntil > Date.now()
        ? cachedUntil
        : Date.now() + DEFAULT_TTL_MS;

      if (json?.success) {
        this.cache.set(path, { value: json, expiresAt });
      }
      return json;
    })();

    this.inFlight.set(path, run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(path);
    }
  }

  /**
   * Fetches user profile, Tetra League summary, and full leagueflow TR history.
   * @param {string} rawUsername
   */
  async getPlayerData(rawUsername) {
    const id = normalizeUsername(rawUsername);
    if (!id) {
      const err = new Error('Username must be 3–16 characters (letters, numbers, _ or -).');
      err.status = 400;
      throw err;
    }

    const encoded = encodeURIComponent(id);
    const [userRes, leagueRes, flowRes] = await Promise.all([
      this._fetchJson(`/users/${encoded}`),
      this._fetchJson(`/users/${encoded}/summaries/league`),
      this._fetchJson(`/labs/leagueflow/${encoded}`),
    ]);

    if (!userRes?.success) {
      const msg = userRes?.error?.msg || `Player "${id}" was not found.`;
      const err = new Error(msg);
      err.status = 404;
      throw err;
    }

    const userData = userRes.data;
    const leagueData = leagueRes?.success ? leagueRes.data : null;
    const flowData = flowRes?.success ? flowRes.data : null;
    const points = parseLeagueflow(flowData);

    return {
      user: {
        id: userData._id,
        username: userData.username,
        country: userData.country || null,
        avatarRevision: userData.avatar_revision ?? null,
        supporter: Boolean(userData.supporter),
        createdAt: userData.ts || null,
      },
      league: leagueData
        ? {
            tr: leagueData.tr,
            glicko: leagueData.glicko,
            rd: leagueData.rd,
            rank: leagueData.rank,
            bestrank: leagueData.bestrank,
            apm: leagueData.apm,
            pps: leagueData.pps,
            vs: leagueData.vs,
            gamesplayed: leagueData.gamesplayed,
            gameswon: leagueData.gameswon,
            standing: leagueData.standing,
            standingLocal: leagueData.standing_local,
            percentile: leagueData.percentile,
            decaying: Boolean(leagueData.decaying),
          }
        : null,
      points,
      fetchedAt: Date.now(),
    };
  }

  /**
   * Fetches current global Tetra League rank cutoffs.
   */
  async getLeagueRanks() {
    const res = await this._fetchJson('/labs/league_ranks');
    if (!res?.success || !res?.data?.data) {
      const err = new Error('Unable to load Tetra League rank thresholds.');
      err.status = 502;
      throw err;
    }
    return res.data;
  }
}
