// Valle's House: usuarios, claves de Uponor y apertura del Nuki Opener.
// Secretos: USERS, UPONOR_ID, UPONOR_PW, NUKI_TOKEN, SWITCHBOT_TOKEN, SWITCHBOT_SECRET. Binding KV obligatorio: AUDIT.
const ORIGIN = 'https://antoniovallegutierrez.github.io';
const cors = { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { ...cors, 'content-type': 'application/json' } });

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

const ECO_TEMP = 15, HOME_TEMP = 20;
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
  await up.write(Object.assign(vals, overrides));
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
      for (const s of ends) if (!(s.base + 11 in temps)) temps[s.base + 11] = HOME_TEMP;
      if (eco) { await setMode(up, env, false, temps); action = 'quitó ECO, todas a 20° salvo '; }
      else { await up.write(temps); action = ''; }
      action += starts.map(s => s.name + ' ' + s.temp + '°').join(', ');
    } else if (!stillActive.length) {
      if (!eco) await setMode(up, env, true, {});
      action = 'fin de ' + ends.map(s => s.name).join(', ') + ': activó ECO, todas a 15°';
    } else {
      const v = {}; for (const s of ends) v[s.base + 11] = HOME_TEMP;
      await up.write(v);
      action = 'fin de ' + ends.map(s => s.name).join(', ') + ': a 20° (sigue otro horario)';
    }
    await logAct(env, 'robot', 'horario: ' + action);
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
    const off = list.some(ending) && !list.some(s => !ending(s) && inRange(s, now, dow));
    if (!on && !off) return;
    await nukiAction(env, on ? 6 : 7);
    await logAct(env, 'robot', on ? 'horario: activó el modo continuo' : 'horario: desactivó el modo continuo');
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
