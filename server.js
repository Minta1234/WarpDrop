'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const CIRCLECODE_DIR = path.join(__dirname, 'node_modules', '@axphia', 'circlecode');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2'
};

// Room storage: roomId -> Map<peerId, Peer>
const rooms = new Map();
const MAX_PEERS_PER_ROOM = 6;
const ROOM_ID_RE = /^[A-Z2-9]{4,12}$/;

function getLocalIPv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push({ name, address: iface.address });
      }
    }
  }
  return addresses;
}

function sendJson(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function getSafeFilePath(baseDir, requestPath) {
  const decoded = decodeURIComponent(requestPath.split('?')[0]);
  const normalized = path.normalize(decoded).replace(/^(\.\.(\/|\\|$))+/, '');
  const resolved = path.resolve(baseDir, '.' + path.sep + normalized);
  if (!resolved.startsWith(path.resolve(baseDir) + path.sep) && resolved !== path.resolve(baseDir)) {
    return null;
  }
  return resolved;
}

function serveFile(res, filePath, cacheControl = 'no-cache') {
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) }));
    return;
  }

  if (pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      mode: 'local',
      port: PORT,
      localIps: getLocalIPv4Addresses(),
      rooms: rooms.size
    }));
    return;
  }

  // Serve CircleCode directly from node_modules
  if (pathname.startsWith('/vendor/circlecode/')) {
    const rel = pathname.slice('/vendor/circlecode/'.length);
    const filePath = getSafeFilePath(CIRCLECODE_DIR, rel);
    if (!filePath) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    serveFile(res, filePath, 'public, max-age=86400');
    return;
  }

  // SPA fallback for /join/<ROOM>
  if (pathname.startsWith('/join/')) {
    serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
    return;
  }

  // Static files in /public
  const relPath = pathname === '/' ? 'index.html' : pathname.slice(1);
  const targetPath = getSafeFilePath(PUBLIC_DIR, relPath);
  if (!targetPath) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(targetPath, (err, stats) => {
    if (!err && stats.isFile()) {
      const ext = path.extname(targetPath).toLowerCase();
      const isStaticAsset = ['.png', '.svg', '.ico', '.woff2', '.webp'].includes(ext);
      serveFile(res, targetPath, isStaticAsset ? 'public, max-age=3600' : 'no-cache');
      return;
    }
    // Fallback to index.html for extension-less SPA routes
    if (!path.extname(relPath)) {
      serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });
});

// WebSocket signaling + binary relay server
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 32 * 1024 * 1024 // 32 MB max frame for fast binary relay chunks
});

// Prevent unhandled 'error' events when underlying HTTP server hits EADDRINUSE
wss.on('error', () => {});

function removePeer(peer) {
  if (!peer.roomId) return;
  const room = rooms.get(peer.roomId);
  if (!room) return;
  room.delete(peer.id);
  for (const other of room.values()) {
    sendJson(other.ws, { type: 'peer-left', peerId: peer.id });
  }
  if (room.size === 0) {
    rooms.delete(peer.roomId);
  }
  peer.roomId = null;
}

function serializePeer(peer) {
  return {
    id: peer.id,
    name: peer.name,
    deviceType: peer.deviceType,
    joinedAt: peer.joinedAt
  };
}

wss.on('connection', (ws) => {
  const peer = {
    id: crypto.randomBytes(6).toString('hex'),
    roomId: null,
    name: 'Device',
    deviceType: 'desktop',
    joinedAt: Date.now(),
    isAlive: true,
    ws
  };

  ws.on('pong', () => {
    peer.isAlive = true;
  });

  ws.on('message', (data, isBinary) => {
    // Binary frame relay: [2-byte BE headerLen][UTF-8 JSON header][raw chunk bytes]
    if (isBinary) {
      if (!peer.roomId) return;
      const room = rooms.get(peer.roomId);
      if (!room) return;

      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length < 2) return;
      const headerLen = buf.readUInt16BE(0);
      if (buf.length < 2 + headerLen) return;

      let header;
      try {
        header = JSON.parse(buf.subarray(2, 2 + headerLen).toString('utf8'));
      } catch {
        return;
      }

      const target = header && header.to ? room.get(header.to) : null;
      if (!target || target.ws.readyState !== WebSocket.OPEN) return;

      // Stamp sender id so receiver knows who sent the chunk
      const outHeader = Buffer.from(JSON.stringify({ ...header, from: peer.id }), 'utf8');
      const outLen = Buffer.allocUnsafe(2);
      outLen.writeUInt16BE(outHeader.length, 0);
      const payload = buf.subarray(2 + headerLen);
      target.ws.send(Buffer.concat([outLen, outHeader, payload]), { binary: true });
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }

    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'ping':
        sendJson(ws, { type: 'pong', ts: Date.now() });
        break;

      case 'join': {
        const rawRoom = String(msg.room || '').toUpperCase().replace(/[^A-Z2-9]/g, '');
        if (!ROOM_ID_RE.test(rawRoom)) {
          sendJson(ws, { type: 'error', message: 'Invalid room code' });
          return;
        }

        // Leave previous room if any
        if (peer.roomId && peer.roomId !== rawRoom) {
          removePeer(peer);
        }

        let room = rooms.get(rawRoom);
        if (!room) {
          room = new Map();
          rooms.set(rawRoom, room);
        }

        if (!room.has(peer.id) && room.size >= MAX_PEERS_PER_ROOM) {
          sendJson(ws, { type: 'error', message: 'Room is full' });
          return;
        }

        peer.roomId = rawRoom;
        peer.name = String(msg.deviceName || 'Device').slice(0, 40);
        peer.deviceType = msg.deviceType === 'mobile' ? 'mobile' : 'desktop';
        peer.joinedAt = Date.now();

        const existingPeers = Array.from(room.values())
          .filter((p) => p.id !== peer.id)
          .map(serializePeer);

        room.set(peer.id, peer);

        sendJson(ws, {
          type: 'joined',
          room: rawRoom,
          peerId: peer.id,
          peers: existingPeers
        });

        for (const other of room.values()) {
          if (other.id !== peer.id) {
            sendJson(other.ws, {
              type: 'peer-joined',
              peer: serializePeer(peer)
            });
          }
        }
        break;
      }

      case 'signal': {
        if (!peer.roomId || !msg.target) return;
        const room = rooms.get(peer.roomId);
        const target = room && room.get(msg.target);
        if (!target) return;
        sendJson(target.ws, {
          type: 'signal',
          from: peer.id,
          data: msg.data
        });
        break;
      }

      case 'relay-msg': {
        if (!peer.roomId || !msg.target) return;
        const room = rooms.get(peer.roomId);
        const target = room && room.get(msg.target);
        if (!target) return;
        sendJson(target.ws, {
          type: 'relay-msg',
          from: peer.id,
          data: msg.data
        });
        break;
      }

      case 'leave':
        removePeer(peer);
        break;
    }
  });

  ws.on('close', () => removePeer(peer));
  ws.on('error', () => removePeer(peer));
});

// Keepalive sweep every 30s
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws._warpAlive === false) {
      ws.terminate();
      continue;
    }
    ws._warpAlive = false;
    ws.ping();
  }
}, 30000);

wss.on('connection', (ws) => {
  ws._warpAlive = true;
  ws.on('pong', () => {
    ws._warpAlive = true;
  });
});

wss.on('close', () => clearInterval(heartbeat));

function startServer(port = PORT, host = HOST) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const ips = getLocalIPv4Addresses();
      console.log(`\n  WarpDrop server ready!`);
      console.log(`  Local:   http://localhost:${actualPort}`);
      for (const item of ips) {
        console.log(`  Network: http://${item.address}:${actualPort}  (${item.name})`);
      }
      console.log('');
      resolve({ server, wss, port: actualPort, localIps: ips });
    });
  });
}

function stopServer() {
  return new Promise((resolve) => {
    clearInterval(heartbeat);
    try {
      for (const client of wss.clients) {
        try { client.terminate(); } catch {}
      }
      wss.close();
    } catch {}
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    // Force exit fallback after 1.5s so app never hangs on quit
    setTimeout(resolve, 1500);
  });
}

module.exports = { startServer, stopServer };

if (require.main === module) {
  startServer(PORT, HOST).catch((err) => {
    console.error('Failed to start WarpDrop server:', err);
    process.exit(1);
  });
}
