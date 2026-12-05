// Watch Together - main process
// Runs the window, the small "door" server the friend connects to (host only),
// automatic router port opening (UPnP / NAT-PMP), and the screen picker.

const { app, BrowserWindow, ipcMain, session, desktopCapturer, shell } = require('electron');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');

const SIGNAL_PORT = 47100; // TCP: friend connects here
const UDP_MIN = 47100; // UDP: video/audio travel on these ports
const UDP_MAX = 47119;

// Show real local addresses in WebRTC (not random .local names) so a direct
// connection by IP can be made.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let win = null;
let wss = null;
let client = null; // accepted friend
let pendingClient = null; // friend waiting for "Accept"
let heartbeat = null;
let natClient = null;
let pendingSourceId = null;

function sendToUI(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function localIPv4s() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1300,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#14161c',
    autoHideMenuBar: true,
    title: 'Watch Together',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.setMenu(null);
  win.webContents.setWebRTCUDPPortRange({ min: UDP_MIN, max: UDP_MAX });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Open external links (e.g. help pages) in the normal browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function setupPermissions() {
  const allowed = new Set(['media', 'display-capture', 'fullscreen', 'clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.has(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));

  // Screen / window sharing: the UI shows its own picker, then asks for
  // getDisplayMedia; we hand over the chosen source plus system audio.
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const src = sources.find((s) => s.id === pendingSourceId);
      pendingSourceId = null;
      if (!src) return callback({});
      callback({ video: src, audio: 'loopback' });
    } catch (err) {
      console.error(err);
      callback({});
    }
  });
}

// ---------- Screen picker ----------
ipcMain.handle('capture:sources', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
  });
  return sources
    .filter((s) => s.name !== 'Watch Together')
    .map((s) => ({ id: s.id, name: s.name, isScreen: s.id.startsWith('screen:'), thumb: s.thumbnail.toDataURL() }));
});
ipcMain.handle('capture:choose', (_e, id) => {
  pendingSourceId = id;
});

// ---------- Hosting ----------
function sendToClient(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function stopHosting() {
  clearInterval(heartbeat);
  heartbeat = null;
  for (const ws of [client, pendingClient]) {
    try {
      ws && ws.close();
    } catch {}
  }
  client = null;
  pendingClient = null;
  if (wss) {
    try {
      wss.close();
    } catch {}
    wss = null;
  }
}

ipcMain.handle('host:start', async () => {
  if (wss) return { ok: true, port: SIGNAL_PORT, localIps: localIPv4s() };
  const server = new WebSocketServer({ port: SIGNAL_PORT, host: '0.0.0.0', maxPayload: 1024 * 1024 });
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
  } catch (err) {
    try {
      server.close();
    } catch {}
    const msg = err && err.code === 'EADDRINUSE' ? 'Another copy of Watch Together is already hosting on this computer.' : String(err && err.message);
    return { ok: false, error: msg };
  }
  wss = server;

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    const addr = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');

    if (client || pendingClient) {
      sendToClient(ws, { type: 'busy' });
      ws.close();
      return;
    }
    pendingClient = ws;

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      if (ws === pendingClient && msg.type === 'hello') {
        sendToUI('host:event', { type: 'join-request', name: String(msg.name || 'Friend').slice(0, 40), addr });
      } else if (ws === client) {
        sendToUI('host:event', { type: 'message', msg });
      }
    });
    ws.on('close', () => {
      if (ws === client) {
        client = null;
        sendToUI('host:event', { type: 'peer-left' });
      } else if (ws === pendingClient) {
        pendingClient = null;
        sendToUI('host:event', { type: 'join-cancelled' });
      }
    });
    ws.on('error', () => {});
  });

  heartbeat = setInterval(() => {
    if (!wss) return;
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {}
    }
  }, 10000);

  return { ok: true, port: SIGNAL_PORT, localIps: localIPv4s() };
});

ipcMain.handle('host:respond', (_e, accept) => {
  if (!pendingClient) return false;
  if (accept) {
    client = pendingClient;
    pendingClient = null;
    sendToClient(client, { type: 'accepted' });
  } else {
    sendToClient(pendingClient, { type: 'declined' });
    pendingClient.close();
    pendingClient = null;
  }
  return true;
});

ipcMain.on('host:send', (_e, msg) => sendToClient(client, msg));

ipcMain.handle('host:kick', () => {
  if (client) {
    client.close();
    client = null;
  }
});

ipcMain.handle('host:stop', () => {
  stopHosting();
});

// ---------- Router / internet address ----------
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

async function fetchPublicIp() {
  const urls = ['https://api.ipify.org', 'https://checkip.amazonaws.com', 'https://icanhazip.com'];
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const ip = (await res.text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
    } catch {}
  }
  return null;
}

async function openRouterPorts() {
  try {
    const { default: NatAPI } = await import('@silentbot1/nat-api');
    if (!natClient) {
      natClient = new NatAPI({ ttl: 7200, autoUpdate: true, enablePMP: true, enableUPNP: true, upnpPermanentFallback: true });
    }
    const description = 'Watch Together';
    const jobs = [withTimeout(natClient.map({ publicPort: SIGNAL_PORT, privatePort: SIGNAL_PORT, protocol: 'TCP', description }), 10000)];
    for (let p = UDP_MIN; p <= UDP_MAX; p++) {
      jobs.push(withTimeout(natClient.map({ publicPort: p, privatePort: p, protocol: 'UDP', description }), 10000));
    }
    const results = await Promise.allSettled(jobs);
    const good = (r) => r.status === 'fulfilled' && r.value !== false;
    const okCount = results.filter(good).length;
    let routerIp = null;
    try {
      routerIp = await withTimeout(natClient.externalIp(), 5000);
    } catch {}
    return { ok: good(results[0]) && okCount === results.length, partial: okCount > 0, routerIp };
  } catch (err) {
    return { ok: false, partial: false, routerIp: null, error: String(err && err.message) };
  }
}

ipcMain.handle('net:check', async () => {
  const [upnp, publicIp] = await Promise.all([openRouterPorts(), fetchPublicIp()]);
  // If the router's own "outside" address differs from what the internet sees,
  // the internet provider is sharing one address between many homes (CGNAT):
  // nobody from outside can reach this computer directly.
  const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip || '');
  const cgnat = Boolean(upnp.routerIp && publicIp && upnp.routerIp !== publicIp && isPrivate(upnp.routerIp));
  return { publicIp, upnp, cgnat, port: SIGNAL_PORT, udpRange: [UDP_MIN, UDP_MAX], localIps: localIPv4s() };
});

ipcMain.handle('app:info', () => ({ version: app.getVersion(), port: SIGNAL_PORT, udpRange: [UDP_MIN, UDP_MAX] }));

// ---------- App lifecycle ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock && !process.env.WT_ALLOW_MULTI) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(() => {
    setupPermissions();
    createWindow();
  });
}

let cleaningUp = false;
app.on('before-quit', async (e) => {
  stopHosting();
  if (natClient && !cleaningUp) {
    cleaningUp = true;
    e.preventDefault();
    try {
      await withTimeout(natClient.destroy(), 3000);
    } catch {}
    natClient = null;
    app.quit();
  }
});
app.on('window-all-closed', () => app.quit());
