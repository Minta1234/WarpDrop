const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('../public/app.js'), 'utf8');

// Exercise the browser transfer functions without booting the scanner or DOM.
function section(start, end) {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i);
  assert.ok(i >= 0 && j > i, start);
  return source.slice(i, j);
}
const code = [
  section('const ROOM_CHARS', 'const ICE_SERVERS'),
  section('function generateRoomCode', 'function parseRoomFromInput'),
  section('function sendWs', 'function handleKicked'),
  section('function cleanupPeer', 'async function sendText'),
  section('const OPFS_THRESHOLD_BYTES', 'function triggerAnchorDownload'),
  section('function switchRoom', 'function clearDesktopStatusPoll')
].join('\n');

function setup() {
  const peer = { id: 'a', incomingChunks: new Map() };
  const sent = [];
  const state = {
    peers: new Map([[peer.id, peer]]), transfers: new Map(), sendQueue: [],
    room: 'AAAA', ws: { readyState: 1, bufferedAmount: 0, send(data) {
      if (typeof data === 'string') sent.push(JSON.parse(data).data);
    } }
  };
  const noop = () => {};
  const ctx = vm.createContext({
    state, peer, sent, navigator: {}, Blob, URL, crypto, TextEncoder, TextDecoder, performance,
    WebSocket: { OPEN: 1 }, setTimeout, clearTimeout, console: {error: noop, warn: noop},
    addFeedItem: item => state.transfers.set(item.id, item), updateFeedItem: noop,
    showToast: noop, parseRoomFromInput: s => s, isDesktopApp: () => true,
    sessionStorage: { setItem: noop }, renderPeers: noop, renderCodeDisplay: noop,
    loadServerInfo: noop, connectWS: noop
  });
  vm.runInContext(code, ctx);
  ctx.enableEncryption = async () => {
    const bundle = require('node:fs').readFileSync(require.resolve('../public/vendor/pq/pq-crypto.js'));
    const pq = await import('data:text/javascript;base64,' + bundle.toString('base64'));
    Object.assign(ctx, pq);
    const keys = pq.pqGenerateKeyPair();
    const a = pq.pqEncapsulate(keys.publicKey, 'AAAA', 'a', 'b');
    const b = pq.pqDecapsulate(a.cipherText, keys.secretKey, 'AAAA', 'a', 'b');
    peer.pqSession = pq.createPqSession(a.rawKey, a.fingerprint);
    return pq.createPqSession(b.rawKey, b.fingerprint);
  };
  return ctx;
}

for (const mode of ['short', 'write', 'close', 'wrong-size', 'ok', 'empty']) {
  test('receive ' + mode, async () => {
    const c = setup();
    const size = mode === 'empty' ? 0 : 6;
    await c.handleControlMessage('a', {type:'file-start', id:'x', size});
    const incoming = c.peer.incomingChunks.get('x');
    if (['write','close','wrong-size'].includes(mode)) {
      incoming.useOpfs = true;
      incoming.opfs = {
        writable: {
          write(bytes) { if (mode === 'write' && bytes[0] === 68) throw Error('full'); },
          close() { if (mode === 'close') throw Error('full'); }, abort() {}
        },
        handle: {getFile: () => new Blob(['ABC'])}
      };
    }
    if (size) c.receiveFileChunk('a','x',Buffer.from('ABC'));
    if (size && mode !== 'short') c.receiveFileChunk('a','x',Buffer.from('DEF'));
    await c.finalizeIncomingFile(c.peer,'x',{totalBytes:size});
    const item = c.state.transfers.get('x');
    const ok = ['ok','empty'].includes(mode);
    assert.equal(item.status, ok ? 'done' : 'error');
    assert.equal(c.sent.at(-1).ok, ok);
    if (ok) {
      assert.equal(await item.blob.text(), size ? 'ABCDEF' : '');
      URL.revokeObjectURL(item.url);
    } else assert.ok(!item.url);
  });
}

test('read error releases queue and next file waits for both receipts', async () => {
  const c = setup();
  c.state.peers.set('b', {id:'b', pqSession:await c.enableEncryption()});
  const peers = [...c.state.peers.values()];
  c.state.sendQueue.push(
    {peers,id:'bad',file:{type:'',size:1,slice(){throw Error('read');}}},
    {peers,id:'good',file:new File(['abc'],'a.txt')}
  );
  await c.processSendQueue();
  assert.equal(c.state.sending,false);
  assert.equal(c.state.transfers.get('bad').status,'error');
  const item = c.state.transfers.get('good');
  const receipt = {type:'file-receipt',id:'good',ok:true};
  await c.handleControlMessage('a',receipt,true);
  assert.equal(item.status,'confirming');
  await c.handleControlMessage('b',receipt,true);
  assert.equal(item.status,'done');
});

for (const mode of ['disconnect','switch']) {
  test(mode + ' during disk read', async () => {
    const c = setup();
    await c.enableEncryption();
    const file = {type:'',size:1,slice:()=>({arrayBuffer(){
      if (mode === 'switch') c.switchRoom('BBBB',false);
      else c.state.ws.readyState = 3;
      return new ArrayBuffer(1);
    }})};
    c.state.sendQueue.push({peers:[c.peer],file,id:'x'});
    if (mode === 'switch') c.state.sendQueue.push({peers:[c.peer],file,id:'y'});
    await c.processSendQueue();
    assert.equal(c.state.transfers.get('x').status,'error');
    assert.equal(c.state.transfers.has('y'),false);
    assert.equal(c.sent.some(msg => msg.type === 'file-end'),false);
    if (mode === 'switch') assert.equal(c.state.room,'BBBB');
  });
}

test('P2P loss does not reroute chunks to relay', async () => {
  const c = setup();
  const remote = await c.enableEncryption();
  const frames = [];
  c.peer.dc = {readyState:'open', bufferedAmount:0, send:data => frames.push(data)};
  const file = {type:'',size:1,slice:()=>({arrayBuffer(){
    c.peer.dc.readyState = 'closed';
    return new ArrayBuffer(1);
  }})};
  c.state.sendQueue.push({peers:[c.peer],file,id:'p'});
  await c.processSendQueue();
  assert.equal(JSON.parse(frames[0]).type,'pq-enc');
  assert.equal(c.state.transfers.get('p').status,'error');
  await new Promise(resolve => setTimeout(resolve, 20));
  const data = await remote.decryptBytes(c.b64ToBytes(c.sent[0].payload),'WarpDrop-Ctrl-v1');
  assert.equal(JSON.parse(new TextDecoder().decode(data)).type,'file-cancel');
});

test('legacy peer without receipt stays unconfirmed', async () => {
  const c = setup();
  await c.enableEncryption();
  let expire;
  c.setTimeout = (callback, ms) => {
    assert.equal(ms,60000);
    expire = callback;
  };
  c.state.sendQueue.push({peers:[c.peer],file:new File(['a'],'a.txt'),id:'p'});
  await c.processSendQueue();
  const item = c.state.transfers.get('p');
  assert.equal(item.status,'confirming');
  expire();
  assert.equal(item.errorMsg,'Delivery unconfirmed');
  assert.ok(item.progress < 100);
});

test('early encrypted start waits for handshake and two files arrive intact', async () => {
  const c = setup();
  const remote = await c.enableEncryption();
  const local = c.peer.pqSession;
  c.peer.pqSession = null;
  let ready;
  c.peer.pqReadyPromise = new Promise(resolve => { ready = resolve; });
  c.peer.rxChain = Promise.resolve();
  const control = async data => ({
    type: 'pq-enc',
    payload: c.bytesToB64(await remote.encryptBytes(
      new TextEncoder().encode(JSON.stringify(data)), 'WarpDrop-Ctrl-v1'))
  });
  for (const id of ['first','second']) {
    const start = await control({type:'file-start',id,pq:true,size:6});
    c.enqueuePeerRx('a', () => c.handleControlMessage('a',start));
    for (const [seq,part] of ['ABC','DEF'].entries()) {
      const chunk = await remote.encryptBytes(Buffer.from(part), id + ':' + seq);
      c.enqueuePeerRx('a', () => c.receiveFileChunk('a',id,chunk));
    }
    if (id === 'first') {
      assert.equal(c.state.transfers.size,0);
      c.peer.pqSession = local;
      ready();
    }
    await c.peer.rxChain;
    await c.finalizeIncomingFile(c.peer,id,{totalBytes:6,totalChunks:2});
    const item = c.state.transfers.get(id);
    assert.equal(item.status,'done');
    assert.equal(await item.blob.text(),'ABCDEF');
    URL.revokeObjectURL(item.url);
  }
});

test('unavailable session never starts a plaintext file', async () => {
  const c = setup();
  c.state.sendQueue.push({peers:[c.peer], file:new File(['abc'],'test'),id:'x'});
  await c.processSendQueue();
  assert.equal(c.sent.length,0);
  assert.equal(c.state.sending,false);
});

test('unverifiable file remains blocked', async () => {
  const c = setup();
  const remote = await c.enableEncryption();
  await c.handleControlMessage('a',{type:'file-start',id:'x',pq:true,size:3},true);
  const chunk = await remote.encryptBytes(Buffer.from('ABC'),'x:0');
  chunk[12] ^= 1;
  c.receiveFileChunk('a','x',chunk);
  await c.finalizeIncomingFile(c.peer,'x',{totalBytes:3,totalChunks:1});
  const item = c.state.transfers.get('x');
  assert.equal(item.status,'error');
  assert.match(item.errorMsg,/verify/);
  assert.ok(!item.url);
});
