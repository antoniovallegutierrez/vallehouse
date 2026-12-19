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
      if (path === '/cmode') {
        const h = { authorization: 'Bearer ' + env.NUKI_TOKEN, 'content-type': 'application/json', accept: 'application/json' };
        const l = await fetch('https://api.nuki.io/smartlock', { headers: h });
        if (!l.ok) return json({ error: 'Nuki ' + l.status }, 502);
        const op = (await l.json()).find(d => d.type === 2);
        if (!op) return json({ error: 'No encuentro el Opener' }, 404);
        if (req.method === 'GET') return json({ active: !!(op.state && op.state.mode === 3) });
        const { active } = await req.json();
        const r = await fetch(`https://api.nuki.io/smartlock/${op.smartlockId}/action`, { method: 'POST', headers: h, body: JSON.stringify({ action: active ? 6 : 7 }) });
        if (!r.ok) return json({ error: 'Nuki ' + r.status }, 502);
        await logAct(env, user, active ? 'activó el modo continuo' : 'desactivó el modo continuo');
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
  }
};
