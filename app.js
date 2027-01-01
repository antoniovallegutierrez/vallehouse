const SERVER = 'https://oulitev2.ouman.net';
const API = 'https://api.vallehouse.app';
const PV = 85, ECO = 23, STEP = 0.5;
const $ = id => document.getElementById(id);
let sock = null, nextId = 1, pending = {}, rooms = [], timers = {}, eco = 0, connecting = null, view = 'home';
let modeBusy = false, refreshing = false;
let socketLoading = null;
const spWrites = new Map();

function status(msg, err) { $('status').textContent = msg || ''; $('status').className = err ? 'err' : ''; }
function creds() { try { return JSON.parse(localStorage.getItem('uhome') || 'null'); } catch { return null; } }

async function hmacHex(key, msg) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function loadSocketClient() {
  if (typeof io === 'function') return Promise.resolve();
  if (socketLoading) return socketLoading;
  socketLoading = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const finish = error => {
      clearTimeout(timer); script.onload = script.onerror = null;
      if (error) { script.remove(); reject(error); } else resolve();
    };
    const timer = setTimeout(() => finish(new Error('timeout')), 15000);
    // Si el CDN sirviera otro archivo, el navegador lo rechaza por no coincidir la huella.
    script.src = 'https://cdn.socket.io/4.8.1/socket.io.min.js';
    script.integrity = 'sha384-mkQ3/7FUtcGyoppY6bz/PORYoGqOl7/aSUMn2ymDOJcapfS6PHqxhRTMh1RR0Q6+';
    script.crossOrigin = 'anonymous';
    script.onload = () => finish(typeof io === 'function' ? null : new Error('Sin cliente de calefacción'));
    script.onerror = () => finish(new Error('Sin cliente de calefacción'));
    document.head.appendChild(script);
  }).catch(e => { socketLoading = null; throw e; });
  return socketLoading;
}
function connect() {
  if (sock && sock.connected) return Promise.resolve();
  if (connecting) return connecting;
  const c = creds();
  connecting = (async () => {
    await loadSocketClient();
    const date = new Date().toISOString();
    const hmac = await hmacHex(c.pw, `${SERVER};${c.id};${date}`);
    if (sock) sock.close();
    sock = io(SERVER, { transports: ['websocket'], auth: { deviceid: c.id, date, hmac }, forceNew: true, reconnection: false });
    sock.on('message', m => {
      const r = JSON.parse(m), p = pending[r.id];
      if (!p) return;
      delete pending[r.id]; clearTimeout(p.t);
      r.error ? p.rej(new Error(JSON.stringify(r.error))) : p.res(r.result);
    });
    await new Promise((res, rej) => {
      sock.once('connect', res);
      sock.once('connect_error', e => rej(new Error('login')));
      setTimeout(() => rej(new Error('timeout')), 15000);
    });
  })().finally(() => { connecting = null; });
  return connecting;
}

function call(method, params) {
  return new Promise((res, rej) => {
    const id = nextId++;
    pending[id] = { res, rej, t: setTimeout(() => { delete pending[id]; rej(new Error('timeout')); }, 10000) };
    sock.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
}
async function read(ids) {
  await connect();
  const r = await call('read', { objects: ids.map(i => ({ id: String(i), properties: { [PV]: {} } })) });
  const out = {};
  for (const o of r.objects) out[o.id] = o.properties[PV] ? o.properties[PV].value : undefined;
  return out;
}
async function write(vals) {
  await connect();
  await call('write', { objects: Object.entries(vals).map(([id, v]) => ({ id: String(id), properties: { [PV]: { value: v } } })) });
}

async function discover() {
  const s = await read([38]);
  const ctrls = [0, 1, 2, 3].filter(c => s['38'] & (1 << c));
  const tp = await read(ctrls.map(c => 60 + 500 * c + 3));
  rooms = [];
  for (const c of ctrls) for (let k = 0; k < 12; k++)
    if (tp[60 + 500 * c + 3] & (1 << k)) rooms.push({ base: 80 + 500 * c + 40 * k });
}

async function refresh() {
  if (modeBusy || refreshing) return;
  refreshing = true;
  status('Actualizando…');
  try {
    if (!rooms.length) await discover();
    const ids = [ECO];
    for (const r of rooms) ids.push(r.base + 7, r.base + 8, r.base + 11, r.base + 15, r.base + 25, r.base + 29);
    const v = await read(ids);
    eco = Number(v[ECO]);
    for (const r of rooms) {
      Object.assign(r, { min: +v[r.base + 7], max: +v[r.base + 8], temp: +v[r.base + 25],
        demand: +v[r.base + 15] > 0, name: String(v[r.base + 29] || 'Sala').trim() });
      if (!timers[r.base]) r.sp = +v[r.base + 11];
    }
    render();
    status('Actualizado ' + new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }));
  } catch (e) {
    if (e.message === 'login') { status('Error de acceso a la calefacción', true); }
    else status('Sin conexión con el servidor. Pulsa ↻ para reintentar.', true);
  } finally { refreshing = false; }
}

let sel = null, dragging = false;
const LO = 10, HI = 30, RAD = 128, A0 = -135, SW = 270;
const pt = (a, r = RAD) => [150 + r * Math.sin(a * Math.PI / 180), 150 - r * Math.cos(a * Math.PI / 180)];
const arc = (a1, a2, r = RAD) => { const [x1, y1] = pt(a1, r), [x2, y2] = pt(a2, r); return `M${x1} ${y1}A${r} ${r} 0 ${a2 - a1 > 180 ? 1 : 0} 1 ${x2} ${y2}`; };
const t2a = t => A0 + (Math.min(HI, Math.max(LO, t)) - LO) / (HI - LO) * SW;
(() => {
  let s = '';
  for (let i = 0; i <= 80; i++) { const a = A0 + i * SW / 80, [x1, y1] = pt(a, 106), [x2, y2] = pt(a, i % 10 ? 112 : 117); s += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`; }
  $('dticks').innerHTML = s;
  $('dtrack').setAttribute('d', arc(A0, A0 + SW));
})();
function cur() { return rooms.find(r => r.base === sel) || rooms[0]; }
function drawDial() {
  const r = cur(), svg = $('dial');
  if (!r) return;
  sel = r.base;
  const a = t2a(r.sp), [kx, ky] = pt(a), [cx, cy] = pt(t2a(r.temp), 112);
  $('dval').setAttribute('d', arc(A0, Math.max(A0 + 0.01, a)));
  $('dknob').setAttribute('cx', kx); $('dknob').setAttribute('cy', ky);
  $('dcur').setAttribute('cx', cx); $('dcur').setAttribute('cy', cy);
  $('dsp').textContent = r.sp.toFixed(1);
  $('dlabel').textContent = r.name;
  $('dnow').textContent = 'Ahora ' + r.temp.toFixed(1) + '°' + (r.demand ? ' · calentando' : '');
  svg.classList.toggle('eco', eco === 1);
  svg.classList.toggle('heat', r.demand || r.sp > r.temp + 0.2);
  svg.classList.toggle('pending', !!timers[r.base]);
}
function render() {
  $('home').classList.toggle('on', eco !== 1);
  $('away').classList.toggle('on', eco === 1);
  const box = $('rooms'), c = cur(); box.innerHTML = '';
  for (const r of rooms) {
    const d = document.createElement('button');
    d.className = 'rcard' + (c && r.base === c.base ? ' sel' : '');
    d.innerHTML = `<div class="name"></div><div class="temp">${r.temp.toFixed(1)}° → <b>${r.sp.toFixed(1)}°</b>${r.demand ? ' 🔥' : ''}</div><div class="tl"></div>`;
    d.querySelector('.name').textContent = r.name;
    d.onclick = () => { sel = r.base; render(); };
    drawSegs(d.querySelector('.tl'), sched.filter(x => x.base === r.base), new Date().getDay(), null);
    box.appendChild(d);
  }
  drawDial();
  renderSched();
}
function setSp(r, v) {
  if (modeBusy) return;
  const lo = r.min > 0 ? r.min : 5, hi = r.max > 0 ? r.max : 35;
  v = Math.min(hi, Math.max(lo, Math.round(v / STEP) * STEP));
  if (v === r.sp) return;
  if (navigator.vibrate) navigator.vibrate(4);
  r.sp = v;
  clearTimeout(timers[r.base]);
  const timer = setTimeout(async () => {
    const previous = spWrites.get(r.base);
    // Keep writes for one room in order, and skip targets superseded while waiting.
    const save = (async () => {
      if (previous) await previous.catch(() => {});
      if (timers[r.base] !== timer) return;
      const target = r.sp;
      await write({ [r.base + 11]: target });
      try { await api('/heating/fix', { method: 'POST', body: JSON.stringify({ temps: { [r.base + 11]: target }, update: true }) }); }
      catch { status('Temperatura enviada, pero no se pudo actualizar la comprobación pendiente. Revisa la sala en unos minutos.', true); return; }
      status('Guardado: ' + r.name + ' ' + target.toFixed(1) + '°');
      logAct('cambió ' + r.name + ' a ' + target.toFixed(1) + '°');
    })();
    spWrites.set(r.base, save);
    try { await save; }
    catch { status('No se pudo guardar el cambio', true); }
    finally {
      if (spWrites.get(r.base) === save) spWrites.delete(r.base);
      if (timers[r.base] === timer) { delete timers[r.base]; render(); }
    }
  }, 900);
  timers[r.base] = timer;
  drawDial();
}
function change(r, delta) { setSp(r, r.sp + delta); }
function dialAt(e, start) {
  const b = $('dial').getBoundingClientRect();
  const x = (e.clientX - b.left) / b.width * 300 - 150, y = (e.clientY - b.top) / b.height * 300 - 150;
  if (start && Math.hypot(x, y) < 80) return false;
  let a = Math.atan2(x, -y) * 180 / Math.PI;
  if (a > 135) a = 135; else if (a < -135) a = -135;
  setSp(cur(), LO + (a - A0) / SW * (HI - LO));
  return true;
}
$('dial').addEventListener('pointerdown', e => { if (cur() && dialAt(e, true)) { dragging = true; $('dial').setPointerCapture(e.pointerId); } });
$('dial').addEventListener('pointermove', e => { if (dragging) dialAt(e); });
$('dial').addEventListener('pointerup', () => { dragging = false; });
$('dial').addEventListener('pointercancel', () => { dragging = false; });
$('dminus').onclick = () => cur() && change(cur(), -STEP);
$('dplus').onclick = () => cur() && change(cur(), STEP);
async function setEco(v) {
  if (modeBusy || refreshing || Object.keys(timers).length) return status('Espera a que termine el cambio anterior.', true);
  modeBusy = true; $('home').disabled = true; $('away').disabled = true;
  const t = v ? 15 : 19;
  let active = {};
  status('Cambiando modo…');
  try {
    if (!rooms.length) await discover();
    if (!v) {
      try { sched = (await api('/sched')).entries || []; schedErr = ''; } catch {}
      active = activeSchedTemps(sched);
    }
    await write({ [ECO]: v });
    // The module rewrites every room setpoint about a minute after the mode changes: ours must land
    // after it, and the worker keeps checking for later room updates for a few minutes.
    await new Promise(r => setTimeout(r, 3000));
    const vals = {};
    for (const r of rooms) vals[r.base + 11] = active[r.base] ? active[r.base].temp : t;
    await write(vals);
    try { await api('/heating/fix', { method: 'POST', body: JSON.stringify({ temps: vals }) }); }
    catch { logAct('aviso: no pudo programarse la reposición de consignas tras el cambio de modo'); }
    status('Comprobando temperaturas…');
    for (let i = 0; i < 3; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const got = await read(Object.keys(vals));
      const missing = Object.fromEntries(Object.entries(vals).filter(([id, n]) => !Number.isFinite(Number(got[id])) || Math.abs(Number(got[id]) - n) > 0.05));
      if (Object.keys(missing).length) await write(missing);
    }
    await new Promise(r => setTimeout(r, 2000));
    const got = await read([ECO, ...Object.keys(vals)]);
    if (Number(got[ECO]) !== v) throw new Error('modo sin confirmar');
    if (Object.entries(vals).some(([id, n]) => !Number.isFinite(Number(got[id])) || Math.abs(Number(got[id]) - n) > 0.05)) throw new Error('temperaturas sin confirmar');
    eco = v; for (const r of rooms) r.sp = vals[r.base + 11]; render();
    const byPlan = rooms.filter(r => active[r.base]).map(r => r.name + ' ' + active[r.base].temp + '°').join(', ');
    status((v ? 'Modo ECO' : 'Modo en casa') + ': todas las habitaciones a ' + t + '°' + (byPlan ? ' salvo ' + byPlan + ' por horario' : ''));
    logAct((v ? 'activó ECO' : 'quitó ECO') + ' (todas a ' + t + '°' + (byPlan ? ' salvo ' + byPlan + ' por horario' : '') + ')');
  } catch { status('No se pudo confirmar el modo y sus temperaturas. Actualiza para comprobarlo.', true); }
  finally { modeBusy = false; $('home').disabled = false; $('away').disabled = false; }
}
function showView(v) {
  if (v !== view) for (const c of apiStreams) c.abort();
  if ((v === 'admin' || v === 'audit' || v === 'access' || v === 'alarmcfg' || v === 'notifycfg' || v === 'notioncfg') && session()?.user !== 'antonio') v = 'home';
  if (v !== 'heating' && !scheduleSaving) { $('schedForm').hidden = true; scEditing = null; }
  if (v !== 'portal' && !scheduleSaving) { $('cmForm').hidden = true; cmEditing = null; }
  view = v;
  $('v_home').hidden = v !== 'home';
  $('v_admin').hidden = v !== 'admin';
  $('v_alarm').hidden = v !== 'alarm';
  $('v_alarmcfg').hidden = v !== 'alarmcfg';
  $('v_notifycfg').hidden = v !== 'notifycfg';
  $('v_google').hidden = v !== 'google';
  $('v_heating').hidden = v !== 'heating';
  $('v_portal').hidden = v !== 'portal';
  $('v_tedee').hidden = v !== 'tedee';
  $('v_audit').hidden = v !== 'audit';
  $('v_access').hidden = v !== 'access';
  $('v_switchbot').hidden = v !== 'switchbot';
  $('v_awning').hidden = v !== 'awning';
  $('v_shelly').hidden = v !== 'shelly';
  $('v_smoke').hidden = v !== 'smoke';
  $('v_lights').hidden = v !== 'lights';
  $('v_notifications').hidden = v !== 'notifications';
  $('v_freezer').hidden = v !== 'freezer';
  $('v_notion').hidden = v !== 'notion';
  $('v_notioncfg').hidden = v !== 'notioncfg';
  $('v_velux').hidden = v !== 'velux';
  $('v_miele').hidden = v !== 'miele';
  $('v_placa').hidden = v !== 'placa';
  $('v_lavavajillas').hidden = v !== 'lavavajillas';
  $('back').hidden = v === 'home';
  $('refresh').hidden = !['heating', 'shelly', 'lights', 'freezer', 'miele', 'placa', 'lavavajillas', 'velux', 'google', 'smoke', 'notion'].includes(v);
  $('refresh').disabled = mieleView(v) ? mieleLoading || mieleBusy : v === 'freezer' ? fzLoading : (v === 'shelly' || v === 'lights') && (shLoading || shBusy);
}

function setDot(v, state) {
  const d = document.querySelector('.card[data-v="' + v + '"] .dot');
  if (!d) return;
  d.hidden = state === null;
  d.className = 'dot' + (state === 'on' ? ' on' : state === 'alarm' ? ' alarm' : '');
}
let homeGeneration = 0;
async function homeStatus() {
  const s = session(); if (!s) return;
  const generation = ++homeGeneration;
  const current = () => generation === homeGeneration && session()?.token === s.token;
  const dot = (v, state) => { if (current()) setDot(v, state); };
  (async () => {
    try {
      const saved = localStorage.getItem('vh_freezer:' + s.user);
      let id = saved;
      if (!id) {
        const ms = (await api('/switchbot/meters')).meters || [];
        const m = ms.find(x => /congel|freezer/i.test(x.name)) || ms.find(x => x.cloud);
        if (!m) { if (current()) $('fzCard').textContent = '—'; return; }
        id = m.deviceId;
      }
      const meter = (await api('/switchbot/meters?id=' + encodeURIComponent(id))).meter;
      if (current() && localStorage.getItem('vh_freezer:' + s.user) === saved) fzCard(meter);
    } catch (e) { if (e.message !== 'login' && current()) $('fzCard').textContent = '—'; }
  })();
  (async () => {
    try {
      if (!rooms.length) await discover();
      const ids = rooms.map(r => r.base + 15);
      const v = await read(ids);
      dot('heating', ids.some(id => +v[id] > 0) ? 'on' : 'off');
    } catch { dot('heating', null); }
  })();
  (async () => {
    const bar = $('co2Bar');
    try {
      const d = await api('/velux');
      if (!current()) return;
      const list = (d.homes || []).flatMap(h => h.rooms || []).filter(r => Number.isFinite(r.co2)).sort((a, b) => a.name.localeCompare(b.name, 'es'));
      bar.replaceChildren();
      if (!list.length) { bar.hidden = true; return; }
      const label = document.createElement('span'); label.textContent = 'CO₂'; bar.appendChild(label);
      for (const r of list) {
        const i = document.createElement('span');
        i.className = 'co2i ' + (r.co2 < 800 ? 'ok' : r.co2 < 1000 ? 'mid' : 'bad');
        i.textContent = r.name + ' ' + Math.round(r.co2);
        bar.appendChild(i);
      }
      bar.hidden = false;
    } catch (e) { if (e.message !== 'login' && current()) bar.hidden = true; }
  })();
  (async () => {
    try { dot('portal', (await api('/cmode')).active ? 'on' : 'off'); }
    catch (e) { if (e.message !== 'login') dot('portal', null); }
  })();
  (async () => {
    try {
      const ds = await shellySnapshot();
      if (!current()) return;
      renderShelly();
      dot('lights', ds.some(d => d.switches.some(s => s.on)) ? 'on' : 'off');
      dot('shelly', ds.some(d => d.flood === true) ? 'alarm' : ds.some(shSensor) ? 'on' : 'off');
      dot('smoke', ds.some(d => d.smoke === true) ? 'alarm' : ds.some(d => d.smoke !== null) ? 'on' : 'off');
    } catch (e) { if (e.message !== 'login') { dot('lights', null); dot('shelly', null); dot('smoke', null); } }
  })();
  (async () => {
    try {
      if (!pushSupported()) return dot('notifications', null);
      const granted = Notification.permission === 'granted';
      const sub = pushSub || await (await pushRegistration()).pushManager.getSubscription();
      let active = false;
      if (sub && granted) active = !!(await api('/push/status', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) })).active;
      if (!active && granted && !pushOff()) active = await enablePush(false);
      dot('notifications', active ? 'on' : 'off');
    } catch (e) { if (e.message !== 'login') dot('notifications', null); }
  })();
  (async () => {
    try { await placaStatus(); }
    catch (e) { if (e.message !== 'login' && current()) $('placaState').textContent = '—'; }
  })();
  (async () => {
    try {
      const data = await api('/miele/lavavajillas');
      if (!current()) return;
      const d = data.connected ? data.dw : null;
      dot('miele', !data.connected || !Array.isArray(data.laundry) ? null : data.laundry.some(mieleRunning) ? 'on' : 'off');
      $('dwCard').textContent = !data.connected ? 'Cuenta sin conectar' : !d ? 'No encontrado' : [d.status, d.program, Number.isFinite(d.remaining) ? d.remaining + ' min restantes' : ''].filter(Boolean).join(' · ');
    } catch (e) { if (e.message !== 'login' && current()) { $('dwCard').textContent = 'No disponible'; setDot('miele', null); } }
  })();
}
// Miele: 5 en uso, 6 pausa, 11 retención de aclarado.
function mieleRunning(x) {
  if (Number.isInteger(x.statusRaw)) return [5, 6, 11].includes(x.statusRaw);
  return /en uso|en funcionamiento|paus/i.test(x.status || '');
}
function placaOn(hob) {
  if (Number.isInteger(hob.statusRaw)) {
    if (hob.statusRaw === 5) return true;
    if ([1, 2, 7, 148].includes(hob.statusRaw)) return false;
    return null;
  }
  const t = (hob.status || '').toLowerCase();
  if (/en uso|encendid|paus/.test(t)) return true;
  if (/apagad|espera|fin|sin conex|no conect/.test(t)) return false;
  return null;
}
async function placaStatus() {
  const el = $('placaState');
  const s = session(); if (!s) return;
  const { r, d } = await apiFetch('/miele/placa', { headers: { authorization: 'Bearer ' + s.token } });
  if (r.status === 401) { status('Vuelve a entrar con tu usuario', true); showLogin(); throw new Error('login'); }
  if (!r.ok || d.error) throw new Error(d.error || r.status);
  const hob = d.connected ? d.hob : null;
  const on = hob ? placaOn(hob) : null;
  el.classList.toggle('on', on === true);
  el.textContent = !hob ? '—' : on === true ? 'ENCENDIDA' : on === false ? 'Apagada' : 'Sin datos';
}
function showLogin() { $('login').hidden = false; $('main').hidden = true; $('back').hidden = true; $('refresh').hidden = true; alSet(null); renderAlarm(); cmReset(); }
function showMain() {
  $('login').hidden = true; $('main').hidden = false; showView('home'); status('');
  const s = session();
  $('cardadmin').hidden = !s || s.user !== 'antonio';
  homeStatus(); loadAlarm();
}

function logAct(a) {
  const s = session(); if (!s) return;
  apiFetch('/log', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.token }, body: JSON.stringify({ action: a }) }).catch(() => {});
}

let stepTok = null, stepWait = null, inviteCode = null;
const needsStep = (path, opts) => (path === '/alarm' && opts.method === 'POST') || path === '/open' || path === '/audit' || path.startsWith('/admin/') || path === '/tedee/action' || (path === '/cmode' && opts.method === 'POST');
function deviceLabel() {
  const ua = navigator.userAgent;
  const d = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Aparato';
  return d + ' · ' + new Date().toLocaleDateString('es-ES');
}
function credGet(d) {
  return navigator.credentials.get({ publicKey: {
    challenge: b64uDec(d.challenge), rpId: d.rpId,
    allowCredentials: (d.allowCredentials || []).map(c => ({ type: 'public-key', id: b64uDec(c.id) })),
    userVerification: 'required', timeout: 60000
  } });
}
const assertionBody = cred => JSON.stringify({ id: cred.id, clientDataJSON: b64u(cred.response.clientDataJSON), authenticatorData: b64u(cred.response.authenticatorData), signature: b64u(cred.response.signature), userHandle: cred.response.userHandle ? b64u(cred.response.userHandle) : null });
function startSession(d) {
  localStorage.setItem('vh', JSON.stringify({ token: d.token, user: d.user }));
  localStorage.setItem('uhome', JSON.stringify(d.uponor));
  stepTok = d.step ? { t: d.step, exp: d.exp, user: d.user } : null;
  rooms = []; if (sock) { sock.close(); sock = null; }
  showMain();
}
// Face ID needs a fresh tap on iPhone, so the confirmation always starts from a button in this dialog.
function stepUp(lock = false) {
  if (stepWait) return stepWait;
  stepWait = new Promise(resolve => {
    const box = document.createElement('div'); box.id = 'stepBox'; if (lock) box.className = 'lock';
    box.innerHTML = lock
      ? '<div><img src="icon.png?v=2" alt=""><p><b>Valle\'s House</b></p><p class="msg">Abriendo Face ID…</p><button type="button" class="go" hidden>Usar Face ID</button></div>'
      : '<div><p>Para continuar, confirma que eres tú.</p><button type="button" class="go">Confirmar con Face ID</button><button type="button" class="no">Cancelar</button></div>';
    document.body.appendChild(box);
    const go = box.querySelector('.go');
    const done = ok => { box.remove(); stepWait = null; resolve(ok); };
    if (!lock) box.querySelector('.no').onclick = () => done(false);
    const msg = box.querySelector('.msg');
    const run = async auto => {
      const s = session(); if (!s) return done(false);
      go.disabled = true;
      try {
        const st = await apiFetchOnce('/webauthn/step/start', { method: 'POST', headers: { authorization: 'Bearer ' + s.token } });
        if (st.r.status === 401) { done(false); return showLogin(); }
        if (st.d.allowCredentials && !st.d.allowCredentials.length) { done(false); status('Este aparato ya no está registrado. Pide una invitación a Antonio.', true); return showLogin(); }
        if (!st.r.ok || st.d.error) throw new Error(st.d.error || st.r.status);
        const cred = await credGet(st.d);
        const fin = await apiFetchOnce('/webauthn/step/finish', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.token }, body: assertionBody(cred) });
        if (!fin.r.ok || fin.d.error) throw new Error(fin.d.error || fin.r.status);
        stepTok = { t: fin.d.step, exp: fin.d.exp, user: s.user };
        done(true);
      } catch (e) {
        go.disabled = false;
        if (lock) { go.hidden = false; msg.textContent = 'Pulsa el botón para usar Face ID'; }
        // iPhone may refuse Face ID without a tap; then the button is the fallback, with no error message.
        if (auto && e.name === 'NotAllowedError') return;
        status(e.name === 'NotAllowedError' ? 'Face ID cancelado. Pulsa de nuevo para reintentar.' : 'No se pudo confirmar: ' + (e.message || 'error'), true);
      }
    };
    go.onclick = () => run(false);
    if (lock) run(true);
  });
  return stepWait;
}
async function apiFetch(path, opts = {}) {
  const res = await apiFetchOnce(path, opts);
  if (res.r.status !== 403 || res.d?.error !== 'reauth') return res;
  stepTok = null;
  if (!await stepUp()) return { r: { ok: false, status: 403 }, d: { error: 'Confirmación con Face ID cancelada' } };
  return apiFetchOnce(path, opts);
}
async function apiFetchOnce(path, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const headers = { ...(opts.headers || {}) };
  if (needsStep(path, opts) && stepTok && stepTok.user === session()?.user && stepTok.exp - 10000 > Date.now()) headers['x-step'] = stepTok.t;
  try {
    const r = await fetch(API + path, { ...opts, headers, signal: controller.signal });
    const d = await r.json();
    return { r, d };
  } catch (e) {
    if (controller.signal.aborted) throw new Error('La conexión tarda demasiado. Comprueba el estado antes de repetir una orden.');
    throw e;
  } finally { clearTimeout(timer); }
}
const apiReads = new Map();
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uDec = s => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - String(s).length % 4) % 4)), c => c.charCodeAt(0));
async function registerDevice(payload) {
  const st = await apiFetchOnce('/webauthn/register/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  if (!st.r.ok || st.d.error) throw new Error(st.d.error || st.r.status);
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: b64uDec(st.d.challenge), rp: st.d.rp,
    user: { id: b64uDec(st.d.user.id), name: st.d.user.name, displayName: st.d.user.displayName },
    pubKeyCredParams: st.d.pubKeyCredParams,
    authenticatorSelection: st.d.authenticatorSelection,
    excludeCredentials: (st.d.excludeCredentials || []).map(c => ({ type: 'public-key', id: b64uDec(c.id) })),
    attestation: 'none', timeout: st.d.timeout || 60000
  } });
  if (!cred) throw new Error('Registro cancelado');
  const fin = await apiFetchOnce('/webauthn/register/finish', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: cred.id, clientDataJSON: b64u(cred.response.clientDataJSON), attestationObject: b64u(cred.response.attestationObject), device: deviceLabel() }) });
  if (!fin.r.ok || fin.d.error) throw new Error(fin.d.error || fin.r.status);
  startSession(fin.d);
  status('Aparato registrado. A partir de ahora entra con Face ID o con la huella.');
}
async function api(path, opts = {}) {
  const s = session();
  if (!s) { showLogin(); throw new Error('login'); }
  const key = s.token + ':' + path;
  if ((!opts.method || opts.method === 'GET') && apiReads.has(key)) return apiReads.get(key);
  const request = apiRequest(path, opts, s);
  if (!opts.method || opts.method === 'GET') {
    apiReads.set(key, request);
    try { return await request; } finally { if (apiReads.get(key) === request) apiReads.delete(key); }
  }
  return request;
}
async function apiRequest(path, opts, s) {
  const { r, d } = await apiFetch(path, { ...opts, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.token } });
  if (session()?.token !== s.token) throw new Error('login');
  if (r.status === 401) { status('Vuelve a entrar con tu usuario', true); showLogin(); throw new Error('login'); }
  if (!r.ok || d.error) throw new Error(d.error || r.status);
  return d;
}
let vxBusy = false, vxLoading = false, vxHomes = [], vxOpen = new Set(), vxHist = {};
async function loadVelux() {
  if (vxLoading) return;
  vxLoading = true; $('refresh').disabled = true;
  const box = $('vxBox');
  try {
    const d = await api('/velux');
    if (!d.configured) { box.innerHTML = '<div class="alog">Falta conectar VELUX ACTIVE: Antonio tiene que añadir los secretos VELUX_USER y VELUX_PASS en Cloudflare.</div>'; return; }
    vxHomes = d.homes || [];
    if (!vxBusy) renderVelux();
  } catch (e) {
    if (e.message !== 'login') { const m = document.createElement('div'); m.className = 'alog'; m.textContent = 'No se pudo cargar Velux: ' + e.message; box.replaceChildren(m); }
  } finally { vxLoading = false; if (view === 'velux') $('refresh').disabled = false; }
}
async function vxSend(h, body, label) {
  if (vxBusy) return;
  vxBusy = true; for (const b of $('vxBox').querySelectorAll('button,input')) b.disabled = true; status(label + '…');
  try {
    await api('/velux/cmd', { method: 'POST', body: JSON.stringify({ home: h.id, tz: h.timezone, ...body }) });
    status(label + ': hecho');
    for (const ms of [4000, 15000, 35000]) setTimeout(() => { if (view === 'velux' && !vxBusy) loadVelux(); }, ms);
  } catch (e) { if (e.message !== 'login') status(label + ': ' + e.message, true); }
  finally { vxBusy = false; for (const b of $('vxBox').querySelectorAll('button,input')) b.disabled = false; }
}
async function vxHistory(r, holder) {
  holder.textContent = 'Cargando las últimas 24 horas…';
  try {
    const d = await api('/velux/history?bridge=' + encodeURIComponent(r.sensor.bridge) + '&module=' + encodeURIComponent(r.sensor.id));
    vxHist[r.id] = d.points || [];
    vxChart(vxHist[r.id], holder);
  } catch (e) { if (e.message !== 'login') holder.textContent = 'No se pudo cargar la gráfica: ' + e.message; }
}
function vxChart(points, holder) {
  holder.replaceChildren();
  const defs = [['temperature', 'Temperatura', '°C', '#f97316', 1], ['humidity', 'Humedad', '%', '#38bdf8', 0], ['co2', 'CO₂', 'ppm', '#a3e635', 0]];
  for (const [k, label, unit, color, dec] of defs) {
    const pts = points.filter(p => p[k] != null);
    if (pts.length < 2) continue;
    const vals = pts.map(p => p[k]), min = Math.min(...vals), max = Math.max(...vals), t0 = pts[0].t, t1 = pts.at(-1).t;
    const xy = pts.map(p => ((p.t - t0) / Math.max(1, t1 - t0) * 300).toFixed(1) + ',' + (56 - (p[k] - min) / Math.max(1e-9, max - min) * 50).toFixed(1)).join(' ');
    const w = document.createElement('div'); w.className = 'vxch';
    const head = document.createElement('small'); head.textContent = label + ' · mín ' + min.toFixed(dec) + ' ' + unit + ' · máx ' + max.toFixed(dec) + ' ' + unit;
    w.appendChild(head);
    w.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 300 60" preserveAspectRatio="none"><polyline fill="none" stroke="' + color + '" stroke-width="2" vector-effect="non-scaling-stroke" points="' + xy + '"/></svg>');
    holder.appendChild(w);
  }
  if (!holder.children.length) holder.textContent = 'Velux no tiene datos de las últimas 24 horas para esta habitación.';
}
function renderVelux() {
  const box = $('vxBox'); box.replaceChildren();
  const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
  const btn = (txt, fn, cls) => { const b = el('button', cls || '', txt); b.type = 'button'; b.onclick = fn; return b; };
  const posText = c => !c.online ? 'Sin conexión' : c.position == null ? 'Posición desconocida' : c.target != null && c.target !== c.position && c.target >= 0 ? (c.target > c.position ? 'Subiendo' : 'Bajando') + ' al ' + c.target + ' %' : c.position === 0 ? 'Cerrada' : c.position === 100 ? 'Abierta' : 'Abierta al ' + c.position + ' %';
  const kindName = { shutter: 'Persiana', awning_blind: 'Toldo exterior', venetian_blind: 'Veneciana', blind: 'Estor', window: 'Ventana' };
  for (const h of vxHomes) {
    if (vxHomes.length > 1) box.appendChild(el('h3', '', h.name));
    const top = el('div', 'vxc');
    const gw = h.gateways.map(g => g.name + ': ' + (g.online ? 'conectada' : 'sin conexión') + (g.raining ? ' · está lloviendo' : '') + (g.locked ? ' · modo ausente activo' : '')).join(' · ');
    top.append(el('b', '', 'Toda la casa'), el('small', '', gw || 'Pasarela'));
    const all = h.covers.filter(c => c.online && c.bridge);
    const row = el('div', 'bar');
    row.append(
      btn('Todo arriba', () => vxSend(h, { action: 'position', position: 100, covers: all }, 'Subir todas')),
      btn('Todo abajo', () => vxSend(h, { action: 'position', position: 0, covers: all }, 'Bajar todas')),
      btn('Parar todo', () => h.gateways[0] && vxSend(h, { action: 'stopall', bridge: h.gateways[0].id }, 'Parar todas')));
    top.appendChild(row); box.appendChild(top);
    const groups = h.rooms.map(r => ({ r, covers: h.covers.filter(c => c.roomId === r.id) })).filter(g => g.covers.length || g.r.temperature != null || g.r.co2 != null || g.r.humidity != null);
    const loose = h.covers.filter(c => !h.rooms.some(r => r.id === c.roomId));
    if (loose.length) groups.push({ r: { id: '_', name: 'Otros', sensor: null }, covers: loose });
    for (const { r, covers } of groups) {
      const card = el('div', 'vxc vxroom');
      card.appendChild(el('h3', '', r.name));
      const g = el('div', 'vxg');
      const add = (label, v, cls) => { if (v != null) { const c = el('div', cls || ''); c.append(el('span', 'vxv', v), el('small', '', label)); g.appendChild(c); } };
      add('Temperatura', r.temperature != null ? r.temperature.toFixed(1) + ' °C' : null);
      add('Humedad', r.humidity != null ? r.humidity + ' %' : null);
      if (r.co2 != null) add(r.co2 < 800 ? 'CO₂ · bueno' : r.co2 < 1200 ? 'CO₂ · aceptable' : 'CO₂ · ventila', r.co2 + ' ppm', r.co2 < 800 ? 'ok' : r.co2 < 1200 ? 'mid' : 'bad');
      add('Luz', r.lux != null ? r.lux + ' lx' : null);
      add('Calidad del aire', r.airQuality != null ? (['Excelente', 'Buena', 'Aceptable', 'Mala', 'Muy mala'][r.airQuality] || r.airQuality) : null);
      if (g.children.length) card.appendChild(g);
      if (r.sensor) {
        card.appendChild(el('small', '', 'Sensor ' + (r.sensor.online ? 'conectado' : 'sin conexión') + (r.sensor.battery ? ' · batería ' + r.sensor.battery : '')));
        const hold = el('div', 'vxhist');
        const open = vxOpen.has(r.id);
        const t = btn(open ? 'Ocultar las últimas 24 h' : 'Ver las últimas 24 h', () => { if (vxOpen.has(r.id)) vxOpen.delete(r.id); else vxOpen.add(r.id); renderVelux(); }, 'small');
        card.append(t, hold);
        if (open) vxHist[r.id] ? vxChart(vxHist[r.id], hold) : vxHistory(r, hold);
      }
      for (const c of covers) {
        const p = el('div', 'vxp');
        p.append(el('b', '', c.name), el('small', '', (kindName[c.kind] || 'Persiana') + ' · ' + posText(c)));
        const bar = el('div', 'bar');
        bar.append(
          btn('Subir', () => vxSend(h, { action: 'position', position: 100, id: c.id, bridge: c.bridge, name: c.name }, 'Subir ' + c.name)),
          btn('Parar', () => vxSend(h, { action: 'stop', id: c.id, bridge: c.bridge, name: c.name }, 'Parar ' + c.name)),
          btn('Bajar', () => vxSend(h, { action: 'position', position: 0, id: c.id, bridge: c.bridge, name: c.name }, 'Bajar ' + c.name)));
        const range = el('input'); range.type = 'range'; range.min = 0; range.max = 100; range.step = 5; range.value = c.position ?? 0;
        range.setAttribute('aria-label', 'Posición de ' + c.name);
        const rv = el('small', 'vxrv', 'Posición: ' + (c.position ?? '—') + ' %');
        range.oninput = () => { rv.textContent = 'Posición: ' + range.value + ' %'; };
        range.onchange = () => vxSend(h, { action: 'position', position: +range.value, id: c.id, bridge: c.bridge, name: c.name }, c.name + ' al ' + range.value + ' %');
        const presets = el('div', 'vxpre');
        for (const v of [25, 50, 75]) presets.appendChild(btn(v + ' %', () => vxSend(h, { action: 'position', position: v, id: c.id, bridge: c.bridge, name: c.name }, c.name + ' al ' + v + ' %'), 'small'));
        const more = el('div', 'vxpre');
        if (c.silent != null) more.appendChild(btn('Modo silencioso: ' + (c.silent ? 'sí' : 'no'), () => vxSend(h, { action: 'silent', on: !c.silent, id: c.id, bridge: c.bridge, name: c.name }, (c.silent ? 'Desactivar' : 'Activar') + ' modo silencioso'), 'small'));
        more.appendChild(btn('Identificar', () => vxSend(h, { action: 'identify', id: c.id, bridge: c.bridge, name: c.name }, 'Identificar ' + c.name), 'small'));
        p.append(bar, rv, range, presets, more);
        if (!c.online) for (const b of p.querySelectorAll('button,input')) b.disabled = true;
        card.appendChild(p);
      }
      box.appendChild(card);
    }
    if (h.switches.length) {
      const s = el('div', 'vxc'); s.appendChild(el('b', '', 'Interruptores de salida'));
      for (const x of h.switches) s.appendChild(el('small', '', x.name + (x.battery ? ' · batería ' + x.battery : '')));
      box.appendChild(s);
    }
  }
  if (!vxHomes.length) box.appendChild(el('div', 'alog', 'Tu cuenta de VELUX ACTIVE no tiene ninguna casa.'));
}
let tdLocks = [], tdBusy = false, tdLoading = false;
const tdHistories = new Map(), tdHistoryLoading = new Set(), tdHistoryOpen = new Set();
function tedeeCanSend(lock, action) {
  return !tdBusy && !tdLoading && lock.connected && lock.canOperate !== false && [2, 3, 6, 7].includes(lock.state)
    && !(action === 'lock' && lock.doorState === 2)
    && !(['unlock', 'pull'].includes(action) && lock.canPull === false)
    && !(action === 'pull' && ![2, 7].includes(lock.state));
}
function tedeeEventLabel(event) {
  const groups = [
    [[32, 34, 36, 38, 59, 65, 66, 90, 94, 226, 227], 'Cerrada con llave'],
    [[33, 35, 37, 39, 57, 61, 67, 68, 77, 78, 88, 93, 228, 229], 'Desbloqueada'],
    [[51, 52, 53, 55, 60, 63, 76, 80, 81, 87, 91, 92, 230, 231, 234, 235], 'Resbalón recogido'],
    [[47, 48, 49, 54, 58, 64, 79, 89, 232, 233, 8193], 'Cierre parcial']
  ];
  for (const [codes, label] of groups) if (codes.includes(event)) return label;
  return ({ 40: 'Cerradura atascada', 41: 'Apagada', 42: 'Encendida', 43: 'Calibración', 44: 'Cerradura desmontada', 45: 'Alarma', 46: 'Carga de batería iniciada', 50: 'Carga de batería terminada', 56: 'Cierre aplazado', 62: 'PIN incorrecto', 74: 'Sin calibrar', 75: 'PIN no autorizado', 82: 'Huella no autorizada', 83: 'Puerta abierta', 84: 'Puerta cerrada', 85: 'Sensor sin calibrar', 86: 'Puerta abierta demasiado tiempo', 95: 'Límite de intentos de PIN', 101: 'Manipulación detectada', 224: 'Actualización por Bridge', 225: 'Actualización de la cerradura' })[event] || 'Otro evento de Tedee';
}
function renderTedeeHistory(id, box) {
  box.replaceChildren();
  const button = document.createElement('button'); button.textContent = tdHistoryLoading.has(id) ? 'Consultando…' : 'Actualizar historial';
  button.disabled = tdHistoryLoading.has(id); button.onclick = () => loadTedeeHistory(id); box.appendChild(button);
  const data = tdHistories.get(id);
  if (!data || data.error || !data.events.length) {
    const p = document.createElement('p'); p.className = 'td-meta';
    p.textContent = data?.error || (tdHistoryLoading.has(id) ? 'Consultando las últimas 20 actividades…' : 'No hay actividades recientes.'); box.appendChild(p); return;
  }
  const list = document.createElement('ol');
  for (const event of data.events) {
    const row = document.createElement('li'); row.textContent = tedeeEventLabel(event.event);
    const user = document.createElement('div'); user.textContent = event.user ? 'Usuario: ' + event.user : 'Sin usuario identificado';
    row.appendChild(user);
    const date = document.createElement('time');
    if (event.date) { date.dateTime = event.date; date.textContent = new Date(event.date).toLocaleString('es-ES'); }
    else date.textContent = 'Fecha no disponible';
    row.appendChild(date); list.appendChild(row);
  }
  box.appendChild(list);
}
async function loadTedeeHistory(id) {
  if (tdHistoryLoading.has(id)) return;
  tdHistoryLoading.add(id);
  const update = () => { const box = $('tdHistory-' + id); if (box) renderTedeeHistory(id, box); };
  update();
  try { const d = await api('/tedee/history?id=' + id); tdHistories.set(id, { events: d.events || [] }); }
  catch (e) { if (e.message !== 'login') tdHistories.set(id, { error: 'No se pudo cargar el historial: ' + e.message }); }
  finally { tdHistoryLoading.delete(id); update(); }
}
function renderTedee() {
  const box = $('tdLocks'); box.replaceChildren();
  const states = { 0: 'Sin calibrar', 1: 'Calibrando', 2: 'Sin cerrar con llave', 3: 'Cierre parcial', 4: 'Abriendo', 5: 'Cerrando', 6: 'Cerrada con llave', 7: 'Resbalón recogido', 8: 'Recogiendo resbalón', 9: 'Estado desconocido', 18: 'Actualizando' };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  for (const lock of tdLocks) {
    const card = el('div', 'td-card'), head = el('div', 'td-head');
    head.append(el('h3', '', lock.name), el('span', lock.connected ? 'td-online' : 'td-offline', lock.connected ? 'Conectada' : 'Sin conexión'));
    const state = el('p', 'td-state', states[lock.state] || 'Estado desconocido');
    const battery = el('div', 'td-battery');
    if (lock.battery !== null) { const meter = el('meter'); meter.min = 0; meter.max = 100; meter.low = 20; meter.high = 50; meter.optimum = 100; meter.value = lock.battery; meter.setAttribute('aria-label', 'Nivel de batería'); battery.appendChild(meter); }
    battery.appendChild(el('span', '', 'Batería: ' + (lock.battery === null ? 'sin datos' : lock.battery + ' %') + (lock.charging ? ' · Cargando' : '')));
    const controls = el('div', 'td-controls'), secondary = el('div', 'td-secondary');
    for (const [action, label] of [['unlock', 'Abrir'], ['lock', 'Cerrar'], ['unlockOnly', 'Desbloquear sin abrir'], ['pull', 'Solo resbalón']]) {
      const button = el('button'); button.disabled = !tedeeCanSend(lock, action); button.dataset.tdAction = action;
      if (action === 'unlock' || action === 'lock') {
        button.className = 'orb ' + (action === 'unlock' ? 'td-open' : 'td-close');
        button.setAttribute('aria-label', action === 'lock' ? 'Cerrar con llave' : label);
        button.innerHTML = '<svg aria-hidden="true" viewBox="0 0 32 32"><rect x="6" y="14" width="20" height="15" rx="4"/>' + (action === 'lock' ? '<path d="M10 14V9a6 6 0 0 1 12 0v5"/>' : '<path d="M10 14V9a6 6 0 0 1 12 0"/>') + '<circle cx="16" cy="21" r="1.5"/><path d="M16 23v2"/></svg>';
        button.append(el('span', '', label), el('small', '', action === 'lock' ? 'con llave' : 'puerta de casa')); controls.appendChild(button);
      } else { button.textContent = label; secondary.appendChild(button); }
      button.onclick = () => sendTedee(lock, action);
    }
    const door = ({ 0: 'Sin sensor de puerta', 1: 'Sensor de puerta sin conexión', 2: 'Sensor: puerta abierta', 3: 'Sensor: puerta cerrada', 4: 'Sensor de puerta sin calibrar' })[lock.doorState] || 'Puerta: sin datos de sensor';
    card.append(head, state, battery, controls, secondary, el('p', 'td-meta', door));
    if (!lock.connected) card.appendChild(el('p', 'td-meta', 'Sin conexión: este es el último estado conocido.'));
    if (lock.canOperate === false) card.appendChild(el('p', 'td-meta', 'Tu acceso no permite enviar órdenes a distancia.'));
    if (lock.canPull === false) card.appendChild(el('p', 'td-meta', 'El resbalón no está configurado. Usa «Desbloquear sin abrir».'));
    if (lock.autoLock !== null && lock.autoLock !== undefined) card.appendChild(el('p', 'td-meta', 'Cierre automático: ' + (lock.autoLock ? 'activado' : 'desactivado')));
    if (lock.changedAt) card.appendChild(el('p', 'td-meta', 'Último cambio: ' + new Date(lock.changedAt).toLocaleString('es-ES')));
    const history = el('details', 'td-history'); history.open = tdHistoryOpen.has(lock.id);
    const events = el('div'); events.id = 'tdHistory-' + lock.id;
    history.append(el('summary', '', 'Últimas actividades'), events); renderTedeeHistory(lock.id, events);
    history.ontoggle = () => { if (history.open) { tdHistoryOpen.add(lock.id); if (!tdHistories.has(lock.id)) loadTedeeHistory(lock.id); } else tdHistoryOpen.delete(lock.id); };
    card.appendChild(history); box.appendChild(card);
  }
  $('tdRefresh').disabled = tdBusy || tdLoading;
}
async function loadTedee() {
  if (tdBusy || tdLoading) return;
  tdLoading = true; renderTedee(); $('tdState').textContent = 'Consultando Tedee…';
  try {
    const d = await api('/tedee'); tdLocks = d.locks || [];
    $('tdState').textContent = !d.configured ? 'Falta conectar Tedee: añade el secreto TEDEE_KEY en Cloudflare.'
      : !tdLocks.length ? 'No hay cerraduras en esta cuenta de Tedee.'
      : tdLocks.some(lock => !lock.connected) ? 'Hay cerraduras sin conexión. Revisa el Bridge. Los estados mostrados pueden ser antiguos.'
      : 'Último estado comunicado por Tedee. Actualiza para comprobar los cambios.';
  } catch (e) {
    tdLocks = [];
    if (e.message !== 'login') $('tdState').textContent = 'No se pudo consultar Tedee: ' + e.message;
  } finally { tdLoading = false; renderTedee(); }
}
async function sendTedee(lock, action) {
  if (!['lock', 'unlock', 'unlockOnly', 'pull'].includes(action) || !tedeeCanSend(lock, action)) return;
  const questions = {
    lock: '¿Cerrar con llave «' + lock.name + '»? Comprueba que la puerta esté cerrada.',
    unlock: '¿Abrir «' + lock.name + '»? Se quitará el cierre y se recogerá el resbalón.',
    unlockOnly: '¿Desbloquear «' + lock.name + '» sin abrir? Se quitará el cierre, sin recoger el resbalón.',
    pull: '¿Recoger solo el resbalón de «' + lock.name + '»? La puerta podrá abrirse.'
  };
  const question = questions[action];
  if (!confirm(question)) return;
  tdBusy = true; renderTedee(); $('tdState').textContent = 'Enviando orden a Tedee…';
  let message;
  try {
    await api('/tedee/action', { method: 'POST', body: JSON.stringify({ id: lock.id, action }) });
    message = 'Orden enviada a «' + lock.name + '». Comprueba que la cerradura se haya movido.';
  } catch (e) {
    message = e.message === 'login' ? '' : 'No se pudo confirmar la orden: ' + e.message + ' Comprueba la cerradura antes de repetir.';
  } finally {
    tdBusy = false;
    tdHistories.delete(lock.id);
    if (session()) await loadTedee();
    renderTedee();
  }
  if (message) { $('tdState').textContent = message; status(message); }
}
$('tdRefresh').onclick = loadTedee;

let bots = [], sbBusy = false, sbLoading = false, sbError = '';
const isAwning = b => /toldo/i.test(b.name);
const isSalon = b => b.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().includes('salon');
function botState(awning, m) { $(awning ? 'awState' : 'sbState').textContent = m; }
function renderBots() {
  for (const awning of [false, true]) {
    const list = $(awning ? 'awList' : 'sbList'); list.replaceChildren();
    for (const b of bots.filter(x => isAwning(x) === awning).sort((x, y) => isSalon(y) - isSalon(x))) {
      const btn = document.createElement('button'); btn.className = 'orb' + (b.cloud ? '' : ' off');
      btn.disabled = sbBusy || sbLoading || !b.cloud;
      const i = document.createElement('span'); i.className = 'oi'; i.textContent = awning ? '⛱️' : '🌬️';
      const t = document.createElement('span'); t.textContent = b.name + (b.cloud ? '' : ' (sin nube)');
      btn.append(i, t); btn.onclick = () => pressBot(b, awning); list.appendChild(btn);
    }
  }
  $('sbRefresh').disabled = $('awRefresh').disabled = sbBusy || sbLoading;
}
function readyBots() {
  for (const awning of [false, true]) {
    const mine = bots.filter(x => isAwning(x) === awning);
    botState(awning, sbError ? 'No disponible: ' + sbError
      : !mine.length ? (awning ? 'No hay ningún Bot con «toldo» en el nombre.' : 'No hay pulsadores de climatización en esta cuenta.')
      : mine.some(x => !x.cloud) ? 'Los Bots «sin nube» necesitan el servicio en la nube y el Hub en SwitchBot.'
      : 'Toca un botón para enviar una pulsación. Se pedirá confirmación.');
  }
}
async function loadBots() {
  if (sbBusy || sbLoading) return;
  sbLoading = true; renderBots(); botState(false, 'Buscando pulsadores…'); botState(true, 'Buscando pulsadores…');
  try { bots = (await api('/switchbot')).bots || []; sbError = ''; }
  catch (e) { if (e.message === 'login') return; sbError = e.message; }
  finally { sbLoading = false; renderBots(); }
  readyBots();
}
$('sbRefresh').onclick = loadBots; $('awRefresh').onclick = loadBots;
async function pressBot(bot, awning) {
  if (sbBusy || sbLoading || !bot.cloud) return;
  if (!confirm('¿Enviar una pulsación a "' + bot.name + '"?')) return;
  sbBusy = true; renderBots(); botState(awning, 'Enviando pulsación a ' + bot.name + '…');
  try {
    await api('/switchbot/press', { method: 'POST', body: JSON.stringify({ deviceId: bot.deviceId }) });
    botState(awning, 'Orden enviada a ' + bot.name + '. Comprueba que el Bot ha pulsado.');
  } catch (e) {
    if (e.message !== 'login') botState(awning, 'No se pudo confirmar: ' + e.message + '. Comprueba el Bot antes de repetir.');
  } finally {
    await new Promise(r => setTimeout(r, 2200));
    sbBusy = false; renderBots();
  }
}

let fzMeters = [], fzLoading = false, fzDisplayed = null;
function fzCard(meter) { $('fzCard').textContent = meter.temperature.toLocaleString('es-ES', { maximumFractionDigits: 1 }) + ' °C'; }
function renderFreezer(meter) {
  fzCard(meter);
  fzDisplayed = meter.deviceId;
  $('fzTemp').textContent = meter.temperature.toLocaleString('es-ES', { maximumFractionDigits: 1 }) + ' °C';
  $('fzDetails').replaceChildren();
  if (meter.humidity !== null) snTile($('fzDetails'), '💦', meter.humidity + ' %', 'Humedad');
  if (meter.battery !== null) snTile($('fzDetails'), '🔋', meter.battery + ' %', 'Pila', meter.battery <= 20 ? 'low' : '');
  $('fzState').textContent = 'Última lectura de SwitchBot · consultada ' + new Date(meter.checkedAt).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
}
async function loadFreezer(discoverMeters = false) {
  if (fzLoading || !session()) return;
  fzLoading = true; $('fzMeter').disabled = true;
  if (view === 'freezer') $('refresh').disabled = true;
  $('fzState').textContent = 'Consultando SwitchBot…';
  try {
    if (discoverMeters || !fzMeters.length) {
      fzMeters = (await api('/switchbot/meters')).meters || [];
      $('fzMeter').replaceChildren();
      for (const m of fzMeters) {
        const o = document.createElement('option'); o.value = m.deviceId; o.textContent = m.name + (m.cloud ? '' : ' (sin nube)'); $('fzMeter').appendChild(o);
      }
      const saved = localStorage.getItem('vh_freezer:' + session().user);
      const selected = fzMeters.find(m => m.deviceId === saved) || fzMeters.find(m => /congel|freezer/i.test(m.name)) || fzMeters.find(m => m.cloud) || fzMeters[0];
      if (selected) $('fzMeter').value = selected.deviceId;
    }
    const id = $('fzMeter').value;
    if (!id) { $('fzTemp').textContent = '—'; $('fzDetails').replaceChildren(); $('fzState').textContent = 'No hay termómetros compatibles en tu cuenta de SwitchBot.'; return; }
    if (id !== fzDisplayed) { $('fzTemp').textContent = '—'; $('fzDetails').replaceChildren(); }
    renderFreezer((await api('/switchbot/meters?id=' + encodeURIComponent(id))).meter);
  } catch (e) {
    if (e.message !== 'login') $('fzState').textContent = 'No disponible: ' + e.message + '. Los datos visibles pueden ser anteriores.';
  } finally { fzLoading = false; $('fzMeter').disabled = !fzMeters.length; if (view === 'freezer') $('refresh').disabled = false; }
}
$('fzMeter').onchange = () => {
  localStorage.setItem('vh_freezer:' + session().user, $('fzMeter').value);
  $('fzTemp').textContent = '—'; $('fzDetails').replaceChildren(); loadFreezer();
};

let pushSub = null, pushActive = false, pushBusy = false;
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const pushBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
const pushB64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const pushOff = () => { try { return localStorage.getItem('vh_push_off') === '1'; } catch { return false; } };
function renderPush() {
  $('pushEnable').classList.toggle('on', pushActive);
  $('pushDisable').classList.toggle('on', !pushActive);
  $('pushEnable').disabled = pushBusy || !pushSupported() || pushActive;
  $('pushDisable').disabled = pushBusy || !pushSub;
  $('pushTest').disabled = pushBusy || !pushActive;
}
async function pushRegistration() {
  await navigator.serviceWorker.register('./worker.js', { type: 'module', scope: './' });
  let timer;
  try {
    return await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('No se pudo preparar el móvil. Cierra y vuelve a abrir la app.')), 20000); })]);
  } finally { clearTimeout(timer); }
}
async function loadPush() {
  if (pushBusy) return;
  pushActive = false; pushSub = null;
  if (!pushSupported()) {
    $('pushState').textContent = 'Este navegador no admite avisos. En iPhone añade la app a la pantalla de inicio con Safari y ábrela desde su icono. En Android prueba con Chrome.';
    renderPush(); return;
  }
  pushBusy = true; renderPush(); $('pushState').textContent = 'Consultando este móvil…';
  try {
    pushSub = await (await pushRegistration()).pushManager.getSubscription();
    if (pushSub && Notification.permission === 'granted') pushActive = !!(await api('/push/status', { method: 'POST', body: JSON.stringify({ endpoint: pushSub.endpoint }) })).active;
    $('pushState').textContent = Notification.permission === 'denied' ? 'Los avisos están bloqueados. Permítelos en los ajustes del navegador o del móvil y vuelve a abrir la app.'
      : pushActive ? 'Activadas: inicio y fin de todas las programaciones.' : 'Desactivadas en este móvil. Pulsa «Activadas» y acepta el permiso.';
  } catch (e) { if (e.message !== 'login') $('pushState').textContent = 'No disponible: ' + e.message; }
  finally { pushBusy = false; renderPush(); }
  if (!pushActive && !pushOff() && Notification.permission === 'granted') await enablePush(false);
}
async function enablePush(ask) {
  if (pushBusy || !pushSupported()) return false;
  pushBusy = true; renderPush();
  try {
    const permission = ask ? await Notification.requestPermission() : Notification.permission;
    if (permission !== 'granted') throw new Error('No se ha concedido permiso. Revisa los ajustes de notificaciones de tu móvil.');
    const reg = await pushRegistration();
    pushSub = await reg.pushManager.getSubscription();
    let publicKey;
    if (pushSub?.options.applicationServerKey) publicKey = pushB64(pushSub.options.applicationServerKey);
    else {
      publicKey = (await api('/push/key')).publicKey;
      pushSub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pushBytes(publicKey) });
    }
    await api('/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: pushSub.toJSON(), publicKey }) });
    try { localStorage.removeItem('vh_push_off'); } catch {}
    pushActive = true; $('pushState').textContent = 'Activadas: inicio y fin de todas las programaciones. Puedes enviar un aviso de prueba.';
    return true;
  } catch (e) { if (ask && e.message !== 'login') $('pushState').textContent = 'No se pudieron activar: ' + e.message; return false; }
  finally { pushBusy = false; renderPush(); }
}
$('pushEnable').onclick = () => enablePush(true);
async function removePush() {
  if (!pushSupported() || (!pushSub && Notification.permission !== 'granted')) return;
  const sub = pushSub || await (await pushRegistration()).pushManager.getSubscription();
  if (!sub) return;
  try { await api('/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }); }
  finally { await sub.unsubscribe(); pushSub = null; pushActive = false; }
}
$('pushDisable').onclick = async () => {
  if (pushBusy) return;
  pushBusy = true; renderPush();
  try { await removePush(); try { localStorage.setItem('vh_push_off', '1'); } catch {} $('pushState').textContent = 'Notificaciones desactivadas en este móvil.'; }
  catch (e) { if (e.message !== 'login') $('pushState').textContent = 'No se pudo confirmar la baja: ' + e.message; }
  finally { pushBusy = false; renderPush(); }
};
$('pushTest').onclick = async () => {
  if (pushBusy || !pushActive || !pushSub) return;
  pushBusy = true; renderPush();
  try {
    await api('/push/test', { method: 'POST', body: JSON.stringify({ endpoint: pushSub.endpoint }) });
    $('pushState').textContent = 'Aviso de prueba enviado al servicio del móvil. Comprueba que te llega, también con la app cerrada.';
  } catch (e) { if (e.message !== 'login') $('pushState').textContent = 'No se pudo enviar: ' + e.message; }
  finally { pushBusy = false; renderPush(); }
};

let shDevices = [], shLoading = false, shBusy = false, shStale = true, shFetchedAt = 0;
async function shellySnapshot(force = false) {
  if (!force && !shStale && Date.now() - shFetchedAt < 15000) return shDevices;
  const ds = (await api('/shelly')).devices || [];
  shDevices = ds; shStale = false; shFetchedAt = Date.now();
  return ds;
}
function shSensor(d) { return d.temps.length || d.flood !== null || (d.battery !== null && d.smoke === null); }
function snTile(grid, icon, value, label, cls) {
  const t = document.createElement('div'); t.className = 'sntile' + (cls ? ' ' + cls : '');
  const i = document.createElement('div'); i.className = 'si'; i.textContent = icon;
  const v = document.createElement('div'); v.className = 'sv'; v.textContent = value;
  const l = document.createElement('div'); l.className = 'sl'; l.textContent = label;
  t.append(i, v, l); grid.appendChild(t);
}
function renderShelly() {
  const lights = $('shLights'), sensors = $('shSensors'), other = $('shOther');
  const editing = !!sensors.querySelector('form');
  lights.replaceChildren(); if (!editing) sensors.replaceChildren(); other.replaceChildren();
  if (view === 'shelly' || view === 'lights') $('refresh').disabled = shLoading || shBusy;
  for (const d of shDevices) {
    for (const s of d.switches) {
      const b = document.createElement('button'); b.className = 'shlight' + (s.on ? ' on' : '');
      b.disabled = !d.online || shLoading || shBusy || shStale;
      b.setAttribute('aria-pressed', String(s.on));
      const title = document.createElement('b'); title.textContent = d.name + (d.switches.length > 1 ? ' · ' + (s.ch + 1) : '');
      const state = document.createElement('span'); state.textContent = !d.online ? 'Sin conexión · último estado: ' + (s.on ? 'encendido' : 'apagado') : s.on ? 'Encendido · toca para apagar' : 'Apagado · toca para encender';
      b.append('💡', title, state); b.onclick = () => switchShelly(d, s); lights.appendChild(b);
    }
  }
  if (!lights.childElementCount) lights.innerHTML = '<div class="alog note" style="grid-column:1/-1">No hay luces ni interruptores en tu cuenta de Shelly.</div>';
  const alarm = shDevices.filter(d => d.flood === true);
  const checks = shDevices.filter(d => d.flood !== null);
  const uncertain = shStale || checks.some(d => !d.online);
  $('shAlarm').hidden = !shDevices.length;
  $('shAlarm').className = 'alog ' + (alarm.length ? 'shalarm' : uncertain || !checks.length ? 'shwarn' : 'shgood');
  $('shAlarm').textContent = alarm.length ? 'Alarma de agua: ' + alarm.map(d => d.name).join(', ')
    : uncertain ? 'Sin alarmas en la última lectura. Hay datos sin actualizar o sensores sin conexión.'
    : checks.length ? 'Sin alarmas de agua en los sensores consultados.' : 'No hay datos de sensores de agua.';
  const groups = new Map();
  for (const d of shDevices) {
    if (shSensor(d)) {
      if (editing) continue;
      const roomId = d.room?.id ?? null;
      if (!groups.has(roomId)) {
        const section = document.createElement('section'); section.className = 'snroom';
        const heading = document.createElement('h3'); heading.textContent = d.room?.name || 'Sin sala';
        section.appendChild(heading); groups.set(roomId, section);
      }
      const dev = document.createElement('div'); dev.className = 'sndev' + (d.online ? '' : ' off');
      const h = document.createElement('div'); h.className = 'sndevh';
      const nm = document.createElement('b'); nm.textContent = d.name;
      const st = document.createElement('span'); st.className = 'note'; st.textContent = d.online ? 'Conectado' : 'Sin conexión · última lectura';
      const rename = document.createElement('button'); rename.className = 'edit'; rename.textContent = '✎'; rename.setAttribute('aria-label', 'Cambiar nombre de ' + d.name);
      rename.onclick = () => renameSensor(d, dev);
      h.append(nm, st, rename); dev.appendChild(h);
      const grid = document.createElement('div'); grid.className = 'sngrid';
      for (const t of d.temps) {
        snTile(grid, '🌡️', t.tC.toLocaleString('es-ES', { maximumFractionDigits: 1 }) + '°', 'Temperatura');
        if (t.rh !== null) snTile(grid, '💦', t.rh + ' %', 'Humedad');
      }
      if (d.flood !== null) snTile(grid, d.flood ? '🚨' : '🌊', d.flood ? '¡AGUA!' : 'Seco', 'Detector de agua', d.flood ? 'alarm' : 'ok');
      if (d.battery !== null) snTile(grid, '🔋', d.battery + ' %', 'Pila', d.battery <= 20 ? 'low' : '');
      dev.appendChild(grid); groups.get(roomId).appendChild(dev);
    } else if (!d.switches.length && d.smoke === null) {
      const box = document.createElement('div'); box.className = 'alog';
      const title = document.createElement('b'); title.textContent = d.name;
      const data = document.createElement('div'); data.textContent = 'Sin datos compatibles · ' + d.code;
      const connection = document.createElement('div'); connection.className = 'note'; connection.textContent = d.online ? 'Conectado a Shelly Cloud' : 'Sin conexión';
      box.append(title, data, connection); other.appendChild(box);
    }
  }
  for (const [, section] of [...groups].sort(([a, x], [b, y]) => a === null ? 1 : b === null ? -1 : x.firstChild.textContent.localeCompare(y.firstChild.textContent, 'es'))) sensors.appendChild(section);
  if (!sensors.childElementCount && shDevices.length) sensors.innerHTML = '<div class="alog note">No hay sensores compatibles en tu cuenta de Shelly.</div>';
  $('shOtherTitle').hidden = !other.childElementCount;
}
const NC_GUIDE = {
  initiating_resync: 'Iniciando recalibración: mantén la puerta cerrada y quieta (no la abras).',
  calibrating_init: 'Calibrando: mantén la puerta cerrada y quieta (1–5 min) hasta que termine.',
  calibrating_resync: 'Calibrando: mantén la puerta cerrada y quieta (1–5 min) hasta que termine.',
  closed: 'Recalibración completada. Ya puedes abrir y cerrar la puerta con normalidad.',
  open: 'Recalibración completada. Ya puedes abrir y cerrar la puerta con normalidad.'
};
let ncLoading = false, ncBusy = '', ncAsked = {}, ncSeen = {};
async function loadNotionCfg() {
  if (ncLoading || !session()) return;
  ncLoading = true;
  try {
    const list = (await api('/notion')).sensors || [];
    const box = $('ncBox'); box.replaceChildren();
    for (const s of list) {
      const v = s.door?.value || '', running = v === 'initiating_resync' || v === 'calibrating_init' || v === 'calibrating_resync';
      const settled = v === 'open' || v === 'closed';
      if (running) { ncSeen[s.name] = 'running'; ncAsked[s.name] = 0; }
      else if (settled && ncSeen[s.name] === 'running') ncSeen[s.name] = 'done';
      // Notion may take a few seconds to report the new state; give up waiting after 3 minutes.
      if (ncAsked[s.name] && Date.now() - ncAsked[s.name] > 180e3) { ncAsked[s.name] = 0; ncSeen[s.name] = 'late'; }
      const dev = document.createElement('div'); dev.className = 'sndev';
      const h = document.createElement('div'); h.className = 'sndevh';
      const nm = document.createElement('b'); nm.textContent = s.name;
      const st = document.createElement('span'); st.className = 'note';
      st.textContent = !s.found ? 'No encontrado en Notion' : 'Puerta: ' + ({ open: 'abierta', closed: 'cerrada', initiating_resync: 'iniciando recalibración', calibrating_init: 'calibrando', calibrating_resync: 'calibrando' }[v] || s.door?.text || '—');
      h.append(nm, st); dev.appendChild(h);
      const guide = document.createElement('div'); guide.className = 'alog' + (running ? '' : ' note');
      // The completion message only makes sense after seeing a recalibration run in this session.
      guide.textContent = running ? NC_GUIDE[v] : ncAsked[s.name] ? 'Recalibración solicitada. Esperando a que Notion la inicie… No abras la puerta.' : ncSeen[s.name] === 'done' && settled ? NC_GUIDE[v] : ncSeen[s.name] === 'late' ? 'Notion no ha confirmado que empezara la recalibración. Compruébalo en la app de Notion antes de repetirla.' : '';
      if (guide.textContent) dev.appendChild(guide);
      const b = document.createElement('button'); b.textContent = running ? 'Recalibrando…' : ncBusy === s.name ? 'Enviando…' : 'Recalibrar puerta';
      b.disabled = !s.found || running || !!ncBusy || !!ncAsked[s.name];
      b.onclick = () => notionResync(s.name);
      dev.appendChild(b); box.appendChild(dev);
    }
    $('ncState').textContent = 'Actualizado a las ' + new Date().toLocaleTimeString('es-ES');
  } catch (e) {
    if (e.message !== 'login') $('ncState').textContent = 'No disponible: ' + e.message;
  } finally { ncLoading = false; }
}
async function notionResync(name) {
  if (ncBusy || session()?.user !== 'antonio') return;
  if (!confirm('Recalibrar la puerta de «' + name + '».\n\nAsegúrate de que la puerta está cerrada y no la abras durante 1–5 minutos mientras se recalibra.')) return;
  ncBusy = name; loadNotionCfg();
  try {
    await api('/admin/notion/resync', { method: 'POST', body: JSON.stringify({ name }) });
    ncAsked[name] = Date.now(); ncSeen[name] = '';
    status('Recalibración iniciada en «' + name + '». No abras la puerta.');
  } catch (e) { if (e.message !== 'login') status('No se pudo recalibrar: ' + e.message, true); }
  finally { ncBusy = ''; loadNotionCfg(); }
}
// Door history is read only when a card's «Historial» is opened or refresh is pressed, never by the 5-second polling.
const ntHist = {};
const NT_HIST = { open: 'Abierta', closed: 'Cerrada', missing: 'Sin conexión', calibrating_init: 'Calibrando', calibrating_resync: 'Calibrando', initiating_resync: 'Iniciando recalibración' };
function ntHistPaint(name) {
  const h = ntHist[name], card = [...$('ntBox').children].find(c => c.dataset.nt === name), box = card?.querySelector('.nthistl');
  if (!h || !box) return;
  const line = (text, cls) => { const d = document.createElement('div'); d.className = 'note' + (cls ? ' ' + cls : ''); d.textContent = text; return d; };
  const rows = [];
  if (h.err) rows.push(line('No disponible: ' + h.err + (h.items ? '. Se muestran los datos anteriores.' : ''), 'bad'));
  if (!h.items) { if (!h.err) rows.push(line('Cargando…')); }
  else if (!h.items.length) rows.push(line('Sin eventos registrados'));
  else for (const it of h.items) {
    const r = document.createElement('div'); r.className = 'nthistr';
    const a = document.createElement('b'); a.textContent = NT_HIST[it.value] || it.value || '—';
    if (it.value === 'open') a.className = 'bad'; else if (it.value === 'closed') a.className = 'good';
    const t = document.createElement('span'); t.className = 'note';
    t.textContent = new Date(it.at).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    r.append(a, t); rows.push(r);
  }
  box.replaceChildren(...rows);
}
async function ntHistLoad(name, force) {
  const h = ntHist[name] || (ntHist[name] = {});
  if (h.loading || (h.items && !force)) return ntHistPaint(name);
  h.loading = true; ntHistPaint(name);
  try { const d = await api('/notion/history?name=' + encodeURIComponent(name)); h.items = Array.isArray(d.items) ? d.items : []; h.err = null; }
  catch (e) { if (e.message !== 'login') h.err = e.message; }
  finally { h.loading = false; ntHistPaint(name); }
}
function ntHistAdd(card, name) {
  const det = document.createElement('details'); det.className = 'nthist';
  const sum = document.createElement('summary'); sum.textContent = 'Historial (últimos 20)';
  const list = document.createElement('div'); list.className = 'nthistl';
  det.append(sum, list); card.dataset.nt = name; card.appendChild(det);
  // Restoring an open history after the cards are rebuilt also fires 'toggle'; that must not count as a new request.
  let restoring = !!ntHist[name]?.open;
  if (restoring) { det.open = true; ntHistPaint(name); }
  det.addEventListener('toggle', () => {
    if (restoring) { restoring = false; return; }
    (ntHist[name] || (ntHist[name] = {})).open = det.open; if (det.open) ntHistLoad(name);
  });
}
function ntBridge(b) {
  const el = $('ntBridge'); if (!b) { el.hidden = true; return; }
  const text = !b.found ? 'Bridge: no aparece en tu cuenta de Notion'
    : b.missingAt ? '🔴 Bridge: Desconectado (posible corte de luz o Wi-Fi) desde ' + new Date(b.missingAt).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '🟢 Bridge: Conectado';
  if (el.textContent !== text) el.textContent = text;
  el.hidden = false;
}
let ntLoading = false, ntShown = '';
async function loadNotion() {
  if (ntLoading || !session()) return;
  ntLoading = true;
  if (view === 'notion') $('refresh').disabled = true;
  if (!ntShown) $('ntState').textContent = 'Consultando Notion…';
  try {
    const d = await api('/notion'), list = d.sensors || [];
    const stamp = (d.paused ? 'Notion pide esperar; se reintentará en 30 s. Datos de las ' : 'Actualizado a las ') + new Date(d.at || Date.now()).toLocaleTimeString('es-ES');
    ntBridge(d.bridge);
    const key = JSON.stringify(list);
    // The view refreshes every 5 s; rebuilding unchanged tiles would only cause flicker.
    if (key === ntShown && $('ntBox').childElementCount) { $('ntState').textContent = stamp; return; }
    ntShown = key;
    const box = $('ntBox'); box.replaceChildren();
    const time = v => v ? new Date(v).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
    const bat = { high: 'Alta', medium: 'Media', low: 'Baja', critical: 'Crítica' };
    for (const s of list) {
      if (!s.found) { smDevice(box, s.name, 'No encontrado en tu cuenta de Notion', false, []); continue; }
      const open = s.door?.value === 'open', closed = s.door?.value === 'closed', calibrating = /resync|calibrating_init/.test(s.door?.value || '');
      const missing = s.connection?.value === 'missing';
      const b = String(s.battery?.state || '');
      const tiles = [
        ['🌡️', s.temperature?.state || '—', 'Temperatura'],
        ['🚪', open ? 'Abierta' : closed ? 'Cerrada' : calibrating ? 'Calibrando' : s.door?.text || '—', 'Puerta', open ? 'alarm' : closed ? 'ok' : calibrating ? 'low' : ''],
        [missing ? '📵' : '📶', missing ? 'Sin conexión' : s.connection?.value === 'not_missing' ? 'Conectado' : s.connection?.text || '—', 'Conexión', missing ? 'alarm' : s.connection ? 'ok' : ''],
        ['🔋', bat[b.toLowerCase()] || b || '—', 'Batería', /low|critical/i.test(b) ? 'low' : b ? 'ok' : ''],
        ['📡', s.signal == null ? '—' : '▮'.repeat(s.signal) + '▯'.repeat(5 - s.signal), 'Señal radio' + (s.signal == null ? '' : ' ' + s.signal + '/5'), s.signal == null ? '' : s.signal <= 1 ? 'low' : 'ok']
      ];
      smDevice(box, s.name, 'Último reporte: ' + time(s.lastReported), !missing, tiles);
      const note = document.createElement('div'); note.className = 'alog note';
      note.textContent = [s.temperature?.description && 'Temperatura: ' + s.temperature.description, s.door?.at && 'Puerta ' + (open ? 'abierta' : closed ? 'cerrada' : calibrating ? 'calibrando' : '') + ' desde ' + time(s.door.at)].filter(Boolean).join(' · ');
      const card = box.lastChild;
      if (note.textContent) card.appendChild(note);
      const warn = [s.freeze && '❄️ Congelación: ' + s.freeze, s.mold && '🍄 Riesgo de moho: ' + s.mold].filter(Boolean).join(' · ');
      if (warn) { const w = document.createElement('div'); w.className = 'alog ntw'; w.textContent = warn; card.appendChild(w); }
      ntHistAdd(card, s.name);
    }
    const fz = list.find(s => s.name === 'Congelador'), openDoors = list.filter(s => s.door?.value === 'open').map(s => s.name === 'Congelador' ? 'congelador' : s.name.toLowerCase());
    $('ntCard').textContent = (fz ? 'Congelador ' + (fz.temperature?.state || '—') : 'Sensores') + (openDoors.length ? ' · abierta: ' + openDoors.join(', ') : '');
    if (!list.length) box.innerHTML = '<div class="alog note">No hay sensores configurados.</div>';
    $('ntState').textContent = stamp;
  } catch (e) {
    if (e.message !== 'login') $('ntState').textContent = 'No disponible: ' + e.message + '. Los datos visibles pueden ser anteriores.';
  } finally { ntLoading = false; if (view === 'notion') $('refresh').disabled = false; }
}
let smLoading = false;
function smDevice(list, name, sub, online, tiles) {
  const dev = document.createElement('div'); dev.className = 'sndev' + (online ? '' : ' off');
  const h = document.createElement('div'); h.className = 'sndevh';
  const nm = document.createElement('b'); nm.textContent = name;
  const st = document.createElement('span'); st.className = 'note'; st.textContent = sub;
  h.append(nm, st); dev.appendChild(h);
  const grid = document.createElement('div'); grid.className = 'sngrid';
  for (const t of tiles) snTile(grid, ...t);
  dev.appendChild(grid); list.appendChild(dev);
}
// Matter SmokeCoAlarm: 0 normal, 1 aviso, 2 crítico; PowerSource da la batería en medios puntos (0–200).
function smNest(d) {
  const out = [], names = Object.fromEntries([...d.states, ...d.resources].map(x => [x.id, x.displayName]));
  const rooms = Object.fromEntries(d.resources.map(r => [r.id, (r.parentIds || []).find(p => String(p).startsWith('room@'))]));
  for (const s of d.states) {
    const t = Object.fromEntries(Object.entries(s.traits || {}).map(([k, v]) => [ghShort(k), (v && v.state) || {}]));
    if (!t.SmokeCoAlarm) continue;
    const a = t.SmokeCoAlarm, n = k => { const v = ghVal(a[k]); return typeof v === 'number' ? v : v === true ? 1 : v === false ? 0 : null; };
    const smoke = n('smokeState'), co = n('coState'), bat = n('batteryAlert'), fault = n('hardwareFaultAlert'), eos = n('endOfServiceAlert');
    const pct = t.PowerSource ? ghVal(t.PowerSource.batPercentRemaining) : null;
    const conn = String(s.resourceConnectivityState || '');
    const lvl = (v, ok, warn, bad) => v === null ? null : v === 0 ? ['ok', ok] : v === 1 ? ['warn', warn] : ['alarm', bad];
    out.push({ name: s.displayName || names[s.id] || 'Nest Protect', room: names[rooms[s.id]] || '', online: !conn.includes('OFFLINE') || conn.includes('PARTIAL'),
      smoke: lvl(smoke, 'Sin humo', 'Aviso de humo', '¡HUMO!'), co: lvl(co, 'Sin CO', 'Aviso de CO', '¡CO!'), bat: lvl(bat, 'Batería bien', 'Batería baja', 'Batería agotada'),
      fault: fault === null && eos === null ? null : fault > 0 ? ['alarm', 'Fallo'] : eos > 0 ? ['warn', 'Caducado'] : ['ok', 'Sin fallos'],
      pct: typeof pct === 'number' ? Math.round(pct / 2) : null, at: s.timestamp });
  }
  return out;
}
async function loadSmoke() {
  if (smLoading) return;
  smLoading = true;
  if (view === 'smoke') $('refresh').disabled = true;
  $('smState').className = 'alog'; $('smState').textContent = 'Consultando detectores…';
  const [sh, gh] = await Promise.allSettled([shellySnapshot(true), api('/google')]);
  try {
    if ([sh, gh].some(r => r.status === 'rejected' && r.reason?.message === 'login')) return;
    const list = $('smList'); list.replaceChildren();
    const notes = [];
    let alarm = [], warn = [], count = 0;
    if (sh.status === 'fulfilled') {
      for (const d of sh.value.filter(x => x.smoke !== null)) {
        count++;
        const tiles = [[d.smoke ? '🚨' : '💨', d.smoke ? '¡HUMO!' : 'Sin humo', 'Humo', d.smoke ? 'alarm' : 'ok']];
        if (d.battery !== null) tiles.push(['🔋', d.battery + ' %', 'Pila', d.battery <= 20 ? 'low' : '']);
        smDevice(list, d.name, 'Shelly · ' + (d.online ? 'Conectado' : 'Sin conexión · última lectura'), d.online, tiles);
        if (d.smoke) alarm.push(d.name + ' · humo');
        if (!d.online) warn.push(d.name + ' sin conexión');
      }
    } else notes.push('Shelly no respondió: ' + sh.reason.message);
    if (gh.status === 'fulfilled' && gh.value.connected) {
      for (const p of smNest(gh.value)) {
        count++;
        const tiles = [];
        const add = (x, icon, label) => { if (x) tiles.push([x[0] === 'alarm' ? '🚨' : x[0] === 'warn' ? '⚠️' : icon, x[1], label, x[0] === 'alarm' ? 'alarm' : x[0] === 'warn' ? 'low' : 'ok']); };
        add(p.smoke, '💨', 'Humo'); add(p.co, '🫧', 'Monóxido (CO)'); add(p.bat, '🔋', 'Batería'); add(p.fault, '🛠️', 'Detector');
        if (p.pct !== null) tiles.push(['🔋', p.pct + ' %', 'Carga', p.pct <= 20 ? 'low' : '']);
        smDevice(list, p.name, 'Nest Protect' + (p.room ? ' · ' + p.room : '') + ' · ' + (p.online ? 'Conectado' : 'Sin conexión') + ' · ' + ghWhen(p.at), p.online, tiles);
        for (const [x, what] of [[p.smoke, 'humo'], [p.co, 'CO']]) if (x && x[0] !== 'ok') alarm.push(p.name + ' · ' + x[1].replace(/[¡!]/g, '').toLowerCase() || what);
        for (const x of [p.bat, p.fault]) if (x && x[0] !== 'ok') (x[0] === 'alarm' ? alarm : warn).push(p.name + ' · ' + x[1].toLowerCase());
        if (!p.online) warn.push(p.name + ' sin conexión');
      }
    } else if (gh.status === 'fulfilled') notes.push('Google Home no está conectado.');
    else notes.push('Google Home no respondió: ' + gh.reason.message);
    if (!count) list.innerHTML = '<div class="alog note">No se han encontrado detectores de humo.</div>';
    $('smState').className = 'alog ' + (alarm.length ? 'shalarm' : warn.length || notes.length ? 'shwarn' : 'shgood');
    $('smState').textContent = (alarm.length ? 'Alarma: ' + alarm.join(', ') : warn.length ? 'Sin alarmas. Revisa: ' + warn.join(', ') : count ? 'Sin alarmas en ' + count + ' detectores.' : 'Sin detectores.') + (notes.length ? ' ' + notes.join(' ') : '');
    setDot('smoke', alarm.length ? 'alarm' : count ? 'on' : 'off');
  } finally { smLoading = false; if (view === 'smoke') $('refresh').disabled = false; }
}

function renameSensor(d, dev) {
  if (dev.querySelector('form')) return;
  const form = document.createElement('form'), input = document.createElement('input');
  input.value = d.name; input.maxLength = 60; input.setAttribute('aria-label', 'Nombre del sensor');
  const save = document.createElement('button'); save.textContent = 'Guardar'; save.className = 'small';
  const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancelar'; cancel.className = 'small'; cancel.onclick = () => { form.remove(); renderShelly(); };
  form.append(input, save, cancel); dev.appendChild(form); input.focus(); input.select();
  form.onsubmit = async e => {
    e.preventDefault(); save.disabled = true; cancel.disabled = true;
    try {
      await api('/shelly/alias', { method: 'POST', body: JSON.stringify({ id: d.id, name: input.value.trim() }) });
      form.remove();
      await loadShelly(true); status('Nombre del sensor guardado');
    } catch (e) { if (e.message !== 'login') status('No se pudo guardar: ' + e.message, true); }
    finally { save.disabled = false; cancel.disabled = false; }
  };
}
function shStatus(m) { $('shState').textContent = m; $('snState').textContent = m; }
async function loadShelly(force = false) {
  if (shLoading || shBusy || !session()) return;
  shLoading = true; renderShelly(); shStatus('Consultando Shelly…');
  try {
    await shellySnapshot(force);
    shStatus(shDevices.length ? 'Actualizado ' + new Date(shFetchedAt).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }) : 'No hay aparatos en esta cuenta. Activa Shelly Cloud en tus aparatos.');
  } catch (e) {
    shStale = true;
    if (e.message !== 'login') shStatus('No disponible: ' + e.message + (shDevices.length ? '. Se muestran datos anteriores.' : ''));
  } finally { shLoading = false; renderShelly(); }
}
async function switchShelly(d, s) {
  if (shLoading || shBusy || shStale || !d.online) return;
  shBusy = true; renderShelly(); shStatus('Enviando orden…');
  try {
    await api('/shelly/switch', { method: 'POST', body: JSON.stringify({ id: d.id, ch: s.ch, on: !s.on }) });
    shStatus('Orden enviada. Actualizando el estado…');
  } catch (e) {
    if (e.message !== 'login') shStatus('No se pudo confirmar: ' + e.message + '. Actualiza antes de repetir.');
    shStale = true; shBusy = false; renderShelly(); return;
  }
  shBusy = false;
  await loadShelly(true);
}

let hue = null, hueBusy = false;
function hueXyHex(l) {
  if (!l.color) return '#ffaa55';
  const x = l.color.x, y = Math.max(l.color.y, 0.05), Y = Math.max((l.brightness ?? 100) / 100, 0.25);
  const X = (Y / y) * x, Z = (Y / y) * (1 - x - y);
  let r = X * 1.656492 - Y * 0.354851 - Z * 0.255038;
  let g = -X * 0.707196 + Y * 1.655397 + Z * 0.036152;
  let b = X * 0.051713 - Y * 0.121364 + Z * 1.01153;
  const m = Math.max(r, g, b, 1); r /= m; g /= m; b /= m;
  const gam = c => c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  const h = c => ('0' + Math.round(Math.min(1, Math.max(0, gam(c))) * 255).toString(16)).slice(-2);
  return '#' + h(r) + h(g) + h(b);
}
function hueClear() {
  for (const id of ['hueAll', 'hueRooms', 'hueLights', 'hueSensors', 'hueAutos', 'hueManagement']) $(id).replaceChildren();
  for (const id of ['hueOtherT', 'hueSensorsT', 'hueAutoT']) $(id).hidden = true;
}
async function loadHue() {
  const box = $('hueBox'), st = $('hueState'), btn = $('hueConnect');
  try {
    const d = await api('/hue');
    box.hidden = false; st.hidden = false;
    if (!d.configured) { hue = null; btn.hidden = $('hueConnectNote').hidden = true; st.textContent = 'Philips Hue no está configurado: faltan HUE_CLIENT_ID, HUE_CLIENT_SECRET o HUE_APP_ID en Cloudflare.'; hueClear(); return; }
    if (!d.connected) {
      hue = null;
      st.textContent = 'Philips Hue sin conectar. Conéctalo para controlar bombillas, colores y escenas.';
      btn.hidden = $('hueConnectNote').hidden = session()?.user !== 'antonio';
      hueClear();
      return;
    }
    btn.hidden = $('hueConnectNote').hidden = true; hue = d; renderHue();
  } catch (e) { if (e.message !== 'login') { hue = null; hueClear(); btn.hidden = $('hueConnectNote').hidden = true; box.hidden = false; st.hidden = false; st.textContent = 'Philips Hue no disponible: ' + e.message; } }
}
const HUE_EFFECT_NAMES = { no_effect: 'Ninguno', none: 'Ninguno', candle: 'Vela', fire: 'Chimenea', sparkle: 'Destellos', glisten: 'Brillo', opal: 'Ópalo', prism: 'Prisma', underwater: 'Bajo el agua', cosmos: 'Cosmos', sunbeam: 'Rayo de sol', enchant: 'Encanto', colorloop: 'Ciclo de color' };
const HUE_TIMED_NAMES = { no_effect: 'Ninguno', sunrise: 'Amanecer', sunset: 'Atardecer' };
const HUE_SIGNAL_NAMES = { on_off: 'Parpadeo', on_off_color: 'Parpadeo de color', alternating: 'Alternar colores' };
const hueName = (map, v) => map[v] || v.replace(/_/g, ' ');
const hueCount = n => n + (n === 1 ? ' luz' : ' luces');

function hueLabelRow(text, node) {
  const row = document.createElement('label'); row.className = 'huerow';
  const t = document.createElement('span'); t.className = 'huelabel'; t.textContent = text;
  row.append(t, node); return row;
}
function hueSlider(min, max, value, onDone, live) {
  const s = document.createElement('input'); s.type = 'range'; s.min = min; s.max = max; s.value = value; s.className = 'hueslider'; s.disabled = hueBusy;
  if (live) s.oninput = () => live(Number(s.value));
  s.onchange = () => onDone(Number(s.value));
  return s;
}
function hueBar(o) {
  const bar = document.createElement('div'); bar.className = 'huebar';
  const fill = document.createElement('div'); fill.className = 'huefill';
  fill.style.width = (o.on && o.brightness !== null && o.brightness !== undefined ? o.brightness : 0) + '%';
  const title = document.createElement('div'); title.className = 'huetitle';
  const b = document.createElement('b'); b.textContent = o.name;
  const sub = document.createElement('span'); sub.textContent = o.sub;
  title.append(b, sub);
  const sw = document.createElement('button'); sw.className = 'hueswitch' + (o.on ? ' on' : '');
  sw.setAttribute('aria-label', (o.on ? 'Apagar ' : 'Encender ') + o.name);
  sw.setAttribute('aria-pressed', o.on ? 'true' : 'false');
  sw.disabled = hueBusy || o.disabled; sw.onclick = o.toggle;
  bar.append(fill, title, sw);
  return bar;
}
function hueColorRow(l, send) {
  const rows = [];
  if (l.brightness !== null) {
    const val = document.createElement('span'); val.className = 'huev'; val.textContent = l.brightness + ' %';
    const s = hueSlider(l.minBrightness || 1, 100, Math.max(l.minBrightness || 1, l.brightness), v => send({ brightness: v }, 'puso el brillo al ' + v + ' %'), v => val.textContent = v + ' %');
    const row = hueLabelRow('Brillo', s); row.appendChild(val); rows.push(row);
  }
  if (l.color) {
    const c = document.createElement('input'); c.type = 'color'; c.className = 'huecolor'; c.value = hueXyHex(l); c.disabled = hueBusy;
    c.onchange = () => send({ hex: c.value }, 'cambió el color');
    rows.push(hueLabelRow('Color', c));
  }
  if (l.ct) {
    const s = hueSlider(l.ct.min, l.ct.max, l.ct.mirek || l.ct.min, v => send({ mirek: v }, 'ajustó el blanco'));
    s.classList.add('huect');
    rows.push(hueLabelRow('Blanco cálido ↔ frío', s));
  }
  return rows;
}
function hueExtraRows(l, send, isGroup) {
  const rows = [];
  if (!isGroup) {
    const pair = document.createElement('div'); pair.className = 'huepair';
    const name = document.createElement('input'); name.value = l.name; name.maxLength = 60; name.disabled = hueBusy; name.setAttribute('aria-label', 'Nombre de la luz');
    const save = document.createElement('button'); save.className = 'small'; save.textContent = 'Renombrar luz'; save.disabled = hueBusy;
    save.onclick = () => { if (name.value.trim()) send({ name: name.value.trim() }, 'renombró la luz'); };
    pair.append(name, save); rows.push(hueLabelRow('Nombre', pair));
  }
  if (!isGroup && l.gradient?.max > 0) {
    const wrap = document.createElement('div'); wrap.className = 'apiform';
    const count = document.createElement('select'); count.setAttribute('aria-label', 'Número de colores del degradado'); count.disabled = hueBusy;
    const max = Math.min(15, l.gradient.max);
    for (let i = 1; i <= max; i++) { const o = document.createElement('option'); o.value = i; o.textContent = i + (i === 1 ? ' color' : ' colores'); count.appendChild(o); }
    count.value = Math.min(max, Math.max(1, l.gradient.points || 2));
    const palette = document.createElement('div'); palette.className = 'huepair';
    const draw = () => {
      const old = [...palette.querySelectorAll('input')].map(e => e.value); palette.replaceChildren();
      for (let i = 0; i < Number(count.value); i++) {
        const c = document.createElement('input'); c.type = 'color'; c.className = 'huecolor'; c.disabled = hueBusy;
        c.value = old[i] || (l.gradient.colors?.[i] ? hueXyHex({color:l.gradient.colors[i],brightness:l.brightness}) : i % 2 ? '#3388ff' : '#ff8800'); c.setAttribute('aria-label', 'Color ' + (i + 1) + ' del degradado'); palette.appendChild(c);
      }
    };
    count.onchange = draw; draw();
    const mode = document.createElement('select'); mode.setAttribute('aria-label', 'Distribución del degradado'); mode.disabled = hueBusy;
    for (const v of l.gradient.modes || []) { const o = document.createElement('option'); o.value = v; o.textContent = ({interpolated_palette:'Suave',interpolated_palette_mirrored:'Suave en espejo',random_pixelated:'Píxeles aleatorios'})[v] || v; mode.appendChild(o); }
    const go = document.createElement('button'); go.textContent = 'Aplicar degradado'; go.disabled = hueBusy;
    go.onclick = () => send({ gradient: { colors: [...palette.querySelectorAll('input')].map(c => c.value), ...(mode.value ? { mode: mode.value } : {}) } }, 'cambió el degradado');
    wrap.append(count, palette); if (mode.childElementCount) wrap.appendChild(mode); wrap.appendChild(go);
    rows.push(hueLabelRow('Degradado de colores', wrap));
  }
  if (!isGroup && l.effectsV2?.length) {
    const wrap = document.createElement('div'); wrap.className = 'apiform';
    const effect = document.createElement('select'); effect.disabled = hueBusy; effect.setAttribute('aria-label', 'Efecto avanzado');
    for (const v of [...new Set(['no_effect', ...l.effectsV2])]) { const o = document.createElement('option'); o.value = v; o.textContent = hueName(HUE_EFFECT_NAMES, v); effect.appendChild(o); }
    const color = document.createElement('input'); color.type = 'color'; color.className = 'huecolor'; color.value = hueXyHex(l); color.disabled = hueBusy;
    const white = document.createElement('input'); white.type = 'checkbox'; white.disabled = hueBusy;
    const mirek = document.createElement('input'); mirek.type = 'number'; mirek.min = l.ct?.min || 153; mirek.max = l.ct?.max || 500; mirek.value = l.ct?.mirek || 300; mirek.disabled = hueBusy;
    const speed = hueSlider(0, 100, 50, () => {});
    const go = document.createElement('button'); go.textContent = 'Aplicar efecto avanzado'; go.disabled = hueBusy;
    go.onclick = () => {
      if (white.checked && (!mirek.value || !mirek.checkValidity())) return status('Revisa el blanco del efecto', true);
      send({ effectV2: { effect: effect.value, speed: Number(speed.value) / 100, ...(white.checked ? { mirek: Number(mirek.value) } : { hex: color.value }) } }, 'ajustó el efecto avanzado');
    };
    wrap.append(effect, hueLabelRow('Color del efecto', color), hueLabelRow('Usar blanco en lugar de color', white), hueLabelRow('Blanco del efecto (mirek)', mirek), hueLabelRow('Velocidad del efecto', speed), go);
    rows.push(hueLabelRow('Efectos avanzados', wrap));
  }
  if (l.effects && l.effects.length) {
    const sel = document.createElement('select'); sel.disabled = hueBusy;
    for (const e of ['no_effect', ...l.effects]) {
      const o = document.createElement('option'); o.value = e; o.textContent = hueName(HUE_EFFECT_NAMES, e);
      if (e === (l.effect || 'no_effect')) o.selected = true; sel.appendChild(o);
    }
    sel.onchange = () => send({ effect: sel.value }, 'puso el efecto «' + hueName(HUE_EFFECT_NAMES, sel.value) + '»');
    rows.push(hueLabelRow('Efecto', sel));
  }
  if (!isGroup && l.timedEffects && l.timedEffects.length) {
    const wrap = document.createElement('span'); wrap.className = 'huepair';
    const sel = document.createElement('select'); sel.disabled = hueBusy;
    for (const e of ['no_effect', ...l.timedEffects]) {
      const o = document.createElement('option'); o.value = e; o.textContent = hueName(HUE_TIMED_NAMES, e);
      if (e === (l.timedEffect || 'no_effect')) o.selected = true; sel.appendChild(o);
    }
    const mins = document.createElement('select'); mins.disabled = hueBusy;
    for (const m of [1, 5, 15, 30, 60, 120]) { const o = document.createElement('option'); o.value = m; o.textContent = m + ' min'; if (m === 30) o.selected = true; mins.appendChild(o); }
    const go = document.createElement('button'); go.className = 'small'; go.textContent = 'Aplicar'; go.disabled = hueBusy;
    go.onclick = () => send({ timedEffect: sel.value, duration: Number(mins.value) * 60000 }, 'puso «' + hueName(HUE_TIMED_NAMES, sel.value) + '» durante ' + mins.value + ' min');
    wrap.append(sel, mins, go);
    rows.push(hueLabelRow('Efecto con duración', wrap));
  }
  const trans = document.createElement('select'); trans.disabled = hueBusy;
  for (const [v, t] of [[0, 'Inmediata'], [1000, '1 s'], [3000, '3 s'], [10000, '10 s'], [60000, '1 min'], [600000, '10 min']]) {
    const o = document.createElement('option'); o.value = v; o.textContent = t; trans.appendChild(o);
  }
  const apply = document.createElement('button'); apply.className = 'small'; apply.textContent = 'Encender así'; apply.disabled = hueBusy;
  apply.onclick = () => send({ on: true, dynamics: { duration: Number(trans.value) } }, 'encendió con transición de ' + (Number(trans.value) / 1000) + ' s');
  const pair = document.createElement('span'); pair.className = 'huepair'; pair.append(trans, apply);
  rows.push(hueLabelRow('Transición', pair));
  const sig = document.createElement('span'); sig.className = 'huepair';
  const alert = document.createElement('button'); alert.className = 'small'; alert.textContent = 'Destello suave'; alert.disabled = hueBusy;
  alert.onclick = () => send({ alert: true }, 'hizo un destello suave');
  sig.appendChild(alert);
  for (const s of ['on_off', 'on_off_color', 'alternating']) {
    const b = document.createElement('button'); b.className = 'small'; b.textContent = hueName(HUE_SIGNAL_NAMES, s); b.disabled = hueBusy;
    b.onclick = () => send({ signal: s, signalDuration: 10000 }, 'hizo una señal luminosa');
    sig.appendChild(b);
  }
  rows.push(hueLabelRow('Avisar con la luz (10 s)', sig));
  if (!isGroup && l.dynamics && l.dynamics.speed !== null) {
    const speed = hueSlider(0, 100, Math.round(l.dynamics.speed * 100), v => send({ dynamics: { speed: v / 100 } }, 'ajustó la velocidad dinámica'));
    rows.push(hueLabelRow('Velocidad dinámica', speed));
  }
  if (!isGroup) {
    if (l.owner) {
      const b = document.createElement('button'); b.className = 'small'; b.textContent = 'Localizar esta bombilla'; b.disabled = hueBusy;
      b.onclick = () => hueDo('/hue/identify', { id: l.owner, label: 'localizó la luz «' + l.name + '»' });
      rows.push(hueLabelRow('Identificar', b));
    }
    if (l.powerup) {
    const pu = document.createElement('select'); pu.disabled = hueBusy;
    for (const [v, t] of [['safety', 'Blanco brillante'], ['powerfail', 'Como estaba antes'], ['last_on_state', 'Último estado encendido'], ['custom', 'Personalizado']]) {
      const o = document.createElement('option'); o.value = v; o.textContent = t; if (v === l.powerup) o.selected = true; pu.appendChild(o);
    }
    pu.onchange = () => send({ powerup: pu.value }, 'cambió el comportamiento al volver la luz');
    rows.push(hueLabelRow('Al volver la corriente', pu));
    }
  }
  return rows;
}
function hueDetails(summaryText, rows) {
  if (!rows.length) return null;
  const det = document.createElement('details'); det.className = 'huemore';
  const sum = document.createElement('summary'); sum.textContent = summaryText;
  det.appendChild(sum);
  const body = document.createElement('div'); body.className = 'huebody';
  for (const r of rows) body.appendChild(r);
  det.appendChild(body);
  return det;
}
function hueLightCard(l) {
  const send = (change, label) => hueDo('/hue/light', { id: l.id, ...change, label: label + ' en «' + l.name + '»' });
  const card = document.createElement('div'); card.className = 'hueg huelight' + (l.on ? ' on' : '');
  const sub = [l.product || l.archetype.replace(/_/g, ' '), l.reachable === false ? 'sin conexión' : '', l.effect ? hueName(HUE_EFFECT_NAMES, l.effect) : ''].filter(Boolean).join(' · ');
  card.appendChild(hueBar({
    name: l.name, sub: sub || 'Luz', on: l.on, brightness: l.brightness, disabled: l.reachable === false,
    toggle: () => send({ on: !l.on }, (l.on ? 'apagó' : 'encendió'))
  }));
  const body = document.createElement('div'); body.className = 'huebody';
  for (const r of hueColorRow(l, send)) body.appendChild(r);
  if (body.childElementCount) card.appendChild(body);
  const more = hueDetails('Más opciones', hueExtraRows(l, send, false));
  if (more) card.appendChild(more);
  return card;
}
function hueGroupCard(r, byId, d) {
  const card = document.createElement('div'); card.className = 'hueg huegroup' + (r.on ? ' on' : '');
  const lights = (r.lights || []).map(id => byId[id]).filter(Boolean);
  const onCount = lights.filter(l => l.on).length;
  const send = (change, label) => hueDo('/hue/group', { id: r.grouped, ...change, label: label + ' en «' + r.name + '»' });
  card.appendChild(hueBar({
    name: r.name,
    sub: hueCount(r.count ?? lights.length) + ((r.onCount ?? onCount) ? ' · ' + (r.onCount ?? onCount) + ' encendida' + ((r.onCount ?? onCount) === 1 ? '' : 's') : '') + (r.kind === 'zone' ? ' · zona' : ''),
    on: r.on === true, brightness: r.brightness, disabled: !r.grouped,
    toggle: () => send({ on: !r.on }, r.on ? 'apagó' : 'encendió')
  }));
  if (r.grouped) {
    const body = document.createElement('div'); body.className = 'huebody';
    const sample = lights.find(l => l.color) || lights.find(l => l.ct) || lights[0] || {};
    for (const row of hueColorRow({ brightness: r.brightness === null ? 50 : r.brightness, minBrightness: 1, color: sample.color ? sample.color : null, ct: sample.ct || null }, send)) body.appendChild(row);
    card.appendChild(body);
  }
  const scenes = (d.scenes || []).filter(s => s.group === r.id);
  const smart = (d.smartScenes || []).filter(s => s.group === r.id);
  if (scenes.length || smart.length) {
    const row = document.createElement('div'); row.className = 'huescenes';
    for (const s of scenes) {
      const b = document.createElement('button'); b.className = 'huescene' + (s.active ? ' on' : ''); b.textContent = s.name; b.disabled = hueBusy;
      b.onclick = () => hueDo('/hue/scene', { id: s.id, action: 'active', name: s.name, label: 'activó la escena «' + s.name + '» en «' + r.name + '»' });
      row.appendChild(b);
    }
    for (const s of smart) {
      const b = document.createElement('button'); b.className = 'huescene nat' + (s.active ? ' on' : ''); b.textContent = '☀ ' + s.name; b.disabled = hueBusy;
      b.onclick = () => hueDo('/hue/smartscene', { id: s.id, on: !s.active, label: (s.active ? 'desactivó' : 'activó') + ' la escena natural «' + s.name + '»' });
      row.appendChild(b);
    }
    card.appendChild(row);
  }
  if (r.id && session()?.user === 'antonio') {
    const wrap = document.createElement('div'); wrap.className = 'huebody apiform';
    const name = document.createElement('input'); name.placeholder = 'Nombre de la escena'; name.maxLength = 60; name.setAttribute('aria-label', 'Nombre de la nueva escena'); name.disabled = hueBusy;
    const save = document.createElement('button'); save.textContent = 'Guardar luces actuales como escena'; save.disabled = hueBusy || !lights.length;
    save.onclick = () => {
      if (!name.value.trim()) return status('Escribe un nombre para la escena', true);
      const actions = lights.map(l => {
        const action = { on: { on: l.on } };
        if (l.brightness !== null) action.dimming = { brightness: l.brightness };
        if (l.ct?.mirek !== null && l.ct?.mirek !== undefined) action.color_temperature = { mirek: l.ct.mirek };
        else if (l.color) action.color = { xy: l.color };
        return { target: { rid: l.id, rtype: 'light' }, action };
      });
      hueManage({ method: 'POST', kind: 'scene', data: { metadata: { name: name.value.trim() }, group: { rid: r.id, rtype: r.kind }, actions } }, 'Guardar la nueva escena');
    };
    wrap.append(name, save); card.appendChild(hueDetails('Crear escena', [wrap]));
  }
  if (scenes.length) {
    const settings = [];
    for (const scene of scenes) {
      const wrap = document.createElement('div'); wrap.className = 'huebody';
      if (session()?.user === 'antonio') {
        const name = document.createElement('input'); name.value = scene.name; name.maxLength = 60; name.setAttribute('aria-label', 'Nombre de la escena'); name.disabled = hueBusy;
        const rename = document.createElement('button'); rename.textContent = 'Renombrar escena'; rename.disabled = hueBusy;
        rename.onclick = () => { if (name.value.trim()) hueManage({ method: 'PUT', kind: 'scene', id: scene.id, data: { metadata: { name: name.value.trim() } } }, 'Renombrar la escena'); };
        const remove = document.createElement('button'); remove.textContent = 'Borrar escena'; remove.disabled = hueBusy;
        remove.onclick = () => hueManage({ method: 'DELETE', kind: 'scene', id: scene.id }, 'Borrar «' + scene.name + '». No se puede deshacer');
        wrap.append(hueLabelRow('Nombre de la escena', name), rename, remove);
      }
      const mode = document.createElement('select'); mode.disabled = hueBusy;
      for (const [id, name] of [['active', 'Normal'], ['static', 'Fija'], ...(scene.dynamic ? [['dynamic_palette', 'Dinámica']] : [])]) {
        const o = document.createElement('option'); o.value = id; o.textContent = name; mode.appendChild(o);
      }
      wrap.appendChild(hueLabelRow('Forma de activar', mode));
      const brightness = hueSlider(1, 100, 100, () => {});
      wrap.appendChild(hueLabelRow('Brillo de la escena', brightness));
      const transition = document.createElement('input'); transition.type = 'number'; transition.min = 0; transition.max = 6000; transition.value = 0; transition.disabled = hueBusy;
      wrap.appendChild(hueLabelRow('Transición (segundos)', transition));
      let speed, auto;
      if (scene.dynamic) {
        speed = hueSlider(0, 100, Math.round((scene.speed ?? 0.5) * 100), () => {});
        wrap.appendChild(hueLabelRow('Velocidad', speed));
        auto = document.createElement('input'); auto.type = 'checkbox'; auto.checked = scene.autoDynamic; auto.disabled = hueBusy;
        wrap.appendChild(hueLabelRow('Activar siempre como dinámica', auto));
      }
      const go = document.createElement('button'); go.className = 'small'; go.textContent = 'Aplicar y activar'; go.disabled = hueBusy;
      go.onclick = () => {
        const duration = Number(transition.value) * 1000;
        if (!transition.value.trim() || !Number.isFinite(duration) || duration < 0 || duration > 6000000) return status('La transición va de 0 a 6000 segundos', true);
        hueDo('/hue/scene', { id: scene.id, name: scene.name, action: mode.value, brightness: Number(brightness.value), duration, ...(speed ? { speed: Number(speed.value) / 100, autoDynamic: auto.checked } : {}) });
      };
      wrap.appendChild(go);
      settings.push(hueDetails(scene.name, [wrap]));
    }
    card.appendChild(hueDetails('Opciones de las escenas', settings));
  }
  if (lights.length) {
    const det = document.createElement('details'); det.className = 'huemore';
    const sum = document.createElement('summary'); sum.textContent = 'Luces de ' + r.name + ' (' + lights.length + ')';
    det.appendChild(sum);
    const inner = document.createElement('div'); inner.className = 'huenested';
    for (const l of lights) inner.appendChild(hueLightCard(l));
    det.appendChild(inner); card.appendChild(det);
  }
  if (r.grouped) {
    const more = hueDetails('Más opciones de ' + r.name, hueExtraRows({ effects: r.effects || [] }, send, true));
    if (more) card.appendChild(more);
  }
  return card;
}
function hueSensorTile(s) {
  const t = document.createElement('div'); t.className = 'sntile' + (s.kind === 'motion' && s.value ? ' ok' : '');
  const icon = { motion: '🚶', temperature: '🌡️', light_level: '☀️', contact: '🚪', tamper: '🔧' }[s.kind] || '📟';
  const value = s.kind === 'motion' ? (s.value ? 'Movimiento' : 'Sin movimiento')
    : s.kind === 'temperature' ? (s.value === null ? '—' : s.value.toFixed(1) + ' °C')
    : s.kind === 'light_level' ? (s.value === null ? '—' : (s.value === 0 ? 0 : Math.round(10 ** ((s.value - 1) / 10000))) + ' lx')
    : s.kind === 'contact' ? (s.value ? 'Cerrado' : 'Abierto')
    : s.value ? 'Manipulado' : 'Correcto';
  const bat = s.battery && s.battery.level !== null ? ' · ' + s.battery.level + ' %' : '';
  t.innerHTML = '<div class="si"></div><div class="sv"></div><div class="sl"></div>';
  t.querySelector('.si').textContent = icon;
  t.querySelector('.sv').textContent = value;
  t.querySelector('.sl').textContent = s.name + bat;
  if (['motion', 'temperature', 'light_level', 'contact'].includes(s.kind)) {
    const b = document.createElement('button'); b.className = 'small huemini'; b.textContent = s.enabled ? 'Activado' : 'Desactivado'; b.disabled = hueBusy;
    b.onclick = () => hueDo('/hue/sensor', { id: s.id, kind: s.kind, enabled: !s.enabled, label: (s.enabled ? 'desactivó' : 'activó') + ' el sensor «' + s.name + '»' });
    t.appendChild(b);
  }
  return t;
}
function renderHue() {
  const d = hue; if (!d) return;
  const lights = d.lights || [];
  const byId = Object.fromEntries(lights.map(l => [l.id, l]));
  const on = lights.filter(l => l.on).length;
  $('hueState').textContent = 'Philips Hue · ' + hueCount(lights.length) + ' · ' + on + ' encendida' + (on === 1 ? '' : 's') + ' · actualizado ' + new Date(d.checkedAt).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  const all = $('hueAll'); all.replaceChildren();
  if (d.all && lights.length) {
    all.appendChild(hueGroupCard({ id: '', kind: 'home', name: 'Todas las luces', grouped: d.all, on: on > 0, brightness: d.allState?.brightness ?? null, effects: [], lights: [], count: lights.length, onCount: on }, byId, d));
  }
  const rooms = $('hueRooms'); rooms.replaceChildren();
  for (const r of d.rooms || []) rooms.appendChild(hueGroupCard(r, byId, d));
  const used = new Set((d.rooms || []).flatMap(r => r.lights || []));
  const rest = lights.filter(l => !used.has(l.id));
  $('hueOtherT').hidden = !rest.length;
  const box = $('hueLights'); box.replaceChildren();
  for (const l of rest) box.appendChild(hueLightCard(l));
  const sensors = d.sensors || [];
  $('hueSensorsT').hidden = !sensors.length;
  const sb = $('hueSensors'); sb.replaceChildren();
  for (const s of sensors) sb.appendChild(hueSensorTile(s));
  const autos = d.automations || [];
  $('hueAutoT').hidden = !autos.length;
  const ab = $('hueAutos'); ab.replaceChildren();
  for (const a of autos) {
    const row = document.createElement('div'); row.className = 'huecard';
    const head = document.createElement('div'); head.className = 'huehead';
    const n = document.createElement('span'); n.className = 'huename'; n.textContent = a.name;
    const b = document.createElement('button'); b.className = 'small'; b.textContent = a.enabled ? 'Activada' : 'Desactivada'; b.disabled = hueBusy;
    b.onclick = () => hueDo('/hue/automation', { id: a.id, enabled: !a.enabled, label: (a.enabled ? 'desactivó' : 'activó') + ' la automatización «' + a.name + '»' });
    head.append(n, b); row.appendChild(head); ab.appendChild(row);
  }
  if (!lights.length && !(d.rooms || []).length) $('hueLights').innerHTML = '<div class="alog note">El puente no tiene luces todavía.</div>';
  const manage = $('hueManagement');
  if (session()?.user === 'antonio' && !manage.childElementCount) {
    manage.append(hueRoomManager(), apiWorkbench('hue'));
  }
}
async function hueManage(order, label) {
  if (hueBusy || session()?.user !== 'antonio' || !confirm('¿' + label + '?')) return;
  hueBusy = true;
  try {
    await api('/hue/resource', { method: 'POST', body: JSON.stringify({ ...order, confirmed: true }) });
    $('hueManagement').replaceChildren();
    status('Cambio aceptado por Hue');
  } catch (e) { if (e.message !== 'login') status('Hue: ' + e.message, true); }
  finally { hueBusy = false; await loadHue(); }
}
function hueRoomManager() {
  const form = document.createElement('div'); form.className = 'apiform';
  const choose = document.createElement('select'); choose.setAttribute('aria-label', 'Habitación o zona para editar');
  const add = document.createElement('option'); add.value = ''; add.textContent = 'Crear habitación o zona'; choose.appendChild(add);
  for (const r of hue.rooms || []) { const o = document.createElement('option'); o.value = r.id; o.textContent = r.name; choose.appendChild(o); }
  const kind = document.createElement('select');
  for (const [id, text] of [['room','Habitación'],['zone','Zona']]) { const o = document.createElement('option'); o.value = id; o.textContent = text; kind.appendChild(o); }
  const name = document.createElement('input'); name.maxLength = 60; name.setAttribute('aria-label', 'Nombre de habitación o zona');
  const lights = document.createElement('div');
  const update = () => {
    const r = (hue.rooms || []).find(r => r.id === choose.value);
    name.value = r?.name || ''; kind.value = r?.kind || 'room'; kind.disabled = !!r; lights.replaceChildren();
    for (const l of hue.lights || []) {
      const check = document.createElement('input'); check.type = 'checkbox'; check.value = l.id; check.checked = !!r?.lights.includes(l.id);
      const label = document.createElement('label'); label.append(check, document.createTextNode(' ' + l.name)); lights.appendChild(label);
    }
  };
  choose.onchange = update; update();
  const save = document.createElement('button'); save.textContent = 'Guardar habitación o zona';
  save.onclick = () => {
    if (!name.value.trim()) return status('Escribe un nombre', true);
    const selected = [...lights.querySelectorAll('input:checked')].map(c => hue.lights.find(l => l.id === c.value));
    const children = kind.value === 'room' ? [...new Set(selected.map(l => l.owner).filter(Boolean))].map(rid => ({ rid, rtype:'device' })) : selected.map(l => ({ rid:l.id, rtype:'light' }));
    const r = (hue.rooms || []).find(r => r.id === choose.value);
    hueManage({ method:r?'PUT':'POST',kind:kind.value,...(r?{id:r.id}:{}),data:{metadata:{name:name.value.trim(),archetype:r?.archetype || 'other'},children} }, 'Guardar el grupo. Las luces pueden cambiar de habitación');
  };
  const remove = document.createElement('button'); remove.textContent = 'Borrar habitación o zona';
  remove.onclick = () => {
    const r = (hue.rooms || []).find(r => r.id === choose.value);
    if (r) hueManage({method:'DELETE',kind:r.kind,id:r.id}, 'Borrar «' + r.name + '» y sus escenas. No se puede deshacer');
  };
  form.append(choose,hueLabelRow('Tipo',kind),hueLabelRow('Nombre',name),lights,save,remove);
  return hueDetails('Habitaciones y zonas: crear, editar o borrar',[form]);
}
const apiStreams = new Set();
const HUE_RESOURCE_NAMES = { light:'Luces',grouped_light:'Grupos de luces',room:'Habitaciones',zone:'Zonas',scene:'Escenas',smart_scene:'Escenas naturales y horarios',behavior_instance:'Automatizaciones',behavior_script:'Tipos de automatización',device:'Dispositivos',motion:'Movimiento',temperature:'Temperatura',light_level:'Iluminación',contact:'Contacto',button:'Botones',relative_rotary:'Mandos giratorios',device_power:'Baterías',bridge:'Puente',bridge_home:'Casa',entertainment_configuration:'Áreas de entretenimiento',geolocation:'Ubicación',zigbee_device_discovery:'Buscar dispositivos',device_software_update:'Actualizaciones' };
function apiWorkbench(service, device) {
  const isHue = service === 'hue', admin = session()?.user === 'antonio';
  const form = document.createElement('div'); form.className = 'apiform';
  const note = document.createElement('div'); note.className = 'note';
  note.textContent = isHue ? 'Acceso a todos los recursos que publique tu puente: consulta, creación, edición y borrado. Las opciones poco habituales se editan en formato JSON. No pegues claves ni contraseñas. La sincronización de música y vídeo requiere conexión local, no este servidor en la nube.'
    : 'Consulta programas recientes, consumibles, averías, cámara, mapas y eventos si el aparato los admite. Antonio también puede enviar los campos completos de las órdenes de la API.';
  const resource = document.createElement('select'); resource.setAttribute('aria-label', isHue ? 'Recurso Hue' : 'Información Miele');
  const mieleNames = {device:'Toda la información',ident:'Modelo e identificación',state:'Estado completo',lastUsedPrograms:'Últimos programas',fillingLevels:'Consumibles',failureDetails:'Detalle de averías',camera:'Cámara',rooms:'Mapas y habitaciones del robot',actions:'Todas las acciones disponibles',programs:'Todos los programas y parámetros',events:'Eventos en directo (hasta 1 minuto)'};
  for (const id of isHue ? [...new Set([...(hue.resourceTypes || []),'scene','room','zone','smart_scene','behavior_instance'])].sort() : Object.keys(mieleNames)) {
    const o = document.createElement('option'); o.value = id; o.textContent = isHue ? HUE_RESOURCE_NAMES[id] || id.replace(/_/g,' ') : mieleNames[id]; resource.appendChild(o);
  }
  const item = document.createElement('select'); item.setAttribute('aria-label','Elemento Hue'); item.hidden = !isHue;
  const method = document.createElement('select'); method.setAttribute('aria-label','Operación de la API');
  const payload = document.createElement('textarea'); payload.setAttribute('aria-label','Datos de la operación en JSON'); payload.value = '{}';
  const readout = document.createElement('pre'); readout.setAttribute('aria-live','polite');
  const photo = document.createElement('img'); photo.alt = 'Imagen actual del aparato Miele'; photo.hidden = true;
  const run = document.createElement('button'); run.textContent = 'Consultar';
  let records = [], busy = false, stream = null;
  const operations = () => {
    method.replaceChildren();
    const options = isHue ? [['GET','Consultar'],['PUT','Editar'],['POST','Crear'],['DELETE','Borrar']] : [['GET','Consultar'],...(admin && ['actions','programs','rooms'].includes(resource.value) ? [['PUT','Enviar orden avanzada']] : [])];
    for (const [id,text] of options) { const o = document.createElement('option'); o.value = id; o.textContent = text; method.appendChild(o); }
    item.replaceChildren(); const o = document.createElement('option'); o.value = ''; o.textContent = 'Todos / nuevo elemento'; item.appendChild(o);
    payload.value = '{}'; records = []; readout.textContent = ''; photo.hidden = true; changed();
  };
  const changed = () => {
    payload.hidden = !['PUT','POST'].includes(method.value);
    item.disabled = method.value === 'POST';
    run.textContent = method.options[method.selectedIndex]?.textContent || 'Consultar';
  };
  resource.onchange = operations; method.onchange = changed;
  item.onchange = () => {
    const r = records.find(r => r.id === item.value);
    readout.textContent = r ? JSON.stringify(r,null,2) : '';
    const data = {};
    if (r?.metadata) data.metadata = { name:r.metadata.name, ...(r.metadata.archetype ? {archetype:r.metadata.archetype} : {}) };
    for (const k of ['configuration','enabled','week_timeslots','transition_duration','actions','palette','speed','auto_dynamic','children']) if (r?.[k] !== undefined) data[k] = r[k];
    payload.value = JSON.stringify(data,null,2);
  };
  operations();
  const det = hueDetails(isHue ? 'Gestión completa de la API de Hue' : 'Más información y funciones de Miele',[form]);
  det.addEventListener('toggle',()=>{if(!det.open)stream?.abort();});
  run.onclick = async () => {
    if (stream) { stream.abort(); return; }
    if (busy || !form.isConnected || (isHue ? hueBusy : mieleBusy || mieleLoading)) return;
    const writing = method.value !== 'GET';
    let data;
    if (writing) {
      if (!admin || (!isHue && mieleStale)) return status('Actualiza los datos antes de enviar órdenes',true);
      if (isHue && method.value !== 'POST' && !item.value) return status('Consulta y selecciona primero un elemento',true);
      if (['PUT','POST'].includes(method.value)) {
        try { data = JSON.parse(payload.value); } catch { return status('Los datos no tienen un formato JSON válido',true); }
        if (!data || typeof data !== 'object' || Array.isArray(data)) return status('Los datos deben ser un objeto JSON',true);
      }
      if (!confirm(method.value === 'DELETE' ? '¿Borrar este elemento? No se puede deshacer y puede afectar a sus escenas o automatizaciones.' : '¿Enviar este cambio a '+(isHue?'Hue':'Miele')+'? Comprueba que sea seguro hacerlo.')) return;
    }
    busy = true; run.disabled = true; resource.disabled = item.disabled = method.disabled = payload.disabled = true;
    if (writing) { if (isHue) hueBusy = true; else mieleBusy = true; }
    let done = false;
    try {
      if (!isHue && resource.value === 'events') {
        stream = new AbortController(); apiStreams.add(stream); run.disabled = false; run.textContent = 'Detener eventos';
        const r = await fetch(API+'/miele/events?id='+encodeURIComponent(device.id),{headers:{authorization:'Bearer '+session().token},signal:stream.signal});
        if (!r.ok) throw new Error('No se pudieron abrir los eventos de Miele ('+r.status+')');
        const reader = r.body.getReader(), decoder = new TextDecoder();
        readout.textContent = 'Escuchando cambios durante un máximo de un minuto…\n';
        while (true) {
          const {value,done} = await reader.read(); if (done) break;
          readout.textContent = (readout.textContent + decoder.decode(value,{stream:true})).slice(-12000);
        }
        return;
      }
      const url = isHue ? '/hue/resource?kind='+encodeURIComponent(resource.value)+(item.value?'&id='+encodeURIComponent(item.value):'') : '/miele/resource?id='+encodeURIComponent(device.id)+'&resource='+encodeURIComponent(resource.value);
      const result = await api(writing ? '/'+service+'/resource' : url,writing ? {method:'POST',body:JSON.stringify(isHue?{method:method.value,kind:resource.value,...(method.value!=='POST'?{id:item.value}:{}),data,confirmed:true}:{id:device.id,resource:resource.value,data,confirmed:true})} : {});
      if (!form.isConnected) return;
      photo.hidden = !result?.image;
      if (result?.image) { photo.src = result.image; readout.textContent = ''; }
      else readout.textContent = JSON.stringify(result,null,2);
      if (isHue && !writing) {
        records = Array.isArray(result?.data) ? result.data : [];
        const old = item.value; item.replaceChildren();
        const all = document.createElement('option'); all.value = ''; all.textContent = 'Todos / nuevo elemento'; item.appendChild(all);
        for (const r of records) { const o = document.createElement('option'); o.value = r.id; o.textContent = r.metadata?.name || r.id; item.appendChild(o); }
        item.value = records.some(r=>r.id===old) ? old : '';
      }
      if (writing) { done = true; status('Operación aceptada. Comprueba el estado.'); }
    } catch (e) { if (e.name !== 'AbortError' && e.message !== 'login') {readout.textContent = e.message;status(e.message,true);} }
    finally {
      if (stream) {apiStreams.delete(stream);stream=null;}
      busy = false; run.disabled = resource.disabled = method.disabled = payload.disabled = false; changed();
      if (writing) {
        if (isHue) {hueBusy=false;if(done){$('hueManagement').replaceChildren();await loadHue();}}
        else {mieleBusy=false;if(done)await loadMiele();}
      }
    }
  };
  form.append(note,hueLabelRow('Sección',resource),item,hueLabelRow('Operación',method),payload,run,photo,readout);
  return det;
}
async function hueDo(path, body) {
  if (hueBusy) return;
  hueBusy = true; renderHue();
  try {
    await api(path, { method: 'POST', body: JSON.stringify(body) });
    status('Hecho');
    setTimeout(() => { loadHue(); }, 1200);
  } catch (e) { if (e.message !== 'login') status('Hue: ' + e.message, true); }
  finally { hueBusy = false; if (hue) renderHue(); }
}
$('hueConnect').onclick = async () => {
  if (hueBusy || session()?.user !== 'antonio') return;
  if (!confirm('¿Conectar Philips Hue? Se abrirá la página oficial de Philips para autorizar el acceso.')) return;
  hueBusy = true;
  try {
    const data = await api('/hue/connect', { method: 'POST', body: '{}' });
    const target = new URL(data.url);
    if (target.origin !== new URL(API).origin || target.pathname !== '/hue/authorize') throw new Error('Dirección de conexión no válida');
    location.assign(target.href);
  } catch (e) { if (e.message !== 'login') status('No se pudo iniciar la conexión: ' + e.message, true); }
  finally { hueBusy = false; }
};
let mieleDevices = [], mieleLoading = false, mieleBusy = false, mieleStale = true, mieleConnected = false;
const mieleIsHob = d => /placa|inducci|hob/i.test([d.type, d.name].filter(Boolean).join(' '));
const mieleIsDishwasher = d => /lavavajillas|dishwasher|vajilla/i.test([d.type, d.name].filter(Boolean).join(' '));
const mieleView = v => ['miele', 'placa', 'lavavajillas'].includes(v);
const MIELE_RUN = [5, 13, 14, 15];
const MIELE_WAIT = [3, 4, 6, 11];
const MIELE_ERR = [8, 9, 12];
const mlFmt = mins => mins >= 60 ? Math.floor(mins / 60) + ' h ' + String(mins % 60).padStart(2, '0') + ' min' : mins + ' min';
function mlBadge(d) {
  const b = document.createElement('span'); b.className = 'mlbadge';
  const raw = d.statusRaw;
  if (MIELE_RUN.includes(raw)) b.classList.add('run');
  else if (MIELE_WAIT.includes(raw)) b.classList.add('wait');
  else if (MIELE_ERR.includes(raw) || d.failure) b.classList.add('err');
  else b.classList.add('off');
  b.textContent = d.status;
  return b;
}
function mlKv(label, value) {
  const k = document.createElement('div'); k.className = 'mlkv';
  k.innerHTML = '<div class="k"></div><div class="v"></div>';
  k.querySelector('.k').textContent = label;
  k.querySelector('.v').textContent = value;
  return k;
}
function mlPicker(options, label, run, current) {
  const wrap = document.createElement('div'); wrap.className = 'huepair';
  const sel = document.createElement('select'); sel.disabled = mieleLoading || mieleBusy;
  sel.setAttribute('aria-label', label);
  for (const o of options) {
    const op = document.createElement('option'); op.value = String(o.id); op.textContent = o.name;
    if (current !== undefined && String(o.id) === String(current)) op.selected = true;
    sel.appendChild(op);
  }
  const b = document.createElement('button'); b.className = 'small'; b.textContent = label; b.disabled = sel.disabled;
  b.onclick = () => { const o = options.find(x => String(x.id) === sel.value); if (o) run(o); };
  wrap.append(sel, b);
  return wrap;
}
function mlControls(d, data, box) {
  box.replaceChildren();
  let any = false;
  const add = node => { box.appendChild(node); any = true; };
  const bar = nodes => { const r = document.createElement('div'); r.className = 'huepair'; for (const n of nodes) r.appendChild(n); return r; };
  if ((data.actions || []).length) {
    add(bar((data.actions || []).map(a => {
      const b = document.createElement('button'); b.className = 'small'; b.textContent = a.label;
      b.onclick = () => sendMiele(d, a); return b;
    })));
  }
  if ((data.programs || []).length) {
    const wrap = document.createElement('div'); wrap.className = 'huebody';
    const sel = document.createElement('select'); sel.setAttribute('aria-label', 'Programa Miele');
    for (const p of data.programs) { const o = document.createElement('option'); o.value = p.id; o.textContent = p.name; sel.appendChild(o); }
    const params = document.createElement('div'); params.className = 'mlctl';
    const fields = {};
    const update = () => {
      params.replaceChildren();
      const p = data.programs.find(p => String(p.id) === sel.value);
      for (const k of ['temperature', 'duration']) {
        delete fields[k];
        if (!p[k]) continue;
        const inp = document.createElement('input'); inp.type = 'number'; inp.min = p[k].min; inp.max = p[k].max; inp.step = p[k].step || 1; inp.required = p[k].mandatory;
        inp.placeholder = p[k].min + ' a ' + p[k].max; fields[k] = inp;
        params.appendChild(hueLabelRow((k === 'temperature' ? 'Temperatura del programa (°C)' : 'Duración del programa (min)') + (p[k].mandatory ? ' · obligatoria' : ' · opcional'), inp));
      }
    };
    sel.onchange = update; update();
    const go = document.createElement('button'); go.className = 'small'; go.textContent = 'Seleccionar e iniciar';
    go.onclick = () => {
      const p = data.programs.find(p => String(p.id) === sel.value);
      const order = { key: 'program', label: 'Seleccionar e iniciar «' + p.name + '»', programId: p.id };
      for (const k of ['temperature', 'duration']) {
        const inp = fields[k]; if (!inp) continue;
        if (!inp.value.trim() && !p[k].mandatory) continue;
        if (!inp.value.trim() || !inp.checkValidity()) return status('Revisa la temperatura y la duración del programa', true);
        order[k] = Number(inp.value);
      }
      sendMiele(d, order);
    };
    wrap.append(sel, params, go); add(hueLabelRow('Programa', wrap));
  }
  for (const t of data.temperatures || []) {
    const zones = data.temperatures.length > 1;
    const wrap = document.createElement('div'); wrap.className = 'huepair';
    const inp = document.createElement('input'); inp.type = 'number'; inp.min = t.min; inp.max = t.max; inp.step = 1;
    inp.placeholder = t.min + ' a ' + t.max; inp.style.width = '6em';
    inp.setAttribute('aria-label', 'Temperatura' + (zones ? ' de la zona ' + t.zone : ''));
    const b = document.createElement('button'); b.className = 'small'; b.textContent = 'Aplicar';
    b.onclick = () => {
      const v = Number(inp.value);
      if (!inp.value.trim() || !Number.isInteger(v) || v < t.min || v > t.max) return status('Elige una temperatura entre ' + t.min + ' y ' + t.max + ' °C', true);
      sendMiele(d, { key: 'temperature', label: 'Ajustar temperatura' + (zones ? ' de la zona ' + t.zone : '') + ' a ' + v + ' °C', zone: t.zone, value: v });
    };
    wrap.append(inp, b);
    add(hueLabelRow('Temperatura objetivo' + (zones ? ' · zona ' + t.zone : '') + ' (' + t.min + ' a ' + t.max + ' °C)', wrap));
  }
  if ((data.ventilation || []).length) {
    const names = { 0: 'Apagada', 1: 'Nivel 1', 2: 'Nivel 2', 3: 'Nivel 3', 4: 'Nivel 4 (intensivo)' };
    add(hueLabelRow('Ventilación', mlPicker(data.ventilation.map(v => ({ id: v, name: names[v] || 'Nivel ' + v })), 'Aplicar',
      o => sendMiele(d, { key: 'ventilation', label: 'Poner la ventilación en ' + o.name.toLowerCase(), step: Number(o.id) }))));
  }
  if ((data.runOnTime || []).length) {
    add(hueLabelRow('Seguir funcionando tras apagar', mlPicker(data.runOnTime.map(v => ({ id: v, name: v + ' min' })), 'Aplicar',
      o => sendMiele(d, { key: 'runOnTime', label: 'Seguir funcionando ' + o.name, value: Number(o.id) }))));
  }
  if ((data.modes || []).length) {
    add(hueLabelRow('Modo', mlPicker(data.modes, 'Aplicar',
      o => sendMiele(d, { key: 'mode', label: o.name, value: Number(o.id) }))));
  }
  if ((data.colors || []).length) {
    add(hueLabelRow('Color', mlPicker(data.colors, 'Aplicar',
      o => sendMiele(d, { key: 'color', label: 'Poner el color ' + o.name.toLowerCase(), value: String(o.id) }))));
  }
  if (data.startTime) {
    const wrap = document.createElement('div'); wrap.className = 'huepair';
    const h = document.createElement('input'); h.type = 'number'; h.min = 0; h.max = 23; h.placeholder = 'h'; h.style.width = '4em'; h.setAttribute('aria-label', 'Horas de espera');
    const m = document.createElement('input'); m.type = 'number'; m.min = 0; m.max = 59; m.placeholder = 'min'; m.style.width = '4.5em'; m.setAttribute('aria-label', 'Minutos de espera');
    const b = document.createElement('button'); b.className = 'small'; b.textContent = 'Programar';
    b.onclick = () => {
      const hh = Number(h.value), mm = Number(m.value);
      if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59 || hh + mm === 0) return status('Pon las horas (0-23) y los minutos (0-59) de espera', true);
      sendMiele(d, { key: 'startTime', label: 'Retrasar el inicio ' + hh + ' h ' + mm + ' min', hours: hh, minutes: mm });
    };
    wrap.append(h, m, b);
    add(hueLabelRow('Inicio diferido', wrap));
  }
  if (data.deviceName) {
    const wrap = document.createElement('div'); wrap.className = 'huepair';
    const inp = document.createElement('input'); inp.type = 'text'; inp.maxLength = 60; inp.value = d.name; inp.setAttribute('aria-label', 'Nombre del aparato');
    const b = document.createElement('button'); b.className = 'small'; b.textContent = 'Renombrar';
    b.onclick = () => {
      const v = inp.value.trim();
      if (!v) return status('Escribe un nombre para el aparato', true);
      sendMiele(d, { key: 'deviceName', label: 'Renombrar a «' + v + '»', value: v });
    };
    wrap.append(inp, b);
    add(hueLabelRow('Nombre en Miele', wrap));
  }
  if (!any) box.textContent = 'No hay controles disponibles ahora para este aparato.';
}
function mieleCard(d) {
  const card = document.createElement('div'); card.className = 'mldev';
  const head = document.createElement('div'); head.className = 'mlhead';
  const left = document.createElement('div');
  const name = document.createElement('div'); name.className = 'mlname'; name.textContent = d.name;
  const model = document.createElement('div'); model.className = 'mlmodel'; model.textContent = [d.type, d.model].filter(Boolean).join(' · ');
  left.append(name, model);
  head.append(left, mlBadge(d));
  card.appendChild(head);
  if (d.program) { const p = document.createElement('div'); p.className = 'mlprog'; p.textContent = d.program; card.appendChild(p); }
  if (d.phase) { const p = document.createElement('div'); p.className = 'mlphase'; p.textContent = d.phase; card.appendChild(p); }
  if (d.remaining !== null && d.remaining !== undefined) {
    const big = document.createElement('div'); big.className = 'mlbig'; big.textContent = mlFmt(d.remaining); card.appendChild(big);
    const total = (d.elapsed || 0) + d.remaining;
    if (total > 0) {
      const w = document.createElement('div'); w.className = 'mlbarw';
      const b = document.createElement('div'); b.className = 'mlbar'; b.style.width = Math.round((d.elapsed || 0) / total * 100) + '%';
      w.appendChild(b); card.appendChild(w);
      const t = document.createElement('div'); t.className = 'mltime';
      const a = document.createElement('span'); a.textContent = d.elapsed ? 'Lleva ' + mlFmt(d.elapsed) : 'Sin empezar';
      const z = document.createElement('span'); z.textContent = 'Quedan ' + mlFmt(d.remaining);
      t.append(a, z); card.appendChild(t);
    }
  }
  if (d.startIn) { const s = document.createElement('div'); s.className = 'mlphase'; s.textContent = 'Empieza en ' + mlFmt(d.startIn); card.appendChild(s); }
  const unit = u => u === 'Celsius' ? ' °C' : u === 'Fahrenheit' ? ' °F' : u ? ' ' + u : '';
  const cells = [];
  for (const t of d.temperatures || []) cells.push(mlKv('Temperatura', t.value.toLocaleString('es-ES') + unit(t.unit)));
  for (const t of d.targets || []) cells.push(mlKv('Objetivo' + (t.zone !== null && (d.targets || []).length > 1 ? ' zona ' + t.zone : ''), t.value.toLocaleString('es-ES') + unit(t.unit)));
  for (const e of d.extras || []) cells.push(mlKv('Detalle', e));
  if (cells.length) {
    const g = document.createElement('div'); g.className = 'mlgrid';
    for (const c of cells) g.appendChild(c);
    card.appendChild(g);
  }
  const warn = d.door ? 'Puerta abierta' : d.failure ? 'Miele indica una avería. Revisa el aparato.' : d.info ? 'El aparato indica un aviso. Revísalo en Miele.' : '';
  if (warn) { const a = document.createElement('div'); a.className = d.failure || d.door ? 'alog shalarm' : 'alog note'; a.textContent = warn; card.appendChild(a); }
  const remoteTxt = d.remote && (d.remote.full === false || d.remote.mobileStart === false) ? 'MobileStart desactivado en el aparato: actívalo para poder controlarlo.'
    : d.remote && d.remote.smartGrid ? 'SmartGrid activo: la red eléctrica gestiona este aparato.' : '';
  if (remoteTxt) { const r = document.createElement('div'); r.className = 'alog note'; r.textContent = remoteTxt; card.appendChild(r); }
  const controls = document.createElement('div'); controls.className = 'mlctl';
  const button = document.createElement('button'); button.className = 'small'; button.textContent = 'Ver controles';
  button.disabled = mieleLoading || mieleBusy || mieleStale;
  button.onclick = async () => {
    button.disabled = true; button.textContent = 'Consultando controles…';
    try {
      const data = await api('/miele/actions?id=' + encodeURIComponent(d.id));
      if (!controls.isConnected || mieleLoading || mieleBusy || mieleStale) return;
      mlControls(d, data, controls);
    } catch (e) {
      if (e.message !== 'login' && controls.isConnected) {
        button.textContent = 'Reintentar consulta'; button.disabled = false;
        status('No se pudieron consultar los controles: ' + e.message, true);
      }
    }
  };
  controls.appendChild(button); card.appendChild(controls);
  card.appendChild(apiWorkbench('miele', d));
  return card;
}
function renderMiele() {
  for (const c of apiStreams) c.abort();
  const box = $('mlDevices'); box.replaceChildren();
  const plBox = $('plDevices'); plBox.replaceChildren();
  const dwBox = $('dwDevices'); dwBox.replaceChildren();
  const busy = mieleLoading || mieleBusy;
  $('mlConnect').hidden = $('mlConnectNote').hidden = session()?.user !== 'antonio' || mieleConnected;
  $('mlConnect').disabled = busy;
  if (mieleView(view)) $('refresh').disabled = busy;
  for (const d of mieleDevices) {
    (mieleIsHob(d) ? plBox : mieleIsDishwasher(d) ? dwBox : box).appendChild(mieleCard(d));
  }
  if (mieleDevices.length && !plBox.childElementCount) plBox.innerHTML = '<div class="alog note">No se encontró la placa entre tus aparatos Miele.</div>';
  if (mieleDevices.length && !dwBox.childElementCount) dwBox.innerHTML = '<div class="alog note">No se encontró el lavavajillas entre tus aparatos Miele.</div>';
  if (mieleDevices.length && !box.childElementCount) box.innerHTML = '<div class="alog note">La placa y el lavavajillas tienen sus propios módulos en el inicio.</div>';
}
const mlStatus = m => { $('mlState').textContent = m; $('plState').textContent = m; $('dwState').textContent = m; };
async function loadMiele() {
  if (mieleLoading || mieleBusy || !session()) return;
  mieleLoading = true; renderMiele(); mlStatus('Consultando Miele…');
  try {
    const data = await api('/miele');
    mieleDevices = data.devices || []; mieleStale = false; mieleConnected = !!data.connected;
    mlStatus(!data.configured ? 'Faltan los secretos de Miele en Cloudflare.'
      : !data.connected ? 'Cuenta sin conectar. Antonio puede conectarla desde el módulo Lavadora/secadora.'
      : !mieleDevices.length ? 'No hay aparatos autorizados. Revisa tu cuenta y los permisos concedidos en Miele.'
      : 'Consultado ' + new Date(data.checkedAt).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }));
  } catch (e) {
    mieleStale = true;
    if (e.message !== 'login') mlStatus('No disponible: ' + e.message + (mieleDevices.length ? '. Se muestran datos anteriores; los controles están desactivados.' : ''));
  } finally { mieleLoading = false; renderMiele(); }
}
async function sendMiele(device, action) {
  if (mieleLoading || mieleBusy || mieleStale) return;
  if (!confirm('¿' + action.label + ' en «' + device.name + '»? Comprueba que el aparato esté preparado y sea seguro hacerlo.')) return;
  mieleBusy = true; renderMiele(); status('Enviando orden a Miele…');
  let message = '', failed = false;
  try {
    const order = { id: device.id, action: action.key, confirmed: true };
    for (const k of ['programId', 'zone', 'value', 'step', 'hours', 'minutes', 'temperature', 'duration']) if (action[k] !== undefined) order[k] = action[k];
    await api('/miele/action', { method: 'POST', body: JSON.stringify(order) });
    message = 'Orden aceptada por Miele. Comprueba el estado del aparato.';
  } catch (e) {
    if (e.message !== 'login') { message = 'No se pudo confirmar la orden: ' + e.message + '. Comprueba el aparato antes de repetir.'; failed = true; }
  } finally { mieleBusy = false; await loadMiele(); if (message) status(message, failed); }
}
$('mlConnect').onclick = async () => {
  if (mieleBusy || mieleLoading || session()?.user !== 'antonio') return;
  if (!confirm('¿Conectar Miele? Los aparatos que autorices estarán disponibles para los usuarios de esta app.')) return;
  mieleBusy = true; renderMiele();
  try {
    const data = await api('/miele/connect', { method: 'POST', body: '{}' });
    const target = new URL(data.url);
    if (target.origin !== new URL(API).origin || target.pathname !== '/miele/authorize') throw new Error('Dirección de conexión no válida');
    location.assign(target.href);
  } catch (e) { if (e.message !== 'login') status('No se pudo iniciar la conexión: ' + e.message, true); }
  finally { mieleBusy = false; renderMiele(); }
};
$('ghConnect').onclick = async () => {
  if (session()?.user !== 'antonio') return;
  if (!confirm('¿Conectar Google Home? Los aparatos y su estado estarán visibles para todos los usuarios de esta app.')) return;
  $('ghConnect').disabled = true;
  try {
    const data = await api('/admin/google/connect', { method: 'POST', body: '{}' });
    const target = new URL(data.url);
    if (target.origin !== new URL(API).origin || target.pathname !== '/google/authorize') throw new Error('Dirección de conexión no válida');
    location.assign(target.href);
  } catch (e) { if (e.message !== 'login') status('No se pudo iniciar la conexión: ' + e.message, true); }
  finally { $('ghConnect').disabled = false; }
};
const ghIcons = [[/smoke|coalarm|alarm/i, 'detector_smoke'], [/light|lamp|bulb/i, 'lightbulb'], [/thermostat/i, 'thermostat'], [/doorbell/i, 'doorbell'], [/camera/i, 'videocam'], [/lock/i, 'lock'], [/tv|remote|media|cast/i, 'tv'], [/speaker|display|hub|nest/i, 'speaker'], [/outlet|plug|switch/i, 'power'], [/fan/i, 'mode_fan'], [/vacuum|robot/i, 'robot_2'], [/router|wifi|point/i, 'router'], [/blind|cover|shade|shutter|window/i, 'blinds'], [/purifier|air/i, 'air_purifier'], [/charger|evse/i, 'ev_charger'], [/sensor|contact|occupancy|motion|leak|water/i, 'sensors']];
const ghIcon = type => (ghIcons.find(([re]) => re.test(type || '')) || [, 'devices_other'])[1];
const ghShort = k => String(k).split(/[/.]/).pop().replace(/Trait$/, '');
const ghVal = v => v && typeof v === 'object' && !Array.isArray(v) && 'value' in v ? v.value : v;
const ghTxt = v => {
  if (v && typeof v === 'object' && !Array.isArray(v) && Array.isArray(v.synonyms) && v.synonyms.length) return v.synonyms.join(', ');
  v = ghVal(v);
  if (v === true) return 'Sí';
  if (v === false) return 'No';
  if (v === null || v === undefined || v === '') return '—';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
};
const ghConn = c => ({ ONLINE: 'Conectado', OFFLINE: 'Sin conexión', PARTIALLY_ONLINE: 'Conexión parcial' })[c] || c || '—';
const ghWhen = t => t ? new Date(t).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' }) : '—';
const ghTraits = s => Object.fromEntries(Object.entries(s?.traits || {}).map(([k, t]) => [ghShort(k), (t && t.state) || {}]));
function ghSummary(s) {
  const conn = String(s?.resourceConnectivityState || '');
  if (conn.includes('OFFLINE') && !conn.includes('PARTIAL')) return { text: 'Sin conexión', cls: 'offline' };
  const t = ghTraits(s), f = (tr, k) => t[tr] ? ghVal(t[tr][k]) : undefined, parts = [];
  let cls = '';
  if (t.SmokeCoAlarm) {
    const alarm = ['smokeState', 'coState'].some(k => ghVal(t.SmokeCoAlarm[k]) > 0);
    parts.push(alarm ? 'Alarma: ' + ghTxt(t.SmokeCoAlarm.expressedState) : 'Sin alarmas');
    if (alarm) cls = 'alert';
  }
  const on = f('OnOff', 'onOff');
  if (typeof on === 'boolean') { parts.push(on ? 'Encendido' : 'Apagado'); if (on && !cls) cls = 'on'; }
  const lvl = f('LevelControl', 'currentLevel');
  if (on && typeof lvl === 'number') parts.push(Math.round(lvl / 254 * 100) + ' %');
  const temp = f('TemperatureMeasurement', 'measuredValue') ?? f('Thermostat', 'localTemperature');
  if (typeof temp === 'number') parts.push((Math.abs(temp) > 100 ? temp / 100 : temp).toFixed(1).replace('.', ',') + ' °C');
  const hum = f('RelativeHumidityMeasurement', 'measuredValue');
  if (typeof hum === 'number') parts.push(Math.round(hum > 100 ? hum / 100 : hum) + ' % humedad');
  const lock = f('DoorLock', 'lockState');
  if (lock !== undefined) parts.push(lock === 1 ? 'Cerrada' : lock === 2 ? 'Abierta' : ghTxt(t.DoorLock.lockState));
  const bool = f('BooleanState', 'stateValue');
  if (typeof bool === 'boolean') parts.push(bool ? 'Activado' : 'En reposo');
  if (conn.includes('PARTIAL')) parts.push('Conexión parcial');
  return { text: parts.join(' · ') || (s ? 'Conectado' : '—'), cls };
}
let ghData = null, ghLoading = false;
function ghDetail(r) {
  const d = ghData, states = Object.fromEntries(d.states.map(s => [s.id, s])), s = states[r.id];
  const names = Object.fromEntries([...d.states, ...d.resources].map(x => [x.id, x.displayName]));
  const b = $('ghSheetB');
  b.replaceChildren();
  $('ghSheetT').textContent = r.displayName || s?.displayName || 'Aparato';
  const kv = (k, v) => { const row = document.createElement('div'); row.className = 'gh-kv'; const a = document.createElement('span'), c = document.createElement('span'); a.textContent = k; c.textContent = v; row.append(a, c); b.append(row); };
  const sec = t => { const h = document.createElement('div'); h.className = 'gh-trait'; h.textContent = t; b.append(h); };
  const info = r.resourceInfo?.deviceInfo || {};
  const room = (r.parentIds || []).find(p => String(p).startsWith('room@'));
  kv('Habitación', room ? names[room] || '—' : 'Sin habitación');
  kv('Tipo', r.type || s?.type || '—');
  kv('Conexión', ghConn(s?.resourceConnectivityState));
  kv('Actualizado', ghWhen(s?.timestamp));
  if (info.vendorName) kv('Fabricante', info.vendorName);
  if (info.productName) kv('Modelo', info.productName);
  if (info.hardwareVersionString) kv('Versión de hardware', info.hardwareVersionString);
  if (info.softwareVersionString) kv('Versión de software', info.softwareVersionString);
  const parts = d.resources.filter(x => x.isPart && (x.parentIds || []).includes(r.id));
  const addStates = (st, prefix) => {
    for (const [k, t] of Object.entries(st?.traits || {})) {
      sec(prefix + ghShort(k) + (String(t?.connectivityState || '').includes('OFFLINE') ? ' (sin conexión)' : ''));
      const fields = Object.entries((t && t.state) || {});
      if (!fields.length) kv('Estado', t?.stateReportingOmitted ? 'No informado' : '—');
      for (const [f, v] of fields) kv(f, ghTxt(v));
    }
  };
  addStates(s, '');
  for (const p of parts) addStates(states[p.id], (p.displayName || 'Parte') + ' › ');
  if (r.supportedTraits?.length) { sec('Funciones admitidas'); kv('Funciones', r.supportedTraits.map(ghShort).join(', ')); }
  const raw = document.createElement('details'), sum = document.createElement('summary'), pre = document.createElement('pre');
  sum.textContent = 'Datos originales de Google';
  pre.textContent = JSON.stringify({ resource: r, state: s || null, parts: parts.map(p => ({ resource: p, state: states[p.id] || null })) }, null, 2);
  raw.append(sum, pre); b.append(raw);
  $('ghSheet').hidden = false;
}
function ghRender(d) {
  const list = $('ghList');
  list.replaceChildren();
  const states = Object.fromEntries(d.states.map(s => [s.id, s]));
  const names = Object.fromEntries([...d.states, ...d.resources].map(x => [x.id, x.displayName]));
  const devs = d.resources.filter(r => String(r.id).startsWith('device@') && !r.isPart);
  const known = new Set(d.resources.map(r => r.id));
  for (const s of d.states) if (String(s.id).startsWith('device@') && !known.has(s.id)) devs.push({ id: s.id, displayName: s.displayName, type: s.type, parentIds: [] });
  $('ghTop').textContent = d.resources.filter(r => String(r.id).startsWith('structure@')).map(h => h.displayName).filter(Boolean).join(' · ');
  const groups = new Map();
  for (const r of devs) {
    const room = (r.parentIds || []).find(p => String(p).startsWith('room@'));
    const key = room ? names[room] || 'Habitación' : 'Sin habitación';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const keys = [...groups.keys()].sort((a, b) => (a === 'Sin habitación') - (b === 'Sin habitación') || a.localeCompare(b, 'es'));
  for (const key of keys) {
    const h = document.createElement('h3'), grid = document.createElement('div');
    h.className = 'gh-room'; h.textContent = key; grid.className = 'gh-grid';
    for (const r of groups.get(key).sort((a, b) => String(a.displayName).localeCompare(String(b.displayName), 'es'))) {
      const s = states[r.id], sum = ghSummary(s);
      const tile = document.createElement('button'), ic = document.createElement('span'), txt = document.createElement('div'), n = document.createElement('b'), st = document.createElement('span');
      tile.className = 'gh-tile' + (sum.cls ? ' ' + sum.cls : '');
      ic.className = 'ms'; ic.textContent = ghIcon(r.type || s?.type);
      n.textContent = r.displayName || s?.displayName || 'Aparato';
      st.className = 'st'; st.textContent = sum.text;
      txt.append(n, st); tile.append(ic, txt);
      tile.onclick = () => ghDetail(r);
      grid.append(tile);
    }
    list.append(h, grid);
  }
  if (!devs.length) list.textContent = 'Google Home no ha devuelto ningún aparato.';
  $('ghFoot').textContent = devs.length + ' aparatos · Actualizado ' + ghWhen(d.checkedAt);
}
async function loadGoogle() {
  if (ghLoading) return;
  ghLoading = true;
  const admin = session()?.user === 'antonio';
  if (!ghData) { $('ghList').textContent = 'Cargando Google Home…'; $('ghFoot').textContent = ''; }
  try {
    const d = await api('/google');
    if (d.error) throw new Error(d.error);
    if (!d.configured || !d.connected) {
      ghData = null; $('ghTop').textContent = ''; $('ghFoot').textContent = '';
      $('ghList').textContent = !d.configured ? 'Google Home todavía no está configurado.' : admin ? 'Google Home no está conectado. Pulsa «Conectar Google Home».' : 'Google Home no está conectado. Pídeselo a Antonio.';
      $('ghConnect').textContent = 'Conectar Google Home';
      $('ghConnect').hidden = !admin || !d.configured;
      return;
    }
    ghData = d; ghRender(d);
    $('ghConnect').textContent = 'Volver a conectar Google Home';
    $('ghConnect').hidden = !admin;
  } catch (e) {
    if (e.message !== 'login') { $('ghList').textContent = 'No se pudo cargar Google Home: ' + e.message; $('ghConnect').hidden = !admin; }
  } finally { ghLoading = false; }
}
$('ghClose').onclick = () => { $('ghSheet').hidden = true; };
$('ghSheet').onclick = e => { if (e.target === $('ghSheet')) $('ghSheet').hidden = true; };

let cm = null, cms = [], cmSchedLoading = false, cmBusy = false, cmRevision = 0;
let cmTimer = null, cmDeadline = 0, cmAvailable = false, cmLoading = false, cmLastSync = 0, cmError = '';
function cmReset() { cm = null; cmTimer = null; cmDeadline = 0; cmAvailable = false; cmError = ''; cmRevision++; renderCm(); }
function cmSet(d) {
  cm = typeof d.active === 'boolean' ? d.active : null;
  cmAvailable = d.timerAvailable === true; cmTimer = d.timer || null;
  cmDeadline = cmTimer ? performance.now() + Math.max(0, Number(cmTimer.remainingMs) || 0) : 0;
  cmError = d.stateError || ''; cmLastSync = performance.now();
}
const cmLeftMs = () => Math.max(0, cmDeadline - performance.now());
function renderCm() {
  const b = $('cm');
  b.disabled = (cm === null && !cmTimer) || cmBusy;
  b.classList.toggle('on', cm === true); b.classList.toggle('off', cm !== true);
  $('cmTxt').textContent = cmTimer ? 'Detener modo de 60 s' : cm ? 'Continuo ACTIVADO' : 'Modo continuo';
  if (cmError) $('cmState').textContent = cmError;
  else if (cm !== null) $('cmState').textContent = cm ? 'Cada vez que llamen al timbre, el portal se abrirá solo.' : cmTimer ? 'Esperando confirmación del telefonillo.' : 'Modo continuo desactivado: el portal solo se abre con el botón.';
  $('cmTimed').disabled = !cmAvailable || cm !== false || cmBusy || !!cmTimer;
  $('cmTimed').hidden = !!cmTimer;
  $('cmStop').hidden = !cmTimer; $('cmStop').disabled = cmBusy;
  $('cmCount').hidden = !cmTimer;
  $('cmTimerStatus').hidden = !cmTimer;
  $('cmTimedNote').textContent = !cmAvailable
    ? 'El modo de 60 segundos necesita configurar CM_TIMER en Cloudflare. Los controles habituales siguen disponibles.'
    : cm && !cmTimer ? 'El modo continuo ya está activo. Desactívalo antes de iniciar los 60 segundos; no se modificará una activación existente.'
    : 'El portal se abrirá al llamar al timbre durante 60 segundos. El apagado automático no depende de que la app siga abierta.';
  if (cmTimer) {
    const remaining = cmLeftMs(), left = Math.ceil(remaining / 1000);
    $('cmNum').textContent = String(left);
    $('cmCount').className = left <= 5 ? 'end' : left <= 20 ? 'mid' : '';
    $('cmRing').setAttribute('stroke-dashoffset', String(326.73 * (1 - Math.min(1, remaining / 60000))));
    const text = cmError ? 'Estado del telefonillo sin confirmar. El apagado sigue programado en Cloudflare.'
      : cmTimer.error || (cmTimer.phase === 'stopping' || !left ? 'Tiempo agotado. Confirmando desactivación…'
        : cmTimer.phase === 'starting' || cm !== true ? 'Activación pendiente de confirmación. Apagado automático programado.'
        : 'Modo continuo activo. Apagado automático al terminar.');
    if ($('cmTimerStatus').textContent !== text) $('cmTimerStatus').textContent = text;
  }
}
async function loadCm() {
  if (cmBusy || cmLoading) return;
  cmLoading = true;
  const revision = cmRevision;
  if (!cmTimer) $('cmState').textContent = 'Consultando…';
  try {
    const d = await api('/cmode');
    if (revision !== cmRevision) return;
    cmSet(d);
  }
  catch (e) { if (revision !== cmRevision) return; cm = null; cmLastSync = performance.now(); if (e.message !== 'login') cmError = 'No disponible: ' + e.message; }
  finally { cmLoading = false; renderCm(); }
}
$('cm').onclick = async () => {
  if ((cm === null && !cmTimer) || cmBusy) return;
  const to = cmTimer ? false : !cm;
  if (!confirm(to ? '¿Activar el modo continuo? El portal se abrirá cada vez que llamen, hasta que lo desactives.' : '¿Desactivar el modo continuo?')) return;
  await changeCm(to);
};
async function changeCm(active, timed = false) {
  if (cmBusy) return;
  cmBusy = true; cmRevision++; renderCm();
  try {
    const body = { active, ...(timed ? { duration: 60, requestId: crypto.randomUUID() } : {}) };
    const d = await api('/cmode', { method: 'POST', body: JSON.stringify(body) });
    if (typeof d.active === 'boolean' || d.timer) cmSet(d);
    else { cm = null; cmError = 'Orden enviada. Consultando el estado real…'; }
    status(timed ? 'Activación enviada. Apagado automático programado en Cloudflare.' : 'Orden enviada al telefonillo.');
  }
  catch (e) { if (e.message !== 'login') status('No se pudo cambiar: ' + e.message, true); }
  finally { cmBusy = false; renderCm(); await loadCm(); }
}
$('cmTimed').onclick = () => { if (!cmBusy && cm === false && cmAvailable && !cmTimer) return changeCm(true, true); };
$('cmStop').onclick = () => { if (cmTimer) return changeCm(false); };
setInterval(() => {
  if (document.hidden || !session() || !cmTimer || view !== 'portal') return;
  renderCm();
  if (performance.now() - cmLastSync >= (cmLeftMs() ? 5000 : 2000)) loadCm();
}, 250);
async function loadCmSched() {
  if (scheduleSaving) return;
  cmSchedLoading = true; cmEditing = null; $('cmForm').hidden = true;
  try { cms = (await api('/cmsched')).entries || []; renderCmSched(); }
  catch (e) { if (e.message !== 'login') $('cmList').textContent = 'No disponible: ' + e.message; }
  finally { cmSchedLoading = false; }
}
function renderCmSched() {
  drawWeek($('cmWeek'), cms, null);
  schedRows($('cmList'), cms, e => '🔁 ' + e.time + '–' + e.end + ' · ' + daysText(e), editCmSched, 'Sin horarios. Pulsa Añadir horario.');
}
async function saveCmSched(list) {
  if (scheduleSaving) return;
  scheduleControls(true);
  status('Guardando…');
  try { await api('/cmsched', { method: 'POST', body: JSON.stringify({ entries: list }) }); cms = list; $('cmForm').hidden = true; cmEditing = null; renderCmSched(); status('Horarios del modo continuo guardados'); }
  catch (e) { if (e.message !== 'login') status('No se pudieron guardar: ' + e.message, true); }
  finally { scheduleControls(false); }
}
$('cmAdd').onclick = () => {
  const time = $('cmFrom').value, end = $('cmTo').value, days = chipDays($('cmDays'));
  if (!time || !end || time === end) return status('Elige hora de inicio y de fin distintas', true);
  if (!days.length) return status('Elige al menos un día', true);
  saveCmSched([...cms.filter(e => e !== cmEditing), { time, end, days }]);
};
const AUDIT_COLORS = { robot: '#ffd166', antonio: '#7ab8ff' };
function auditColor(who) {
  const known = AUDIT_COLORS[String(who).toLowerCase()];
  if (known) return known;
  let h = 0; for (const c of String(who)) h = (h * 31 + c.charCodeAt(0)) % 360;
  return 'hsl(' + h + ' 75% 72%)';
}
async function loadHistory() {
  const s = session(); if (!s) return;
  const box = $('history'); box.textContent = 'Cargando…';
  try {
    const { r, d } = await apiFetch('/history', { headers: { authorization: 'Bearer ' + s.token } });
    if (r.status === 401) { status('Vuelve a entrar con tu usuario', true); return showLogin(); }
    if (d.error) { box.textContent = 'No disponible: ' + d.error; return; }
    box.innerHTML = '';
    if (!d.entries.length) { box.innerHTML = '<div class="alog">Sin registros todavía.</div>'; return; }
    for (const e of d.entries) {
      const div = document.createElement('div'); div.className = 'alog';
      const f = new Date(e.ts).toLocaleString('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      const w = document.createElement('div'); w.className = 'w';
      const when = document.createElement('span'); when.textContent = f; w.appendChild(when);
      if (e.who) { const who = document.createElement('span'); who.className = 'who'; who.textContent = e.who; who.style.color = auditColor(e.who); w.appendChild(who); }
      const a = document.createElement('div'); a.textContent = e.text;
      div.append(w, a); box.appendChild(div);
    }
  } catch { box.textContent = 'Sin conexión.'; }
}

// Same rules as the worker's runSchedules: a range that crosses midnight belongs to the day it started.
function activeSchedTemps(list, date = new Date()) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const g = t => p.find(x => x.type === t).value;
  const now = g('hour') + ':' + g('minute'), d = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday'));
  const days = s => Array.isArray(s.days) && s.days.length ? s.days : [0, 1, 2, 3, 4, 5, 6];
  const prev = (d + 6) % 7, out = {};
  for (const s of list) {
    if (!s.end || !Number.isFinite(s.temp)) continue;
    const on = s.time < s.end ? days(s).includes(d) && now >= s.time && now < s.end
      : (days(s).includes(d) && now >= s.time) || (now < s.end && days(s).includes(prev));
    if (on) out[s.base] = s;
  }
  return out;
}
let sched = [], schedErr = 'Cargando horarios…';
async function loadSched() {
  if (scheduleSaving) return;
  schedErr = 'Cargando horarios…'; scEditing = null; $('schedForm').hidden = true;
  try { sched = (await api('/sched')).entries || []; schedErr = ''; }
  catch (e) { if (e.message === 'login') return; schedErr = 'Horarios no disponibles: ' + e.message; }
  render();
}
// Shared by the heating and continuous-mode schedules so both screens behave the same. Days use JS numbering (0 = Sunday).
const WEEK = [1, 2, 3, 4, 5, 6, 0], DL = { 1: 'L', 2: 'M', 3: 'X', 4: 'J', 5: 'V', 6: 'S', 0: 'D' };
const hm2m = t => +t.slice(0, 2) * 60 + +t.slice(3, 5);
const daysOf = e => Array.isArray(e.days) && e.days.length ? e.days : WEEK;
function daysText(e) {
  const k = [...daysOf(e)].sort().join();
  if (k === '0,1,2,3,4,5,6') return 'todos los días';
  if (k === '1,2,3,4,5') return 'lunes a viernes';
  if (k === '0,6') return 'fin de semana';
  return WEEK.filter(d => daysOf(e).includes(d)).map(d => DL[d]).join(' ');
}
// Segments of one schedule on weekday d: a range crossing midnight continues on the next day; one with no end is a short mark.
function daySegs(e, d) {
  const s = hm2m(e.time), on = daysOf(e).includes(d);
  if (!e.end) return on ? [[s, Math.min(1440, s + 20)]] : [];
  const f = hm2m(e.end), out = [];
  if (f > s) { if (on) out.push([s, f]); return out; }
  if (on) out.push([s, 1440]);
  if (daysOf(e).includes((d + 6) % 7)) out.push([0, f]);
  return out;
}
function drawSegs(el, list, d, label) {
  el.innerHTML = '';
  for (const e of list) for (const [a, b] of daySegs(e, d)) {
    const s = document.createElement('div'); s.className = 'seg';
    s.style.left = a / 14.4 + '%'; s.style.width = Math.max(0.8, (b - a) / 14.4) + '%';
    if (label && b - a >= 120) s.textContent = label(e);
    el.appendChild(s);
  }
  if (d === new Date().getDay()) {
    const n = document.createElement('div'), t = new Date(); n.className = 'now';
    n.style.left = (t.getHours() * 60 + t.getMinutes()) / 14.4 + '%';
    el.appendChild(n);
  }
}
function drawWeek(el, list, label) {
  el.innerHTML = '<div class="wrow whead"><b></b><div class="tlh"><span>0h</span><span>6h</span><span>12h</span><span>18h</span><span>24h</span></div></div>';
  const today = new Date().getDay();
  for (const d of WEEK) {
    const row = document.createElement('div'); row.className = 'wrow' + (d === today ? ' today' : '');
    row.innerHTML = `<b>${DL[d]}</b><div class="tl"></div>`;
    drawSegs(row.lastChild, list, d, label);
    el.appendChild(row);
  }
}
function schedRows(box, list, text, onEdit, empty) {
  box.innerHTML = '';
  if (!list.length) { box.innerHTML = '<div class="alog"></div>'; box.firstChild.textContent = empty; return; }
  for (const e of [...list].sort((a, b) => a.time.localeCompare(b.time))) {
    const div = document.createElement('div'); div.className = 'alog row';
    const t = document.createElement('div'); t.textContent = text(e);
    const edit = document.createElement('button'); edit.className = 'edit'; edit.textContent = '✎'; edit.setAttribute('aria-label', 'Editar horario ' + e.time);
    edit.onclick = () => onEdit(e);
    div.append(t, edit); box.appendChild(div);
  }
}
function initChips(el) {
  el.innerHTML = '';
  for (const d of WEEK) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'on'; b.textContent = DL[d]; b.dataset.d = d;
    b.onclick = () => b.classList.toggle('on');
    el.appendChild(b);
  }
}
const chipDays = el => [...el.querySelectorAll('button.on')].map(b => +b.dataset.d);
initChips($('scDays')); initChips($('cmDays'));
let scEditing = null, cmEditing = null, scheduleSaving = false;
function scheduleControls(busy) {
  scheduleSaving = busy;
  for (const el of document.querySelectorAll('#schedForm button,#schedForm input,#cmForm button,#cmForm input,#scNew,#cmNew,#schedList button,#cmList button')) el.disabled = busy;
}
function chooseDays(el, entry) { for (const b of el.children) b.classList.toggle('on', daysOf(entry || {}).includes(+b.dataset.d)); }
function editSched(e = null) {
  if (!cur() || schedErr || scheduleSaving) return;
  scEditing = e; $('schedForm').hidden = false;
  $('scTime').value = e?.time || ''; $('scEnd').value = e?.end || ''; $('scTemp').value = e?.temp ?? 21;
  chooseDays($('scDays'), e);
  for (const b of $('scRooms').children) b.classList.toggle('on', +b.dataset.base === (e?.base ?? cur().base));
  $('scAdd').textContent = e ? 'Guardar cambios' : 'Añadir'; $('scDelete').hidden = !e;
}
function editCmSched(e = null) {
  if (scheduleSaving || cmSchedLoading) return;
  cmEditing = e; $('cmForm').hidden = false;
  $('cmFrom').value = e?.time || ''; $('cmTo').value = e?.end || ''; chooseDays($('cmDays'), e);
  $('cmAdd').textContent = e ? 'Guardar cambios' : 'Añadir'; $('cmDelete').hidden = !e;
}
$('scNew').onclick = () => editSched(); $('cmNew').onclick = () => editCmSched();
$('scCancel').onclick = () => { $('schedForm').hidden = true; scEditing = null; };
$('cmCancel').onclick = () => { $('cmForm').hidden = true; cmEditing = null; };
$('scDelete').onclick = () => { if (scEditing && confirm('¿Eliminar este horario?')) saveSched(sched.filter(e => e !== scEditing)); };
$('cmDelete').onclick = () => { if (cmEditing && confirm('¿Eliminar este horario?')) saveCmSched(cms.filter(e => e !== cmEditing)); };
let roomChipKey = '';
// Rebuilt only when the room list or the selected room changes, so the periodic refresh does not wipe a selection in progress.
function renderRoomChips(r) {
  const key = rooms.map(x => x.base + x.name).join() + '|' + r.base;
  if (key === roomChipKey) return;
  if (roomChipKey && scEditing?.base !== r.base) { $('schedForm').hidden = true; scEditing = null; }
  roomChipKey = key;
  const el = $('scRooms'); el.innerHTML = '';
  for (const x of rooms) {
    const b = document.createElement('button'); b.type = 'button'; b.className = x.base === r.base ? 'on' : ''; b.textContent = x.name; b.dataset.base = x.base;
    b.onclick = () => b.classList.toggle('on');
    el.appendChild(b);
  }
}
function renderSched() {
  const r = cur(), box = $('schedList');
  $('scAdd').disabled = scheduleSaving || !r || !!schedErr;
  if (!r) { box.innerHTML = ''; return; }
  $('schTitle').textContent = 'Horario · ' + r.name;
  renderRoomChips(r);
  const mine = sched.filter(x => x.base === r.base);
  drawWeek($('schWeek'), mine, e => e.temp + '°');
  if (schedErr) { box.innerHTML = '<div class="alog"></div>'; box.firstChild.textContent = schedErr; return; }
  schedRows(box, mine, e => '🕒 ' + e.time + (e.end ? '–' + e.end : '') + ' · ' + daysText(e) + ' → ' + e.temp + '°', editSched, 'Sin horarios para esta sala. Pulsa Añadir horario.');
}
$('scAdd').onclick = () => {
  const time = $('scTime').value, end = $('scEnd').value, temp = +$('scTemp').value, days = chipDays($('scDays'));
  const chosen = [...$('scRooms').querySelectorAll('button.on')].map(b => rooms.find(x => x.base === +b.dataset.base)).filter(Boolean);
  if (!chosen.length) { status('Elige al menos una sala', true); return; }
  if (!time || !end || !temp) { status('Elige hora de inicio, de fin y temperatura', true); return; }
  if (end === time) { status('La hora de fin debe ser distinta del inicio', true); return; }
  if (!days.length) { status('Elige al menos un día', true); return; }
  if (!Number.isFinite(temp) || temp < 5 || temp > 35) return status('La temperatura debe estar entre 5 y 35°', true);
  saveSched([...sched.filter(e => e !== scEditing), ...chosen.map(x => ({ base: x.base, name: x.name, time, end, temp, days }))]);
};
async function saveSched(list) {
  if (scheduleSaving) return;
  const s = session(); if (!s) return showLogin();
  scheduleControls(true);
  status('Guardando horarios…');
  try {
    const { r, d } = await apiFetch('/sched', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.token }, body: JSON.stringify({ entries: list }) });
    if (r.status === 401) { status('Vuelve a entrar con tu usuario', true); return showLogin(); }
    if (r.ok && d.ok) { sched = list; $('schedForm').hidden = true; scEditing = null; render(); status('Horarios guardados'); }
    else status('No se pudieron guardar: ' + (d.error || r.status), true);
  } catch { status('Sin conexión.', true); }
  finally { scheduleControls(false); }
}

async function loadAudit() {
  const s = session(), box = $('audit');
  if (s?.user !== 'antonio') return;
  box.innerHTML = 'Cargando…';
  try {
    const { r, d } = await apiFetch('/audit', { headers: { authorization: 'Bearer ' + s.token } });
    if (r.status === 401) { status('Vuelve a entrar con tu usuario', true); return showLogin(); }
    if (r.status === 403) { box.textContent = d.error === 'solo el administrador' ? 'Solo el administrador puede ver esto.' : (d.error || 'Sin permiso'); return; }
    if (d.error) { box.innerHTML = 'Error: ' + d.error; return; }
    auditEntries = d.entries || [];
    auditFilter = '';
    renderAuditFilter();
    renderAudit();
  } catch { box.innerHTML = 'Sin conexión.'; }
}
let auditEntries = [], auditFilter = '';
function renderAuditFilter() {
  const bar = $('auditFilter');
  const users = [...new Set(auditEntries.map(e => e.user).filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b), 'es'));
  bar.hidden = users.length < 2;
  bar.replaceChildren();
  if (bar.hidden) return;
  const mk = (label, value) => {
    const b = document.createElement('button'); b.className = 'small'; b.textContent = label;
    const color = value ? auditColor(value) : '#7ab8ff';
    if (value) b.style.color = color;
    if (auditFilter === value) { b.style.borderColor = color; b.style.fontWeight = '700'; }
    b.onclick = () => { auditFilter = value; renderAuditFilter(); renderAudit(); };
    bar.appendChild(b);
  };
  mk('Todos', '');
  for (const u of users) mk(u, u);
}
function renderAudit() {
  const box = $('audit');
  const list = auditFilter ? auditEntries.filter(e => e.user === auditFilter) : auditEntries;
  box.innerHTML = '';
  if (!list.length) { box.innerHTML = '<div class="alog">Sin registros' + (auditFilter ? ' de ' + auditFilter : ' todavía') + '.</div>'; return; }
  for (const e of list) {
    const div = document.createElement('div'); div.className = 'alog';
    const f = new Date(e.ts).toLocaleString('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const w = document.createElement('div'); w.className = 'w';
    const when = document.createElement('span'); when.textContent = f; w.appendChild(when);
    if (e.user) { const who = document.createElement('span'); who.className = 'who'; who.textContent = e.user; who.style.color = auditColor(e.user); w.appendChild(who); }
    const a = document.createElement('div'); a.textContent = e.action;
    div.append(w, a); box.appendChild(div);
  }
}

function session() { try { return JSON.parse(localStorage.getItem('vh') || 'null'); } catch { return null; } }
$('login').onsubmit = async e => {
  e.preventDefault();
  const code = $('rcode').value.trim();
  if (!code) return status('Escribe el código de recuperación', true);
  status('Comprobando el código…');
  try { await registerDevice({ recovery: code }); $('rcode').value = ''; $('recovery').open = false; }
  catch (e) { status(e.name === 'NotAllowedError' ? 'Registro cancelado' : (e.message || 'No se pudo registrar'), true); }
};
$('inviteGo').onclick = async () => {
  $('inviteGo').disabled = true; status('Registrando este terminal…');
  try { await registerDevice({ invite: inviteCode }); inviteCode = null; $('inviteBox').hidden = true; $('faceid').hidden = false; }
  catch (e) { status(e.name === 'NotAllowedError' ? 'Registro cancelado' : (e.message || 'No se pudo registrar'), true); }
  finally { $('inviteGo').disabled = false; }
};
$('faceid').onclick = async () => {
  $('faceid').disabled = true;
  try {
    const st = await apiFetchOnce('/webauthn/login/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    if (!st.r.ok || st.d.error) throw new Error(st.d.error || st.r.status);
    const cred = await credGet(st.d);
    if (!cred) return status('Entrada cancelada', true);
    const fin = await apiFetchOnce('/webauthn/login/finish', { method: 'POST', headers: { 'content-type': 'application/json' }, body: assertionBody(cred) });
    if (fin.r.status === 401 && fin.d.error === 'no activado') return status('Este aparato no está registrado. Pide a Antonio una invitación.', true);
    if (fin.r.status === 401) return status('Face ID no reconocido. Inténtalo de nuevo.', true);
    if (!fin.r.ok || fin.d.error) throw new Error(fin.d.error || fin.r.status);
    startSession(fin.d);
  } catch (e) {
    if (e.name === 'NotAllowedError') status('Face ID cancelado o este terminal no tiene llave. Si es un terminal nuevo, pide una invitación a Antonio.', true);
    else status('No se pudo entrar con Face ID: ' + (e.message || 'error'), true);
  } finally { $('faceid').disabled = false; }
};
async function loadAccess() {
  const list = $('accList');
  list.textContent = 'Cargando…'; $('invOut').replaceChildren();
  try {
    const d = await api('/admin/devices');
    $('invUser').replaceChildren(...d.users.map(u => new Option(u, u)));
    list.replaceChildren();
    if (!d.recovery) { const w = document.createElement('p'); w.className = 'accWarn'; w.textContent = 'Aviso: falta el secreto RECOVERY_CODE en Cloudflare. Sin él no podrás recuperar el acceso si pierdes tus aparatos.'; list.appendChild(w); }
    if (!d.devices.length) list.append('No hay aparatos registrados.');
    const fmt = t => t ? new Date(t).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' }) : '—';
    const mine = (session()?.token || '').split('.')[2];
    for (const x of d.devices) {
      const row = document.createElement('div'); row.className = 'acc';
      const info = document.createElement('div');
      const t = document.createElement('b'); t.textContent = x.user + ' · ' + x.name + (x.id === mine ? ' (este terminal)' : '');
      const m = document.createElement('small'); m.textContent = 'Registrado: ' + fmt(x.created) + ' · Último uso: ' + fmt(x.lastUsed);
      info.append(t, document.createElement('br'), m);
      const b = document.createElement('button'); b.textContent = 'Quitar';
      b.onclick = async () => {
        if (!confirm('¿Quitar «' + x.name + '» de ' + x.user + '? Ese aparato ya no podrá entrar.' + (x.id === mine ? ' Es el que estás usando: se cerrará tu sesión.' : ''))) return;
        b.disabled = true;
        try { await api('/admin/devices', { method: 'POST', body: JSON.stringify({ remove: x.id }) }); status('Aparato quitado'); if (x.id === mine) return showLogin(); loadAccess(); }
        catch (e) { if (e.message !== 'login') status('No se pudo quitar: ' + e.message, true); b.disabled = false; }
      };
      row.append(info, b); list.appendChild(row);
    }
  } catch (e) { if (e.message !== 'login') list.textContent = 'No se pudo cargar: ' + e.message; }
}
$('invMake').onclick = async () => {
  const u = $('invUser').value; if (!u) return;
  $('invMake').disabled = true;
  try {
    const d = await api('/admin/invite', { method: 'POST', body: JSON.stringify({ user: u }) });
    const url = location.origin + location.pathname + '#invite=' + encodeURIComponent(d.code);
    const p = document.createElement('p'); p.textContent = 'Invitación para ' + d.user + '. Vale una sola vez y caduca a los 15 minutos. Ábrela en el aparato nuevo:';
    const c = document.createElement('code'); c.textContent = url;
    const s = document.createElement('button'); s.textContent = navigator.share ? 'Compartir enlace' : 'Copiar enlace';
    s.onclick = async () => { try { if (navigator.share) await navigator.share({ title: "Valle's House", text: 'Abre este enlace para registrar tu aparato', url }); else { await navigator.clipboard.writeText(url); status('Enlace copiado'); } } catch {} };
    $('invOut').replaceChildren(p, c, s);
  } catch (e) { if (e.message !== 'login') status('No se pudo crear la invitación: ' + e.message, true); }
  finally { $('invMake').disabled = false; }
};
$('open').onclick = async () => {
  if (!confirm('¿Abrir el portal?')) return;
  const s = session();
  if (!s) { status('Vuelve a entrar con tu usuario', true); return showLogin(); }
  $('open').disabled = true; status('Abriendo portal…');
  try {
    const { r, d } = await apiFetch('/open', { method: 'POST', headers: { authorization: 'Bearer ' + s.token } });
    if (r.status === 401) { status('Vuelve a entrar con tu usuario', true); return showLogin(); }
    status(r.ok ? 'Portal abierto' : 'No se pudo abrir: ' + (d.error || r.status), !r.ok);
  } catch { status('No se pudo abrir el portal', true); }
  finally { $('open').disabled = false; }
};
$('co2Bar').onclick = () => { showView('velux'); loadVelux(); };
for (const c of document.querySelectorAll('.card[data-v]')) c.onclick = () => {
  showView(c.dataset.v);
  if (c.dataset.v === 'heating') { refresh(); loadSched(); }
  if (c.dataset.v === 'audit') loadAudit();
  if (c.dataset.v === 'velux') loadVelux();
  if (c.dataset.v === 'access') loadAccess();
  if (c.dataset.v === 'google') loadGoogle();
  if (c.dataset.v === 'smoke') loadSmoke();
  if (c.dataset.v === 'portal') { loadCm(); loadCmSched(); loadHistory(); }
  if (c.dataset.v === 'tedee') loadTedee();
  if (c.dataset.v === 'alarm') loadAlarm();
  if (c.dataset.v === 'alarmcfg') loadAlarmCfg();
  if (c.dataset.v === 'notifycfg') loadNotifyCfg();
  if (c.dataset.v === 'switchbot' || c.dataset.v === 'awning') loadBots();
  if (c.dataset.v === 'shelly' || c.dataset.v === 'lights') loadShelly();
  if (c.dataset.v === 'lights') loadHue();
  if (c.dataset.v === 'notifications') loadPush();
  if (c.dataset.v === 'freezer') loadFreezer(true);
  if (c.dataset.v === 'notion') loadNotion();
  if (c.dataset.v === 'notioncfg') loadNotionCfg();
  if (mieleView(c.dataset.v)) loadMiele();
};
$('back').onclick = () => { showView('home'); status(''); homeStatus(); };
$('logout').onclick = async () => {
  if (modeBusy || Object.keys(timers).length || scheduleSaving || shBusy || sbBusy || tdBusy || cmBusy || mieleBusy || $('open').disabled) return status('Espera a que termine el cambio antes de cerrar sesión.', true);
  if (pushBusy) return status('Espera a que termine la operación de notificaciones.', true);
  $('logout').disabled = true;
  try { await removePush(); } catch {}
  stepTok = null; localStorage.removeItem('uhome'); localStorage.removeItem('vh'); if (sock) sock.close(); sock = null; rooms = []; shDevices = []; shStale = true; shFetchedAt = 0; bots = []; fzMeters = []; fzDisplayed = null; $('fzCard').textContent = '—'; $('sbList').replaceChildren(); $('awList').replaceChildren(); $('fzTemp').textContent = '—'; $('fzDetails').replaceChildren(); apiReads.clear(); pushActive = false; pushSub = null; showLogin(); $('logout').disabled = false;
  mieleDevices = []; mieleStale = true; $('mlDevices').replaceChildren(); $('plDevices').replaceChildren(); $('dwDevices').replaceChildren(); $('dwCard').textContent = 'Estado y controles';
  tdLocks = []; tdHistories.clear(); tdHistoryOpen.clear(); $('tdLocks').replaceChildren(); $('tdState').textContent = 'Consultando…';
};
$('refresh').onclick = () => { if (view === 'notion') { for (const n in ntHist) if (ntHist[n].open) ntHistLoad(n, true); return loadNotion(); } if (view === 'google') return loadGoogle(); if (view === 'smoke') return loadSmoke(); if (view === 'velux') return loadVelux(); if (mieleView(view)) loadMiele(); else if (view === 'freezer') loadFreezer(true); else if (view === 'lights') { loadShelly(true); loadHue(); } else if (view === 'shelly') loadShelly(true); else refresh(); };
$('home').onclick = () => setEco(0);
$('away').onclick = () => setEco(1);
function refreshVisible() {
  if (document.hidden || !session()) return;
  if (creds() && view === 'heating') refresh();
  else if (view === 'lights') { loadShelly(true); loadHue(); }
  else if (view === 'shelly') loadShelly(true);
  else if (view === 'notifications') loadPush();
  else if (view === 'home') homeStatus();
  else if (view === 'freezer') loadFreezer();
  else if (view === 'notion') loadNotion();
  else if (view === 'notioncfg') loadNotionCfg();
  else if (view === 'portal') { loadCm(); loadHistory(); }
  else if (view === 'tedee') loadTedee();
  else if (view === 'switchbot' || view === 'awning') loadBots();
  else if (mieleView(view)) loadMiele();
}
let appHash = null;
async function checkAppVersion() {
  try {
    const r = await fetch('./index.html', { cache: 'no-cache' });
    if (!r.ok) return 'error';
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(await r.text()));
    const h = [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
    if (appHash === null) { appHash = h; return 'init'; }
    if (h === appHash) return 'same';
    location.reload();
    return 'reload';
  } catch { return 'error'; }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (sock) sock.close(); sock = null; }
  else { refreshVisible(); checkAppVersion(); }
});
window.addEventListener('online', refreshVisible);
setInterval(() => { if (view === 'heating' && !document.hidden && creds() && !Object.keys(timers).length) refresh(); }, 60000);
setInterval(() => { if ((view === 'shelly' || view === 'lights') && !document.hidden && session() && !$('shSensors').querySelector('form')) loadShelly(true); }, 60000);
setInterval(() => { if (view === 'lights' && !document.hidden && session() && !hueBusy && !$('hueBox').querySelector('details[open]') && !$('hueBox').contains(document.activeElement)) loadHue(); }, 60000);
setInterval(() => { if (view === 'home' && !document.hidden && session()) homeStatus(); }, 60000);
setInterval(() => { if (view === 'home' && !document.hidden && session()) placaStatus().catch(() => {}); }, 30000);
setInterval(() => { if (view === 'freezer' && !document.hidden && session()) loadFreezer(); }, 60000);
setInterval(() => { if (view === 'notion' && !document.hidden && session()) loadNotion(); if (view === 'notioncfg' && !document.hidden && session()) loadNotionCfg(); }, 5000);
setInterval(() => { if (view === 'velux' && !document.hidden && session() && !vxBusy) loadVelux(); }, 60000);
setInterval(() => { if (view === 'portal' && !document.hidden && session()) { loadCm(); loadHistory(); } }, 60000);
setInterval(() => { if (view === 'tedee' && !document.hidden && session()) loadTedee(); }, 60000);
setInterval(() => { if (mieleView(view) && !document.hidden && session() && !$('v_' + view).querySelector('details[open]') && !$('v_' + view).contains(document.activeElement)) loadMiele(); }, 60000);
// ── Admin › Notificaciones
let ncData = null;
async function loadNotifyCfg() {
  $('ncTable').textContent = 'Cargando…';
  try {
    ncData = await api('/admin/notify');
    const t = document.createElement('table');
    const head = t.createTHead().insertRow();
    head.appendChild(document.createElement('th')).textContent = 'Aviso';
    for (const u of ncData.users) head.appendChild(document.createElement('th')).textContent = u;
    const body = t.createTBody();
    for (const [id, label] of ncData.cats) {
      const row = body.insertRow(); if (ncData.required.includes(id)) row.className = 'req';
      row.insertCell().textContent = label;
      for (const u of ncData.users) {
        const box = document.createElement('input'); box.type = 'checkbox';
        box.dataset.u = u; box.dataset.c = id; box.checked = !ncData.off[u]?.includes(id);
        box.setAttribute('aria-label', label + ' para ' + u);
        row.insertCell().appendChild(box);
      }
    }
    const test = body.insertRow(); test.insertCell().textContent = 'Aviso de prueba';
    for (const u of ncData.users) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'small'; b.textContent = 'Probar';
      b.onclick = async () => {
        b.disabled = true;
        try {
          const { sent } = await api('/admin/notify/test', { method: 'POST', body: JSON.stringify({ user: u }) });
          status(sent ? 'Aviso de prueba enviado a ' + sent + (sent === 1 ? ' móvil' : ' móviles') + ' de ' + u + '.' : u + ' no tiene ningún móvil con las notificaciones activadas en Vallehouse.', !sent);
        } catch (e) { if (e.message !== 'login') status('No se pudo enviar la prueba: ' + e.message, true); }
        finally { b.disabled = false; }
      };
      test.insertCell().appendChild(b);
    }
    $('ncTable').textContent = ''; $('ncTable').appendChild(t);
  } catch (e) { if (e.message !== 'login') $('ncTable').textContent = 'No se pudo cargar: ' + e.message; }
}
$('ncSave').onclick = async () => {
  if (!ncData) return;
  const off = Object.fromEntries(ncData.users.map(u => [u, []]));
  for (const b of $('ncTable').querySelectorAll('input[type=checkbox]')) if (!b.checked) off[b.dataset.u].push(b.dataset.c);
  const lost = ncData.required.filter(c => ncData.users.every(u => off[u].includes(c)));
  if (lost.length) return status('Al menos una persona tiene que recibir: ' + lost.map(c => ncData.cats.find(x => x[0] === c)[1]).join(' y ') + '.', true);
  $('ncSave').disabled = true;
  try { await api('/admin/notify', { method: 'POST', body: JSON.stringify({ off }) }); status('Notificaciones guardadas.'); }
  catch (e) { if (e.message !== 'login') status('No se pudo guardar: ' + e.message, true); }
  finally { $('ncSave').disabled = false; }
};
// ── Alarma
const AL_DAYS = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
let alData = null, alBusy = false, alCtx = null, alNodes = null, alMuted = null;
function alTime(ts) { return new Date(ts).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }); }
// iPhone only lets sound start after a tap, so a tap while the alarm is on prepares the siren.
// Only then: claiming the audio session would stop music playing in other apps.
document.addEventListener('pointerdown', () => {
  if (!alData?.armed && !alData?.sounding) return;
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    if (!alCtx) alCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (alCtx.state === 'suspended') alCtx.resume();
  } catch {}
  if (alData?.sounding && alMuted !== alData.trig?.at) sirenStart();
}, true);
function sirenStart() {
  if (!alCtx || alNodes) return;
  try {
    const o = alCtx.createOscillator(), g = alCtx.createGain(), lfo = alCtx.createOscillator(), lg = alCtx.createGain();
    o.type = 'square'; o.frequency.value = 950; lfo.frequency.value = 1.6; lg.gain.value = 450; g.gain.value = 1;
    lfo.connect(lg).connect(o.frequency); o.connect(g).connect(alCtx.destination);
    o.start(); lfo.start(); alNodes = [o, lfo];
  } catch {}
}
function sirenStop() { for (const n of alNodes || []) try { n.stop(); } catch {} alNodes = null; }
function alarmOverlay() {
  const on = !!alData?.sounding;
  let box = $('alarmOverlay');
  if (!on) { if (box) box.remove(); sirenStop(); return; }
  if (!box) {
    box = document.createElement('div'); box.id = 'alarmOverlay';
    box.innerHTML = '<div><h2>🚨 ALARMA</h2><p id="alOvText"></p><button type="button" class="stop">Parar alarma</button><button type="button" class="mute">Silenciar este móvil</button></div>';
    box.querySelector('.stop').onclick = () => alarmAction('stop');
    box.querySelector('.mute').onclick = () => { alMuted = alData?.trig?.at; sirenStop(); };
    document.body.appendChild(box);
  }
  const t = alData.trig;
  $('alOvText').textContent = (t.src === 'notion' ? 'Sensor ' : 'Tedee ') + t.lock + ': ' + t.what + (t.by ? ' por ' + t.by : '') + ' a las ' + alTime(t.at) + '.';
  if (alMuted !== t.at) sirenStart();
}
// The countdown lives in the Worker; each phone turns the remaining time into a local deadline so a wrong phone clock does not matter.
let alArmsAt = 0;
function alSet(d) { alData = d; alArmsAt = d?.pending ? Date.now() + (d.armsIn || 0) : 0; }
const alLeft = () => Math.max(0, Math.ceil((alArmsAt - Date.now()) / 1000));
function alCountDraw(pending) {
  const box = $('alCount'); box.hidden = !pending; if (!pending) return;
  const left = alLeft(), num = $('alNum');
  box.className = left <= 5 ? 'end' : left <= 20 ? 'mid' : '';
  // Where the ring will be one second from now, so the 1 s CSS transition keeps it moving smoothly.
  $('alRing').setAttribute('stroke-dashoffset', String(326.73 * (1 - Math.max(0, alArmsAt - Date.now() - 1000) / 60000)));
  if (num.textContent !== String(left)) { num.textContent = String(left); num.classList.remove('tick'); void num.offsetWidth; num.classList.add('tick'); }
}
// Re-asked every 10 s so a cancel from another phone shows up here too.
setInterval(() => { if (!alArmsAt) return; const l = alLeft(); if (l > 0) { renderAlarm(); if (l % 10 === 0 && !alBusy) loadAlarm(); } else { alArmsAt = 0; loadAlarm(); } }, 1000);
function renderAlarm() {
  const d = alData;
  $('alHome').hidden = !d || !(d.armed || d.sounding);
  if (!d) { alarmOverlay(); return; }
  const t = d.trig, pending = !!alArmsAt && !d.sounding;
  const stTxt = d.sounding ? '🚨 ¡Alarma sonando! ' + t.what + ' a las ' + alTime(t.at)
    : pending ? '🛡️ Activándose. Si vas a salir, sal y cierra ahora: hasta que llegue a 0, abrir una puerta no hace saltar la alarma.'
    : (d.armed ? '🛡️ Activada' : '💤 Desactivada') + (d.mode === 'on' ? ' (a mano)' : d.mode === 'off' ? ' hasta que termine el horario' : d.armed ? ' por horario' : '')
      + (t ? '. Último aviso: ' + t.what + (t.by ? ' por ' + t.by : '') + ', ' + new Date(t.at).toLocaleString('es-ES', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '');
  // Rewritten only when it changes, so screen readers do not repeat it every second of the countdown.
  if ($('alState').textContent !== stTxt) $('alState').textContent = stTxt;
  alCountDraw(pending);
  $('alOn').disabled = alBusy || d.armed || pending; $('alOff').disabled = alBusy || !(d.armed || pending);
  $('alOff').lastElementChild.textContent = pending ? 'Cancelar' : 'Desactivar';
  $('alOn').className = 'orb ' + (d.armed || pending ? 'on' : 'off'); $('alOff').className = 'orb off';
  const on = d.days.map((x, i) => x.on ? AL_DAYS[i].slice(0, 3) + ' ' + x.start + '–' + x.end : null).filter(Boolean);
  $('alSched').className = 'alog'; $('alSched').textContent = on.length ? 'Horario: ' + on.join(' · ') : 'Sin horario. Antonio puede ponerlo en Admin › Alarma.';
  const card = $('alCard'); if (card) card.textContent = d.sounding ? '¡Sonando!' : pending ? 'Activándose (' + alLeft() + ' s)' : d.armed ? 'Activada' : 'Desactivada';
  setDot('alarm', d.sounding ? 'alarm' : d.armed || pending ? 'on' : 'off');
  alarmOverlay();
}
async function loadAlarm() {
  if (!session()) return;
  try { alSet(await api('/alarm')); renderAlarm(); }
  catch (e) { if (e.message !== 'login' && view === 'alarm') $('alState').textContent = 'No se pudo consultar la alarma: ' + e.message; }
}
async function alarmAction(action) {
  if (alBusy) return;
  const wasPending = !!alArmsAt;
  alBusy = true; renderAlarm();
  try {
    alSet(await api('/alarm', { method: 'POST', body: JSON.stringify({ action }) }));
    status(action === 'on' ? (alArmsAt ? 'Cuenta atrás de ' + alLeft() + ' s. Cuando termine, la alarma vigilará y todos recibiréis «Alarma activada».' : 'Alarma activada.') : action === 'stop' ? 'Alarma parada y desactivada hasta que termine el horario.' : wasPending && !alData?.armed ? 'Activación cancelada. Todos recibiréis el aviso.' : 'Alarma desactivada hasta que termine el horario.');
  } catch (e) { if (e.message !== 'login') status('No se pudo cambiar la alarma: ' + e.message, true); }
  finally { alBusy = false; renderAlarm(); }
}
// Unlocked but not deadlocked, a hand-opened door does not move the Tedee, so only the Notion door sensor can notice it.
$('alOn').onclick = async () => {
  if (alBusy || alArmsAt) return;
  let open = [];
  try { open = ((await api('/tedee')).locks || []).filter(l => l && l.state !== 6).map(l => l.name); } catch (e) { if (e.message === 'login') return; }
  if (open.length && !confirm('OJO: vas a activar la alarma y la llave de ' + open.join(', ') + ' no está echada.\n\nSi alguien abre la puerta de entrada con el picaporte, la cerradura no lo notará: solo podré detectar que la puerta se ha abierto con el sensor Notion.\n\n¿Activar la alarma igualmente?')) return;
  alarmAction('on');
};
$('alOff').onclick = () => alarmAction('off');
$('alHome').onclick = () => { showView('alarm'); loadAlarm(); };
async function loadAlarmCfg() {
  $('acDays').textContent = 'Cargando…';
  try {
    const { days } = await api('/admin/alarm');
    $('acDays').textContent = '';
    days.forEach((d, i) => {
      const row = document.createElement('div'); row.className = 'acrow';
      row.innerHTML = '<label><input type="checkbox"> <span></span></label><input type="time" class="s"><input type="time" class="e">';
      row.querySelector('span').textContent = AL_DAYS[i];
      row.querySelector('input[type=checkbox]').checked = d.on;
      row.querySelector('.s').value = d.start; row.querySelector('.e').value = d.end;
      $('acDays').appendChild(row);
    });
  } catch (e) { if (e.message !== 'login') $('acDays').textContent = 'No se pudo cargar: ' + e.message; }
}
$('acSave').onclick = async () => {
  const rows = [...$('acDays').querySelectorAll('.acrow')];
  if (rows.length !== 7) return;
  const days = rows.map(r => ({ on: r.querySelector('input[type=checkbox]').checked, start: r.querySelector('.s').value, end: r.querySelector('.e').value }));
  if (days.some(d => d.on && (!d.start || !d.end || d.start === d.end))) return status('Revisa las horas: inicio y fin no pueden estar vacías ni ser iguales.', true);
  $('acSave').disabled = true;
  try { await api('/admin/alarm', { method: 'POST', body: JSON.stringify({ days }) }); status('Horario de la alarma guardado.'); }
  catch (e) { if (e.message !== 'login') status('No se pudo guardar: ' + e.message, true); }
  finally { $('acSave').disabled = false; }
};
setInterval(() => { if (!document.hidden && session()) loadAlarm(); }, 15000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && session()) loadAlarm(); });
creds() && session() ? showMain() : showLogin();
checkAppVersion();
// Someone holding an unlocked phone must not be able to use an open session, so the app locks when opened or after a minute away.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  else if (session() && hiddenAt && Date.now() - hiddenAt > 60000) stepUp(true);
});
if (session() && !location.hash.startsWith('#invite=')) stepUp(true);
if (location.hash.startsWith('#invite=')) {
  inviteCode = decodeURIComponent(location.hash.slice(8));
  history.replaceState(null, '', location.pathname + location.search);
  showLogin();
  // A new device has no passkey yet, so signing in would only show the system's "no passkeys" error.
  $('faceid').hidden = true;
  $('inviteBox').hidden = false;
  $('inviteText').textContent = 'Tienes una invitación para registrar este terminal. Pulsa el botón y confirma con Face ID o con la huella. Caduca a los 15 minutos.';
}
if (creds() && session()) {
  const target = new URLSearchParams(location.search).get('v');
  if (target === 'heating') { showView(target); refresh(); loadSched(); }
  if (target === 'portal') { showView(target); loadCm(); loadCmSched(); loadHistory(); }
  if (mieleView(target)) { showView(target); loadMiele(); }
  if (target === 'google') { showView(target); loadGoogle(); }
  if (target === 'smoke') { showView(target); loadSmoke(); }
  if (target === 'alarm') { showView(target); loadAlarm(); }
  if (target === 'notion') { showView(target); loadNotion(); }
}
