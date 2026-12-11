import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyCommand, authorize, createRoom, RequestError, snapshot } from './lib/combat.mjs';

const publicDir = fileURLToPath(new URL('./public', import.meta.url));
const dataDir = process.env.DATA_DIR
  ? resolve(process.env.DATA_DIR)
  : fileURLToPath(new URL('./data', import.meta.url));
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const bodyLimit = 8192;
const listeners = new Map();
const recentCreations = [];
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

mkdirSync(dataDir, { recursive: true, mode: 0o700 });

function roomFile(roomId) {
  return resolve(dataDir, `${roomId}.json`);
}

function loadRoom(roomId) {
  try {
    return JSON.parse(readFileSync(roomFile(roomId), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new RequestError(404, 'Karşılaşma bulunamadı.');
    throw error;
  }
}

function saveRoom(room) {
  const destination = roomFile(room.roomId);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(room), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function tokenFrom(request) {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '');
  if (!match) throw new RequestError(401, 'Bu karşılaşmaya kendi bağlantınla gir.');
  return match[1];
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, 'JSON biçiminde bir istek gönder.');
  }
  if (Number(request.headers['content-length']) > bodyLimit) {
    request.resume();
    throw new RequestError(413, 'İstek çok büyük.');
  }

  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > bodyLimit) {
      request.resume();
      throw new RequestError(413, 'İstek çok büyük.');
    }
    chunks.push(chunk);
  }

  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'İstek okunamadı.');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RequestError(400, 'İstek bir JSON nesnesi olmalı.');
  }
  return input;
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

function sendSnapshot(listener, room) {
  const { response } = listener;
  if (response.writableEnded || response.destroyed) return;
  const state = snapshot(room, listener.access);
  if (!state) {
    response.end();
    return;
  }
  if (state.revision === listener.revision) return;
  if (response.writableLength > 512 * 1024) {
    response.destroy();
    return;
  }
  listener.revision = state.revision;
  response.write(`data: ${JSON.stringify(state)}\n\n`);
}

function openEvents(response, room, access) {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const members = listeners.get(room.roomId) ?? new Set();
  const listener = { access, response, revision: -1 };
  members.add(listener);
  listeners.set(room.roomId, members);
  response.on('close', () => {
    members.delete(listener);
    if (!members.size) listeners.delete(room.roomId);
  });
  sendSnapshot(listener, room);
}

const heartbeats = setInterval(() => {
  for (const members of listeners.values()) {
    for (const { response } of members) {
      if (response.writableEnded || response.destroyed) continue;
      if (response.writableLength > 512 * 1024) response.destroy();
      else response.write(': ping\n\n');
    }
  }
}, 15000);
heartbeats.unref();

function servePublic(request, response, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    throw new RequestError(405, 'Bu istek yöntemi desteklenmiyor.');
  }

  const file = resolve(publicDir, pathname === '/' ? 'index.html' : `.${pathname}`);
  const mimeType = mimeTypes[extname(file).toLowerCase()];
  if (!file.startsWith(`${publicDir}${sep}`) || !mimeType) {
    throw new RequestError(404, 'Sayfa bulunamadı.');
  }

  try {
    const content = readFileSync(file);
    response.writeHead(200, {
      'Content-Type': mimeType,
      'Content-Length': content.length,
      'Cache-Control': 'no-cache',
    });
    response.end(request.method === 'HEAD' ? undefined : content);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR') {
      throw new RequestError(404, 'Sayfa bulunamadı.');
    }
    throw error;
  }
}

async function route(request, response) {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const method = request.method;
  if (pathname === '/api/health' && (method === 'GET' || method === 'HEAD')) {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (pathname === '/api/rooms' && method === 'POST') {
    const input = await readJson(request);
    const now = Date.now();
    while (recentCreations[0] <= now - 60_000) recentCreations.shift();
    if (recentCreations.length >= 30) {
      throw new RequestError(429, 'Çok sayıda karşılaşma açıldı. Bir dakika sonra yeniden dene.');
    }
    const { room, token } = createRoom(input);
    saveRoom(room);
    recentCreations.push(now);
    sendJson(response, 201, { roomId: room.roomId, token, state: snapshot(room, { role: 'dm' }) });
    return;
  }

  const match = /^\/api\/rooms\/([A-Za-z0-9_-]{16})(?:\/(events|commands))?$/.exec(pathname);
  if (!match) {
    if (pathname.startsWith('/api/')) throw new RequestError(404, 'İşlem bulunamadı.');
    servePublic(request, response, pathname);
    return;
  }

  const [, roomId, endpoint] = match;
  const token = tokenFrom(request);
  if (method === 'POST' && endpoint === 'commands') {
    const input = await readJson(request);
    // Commit synchronously after reading the body so concurrent requests cannot overwrite each other.
    const room = loadRoom(roomId);
    const access = authorize(room, token);
    applyCommand(room, access, input);
    saveRoom(room);
    for (const listener of listeners.get(roomId) ?? []) sendSnapshot(listener, room);
    sendJson(response, 200, snapshot(room, access));
    return;
  }

  const room = loadRoom(roomId);
  const access = authorize(room, token);
  if (method === 'GET' && endpoint === 'events') {
    openEvents(response, room, access);
  } else if (method === 'GET' && endpoint === undefined) {
    sendJson(response, 200, snapshot(room, access));
  } else {
    throw new RequestError(405, 'Bu istek yöntemi desteklenmiyor.');
  }
}

const server = createServer({ headersTimeout: 15000, requestTimeout: 30000 }, (request, response) => {
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');

  route(request, response).catch((error) => {
    if (error instanceof RequestError) {
      sendJson(response, error.status, { error: error.message });
    } else {
      console.error(error);
      if (!response.headersSent) sendJson(response, 500, { error: 'İşlem tamamlanamadı.' });
      else response.destroy();
    }
  });
});

function stop() {
  for (const members of listeners.values()) {
    for (const { response } of members) response.end();
  }
  server.close();
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
server.listen(port, host, () => {
  console.log(`Carousel http://${host}:${server.address().port}`);
});
