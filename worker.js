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

// Cliente mínimo de Socket.IO v4 sobre WebSocket para escribir en el relé de Uponor.
async function uponorWrite(env, vals) {
  const date = new Date().toISOString();
  const hmac = await hmacSha1Hex(env.UPONOR_PW, `https://oulitev2.ouman.net;${env.UPONOR_ID};${date}`);
  const url = env.UPONOR_WS || 'wss://oulitev2.ouman.net/socket.io/?EIO=4&transport=websocket';
  const ws = new WebSocket(url);
  const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'write', params: { objects: Object.entries(vals).map(([id, v]) => ({ id: String(id), properties: { 85: { value: v } } })) } });
  const auth = '40' + JSON.stringify({ deviceid: env.UPONOR_ID, date, hmac });
  return new Promise((res, rej) => {
    const t = setTimeout(() => { try { ws.close(); } catch {} rej(new Error('timeout')); }, 15000);
    ws.addEventListener('error', () => { clearTimeout(t); rej(new Error('ws error')); });
    ws.addEventListener('message', ev => {
      const m = String(ev.data);
      try {
        if (m === '2') { ws.send('3'); return; }
        if (m[0] === '0') { ws.send(auth); return; }
        if (m.startsWith('44')) { clearTimeout(t); try { ws.close(); } catch {} return rej(new Error('login')); }
        if (m.startsWith('40')) { ws.send('42' + JSON.stringify(['message', rpc])); return; }
        if (m.startsWith('42')) {
          const payload = JSON.parse(m.slice(2));
          if (payload[0] !== 'message') return;
          clearTimeout(t); try { ws.close(); } catch {}
          const r = JSON.parse(payload[1]);
          r.error ? rej(new Error(JSON.stringify(r.error))) : res(r.result);
        }
      } catch (e) { clearTimeout(t); try { ws.close(); } catch {} rej(e); }
    });
  });
}

async function runSchedules(env) {
  try {
    if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return;
    const sched = JSON.parse(await env.AUDIT.get('sched') || '[]');
    if (!sched.length) return;
    const now = new Date().toLocaleString('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hour12: false });
    const due = sched.filter(s => s.time === now);
    if (!due.length) return;
    const vals = {};
    for (const s of due) vals[s.base + 11] = s.temp;
    await uponorWrite(env, vals);
    await logAct(env, 'robot', 'aplicó horario: ' + due.map(s => s.name + ' ' + s.temp + '°').join(', '));
  } catch (e) {
    try { await logAct(env, 'robot', 'error al aplicar el horario: ' + (e.message || e)); } catch {}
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
      if (path === '/rto') {
        const h = { authorization: 'Bearer ' + env.NUKI_TOKEN, 'content-type': 'application/json', accept: 'application/json' };
        const l = await fetch('https://api.nuki.io/smartlock', { headers: h });
        if (!l.ok) return json({ error: 'Nuki ' + l.status }, 502);
        const op = (await l.json()).find(d => d.type === 2);
        if (!op) return json({ error: 'No encuentro el Opener' }, 404);
        if (req.method === 'GET') return json({ active: !!(op.state && op.state.state === 3) });
        const { active } = await req.json();
        const r = await fetch(`https://api.nuki.io/smartlock/${op.smartlockId}/action`, { method: 'POST', headers: h, body: JSON.stringify({ action: active ? 1 : 2 }) });
        if (!r.ok) return json({ error: 'Nuki ' + r.status }, 502);
        await logAct(env, user, active ? 'activó Ring to Open' : 'desactivó Ring to Open');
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
        const clean = entries.filter(e => Number.isInteger(e.base) && /^([01]\d|2[0-3]):[0-5]\d$/.test(e.time || '') && typeof e.temp === 'number' && e.temp >= 5 && e.temp <= 35)
          .map(e => ({ base: e.base, name: String(e.name || '').slice(0, 30), time: e.time, temp: Math.round(e.temp * 2) / 2 }));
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
    ctx.waitUntil(runSchedules(env));
  }
};
