'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const DEFAULT_HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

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

const MAX_PEERS_PER_ROOM = 6;
const ROOM_ID_RE = /^[A-Z2-9]{4,12}$/;

// Active server instance state (freshly created on every startServer call)
let activeServer = null;
let activeWss = null;
let activeHeartbeat = null;
let activeRooms = new Map();

function getIpPriority(item) {
  const ip = item.address;
  const name = String(item.name || '').toLowerCase();
  const isVirtualName = /tailscale|zerotier|virtualbox|vbox|vmware|hyper-v|vethernet|wsl|docker|loopback|tap|tun/.test(name);
  const isVirtualIp = ip.startsWith('192.168.56.') || ip.startsWith('100.');
  const isPrivate172 = /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip);
  const isStandardLan = (ip.startsWith('192.168.') && !ip.startsWith('192.168.56.')) || ip.startsWith('10.') || isPrivate172;

  if (isStandardLan && !isVirtualName) return 0;
  if (isVirtualIp || isVirtualName) return 1;
  return 2;
}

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
  addresses.sort((a, b) => getIpPriority(a) - getIpPriority(b));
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

function serializePeer(peer) {
  return {
    id: peer.id,
    name: peer.name,
    deviceType: peer.deviceType,
    joinedAt: peer.joinedAt
  };
}

function createServerBundle() {
  const rooms = new Map();
  const roomHosts = new Map();
  const roomBans = new Map();

  function closeKickedWsLater(ws) {
    setTimeout(() => {
      try {
        ws.close(4001, 'Kicked');
      } catch {}
    }, 80);
  }

  function extractClientIp(req) {
    const cf = req && req.headers && req.headers['cf-connecting-ip'];
    if (cf) return String(cf).trim();
    const xff = req && req.headers && req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
    return (req && req.socket && req.socket.remoteAddress) || '';
  }

  function pickNextHost(room) {
    let best = null;
    for (const candidate of room.values()) {
      if (!best || candidate.joinedAt < best.joinedAt) {
        best = candidate;
      }
    }
    return best ? best.id : null;
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // Allow CORS for /api/* so mobile apps can inspect /api/health or /api/info
    if (pathname.startsWith('/api/')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }

    if (pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) }));
      return;
    }

    if (pathname === '/api/info') {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : DEFAULT_PORT;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        mode: 'local',
        port: actualPort,
        localIps: getLocalIPv4Addresses(),
        rooms: rooms.size
      }));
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
        const isStaticAsset = ['.png', '.svg', '.ico', '.woff2', '.webp', '.wasm'].includes(ext);
        serveFile(res, targetPath, isStaticAsset ? 'public, max-age=3600' : 'no-cache');
        return;
      }
      if (!path.extname(relPath)) {
        serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    });
  });

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 32 * 1024 * 1024
  });

  // Prevent unhandled 'error' events when underlying HTTP server hits EADDRINUSE
  wss.on('error', () => {});

  function removePeer(peer, kicked = false) {
    if (!peer.roomId) return;
    const roomId = peer.roomId;
    const room = rooms.get(roomId);
    if (!room) {
      peer.roomId = null;
      return;
    }
    room.delete(peer.id);
    let hostId = null;
    if (room.size === 0) {
      rooms.delete(roomId);
      roomHosts.delete(roomId);
      roomBans.delete(roomId);
    } else {
      hostId = roomHosts.get(roomId) || null;
      if (!hostId || hostId === peer.id || !room.has(hostId)) {
        hostId = pickNextHost(room);
        roomHosts.set(roomId, hostId);
      }
    }
    const payload = { type: 'peer-left', peerId: peer.id, hostId };
    if (kicked) payload.kicked = true;
    for (const other of room.values()) {
      sendJson(other.ws, payload);
    }
    peer.roomId = null;
  }

  wss.on('connection', (ws, req) => {
    ws._warpAlive = true;
    ws.on('pong', () => {
      ws._warpAlive = true;
    });

    const peer = {
      id: crypto.randomBytes(6).toString('hex'),
      roomId: null,
      name: 'Device',
      deviceType: 'desktop',
      clientId: '',
      clientIp: extractClientIp(req),
      userAgent: (req && req.headers && String(req.headers['user-agent'] || '')) || '',
      fingerprint: '',
      joinedAt: Date.now(),
      ws
    };

    ws.on('message', (data, isBinary) => {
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

          if (peer.roomId && peer.roomId !== rawRoom) {
            removePeer(peer);
          }

          const cleanName = String(msg.deviceName || 'Device').trim().slice(0, 40) || 'Device';
          const cleanType = msg.deviceType === 'mobile' ? 'mobile' : 'desktop';
          const cleanClientId = String(msg.clientId || '').trim().slice(0, 64);
          const fingerprint = `${peer.clientIp}|${peer.userAgent}|${cleanName}|${cleanType}`;
          const bans = roomBans.get(rawRoom);
          if (bans && (bans.has(fingerprint) || (cleanClientId && bans.has(`cid:${cleanClientId}`)))) {
            sendJson(ws, { type: 'kicked', room: rawRoom, message: 'You were removed from this room' });
            sendJson(ws, { type: 'error', message: 'You were removed from this room' });
            closeKickedWsLater(ws);
            return;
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

          const wasInRoom = room.has(peer.id);
          peer.roomId = rawRoom;
          peer.name = cleanName;
          peer.deviceType = cleanType;
          peer.clientId = cleanClientId;
          peer.fingerprint = fingerprint;
          peer.joinedAt = Date.now();

          const existingPeers = Array.from(room.values())
            .filter((p) => p.id !== peer.id)
            .map(serializePeer);

          room.set(peer.id, peer);
          let hostId = roomHosts.get(rawRoom);
          if (!hostId || !room.has(hostId)) {
            hostId = peer.id;
            roomHosts.set(rawRoom, hostId);
          }

          sendJson(ws, {
            type: 'joined',
            room: rawRoom,
            peerId: peer.id,
            hostId,
            peers: existingPeers
          });

          if (!wasInRoom) {
            for (const other of room.values()) {
              if (other.id !== peer.id) {
                sendJson(other.ws, {
                  type: 'peer-joined',
                  peer: serializePeer(peer)
                });
              }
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

        case 'kick': {
          if (!peer.roomId || !msg.target) return;
          const room = rooms.get(peer.roomId);
          const hostId = roomHosts.get(peer.roomId);
          if (!room || hostId !== peer.id) {
            sendJson(ws, { type: 'error', message: 'Only the room host can kick devices' });
            return;
          }
          const target = room.get(msg.target);
          if (!target || target.id === peer.id) return;
          let bans = roomBans.get(peer.roomId);
          if (!bans) {
            bans = new Set();
            roomBans.set(peer.roomId, bans);
          }
          if (target.fingerprint) bans.add(target.fingerprint);
          if (target.clientId) bans.add(`cid:${target.clientId}`);
          sendJson(target.ws, {
            type: 'kicked',
            room: peer.roomId,
            by: peer.name
          });
          removePeer(target, true);
          closeKickedWsLater(target.ws);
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

  wss.on('close', () => clearInterval(heartbeat));

  return { server, wss, heartbeat, rooms };
}

async function startServer(port = DEFAULT_PORT, host = DEFAULT_HOST) {
  await stopServer();
  const bundle = createServerBundle();

  return new Promise((resolve, reject) => {
    const onError = (err) => {
      clearInterval(bundle.heartbeat);
      try { bundle.wss.close(); } catch {}
      reject(err);
    };
    bundle.server.once('error', onError);
    bundle.server.listen(port, host, () => {
      bundle.server.removeListener('error', onError);
      activeServer = bundle.server;
      activeWss = bundle.wss;
      activeHeartbeat = bundle.heartbeat;
      activeRooms = bundle.rooms;

      const addr = bundle.server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const ips = getLocalIPv4Addresses();
      console.log(`\n  WarpDrop server ready!`);
      console.log(`  Local:   http://localhost:${actualPort}`);
      for (const item of ips) {
        console.log(`  Network: http://${item.address}:${actualPort}  (${item.name})`);
      }
      console.log('');
      resolve({ server: bundle.server, wss: bundle.wss, port: actualPort, localIps: ips });
    });
  });
}

function stopServer() {
  return new Promise((resolve) => {
    const srv = activeServer;
    const wss = activeWss;
    const hb = activeHeartbeat;
    activeServer = null;
    activeWss = null;
    activeHeartbeat = null;
    activeRooms = new Map();

    if (hb) clearInterval(hb);
    if (wss) {
      try {
        for (const client of wss.clients) {
          try { client.terminate(); } catch {}
        }
        wss.close();
      } catch {}
    }
    if (!srv || !srv.listening) {
      resolve();
      return;
    }
    srv.close(() => resolve());
    setTimeout(resolve, 1500);
  });
}

module.exports = { startServer, stopServer };

if (require.main === module) {
  startServer(DEFAULT_PORT, DEFAULT_HOST).catch((err) => {
    console.error('Failed to start WarpDrop server:', err);
    process.exit(1);
  });
}
