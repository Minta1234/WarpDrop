'use strict';

const { spawn, spawnSync } = require('child_process');
const path = require('path');

const PORT = process.env.PORT || '3000';

function commandExists(cmd) {
  const checker = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(checker, [cmd], { stdio: 'ignore' });
  return res.status === 0;
}

// 1) Start the local WarpDrop server
const serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: { ...process.env, PORT },
  stdio: 'inherit'
});

let tunnelProc = null;

function shutdown() {
  try { tunnelProc && tunnelProc.kill(); } catch {}
  try { serverProc && serverProc.kill(); } catch {}
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

setTimeout(() => {
  if (commandExists('cloudflared')) {
    console.log('\n  [WarpDrop] Starting no-login Cloudflare Quick Tunnel...\n');
    tunnelProc = spawn('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${PORT}`], {
      stdio: 'inherit'
    });
  } else if (commandExists('ssh')) {
    console.log('\n  [WarpDrop] cloudflared not found — starting no-login SSH tunnel via localhost.run...\n');
    tunnelProc = spawn(
      'ssh',
      [
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'ServerAliveInterval=30',
        '-R', `80:127.0.0.1:${PORT}`,
        'nokey@localhost.run'
      ],
      { stdio: 'inherit' }
    );
  } else {
    console.log('\n  [WarpDrop] Neither cloudflared nor ssh was found.');
    console.log('  Install cloudflared (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)');
    console.log(`  or run: npx localtunnel --port ${PORT}\n`);
  }

  if (tunnelProc) {
    tunnelProc.on('exit', () => shutdown());
  }
}, 800);
