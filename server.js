import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TetrioClient } from './src/tetrioClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const SHARED_GRAPH_UTILS = path.join(__dirname, 'src', 'graphUtils.js');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function serveFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const data = await fs.readFile(filePath);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': data.length,
  });
  res.end(data);
}

export function createAppServer(client = new TetrioClient()) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);

      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }

      if (pathname === '/api/ranks') {
        const ranks = await client.getLeagueRanks();
        sendJson(res, 200, { ok: true, data: ranks });
        return;
      }

      if (pathname.startsWith('/api/player/')) {
        const username = pathname.slice('/api/player/'.length).replace(/\/+$/, '');
        const data = await client.getPlayerData(username);
        sendJson(res, 200, { ok: true, data });
        return;
      }

      if (pathname === '/shared/graphUtils.js') {
        await serveFile(res, SHARED_GRAPH_UTILS);
        return;
      }

      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const resolved = path.resolve(PUBLIC_DIR, relPath);
      if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
        sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return;
      }

      try {
        await serveFile(res, resolved);
      } catch (err) {
        if (err.code === 'ENOENT') {
          sendJson(res, 404, { ok: false, error: 'Not found' });
        } else {
          throw err;
        }
      }
    } catch (err) {
      const status = Number.isInteger(err.status) ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        error: err.message || 'Internal server error',
      });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const server = createAppServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`TETR.IO TR Graph running at http://127.0.0.1:${port}`);
  });
}
