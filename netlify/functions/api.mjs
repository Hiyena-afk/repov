import fs from 'node:fs/promises';
import path from 'node:path';
import { TetrioClient } from '../../src/tetrioClient.js';

const client = new TetrioClient();

function jsonResponse(statusCode, payload) {
  return new Response(JSON.stringify(payload), {
    status: statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export default async (req) => {
  try {
    const url = new URL(req.url);
    const pathname = decodeURIComponent(url.pathname)
      .replace(/^\/\.netlify\/functions\/api/, '')
      .replace(/^\/api/, '');

    if (pathname === '/ranks') {
      const ranks = await client.getLeagueRanks();
      return jsonResponse(200, { ok: true, data: ranks });
    }

    if (pathname.startsWith('/player/')) {
      const username = pathname.slice('/player/'.length).replace(/\/+$/, '');
      const data = await client.getPlayerData(username);
      return jsonResponse(200, { ok: true, data });
    }

    if (pathname === '/shared/graphUtils.js') {
      const filePath = path.resolve(process.cwd(), 'src', 'graphUtils.js');
      const code = await fs.readFile(filePath, 'utf8');
      return new Response(code, {
        status: 200,
        headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
      });
    }

    return jsonResponse(404, { ok: false, error: 'Not found' });
  } catch (err) {
    const status = Number.isInteger(err.status) ? err.status : 500;
    return jsonResponse(status, {
      ok: false,
      error: err.message || 'Internal server error',
    });
  }
};
