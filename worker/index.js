const MAX_PEERS_PER_ROOM = 6;
const ROOM_ID_RE = /^[A-Z2-9]{4,12}$/;

function randomPeerId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function normalizeRoom(raw) {
  const clean = String(raw || 'DEFAULT').toUpperCase().replace(/[^A-Z2-9]/g, '');
  return ROOM_ID_RE.test(clean) ? clean : 'LOBBY1';
}

function sendJson(ws, payload) {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // closed
  }
}

export class WarpRoom {
  constructor(state) {
    this.state = state;
    this.peers = new Map(); // peerId -> { id, name, deviceType, joinedAt, ws }
  }

  async fetch(request) {
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const peer = {
      id: randomPeerId(),
      name: 'Device',
      deviceType: 'desktop',
      joinedAt: Date.now(),
      ws: server
    };

    const serialize = (p) => ({
      id: p.id,
      name: p.name,
      deviceType: p.deviceType,
      joinedAt: p.joinedAt
    });

    const removePeer = () => {
      if (!this.peers.has(peer.id)) return;
      this.peers.delete(peer.id);
      for (const other of this.peers.values()) {
        sendJson(other.ws, { type: 'peer-left', peerId: peer.id });
      }
    };

    server.addEventListener('message', (event) => {
      // Binary chunk relay: [2-byte BE headerLen][JSON header][raw bytes]
      if (event.data instanceof ArrayBuffer) {
        const buf = new Uint8Array(event.data);
        if (buf.length < 2) return;
        const headerLen = (buf[0] << 8) | buf[1];
        if (buf.length < 2 + headerLen) return;

        let header;
        try {
          header = JSON.parse(new TextDecoder().decode(buf.subarray(2, 2 + headerLen)));
        } catch {
          return;
        }
        const target = header && header.to ? this.peers.get(header.to) : null;
        if (!target) return;

        const outHeader = new TextEncoder().encode(JSON.stringify({ ...header, from: peer.id }));
        const payload = buf.subarray(2 + headerLen);
        const out = new Uint8Array(2 + outHeader.length + payload.length);
        out[0] = (outHeader.length >> 8) & 0xff;
        out[1] = outHeader.length & 0xff;
        out.set(outHeader, 2);
        out.set(payload, 2 + outHeader.length);
        try {
          target.ws.send(out.buffer);
        } catch {
          // ignore
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : '');
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'ping':
          sendJson(server, { type: 'pong', ts: Date.now() });
          break;

        case 'join': {
          if (!this.peers.has(peer.id) && this.peers.size >= MAX_PEERS_PER_ROOM) {
            sendJson(server, { type: 'error', message: 'Room is full' });
            return;
          }
          peer.name = String(msg.deviceName || 'Device').slice(0, 40);
          peer.deviceType = msg.deviceType === 'mobile' ? 'mobile' : 'desktop';
          peer.joinedAt = Date.now();

          const existing = Array.from(this.peers.values())
            .filter((p) => p.id !== peer.id)
            .map(serialize);

          const isNew = !this.peers.has(peer.id);
          this.peers.set(peer.id, peer);

          sendJson(server, {
            type: 'joined',
            room: normalizeRoom(msg.room),
            peerId: peer.id,
            peers: existing
          });

          if (isNew) {
            for (const other of this.peers.values()) {
              if (other.id !== peer.id) {
                sendJson(other.ws, { type: 'peer-joined', peer: serialize(peer) });
              }
            }
          }
          break;
        }

        case 'signal': {
          const target = msg.target && this.peers.get(msg.target);
          if (!target) return;
          sendJson(target.ws, { type: 'signal', from: peer.id, data: msg.data });
          break;
        }

        case 'relay-msg': {
          const target = msg.target && this.peers.get(msg.target);
          if (!target) return;
          sendJson(target.ws, { type: 'relay-msg', from: peer.id, data: msg.data });
          break;
        }

        case 'leave':
          removePeer();
          break;
      }
    });

    server.addEventListener('close', removePeer);
    server.addEventListener('error', removePeer);

    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/health') {
      return Response.json({ ok: true, mode: 'cloudflare' });
    }

    if (url.pathname === '/api/info') {
      return Response.json({
        mode: 'cloudflare',
        publicUrl: url.origin,
        localIps: []
      });
    }

    if (url.pathname === '/api/latest-release') {
      const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': 'application/json; charset=utf-8'
      };
      try {
        const ghRes = await fetch('https://api.github.com/repos/Minta1234/WarpDrop/releases/latest', {
          headers: {
            'User-Agent': 'WarpDrop-Worker',
            Accept: 'application/vnd.github+json'
          },
          cf: { cacheTtl: 300, cacheEverything: true }
        });
        if (!ghRes.ok) {
          return new Response(JSON.stringify({ ok: false, status: ghRes.status }), {
            status: 502,
            headers: corsHeaders
          });
        }
        const release = await ghRes.json();
        const assets = Array.isArray(release.assets)
          ? release.assets.map((a) => ({
              name: a.name,
              browser_download_url: a.browser_download_url
            }))
          : [];
        return new Response(
          JSON.stringify({
            tag_name: release.tag_name,
            html_url: release.html_url,
            assets
          }),
          {
            status: 200,
            headers: {
              ...corsHeaders,
              'Cache-Control': 'public, max-age=180'
            }
          }
        );
      } catch {
        return new Response(JSON.stringify({ ok: false }), {
          status: 502,
          headers: corsHeaders
        });
      }
    }

    if (url.pathname === '/ws') {
      const room = normalizeRoom(url.searchParams.get('room'));
      const id = env.ROOMS.idFromName(room);
      const stub = env.ROOMS.get(id);
      return stub.fetch(request);
    }

    // SPA fallback for /join/<ROOM>
    if (url.pathname.startsWith('/join/')) {
      const indexUrl = new URL('/index.html', url.origin);
      return env.ASSETS.fetch(new Request(indexUrl, request));
    }

    return env.ASSETS.fetch(request);
  }
};
