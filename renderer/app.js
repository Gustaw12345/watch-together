/* Watch Together - the app window.
 *
 * How it works:
 *  - The host's app listens on TCP port 47100. The friend types the host's
 *    address and connects there. That connection carries chat and the
 *    "handshake" for the video call.
 *  - Video and sound go directly between the two computers with WebRTC
 *    (the same technology browsers use for video calls), on UDP ports
 *    47100-47119.
 *  - Four fixed channels are set up once: your camera, your microphone,
 *    movie picture and movie sound. Starting or stopping a movie just swaps
 *    what's on those channels, so nothing has to be renegotiated.
 */
'use strict';

const $ = (id) => document.getElementById(id);
const api = window.wt;

const ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
const QUALITY = {
  low: { bitrate: 3_000_000, maxHeight: 720 },
  good: { bitrate: 6_000_000, maxHeight: 1080 },
  best: { bitrate: 12_000_000, maxHeight: 1080 },
};
const SLOT = { cam: 0, mic: 1, movieV: 2, movieA: 3 };

const S = {
  role: null, // 'host' | 'guest'
  name: '',
  peerName: 'Friend',
  port: 47100,
  udpRange: [47100, 47119],
  ws: null, // guest's connection to host
  hostAddr: null, // what the guest typed (host part)
  pc: null,
  connected: false,
  pendingCandidates: [],
  camTrack: null,
  micTrack: null,
  camOn: true,
  micOn: true,
  remoteCamStream: null,
  remoteMovieStream: null,
  // movie
  mode: null, // 'file' | 'screen' | 'sync' | 'sync-follow' | 'remote'
  movieStream: null, // what we send
  objectUrl: null,
  syncTimer: null,
  statsTimer: null,
  lastStats: null,
};

// ---------------------------------------------------------------- helpers
function show(el, yes = true) {
  el.classList.toggle('hidden', !yes);
}
function fmtTime(s) {
  if (!isFinite(s)) return '0:00';
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
function setStatus(text, ok = false) {
  const el = $('status');
  el.innerHTML = '';
  const dot = document.createElement('span');
  dot.className = 'dot';
  el.append(dot, document.createTextNode(text));
  el.classList.toggle('ok', ok);
}
function isIPv4(s) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(s || '');
}
function homeError(msg) {
  $('homeError').textContent = msg;
  show($('homeError'), !!msg);
}

// --------------------------------------------------------------- modal
function modal({ title, body, buttons = [{ label: 'OK' }], wide = false }) {
  if (modal.current) modal.current(undefined);
  return new Promise((resolve) => {
    $('modalTitle').textContent = title;
    const b = $('modalBody');
    b.innerHTML = '';
    if (typeof body === 'string') b.textContent = body;
    else if (body) b.append(body);
    const bb = $('modalButtons');
    bb.innerHTML = '';
    for (const btn of buttons) {
      const el = document.createElement('button');
      el.textContent = btn.label;
      if (btn.primary) el.className = 'primary';
      if (btn.danger) el.className = 'danger';
      el.onclick = () => close(btn.value);
      bb.append(el);
    }
    document.querySelector('.modal-box').classList.toggle('wide', wide);
    show($('modal'));
    function close(v) {
      show($('modal'), false);
      modal.current = null;
      resolve(v);
    }
    modal.current = close;
  });
}
function closeModal(v) {
  if (modal.current) modal.current(v);
}

function html(str) {
  const t = document.createElement('div');
  t.innerHTML = str;
  return t;
}

// --------------------------------------------------------------- devices
async function listDevices() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel, kind, saved) => {
      sel.innerHTML = '';
      const list = devices.filter((d) => d.kind === kind);
      for (const d of list) {
        const o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || (kind === 'videoinput' ? 'Camera' : 'Microphone');
        sel.append(o);
      }
      if (!list.length) {
        const o = document.createElement('option');
        o.value = '';
        o.textContent = kind === 'videoinput' ? 'No camera found' : 'No microphone found';
        sel.append(o);
      }
      if (saved && list.some((d) => d.deviceId === saved)) sel.value = saved;
    };
    fill($('camSelect'), 'videoinput', localStorage.getItem('cam'));
    fill($('micSelect'), 'audioinput', localStorage.getItem('mic'));
  } catch {}
}

async function getCamera() {
  const id = $('camSelect').value || localStorage.getItem('cam');
  try {
    const s = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: id ? { ideal: id } : undefined, width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 } },
    });
    return s.getVideoTracks()[0];
  } catch (e) {
    console.warn('camera', e);
    return null;
  }
}
async function getMic() {
  const id = $('micSelect').value || localStorage.getItem('mic');
  try {
    const s = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: id ? { ideal: id } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    return s.getAudioTracks()[0];
  } catch (e) {
    console.warn('mic', e);
    return null;
  }
}

async function startLocalMedia() {
  if (!S.camTrack) S.camTrack = await getCamera();
  if (!S.micTrack) S.micTrack = await getMic();
  await listDevices();
  S.camOn = !!S.camTrack;
  S.micOn = !!S.micTrack;
  refreshLocalCam();
}

function refreshLocalCam() {
  const v = $('localCam');
  v.srcObject = S.camTrack ? new MediaStream([S.camTrack]) : null;
  show($('localCamOff'), !S.camTrack || !S.camOn);
  $('localCamOff').textContent = S.camTrack ? 'Camera off' : 'No camera';
  $('btnCam').textContent = S.camOn ? '📷 On' : '📷 Off';
  $('btnCam').classList.toggle('off', !S.camOn);
  $('btnMic').textContent = S.micOn ? '🎤 On' : '🎤 Off';
  $('btnMic').classList.toggle('off', !S.micOn);
  if (S.camTrack) S.camTrack.enabled = S.camOn;
  if (S.micTrack) S.micTrack.enabled = S.micOn;
}

function stopLocalMedia() {
  for (const t of [S.camTrack, S.micTrack]) t && t.stop();
  S.camTrack = S.micTrack = null;
}

// --------------------------------------------------------------- signaling
function signal(msg) {
  if (S.role === 'host') api.hostSend(msg);
  else if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send(JSON.stringify(msg));
}

async function handleSignal(msg) {
  switch (msg.type) {
    case 'hello-info':
      S.peerName = String(msg.name || 'Friend').slice(0, 40);
      $('remoteName').textContent = S.peerName;
      break;
    case 'offer':
      if (S.role === 'guest') await onOffer(msg.sdp);
      break;
    case 'answer':
      if (S.role === 'host' && S.pc) {
        await S.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        flushCandidates();
      }
      break;
    case 'candidate':
      addRemoteCandidate(msg.candidate);
      break;
    case 'chat':
      addChat(S.peerName, String(msg.text || '').slice(0, 1000), false);
      break;
    case 'cam':
      S.peerCamOn = !!msg.on;
      updateRemoteCam();
      break;
    case 'mic':
      show($('remoteMicOff'), !msg.on);
      break;
    case 'movie':
      await onRemoteMovie(msg);
      break;
    case 'sync-offer':
      onSyncOffer(msg);
      break;
    case 'sync-ready':
      addSys(`${S.peerName} has the file open. Press play when you're ready.`);
      pushSyncState();
      break;
    case 'sync-state':
      applySyncState(msg);
      break;
    case 'sync-stop':
      if (S.mode === 'sync-follow') {
        await stopMovie(true);
        addSys(`${S.peerName} stopped the movie.`);
      }
      break;
    case 'sync-declined':
      addSys(`${S.peerName} didn't open the file, so the movie isn't synced.`);
      break;
    case 'bye':
      break;
  }
}

// --------------------------------------------------------------- WebRTC
function tuneSdp(sdp) {
  // Make the movie sound channel stereo and high quality (the 4th section).
  const parts = sdp.split(/(?=\r\nm=)/);
  // parts[0] is the session header, parts[1..] are media sections.
  const idx = SLOT.movieA + 1;
  if (parts[idx] && parts[idx].includes('m=audio')) {
    const opus = /a=rtpmap:(\d+) opus\/48000/i.exec(parts[idx]);
    if (opus) {
      const pt = opus[1];
      parts[idx] = parts[idx].replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (line, params) =>
        params.includes('stereo=1') ? line : `a=fmtp:${pt} ${params};stereo=1;sprop-stereo=1;maxaveragebitrate=256000`
      );
    }
  }
  return parts.join('');
}

function createPeer() {
  closePeer();
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: 'max-bundle' });
  S.pc = pc;
  S.pendingCandidates = [];
  S.remoteCamStream = new MediaStream();
  S.remoteMovieStream = new MediaStream();
  $('remoteCam').srcObject = S.remoteCamStream;
  $('movieRemote').srcObject = S.remoteMovieStream;

  pc.onicecandidate = (e) => {
    if (e.candidate) signal({ type: 'candidate', candidate: e.candidate.toJSON() });
  };
  pc.ontrack = (e) => {
    const i = pc.getTransceivers().indexOf(e.transceiver);
    const target = i === SLOT.cam || i === SLOT.mic ? S.remoteCamStream : S.remoteMovieStream;
    target.addTrack(e.track);
    const el = target === S.remoteCamStream ? $('remoteCam') : $('movieRemote');
    el.srcObject = new MediaStream(target.getTracks());
    el.play().catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    if (pc !== S.pc) return;
    if (st === 'connected') {
      S.connected = true;
      setStatus(`Connected with ${S.peerName}`, true);
      updateRemoteCam();
      startStats();
    } else if (st === 'disconnected') {
      setStatus('Connection is shaky… trying to recover');
    } else if (st === 'failed') {
      S.connected = false;
      if (S.role === 'host') {
        setStatus('Video connection failed, retrying…');
        pc.restartIce();
        makeOffer().catch(console.error);
      } else {
        setStatus('Video connection failed, waiting for host to retry…');
      }
      maybeShowMediaFailHelp();
    }
  };
  return pc;
}

function slots() {
  const t = S.pc ? S.pc.getTransceivers() : [];
  return { cam: t[SLOT.cam], mic: t[SLOT.mic], movieV: t[SLOT.movieV], movieA: t[SLOT.movieA] };
}

async function makeOffer() {
  const offer = await S.pc.createOffer();
  offer.sdp = tuneSdp(offer.sdp);
  await S.pc.setLocalDescription(offer);
  signal({ type: 'offer', sdp: S.pc.localDescription.sdp });
}

async function startCallAsHost() {
  const pc = createPeer();
  pc.addTransceiver(S.camTrack || 'video', { direction: 'sendrecv' });
  pc.addTransceiver(S.micTrack || 'audio', { direction: 'sendrecv' });
  pc.addTransceiver('video', { direction: 'sendrecv' });
  pc.addTransceiver('audio', { direction: 'sendrecv' });
  setupFailTimer();
  await makeOffer();
}

async function onOffer(sdp) {
  const fresh = !S.pc;
  if (fresh) createPeer();
  const pc = S.pc;
  await pc.setRemoteDescription({ type: 'offer', sdp });
  if (fresh) {
    const t = slots();
    for (const x of Object.values(t)) if (x) x.direction = 'sendrecv';
    if (t.cam) await t.cam.sender.replaceTrack(S.camTrack);
    if (t.mic) await t.mic.sender.replaceTrack(S.micTrack);
    setupFailTimer();
  }
  flushCandidates();
  const answer = await pc.createAnswer();
  answer.sdp = tuneSdp(answer.sdp);
  await pc.setLocalDescription(answer);
  signal({ type: 'answer', sdp: pc.localDescription.sdp });
  signal({ type: 'cam', on: S.camOn && !!S.camTrack });
  signal({ type: 'mic', on: S.micOn && !!S.micTrack });
}

// The guest knows the host's real internet address (they typed it). The host
// only knows its own home-network address, so we add a copy of each of the
// host's candidates with the typed address. With the ports open on the host's
// router, this gives a direct path even through strict home routers.
function extraCandidates(c) {
  if (S.role !== 'guest' || !isIPv4(S.hostAddr) || !c || !c.candidate) return [];
  const p = c.candidate.split(' ');
  if (p.length < 8 || p[2].toLowerCase() !== 'udp' || p[7] !== 'host' || p[4].includes(':')) return [];
  const port = Number(p[5]);
  if (port < S.udpRange[0] || port > S.udpRange[1] || p[4] === S.hostAddr) return [];
  p[0] = 'candidate:' + (900000 + port);
  p[3] = String(Math.max(1, Number(p[3]) - 100));
  p[4] = S.hostAddr;
  return [{ ...c, candidate: p.join(' ') }];
}

function addRemoteCandidate(c) {
  if (!S.pc || !S.pc.remoteDescription) {
    S.pendingCandidates.push(c);
    return;
  }
  for (const cand of [c, ...extraCandidates(c)]) {
    S.pc.addIceCandidate(cand).catch((e) => console.warn('candidate', e));
  }
}
function flushCandidates() {
  const list = S.pendingCandidates;
  S.pendingCandidates = [];
  for (const c of list) addRemoteCandidate(c);
}

function closePeer() {
  clearTimeout(S.failTimer);
  stopStats();
  if (S.pc) {
    try {
      S.pc.close();
    } catch {}
  }
  S.pc = null;
  S.connected = false;
  S.peerCamOn = false;
  $('remoteCam').srcObject = null;
  $('movieRemote').srcObject = null;
  updateRemoteCam();
}

function setupFailTimer() {
  clearTimeout(S.failTimer);
  S.failTimer = setTimeout(() => {
    if (S.pc && S.pc.connectionState !== 'connected') maybeShowMediaFailHelp();
  }, 20000);
}

let mediaHelpShown = false;
function maybeShowMediaFailHelp() {
  if (mediaHelpShown) return;
  mediaHelpShown = true;
  addSys(
    S.role === 'host'
      ? 'Chat works, but video/sound can\'t get through yet. Your router needs UDP ports 47100–47119 open as well. Click "Friend can\'t connect?" at the top for steps.'
      : 'Chat works, but video/sound can\'t get through yet. Ask your friend to open UDP ports 47100–47119 on their router (the app shows them how).'
  );
}

function updateRemoteCam() {
  const off = $('remoteCamOff');
  show(off, !(S.pc && S.connected && S.peerCamOn));
  if (!S.pc) off.textContent = 'Waiting…';
  else if (!S.connected) off.textContent = 'Connecting…';
  else off.textContent = `${S.peerName}'s camera is off`;
}

// --------------------------------------------------------------- stats
function startStats() {
  stopStats();
  S.lastStats = null;
  S.statsTimer = setInterval(updateStats, 2000);
}
function stopStats() {
  clearInterval(S.statsTimer);
  S.statsTimer = null;
  $('stats').textContent = '';
}
async function updateStats() {
  if (!S.pc || !S.mode) {
    $('stats').textContent = '';
    return;
  }
  const t = slots().movieV;
  if (!t) return;
  const sending = S.mode === 'file' || S.mode === 'screen';
  const receiving = S.mode === 'remote';
  if (!sending && !receiving) {
    $('stats').textContent = '';
    return;
  }
  const report = await (sending ? t.sender : t.receiver).getStats();
  let r = null;
  report.forEach((x) => {
    if (x.type === (sending ? 'outbound-rtp' : 'inbound-rtp') && x.kind === 'video') r = x;
  });
  if (!r) return;
  const bytes = sending ? r.bytesSent : r.bytesReceived;
  const now = r.timestamp;
  let txt = '';
  if (S.lastStats) {
    const mbps = ((bytes - S.lastStats.bytes) * 8) / ((now - S.lastStats.t) * 1000);
    txt = `${mbps.toFixed(1)} Mbps`;
  }
  S.lastStats = { bytes, t: now };
  if (r.frameHeight) txt += ` · ${r.frameHeight}p`;
  if (r.framesPerSecond) txt += ` · ${Math.round(r.framesPerSecond)} fps`;
  if (sending && r.qualityLimitationReason === 'bandwidth') txt += ' · limited by upload speed';
  if (sending && r.qualityLimitationReason === 'cpu') txt += ' · limited by computer speed';
  $('stats').textContent = txt;
}

// --------------------------------------------------------------- chat
function addChat(who, text, me) {
  const d = document.createElement('div');
  d.className = 'msg' + (me ? ' me' : '');
  const w = document.createElement('span');
  w.className = 'who';
  w.textContent = who;
  const t = document.createElement('span');
  t.textContent = text;
  const when = document.createElement('span');
  when.className = 'when';
  when.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  d.append(w, t, when);
  appendMsg(d);
}
function addSys(text) {
  const d = document.createElement('div');
  d.className = 'msg sys';
  d.textContent = text;
  appendMsg(d);
}
function appendMsg(el) {
  const box = $('messages');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.append(el);
  if (atBottom) box.scrollTop = box.scrollHeight;
}

// --------------------------------------------------------------- movie: sending
async function attachMovieTracks(stream, sourceHeight) {
  const t = slots();
  if (!t.movieV) return;
  const v = stream.getVideoTracks()[0] || null;
  const a = stream.getAudioTracks()[0] || null;
  if (v) v.contentHint = 'motion';
  if (a) a.contentHint = 'music';
  await t.movieV.sender.replaceTrack(v);
  await t.movieA.sender.replaceTrack(a);
  await tuneMovieSender(sourceHeight || (v && v.getSettings().height) || 1080);
}

async function tuneMovieSender(height) {
  const t = slots();
  if (!t.movieV) return;
  S.sourceHeight = height || S.sourceHeight || 1080;
  const q = QUALITY[$('quality').value] || QUALITY.good;
  try {
    const p = t.movieV.sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = q.bitrate;
    p.encodings[0].maxFramerate = 30;
    p.encodings[0].scaleResolutionDownBy = Math.max(1, S.sourceHeight / q.maxHeight);
    p.degradationPreference = 'balanced';
    await t.movieV.sender.setParameters(p);
  } catch (e) {
    console.warn('video params', e);
  }
  try {
    const p = t.movieA.sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = 256000;
    await t.movieA.sender.setParameters(p);
  } catch (e) {
    console.warn('audio params', e);
  }
}

function requireConnection() {
  if (S.pc && S.connected) return true;
  modal({ title: 'Not connected yet', body: 'Wait until your friend is connected, then choose the movie.' });
  return false;
}

function pickFile() {
  return new Promise((resolve) => {
    const input = $('fileInput');
    input.value = '';
    input.onchange = () => resolve(input.files[0] || null);
    input.oncancel = () => resolve(null);
    input.click();
  });
}

function loadLocalVideo(file) {
  return new Promise((resolve, reject) => {
    const v = $('movieLocal');
    if (S.objectUrl) URL.revokeObjectURL(S.objectUrl);
    S.objectUrl = URL.createObjectURL(file);
    v.srcObject = null;
    v.muted = false;
    v.onloadedmetadata = () => {
      v.onerror = null;
      resolve(v);
    };
    v.onerror = () => reject(new Error('unsupported'));
    v.src = S.objectUrl;
    v.load();
  });
}

const CANT_PLAY =
  "This file's format can't be played inside the app.\n" +
  'Use "Share screen or window" instead: open the movie in VLC or another player, then share that window.';

async function shareFile() {
  if (!requireConnection()) return;
  const file = await pickFile();
  if (!file) return;
  await stopMovie(true);
  let v;
  try {
    v = await loadLocalVideo(file);
  } catch {
    $('stageHint').textContent = CANT_PLAY;
    return;
  }
  if (!v.videoWidth) {
    $('stageHint').textContent = CANT_PLAY;
    return;
  }
  S.mode = 'file';
  S.movieStream = v.captureStream();
  const reattach = () => attachMovieTracks(S.movieStream, v.videoHeight);
  S.movieStream.onaddtrack = reattach;
  S.movieStream.onremovetrack = reattach;
  await reattach();
  showLocalMovie();
  signal({ type: 'movie', active: true, label: file.name });
  addSys(`You're playing "${file.name}".`);
  try {
    await v.play();
  } catch {}
  setTimeout(() => {
    if (S.mode === 'file' && v.videoWidth && !S.movieStream.getAudioTracks().length && !v.muted) {
      addSys('No sound in this file? Its sound format may not be supported. Use "Share screen or window" with VLC instead.');
    }
  }, 4000);
}

async function shareScreen() {
  if (!requireConnection()) return;
  const sources = await api.captureSources();
  const grid = document.createElement('div');
  grid.className = 'sources';
  for (const s of sources) {
    const b = document.createElement('button');
    b.className = 'source';
    const img = document.createElement('img');
    img.src = s.thumb;
    const span = document.createElement('span');
    span.textContent = s.isScreen ? '🖥️ ' + s.name : s.name;
    b.append(img, span);
    b.onclick = () => closeModal(s.id);
    grid.append(b);
  }
  const intro = html('<p>Pick the screen or window with the movie. Sound from your computer is shared too.<br><small>Tip: in screen mode, wear headphones so your friend doesn\'t hear their own voice back.</small></p>');
  const body = document.createElement('div');
  body.append(intro, grid);
  const id = await modal({ title: 'Share screen or window', body, buttons: [{ label: 'Cancel' }], wide: true });
  if (!id) return;
  await api.captureChoose(id);
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 30 } }, audio: true });
  } catch (e) {
    $('stageHint').textContent = 'Could not capture that screen or window. Please try again.';
    return;
  }
  await stopMovie(true);
  S.mode = 'screen';
  S.movieStream = stream;
  const vt = stream.getVideoTracks()[0];
  if (vt) vt.onended = () => stopMovie();
  await attachMovieTracks(stream);
  const v = $('movieLocal');
  v.removeAttribute('src');
  v.srcObject = new MediaStream(stream.getVideoTracks()); // preview without sound
  v.muted = true;
  v.play().catch(() => {});
  showLocalMovie();
  signal({ type: 'movie', active: true, label: 'screen' });
  addSys('You are sharing your screen.');
}

// --------------------------------------------------------------- movie: both have the file
async function shareSync() {
  if (!requireConnection()) return;
  const file = await pickFile();
  if (!file) return;
  await stopMovie(true);
  let v;
  try {
    v = await loadLocalVideo(file);
  } catch {
    $('stageHint').textContent = CANT_PLAY;
    return;
  }
  S.mode = 'sync';
  v.pause();
  showLocalMovie();
  signal({ type: 'sync-offer', fileName: file.name, duration: v.duration });
  addSys(`Asked ${S.peerName} to open their copy of "${file.name}". You control play, pause and skipping.`);
  const push = () => pushSyncState();
  v.onplay = push;
  v.onpause = push;
  v.onseeked = push;
  v.onratechange = push;
  clearInterval(S.syncTimer);
  S.syncTimer = setInterval(push, 3000);
}

function pushSyncState() {
  if (S.mode !== 'sync') return;
  const v = $('movieLocal');
  signal({ type: 'sync-state', playing: !v.paused, time: v.currentTime, rate: v.playbackRate });
}

async function onSyncOffer(msg) {
  const name = String(msg.fileName || 'the movie').slice(0, 200);
  const ok = await modal({
    title: `${S.peerName} wants to watch "${name}"`,
    body: 'You both have this movie on your computers. Choose your copy of the file and it will play in sync with your friend.',
    buttons: [{ label: 'Not now', value: false }, { label: 'Choose my copy…', value: true, primary: true }],
  });
  if (!ok) return signal({ type: 'sync-declined' });
  const file = await pickFile();
  if (!file) return signal({ type: 'sync-declined' });
  await stopMovie(true);
  try {
    await loadLocalVideo(file);
  } catch {
    $('stageHint').textContent = CANT_PLAY;
    return signal({ type: 'sync-declined' });
  }
  S.mode = 'sync-follow';
  showLocalMovie();
  signal({ type: 'sync-ready' });
  addSys(`Playing your copy of "${file.name}", in sync with ${S.peerName}.`);
}

function applySyncState(msg) {
  if (S.mode !== 'sync-follow') return;
  const v = $('movieLocal');
  const time = Number(msg.time) || 0;
  if (msg.rate && v.playbackRate !== msg.rate) v.playbackRate = msg.rate;
  if (Math.abs(v.currentTime - time) > 0.6) v.currentTime = time;
  if (msg.playing && v.paused) v.play().catch(() => {});
  if (!msg.playing && !v.paused) v.pause();
}

// --------------------------------------------------------------- movie: receiving
async function onRemoteMovie(msg) {
  if (msg.active) {
    if (S.mode && S.mode !== 'remote') await stopMovie(true);
    S.mode = 'remote';
    $('movieLocal').classList.remove('show');
    $('movieRemote').classList.add('show');
    $('movieRemote').volume = Number($('volume').value);
    $('movieRemote').play().catch(() => {});
    show($('stageEmpty'), false);
    show($('controls'));
    setControlsFor('remote');
    addSys(msg.label === 'screen' ? `${S.peerName} is sharing their screen.` : `${S.peerName} is playing "${String(msg.label || '').slice(0, 200)}".`);
  } else if (S.mode === 'remote') {
    S.mode = null;
    resetStage();
    addSys(`${S.peerName} stopped the movie.`);
  }
}

// --------------------------------------------------------------- stage UI
function showLocalMovie() {
  $('movieRemote').classList.remove('show');
  $('movieLocal').classList.add('show');
  $('movieLocal').volume = Number($('volume').value);
  show($('stageEmpty'), false);
  show($('controls'));
  setControlsFor(S.mode);
}

function setControlsFor(mode) {
  const canControl = mode === 'file' || mode === 'sync';
  show($('btnPlay'), canControl);
  show($('seek'), canControl);
  show($('timeLabel'), canControl || mode === 'sync-follow');
  show($('quality'), mode === 'file' || mode === 'screen');
  show($('volume').parentElement, mode !== 'screen');
  $('btnStopMovie').textContent = mode === 'remote' ? 'Close' : 'Stop';
  show($('btnStopMovie'), mode !== 'remote');
}

function resetStage() {
  $('movieLocal').classList.remove('show');
  $('movieRemote').classList.remove('show');
  show($('controls'), false);
  show($('stageEmpty'));
  $('stageHint').textContent = '';
  $('stats').textContent = '';
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

async function stopMovie(silent = false) {
  const was = S.mode;
  clearInterval(S.syncTimer);
  S.syncTimer = null;
  const v = $('movieLocal');
  v.onplay = v.onpause = v.onseeked = v.onratechange = null;
  if (S.movieStream) {
    S.movieStream.onaddtrack = S.movieStream.onremovetrack = null;
    if (was === 'screen') S.movieStream.getTracks().forEach((t) => t.stop());
  }
  S.movieStream = null;
  const t = slots();
  if (t.movieV) {
    await t.movieV.sender.replaceTrack(null).catch(() => {});
    await t.movieA.sender.replaceTrack(null).catch(() => {});
  }
  v.pause();
  v.removeAttribute('src');
  v.srcObject = null;
  v.load();
  if (S.objectUrl) {
    URL.revokeObjectURL(S.objectUrl);
    S.objectUrl = null;
  }
  if (was === 'file' || was === 'screen') signal({ type: 'movie', active: false });
  if (was === 'sync') signal({ type: 'sync-stop' });
  if (was === 'remote') $('movieRemote').classList.remove('show');
  S.mode = null;
  resetStage();
  if (!silent && was && was !== 'remote') addSys('Movie stopped.');
}

function activeMovieEl() {
  return S.mode === 'remote' ? $('movieRemote') : $('movieLocal');
}

function setupStageControls() {
  const v = $('movieLocal');
  $('btnPlay').onclick = () => (v.paused ? v.play().catch(() => {}) : v.pause());
  let seeking = false;
  $('seek').oninput = () => {
    seeking = true;
    if (isFinite(v.duration)) $('timeLabel').textContent = `${fmtTime((v.duration * $('seek').value) / 1000)} / ${fmtTime(v.duration)}`;
  };
  $('seek').onchange = () => {
    if (isFinite(v.duration)) v.currentTime = (v.duration * $('seek').value) / 1000;
    seeking = false;
  };
  v.addEventListener('timeupdate', () => {
    if (!isFinite(v.duration)) return;
    if (!seeking) $('seek').value = Math.round((v.currentTime / v.duration) * 1000);
    $('timeLabel').textContent = `${fmtTime(v.currentTime)} / ${fmtTime(v.duration)}`;
  });
  $('volume').oninput = () => {
    activeMovieEl().volume = Number($('volume').value);
  };
  $('friendVolume').oninput = () => {
    $('remoteCam').volume = Number($('friendVolume').value);
  };
  $('quality').onchange = () => tuneMovieSender();
  $('btnFullscreen').onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else $('stage').requestFullscreen().catch(() => {});
  };
  $('stage').ondblclick = (e) => {
    if (e.target.tagName === 'VIDEO') $('btnFullscreen').click();
  };
  $('btnStopMovie').onclick = () => stopMovie();
  $('btnShareFile').onclick = () => shareFile();
  $('btnShareScreen').onclick = () => shareScreen();
  $('btnShareSync').onclick = () => shareSync();

  // hide controls when the mouse rests
  let idleTimer;
  const stage = $('stage');
  stage.addEventListener('mousemove', () => {
    stage.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => S.mode && stage.classList.add('idle'), 2500);
  });
}

// --------------------------------------------------------------- room
function enterRoom() {
  show($('home'), false);
  show($('room'));
  $('messages').innerHTML = '';
  $('remoteName').textContent = 'Friend';
  S.peerName = 'Friend';
  mediaHelpShown = false;
  resetStage();
  updateRemoteCam();
  refreshLocalCam();
}

async function leaveRoom(reason) {
  signal({ type: 'bye' });
  await stopMovie(true);
  closePeer();
  if (S.role === 'host') await api.hostStop();
  if (S.ws) {
    S.ws.onclose = null;
    S.ws.close();
    S.ws = null;
  }
  stopLocalMedia();
  S.role = null;
  show($('room'), false);
  show($('home'));
  closeModal();
  homeError(reason || '');
}

// --------------------------------------------------------------- hosting
async function startHosting() {
  homeError('');
  S.name = saveName();
  $('btnHost').disabled = true;
  try {
    const r = await api.hostStart();
    if (!r.ok) return homeError(r.error || 'Could not start hosting.');
    S.role = 'host';
    await startLocalMedia();
    enterRoom();
    setStatus('Waiting for your friend to join…');
    show($('addressBox'));
    $('myAddress').textContent = 'checking…';
    $('routerState').textContent = 'Opening your router…';
    $('routerState').className = 'router';
    addSys('Send your friend the address shown at the top. They type it in "Join".');
    const net = await api.netCheck();
    S.net = net;
    if (S.role !== 'host') return;
    $('myAddress').textContent = net.publicIp || (net.localIps[0] || 'unknown');
    if (net.cgnat) {
      $('routerState').textContent = '⚠ Your internet provider shares your address with others';
      $('routerState').className = 'router warn';
    } else if (net.upnp.ok) {
      $('routerState').textContent = '✓ Router opened automatically';
      $('routerState').className = 'router ok';
    } else {
      $('routerState').textContent = '⚠ Router not opened automatically';
      $('routerState').className = 'router warn';
    }
  } finally {
    $('btnHost').disabled = false;
  }
}

function showNetworkHelp() {
  const net = S.net || { localIps: [], publicIp: null, cgnat: false };
  const lan = (net.localIps || []).join(', ') || 'this computer';
  const body = html(`
    <p>Your friend needs to reach this computer through your home router. The app tries to open the way automatically. If your friend sees <i>"Couldn't reach"</i>, do this once:</p>
    <ol>
      <li>Open your router's settings page in a browser. It's usually <code>192.168.1.1</code> or <code>192.168.0.1</code>; the password is often on a sticker on the router.</li>
      <li>Find <b>Port forwarding</b> (sometimes called <i>Virtual server</i>, <i>NAT</i> or under <i>Advanced</i>).</li>
      <li>Add two rules pointing to this computer (<code>${lan}</code>):<br>
        • <b>TCP</b> port <code>47100</code><br>
        • <b>UDP</b> ports <code>47100</code> to <code>47119</code></li>
      <li>Optionally turn on <b>UPnP</b> in the router instead, then click Leave and Host again.</li>
      <li>If Windows asks about the firewall for Watch Together, click <b>Allow</b>.</li>
    </ol>
    <p><b>Same Wi-Fi / same house?</b> Your friend can use <code>${(net.localIps || [])[0] || '192.168.x.x'}</code> instead.</p>
    ${net.cgnat ? '<p class="hint">Your internet provider shares one address between several homes, so port forwarding won\'t work. Let your friend host instead (you can still share the movie from your side), or use the tip below.</p>' : ''}
    <p><b>Still stuck?</b> Install a free "virtual LAN" app on both computers, such as <i>Tailscale</i> or <i>Radmin VPN</i>, join the same network, and use the address that app shows. It works without touching the router.</p>
  `);
  modal({ title: 'Letting your friend connect', body, buttons: [{ label: 'Got it', primary: true }] });
}

api.onHostEvent(async (ev) => {
  if (S.role !== 'host') return;
  if (ev.type === 'join-request') {
    const ok = await modal({
      title: `${ev.name} wants to join`,
      body: `Connection from ${ev.addr}. Only accept if this is your friend.`,
      buttons: [{ label: 'Decline', value: false, danger: true }, { label: 'Accept', value: true, primary: true }],
    });
    const accepted = await api.hostRespond(!!ok);
    if (!ok || !accepted) return;
    S.peerName = ev.name;
    $('remoteName').textContent = ev.name;
    signal({ type: 'hello-info', name: S.name });
    setStatus(`${ev.name} joined, connecting video…`);
    addSys(`${ev.name} joined.`);
    await startCallAsHost();
    signal({ type: 'cam', on: S.camOn && !!S.camTrack });
    signal({ type: 'mic', on: S.micOn && !!S.micTrack });
  } else if (ev.type === 'join-cancelled') {
    closeModal(false);
  } else if (ev.type === 'message') {
    handleSignal(ev.msg).catch(console.error);
  } else if (ev.type === 'peer-left') {
    addSys(`${S.peerName} left.`);
    await stopMovie(true);
    closePeer();
    S.peerName = 'Friend';
    $('remoteName').textContent = 'Friend';
    show($('remoteMicOff'), false);
    setStatus('Waiting for your friend to join…');
  }
});

// --------------------------------------------------------------- joining
function parseAddress(raw) {
  let s = String(raw || '').trim().replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
  if (!s) return null;
  let host = s;
  let port = S.port;
  const m = /^(.+):(\d{2,5})$/.exec(s);
  if (m && !s.startsWith('[')) {
    host = m[1];
    port = Number(m[2]);
  }
  return { host, port };
}

async function joinHost() {
  homeError('');
  S.name = saveName();
  const addr = parseAddress($('addrInput').value);
  if (!addr) return homeError('Type the address your friend sent you.');
  localStorage.setItem('lastAddr', $('addrInput').value.trim());
  $('btnJoin').disabled = true;
  $('btnJoin').textContent = 'Connecting…';

  let ws;
  try {
    ws = await new Promise((resolve, reject) => {
      const sock = new WebSocket(`ws://${addr.host}:${addr.port}`);
      const timer = setTimeout(() => {
        sock.close();
        reject(new Error('timeout'));
      }, 10000);
      sock.onopen = () => {
        clearTimeout(timer);
        resolve(sock);
      };
      sock.onerror = () => {
        clearTimeout(timer);
        reject(new Error('error'));
      };
    });
  } catch {
    $('btnJoin').disabled = false;
    $('btnJoin').textContent = 'Join';
    return homeError(
      `Couldn't reach ${addr.host}.\n` +
        '• Check the address is typed exactly as your friend sent it.\n' +
        '• Make sure your friend has pressed "Host" and the app is open.\n' +
        '• Your friend may need to open their router: they can click "Friend can\'t connect?" in their app.'
    );
  }
  $('btnJoin').disabled = false;
  $('btnJoin').textContent = 'Join';

  S.role = 'guest';
  S.ws = ws;
  S.hostAddr = addr.host;
  await startLocalMedia();
  enterRoom();
  show($('addressBox'), false);
  setStatus('Waiting for your friend to let you in…');
  ws.send(JSON.stringify({ type: 'hello', name: S.name }));

  ws.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    if (msg.type === 'accepted') {
      setStatus('Connecting video…');
      addSys('You joined. Say hi!');
    } else if (msg.type === 'declined') {
      leaveRoom('Your friend declined the connection.');
    } else if (msg.type === 'busy') {
      leaveRoom('Your friend is already watching with someone else.');
    } else {
      handleSignal(msg).catch(console.error);
    }
  };
  ws.onclose = () => {
    if (S.role === 'guest') leaveRoom('The session ended (your friend left or the connection dropped).');
  };
}

// --------------------------------------------------------------- misc UI
function saveName() {
  const n = $('nameInput').value.trim() || 'Me';
  localStorage.setItem('name', n);
  return n;
}

async function switchDevices() {
  await listDevices();
  const body = document.createElement('div');
  body.className = 'device-rows';
  const camSel = $('camSelect').cloneNode(true);
  const micSel = $('micSelect').cloneNode(true);
  camSel.value = $('camSelect').value;
  micSel.value = $('micSelect').value;
  const l1 = document.createElement('label');
  l1.append('Camera', camSel);
  const l2 = document.createElement('label');
  l2.append('Microphone', micSel);
  body.append(l1, l2);
  const ok = await modal({ title: 'Camera & microphone', body, buttons: [{ label: 'Cancel' }, { label: 'Use these', value: true, primary: true }] });
  if (!ok) return;
  $('camSelect').value = camSel.value;
  $('micSelect').value = micSel.value;
  localStorage.setItem('cam', camSel.value);
  localStorage.setItem('mic', micSel.value);
  const t = slots();
  if (S.camTrack) S.camTrack.stop();
  if (S.micTrack) S.micTrack.stop();
  S.camTrack = await getCamera();
  S.micTrack = await getMic();
  if (t.cam) await t.cam.sender.replaceTrack(S.camTrack).catch(() => {});
  if (t.mic) await t.mic.sender.replaceTrack(S.micTrack).catch(() => {});
  refreshLocalCam();
  signal({ type: 'cam', on: S.camOn && !!S.camTrack });
}

function init() {
  api.info().then((i) => {
    S.port = i.port;
    S.udpRange = i.udpRange;
  });
  $('nameInput').value = localStorage.getItem('name') || '';
  $('addrInput').value = localStorage.getItem('lastAddr') || '';
  $('btnHost').onclick = startHosting;
  $('btnJoin').onclick = joinHost;
  $('addrInput').addEventListener('keydown', (e) => e.key === 'Enter' && joinHost());
  $('camSelect').onchange = () => localStorage.setItem('cam', $('camSelect').value);
  $('micSelect').onchange = () => localStorage.setItem('mic', $('micSelect').value);
  $('btnLeave').onclick = () => leaveRoom();
  $('btnHelp').onclick = showNetworkHelp;
  $('btnCopyAddr').onclick = () => {
    navigator.clipboard.writeText($('myAddress').textContent).catch(() => {});
    $('btnCopyAddr').textContent = 'Copied!';
    setTimeout(() => ($('btnCopyAddr').textContent = 'Copy'), 1500);
  };
  $('btnMic').onclick = () => {
    if (!S.micTrack) return;
    S.micOn = !S.micOn;
    refreshLocalCam();
    signal({ type: 'mic', on: S.micOn });
  };
  $('btnCam').onclick = () => {
    if (!S.camTrack) return;
    S.camOn = !S.camOn;
    refreshLocalCam();
    signal({ type: 'cam', on: S.camOn });
  };
  $('btnDevices').onclick = switchDevices;
  $('chatForm').onsubmit = (e) => {
    e.preventDefault();
    const text = $('chatInput').value.trim();
    if (!text) return;
    if (!S.pc && S.role === 'host') {
      addSys('Your friend hasn\'t joined yet.');
      return;
    }
    signal({ type: 'chat', text });
    addChat('You', text, true);
    $('chatInput').value = '';
  };
  setupStageControls();
  listDevices();
}

init();
