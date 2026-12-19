// Valle's House: usuarios, claves de Uponor y apertura del Nuki Opener.
// Secretos: USERS, UPONOR_ID, UPONOR_PW, NUKI_TOKEN. Binding KV obligatorio: AUDIT.
const ORIGIN = 'https://antoniovallegutierrez.github.io';
const cors = { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'POST,OPTIONS' };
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
const inRange = (s, now) => s.end && (s.time < s.end ? now >= s.time && now < s.end : now >= s.time || now < s.end);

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
    const now = new Date().toLocaleString('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hour12: false });
    const starts = sched.filter(s => s.time === now), ends = sched.filter(s => s.end === now);
    if (!starts.length && !ends.length) return;
    up = await uponorSession(env);
    const eco = Number((await up.read([23]))['23']) === 1;
    const temps = {};
    for (const s of starts) temps[s.base + 11] = s.temp;
    const stillActive = sched.filter(s => !ends.includes(s) && inRange(s, now));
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

// Opener actions: 3 open, 6 continuous mode on, 7 continuous mode off.
async function nukiAction(env, action) {
  const { h, op } = await nukiOpener(env);
  const r = await fetch(`https://api.nuki.io/smartlock/${op.smartlockId}/action`, { method: 'POST', headers: h, body: JSON.stringify({ action }) });
  if (!r.ok) throw new Error('Nuki ' + r.status);
}

async function runCmSchedules(env) {
  try {
    if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return;
    const list = JSON.parse(await env.AUDIT.get('cmsched') || '[]');
    const now = new Date().toLocaleString('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hour12: false });
    const on = list.some(s => s.time === now);
    const off = list.some(s => s.end === now) && !list.some(s => s.end !== now && inRange(s, now));
    if (!on && !off) return;
    await nukiAction(env, on ? 6 : 7);
    await logAct(env, 'robot', on ? 'horario: activó el modo continuo' : 'horario: desactivó el modo continuo');
  } catch (e) {
    try { await logAct(env, 'robot', 'error en horario del modo continuo: ' + (e.message || e)); } catch {}
  }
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
        try { await nukiAction(env, active ? 6 : 7); } catch (e) { return json({ error: e.message }, 502); }
        await logAct(env, user, active ? 'activó el modo continuo' : 'desactivó el modo continuo');
        return json({ ok: true });
      }
      if (path === '/cmsched') {
        if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return json({ error: 'falta el KV AUDIT' }, 500);
        if (req.method === 'GET') return json({ entries: JSON.parse(await env.AUDIT.get('cmsched') || '[]') });
        const { entries } = await req.json();
        if (!Array.isArray(entries) || entries.length > 20) return json({ error: 'datos no válidos' }, 400);
        const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
        const clean = entries.filter(e => hm.test(e.time || '') && hm.test(e.end || '') && e.time !== e.end).map(e => ({ time: e.time, end: e.end }));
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
          .map(e => ({ base: e.base, name: String(e.name || '').slice(0, 30), time: e.time, end: e.end || '', temp: Math.round(e.temp * 2) / 2 }));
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
