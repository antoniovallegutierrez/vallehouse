// Valle's House · revisión: nombres-shelly-19-grados-2.
// Secretos: USERS, UPONOR_ID, UPONOR_PW, NUKI_TOKEN, SWITCHBOT_TOKEN, SWITCHBOT_SECRET, SHELLY_HOST, SHELLY_KEY. Binding KV obligatorio: AUDIT.
const ORIGIN = 'https://antoniovallegutierrez.github.io';
const cors = { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { ...cors, 'content-type': 'application/json' } });

// The same public module serves as the browser service worker; server handlers are never called there.
if (typeof ServiceWorkerGlobalScope !== 'undefined' && self instanceof ServiceWorkerGlobalScope && self.registration && self.clients) {
  self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
  self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
  self.addEventListener('push', event => {
    let d = {};
    try { d = event.data ? event.data.json() : {}; } catch {}
    event.waitUntil(self.registration.showNotification(String(d.title || "Valle's House").slice(0, 100), {
      body: String(d.body || 'Hay una novedad en tus programaciones.').slice(0, 600),
      icon: new URL('icon.png', self.registration.scope).href,
      tag: String(d.tag || 'vallehouse').slice(0, 100),
      data: { view: d.view === 'portal' ? 'portal' : 'heating' }
    }));
  });
  self.addEventListener('notificationclick', event => {
    event.notification.close();
    const view = event.notification.data?.view === 'portal' ? 'portal' : 'heating';
    const url = self.registration.scope + '?v=' + view;
    event.waitUntil((async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const current = windows.find(c => c.url.startsWith(self.registration.scope));
      if (current) { await current.navigate(url); return current.focus(); }
      return self.clients.openWindow(url);
    })());
  });
}

// USERS = "antonio:clave1,maria:clave2,..." (sin comas dentro de las claves)
function users(env) {
  const o = {};
  for (const p of (env.USERS || '').split(',')) {
    const i = p.indexOf(':');
    if (i > 0) o[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim();
  }
  return o;
}

// The signature includes the user's password, so changing it in USERS logs that user out everywhere.
async function sign(env, user) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(env.NUKI_TOKEN + env.UPONOR_PW), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', k, enc.encode(user + ':' + users(env)[user]));
  return btoa(String.fromCharCode(...new Uint8Array(s)));
}

async function logAct(env, user, action) {
  try {
    if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return;
    const a = JSON.parse(await env.AUDIT.get('log') || '[]');
    a.push({ ts: new Date().toISOString(), user, action: String(action).slice(0, 140) });
    await env.AUDIT.put('log', JSON.stringify(a.slice(-500)));
  } catch {}
}

function hmacSha1Hex(key, msg) {
  const enc = new TextEncoder();
  return crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
    .then(k => crypto.subtle.sign('HMAC', k, enc.encode(msg)))
    .then(s => [...new Uint8Array(s)].map(b => b.toString(16).padStart(2, '0')).join(''));
}

// Cliente mínimo de Socket.IO v4 sobre WebSocket para el relé de Uponor.
async function uponorSession(env) {
  const date = new Date().toISOString();
  const hmac = await hmacSha1Hex(env.UPONOR_PW, `https://oulitev2.ouman.net;${env.UPONOR_ID};${date}`);
  const ws = new WebSocket(env.UPONOR_WS || 'wss://oulitev2.ouman.net/socket.io/?EIO=4&transport=websocket');
  const auth = '40' + JSON.stringify({ deviceid: env.UPONOR_ID, date, hmac });
  const pend = {};
  let nextId = 1;
  const close = () => { try { ws.close(); } catch {} };
  await new Promise((res, rej) => {
    const t = setTimeout(() => { close(); rej(new Error('timeout')); }, 15000);
    ws.addEventListener('error', () => { clearTimeout(t); rej(new Error('ws error')); });
    ws.addEventListener('message', ev => {
      const m = String(ev.data);
      try {
        if (m === '2') return ws.send('3');
        if (m[0] === '0') return ws.send(auth);
        if (m.startsWith('44')) { clearTimeout(t); close(); return rej(new Error('login')); }
        if (m.startsWith('40')) { clearTimeout(t); return res(); }
        if (m.startsWith('42')) {
          const p = JSON.parse(m.slice(2));
          if (p[0] !== 'message') return;
          const r = JSON.parse(p[1]), q = pend[r.id];
          if (!q) return;
          delete pend[r.id];
          r.error ? q.rej(new Error(JSON.stringify(r.error))) : q.res(r.result);
        }
      } catch (e) { clearTimeout(t); rej(e); }
    });
  });
  const call = (method, params) => new Promise((res, rej) => {
    const id = nextId++;
    pend[id] = { res, rej };
    setTimeout(() => { if (pend[id]) { delete pend[id]; rej(new Error('timeout')); } }, 10000);
    ws.send('42' + JSON.stringify(['message', JSON.stringify({ jsonrpc: '2.0', id, method, params })]));
  });
  const read = async ids => {
    const r = await call('read', { objects: ids.map(i => ({ id: String(i), properties: { 85: {} } })) });
    const out = {};
    for (const o of r.objects) out[o.id] = o.properties[85] ? o.properties[85].value : undefined;
    return out;
  };
  const write = vals => call('write', { objects: Object.entries(vals).map(([id, v]) => ({ id: String(id), properties: { 85: { value: v } } })) });
  return { read, write, close };
}

async function roomBases(up) {
  const s = await up.read([38]);
  const ctrls = [0, 1, 2, 3].filter(c => s['38'] & (1 << c));
  const tp = await up.read(ctrls.map(c => 60 + 500 * c + 3));
  const out = [];
  for (const c of ctrls) for (let k = 0; k < 12; k++) if (tp[60 + 500 * c + 3] & (1 << k)) out.push(80 + 500 * c + 40 * k);
  return out;
}

const ECO_TEMP = 15, HOME_TEMP = 19;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const daysOf = s => Array.isArray(s.days) && s.days.length ? s.days : ALL_DAYS;
const prevDay = d => (d + 6) % 7;
const startsOn = (s, d) => daysOf(s).includes(d);
// A range that crosses midnight belongs to the day it started, so it ends on the following day.
const endsOn = (s, d) => daysOf(s).includes(s.end > s.time ? d : prevDay(d));
const inRange = (s, now, d) => !!s.end && (s.time < s.end
  ? startsOn(s, d) && now >= s.time && now < s.end
  : (startsOn(s, d) && now >= s.time) || (now < s.end && daysOf(s).includes(prevDay(d))));
const cleanDays = d => { const v = Array.isArray(d) ? [...new Set(d.filter(x => Number.isInteger(x) && x >= 0 && x <= 6))].sort() : []; return v.length ? v : ALL_DAYS; };
function madridNow(date = new Date()) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const g = t => p.find(x => x.type === t).value;
  return { now: g('hour') + ':' + g('minute'), dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday')) };
}

async function setMode(up, env, eco, overrides) {
  await up.write({ 23: eco ? 1 : 0 });
  // The module rewrites every room setpoint when the mode changes, so ours must land after it.
  await sleep(Number(env.MODE_DELAY_MS ?? 3000));
  const vals = {};
  for (const b of await roomBases(up)) vals[b + 11] = eco ? ECO_TEMP : HOME_TEMP;
  await writeConfirmed(up, Object.assign(vals, overrides), Number(env.MODE_VERIFY_MS ?? 3000), 10);
  if (Number((await up.read([23]))['23']) !== (eco ? 1 : 0)) throw new Error('No se confirmó el modo de calefacción');
}

async function writeConfirmed(up, vals, delay = 1000, rounds = 3) {
  await up.write(vals);
  // An early matching read can precede the module's delayed mode rewrite. Observe the whole window.
  for (let i = 0; i < rounds; i++) {
    await sleep(delay);
    const got = await up.read(Object.keys(vals));
    const missing = Object.fromEntries(Object.entries(vals).filter(([id, v]) => !Number.isFinite(Number(got[id])) || Math.abs(Number(got[id]) - v) > 0.05));
    if (Object.keys(missing).length) await up.write(missing);
  }
  await sleep(delay);
  const got = await up.read(Object.keys(vals));
  if (Object.entries(vals).some(([id, v]) => !Number.isFinite(Number(got[id])) || Math.abs(Number(got[id]) - v) > 0.05)) throw new Error('No se confirmó la temperatura de todas las salas');
}

async function runSchedules(env) {
  let up;
  try {
    if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return;
    const sched = JSON.parse(await env.AUDIT.get('sched') || '[]');
    const { now, dow } = madridNow();
    const starts = sched.filter(s => s.time === now && startsOn(s, dow)), ends = sched.filter(s => s.end === now && endsOn(s, dow));
    if (!starts.length && !ends.length) return;
    up = await uponorSession(env);
    const eco = Number((await up.read([23]))['23']) === 1;
    const temps = {};
    for (const s of starts) temps[s.base + 11] = s.temp;
    const stillActive = sched.filter(s => !ends.includes(s) && inRange(s, now, dow));
    let action;
    if (starts.length) {
      for (const s of ends) if (!(s.base + 11 in temps) && !stillActive.some(a => a.base === s.base)) temps[s.base + 11] = HOME_TEMP;
      if (eco) { await setMode(up, env, false, temps); action = 'quitó ECO, todas a ' + HOME_TEMP + '° salvo '; }
      else { await writeConfirmed(up, temps); action = ''; }
      action += starts.map(s => s.name + ' ' + s.temp + '°').join(', ');
    } else if (!stillActive.length) {
      if (!eco) await setMode(up, env, true, {});
      action = 'fin de ' + ends.map(s => s.name).join(', ') + ': activó ECO, todas a 15°';
    } else {
      const v = {}; for (const s of ends) if (!stillActive.some(a => a.base === s.base)) v[s.base + 11] = HOME_TEMP;
      if (Object.keys(v).length) await writeConfirmed(up, v);
      action = 'fin de ' + ends.map(s => s.name).join(', ') + ': conserva los horarios activos; salas sin otro horario a ' + HOME_TEMP + '°';
    }
    await logAct(env, 'robot', 'horario: ' + action);
    up.close(); up = null;
    await notifySchedules(env, 'Calefacción programada', (starts.length ? 'Se ha iniciado: ' : 'Se ha finalizado: ') + action + (starts.length && ends.length ? '. Finaliza también: ' + ends.map(s => s.name).join(', ') : ''), 'heating');
  } catch (e) {
    try { await logAct(env, 'robot', 'error al aplicar el horario: ' + (e.message || e)); } catch {}
  } finally {
    if (up) up.close();
  }
}
async function nukiOpener(env) {
  const h = { authorization: 'Bearer ' + env.NUKI_TOKEN, 'content-type': 'application/json', accept: 'application/json' };
  const l = await fetch('https://api.nuki.io/smartlock', { headers: h });
  if (!l.ok) throw new Error('Nuki ' + l.status);
  const op = (await l.json()).find(d => d.type === 2);
  if (!op) throw new Error('No encuentro el Opener');
  return { h, op };
}

// Opener actions per the Web API docs: 3 open, 6/7 continuous mode on/off. Nuki's error body is kept in the
// thrown message because a bare 400 gives no hint why the device rejected the action.
async function nukiAction(env, action) {
  const { h, op } = await nukiOpener(env);
  const r = await fetch(`https://api.nuki.io/smartlock/${op.smartlockId}/action`, { method: 'POST', headers: h, body: JSON.stringify({ action }) });
  if (!r.ok) { const t = (await r.text().catch(() => '')).slice(0, 150); throw new Error('Nuki ' + r.status + (t ? ': ' + t : '')); }
}
async function runCmSchedules(env) {
  try {
    if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return;
    const list = JSON.parse(await env.AUDIT.get('cmsched') || '[]');
    const { now, dow } = madridNow();
    const ending = s => s.end === now && endsOn(s, dow);
    const on = list.some(s => s.time === now && startsOn(s, dow));
    const end = list.some(ending);
    const off = end && !list.some(s => !ending(s) && inRange(s, now, dow));
    if (!on && !end) return;
    if (on || off) {
      await nukiAction(env, on ? 6 : 7);
      await logAct(env, 'robot', on ? 'horario: activó el modo continuo' : 'horario: desactivó el modo continuo');
    }
    const text = (on ? 'Se ha iniciado un horario: modo continuo activado. ' : '') +
      (end ? 'Se ha finalizado un horario: ' + (off && !on ? 'modo continuo desactivado.' : 'el modo continuo sigue activo porque hay otro horario.') : '');
    await notifySchedules(env, 'Telefonillo programado', text, 'portal');
  } catch (e) {
    try { await logAct(env, 'robot', 'error en horario del modo continuo: ' + (e.message || e)); } catch {}
  }
}
async function switchbotRequest(env, path, body) {
  if (!env.SWITCHBOT_TOKEN || !env.SWITCHBOT_SECRET) throw new Error('Configura SWITCHBOT_TOKEN y SWITCHBOT_SECRET en Cloudflare');
  const enc = new TextEncoder(), t = String(Date.now()), nonce = crypto.randomUUID();
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SWITCHBOT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(env.SWITCHBOT_TOKEN + t + nonce));
  let r, d;
  try {
    r = await fetch('https://api.switch-bot.com/v1.1' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: env.SWITCHBOT_TOKEN, sign: btoa(String.fromCharCode(...new Uint8Array(signature))), t, nonce, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000)
    });
    d = await r.json();
  } catch { throw new Error('Sin respuesta de SwitchBot'); }
  if (!r.ok) throw new Error('SwitchBot HTTP ' + r.status);
  if (d.statusCode !== 100) {
    const errors = { 151: 'tipo de dispositivo no válido', 152: 'Bot no encontrado', 160: 'orden no compatible', 161: 'Bot sin conexión', 171: 'Hub sin conexión', 190: 'error del dispositivo o de la orden' };
    throw new Error('SwitchBot: ' + (errors[d.statusCode] || 'respuesta no válida'));
  }
  return d.body;
}

async function switchbotBots(env) {
  const d = await switchbotRequest(env, '/devices');
  if (!Array.isArray(d?.deviceList)) throw new Error('Lista de SwitchBot no válida');
  return d.deviceList.filter(b => b.deviceType === 'Bot').map(b => ({
    deviceId: b.deviceId, name: String(b.deviceName || 'Bot').slice(0, 80), cloud: b.enableCloudService === true
  }));
}

async function switchbotMeters(env, id) {
  const d = await switchbotRequest(env, '/devices');
  if (!Array.isArray(d?.deviceList)) throw new Error('Lista de SwitchBot no válida');
  const types = ['Meter', 'Meter Plus', 'Meter Plus (JP)', 'Meter Plus (US)', 'Outdoor Meter', 'Meter Pro', 'Meter Pro CO2', 'Meter Pro (CO2 Monitor)'];
  const meters = d.deviceList.filter(x => types.includes(x.deviceType)).map(x => ({ deviceId: x.deviceId, name: String(x.deviceName || 'Termómetro').slice(0, 80), cloud: x.enableCloudService === true }));
  if (!id) return { meters };
  const meter = meters.find(x => x.deviceId === id);
  if (!meter) throw new Error('Termómetro no encontrado en tu cuenta');
  if (!meter.cloud) throw new Error('Activa el servicio en la nube del termómetro y vincúlalo a tu Hub en SwitchBot');
  const state = await switchbotRequest(env, '/devices/' + encodeURIComponent(id) + '/status');
  if (num(state?.temperature) === null) throw new Error('El termómetro no ha enviado una temperatura válida');
  return { meter: { ...meter, temperature: state.temperature, humidity: num(state.humidity), battery: num(state.battery), checkedAt: new Date().toISOString() } };
}

// Shelly Cloud: device list from /device/all_status (documented under Real Time Events), names and on/off via the v2 API.
// The cloud allows about one request per second, hence the pauses between calls.
function shellyBase(env) {
  if (!env.SHELLY_HOST || !env.SHELLY_KEY) throw new Error('Configura SHELLY_HOST y SHELLY_KEY en Cloudflare');
  const host = String(env.SHELLY_HOST).trim().replace(/^https:\/\//, '').replace(/\/+$/, '');
  if (!/^[a-z0-9-]+\.shelly\.cloud$/i.test(host)) throw new Error('SHELLY_HOST debe ser el servidor indicado por Shelly, sin rutas');
  return 'https://' + host;
}
const SHELLY_ERR = { DEVICE_OFFLINE: 'aparato sin conexión', DEVICE_FAILED_COMMAND: 'el aparato no ejecutó la orden', DEVICE_INVALID_CHANNEL: 'canal no válido', DEVICE_NOT_FOUND: 'aparato no encontrado', DEVICE_INVALID_MODE: 'modo del aparato no válido', BAD_REQUEST: 'orden no válida' };
let shellyNext = 0;
async function shellyFetch(env, path, { form, body } = {}) {
  const base = shellyBase(env);
  const slot = Math.max(Date.now(), shellyNext);
  shellyNext = slot + 1100;
  await sleep(Math.max(0, slot - Date.now()));
  let r, d;
  try {
    r = await fetch(form ? base + path : base + path + '?auth_key=' + encodeURIComponent(env.SHELLY_KEY), {
      method: 'POST',
      headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      body: form ? new URLSearchParams({ ...form, auth_key: env.SHELLY_KEY }).toString() : JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
    const t = await r.text();
    d = t ? JSON.parse(t) : {};
  } catch { throw new Error('Sin respuesta de Shelly'); }
  if (r.status === 401 || r.status === 403) throw new Error('Shelly: clave no válida');
  if (r.status === 429) throw new Error('Shelly: demasiadas peticiones, espera unos segundos');
  if (!r.ok || d.error || d.isok === false) throw new Error('Shelly: ' + (SHELLY_ERR[d && d.error] || 'error ' + r.status));
  return d;
}
const num = v => typeof v === 'number' && isFinite(v) ? v : null;
function shellyParse(st) {
  const info = st._dev_info || {}, gen = String(info.gen || '');
  const out = { id: String(info.id ?? ''), code: String(info.code || ''), online: !!info.online, switches: [], temps: [], smoke: null, flood: null, battery: null };
  if (gen === 'G1') {
    (Array.isArray(st.relays) ? st.relays : []).forEach((x, ch) => out.switches.push({ ch, kind: 'switch', on: !!(x && x.ison) }));
    (Array.isArray(st.lights) ? st.lights : []).forEach((x, ch) => out.switches.push({ ch, kind: 'light', on: !!(x && x.ison) }));
    // Relays also report their own internal temperature in tmp; only sensor-only devices measure the room.
    if (!out.switches.length && st.tmp && st.tmp.is_valid !== false) {
      const t = num(st.tmp.tC) ?? (st.tmp.units === 'F' ? null : num(st.tmp.value));
      if (t !== null) out.temps.push({ ch: 0, tC: t, rh: num(st.hum && st.hum.value) });
    }
    if (typeof st.smoke === 'boolean') out.smoke = st.smoke;
    if (typeof st.flood === 'boolean') out.flood = st.flood;
    out.battery = num(st.bat && st.bat.value);
  } else if (gen === 'G2' || gen === 'G3' || gen === 'G4' || gen === 'GBLE') {
    for (const [k, v] of Object.entries(st)) {
      const [type, n] = k.split(':'), ch = Number(n);
      if (!v || typeof v !== 'object' || n === undefined || !Number.isInteger(ch)) continue;
      if (type === 'switch' || type === 'light' || type === 'rgb' || type === 'rgbw') out.switches.push({ ch, kind: type === 'switch' ? 'switch' : 'light', on: !!v.output });
      else if (type === 'temperature' && num(v.tC) !== null) out.temps.push({ ch, tC: v.tC, rh: num(st['humidity:' + ch] && st['humidity:' + ch].rh) });
      else if (type === 'smoke' && typeof v.alarm === 'boolean') out.smoke = out.smoke === true || v.alarm;
      else if (type === 'flood' && typeof v.alarm === 'boolean') out.flood = out.flood === true || v.alarm;
      else if (type === 'devicepower') out.battery = num(v.battery && v.battery.percent);
    }
  }
  out.switches.sort((a, b) => a.ch - b.ch || a.kind.localeCompare(b.kind));
  out.temps.sort((a, b) => a.ch - b.ch);
  return out.id ? out : null;
}
// Names typed in the Shelly app live in the cloud account, not always in the device settings.
async function shellyCloudNames(env, kv) {
  const cached = kv ? await kv.get('shelly_cloud_names') : null;
  if (cached) return JSON.parse(cached);
  const out = {};
  try {
    const d = await shellyFetch(env, '/interface/device/list', { form: {} });
    const list = d && d.data && (d.data.devices || d.data);
    for (const v of Array.isArray(list) ? list : Object.values(list && typeof list === 'object' ? list : {})) {
      if (v && typeof v === 'object' && v.id != null && typeof v.name === 'string' && v.name.trim()) out[String(v.id).toLowerCase()] = v.name.trim().slice(0, 60);
    }
  } catch {}
  // Short cache so a rename in the Shelly app shows up within ten minutes without slowing every visit.
  if (kv) await kv.put('shelly_cloud_names', JSON.stringify(out), { expirationTtl: 600 });
  return out;
}
async function shellyDevices(env) {
  const d = await shellyFetch(env, '/device/all_status', { form: { show_info: 'true', no_shared: 'true' } });
  if (!d || d.isok !== true || !d.data || !d.data.devices_status || typeof d.data.devices_status !== 'object') throw new Error('Shelly: clave o servidor no válidos');
  const devs = Object.values(d.data.devices_status).map(s => s && typeof s === 'object' ? shellyParse(s) : null).filter(Boolean);
  const kv = env.AUDIT && typeof env.AUDIT.get === 'function' ? env.AUDIT : null;
  const cachedNames = kv ? await kv.get('shelly_names') || '{}' : '{}';
  const names = JSON.parse(cachedNames);
  const cloud = await shellyCloudNames(env, kv);
  const missing = devs.map(x => x.id).filter(id => !(id in names) && !cloud[id.toLowerCase()]);
  // At most three batches of ten per visit; any remaining names are fetched on the next one.
  for (let i = 0; i < missing.length && i < 30; i += 10) {
    const ids = missing.slice(i, i + 10);
    try {
      const got = await shellyFetch(env, '/v2/devices/api/get', { body: { ids, select: ['settings'], pick: { settings: ['name', 'sys'] } } });
      if (!Array.isArray(got)) break;
      for (const s of got) {
        const n = s && s.settings && (s.settings.name || (s.settings.sys && s.settings.sys.device && s.settings.sys.device.name));
        if (s && ids.includes(String(s.id))) names[String(s.id)] = String(n || '').slice(0, 60);
      }
    } catch { break; }
  }
  const aliases = kv ? JSON.parse(await kv.get('shelly_alias') || '{}') : {};
  for (const x of devs) x.name = aliases[x.id] || cloud[x.id.toLowerCase()] || names[x.id] || x.code + ' ' + x.id.slice(-4);
  if (kv) {
    if (JSON.stringify(names) !== cachedNames) await kv.put('shelly_names', JSON.stringify(names), { expirationTtl: 86400 });
    const known = {};
    for (const x of devs) if (x.switches.length) known[x.id] = { name: x.name, sw: Object.fromEntries(x.switches.map(s => [s.ch, s.kind])) };
    await kv.put('shelly_known', JSON.stringify(known));
  }
  return devs.sort((a, b) => a.name.localeCompare(b.name, 'es'));
}

const pushEncode = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const pushDecode = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
const pushText = s => new TextEncoder().encode(s);
function pushJoin(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0; for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
function pushEndpoint(endpoint) {
  try {
    const u = new URL(endpoint), h = u.hostname;
    return typeof endpoint === 'string' && endpoint.length <= 2048 && u.protocol === 'https:' && !u.username && !u.password && !u.hash && !u.port &&
      (h === 'fcm.googleapis.com' || h === 'web.push.apple.com' || h === 'updates.push.services.mozilla.com' || h.endsWith('.push.services.mozilla.com') || h.endsWith('.notify.windows.com'));
  } catch { return false; }
}
async function pushId(endpoint) { return 'push_sub:' + pushEncode(await crypto.subtle.digest('SHA-256', pushText(endpoint))); }
function pushKV(env) {
  if (!env.AUDIT || typeof env.AUDIT.list !== 'function') throw new Error('Falta el KV AUDIT para las notificaciones');
  return env.AUDIT;
}
async function pushKey(env) {
  const kv = pushKV(env), saved = await kv.get('push_vapid');
  if (saved) return JSON.parse(saved).publicKey;
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = pushEncode(await crypto.subtle.exportKey('raw', pair.publicKey));
  const privateKey = await crypto.subtle.exportKey('jwk', pair.privateKey);
  // Retain each generated pair separately: concurrent first activations may receive different public keys.
  await kv.put('push_key:' + publicKey, JSON.stringify(privateKey));
  await kv.put('push_vapid', JSON.stringify({ publicKey }));
  return publicKey;
}
async function pushHmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
// RFC 8291, single aes128gcm record; ECDH keys are distinct from the VAPID signing key (RFC 8292).
async function pushEncrypt(subscription, payload) {
  const ua = pushDecode(subscription.keys.p256dh), auth = pushDecode(subscription.keys.auth);
  const peer = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, pair.privateKey, 256));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prkKey = await pushHmac(auth, shared);
  const ikm = await pushHmac(prkKey, pushJoin(pushText('WebPush: info\0'), ua, pub, new Uint8Array([1])));
  const prk = await pushHmac(salt, ikm);
  const cek = (await pushHmac(prk, pushText('Content-Encoding: aes128gcm\0\x01'))).slice(0, 16);
  const nonce = (await pushHmac(prk, pushText('Content-Encoding: nonce\0\x01'))).slice(0, 12);
  const text = pushText(JSON.stringify(payload));
  if (text.length > 3993) throw new Error('Notificación demasiado larga');
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, pushJoin(text, new Uint8Array([2]))));
  const header = new Uint8Array(21); header.set(salt); new DataView(header.buffer).setUint32(16, 4096); header[20] = pub.length;
  return pushJoin(header, pub, encrypted);
}
async function sendPush(env, record, payload) {
  if (!pushEndpoint(record.subscription.endpoint)) throw new Error('Servicio push no compatible');
  const jwk = await pushKV(env).get('push_key:' + record.publicKey);
  if (!jwk) throw new Error('Vuelve a activar las notificaciones en este móvil');
  const key = await crypto.subtle.importKey('jwk', JSON.parse(jwk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const header = pushEncode(pushText(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = pushEncode(pushText(JSON.stringify({ aud: new URL(record.subscription.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 3600, sub: ORIGIN + '/vallehouse/' })));
  const input = header + '.' + claims;
  const sig = pushEncode(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, pushText(input)));
  const r = await fetch(record.subscription.endpoint, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'vapid t=' + input + '.' + sig + ', k=' + record.publicKey, TTL: '300', Urgency: 'normal', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' },
    body: await pushEncrypt(record.subscription, payload)
  });
  if (r.status === 404 || r.status === 410) {
    await pushKV(env).delete(await pushId(record.subscription.endpoint));
    throw new Error('Suscripción caducada: vuelve a activar las notificaciones');
  }
  if (!r.ok) throw new Error('Servicio de notificaciones: error ' + r.status);
}
async function notifySchedules(env, title, body, view) {
  try {
    const kv = pushKV(env); let cursor;
    do {
      const page = await kv.list({ prefix: 'push_sub:', ...(cursor ? { cursor } : {}) });
      for (const item of page.keys) {
        const saved = await kv.get(item.name);
        if (!saved) continue;
        try {
          const record = JSON.parse(saved);
          if (!users(env)[record.user] || record.signature !== await sign(env, record.user)) { await kv.delete(item.name); continue; }
          await sendPush(env, record, { title, body: String(body).slice(0, 600), view, tag: view + '-' + Math.floor(Date.now() / 60000) });
        } catch (e) { await logAct(env, 'robot', 'error notificación: ' + e.message); }
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
  } catch (e) { await logAct(env, 'robot', 'error notificaciones: ' + e.message); }
}

async function check(req, env) {
  const t = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  const i = t.indexOf('.');
  if (i < 1) return null;
  const u = t.slice(0, i);
  if (!users(env)[u]) return null;
  return (await sign(env, u)) === t.slice(i + 1) ? u : null;
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const path = new URL(req.url).pathname;
    try {
      if (path === '/login') {
        const { user, pass } = await req.json();
        const u = String(user || '').trim().toLowerCase();
        if (!u || users(env)[u] !== pass) return json({ error: 'login' }, 401);
        await logAct(env, u, 'inició sesión');
        return json({ token: u + '.' + (await sign(env, u)), user: u, uponor: { id: env.UPONOR_ID, pw: env.UPONOR_PW } });
      }
      const user = await check(req, env);
      if (!user) return json({ error: 'login' }, 401);
      if (path === '/push/key') {
        if (req.method !== 'GET') return json({ error: 'método no permitido' }, 405);
        return json({ publicKey: await pushKey(env) });
      }
      if (['/push/subscribe', '/push/status', '/push/unsubscribe', '/push/test'].includes(path)) {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const kv = pushKV(env);
        let body;
        try { body = await req.json(); } catch { return json({ error: 'datos no válidos' }, 400); }
        const endpoint = body?.subscription?.endpoint || body?.endpoint;
        if (!pushEndpoint(endpoint)) return json({ error: 'Servicio push no compatible' }, 400);
        const id = await pushId(endpoint), saved = await kv.get(id);
        const record = saved ? JSON.parse(saved) : null;
        const owned = record?.user === user && record.signature === await sign(env, user);
        if (path === '/push/status') return json({ active: owned });
        if (path === '/push/subscribe') {
          const { subscription, publicKey } = body;
          try {
            if (typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{87}$/.test(publicKey) || !await kv.get('push_key:' + publicKey)) throw new Error();
            if (!/^[A-Za-z0-9_-]{87}$/.test(subscription?.keys?.p256dh || '') || !/^[A-Za-z0-9_-]{22}$/.test(subscription?.keys?.auth || '')) throw new Error();
            await crypto.subtle.importKey('raw', pushDecode(subscription.keys.p256dh), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
          } catch { return json({ error: 'Suscripción no válida: vuelve a activar las notificaciones' }, 400); }
          await kv.put(id, JSON.stringify({ user, signature: await sign(env, user), publicKey, subscription: { endpoint, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } } }));
          return json({ ok: true });
        }
        if (path === '/push/unsubscribe') { if (owned) await kv.delete(id); return json({ ok: true }); }
        if (!owned) return json({ error: 'Activa las notificaciones en este móvil' }, 404);
        try { await sendPush(env, record, { title: "Valle's House", body: 'Prueba de notificación. Recibirás los inicios y finales de todas las programaciones.', view: 'heating', tag: 'vallehouse-test' }); return json({ ok: true }); }
        catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/switchbot' || path === '/switchbot/press') {
        if (req.method !== (path === '/switchbot' ? 'GET' : 'POST')) return json({ error: 'método no permitido' }, 405);
        try {
          if (path === '/switchbot') return json({ bots: await switchbotBots(env) });
          let body;
          try { body = await req.json(); } catch { return json({ error: 'datos no válidos' }, 400); }
          if (typeof body?.deviceId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(body.deviceId)) return json({ error: 'Bot no válido' }, 400);
          const bot = (await switchbotBots(env)).find(b => b.deviceId === body.deviceId);
          if (!bot) return json({ error: 'Bot no encontrado en tu cuenta' }, 404);
          if (!bot.cloud) return json({ error: 'Activa el servicio en la nube del Bot y vincúlalo a tu Hub en SwitchBot' }, 409);
          const devicePath = '/devices/' + encodeURIComponent(bot.deviceId);
          const state = await switchbotRequest(env, devicePath + '/status');
          if (state?.deviceMode !== 'pressMode') return json({ error: 'El Bot debe estar en modo de prensa en SwitchBot' }, 409);
          // A retry after an uncertain response could trigger a second physical press.
          await switchbotRequest(env, devicePath + '/commands', { command: 'press', parameter: 'default', commandType: 'command' });
          await logAct(env, user, 'envió una pulsación a SwitchBot: ' + bot.name);
          return json({ ok: true });
        } catch (e) {
          if (path === '/switchbot/press') await logAct(env, user, 'no se confirmó la pulsación de SwitchBot: ' + e.message);
          return json({ error: e.message }, 502);
        }
      }
      if (path === '/switchbot/meters') {
        if (req.method !== 'GET') return json({ error: 'método no permitido' }, 405);
        const id = new URL(req.url).searchParams.get('id');
        if (id !== null && !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return json({ error: 'Termómetro no válido' }, 400);
        try { return json(await switchbotMeters(env, id)); }
        catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/shelly/alias') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        if (!env.AUDIT) return json({ error: 'falta el KV AUDIT' }, 500);
        let body;
        try { body = await req.json(); } catch { return json({ error: 'datos no válidos' }, 400); }
        const { id, name } = body || {};
        if (typeof id !== 'string' || !/^[A-Za-z0-9]{1,40}$/.test(id) || typeof name !== 'string' || name.trim().length > 60) return json({ error: 'datos no válidos' }, 400);
        const aliases = JSON.parse(await env.AUDIT.get('shelly_alias') || '{}');
        if (name.trim()) aliases[id] = name.trim(); else delete aliases[id];
        await env.AUDIT.put('shelly_alias', JSON.stringify(aliases));
        await logAct(env, user, 'cambió el nombre de un sensor');
        return json({ ok: true });
      }
      if (path === '/shelly' || path === '/shelly/switch') {
        if (req.method !== (path === '/shelly' ? 'GET' : 'POST')) return json({ error: 'método no permitido' }, 405);
        try {
          if (path === '/shelly') return json({ devices: await shellyDevices(env) });
          let body;
          try { body = await req.json(); } catch { return json({ error: 'datos no válidos' }, 400); }
          const { id, ch, on } = body || {};
          if (typeof id !== 'string' || !/^[A-Za-z0-9]{1,40}$/.test(id) || !Number.isInteger(ch) || ch < 0 || ch > 15 || typeof on !== 'boolean') return json({ error: 'datos no válidos' }, 400);
          if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return json({ error: 'falta el KV AUDIT' }, 500);
          const dev = JSON.parse(await env.AUDIT.get('shelly_known') || '{}')[id];
          const kind = dev && dev.sw[ch];
          if (!kind) return json({ error: 'Aparato no encontrado: actualiza la lista' }, 404);
          await shellyFetch(env, '/v2/devices/api/set/' + kind, { body: { id, channel: ch, on } });
          await logAct(env, user, (on ? 'encendió ' : 'apagó ') + dev.name + (Object.keys(dev.sw).length > 1 ? ' (' + (ch + 1) + ')' : ''));
          return json({ ok: true });
        } catch (e) {
          if (path === '/shelly/switch') await logAct(env, user, 'error Shelly: ' + e.message);
          return json({ error: e.message }, 502);
        }
      }
      if (path === '/open') {
        const h = { authorization: 'Bearer ' + env.NUKI_TOKEN, 'content-type': 'application/json', accept: 'application/json' };
        const l = await fetch('https://api.nuki.io/smartlock', { headers: h });
        if (!l.ok) return json({ error: 'Nuki ' + l.status }, 502);
        const op = (await l.json()).find(d => d.type === 2);
        if (!op) return json({ error: 'No encuentro el Opener' }, 404);
        // Opener action 3 = electric strike actuation (abre el portal)
        const r = await fetch(`https://api.nuki.io/smartlock/${op.smartlockId}/action`, { method: 'POST', headers: h, body: JSON.stringify({ action: 3 }) });
        if (!r.ok) return json({ error: 'Nuki ' + r.status }, 502);
        await logAct(env, user, 'abrió el portal');
        return json({ ok: true });
      }
      if (path === '/cmode') {
        if (req.method === 'GET') {
          try { const { op } = await nukiOpener(env); return json({ active: !!(op.state && op.state.mode === 3) }); }
          catch (e) { return json({ error: e.message }, 502); }
        }
        const { active } = await req.json();
        try { await nukiAction(env, active ? 6 : 7); } catch (e) { await logAct(env, user, 'error modo continuo: ' + e.message); return json({ error: e.message }, 502); }
        await logAct(env, user, active ? 'activó el modo continuo' : 'desactivó el modo continuo');
        return json({ ok: true });
      }
      if (path === '/cmsched') {
        if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return json({ error: 'falta el KV AUDIT' }, 500);
        if (req.method === 'GET') return json({ entries: JSON.parse(await env.AUDIT.get('cmsched') || '[]') });
        const { entries } = await req.json();
        if (!Array.isArray(entries) || entries.length > 20) return json({ error: 'datos no válidos' }, 400);
        const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
        const clean = entries.filter(e => hm.test(e.time || '') && hm.test(e.end || '') && e.time !== e.end).map(e => ({ time: e.time, end: e.end, days: cleanDays(e.days) }));
        await env.AUDIT.put('cmsched', JSON.stringify(clean));
        await logAct(env, user, 'actualizó los horarios del modo continuo (' + clean.length + ')');
        return json({ ok: true });
      }
      if (path === '/history') {
        const h = { authorization: 'Bearer ' + env.NUKI_TOKEN, accept: 'application/json' };
        const l = await fetch('https://api.nuki.io/smartlock', { headers: h });
        if (!l.ok) return json({ error: 'Nuki ' + l.status }, 502);
        const op = (await l.json()).find(d => d.type === 2);
        if (!op) return json({ error: 'No encuentro el Opener' }, 404);
        const g = await fetch(`https://api.nuki.io/smartlock/${op.smartlockId}/log?limit=15`, { headers: h });
        if (!g.ok) return json({ error: 'Nuki ' + g.status }, 502);
        const ACT = { 1: 'Ring to Open activado', 2: 'Ring to Open desactivado', 3: 'Apertura del portal', 6: 'Modo continuo activado', 7: 'Modo continuo desactivado', 224: 'Llamada al timbre', 240: 'Puerta abierta', 241: 'Puerta cerrada', 243: 'Actualización de firmware', 252: 'Inicialización', 253: 'Calibración', 254: 'Registro activado', 255: 'Registro desactivado' };
        const entries = (await g.json()).map(e => ({ ts: e.date, who: e.name || '', text: ACT[e.action] || ('Acción ' + e.action) }));
        return json({ entries });
      }
      if (path === '/sched') {
        if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return json({ error: 'horarios no configurados: falta el KV AUDIT' }, 500);
        if (req.method === 'GET') return json({ entries: JSON.parse(await env.AUDIT.get('sched') || '[]') });
        const { entries } = await req.json();
        if (!Array.isArray(entries) || entries.length > 50) return json({ error: 'datos no válidos' }, 400);
        const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
        const clean = entries.filter(e => Number.isInteger(e.base) && hm.test(e.time || '') && (!e.end || hm.test(e.end)) && typeof e.temp === 'number' && e.temp >= 5 && e.temp <= 35)
          .map(e => ({ base: e.base, name: String(e.name || '').slice(0, 30), time: e.time, end: e.end || '', temp: Math.round(e.temp * 2) / 2, days: cleanDays(e.days) }));
        await env.AUDIT.put('sched', JSON.stringify(clean));
        await logAct(env, user, 'actualizó los horarios (' + clean.length + ')');
        return json({ ok: true });
      }
      if (path === '/log') {
        const { action } = await req.json();
        await logAct(env, user, action || '');
        return json({ ok: true });
      }
      if (path === '/audit') {
        if (user !== 'antonio') return json({ error: 'solo el administrador' }, 403);
        if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return json({ error: 'auditoría no configurada: AUDIT debe ser un KV, no un Secret' }, 500);
        const a = JSON.parse(await env.AUDIT.get('log') || '[]');
        return json({ entries: a.reverse() });
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([runSchedules(env), runCmSchedules(env)]));
  }
};
