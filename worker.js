// Valle's House · revisión: calefaccion-vigilancia-1.
// Secretos: USERS, UPONOR_ID, UPONOR_PW, NUKI_TOKEN, SWITCHBOT_TOKEN, SWITCHBOT_SECRET, SHELLY_HOST, SHELLY_KEY, MIELE_CLIENT_ID, MIELE_CLIENT_SECRET. Binding KV obligatorio: AUDIT.
const ORIGIN = 'https://antoniovallegutierrez.github.io';
const cors = { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'authorization,content-type,x-step', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' } });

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
      requireInteraction: d.urgent === true, renotify: d.urgent === true, vibrate: d.urgent === true ? [300, 150, 300, 150, 300] : undefined,
      data: { view: ['portal', 'alarm', 'placa', 'notion'].includes(d.view) ? d.view : 'heating' }
    }));
  });
  self.addEventListener('notificationclick', event => {
    event.notification.close();
    const view = ['portal', 'alarm', 'placa', 'notion'].includes(event.notification.data?.view) ? event.notification.data.view : 'heating';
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

async function logAct(env, user, action, date) {
  try {
    if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return;
    const a = JSON.parse(await env.AUDIT.get('log') || '[]');
    const ts = Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : new Date().toISOString();
    a.push({ ts, user, action: String(action).slice(0, 140) });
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
  const vals = {};
  for (const b of await roomBases(up)) vals[b + 11] = eco ? ECO_TEMP : HOME_TEMP;
  const all = Object.assign(vals, overrides);
  // Room updates can arrive separately after a mode change; keep checking beyond the first matching read.
  if (env.AUDIT && typeof env.AUDIT.put === 'function') await env.AUDIT.put('heat_fix', JSON.stringify({ at: Date.now() + Number(env.HEAT_FIX_DELAY_MS ?? 75000), temps: all }));
  await sleep(Number(env.MODE_DELAY_MS ?? 3000));
  await writeConfirmed(up, all, Number(env.MODE_VERIFY_MS ?? 2000), 3);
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

const schedKey = s => [s.time, s.end, s.base, s.temp, daysOf(s).join('')].join('|');
const HEAT_RETRY_END_MS = 3600000;
// Aplica el inicio o el fin de unos horarios con la sesión abierta. Devuelve lo hecho para Auditoría.
async function applySchedules(env, up, sched, starts, ends, now, dow) {
  const eco = Number((await up.read([23]))['23']) === 1;
  const temps = {};
  for (const s of starts) temps[s.base + 11] = s.temp;
  const stillActive = sched.filter(s => !ends.includes(s) && inRange(s, now, dow));
  let action, written = null;
  if (starts.length) {
    for (const s of ends) if (!(s.base + 11 in temps) && !stillActive.some(a => a.base === s.base)) temps[s.base + 11] = HOME_TEMP;
    if (eco) { await setMode(up, env, false, temps); action = 'quitó ECO, todas a ' + HOME_TEMP + '° salvo '; }
    else { await writeConfirmed(up, temps); written = temps; action = ''; }
    action += starts.map(s => s.name + ' ' + s.temp + '°').join(', ');
  } else if (!stillActive.length) {
    if (!eco) await setMode(up, env, true, {});
    action = 'fin de ' + ends.map(s => s.name).join(', ') + ': activó ECO, todas a 15°';
  } else {
    const v = {}; for (const s of ends) if (!stillActive.some(a => a.base === s.base)) v[s.base + 11] = HOME_TEMP;
    if (Object.keys(v).length) { await writeConfirmed(up, v); written = v; }
    action = 'fin de ' + ends.map(s => s.name).join(', ') + ': conserva los horarios activos; salas sin otro horario a ' + HOME_TEMP + '°';
  }
  return { action, written };
}

async function runSchedules(env, date = new Date()) {
  let up, starts = [], ends = [];
  try {
    if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return;
    const sched = JSON.parse(await env.AUDIT.get('sched') || '[]');
    const { now, dow } = madridNow(date);
    starts = sched.filter(s => s.time === now && startsOn(s, dow)); ends = sched.filter(s => s.end === now && endsOn(s, dow));
    // Keep the existing five-minute expiry window, even if the first delayed read already matches.
    const fix = JSON.parse(await env.AUDIT.get('heat_fix') || 'null');
    const expired = fix && Date.now() > Number(fix.at) + 300000;
    if (expired) await env.AUDIT.delete('heat_fix');
    const due = fix && !expired && Date.now() >= Number(fix.at);
    // Reintentos cada 5 min en minutos sin otro horario ni reposición, para no abrir dos sesiones de Uponor.
    const retry = !starts.length && !ends.length && !due && Number(now.slice(3)) % 5 === 3 ? JSON.parse(await env.AUDIT.get('heat_retry') || 'null') : null;
    if (retry) return await retrySchedules(env, sched, retry, now, dow, date.getTime());
    if (!starts.length && !ends.length && !due) return;
    if (due) {
      try {
        up = await uponorSession(env);
        const got = await up.read(Object.keys(fix.temps));
        const missing = Object.fromEntries(Object.entries(fix.temps).filter(([id, v]) => !Number.isFinite(Number(got[id])) || Math.abs(Number(got[id]) - v) > 0.05));
        if (Object.keys(missing).length) {
          await writeConfirmed(up, missing, Number(env.MODE_VERIFY_MS ?? 2000), 3);
          await logAct(env, 'robot', 'repuso y confirmó ' + Object.keys(missing).length + ' temperaturas tras el cambio de modo de Uponor');
        }
      } catch (e) {
        await logAct(env, 'robot', 'error al reponer temperaturas: ' + (e.message || e));
        await notifySchedules(env, '⚠️ Calefacción: error', 'No se pudieron reponer las temperaturas tras el cambio de modo: ' + (e.message || e) + '. Revisa Uponor.', 'heating', { cat: 'heatErr', urgent: true, tag: 'heating-error' });
        if (up) up.close();
        up = null;
      }
    }
    if (starts.length || ends.length) {
      up = up || await uponorSession(env);
      const { action, written } = await applySchedules(env, up, sched, starts, ends, now, dow);
      if (fix && !expired && written) await env.AUDIT.put('heat_fix', JSON.stringify({ at: fix.at, temps: Object.assign({}, fix.temps, written) }));
      await logAct(env, 'robot', 'horario: ' + action);
      up.close(); up = null;
      await notifySchedules(env, 'Calefacción programada', (starts.length ? 'Se ha iniciado: ' : 'Se ha finalizado: ') + action + (starts.length && ends.length ? '. Finaliza también: ' + ends.map(s => s.name).join(', ') : ''), 'heating', { cat: 'heatSched' });
    }
  } catch (e) {
    try { await logAct(env, 'robot', 'error al aplicar el horario: ' + (e.message || e)); } catch {}
    let pending = false;
    if (starts.length || ends.length) try {
      const old = JSON.parse(await env.AUDIT.get('heat_retry') || 'null') || { starts: [], ends: [] };
      const at = date.getTime();
      const add = (list, items) => [...list.filter(x => !items.some(s => schedKey(s) === x.key)), ...items.map(s => ({ key: schedKey(s), at }))];
      await env.AUDIT.put('heat_retry', JSON.stringify({ starts: add(old.starts, starts), ends: add(old.ends, ends) }));
      pending = true;
    } catch {}
    await notifySchedules(env, '⚠️ Calefacción: error en el horario', 'No se pudo aplicar el horario: ' + (e.message || e) + '. ' + (pending ? 'Vallehouse lo reintentará cada 5 minutos mientras dure la franja.' : 'Revisa Uponor y la calefacción.'), 'heating', { cat: 'heatErr', urgent: true, tag: 'heating-error' });
  } finally {
    if (up) up.close();
  }
}

async function retrySchedules(env, sched, retry, now, dow, ts) {
  const byKey = k => sched.find(s => schedKey(s) === k);
  // Un inicio se reintenta mientras dure su franja; un fin, como mucho una hora.
  const starts = retry.starts.map(x => byKey(x.key)).filter(s => s && inRange(s, now, dow));
  const ends = retry.ends.filter(x => ts - x.at < HEAT_RETRY_END_MS).map(x => byKey(x.key)).filter(s => s && !inRange(s, now, dow));
  if (!starts.length && !ends.length) {
    await env.AUDIT.delete('heat_retry');
    const names = [...retry.starts, ...retry.ends].map(x => byKey(x.key)?.name).filter(Boolean);
    await logAct(env, 'robot', 'horario sin aplicar: se agotó el tiempo de reintento' + (names.length ? ' (' + [...new Set(names)].join(', ') + ')' : ''));
    await notifySchedules(env, '⚠️ Calefacción: horario no aplicado', 'No se pudo aplicar el horario' + (names.length ? ' de ' + [...new Set(names)].join(', ') : '') + ' a tiempo; Vallehouse deja de reintentarlo. Revisa Uponor.', 'heating', { cat: 'heatErr', urgent: true, tag: 'heating-error' });
    return;
  }
  let up;
  try {
    up = await uponorSession(env);
    const { action } = await applySchedules(env, up, sched, starts, ends, now, dow);
    await env.AUDIT.delete('heat_retry');
    await logAct(env, 'robot', 'horario aplicado con retraso: ' + action);
    up.close(); up = null;
    await notifySchedules(env, '✅ Calefacción: horario aplicado con retraso', 'A las ' + now + ' ' + (starts.length ? 'se ha iniciado: ' : 'se ha finalizado: ') + action + '.', 'heating', { cat: 'heatErr', tag: 'heating-error' });
  } catch {
    // Sigue pendiente: se reintentará en el siguiente turno sin repetir el aviso de error.
  } finally {
    if (up) up.close();
  }
}
async function nukiOpener(env) {
  const h = { authorization: 'Bearer ' + env.NUKI_TOKEN, 'content-type': 'application/json', accept: 'application/json' };
  const l = await fetch('https://api.nuki.io/smartlock', { headers: h, signal: AbortSignal.timeout(8000) });
  if (!l.ok) throw new Error('Nuki ' + l.status);
  const op = (await l.json()).find(d => d.type === 2);
  if (!op) throw new Error('No encuentro el Opener');
  return { h, op };
}

// Opener actions per the Web API docs: 3 open, 6/7 continuous mode on/off. Nuki's error body is kept in the
// thrown message because a bare 400 gives no hint why the device rejected the action.
async function nukiAction(env, action) {
  const { op } = await nukiOpener(env);
  await nukiDeviceAction(env, op.smartlockId, action);
}
async function nukiDeviceAction(env, id, action) {
  const r = await fetch(`https://api.nuki.io/smartlock/${id}/action`, {
    method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { authorization: 'Bearer ' + env.NUKI_TOKEN, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ action })
  });
  if (!r.ok) { const t = (await r.text().catch(() => '')).slice(0, 150); throw new Error('Nuki ' + r.status + (t ? ': ' + t : '')); }
}
const CM_DURATION_MS = 60000;
function cmTimerStub(env) {
  return env.CM_TIMER?.get(env.CM_TIMER.idFromName('portal'));
}
async function cmTimerCall(env, path, body) {
  return cmTimerStub(env).fetch(new Request('https://cm-timer' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }));
}
// One persistent object serializes timers, manual commands and schedules for the same Opener.
export class ContinuousModeTimer {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch(req) {
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const path = new URL(req.url).pathname;
        if (req.method === 'GET' && path === '/state') return json(await this.snapshot());
        if (req.method === 'POST' && path === '/schedule') return await this.schedule();
        if (req.method === 'POST' && path === '/schedules') {
          if (await this.ctx.storage.get('timer')) return json({ error: 'Espera a que termine el modo de 60 segundos antes de cambiar los horarios.' }, 409);
          const { entries } = await req.json();
          await this.env.AUDIT.put('cmsched', JSON.stringify(entries));
          await this.ctx.storage.put('schedules', entries);
          return json({ ok: true });
        }
        if (req.method === 'GET' && path === '/schedules') return json({ entries: await this.schedules() });
        if (req.method !== 'POST' || path !== '/mode') return json({ error: 'método no permitido' }, 405);
        const body = await req.json();
        if (body.duration === 60) return await this.start(body);
        const timer = await this.ctx.storage.get('timer');
        if (timer) {
          if (body.active) return json({ error: 'Ya hay un modo de 60 segundos en marcha. Detenlo antes de activar el modo indefinido.' }, 409);
          await this.ctx.storage.delete('schedulePending');
          await this.stop(timer, body.user);
        } else {
          await nukiAction(this.env, body.active ? 6 : 7);
          await logAct(this.env, body.user, body.active ? 'activó el modo continuo' : 'desactivó el modo continuo');
        }
        return json(await this.snapshot());
      } catch (e) { return json({ error: e.message || 'No se pudo confirmar el modo continuo.' }, 502); }
    });
  }
  async schedules() {
    let entries = await this.ctx.storage.get('schedules');
    if (!entries) {
      entries = JSON.parse(await this.env.AUDIT.get('cmsched') || '[]');
      await this.ctx.storage.put('schedules', entries);
    }
    return entries;
  }
  async snapshot() {
    const timer = await this.ctx.storage.get('timer');
    let active = null, stateError = '';
    try {
      const { op } = await nukiOpener(this.env);
      if (![2, 3].includes(op.state?.mode)) throw new Error('Nuki no confirma el estado del modo continuo.');
      active = op.state.mode === 3;
    } catch (e) {
      if (!timer) throw e;
      stateError = 'Estado del telefonillo sin confirmar.';
    }
    return {
      active, timerAvailable: true,
      timer: timer ? { id: timer.id, expiresAt: timer.expiresAt, remainingMs: Math.max(0, timer.expiresAt - Date.now()), phase: timer.phase, error: timer.error || null } : null,
      ...(stateError ? { stateError } : {})
    };
  }
  async start(body) {
    const current = await this.ctx.storage.get('timer');
    const recent = await this.ctx.storage.get('recent') || [];
    if (current || recent.includes(body.requestId)) return json(await this.snapshot());
    const { op } = await nukiOpener(this.env);
    if (op.state?.mode !== 2) return json({ error: 'El modo continuo ya está activo o no se puede confirmar su estado. No se ha cambiado.' }, 409);
    const entries = await this.schedules();
    const nowMs = Date.now(), checks = [nowMs];
    for (let at = Math.ceil(nowMs / 60000) * 60000; at <= nowMs + CM_DURATION_MS + 10000; at += 60000) checks.push(at);
    const overlaps = checks.some(at => {
      const { now, dow } = madridNow(new Date(at));
      return entries.some(s => inRange(s, now, dow));
    });
    if (overlaps) return json({ error: 'Coincide con un horario del modo continuo. No se ha cambiado el horario ni iniciado el temporizador.' }, 409);
    const timer = { id: body.requestId, device: op.smartlockId, startedAt: Date.now(), expiresAt: Date.now() + CM_DURATION_MS, phase: 'starting' };
    // Persist the safety cutoff before sending ON: a lost reply must never leave an untracked activation.
    await this.ctx.storage.put('timer', timer);
    await this.ctx.storage.setAlarm(timer.expiresAt);
    await this.ctx.storage.put('recent', [...recent, timer.id].slice(-32));
    try {
      await nukiDeviceAction(this.env, timer.device, 6);
      timer.startedAt = Date.now(); timer.expiresAt = timer.startedAt + CM_DURATION_MS; timer.phase = 'running';
      await this.ctx.storage.setAlarm(timer.expiresAt);
      await this.ctx.storage.put('timer', timer);
      await logAct(this.env, body.user, 'activó el modo continuo durante 60 segundos');
    } catch {
      timer.error = 'Activación sin confirmar; se mantiene el apagado automático de seguridad.';
      await this.ctx.storage.put('timer', timer);
      return json({ error: timer.error }, 502);
    }
    return json(await this.snapshot());
  }
  async stop(timer, user = 'robot') {
    timer.phase = 'stopping';
    await this.ctx.storage.put('timer', timer);
    await this.ctx.storage.setAlarm(Date.now() + 5000);
    try {
      await nukiDeviceAction(this.env, timer.device, 7);
      const { op } = await nukiOpener(this.env);
      if (op.smartlockId !== timer.device || op.state?.mode !== 2) throw new Error('Nuki aún no confirma la desactivación.');
    } catch {
      if (!timer.error || timer.error !== 'Apagado pendiente de confirmación. Cloudflare seguirá reintentándolo.') {
        await logAct(this.env, 'robot', 'modo continuo 60 s: apagado sin confirmar; reintento pendiente');
      }
      timer.error = 'Apagado pendiente de confirmación. Cloudflare seguirá reintentándolo.';
      await this.ctx.storage.put('timer', timer);
      return;
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.delete('timer');
    await logAct(this.env, user, user === 'robot' ? 'desactivó el modo continuo al terminar los 60 segundos' : 'desactivó el modo continuo antes de terminar los 60 segundos');
  }
  async alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const timer = await this.ctx.storage.get('timer');
      if (!timer) return;
      if (timer.expiresAt > Date.now() && timer.phase !== 'stopping') return this.ctx.storage.setAlarm(timer.expiresAt);
      await this.stop(timer);
    });
  }
  async schedule() {
    const list = await this.schedules(), { now, dow } = madridNow();
    const ending = s => s.end === now && endsOn(s, dow);
    const on = list.some(s => s.time === now && startsOn(s, dow));
    const end = list.some(ending), off = end && !list.some(s => !ending(s) && inRange(s, now, dow));
    const pending = await this.ctx.storage.get('schedulePending');
    if (!on && !end && !pending) return json({ ok: true });
    // An outage may delay a cutoff into the next schedule; first confirm OFF, then reconcile that schedule.
    if (await this.ctx.storage.get('timer')) {
      await this.ctx.storage.put('schedulePending', true);
      return json({ ok: true });
    }
    const active = pending ? list.some(s => inRange(s, now, dow)) : on;
    if (on || off || pending) {
      await nukiAction(this.env, active ? 6 : 7);
      await this.ctx.storage.delete('schedulePending');
      await logAct(this.env, 'robot', pending ? 'horario: recuperó el modo continuo tras el apagado pendiente' : active ? 'horario: activó el modo continuo' : 'horario: desactivó el modo continuo');
    }
    const text = (on ? 'Se ha iniciado un horario: modo continuo activado. ' : '') +
      (end ? 'Se ha finalizado un horario: ' + (off && !on ? 'modo continuo desactivado.' : 'el modo continuo sigue activo porque hay otro horario.') : '');
    await notifySchedules(this.env, 'Telefonillo programado', text, 'portal', { cat: 'portalSched' });
    return json({ ok: true });
  }
}
async function runCmSchedules(env) {
  try {
    if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return;
    if (env.CM_TIMER) {
      const r = await cmTimerCall(env, '/schedule', {});
      if (!r.ok) throw new Error((await r.json()).error);
      return;
    }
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
    await notifySchedules(env, 'Telefonillo programado', text, 'portal', { cat: 'portalSched' });
  } catch (e) {
    try { await logAct(env, 'robot', 'error en horario del modo continuo: ' + (e.message || e)); } catch {}
  }
}
// The cron fires once a minute; polling inside that run brings a doorbell ring down to a few seconds.
async function watchRing(env) {
  if (!env.NUKI_TOKEN || !env.AUDIT || typeof env.AUDIT.get !== 'function') return;
  const until = Date.now() + Number(env.RING_WINDOW_MS ?? 54000), every = Number(env.RING_POLL_MS ?? 5000);
  let last = await env.AUDIT.get('ring_last');
  for (;;) {
    try {
      const { h, op } = await nukiOpener(env);
      let ts = op.state && op.state.ringactionTimestamp ? String(op.state.ringactionTimestamp) : '';
      if (!ts) {
        const g = await fetch(`https://api.nuki.io/smartlock/${op.smartlockId}/log?limit=5`, { headers: h });
        if (g.status === 429) break;
        const ring = g.ok ? (await g.json()).find(e => e.action === 224) : null;
        ts = ring ? String(ring.date) : '';
      }
      if (ts && ts !== last) {
        last = ts;
        await env.AUDIT.put('ring_last', ts);
        // Rings older than two minutes (first run, or after an outage) are recorded without alerting.
        if (Date.now() - Date.parse(ts) < 120000) {
          await logAct(env, 'robot', 'llamada al telefonillo', ts);
          const body = op.state && op.state.mode === 3 ? 'Tienes activado el modo continuo' : 'Toca para abrir el portal desde la app.';
          await notifySchedules(env, '🔔 Llaman al telefonillo', body, 'portal', { cat: 'ring', ttl: 60, urgency: 'high', tag: 'ring-' + ts, urgent: true });
        }
      }
    } catch (e) { if (/ 429/.test(e.message)) break; }
    if (Date.now() + every > until) break;
    await sleep(every);
  }
}
async function tedeeRequest(env, path, method = 'GET') {
  if (!env.TEDEE_KEY) throw new Error('Configura TEDEE_KEY en Cloudflare');
  let r, d;
  try {
    r = await fetch('https://api.tedee.com/api/v37/my' + path, {
      method,
      headers: { Authorization: 'PersonalKey ' + env.TEDEE_KEY, accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
    d = await r.json();
  } catch { throw new Error('Sin respuesta de Tedee. Comprueba la cerradura antes de repetir una orden.'); }
  if (r.status === 401 || r.status === 403) throw new Error('Revisa la clave de Tedee y sus permisos en Cloudflare');
  if (r.status === 429) throw new Error('Tedee pide esperar antes de volver a consultar');
  if (!r.ok || d?.success !== true) throw new Error('Tedee no ha confirmado la petición (HTTP ' + r.status + '). Comprueba la cerradura antes de repetir.');
  return d.result;
}
function tedeeLock(d) {
  if (!Number.isSafeInteger(d?.id) || d.id <= 0) throw new Error('Cerradura de Tedee no válida');
  const s = d.deviceState || {};
  return {
    id: d.id, name: String(d.name || 'Cerradura Tedee').slice(0, 80),
    connected: d.isConnected === true, state: Number.isInteger(s.state) ? s.state : null,
    battery: Number.isInteger(s.batteryLevel) && s.batteryLevel >= 0 && s.batteryLevel <= 100 ? s.batteryLevel : null,
    charging: s.isCharging === true,
    doorState: Number.isInteger(s.doorState) ? s.doorState : null,
    changedAt: Number.isFinite(Date.parse(s.lastStateChangedDate)) ? new Date(s.lastStateChangedDate).toISOString() : null,
    canPull: d.deviceSettings?.pullSpringEnabled !== false,
    canOperate: d.accessDetails?.remoteAccessDisabled !== true,
    autoLock: typeof d.deviceSettings?.autoLockEnabled === 'boolean' ? d.deviceSettings.autoLockEnabled : null
  };
}
async function tedeeLocks(env) {
  const list = await tedeeRequest(env, '/lock');
  if (!Array.isArray(list)) throw new Error('Lista de Tedee no válida');
  return list.map(tedeeLock);
}
async function tedeeCommand(env, body) {
  if (!Number.isSafeInteger(body?.id) || body.id <= 0 || !['lock', 'unlock', 'unlockOnly', 'pull'].includes(body.action)) {
    return { error: 'Orden de Tedee no válida', status: 400 };
  }
  const lock = tedeeLock(await tedeeRequest(env, '/lock/' + body.id));
  if (lock.id !== body.id) return { error: 'Cerradura de Tedee no válida', status: 400 };
  if (!lock.connected) return { error: 'Tedee sin conexión. Revisa el Bridge.', status: 409 };
  if (!lock.canOperate) return { error: 'Esta cuenta no tiene permitido controlar la cerradura a distancia.', status: 403 };
  if (![2, 3, 6, 7].includes(lock.state)) return { error: 'La cerradura está ocupada o su estado no permite enviar una orden. Actualiza antes de continuar.', status: 409 };
  if (body.action === 'lock' && lock.doorState === 2) return { error: 'El sensor indica que la puerta está abierta. Ciérrala antes de echar la llave.', status: 409 };
  if (['unlock', 'pull'].includes(body.action) && !lock.canPull) return { error: 'El resbalón no está configurado en Tedee. Puedes usar «Desbloquear sin abrir».', status: 409 };
  if (body.action === 'pull' && ![2, 7].includes(lock.state)) return { error: 'Primero desbloquea la cerradura antes de recoger solo el resbalón.', status: 409 };
  // Mode 4 also pulls the latch when the lock is already unlocked.
  const operation = { lock: 'lock', unlock: 'unlock?mode=4', unlockOnly: 'unlock?mode=3', pull: 'pull' }[body.action];
  await tedeeRequest(env, '/lock/' + lock.id + '/operation/' + operation, 'POST');
  return { lock };
}
// Tedee's docs disagree on the field casing (example: username, schema table: userName).
function tedeeActor(e) {
  const clean = v => typeof v === 'string' ? v.trim().slice(0, 120) || null : null;
  const name = clean(e.username) || clean(e.userName) || clean(e.user?.name) || clean(e.user?.displayName);
  if (name) return name;
  if (clean(e.pinAlias)) return 'PIN «' + clean(e.pinAlias) + '»';
  if (clean(e.accessLinkName)) return 'Enlace «' + clean(e.accessLinkName) + '»';
  return null;
}
// Nombre en Tedee -> usuario de Vallehouse. Añadir aquí a las personas nuevas que aparezcan en Tedee.
const TEDEE_PEOPLE = { 'antonio valle': 'antonio', 'alejandro valle': 'alejandro', 'nacho valle': 'nacho', 'sandra ortiz': 'sandra', 'pablo valle': 'pablo' };
function auditUser(name) {
  if (typeof name !== 'string') return name;
  const key = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase().replace(/\s+/g, ' ');
  return TEDEE_PEOPLE[key] || name;
}
async function tedeeHistory(env, id) {
  const lock = tedeeLock(await tedeeRequest(env, '/lock/' + id));
  if (lock.id !== id) throw new Error('Cerradura de Tedee no válida');
  const list = await tedeeRequest(env, '/deviceactivity?DeviceId=' + id + '&Elements=20');
  if (!Array.isArray(list)) throw new Error('Historial de Tedee no válido');
  return list.filter(e => e.deviceId === id).slice(0, 20).map(e => ({
    event: Number.isInteger(e.event) ? e.event : null,
    date: Number.isFinite(Date.parse(e.date)) ? new Date(e.date).toISOString() : null,
    user: tedeeActor(e)
  }));
}
// Mismos grupos que el historial de Tedee en la app.
const TEDEE_GROUPS = [
  [[32, 34, 36, 38, 59, 65, 66, 90, 94, 226, 227], 'cerrada con llave'],
  [[33, 35, 37, 39, 57, 61, 67, 68, 77, 78, 88, 93, 228, 229], 'desbloqueada'],
  [[51, 52, 53, 55, 60, 63, 76, 80, 81, 87, 91, 92, 230, 231, 234, 235], 'resbalón recogido'],
  [[47, 48, 49, 54, 58, 64, 79, 89, 232, 233, 8193], 'cierre parcial']
];
const TEDEE_ORDER_WINDOW = 90000;
async function collectTedeeManual(env) {
  if (!env.TEDEE_KEY || !env.AUDIT || typeof env.AUDIT.get !== 'function' || typeof env.AUDIT.put !== 'function') return;
  try {
    const now = Date.now();
    const saved = JSON.parse(await env.AUDIT.get('tedee_manual') || '{"entries":[]}');
    // El plan gratuito de KV permite 1.000 escrituras al día: se revisa por minuto del reloj y solo se escribe si hay novedades.
    if (madridMinute(new Date(now)) % 5 !== 1) return;
    const entries = new Map((saved.entries || []).map(e => [e.tedeeId, e]));
    // Always re-read the latest page: the Bridge may upload old activities after reconnecting.
    const since = saved.entries?.length || Number.isFinite(saved.checkedAt) ? new Date(now - 900000).toISOString() : null;
    const orders = JSON.parse(await env.AUDIT.get('tedee_orders') || '[]');
    for (const lock of await tedeeLocks(env)) {
      let cursor = null;
      do {
        const query = new URLSearchParams({ DeviceId: String(lock.id), Elements: '200' });
        if (cursor) query.set('LastElemDate', cursor);
        const list = await tedeeRequest(env, '/deviceactivity?' + query);
        if (!Array.isArray(list)) throw new Error('Historial de Tedee no válido');
        let oldest = null;
        for (const e of list) {
          if (e.deviceId !== lock.id) continue;
          const time = Date.parse(e.date);
          if (!Number.isFinite(time)) throw new Error('Fecha de Tedee no válida');
          const ts = new Date(time).toISOString();
          if (!oldest || ts < oldest) oldest = ts;
          const group = TEDEE_GROUPS.find(([codes]) => codes.includes(e.event));
          if (!group) continue;
          // Las órdenes de Vallehouse ya están en Auditoría con su usuario; su eco en Tedee se omite.
          if (e.event !== 39 && orders.some(o => o.lock === lock.id && time >= o.at - 5000 && time <= o.at + TEDEE_ORDER_WINDOW)) continue;
          if (!Number.isSafeInteger(e.id) || e.id <= 0) throw new Error('Actividad de Tedee no válida');
          const tedeeId = lock.id + ':' + e.id;
          if (!entries.has(tedeeId)) entries.set(tedeeId, {
            tedeeId, ts, user: tedeeActor(e),
            // Event 39 is LockManualUnlocked.
            action: (e.event === 39 ? 'desbloqueo manual de Tedee: ' + lock.name : 'Tedee ' + lock.name + ': ' + group[1]).slice(0, 140)
          });
        }
        // Bootstrap only the latest page; later runs page back to the last successful check.
        if (!since || list.length < 200 || (oldest && oldest <= since)) break;
        if (!oldest || (cursor && oldest >= cursor)) throw new Error('Paginación de Tedee no válida');
        cursor = oldest;
      } while (cursor);
    }
    const next = [...entries.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)).slice(-1000);
    if (JSON.stringify(next) !== JSON.stringify(saved.entries || [])) await env.AUDIT.put('tedee_manual', JSON.stringify({ entries: next }));
  } catch {
    console.error('No se pudieron recoger los desbloqueos manuales de Tedee; se reintentará en la próxima ejecución.');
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

const FREEZER_ALERT = -20, FREEZER_OK = -22;
// Mismo criterio que la app: primero por nombre y, si no, el primer termómetro con nube.
async function watchFreezer(env) {
  if (!env.SWITCHBOT_TOKEN || !env.SWITCHBOT_SECRET || !env.AUDIT || typeof env.AUDIT.get !== 'function' || typeof env.AUDIT.put !== 'function') return;
  try {
    const now = Date.now();
    const saved = JSON.parse(await env.AUDIT.get('freezer_watch') || '{}');
    if (madridMinute(new Date(now)) % 5 !== 0) return;
    let meter = null, t = null;
    try {
      const { meters } = await switchbotMeters(env);
      meter = meters.find(m => /congel|freezer/i.test(m.name) && m.cloud) || meters.find(m => m.cloud) || null;
      if (meter) t = num((await switchbotRequest(env, '/devices/' + encodeURIComponent(meter.deviceId) + '/status'))?.temperature);
    } catch {}
    if (t === null) {
      if (!meter && saved.meter == null) return;
      const since = saved.noDataSince || now;
      let noDataSent = !!saved.noDataSent;
      if (!noDataSent && now - since >= 30 * 60000) {
        noDataSent = true;
        await logAct(env, 'robot', 'congelador sin datos desde las ' + madridTime(since));
        await notifySchedules(env, '🧊 Congelador sin datos', 'El termómetro del congelador no envía la temperatura desde las ' + madridTime(since) + '. Revisa el hub de SwitchBot y las pilas del termómetro.', 'freezer', { cat: 'freezer', tag: 'freezer-nodata' });
      }
      if (saved.noDataSince !== since || !!saved.noDataSent !== noDataSent) await env.AUDIT.put('freezer_watch', JSON.stringify({ ...saved, noDataSince: since, noDataSent }));
      return;
    }
    if (saved.noDataSent) {
      await logAct(env, 'robot', 'congelador: vuelven los datos');
      await notifySchedules(env, 'Congelador: datos recuperados', 'El termómetro del congelador vuelve a enviar la temperatura (' + t.toLocaleString('es-ES', { maximumFractionDigits: 1 }) + ' °C).', 'freezer', { cat: 'freezer', tag: 'freezer-nodata' });
    }
    const m = meter;
    const txt = t.toLocaleString('es-ES', { maximumFractionDigits: 1 }) + ' °C';
    let alarm = !!saved.alarm;
    if (!alarm && t > FREEZER_ALERT) {
      alarm = true;
      await logAct(env, 'robot', 'congelador a ' + txt + ': supera ' + FREEZER_ALERT + ' °C');
      await notifySchedules(env, '🧊 Congelador: temperatura alta', m.name + ' está a ' + txt + ' (límite ' + FREEZER_ALERT + ' °C). Revisa la puerta y la corriente.', 'freezer', { cat: 'freezer', urgency: 'high', tag: 'freezer-alarm', urgent: true });
    } else if (alarm && t <= FREEZER_OK) {
      alarm = false;
      await logAct(env, 'robot', 'congelador recuperado: ' + txt);
      await notifySchedules(env, 'Congelador: temperatura normal', m.name + ' vuelve a estar a ' + txt + '.', 'freezer', { cat: 'freezer', tag: 'freezer-alarm' });
    }
    if (!!saved.alarm !== alarm || saved.meter !== meter.deviceId || saved.noDataSince != null) await env.AUDIT.put('freezer_watch', JSON.stringify({ alarm, meter: meter.deviceId }));
  } catch {}
}

const CO2_ALERT = 1000, CO2_OK = 950;
// Un aviso por habitación hasta que baje de CO2_OK. Si Velux falla se espera una hora: cada inicio de
// sesión con contraseña manda un correo de seguridad de Velux.
async function watchCo2(env, date = new Date()) {
  if (!env.VELUX_USER || !env.VELUX_PASS || !env.AUDIT || typeof env.AUDIT.get !== 'function' || typeof env.AUDIT.put !== 'function') return;
  const now = date.getTime();
  if (madridMinute(date) % 5 !== 4) return;
  let saved;
  try {
    saved = JSON.parse(await env.AUDIT.get('co2_watch') || '{}');
    if (saved.failUntil > now && saved.failUntil - now <= 3600000) return;
    const high = { ...(saved.high || {}) };
    const homes = await veluxState(env);
    try { await trackOnline(env, 'velux', homes.flatMap(h => h.gateways.map(g => ({ id: g.id, name: 'Pasarela de Velux', online: g.online }))), now); } catch {}
    for (const home of homes) for (const room of home.rooms) {
      if (room.co2 == null) continue;
      const key = home.id + ':' + room.id;
      if (!high[key] && room.co2 > CO2_ALERT) {
        high[key] = true;
        await logAct(env, 'robot', 'CO₂ alto en ' + room.name + ': ' + room.co2 + ' ppm');
        await notifySchedules(env, '🌬️ CO₂ alto: ' + room.name, 'La habitación ' + room.name + ' tiene un CO₂ por encima de ' + CO2_ALERT + ' ppm (' + room.co2 + ' ppm), intenta ventilar.', 'velux', { cat: 'co2', tag: 'co2-' + room.id });
      } else if (high[key] && room.co2 < CO2_OK) delete high[key];
    }
    if (saved.failUntil || JSON.stringify(high) !== JSON.stringify(saved.high || {})) await env.AUDIT.put('co2_watch', JSON.stringify({ high }));
  } catch {
    try { await env.AUDIT.put('co2_watch', JSON.stringify({ high: saved?.high || {}, failUntil: now + 3600000 })); } catch {}
  }
}
const madridTime = (ts, sec) => new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}) }).format(new Date(ts));
const madridMinute = date => Number(madridNow(date).now.slice(3));
const auditOk = env => env.AUDIT && typeof env.AUDIT.get === 'function' && typeof env.AUDIT.put === 'function';
// ── Alarma: vigila la cerradura Tedee de la entrada dentro del horario de Admin › Alarma.
// alarm_cfg y alarm_mode los escribe la app; alarm_state solo el cron, para que no se pisen.
const ALARM_OPEN = [2, 3, 4, 7, 8];
const ALARM_OPEN_EVENTS = TEDEE_GROUPS.filter(g => g[1] === 'desbloqueada' || g[1] === 'resbalón recogido').flatMap(g => g[0]);
const ALARM_RING_MS = 30 * 60000;
const ALARM_NOTION_DOORS = ['Puerta Entrada', 'Despensa puerta terraza'];
const ALARM_HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ALARM_STATES = { 2: 'desbloqueada', 3: 'cierre parcial', 4: 'desbloqueándose', 7: 'resbalón recogido', 8: 'recogiendo el resbalón' };
// Index 0 is Monday.
function alarmDays(days) {
  return Array.from({ length: 7 }, (_, i) => {
    const d = Array.isArray(days) ? days[i] : null;
    const ok = !!d && ALARM_HM.test(d.start || '') && ALARM_HM.test(d.end || '') && d.start !== d.end;
    return { on: ok && d.on === true, start: ok ? d.start : '23:00', end: ok ? d.end : '07:00' };
  });
}
const hmMinutes = s => +s.slice(0, 2) * 60 + +s.slice(3);
// A period whose end is earlier than its start continues into the next day.
function alarmScheduled(days, date = new Date()) {
  const { now, dow } = madridNow(date), m = hmMinutes(now), today = (dow + 6) % 7;
  const t = days[today], y = days[(today + 6) % 7];
  if (t.on) { const s = hmMinutes(t.start), e = hmMinutes(t.end); if (s < e ? m >= s && m < e : m >= s) return true; }
  if (y.on) { const s = hmMinutes(y.start), e = hmMinutes(y.end); if (s > e && m < e) return true; }
  return false;
}
// Manual activation starts a shared 60 s exit countdown stored in alarm_mode.at; every phone shows the same one and a
// second «Activar» does not restart it. From the end of the countdown (or the start of a scheduled period) every
// opening counts, even if the cron only sees it later: Notion uses the door's own change time and the Tedee its history.
const ALARM_EXIT_MS = 60000;
const alarmArmsAt = mode => mode.mode === 'on' && Number.isFinite(mode.at) ? mode.at + ALARM_EXIT_MS : null;
const alarmArmed = (mode, days, date) => mode.mode === 'on' ? date.getTime() >= (alarmArmsAt(mode) ?? 0) : mode.mode !== 'off' && alarmScheduled(days, date);
const alarmPending = (mode, now = Date.now()) => (alarmArmsAt(mode) ?? 0) > now;
function alarmScheduleStart(days, date) {
  const { now, dow } = madridNow(date), m = hmMinutes(now), today = (dow + 6) % 7, t = days[today];
  const s = hmMinutes(t.on && (hmMinutes(t.start) < hmMinutes(t.end) ? m >= hmMinutes(t.start) && m < hmMinutes(t.end) : m >= hmMinutes(t.start)) ? t.start : days[(today + 6) % 7].start);
  return date.getTime() - ((m - s + 1440) % 1440) * 60000 - date.getTime() % 60000;
}
// The moment from which openings count.
const alarmSince = (mode, days, date, st) => alarmArmsAt(mode) ?? (mode.mode === 'on' ? st.armedAt ?? date.getTime() : alarmScheduleStart(days, date));
const alarmSounding = (st, mode, now = Date.now()) => !!(st.trig && mode.stopped !== st.trig.at && now - st.trig.at < ALARM_RING_MS);
async function alarmLoad(env) {
  const [c, m, s, n] = await Promise.all(['alarm_cfg', 'alarm_mode', 'alarm_state', 'alarm_notion'].map(k => env.AUDIT.get(k)));
  const st = JSON.parse(s || '{}');
  // The Notion door watch stores its trigger under its own key so the two crons never overwrite each other; the newest one wins.
  let nt = null; try { nt = JSON.parse(n || 'null'); } catch {}
  if (nt && Number.isFinite(nt.at) && typeof nt.lock === 'string' && (!st.trig || nt.at > st.trig.at)) st.trig = { at: nt.at, lock: nt.lock, what: String(nt.what || 'puerta abierta'), by: null, src: 'notion' };
  return { days: alarmDays(c ? JSON.parse(c).days : null), mode: JSON.parse(m || '{}'), st, modeRaw: m || '{}', raw: s || '{}' };
}
const alarmTitle = trig => '🚨 ALARMA: ' + (trig.src === 'notion' ? trig.lock : 'puerta de entrada');
function alarmText(trig) {
  return (trig.src === 'notion' ? 'Sensor ' : 'Tedee ') + trig.lock + ': ' + trig.what + (trig.by ? ' por ' + trig.by : '') + ' a las ' + madridTime(trig.at) + '. Abre Vallehouse para pararla.';
}
async function watchAlarm(env, date = new Date()) {
  if (!env.TEDEE_KEY || !auditOk(env)) return;
  try {
    let { days, mode, st, modeRaw, raw } = await alarmLoad(env);
    const save = async () => { const s = JSON.stringify(st); if (s !== raw) { await env.AUDIT.put('alarm_state', s); raw = s; } };
    // «Desactivar» dura hasta que termina la franja del horario en curso.
    if (mode.mode === 'off' && !alarmScheduled(days, date)) {
      const { stopped } = mode; mode = stopped ? { stopped } : {};
      if (JSON.stringify(mode) !== modeRaw) await env.AUDIT.put('alarm_mode', JSON.stringify(mode));
    }
    // A countdown ending within this run is waited for, so «Alarma activada» arrives on time instead of up to a minute late.
    const arms = alarmArmsAt(mode), window = Number(env.ALARM_WINDOW_MS ?? 50000), started = Date.now();
    if (arms && arms > date.getTime() && arms - date.getTime() <= window) {
      await new Promise(r => setTimeout(r, arms - Date.now()));
      date = new Date(Date.now());
      try { mode = JSON.parse(await env.AUDIT.get('alarm_mode') || '{}'); } catch {}
    }
    const armed = alarmArmed(mode, days, date), justArmed = armed && !st.armed;
    if (armed !== !!st.armed) {
      st.armed = armed; delete st.base;
      if (armed) st.armedAt = alarmSince(mode, days, date, st); else delete st.armedAt;
      await logAct(env, 'robot', armed ? 'alarma activada' : 'alarma desactivada');
    }
    if (alarmSounding(st, mode, date.getTime()) && date.getTime() - st.trig.at >= 10000) {
      await notifySchedules(env, alarmTitle(st.trig), alarmText(st.trig), 'alarm', { cat: 'alarm', urgent: true, urgency: 'high', tag: 'alarm', ttl: 120 });
    }
    // Notion doors only count from the moment the alarm starts watching, as the Tedee does.
    if (armed && !st.armedAt) st.armedAt = Date.now();
    if (!armed) return await save();
    const warn = [];
    if (justArmed && env.NOTION_EMAIL && env.NOTION_PASSWORD) {
      try {
        for (const s of (await notionState(env)).sensors || []) if (ALARM_NOTION_DOORS.includes(s.name) && s.door?.value === 'open' && !(Date.parse(s.door.at) >= st.armedAt)) warn.push(s.name + ' está abierta: la alarma saltará si se cierra y se vuelve a abrir.');
      } catch {}
    }
    let warned = !justArmed;
    // Measured from the start of the run, not after the countdown wait, so this run never overlaps the next minute's.
    const until = started + window, every = Number(env.ALARM_POLL_MS ?? 15000);
    for (;;) {
      let locks = null;
      try { locks = await tedeeLocks(env); } catch {}
      if (locks) {
        const base = st.base, next = {};
        for (const l of locks) {
          const cur = { s: l.state, c: l.changedAt, d: l.doorState };
          let prev = base?.[l.id];
          next[l.id] = cur;
          if (!base) {
            if (justArmed && l.state !== 6) warn.unshift('OJO: la llave de ' + l.name + ' no está echada. Si se abre la puerta con el picaporte, la cerradura no lo notará y solo lo detectará el sensor Notion de la puerta.');
            // A change after the alarm started watching but before this first check is judged from that moment.
            if (!(Date.parse(cur.c) > st.armedAt)) continue;
            prev = { s: 6, c: new Date(st.armedAt).toISOString(), d: cur.d };
          }
          if (!prev || (prev.s === cur.s && prev.c === cur.c && prev.d === cur.d)) continue;
          let what = null, by = null;
          if (ALARM_OPEN.includes(cur.s) && !ALARM_OPEN.includes(prev.s)) what = ALARM_STATES[cur.s];
          else if ([7, 8].includes(cur.s) && ![7, 8].includes(prev.s)) what = ALARM_STATES[cur.s];
          if (cur.d === 2 && prev.d !== 2) what = what || 'puerta abierta';
          // Between two checks the lock may open and lock again; its history still shows the opening.
          if (prev.c !== cur.c) {
            try {
              const since = Date.parse(prev.c) || Date.now() - 120000;
              const list = await tedeeRequest(env, '/deviceactivity?DeviceId=' + l.id + '&Elements=10');
              const hit = (Array.isArray(list) ? list : []).find(e => e.deviceId === l.id && ALARM_OPEN_EVENTS.includes(e.event) && Date.parse(e.date) > since - 2000);
              if (hit) { what = what || (TEDEE_GROUPS.find(([codes]) => codes.includes(hit.event))?.[1] ?? 'abierta'); by = tedeeActor(hit); }
            } catch {}
          }
          if (!what) continue;
          if (alarmSounding(st, mode)) continue;
          st.trig = { at: Date.now(), lock: l.name, what, by: by ? auditUser(by) : null };
          await save();
          await logAct(env, 'robot', '🚨 alarma: ' + alarmText(st.trig).replace(/ Abre Vallehouse.*$/, ''));
          await notifySchedules(env, alarmTitle(st.trig), alarmText(st.trig), 'alarm', { cat: 'alarm', urgent: true, urgency: 'high', tag: 'alarm', ttl: 120 });
        }
        st.base = next;
        await save();
      }
      if (!warned) {
        warned = true;
        await notifySchedules(env, '🛡️ Alarma activada', ['Vigilando desde las ' + madridTime(st.armedAt, true) + '.', ...warn].join('\n'), 'alarm', { cat: 'alarm', tag: 'alarm-armed' });
      }
      if (Date.now() + every >= until) break;
      await new Promise(r => setTimeout(r, every));
      try { mode = JSON.parse(await env.AUDIT.get('alarm_mode') || '{}'); } catch {}
      if (!alarmArmed(mode, days, date)) break;
    }
  } catch {}
}
function alarmReply(days, mode, st, now = Date.now()) {
  const arms = alarmArmsAt(mode);
  return { armed: alarmArmed(mode, days, new Date(now)), pending: alarmPending(mode, now), armsIn: arms && arms > now ? arms - now : 0, scheduled: alarmScheduled(days, new Date(now)), mode: mode.mode || 'auto', sounding: alarmSounding(st, mode, now), trig: st.trig || null, days };
}
const OFFLINE_MS = 30 * 60000;
// Lleva la cuenta de aparatos sin conexión de una fuente. Cada fuente usa su propia clave porque las tareas corren a la vez.
async function trackOnline(env, source, list, now = Date.now()) {
  const kvKey = 'online_' + source;
  const raw = await env.AUDIT.get(kvKey) || '{}', down = JSON.parse(raw);
  for (const d of list) {
    const k = String(d.id), cur = down[k];
    if (!d.online) {
      if (!cur) down[k] = { since: now, name: d.name };
      else if (!cur.notified && now - cur.since >= OFFLINE_MS) {
        cur.notified = true;
        await logAct(env, 'robot', d.name + ' sin conexión desde las ' + madridTime(cur.since));
        await notifySchedules(env, '📴 Sin conexión: ' + d.name, d.name + ' lleva más de ' + OFFLINE_MS / 60000 + ' minutos sin conexión (desde las ' + madridTime(cur.since) + ').', 'home', { cat: 'power', tag: 'offline-' + source + '-' + k });
      }
    } else if (cur) {
      delete down[k];
      if (cur.notified) {
        await logAct(env, 'robot', d.name + ' recupera la conexión');
        await notifySchedules(env, '✅ Conexión recuperada: ' + d.name, d.name + ' vuelve a tener conexión. Estuvo sin conexión desde las ' + madridTime(cur.since) + ' hasta las ' + madridTime(now) + '.', 'home', { cat: 'power', tag: 'offline-' + source + '-' + k });
      }
    }
  }
  if (JSON.stringify(down) !== raw) await env.AUDIT.put(kvKey, JSON.stringify(down));
}

const TEDEE_STATES = { 0: 'sin calibrar', 1: 'calibrando', 2: 'sin cerrar con llave', 3: 'cierre parcial', 4: 'abriendo', 5: 'cerrando', 7: 'resbalón recogido', 8: 'recogiendo resbalón', 9: 'estado desconocido', 18: 'actualizando' };
async function watchDoorNight(env, date = new Date()) {
  if (!env.TEDEE_KEY || !auditOk(env) || madridNow(date).now !== '23:30') return;
  try {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(date);
    if (await env.AUDIT.get('door_night') === day) return;
    await env.AUDIT.put('door_night', day);
    for (const lock of await tedeeLocks(env)) {
      if (!lock.connected || lock.state === 6) continue;
      const txt = TEDEE_STATES[lock.state] || 'sin cerrar con llave';
      await logAct(env, 'robot', 'a las 23:30 ' + lock.name + ' no estaba cerrada con llave (' + txt + ')');
      await notifySchedules(env, '🔓 Puerta sin cerrar con llave', lock.name + ' no está cerrada con llave (' + txt + '). Revisa la puerta.', 'tedee', { cat: 'door', tag: 'door-night' });
    }
  } catch {}
}

// Si la mayoría de los Shelly enchufados a la red se desconectan a la vez, probablemente se fue la luz (o internet).
async function watchPower(env, date = new Date()) {
  if (!env.SHELLY_HOST || !env.SHELLY_KEY || !auditOk(env) || madridMinute(date) % 5 !== 2) return;
  try {
    const now = date.getTime();
    const d = await shellyFetch(env, '/device/all_status', { form: { show_info: 'true', no_shared: 'true' } });
    if (!d?.data?.devices_status || typeof d.data.devices_status !== 'object') return;
    const mains = Object.values(d.data.devices_status).map(s => s && typeof s === 'object' ? shellyParse(s) : null).filter(x => x && x.switches.length && x.battery == null);
    if (mains.length < 2) return;
    const off = mains.filter(x => !x.online).length;
    const saved = JSON.parse(await env.AUDIT.get('power_watch') || '{}');
    if (off >= Math.max(2, Math.ceil(mains.length * 0.6))) {
      if (!saved.since) await env.AUDIT.put('power_watch', JSON.stringify({ since: now, off, total: mains.length }));
    } else if (saved.since) {
      await env.AUDIT.put('power_watch', '{}');
      const span = 'entre las ' + madridTime(saved.since) + ' y las ' + madridTime(now);
      await logAct(env, 'robot', 'posible corte de luz ' + span + ' (' + saved.off + ' de ' + saved.total + ' Shelly sin conexión)');
      await notifySchedules(env, '⚡ Posible corte de luz', 'Se desconectaron a la vez ' + saved.off + ' de ' + saved.total + ' aparatos Shelly ' + span + '. Pudo ser un corte de luz o de internet; ya han vuelto.', 'home', { cat: 'power', tag: 'power' });
    }
  } catch {}
}

async function watchOnline(env, date = new Date()) {
  if (!auditOk(env) || madridMinute(date) % 10 !== 4) return;
  const now = date.getTime();
  if (env.TEDEE_KEY) try { await trackOnline(env, 'tedee', (await tedeeLocks(env)).map(l => ({ id: l.id, name: 'Tedee ' + l.name, online: l.connected })), now); } catch {}
  if (env.HUE_CLIENT_ID && await mieleKV(env).get('hue_token')) {
    let online = true;
    try { online = (await hueState(env)).connected !== false; } catch { online = false; }
    try { await trackOnline(env, 'hue', [{ id: 'bridge', name: 'Puente de Hue', online }], now); } catch {}
  }
}

const COLD_ROOM = 15, COLD_OK = 16;
// Uponor se revisa aparte y fuera de los minutos con horario, para no abrir dos sesiones a la vez.
async function watchUponor(env, date = new Date()) {
  if (!env.UPONOR_ID || !env.UPONOR_PW || !auditOk(env) || madridMinute(date) % 10 !== 6) return;
  const now = date.getTime();
  let up;
  try {
    const { now: hm, dow } = madridNow(date);
    const sched = JSON.parse(await env.AUDIT.get('sched') || '[]');
    if (sched.some(s => (s.time === hm && startsOn(s, dow)) || (s.end === hm && endsOn(s, dow))) || await env.AUDIT.get('heat_fix')) return;
    let online = true;
    try { up = await uponorSession(env); } catch (e) { online = e.message === 'login'; }
    await trackOnline(env, 'uponor', [{ id: 'uponor', name: 'Calefacción Uponor', online }], now);
    if (!up) return;
    const bases = await roomBases(up);
    const v = await up.read(bases.flatMap(b => [b + 25, b + 29]));
    const coldRaw = await env.AUDIT.get('cold_watch') || '{}', saved = JSON.parse(coldRaw);
    for (const b of bases) {
      const t = Number(v[b + 25]), name = String(v[b + 29] || 'Sala').trim();
      if (!Number.isFinite(t) || t < -30 || t > 60) continue;
      if (!saved[b] && t < COLD_ROOM) {
        saved[b] = true;
        const txt = t.toLocaleString('es-ES', { maximumFractionDigits: 1 }) + ' °C';
        await logAct(env, 'robot', name + ' a ' + txt + ': por debajo de ' + COLD_ROOM + ' °C');
        await notifySchedules(env, '❄️ Habitación fría: ' + name, 'La habitación ' + name + ' está a ' + txt + ' (por debajo de ' + COLD_ROOM + ' °C). Revisa la calefacción.', 'heating', { cat: 'heatErr', tag: 'cold-' + b });
      } else if (saved[b] && t >= COLD_OK) delete saved[b];
    }
    if (JSON.stringify(saved) !== coldRaw) await env.AUDIT.put('cold_watch', JSON.stringify(saved));
  } catch {
  } finally { if (up) up.close(); }
}

// Estado 7 de Miele es «Fin del programa».
async function watchMiele(env, date = new Date()) {
  if (!env.MIELE_CLIENT_ID || !env.MIELE_CLIENT_SECRET || !auditOk(env) || madridMinute(date) % 5 !== 3) return;
  try {
    if (!await mieleKV(env).get('miele_token')) return;
    const devices = await mieleRequest(env, '/devices?language=es');
    if (!devices || typeof devices !== 'object' || Array.isArray(devices)) return;
    const mieleRaw = await env.AUDIT.get('miele_watch') || '{}', saved = JSON.parse(mieleRaw), next = {};
    for (const [id, raw] of Object.entries(devices)) {
      if (!raw || typeof raw !== 'object') continue;
      const d = mieleDevice(id, raw);
      if (!/placa|inducci|hob/i.test([d.type, d.name].filter(Boolean).join(' '))) next[id] = d.statusRaw;
      if (/placa|inducci|hob/i.test([d.type, d.name].filter(Boolean).join(' '))) {
        // Same rule as the app: 5 is in use; 1, 2, 7 and 148 are off. Any other state keeps the last one.
        const on = d.statusRaw === 5 ? true : [1, 2, 7, 148].includes(d.statusRaw) ? false : null;
        const was = saved['hob:' + id];
        if (on !== null && was !== undefined && on !== !!was) {
          const since = typeof was === 'number' ? ' (encendida desde las ' + madridTime(was) + ')' : '';
          await logAct(env, 'robot', 'placa ' + (on ? 'encendida' : 'apagada'));
          await notifySchedules(env, on ? '🔥 Placa encendida' : '✅ Placa apagada', on ? d.name + ' se ha encendido.' : d.name + ' se ha apagado' + since + '.', 'placa', { cat: 'hob', tag: 'hob-' + id });
        }
        next['hob:' + id] = on === null ? (was ?? false) : on ? (typeof was === 'number' ? was : Date.now()) : false;
        continue;
      }
      if (d.statusRaw === 7 && id in saved && saved[id] !== 7) {
        await logAct(env, 'robot', d.name + ': programa terminado' + (d.program ? ' (' + d.program + ')' : ''));
        await notifySchedules(env, '🧺 Miele: programa terminado', d.name + ' ha terminado' + (d.program ? ' el programa ' + d.program : '') + '.', 'miele', { cat: 'miele', tag: 'miele-end-' + id });
      }
    }
    if (JSON.stringify(next) !== mieleRaw) await env.AUDIT.put('miele_watch', JSON.stringify(next));
  } catch {}
}
const BATTERY_LOW = 20;
// Revisión diaria a las 10:00 (Madrid). Cada fuente se revisa por separado: si una falla, se conservan sus avisos anteriores.
async function watchBatteries(env, date = new Date()) {
  if (!env.AUDIT || typeof env.AUDIT.get !== 'function' || typeof env.AUDIT.put !== 'function') return;
  if (madridNow(date).now !== '10:00') return;
  try {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(date);
    const saved = JSON.parse(await env.AUDIT.get('battery_watch') || '{}');
    if (saved.day === day) return;
    await env.AUDIT.put('battery_watch', JSON.stringify({ ...saved, day }));
    const low = { ...(saved.low || {}) }, fresh = [];
    const pct = v => v == null ? null : typeof v === 'number' ? v : /^\d+(\.\d+)? %$/.test(String(v)) ? parseFloat(v) : null;
    const word = v => ['baja', 'muy baja', 'low', 'critical'].includes(String(v || '').toLowerCase());
    const sources = {
      tedee: async () => env.TEDEE_KEY ? (await tedeeLocks(env)).filter(l => !l.charging).map(l => ({ id: l.id, name: 'Tedee ' + l.name, level: l.battery })) : [],
      switchbot: async () => {
        if (!env.SWITCHBOT_TOKEN || !env.SWITCHBOT_SECRET) return [];
        const out = [];
        for (const m of (await switchbotMeters(env)).meters.filter(m => m.cloud)) {
          const st = await switchbotRequest(env, '/devices/' + encodeURIComponent(m.deviceId) + '/status');
          out.push({ id: m.deviceId, name: 'SwitchBot ' + m.name, level: num(st?.battery) });
        }
        return out;
      },
      shelly: async () => env.SHELLY_HOST && env.SHELLY_KEY ? (await shellyDevices(env)).filter(d => d.battery != null).map(d => ({ id: d.id, name: 'Shelly ' + d.name, level: d.battery })) : [],
      hue: async () => {
        const h = await hueState(env);
        return h.connected ? h.devices.filter(d => d.battery).map(d => ({ id: d.id, name: 'Hue ' + d.name, level: d.battery.level, state: d.battery.state })) : [];
      },
      velux: async () => {
        if (!env.VELUX_USER || !env.VELUX_PASS) return [];
        const out = [];
        for (const h of await veluxState(env)) {
          for (const r of h.rooms) if (r.sensor?.battery) out.push({ id: r.sensor.id, name: 'Velux sensor ' + r.name, level: pct(r.sensor.battery), state: r.sensor.battery });
          for (const s of h.switches) if (s.battery) out.push({ id: s.id, name: 'Velux ' + s.name, level: pct(s.battery), state: s.battery });
        }
        return out;
      }
    };
    for (const [src, read] of Object.entries(sources)) {
      let list;
      try { list = await read(); } catch { continue; }
      for (const k of Object.keys(low)) if (k.startsWith(src + ':')) delete low[k];
      for (const d of list) {
        const isLow = d.level != null ? d.level < BATTERY_LOW : word(d.state);
        if (!isLow) continue;
        const key = src + ':' + d.id, txt = d.level != null ? Math.round(d.level) + ' %' : 'baja';
        if (!saved.low?.[key]) fresh.push(d.name + ' (' + txt + ')');
        low[key] = true;
      }
    }
    await env.AUDIT.put('battery_watch', JSON.stringify({ day, low }));
    if (fresh.length) {
      await logAct(env, 'robot', 'batería baja: ' + fresh.join(', '));
      await notifySchedules(env, '🔋 Batería baja', (fresh.length === 1 ? 'Cambia o carga la batería de ' : 'Cambia o carga las baterías de: ') + fresh.join(', ') + '.', 'home', { cat: 'battery', tag: 'battery-low' });
    }
  } catch {}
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
// Names and room assignments in the Shelly app live in the cloud account, not device settings.
async function shellyCloudInfo(env, kv) {
  const cached = kv ? await kv.get('shelly_cloud_info') : null;
  if (cached) return JSON.parse(cached);
  const out = { names: {}, rooms: {} };
  let complete = false;
  try {
    const d = await shellyFetch(env, '/interface/device/list', { form: {} });
    const list = d && d.data && (d.data.devices || d.data);
    if (!list || typeof list !== 'object') throw new Error('Lista de Shelly no válida');
    const assigned = new Map();
    for (const v of Array.isArray(list) ? list : Object.values(list && typeof list === 'object' ? list : {})) {
      if (!v || typeof v !== 'object' || v.id == null) continue;
      const id = String(v.id).toLowerCase();
      if (typeof v.name === 'string' && v.name.trim()) out.names[id] = v.name.trim().slice(0, 60);
      if (v.room_id != null && String(v.room_id).trim() && Number(v.room_id) >= 0) assigned.set(id, String(v.room_id).trim());
    }
    if (assigned.size) {
      const r = await shellyFetch(env, '/interface/room/list', { form: {} });
      const rooms = r && r.data && (r.data.rooms || r.data);
      if (!rooms || typeof rooms !== 'object') throw new Error('Salas de Shelly no válidas');
      const names = new Map();
      for (const [key, room] of Object.entries(rooms)) {
        if (room && typeof room.name === 'string' && room.name.trim()) names.set(String(room.id ?? key), room.name.trim().slice(0, 80));
      }
      for (const [id, roomId] of assigned) if (names.has(roomId)) out.rooms[id] = { id: roomId, name: names.get(roomId) };
    }
    complete = true;
  } catch {}
  // Names and rooms rarely change; a long cache keeps the screen's refresh within the daily KV write limit.
  if (kv) try { await kv.put('shelly_cloud_info', JSON.stringify(out), { expirationTtl: complete ? 3600 : 600 }); } catch {}
  return out;
}
async function shellyDevices(env) {
  const d = await shellyFetch(env, '/device/all_status', { form: { show_info: 'true', no_shared: 'true' } });
  if (!d || d.isok !== true || !d.data || !d.data.devices_status || typeof d.data.devices_status !== 'object') throw new Error('Shelly: clave o servidor no válidos');
  const devs = Object.values(d.data.devices_status).map(s => s && typeof s === 'object' ? shellyParse(s) : null).filter(Boolean);
  const kv = env.AUDIT && typeof env.AUDIT.get === 'function' ? env.AUDIT : null;
  const cachedNames = kv ? await kv.get('shelly_names') || '{}' : '{}';
  const names = JSON.parse(cachedNames);
  const cloud = await shellyCloudInfo(env, kv);
  const missing = devs.map(x => x.id).filter(id => !(id in names) && !cloud.names[id.toLowerCase()]);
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
  for (const x of devs) {
    x.name = aliases[x.id] || cloud.names[x.id.toLowerCase()] || names[x.id] || x.code + ' ' + x.id.slice(-4);
    x.room = cloud.rooms[x.id.toLowerCase()] || null;
  }
  if (kv) {
    try { if (JSON.stringify(names) !== cachedNames) await kv.put('shelly_names', JSON.stringify(names), { expirationTtl: 86400 }); } catch {}
    const known = {};
    for (const x of devs) if (x.switches.length) known[x.id] = { name: x.name, sw: Object.fromEntries(x.switches.map(s => [s.ch, s.kind])) };
    try { if (JSON.stringify(known) !== await kv.get('shelly_known')) await kv.put('shelly_known', JSON.stringify(known)); } catch {}
  }
  return devs.sort((a, b) => a.name.localeCompare(b.name, 'es'));
}

const MIELE_AUTH = 'https://auth.domestic.miele-iot.com/partner/realms/mcs/protocol/openid-connect/';
const MIELE_CALLBACK = 'https://api.vallehouse.app/miele/callback';
const MIELE_APP = ORIGIN + '/vallehouse/?v=miele';
const MIELE_ACTIONS = [
  { key: 'start', field: 'processAction', value: 1, label: 'Iniciar programa' },
  { key: 'stop', field: 'processAction', value: 2, label: 'Detener programa' },
  { key: 'pause', field: 'processAction', value: 3, label: 'Pausar programa' },
  { key: 'superfreezeOn', field: 'processAction', value: 4, label: 'Activar supercongelación' },
  { key: 'superfreezeOff', field: 'processAction', value: 5, label: 'Quitar supercongelación' },
  { key: 'supercoolOn', field: 'processAction', value: 6, label: 'Activar superenfriamiento' },
  { key: 'supercoolOff', field: 'processAction', value: 7, label: 'Quitar superenfriamiento' },
  { key: 'powerOn', field: 'powerOn', value: true, label: 'Encender' },
  { key: 'powerOff', field: 'powerOff', value: true, label: 'Apagar' },
  { key: 'lightOn', field: 'light', value: 1, label: 'Encender luz' },
  { key: 'lightOff', field: 'light', value: 2, label: 'Apagar luz' },
  { key: 'ambientOn', field: 'ambientLight', value: 1, label: 'Encender luz ambiental' },
  { key: 'ambientOff', field: 'ambientLight', value: 2, label: 'Apagar luz ambiental' }
];
function mieleKV(env) {
  if (!env.AUDIT || typeof env.AUDIT.get !== 'function' || typeof env.AUDIT.delete !== 'function') throw new Error('Configura el KV AUDIT para conectar Miele');
  return env.AUDIT;
}
function mieleConfig(env) {
  if (!env.MIELE_CLIENT_ID || !env.MIELE_CLIENT_SECRET) throw new Error('Configura MIELE_CLIENT_ID y MIELE_CLIENT_SECRET como secretos de Cloudflare');
}
async function mieleTokenExchange(env, params, previous = {}) {
  mieleConfig(env);
  const r = await fetch(MIELE_AUTH + 'token', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.MIELE_CLIENT_ID, client_secret: env.MIELE_CLIENT_SECRET, ...params }).toString()
  });
  if (!r.ok) throw new Error('No se pudo autorizar Miele. Vuelve a conectar la cuenta.');
  const d = await r.json();
  if (typeof d.access_token !== 'string' || !d.access_token || !Number.isFinite(d.expires_in) || d.expires_in <= 0) throw new Error('Respuesta de autorización de Miele no válida');
  const token = { access_token: d.access_token, refresh_token: d.refresh_token || previous.refresh_token, expires_at: Date.now() + d.expires_in * 1000 };
  await mieleKV(env).put('miele_token', JSON.stringify(token));
  return token;
}
let mieleRefreshing = null;
async function mieleToken(env) {
  const saved = await mieleKV(env).get('miele_token');
  if (!saved) throw new Error('Conecta primero la cuenta de Miele con el usuario antonio');
  const token = JSON.parse(saved);
  if (token.expires_at > Date.now() + 60000) return token.access_token;
  if (!token.refresh_token) throw new Error('Vuelve a conectar la cuenta de Miele');
  if (!mieleRefreshing) mieleRefreshing = mieleTokenExchange(env, { grant_type: 'refresh_token', refresh_token: token.refresh_token }, token).finally(() => { mieleRefreshing = null; });
  return (await mieleRefreshing).access_token;
}
async function mieleRequest(env, path, body) {
  const token = await mieleToken(env);
  const r = await fetch('https://api.mcs3.miele.com/v1' + path, {
    method: body ? 'PUT' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Bearer ' + token, accept: 'application/json', 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (r.status === 401 || r.status === 403) throw new Error('Miele no permite el acceso. Vuelve a conectar y autoriza los aparatos.');
  if (r.status === 429) throw new Error('Miele limita las consultas. Espera antes de actualizar.');
  if (!r.ok) throw new Error('Miele no confirmó la petición (' + r.status + '). Comprueba el aparato antes de repetir una orden.');
  if (r.status === 204) return null;
  if ((r.headers.get('content-type') || '').startsWith('image/')) {
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (bytes.length > 8 * 1024 * 1024) throw new Error('La imagen de Miele es demasiado grande');
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return { image: 'data:' + r.headers.get('content-type').split(';')[0] + ';base64,' + btoa(binary) };
  }
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}
const MIELE_MODES = { 0: 'Modo normal', 1: 'Modo sabbat' };
const MIELE_COLORS = { white: 'Blanco', brown: 'Marrón', red: 'Rojo', yellow: 'Amarillo', green: 'Verde', blue: 'Azul', purple: 'Morado', pink: 'Rosa', orange: 'Naranja', lightblue: 'Azul claro', turquoise: 'Turquesa', ice: 'Hielo' };
function mieleAllowed(available) {
  return MIELE_ACTIONS.filter(a => a.value === true ? available?.[a.field] === true : Array.isArray(available?.[a.field]) && available[a.field].includes(a.value));
}
async function mielePrograms(env, id, available) {
  const progs = await mieleRequest(env, '/devices/' + encodeURIComponent(id) + '/programs');
  return (Array.isArray(progs) ? progs : []).filter(p => p && Number.isInteger(p.programId) && available.programId.includes(p.programId)).map(p => {
    const name = typeof p.program === 'string' ? p.program : p.program?.value_localized;
    const out = { id: p.programId, name: typeof name === 'string' && name ? name.slice(0, 60) : 'Programa ' + p.programId };
    const params = p.parameters || {};
    if (params.temperature && Number.isFinite(params.temperature.min) && Number.isFinite(params.temperature.max)) {
      out.temperature = { min: params.temperature.min, max: params.temperature.max, step: Number.isFinite(params.temperature.step) && params.temperature.step > 0 ? params.temperature.step : 1, mandatory: params.temperature.mandatory === true };
    }
    const minutes = a => Array.isArray(a) && a.length === 2 && a.every(Number.isInteger) && a[0] >= 0 && a[1] >= 0 && a[1] < 60 ? a[0] * 60 + a[1] : null;
    if (params.duration && minutes(params.duration.min) !== null && minutes(params.duration.max) !== null) {
      out.duration = { min: minutes(params.duration.min), max: minutes(params.duration.max), mandatory: params.duration.mandatory === true };
    }
    return out;
  });
}
function mieleDevice(id, d) {
  const ident = d.ident || {}, state = d.state || {};
  const text = v => typeof v === 'string' ? v.slice(0, 100) : '';
  const minutesOf = a => Array.isArray(a) && a.length === 2 && a.every(Number.isInteger) && a[0] >= 0 && a[1] >= 0 && a[1] < 60 ? a[0] * 60 + a[1] : null;
  const remaining = minutesOf(state.remainingTime), elapsed = minutesOf(state.elapsedTime), start = minutesOf(state.startTime);
  const extras = [];
  for (const f of ['spinningSpeed', 'dryingStep', 'ventilationStep']) { const v = text(state[f]?.value_localized); if (v) extras.push(v); }
  if (Number.isInteger(state.batteryLevel)) extras.push('Batería ' + state.batteryLevel + '%');
  const plates = (Array.isArray(state.plateSteps) ? state.plateSteps : []).map(p => text(p?.value_localized) || (Number.isInteger(p?.value_raw) && p.value_raw > 0 ? String(p.value_raw) : '')).filter(Boolean);
  if (plates.length) extras.push('Zonas: ' + plates.slice(0, 6).join(' · '));
  const eco = state.ecoFeedback;
  if (eco && (num(eco.waterForecast) !== null || num(eco.energyForecast) !== null)) extras.push('Previsión:' + (num(eco.waterForecast) !== null ? ' agua ' + Math.round(num(eco.waterForecast) * 100) + '%' : '') + (num(eco.energyForecast) !== null ? ' energía ' + Math.round(num(eco.energyForecast) * 100) + '%' : ''));
  if (state.light?.value_raw === 1) extras.push('Luz encendida');
  if (state.ambientLight?.value_raw === 1) extras.push('Luz ambiente encendida');
  const ptype = text(state.programType?.value_localized);
  if (ptype) extras.push(ptype);
  return {
    id, name: text(ident.deviceName) || text(ident.type?.value_localized) || 'Aparato Miele',
    type: text(ident.type?.value_localized), model: text(ident.deviceIdentLabel?.techType),
    status: text(state.status?.value_localized) || 'Sin estado disponible',
    statusRaw: Number.isInteger(state.status?.value_raw) ? state.status.value_raw : null,
    program: text(state.ProgramID?.value_localized), phase: text(state.programPhase?.value_localized),
    remaining: remaining > 0 ? remaining : null, elapsed: elapsed > 0 ? elapsed : null, startIn: start > 0 ? start : null, extras,
    failure: state.signalFailure === true, info: state.signalInfo === true, door: state.signalDoor === true,
    ...(state.remoteEnable && typeof state.remoteEnable === 'object' ? { remote: { full: state.remoteEnable.fullRemoteControl === true, smartGrid: state.remoteEnable.smartGrid === true, mobileStart: state.remoteEnable.mobileStart === true } } : {}),
    temperatures: (Array.isArray(state.temperature) ? state.temperature : []).filter(t => t && t.value_raw !== -32768 && num(t.value_localized) !== null).map(t => ({ value: t.value_localized, unit: text(t.unit) })),
    targets: (Array.isArray(state.targetTemperature) ? state.targetTemperature : []).filter(t => t && t.value_raw !== -32768 && num(t.value_localized) !== null).map(t => ({ zone: Number.isInteger(t.zone) ? t.zone : null, value: t.value_localized, unit: text(t.unit) }))
  };
}
const waRp = env => env.WEBAUTHN_RP || 'antoniovallegutierrez.github.io';
const waOrigin = env => env.WEBAUTHN_ORIGIN || 'https://antoniovallegutierrez.github.io';
const waKey = (kind, id) => 'webauthn:' + kind + ':' + id;
function cborRead(b, off = 0) {
  const head = b[off++], major = head >> 5, info = head & 31;
  const len = () => {
    if (info < 24) return info;
    if (info === 24) return b[off++];
    if (info === 25) { const v = (b[off] << 8) | b[off + 1]; off += 2; return v; }
    if (info === 26) { const v = ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0; off += 4; return v; }
    throw new Error('CBOR no admitido');
  };
  if (major === 0) return { v: len(), off };
  if (major === 1) return { v: -1 - len(), off };
  if (major === 2 || major === 3) { const n = len(); const raw = b.slice(off, off + n); off += n; return { v: major === 2 ? raw : new TextDecoder().decode(raw), off }; }
  if (major === 4) { const n = len(), v = []; for (let i = 0; i < n; i++) { const r = cborRead(b, off); v.push(r.v); off = r.off; } return { v, off }; }
  if (major === 5) { const n = len(), v = {}; for (let i = 0; i < n; i++) { const k = cborRead(b, off); off = k.off; const r = cborRead(b, off); off = r.off; v[k.v] = r.v; } return { v, off }; }
  if (major === 7 && info >= 20 && info <= 23) return { v: [false, true, null, undefined][info - 20], off };
  throw new Error('CBOR no admitido');
}
async function waAuthDataChecks(auth, rpId) {
  if (!(auth instanceof Uint8Array) || auth.length < 37) throw new Error('datos del autenticador no válidos');
  const rpHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rpId)));
  for (let i = 0; i < 32; i++) if (auth[i] !== rpHash[i]) throw new Error('dominio no coincide');
  if (!(auth[32] & 1)) throw new Error('falta la presencia del usuario');
  if (!(auth[32] & 4)) throw new Error('falta la verificación del usuario');
}
async function waRegisterKey(attestationB64, rpId) {
  const att = cborRead(pushDecode(String(attestationB64 || ''))).v;
  const auth = att.authData;
  if (!(auth instanceof Uint8Array) || auth.length < 55) throw new Error('attestación no válida');
  await waAuthDataChecks(auth, rpId);
  if (!(auth[32] & 0x40)) throw new Error('falta la llave de la credencial');
  const credLen = (auth[53] << 8) | auth[54];
  const credIdBytes = auth.slice(55, 55 + credLen);
  if (!credIdBytes.length || credIdBytes.length > 1023 || auth.length < 55 + credLen + 10) throw new Error('credencial no válida');
  const cose = cborRead(auth, 55 + credLen).v;
  if (cose['3'] !== -7 || cose['-1'] !== 1) throw new Error('tipo de llave no admitido');
  const x = cose['-2'], y = cose['-3'];
  if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array)) throw new Error('llave pública no válida');
  return { credId: pushEncode(credIdBytes), jwk: { kty: 'EC', crv: 'P-256', x: pushEncode(x), y: pushEncode(y) } };
}
function waClientData(clientDataB64, type, challenge, origin) {
  let cd;
  try { cd = JSON.parse(new TextDecoder().decode(pushDecode(String(clientDataB64 || '')))); } catch { throw new Error('datos de cliente no válidos'); }
  if (cd.type !== type) throw new Error('ceremonia no válida');
  if (cd.challenge !== challenge) throw new Error('el reto no coincide');
  if (cd.origin !== origin) throw new Error('origen no permitido');
}
function waDerToRaw(sigB64) {
  const b = pushDecode(String(sigB64 || ''));
  if (b.length < 8 || b[0] !== 0x30) throw new Error('firma no válida');
  let off = 2 + (b[1] & 0x80 ? (b[1] & 0x7f) : 0);
  const int = () => {
    if (b[off] !== 0x02) throw new Error('firma no válida');
    const n = b[off + 1];
    let v = b.slice(off + 2, off + 2 + n);
    off += 2 + n;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    if (v.length > 32) throw new Error('firma no válida');
    const out = new Uint8Array(32); out.set(v, 32 - v.length);
    return out;
  };
  const r = int(), s = int();
  const raw = new Uint8Array(64); raw.set(r); raw.set(s, 32);
  return raw;
}
async function mieleOAuth(req, env) {
  const url = new URL(req.url), state = url.searchParams.get('state') || '';
  const clearCookie = 'vh_miele_oauth=; Path=/miele/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
  const fail = (motivo = '') => new Response('No se pudo conectar Miele' + (motivo ? ' (' + motivo + ')' : '') + '. Vuelve a la app e inicia de nuevo la conexión.', {
    status: 400, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': clearCookie }
  });
  if (req.method !== 'GET' || !/^[a-f0-9-]{72}$/.test(state)) return fail();
  const kv = mieleKV(env), saved = await kv.get('miele_oauth:' + state);
  if (!saved) return fail();
  const record = JSON.parse(saved);
  if (record.user !== 'antonio' || !users(env).antonio || record.signature !== await sign(env, 'antonio') || Date.now() - record.created > 600000) return fail();
  if (url.pathname === '/miele/authorize') {
    const target = new URL(MIELE_AUTH + 'auth');
    const challenge = pushEncode(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(record.verifier)));
    target.search = new URLSearchParams({ client_id: env.MIELE_CLIENT_ID, response_type: 'code', redirect_uri: MIELE_CALLBACK, state, scope: 'openid mcs_thirdparty_read mcs_thirdparty_write', code_challenge: challenge, code_challenge_method: 'S256' });
    return new Response(null, { status: 303, headers: { location: target.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': 'vh_miele_oauth=' + state + '; Path=/miele/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=600' } });
  }
  await kv.delete('miele_oauth:' + state);
  if (url.searchParams.has('error') || !url.searchParams.get('code')) return fail();
  try {
    await mieleTokenExchange(env, { grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: MIELE_CALLBACK, code_verifier: record.verifier });
    await logAct(env, 'antonio', 'conectó la cuenta de Miele');
    return new Response(null, { status: 303, headers: { location: MIELE_APP, 'set-cookie': clearCookie, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  } catch (e) { return fail('token: ' + (e && e.message ? e.message : e)); }
}

// ---- Google Home (Home MCP, prueba de solo lectura) ----
const GOOGLE_CALLBACK = 'https://api.vallehouse.app/google/callback';
const GOOGLE_APP = ORIGIN + '/vallehouse/?v=google';
const GOOGLE_MCP = 'https://home.googleapis.com/mcp';
const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/home.platform.v2';
function googleConfig(env) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new Error('Faltan GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET en Cloudflare');
}
async function googleToken(env, params) {
  googleConfig(env);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...params }).toString()
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || typeof d.access_token !== 'string' || !d.access_token || !Number.isFinite(d.expires_in)) throw new Error('Google no dio acceso (' + r.status + (typeof d.error === 'string' ? ', ' + d.error : '') + '). Vuelve a conectar Google Home.');
  const kv = mieleKV(env), old = JSON.parse(await kv.get('google_token') || 'null');
  // Google solo envía refresh_token en la primera autorización; al renovar hay que conservar el anterior.
  const refresh = typeof d.refresh_token === 'string' ? d.refresh_token : (old && old.refresh_token) || null;
  await kv.put('google_token', JSON.stringify({ access_token: d.access_token, refresh_token: refresh, expires_at: Date.now() + d.expires_in * 1000 }));
  return d.access_token;
}
async function googleAccess(env) {
  const saved = JSON.parse(await mieleKV(env).get('google_token') || 'null');
  if (!saved) throw new Error('Google Home no está conectado');
  if (saved.expires_at > Date.now() + 60000) return saved.access_token;
  if (!saved.refresh_token) throw new Error('Vuelve a conectar Google Home');
  return googleToken(env, { grant_type: 'refresh_token', refresh_token: saved.refresh_token });
}
async function googleOAuth(req, env) {
  const url = new URL(req.url), state = url.searchParams.get('state') || '';
  const fail = (motivo = '') => new Response('No se pudo conectar Google Home' + (motivo ? ' (' + motivo + ')' : '') + '. Vuelve a la app e inicia de nuevo la conexión.', {
    status: 400, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }
  });
  if (req.method !== 'GET' || !/^[a-f0-9-]{72}$/.test(state)) return fail();
  const kv = mieleKV(env), saved = await kv.get('google_oauth:' + state);
  if (!saved) return fail();
  const record = JSON.parse(saved);
  if (record.user !== 'antonio' || !users(env).antonio || record.signature !== await sign(env, 'antonio') || Date.now() - record.created > 600000) return fail();
  if (url.pathname === '/google/authorize') {
    googleConfig(env);
    const target = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    const challenge = pushEncode(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(record.verifier)));
    target.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, response_type: 'code', redirect_uri: GOOGLE_CALLBACK, state, scope: GOOGLE_SCOPE, access_type: 'offline', prompt: 'consent', code_challenge: challenge, code_challenge_method: 'S256' });
    return new Response(null, { status: 303, headers: { location: target.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }
  await kv.delete('google_oauth:' + state);
  if (url.searchParams.has('error') || !url.searchParams.get('code')) return fail(url.searchParams.get('error') || '');
  try {
    await googleToken(env, { grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: GOOGLE_CALLBACK, code_verifier: record.verifier });
    await logAct(env, 'antonio', 'conectó la cuenta de Google Home');
    return new Response(null, { status: 303, headers: { location: GOOGLE_APP, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  } catch (e) { return fail(e && e.message ? e.message : String(e)); }
}
async function googleMcp(env, session, id, method, params) {
  const headers = { authorization: 'Bearer ' + await googleAccess(env), 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (session.id) headers['mcp-session-id'] = session.id;
  if (session.version) headers['mcp-protocol-version'] = session.version;
  const body = id == null ? { jsonrpc: '2.0', method, ...(params ? { params } : {}) } : { jsonrpc: '2.0', id, method, params: params || {} };
  const r = await fetch(GOOGLE_MCP, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30000), headers, body: JSON.stringify(body) });
  const sid = r.headers.get('mcp-session-id');
  if (sid) session.id = sid;
  const text = await r.text();
  if (id == null) return null;
  if (!r.ok) throw new Error('Google Home respondió ' + r.status + ': ' + text.slice(0, 300));
  let msg = null;
  if ((r.headers.get('content-type') || '').includes('text/event-stream')) {
    for (const line of text.split('\n')) if (line.startsWith('data:')) { try { const m = JSON.parse(line.slice(5)); if (m && m.id === id) msg = m; } catch {} }
  } else { try { msg = JSON.parse(text); } catch {} }
  if (!msg) throw new Error('Respuesta de Google Home no válida');
  if (msg.error) throw new Error('Google Home: ' + (msg.error.message || msg.error.code));
  return msg.result;
}
function mcpJson(res) {
  if (res && res.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent;
  const t = ((res && res.content) || []).filter(c => c && c.type === 'text').map(c => c.text).join('');
  try { const d = JSON.parse(t); if (d && typeof d === 'object') return d; } catch {}
  return { raw: t };
}
async function googleCall(env, session, id, name, args) {
  const res = await googleMcp(env, session, id, 'tools/call', { name, arguments: args });
  const d = mcpJson(res);
  if ((res && res.isError) || d.raw !== undefined) throw new Error('Google Home (' + name + '): ' + String(d.raw !== undefined ? d.raw : JSON.stringify(d)).slice(0, 300));
  return d;
}
async function googleHome(env) {
  const session = {};
  const init = await googleMcp(env, session, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vallehouse', version: '1' } });
  if (init && typeof init.protocolVersion === 'string') session.version = init.protocolVersion;
  await googleMcp(env, session, null, 'notifications/initialized');
  let id = 2, token = '';
  const resources = [];
  for (let page = 0; page < 10; page++) {
    const d = await googleCall(env, session, id++, 'list_home_resources', token ? { pageToken: token } : {});
    if (Array.isArray(d.resources)) resources.push(...d.resources);
    token = typeof d.nextPageToken === 'string' ? d.nextPageToken : '';
    if (!token) break;
  }
  const st = await googleCall(env, session, id++, 'list_home_states', { showSynonyms: true });
  return { connected: true, checkedAt: new Date().toISOString(), resources, states: Array.isArray(st.states) ? st.states : [] };
}
// ---- Philips Hue (nube oficial) ----
const HUE_AUTH = 'https://api.meethue.com/oauth2/';
const HUE_API = 'https://api.meethue.com/route';
const HUE_CALLBACK = 'https://api.vallehouse.app/hue/callback';
const HUE_APP = 'https://antoniovallegutierrez.github.io/vallehouse/?v=lights';
function hueConfig(env) {
  if (!env.HUE_CLIENT_ID || !env.HUE_CLIENT_SECRET || !env.HUE_APP_ID) throw new Error('Faltan los secretos de Hue en Cloudflare');
}
async function hueTokenExchange(env, params, refresh = false) {
  hueConfig(env);
  const target = new URL(HUE_AUTH + 'token');
  target.search = new URLSearchParams(refresh ? { grant_type: 'refresh_token' } : params);
  const r = await fetch(target, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Basic ' + btoa(env.HUE_CLIENT_ID + ':' + env.HUE_CLIENT_SECRET), ...(refresh ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    ...(refresh ? { body: new URLSearchParams({ refresh_token: params.refresh_token }).toString() } : {})
  });
  if (!r.ok) throw new Error('No se pudo autorizar Hue (' + r.status + '). Vuelve a conectar la cuenta.');
  const d = await r.json();
  if (typeof d.access_token !== 'string' || !d.access_token || !Number.isFinite(d.expires_in) || d.expires_in <= 0) throw new Error('Hue no devolvió un token válido');
  const token = { access_token: d.access_token, refresh_token: typeof d.refresh_token === 'string' ? d.refresh_token : null, expires_at: Date.now() + d.expires_in * 1000 };
  await mieleKV(env).put('hue_token', JSON.stringify(token));
  return token;
}
let hueRefreshing = null;
async function hueAccess(env) {
  const saved = JSON.parse(await mieleKV(env).get('hue_token') || 'null');
  if (saved && typeof saved.access_token === 'string' && saved.expires_at > Date.now() + 60000) return saved.access_token;
  if (saved && typeof saved.refresh_token === 'string') {
    if (!hueRefreshing) hueRefreshing = hueTokenExchange(env, { refresh_token: saved.refresh_token }, true).finally(() => { hueRefreshing = null; });
    return (await hueRefreshing).access_token;
  }
  throw new Error('La cuenta de Hue no está conectada');
}
async function hueRequest(env, method, path, body) {
  const r = await fetch(HUE_API + path, {
    method, redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Bearer ' + await hueAccess(env), accept: 'application/json', ...(path.startsWith('/clip/v2/') ? { 'hue-application-key': await hueUser(env) } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (r.status === 401 || r.status === 403) throw new Error('Hue no permite el acceso. Vuelve a conectar la cuenta.');
  if (r.status === 429) throw new Error('Hue limita las peticiones. Espera un momento.');
  if (!r.ok) throw new Error('Hue no confirmó la orden (' + r.status + ')');
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (Array.isArray(data?.errors) && data.errors.length) throw new Error(data.errors.map(e => typeof e?.description === 'string' ? e.description : 'Hue rechazó la operación').join('; ').slice(0, 400));
  return data;
}
async function hueUser(env) {
  const kv = mieleKV(env), saved = JSON.parse(await kv.get('hue_user') || 'null');
  if (saved && typeof saved.username === 'string' && saved.username) return saved.username;
  const token = await hueAccess(env);
  const put = await fetch(HUE_API + '/api/0/config', { method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ linkbutton: true }) });
  if (!put.ok) throw new Error('Hue no permitió activar el enlace con el puente (' + put.status + ')');
  const r = await fetch(HUE_API + '/api', { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ devicetype: 'vallehouse#nube' }) });
  if (!r.ok) throw new Error('Hue no creó el acceso al puente (' + r.status + ')');
  const d = await r.json();
  const username = Array.isArray(d) && d[0] && d[0].success && typeof d[0].success.username === 'string' ? d[0].success.username : '';
  if (!username) throw new Error('Hue no devolvió el usuario del puente');
  await kv.put('hue_user', JSON.stringify({ username }));
  return username;
}
async function hueOAuth(req, env) {
  const url = new URL(req.url), state = url.searchParams.get('state') || '';
  const fail = (motivo = '') => new Response('No se pudo conectar Philips Hue' + (motivo ? ' (' + motivo + ')' : '') + '. Vuelve a la app e inténtalo de nuevo.', {
    status: 400, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }
  });
  if (req.method !== 'GET' || !/^[a-f0-9-]{72}$/.test(state)) return fail();
  const kv = mieleKV(env), saved = await kv.get('hue_oauth:' + state);
  if (!saved) return fail();
  const record = JSON.parse(saved);
  if (record.user !== 'antonio' || !users(env).antonio || record.signature !== await sign(env, 'antonio') || Date.now() - record.created > 600000) return fail();
  if (url.pathname === '/hue/authorize') {
    const target = new URL(HUE_AUTH + 'auth');
    target.search = new URLSearchParams({ clientid: env.HUE_CLIENT_ID, appid: env.HUE_APP_ID, deviceid: 'vallehouse', devicename: "Valle's House", state, response_type: 'code' });
    return new Response(null, { status: 303, headers: { location: target.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }
  await kv.delete('hue_oauth:' + state);
  if (url.searchParams.has('error') || !url.searchParams.get('code')) return fail();
  try {
    await hueTokenExchange(env, { grant_type: 'authorization_code', code: url.searchParams.get('code') });
    await hueUser(env);
    await logAct(env, 'antonio', 'conectó la cuenta de Philips Hue');
    return new Response(null, { status: 303, headers: { location: HUE_APP, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  } catch (e) { return fail(e && e.message ? e.message : String(e)); }
}
const hueTxt = (v, n = 60) => typeof v === 'string' ? v.slice(0, n) : '';
const hueNames = v => Array.isArray(v) ? v.filter(e => typeof e === 'string' && /^[a-z_]{2,30}$/.test(e)).slice(0, 24) : [];
function hueLightInfo(l, ctx = {}) {
  const owner = typeof l.owner?.rid === 'string' ? l.owner.rid : '';
  const dev = ctx.devices ? ctx.devices[owner] : null;
  return {
    id: hueTxt(l.id, 64), owner,
    name: hueTxt(l.metadata?.name) || (dev && dev.name) || 'Luz',
    archetype: hueTxt(l.metadata?.archetype, 40) || (dev ? dev.archetype : ''),
    product: dev ? dev.product : '',
    reachable: ctx.reach && owner in ctx.reach ? ctx.reach[owner] : null,
    on: l.on?.on === true,
    brightness: l.dimming && Number.isFinite(l.dimming.brightness) ? Math.round(l.dimming.brightness) : null,
    minBrightness: Number.isFinite(l.dimming?.min_dim_level) ? Math.max(1, Math.round(l.dimming.min_dim_level)) : 1,
    color: l.color?.xy && Number.isFinite(l.color.xy.x) && Number.isFinite(l.color.xy.y) ? { x: l.color.xy.x, y: l.color.xy.y } : null,
    ct: l.color_temperature ? {
      mirek: l.color_temperature.mirek_valid === true && Number.isFinite(l.color_temperature.mirek) ? l.color_temperature.mirek : null,
      min: Number.isFinite(l.color_temperature.mirek_schema?.mirek_minimum) ? l.color_temperature.mirek_schema.mirek_minimum : 153,
      max: Number.isFinite(l.color_temperature.mirek_schema?.mirek_maximum) ? l.color_temperature.mirek_schema.mirek_maximum : 500
    } : null,
    effects: hueNames(l.effects?.effect_values).filter(e => e !== 'no_effect'),
    effect: typeof l.effects?.status === 'string' && l.effects.status !== 'no_effect' ? l.effects.status.slice(0, 20) : null,
    timedEffects: hueNames(l.timed_effects?.effect_values).filter(e => e !== 'no_effect'),
    timedEffect: typeof l.timed_effects?.status === 'string' && l.timed_effects.status !== 'no_effect' ? l.timed_effects.status.slice(0, 20) : null,
    dynamics: l.dynamics ? { speed: Number.isFinite(l.dynamics.speed) ? l.dynamics.speed : null, status: hueTxt(l.dynamics.status, 20) } : null,
    gradient: l.gradient ? { points: Array.isArray(l.gradient.points) ? l.gradient.points.length : 0, max: Number.isFinite(l.gradient.points_capable) ? l.gradient.points_capable : 0, modes: hueNames(l.gradient.mode_values), colors: (Array.isArray(l.gradient.points) ? l.gradient.points : []).map(p => p?.color?.xy).filter(xy => xy && Number.isFinite(xy.x) && Number.isFinite(xy.y)) } : null,
    effectsV2: hueNames(l.effects_v2?.action?.effect_values),
    powerup: hueTxt(l.powerup?.preset, 20) || null,
    mode: hueTxt(l.mode, 20)
  };
}
async function hueState(env) {
  let configured = true;
  try { hueConfig(env); } catch { configured = false; }
  if (!configured || !await mieleKV(env).get('hue_token')) return { configured, connected: false, checkedAt: new Date().toISOString() };
  // One request returns every resource of the bridge, so the cloud is queried once instead of a dozen times.
  const all = await hueRequest(env, 'GET', '/clip/v2/resource');
  const by = {};
  for (const r of all?.data || []) if (r && typeof r.type === 'string' && typeof r.id === 'string') (by[r.type] = by[r.type] || []).push(r);
  const list = t => by[t] || [];
  const devices = {};
  for (const d of list('device')) devices[d.id] = { name: hueTxt(d.metadata?.name), product: hueTxt(d.product_data?.product_name, 40), archetype: hueTxt(d.metadata?.archetype, 40) };
  const reach = {};
  for (const z of list('zigbee_connectivity')) if (typeof z.owner?.rid === 'string') reach[z.owner.rid] = z.status === 'connected';
  const battery = {};
  for (const p of list('device_power')) if (typeof p.owner?.rid === 'string') battery[p.owner.rid] = { level: Number.isFinite(p.power_state?.battery_level) ? p.power_state.battery_level : null, state: hueTxt(p.power_state?.battery_state, 20) };
  const lightList = list('light').map(l => hueLightInfo(l, { devices, reach })).filter(l => l.id).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  const lightsOfDevice = {};
  for (const l of lightList) if (l.owner) (lightsOfDevice[l.owner] = lightsOfDevice[l.owner] || []).push(l.id);
  const glMap = {};
  for (const g of list('grouped_light')) glMap[g.id] = {
    on: g.on?.on === true,
    brightness: g.dimming && Number.isFinite(g.dimming.brightness) ? Math.round(g.dimming.brightness) : null,
    effects: hueNames(g.effects?.effect_values).filter(e => e !== 'no_effect')
  };
  const asGroup = (r, kind) => {
    const svc = (Array.isArray(r.services) ? r.services : []).find(s => s && s.rtype === 'grouped_light' && typeof s.rid === 'string');
    const ids = [];
    for (const c of Array.isArray(r.children) ? r.children : []) {
      if (c?.rtype === 'light' && typeof c.rid === 'string') ids.push(c.rid);
      else if (c?.rtype === 'device' && typeof c.rid === 'string' && lightsOfDevice[c.rid]) ids.push(...lightsOfDevice[c.rid]);
    }
    const gl = svc ? glMap[svc.rid] : null;
    return {
      id: r.id, kind, name: hueTxt(r.metadata?.name) || (kind === 'zone' ? 'Zona' : 'Habitación'),
      archetype: hueTxt(r.metadata?.archetype, 40), grouped: svc ? svc.rid : null,
      on: gl ? gl.on : null, brightness: gl ? gl.brightness : null, effects: gl ? gl.effects : [],
      lights: [...new Set(ids)]
    };
  };
  const roomList = [...list('room').map(r => asGroup(r, 'room')), ...list('zone').map(r => asGroup(r, 'zone'))].filter(r => r.id);
  const home = list('bridge_home')[0];
  const homeGrouped = home ? (Array.isArray(home.services) ? home.services : []).find(s => s && s.rtype === 'grouped_light' && typeof s.rid === 'string') : null;
  const sceneList = list('scene').map(s => ({
    id: s.id, name: hueTxt(s.metadata?.name) || 'Escena',
    group: typeof s.group?.rid === 'string' ? s.group.rid : '',
    active: hueTxt(s.status?.active, 20) === 'inactive' ? null : hueTxt(s.status?.active, 20) || null,
    speed: Number.isFinite(s.speed) ? s.speed : null,
    autoDynamic: s.auto_dynamic === true,
    dynamic: Array.isArray(s.palette?.color) && s.palette.color.length > 1
  })).filter(s => s.group);
  const smartList = list('smart_scene').map(s => ({
    id: s.id, name: hueTxt(s.metadata?.name) || 'Escena natural',
    group: typeof s.group?.rid === 'string' ? s.group.rid : '',
    active: s.state === 'active'
  })).filter(s => s.group);
  const sensorName = o => (typeof o?.rid === 'string' && devices[o.rid] ? devices[o.rid].name : '') || 'Sensor';
  const sensorBattery = o => (typeof o?.rid === 'string' ? battery[o.rid] : null) || null;
  const sensorList = [];
  for (const m of list('motion')) sensorList.push({ id: m.id, kind: 'motion', name: sensorName(m.owner), enabled: m.enabled === true, battery: sensorBattery(m.owner), value: m.motion?.motion_report?.motion === true || m.motion?.motion === true });
  for (const t of list('temperature')) sensorList.push({ id: t.id, kind: 'temperature', name: sensorName(t.owner), enabled: t.enabled === true, battery: sensorBattery(t.owner), value: Number.isFinite(t.temperature?.temperature_report?.temperature) ? t.temperature.temperature_report.temperature : (Number.isFinite(t.temperature?.temperature) ? t.temperature.temperature : null) });
  for (const l of list('light_level')) sensorList.push({ id: l.id, kind: 'light_level', name: sensorName(l.owner), enabled: l.enabled === true, battery: sensorBattery(l.owner), value: Number.isFinite(l.light?.light_level_report?.light_level) ? l.light.light_level_report.light_level : (Number.isFinite(l.light?.light_level) ? l.light.light_level : null) });
  for (const c of list('contact')) sensorList.push({ id: c.id, kind: 'contact', name: sensorName(c.owner), enabled: c.enabled === true, battery: sensorBattery(c.owner), value: hueTxt(c.contact_report?.state, 20) === 'contact' });
  for (const t of list('tamper')) sensorList.push({ id: t.id, kind: 'tamper', name: sensorName(t.owner), enabled: true, battery: sensorBattery(t.owner), value: Array.isArray(t.tamper_reports) && t.tamper_reports.some(r => hueTxt(r?.state, 20) === 'tampered') });
  const autoList = list('behavior_instance').map(b => ({
    id: b.id, name: hueTxt(b.metadata?.name) || 'Automatización',
    enabled: b.enabled === true, status: hueTxt(b.status, 20)
  }));
  const deviceList = Object.entries(devices).map(([id, d]) => ({ id, name: d.name || d.product || 'Aparato', product: d.product, reachable: id in reach ? reach[id] : null, battery: battery[id] || null }))
    .filter(d => lightsOfDevice[d.id] || d.battery || d.id in reach).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  return {
    configured, connected: true, checkedAt: new Date().toISOString(),
    all: homeGrouped ? homeGrouped.rid : null,
    allState: homeGrouped ? glMap[homeGrouped.rid] || null : null,
    rooms: roomList, lights: lightList, scenes: sceneList, smartScenes: smartList,
    sensors: sensorList, automations: autoList, devices: deviceList, resourceTypes: Object.keys(by).sort()
  };
}
const HUE_SIGNALS = ['no_signal', 'on_off', 'on_off_color', 'alternating'];
const HUE_POWERUP = ['safety', 'powerfail', 'last_on_state', 'custom'];
function hueChange(body, kind) {
  const change = {};
  const num = v => Math.round(Number(v));
  const bad = m => { throw new Error(m); };
  if (typeof body.on === 'boolean') change.on = { on: body.on };
  if (body.brightness !== undefined) {
    const b = num(body.brightness);
    if (!Number.isFinite(b) || b < 1 || b > 100) bad('el brillo va de 1 a 100');
    change.dimming = { brightness: b };
  }
  if (body.brightnessDelta !== undefined) {
    const d = num(body.brightnessDelta);
    if (!Number.isFinite(d) || d === 0 || Math.abs(d) > 100) bad('el cambio de brillo va de -100 a 100');
    change.dimming_delta = { action: d > 0 ? 'up' : 'down', brightness_delta: Math.abs(d) };
  }
  if (body.mirek !== undefined) {
    const m = num(body.mirek);
    if (!Number.isFinite(m) || m < 100 || m > 1000) bad('tono de blanco no válido');
    change.color_temperature = { mirek: m };
  }
  if (body.mirekDelta !== undefined) {
    const d = num(body.mirekDelta);
    if (!Number.isFinite(d) || d === 0 || Math.abs(d) > 900) bad('cambio de blanco no válido');
    change.color_temperature_delta = { action: d > 0 ? 'up' : 'down', mirek_delta: Math.abs(d) };
  }
  if (body.hex !== undefined) change.color = { xy: hueHexXy(body.hex) };
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 60) bad('nombre no válido');
    change.metadata = { name: body.name.trim() };
  }
  if (body.gradient !== undefined) {
    if (kind !== 'light' || !body.gradient || !Array.isArray(body.gradient.colors) || !body.gradient.colors.length || body.gradient.colors.length > 15) bad('el degradado necesita entre 1 y 15 colores');
    change.gradient = { points: body.gradient.colors.map(hex => ({ color: { xy: hueHexXy(hex) } })) };
    if (body.gradient.mode !== undefined) {
      if (!['interpolated_palette', 'interpolated_palette_mirrored', 'random_pixelated'].includes(body.gradient.mode)) bad('modo de degradado no válido');
      change.gradient.mode = body.gradient.mode;
    }
  }
  if (body.effectV2 !== undefined) {
    const e = body.effectV2;
    if (kind !== 'light' || !e || typeof e.effect !== 'string' || !/^[a-z_]{2,30}$/.test(e.effect)) bad('efecto avanzado no válido');
    const parameters = {};
    if (e.hex !== undefined) parameters.color = { xy: hueHexXy(e.hex) };
    if (e.mirek !== undefined) {
      if (!Number.isInteger(e.mirek) || e.mirek < 100 || e.mirek > 1000) bad('blanco del efecto no válido');
      parameters.color_temperature = { mirek: e.mirek };
    }
    if (e.speed !== undefined) {
      if (!Number.isFinite(e.speed) || e.speed < 0 || e.speed > 1) bad('velocidad del efecto no válida');
      parameters.speed = e.speed;
    }
    change.effects_v2 = { action: { effect: e.effect, ...(Object.keys(parameters).length ? { parameters } : {}) } };
  }
  if (body.effect !== undefined) {
    if (typeof body.effect !== 'string' || !/^(no_effect|none|[a-z_]{2,30})$/.test(body.effect)) bad('efecto no válido');
    change.effects = { effect: body.effect === 'none' ? 'no_effect' : body.effect };
  }
  if (body.timedEffect !== undefined) {
    if (typeof body.timedEffect !== 'string' || !/^(no_effect|none|[a-z_]{2,30})$/.test(body.timedEffect)) bad('efecto con duración no válido');
    const effect = body.timedEffect === 'none' ? 'no_effect' : body.timedEffect;
    change.timed_effects = { effect };
    if (body.duration !== undefined) {
      const d = num(body.duration);
      if (!Number.isFinite(d) || d < 1000 || d > 21600000) bad('la duración del efecto va de 1 segundo a 6 horas');
      change.timed_effects.duration = d;
    }
  }
  if (body.dynamics !== undefined) {
    const d = body.dynamics || {};
    const dyn = {};
    if (d.duration !== undefined) {
      const v = num(d.duration);
      if (!Number.isFinite(v) || v < 0 || v > 6000000) bad('la transición va de 0 a 100 minutos');
      dyn.duration = v;
    }
    if (d.speed !== undefined) {
      const v = Number(d.speed);
      if (!Number.isFinite(v) || v < 0 || v > 1) bad('la velocidad va de 0 a 1');
      dyn.speed = v;
    }
    if (Object.keys(dyn).length) change.dynamics = dyn;
  }
  if (body.alert === true) change.alert = { action: 'breathe' };
  if (body.signal !== undefined) {
    if (typeof body.signal !== 'string' || !HUE_SIGNALS.includes(body.signal)) bad('señal no válida');
    const d = body.signalDuration === undefined ? 10000 : num(body.signalDuration);
    if (!Number.isFinite(d) || d < 1000 || d > 65534000) bad('la duración de la señal va de 1 segundo a 18 horas');
    change.signaling = { signal: body.signal, duration: d };
  }
  if (body.powerup !== undefined && kind === 'light') {
    if (typeof body.powerup !== 'string' || !HUE_POWERUP.includes(body.powerup)) bad('comportamiento al encender no válido');
    change.powerup = { preset: body.powerup };
  }
  return change;
}
function hueHexXy(hex) {
  if (typeof hex !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(hex)) throw new Error('Color no válido');
  const lin = v => { v /= 255; return v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92; };
  const r = lin(parseInt(hex.slice(1, 3), 16)), g = lin(parseInt(hex.slice(3, 5), 16)), b = lin(parseInt(hex.slice(5, 7), 16));
  const X = r * 0.664511 + g * 0.154324 + b * 0.162028;
  const Y = r * 0.283881 + g * 0.668433 + b * 0.047685;
  const Z = r * 0.000088 + g * 0.07231 + b * 0.986039;
  const sum = X + Y + Z;
  if (sum <= 0) return { x: 0.3127, y: 0.329 };
  return { x: Math.round((X / sum) * 10000) / 10000, y: Math.round((Y / sum) * 10000) / 10000 };
}
const hueLabel = v => typeof v === 'string' && v.trim() ? v.replace(/[\r\n]+/g, ' ').slice(0, 120) : '';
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
async function sendPush(env, record, payload, opts = {}) {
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
    headers: { Authorization: 'vapid t=' + input + '.' + sig + ', k=' + record.publicKey, TTL: String(opts.ttl || 300), Urgency: opts.urgency || 'normal', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' },
    body: await pushEncrypt(record.subscription, payload)
  });
  if (r.status === 404 || r.status === 410) {
    await pushKV(env).delete(await pushId(record.subscription.endpoint));
    throw new Error('Suscripción caducada: vuelve a activar las notificaciones');
  }
  if (!r.ok) throw new Error('Servicio de notificaciones: error ' + r.status);
}
// Categorías de Admin › Notificaciones. Sin preferencias guardadas, cada usuario las recibe todas.
const NOTIFY_CATS = [
  ['alarm', '🚨 Alarma'], ['ring', '🔔 Llaman al telefonillo'], ['door', '🔓 Puerta sin cerrar con llave'],
  ['portalSched', 'Horarios del telefonillo'], ['heatSched', 'Horarios de calefacción'], ['heatErr', '⚠️ Errores de calefacción y habitación fría'],
  ['freezer', '🧊 Congelador'], ['hob', '🔥 Placa encendida y apagada'], ['miele', '🧺 Miele: programa terminado'],
  ['co2', '🌬️ CO₂ alto'], ['power', '⚡ Corte de luz y aparatos sin conexión'], ['battery', '🔋 Batería baja'],
  ['notion', '🚪 Puertas de los sensores Notion']
];
const NOTIFY_REQUIRED = ['alarm', 'ring'];
function notifyOff(raw, env) {
  const out = {}, ids = NOTIFY_CATS.map(c => c[0]);
  for (const u of Object.keys(users(env))) out[u] = [...new Set((Array.isArray(raw?.[u]) ? raw[u] : []).filter(c => ids.includes(c)))];
  return out;
}
// Returns how many phones received it. opts.cat skips users who unticked it; opts.only sends to one user.
async function notifySchedules(env, title, body, view, opts = {}) {
  let sent = 0;
  try {
    const kv = pushKV(env); let cursor;
    let off = {};
    if (opts.cat) try { off = JSON.parse(await kv.get('notify_prefs') || '{}'); } catch {}
    do {
      const page = await kv.list({ prefix: 'push_sub:', ...(cursor ? { cursor } : {}) });
      for (const item of page.keys) {
        const saved = await kv.get(item.name);
        if (!saved) continue;
        try {
          const record = JSON.parse(saved);
          if (!users(env)[record.user] || record.signature !== await sign(env, record.user)) { await kv.delete(item.name); continue; }
          if (opts.only && record.user !== opts.only) continue;
          if (opts.cat && Array.isArray(off[record.user]) && off[record.user].includes(opts.cat)) continue;
          await sendPush(env, record, { title, body: String(body).slice(0, 600), view, tag: opts.tag || view + '-' + Math.floor(Date.now() / 60000), urgent: !!opts.urgent }, opts);
          sent++;
        } catch (e) { await logAct(env, 'robot', 'error notificación: ' + e.message); }
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
  } catch (e) { await logAct(env, 'robot', 'error notificaciones: ' + e.message); }
  return sent;
}

const SESSION_MS = 30 * 864e5, STEP_MS = 30 * 60e3;
const waChallenge = () => pushEncode(crypto.getRandomValues(new Uint8Array(32)));
// The password from USERS is part of every signature, so changing it in Cloudflare ends that user's sessions everywhere.
async function tokenSig(env, user, body) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(env.NUKI_TOKEN + env.UPONOR_PW), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return pushEncode(new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(body + ':' + users(env)[user]))));
}
// Session token: user.expiry.credentialId.signature. Removing that device's key ends the session at once.
async function newSession(env, user, credId) {
  const body = user + '.' + (Date.now() + SESSION_MS) + '.' + credId;
  return body + '.' + await tokenSig(env, user, 'session:' + body);
}
async function sessionReply(env, user, credId) {
  return { token: await newSession(env, user, credId), user, uponor: { id: env.UPONOR_ID, pw: env.UPONOR_PW }, ...await newStep(env, user) };
}
async function newStep(env, user) {
  const exp = Date.now() + STEP_MS, body = user + '.' + exp;
  return { step: body + '.' + await tokenSig(env, user, 'step:' + body), exp };
}
async function stepOk(req, env, user) {
  const p = (req.headers.get('x-step') || '').split('.');
  if (p.length !== 3 || p[0] !== user || !users(env)[user] || !(+p[1] > Date.now())) return false;
  return p[2] === await tokenSig(env, user, 'step:' + p[0] + '.' + p[1]);
}
// Los retos de entrada y de confirmación van firmados y caducan en 5 minutos, sin guardarse en KV:
// /webauthn/login/start no exige sesión y cada escritura cuenta para el límite diario del plan gratuito.
const WA_CHALLENGE_MS = 300000;
async function waMac(env, text) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET || env.NUKI_TOKEN + env.UPONOR_PW), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return pushEncode(new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(text))));
}
async function waSignedChallenge(env, mode, user = '') {
  const rand = pushEncode(crypto.getRandomValues(new Uint8Array(16))), exp = Date.now() + WA_CHALLENGE_MS;
  const mac = await waMac(env, 'wa:' + mode + ':' + user + ':' + rand + ':' + exp);
  return pushEncode(new TextEncoder().encode(rand + '.' + exp + '.' + mac));
}
async function waCheckSigned(env, challenge, mode, user = '') {
  let parts = [];
  try { parts = new TextDecoder().decode(pushDecode(challenge)).split('.'); } catch {}
  const [rand, exp, mac] = parts;
  const left = Number(exp) - Date.now();
  if (parts.length !== 3 || !/^\d{13}$/.test(exp) || !(left > 0 && left <= WA_CHALLENGE_MS)) return false;
  return mac === await waMac(env, 'wa:' + mode + ':' + user + ':' + rand + ':' + exp);
}
async function waTakeChallenge(env, kv, clientDataB64, mode, user) {
  let challenge;
  try { challenge = JSON.parse(new TextDecoder().decode(pushDecode(String(clientDataB64 || '')))).challenge; } catch {}
  if (mode !== 'reg') {
    if (typeof challenge !== 'string' || challenge.length > 300 || !await waCheckSigned(env, challenge, mode, mode === 'step' ? user || '' : '')) throw new Error('reto caducado; inténtalo de nuevo');
    return { challenge, ...(mode === 'step' ? { user } : {}) };
  }
  const st = challenge && typeof challenge === 'string' && challenge.length < 200 ? JSON.parse(await kv.get(waKey('ch', challenge)) || 'null') : null;
  if (!st || st.mode !== mode) throw new Error('reto caducado; inténtalo de nuevo');
  await kv.delete(waKey('ch', challenge));
  return { ...st, challenge };
}
async function waVerifyAssertion(env, kv, body, mode, expectUser) {
  const id = String(body.id || '');
  if (!id || id.length > 1500) throw new Error('credencial no válida');
  const cred = JSON.parse(await kv.get(waKey('cred', id)) || 'null');
  if (!cred || !users(env)[cred.user]) throw new Error('no activado');
  if (expectUser && cred.user !== expectUser) throw new Error('esta llave es de otro usuario');
  if (body.userHandle && new TextDecoder().decode(pushDecode(String(body.userHandle))) !== cred.user) throw new Error('usuario no coincide');
  const st = await waTakeChallenge(env, kv, body.clientDataJSON, mode, expectUser);
  if (st.user && st.user !== cred.user) throw new Error('usuario no coincide');
  waClientData(body.clientDataJSON, 'webauthn.get', st.challenge, waOrigin(env));
  const auth = pushDecode(String(body.authenticatorData || ''));
  await waAuthDataChecks(auth, waRp(env));
  const signed = new Uint8Array(auth.length + 32);
  signed.set(auth);
  signed.set(new Uint8Array(await crypto.subtle.digest('SHA-256', pushDecode(String(body.clientDataJSON || '')))), auth.length);
  const key = await crypto.subtle.importKey('jwk', cred.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, waDerToRaw(body.signature), signed)) throw new Error('verificación fallida');
  // Only informative, so a full KV quota must never block Face ID.
  try { await kv.put(waKey('cred', id), JSON.stringify({ ...cred, lastUsed: new Date().toISOString() })); } catch {}
  return { user: cred.user, id };
}

async function check(req, env) {
  const p = (req.headers.get('authorization') || '').replace(/^Bearer /, '').split('.');
  if (p.length !== 4) return null;
  const [u, exp, credId, sig] = p;
  if (!users(env)[u] || !(+exp > Date.now())) return null;
  if (sig !== await tokenSig(env, u, 'session:' + p.slice(0, 3).join('.'))) return null;
  const cred = JSON.parse(await mieleKV(env).get(waKey('cred', credId)) || 'null');
  return cred && cred.user === u ? u : null;
}

const VELUX = 'https://app.velux-active.com';
// Velux has no official third-party API; these are the public client credentials embedded in the VELUX ACTIVE app, as used by Home Assistant.
const VELUX_CLIENT = { client_id: '5931426da127d981e76bdd3f', client_secret: '6ae2d89d15e767ae5c56b456b452d319' };
async function veluxToken(env, force) {
  const kv = mieleKV(env);
  const t = JSON.parse(await kv.get('velux_token') || 'null');
  if (!force && t && t.exp - 60000 > Date.now()) return t.access;
  const grant = async body => {
    const r = await fetch(VELUX + '/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...body, ...VELUX_CLIENT }) });
    return r.ok ? r.json().catch(() => null) : null;
  };
  // Every password login makes Velux email a security alert, so the refresh token is tried first.
  let d = t?.refresh ? await grant({ grant_type: 'refresh_token', refresh_token: t.refresh }) : null;
  if (!d?.access_token) d = await grant({ grant_type: 'password', username: env.VELUX_USER, password: env.VELUX_PASS, user_prefix: 'velux', app_version: VELUX_APP.app_version });
  if (!d?.access_token) throw new Error('Velux no acepta el usuario o la contraseña');
  await kv.put('velux_token', JSON.stringify({ access: d.access_token, refresh: d.refresh_token, exp: Date.now() + (d.expires_in || 10800) * 1000 }));
  return d.access_token;
}
async function veluxCall(env, path, body, form) {
  for (let i = 0; i < 2; i++) {
    const token = await veluxToken(env, i > 0);
    const r = await fetch(VELUX + path, form
      ? { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ access_token: token, ...body }) }
      : { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
    if ((r.status === 401 || r.status === 403) && i === 0) continue;
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error) throw new Error('Velux: ' + (d.error?.message || d.error || r.status));
    return d;
  }
}
const VELUX_APP = { app_type: 'app_velux', app_version: '791304000' };
const vxId = v => { const s = String(v || ''); return /^[\w:.-]{1,64}$/.test(s) ? s : ''; };
async function veluxState(env) {
  const homes = (await veluxCall(env, '/api/homesdata', {}, true)).body?.homes || [];
  const out = [];
  const num = v => v == null || v === '' || !Number.isFinite(+v) ? null : +v;
  // Some accounts report temperature in tenths of a degree.
  const temp = v => num(v) == null ? null : num(v) > 60 ? num(v) / 10 : num(v);
  for (const h of homes) {
    const st = (await veluxCall(env, '/syncapi/v1/homestatus', { home_id: h.id })).body?.home || {};
    const meta = Object.fromEntries((h.modules || []).map(m => [m.id, m]));
    const mods = (st.modules || []).map(m => ({ ...(meta[m.id] || {}), ...m, name: meta[m.id]?.name || m.name, room_id: meta[m.id]?.room_id || m.room_id, bridge: m.bridge || meta[m.id]?.bridge }));
    const status = Object.fromEntries((st.rooms || []).map(r => [r.id, r]));
    const battery = m => m.battery_percent != null ? num(m.battery_percent) + ' %' : ({ full: 'llena', high: 'alta', medium: 'media', low: 'baja', very_low: 'muy baja' })[m.battery_state] || null;
    out.push({
      id: h.id, name: h.name || 'Casa', timezone: h.timezone || 'Europe/Madrid',
      gateways: mods.filter(m => m.type === 'NXG').map(m => ({ id: m.id, name: m.name || 'Pasarela', online: m.reachable !== false, raining: m.is_raining ?? m.rain ?? null, locked: m.locked ?? null, wifi: num(m.wifi_strength) })),
      rooms: (h.rooms || []).map(r => {
        const s = status[r.id] || {}, sensor = mods.find(m => m.type === 'NXS' && m.room_id === r.id);
        return { id: r.id, name: r.name || 'Habitación', temperature: temp(s.temperature), humidity: num(s.humidity), co2: num(s.co2), lux: num(s.lux), airQuality: num(s.air_quality),
          sensor: sensor ? { id: sensor.id, bridge: sensor.bridge, battery: battery(sensor), online: sensor.reachable !== false } : null };
      }),
      covers: mods.filter(m => m.type === 'NXO').map(m => ({
        id: m.id, bridge: m.bridge, name: m.name || 'Persiana', roomId: m.room_id || null, kind: m.velux_type || 'shutter',
        position: num(m.current_position), target: num(m.target_position), online: m.reachable !== false,
        silent: typeof m.silent === 'boolean' ? m.silent : null
      })),
      switches: mods.filter(m => m.type === 'NXD').map(m => ({ id: m.id, name: m.name || 'Interruptor de salida', battery: battery(m) }))
    });
  }
  return out;
}
// Shutter positions follow pyatmo (/api/setstate); other commands follow the VELUX app's sync API. Velux reports rejections inside a 200 "ok" body.
async function veluxSet(env, home, tz, modules, legacyFirst) {
  const sync = ['/syncapi/v1/setstate', { ...VELUX_APP, home: { id: home, timezone: tz, modules } }];
  const tries = legacyFirst ? [['/api/setstate', { home: { id: home, modules } }], sync] : [sync];
  let last;
  for (const [p, body] of tries) {
    try {
      const d = await veluxCall(env, p, body);
      const errs = d?.body?.errors;
      if (Array.isArray(errs) && errs.length) throw new Error('Velux rechazó la orden (' + errs.map(e => e.code + (e.id ? ' ' + e.id : '')).join(', ') + ')');
      if (d?.status && d.status !== 'ok') throw new Error('Velux respondió ' + d.status);
      return;
    } catch (e) { last = e; }
  }
  throw last;
}
// Notion (legacy API): polling only reads (GET); the single write is the manual door recalibration from Admin.
const NOTION_API = 'https://api.getnotion.com/api';
const NOTION_SENSORS = [{ name: 'Congelador', hw: '0x70b3d53da0092263' }, { name: 'Despensa puerta terraza', hw: '0x70b3d53da00942f9' }, { name: 'Puerta Entrada', hw: '0x70b3d53da0094309' }];
let notionToken = null, notionBlockedUntil = 0, notionPauseUntil = 0, notionCache = null;
let notionSensors = null, notionSensorsAt = 0, notionEtag = null, notionListeners = null, notionBridge = null;
const NOTION_BRIDGE = { id: 255699, hw: '0x70b3d53daf037fe2' };
const notionDate = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
// Short text values only; objects, empty strings and false count as no value.
const notionVal = v => v === true ? 'sí' : (typeof v === 'string' || typeof v === 'number') && String(v).trim() !== '' ? String(v).trim().slice(0, 40) : null;
const NOTION_TIMEOUT = 8000, NOTION_SIGNIN_GAP = 600e3, NOTION_BAD_LOGIN_MS = 6 * 3600e3;
let notionSignInAt = 0;
const notionCount = ctr => { if (ctr) ctr.n++; };
const notionTag = s => 'notion-' + [...String(s)].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261).toString(36);
// Protecting the Notion account comes first. The app and the door watch run in separate instances, so every limit
// below is shared through KV; when KV cannot record a sign-in, no sign-in happens at all.
async function notionPausedUntil(kv) {
  let until = notionPauseUntil;
  try { const p = JSON.parse(await kv.get('notion_pause') || 'null'); if (p && p.until > until) until = p.until; } catch {}
  return until;
}
async function notionBackoff(kv, r) {
  // Retry-After is honoured; otherwise each 429 within the hour waits four times longer: 30 s, 2 min, 8 min, then 30 min.
  let prev = null;
  try { prev = JSON.parse(await kv.get('notion_pause') || 'null'); } catch {}
  const n = prev && Date.now() - prev.at < 3600e3 ? prev.n + 1 : 1;
  const raw = r?.headers?.get('retry-after') || '', secs = Number(raw), date = Date.parse(raw);
  const asked = Number.isFinite(secs) && secs > 0 ? secs * 1000 : Number.isFinite(date) ? date - Date.now() : 0;
  const wait = Math.min(Math.max(asked, Math.min(30e3 * 4 ** (n - 1), 1800e3)), NOTION_BAD_LOGIN_MS);
  notionPauseUntil = Date.now() + wait;
  try { await kv.put('notion_pause', JSON.stringify({ until: notionPauseUntil, at: Date.now(), n }), { expirationTtl: Math.ceil(wait / 1000) + 3600 }); } catch {}
  return new Error('Notion pide esperar; se reintentará a las ' + notionClock(notionPauseUntil));
}
async function notionSignIn(env, kv, ctr) {
  if (!env.NOTION_EMAIL || !env.NOTION_PASSWORD) throw new Error('Faltan NOTION_EMAIL y NOTION_PASSWORD en Cloudflare');
  if (Date.now() < notionBlockedUntil || await kv.get('notion_block')) throw new Error('Notion rechazó el usuario o la contraseña; no se reintenta en 6 horas para no bloquear la cuenta');
  if (Date.now() < await notionPausedUntil(kv)) throw new Error('Notion pide esperar');
  const last = Math.max(notionSignInAt, Number(await kv.get('notion_signin_at')) || 0);
  if (Date.now() - last < NOTION_SIGNIN_GAP) throw new Error('Notion: se entró hace poco; se reintentará en unos minutos');
  // If KV cannot record this attempt, the next run would not know about it and could sign in every minute.
  try { await kv.put('notion_signin_at', String(Date.now()), { expirationTtl: 900 }); }
  catch { throw new Error('Notion: no se puede registrar el acceso; no se entra para proteger la cuenta'); }
  notionSignInAt = Date.now();
  notionCount(ctr);
  let r;
  try { r = await fetch(NOTION_API + '/users/sign_in', { method: 'POST', signal: AbortSignal.timeout(NOTION_TIMEOUT), headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ sessions: { email: env.NOTION_EMAIL, password: env.NOTION_PASSWORD } }) }); }
  catch { notionPauseUntil = Date.now() + 30e3; throw new Error('Notion no responde'); }
  if (r.status === 429) throw await notionBackoff(kv, r);
  if (r.status === 401 || r.status === 403 || r.status === 422) {
    notionBlockedUntil = Date.now() + NOTION_BAD_LOGIN_MS;
    try { await kv.put('notion_block', '1', { expirationTtl: NOTION_BAD_LOGIN_MS / 1000 }); } catch {}
    throw new Error('Notion rechazó el usuario o la contraseña; no se reintenta en 6 horas para no bloquear la cuenta');
  }
  if (!r.ok) { notionPauseUntil = Date.now() + 30e3; throw new Error('Notion ' + r.status); }
  const t = (await r.json().catch(() => null))?.session?.authentication_token;
  if (typeof t !== 'string' || !t) throw new Error('Notion no devolvió una sesión');
  notionToken = t;
  try { await kv.put('notion_token', t); } catch {}
  return t;
}
async function notionFetch(env, kv, path, extra = {}, init = {}, ctr) {
  const { allow404, soft, ...opts } = init; init = opts;
  if (Date.now() < await notionPausedUntil(kv)) throw new Error('Notion pide esperar; se reintentará en unos minutos');
  let token = notionToken || await kv.get('notion_token') || await notionSignIn(env, kv, ctr);
  for (let i = 0; i < 2; i++) {
    notionCount(ctr);
    let r;
    try { r = await fetch(NOTION_API + path, { ...init, signal: AbortSignal.timeout(NOTION_TIMEOUT), headers: { authorization: 'Token token=' + token, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}), ...extra } }); }
    catch { notionPauseUntil = Date.now() + 30e3; throw new Error('Notion no responde'); }
    if (r.status === 401 && i === 0) {
      notionToken = null;
      // The app and the door watch run separately; reuse a token the other one just renewed instead of signing in again.
      const saved = await kv.get('notion_token');
      token = saved && saved !== token ? (notionToken = saved) : await notionSignIn(env, kv, ctr);
      continue;
    }
    if (r.status === 429) throw await notionBackoff(kv, r);
    // A listener without history answers 404; that is an empty list, not an outage, so no pause.
    // Secondary reads (bridge, history) return their error to the caller instead of pausing everything else.
    if (r.status !== 304 && !r.ok && (soft || (r.status === 404 && allow404))) return r;
    // Any other error also slows down, so an outage at Notion is not met with a request every 5 seconds.
    if (r.status !== 304 && !r.ok) { notionPauseUntil = Date.now() + 30e3; throw new Error('Notion ' + r.status); }
    return r;
  }
  throw new Error('Notion 401');
}
function notionMap() {
  const txt = v => v == null || v === '' ? null : String(v).slice(0, 80);
  const date = v => Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
  return NOTION_SENSORS.map(def => {
    const s = notionSensors.find(x => x && x.hardware_id === def.hw);
    if (!s || !s.uuid) return { name: def.name, found: false };
    const own = notionListeners.filter(l => l && l.sensor_id === s.uuid);
    const by = id => own.find(l => l.definition_id === id);
    const temp = by(3), door = by(6), conn = by(10), bat = by(0);
    return {
      name: def.name, found: true, lastReported: date(s.last_reported_at),
      temperature: temp ? { state: txt(temp.status_localized?.state), description: txt(temp.status_localized?.description) } : null,
      door: door ? { value: txt(door.insights?.primary?.value), text: txt(door.status_localized?.state), at: date(door.insights?.primary?.data_received_at) } : null,
      connection: conn ? { value: txt(conn.insights?.primary?.value), text: txt(conn.status_localized?.state) } : null,
      battery: bat ? { state: txt(bat.status_localized?.state) } : null,
      signal: Number.isFinite(s.signal_strength) ? Math.max(0, Math.min(5, Math.round(s.signal_strength))) : null,
      freeze: notionVal(temp?.insights?.freeze?.value), mold: notionVal(temp?.insights?.mold_risk?.value)
    };
  });
}
const NOTION_RESYNC = new Set(['initiating_resync', 'calibrating_init', 'calibrating_resync']);
const notionResyncAt = {};
// Manual door recalibration from Admin: the only Notion write, never automatic.
async function notionResync(env, name) {
  const def = NOTION_SENSORS.find(d => d.name === name);
  if (!def) throw new Error('Sensor no válido');
  if (Date.now() < await notionPausedUntil(mieleKV(env))) throw new Error('Notion está en pausa para proteger la cuenta; inténtalo en unos minutos');
  if (Date.now() - (notionResyncAt[def.hw] || 0) < 120e3) throw new Error('Ya se pidió una recalibración hace menos de 2 minutos');
  const kv = mieleKV(env);
  // Fresh read so a recalibration already running is never launched twice.
  notionSensors = (await (await notionFetch(env, kv, '/sensors')).json())?.sensors || []; notionSensorsAt = Date.now();
  const r = await notionFetch(env, kv, '/sensor/listeners');
  notionListeners = (await r.json())?.listeners || []; notionEtag = r.headers.get('etag'); notionCache = null;
  const s = notionSensors.find(x => x && x.hardware_id === def.hw);
  const door = s?.uuid && notionListeners.find(l => l && l.sensor_id === s.uuid && l.definition_id === 6);
  if (!door || door.id == null) throw new Error('No encuentro la puerta de este sensor en Notion');
  const sensorId = String(s.uuid), doorId = String(door.id);
  if (!/^[\w-]{1,64}$/.test(sensorId) || !/^[\w-]{1,64}$/.test(doorId)) throw new Error('Identificadores de Notion no válidos');
  if (NOTION_RESYNC.has(door.insights?.primary?.value)) throw new Error('Ya se está recalibrando');
  notionResyncAt[def.hw] = Date.now();
  try {
    await notionFetch(env, kv, '/sensor/listeners/' + doorId + '/state', {}, { method: 'PUT', body: JSON.stringify({ state: 'stuck_open' }) });
  } catch (e) { delete notionResyncAt[def.hw]; throw e; }
  try {
    await notionFetch(env, kv, '/sensors/' + sensorId + '/resync', {}, { method: 'PUT', body: '{}' });
  } catch (e) { delete notionResyncAt[def.hw]; throw new Error('Se marcó el desajuste pero no se pudo iniciar la recalibración (' + e.message + '). Vuelve a intentarlo.'); }
  finally { notionCache = null; notionEtag = null; }
}
// Door watch for every Notion sensor with a door listener, in its own cron so it does not share the 50-subrequest budget.
const NOTION_CRONS = ['*/1 * * * *', '0-59 * * * *'];
const notionLabel = s => NOTION_SENSORS.find(d => d.hw === s.hardware_id)?.name || String(s.name || 'Sensor Notion').replace(/\s+sensor$/i, '').slice(0, 40);
const notionClock = ts => new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(ts));
const notionSpan = ms => ms < 60e3 ? Math.max(1, Math.round(ms / 1000)) + ' s' : ms < 3600e3 ? Math.round(ms / 60e3) + ' min' : Math.floor(ms / 3600e3) + ' h ' + Math.round(ms % 3600e3 / 60e3) + ' min';
async function watchNotion(env, scheduledTime = Date.now()) {
  if (!env.NOTION_EMAIL || !env.NOTION_PASSWORD || !auditOk(env)) return;
  const kv = env.AUDIT, ctr = { n: 0 }, raw = {};
  let kvFull = false;
  const load = async k => { raw[k] = await kv.get(k) || '{}'; try { return JSON.parse(raw[k]); } catch { return {}; } };
  let doors = await load('notion_doors'), names = await load('notion_names'), health = await load('notion_health');
  const save = async (k, obj) => { const s = JSON.stringify(obj); if (s === raw[k]) return true; try { await kv.put(k, s); raw[k] = s; return true; } catch { kvFull = true; return false; } };
  // Heartbeat checked by the main cron, which warns if this trigger stops running. Renewed every hour, well before it expires, so there is never a gap.
  try {
    const beat = Number(await kv.get('notion_alive')) || 0;
    if (Date.now() - beat > 3600e3) { await kv.put('notion_alive', String(Date.now()), { expirationTtl: 5400 }); if (!await kv.get('notion_watch_on')) await kv.put('notion_watch_on', '1'); }
  } catch { kvFull = true; }
  const until = Date.now() + Number(env.NOTION_WINDOW_MS ?? 48000), every = Number(env.NOTION_POLL_MS ?? 10000);
  let etag = null, ok = false, lastErr = '', phones = 8;
  const send = async (title, body, opts) => { const n = await notifySchedules(env, title, body, 'notion', opts); ctr.n += n; phones = Math.max(phones, n); };
  for (;;) {
    // Free plan: 50 outgoing requests per run, each phone notified counts as one; keep room for one more notice and the health alert.
    if (ctr.n + 3 + 2 * phones > 48) break;
    try {
      const r = await notionFetch(env, kv, '/sensor/listeners', etag ? { 'if-none-match': etag } : {}, {}, ctr);
      if (r.status === 304) ok = true;
      else {
        const listeners = (await r.json().catch(() => null))?.listeners;
        // A broken answer must count as a failure, otherwise the health notice would never fire.
        if (!Array.isArray(listeners)) throw new Error('Notion devolvió datos no válidos');
        ok = true;
        etag = r.headers.get('etag');
        const own = listeners.filter(l => l && l.sensor_id != null && (l.definition_id === 6 || l.definition_id === 10));
        // Names come from /sensors only when a new sensor appears, so new Notion sensors are watched automatically.
        // A generic name (sensor not yet listed when first seen) is retried at most once an hour.
        const generic = own.some(l => names[l.sensor_id] === 'Sensor Notion') && !(Date.now() - (names._at || 0) < 3600e3);
        if (generic || own.some(l => !names[l.sensor_id])) {
          const sensors = (await (await notionFetch(env, kv, '/sensors', {}, {}, ctr)).json().catch(() => null))?.sensors;
          if (!Array.isArray(sensors)) throw new Error('Notion devolvió datos no válidos');
          names = Object.fromEntries(sensors.filter(s => s && s.uuid).map(s => [String(s.uuid), notionLabel(s)]));
          // A listener of a sensor that is no longer listed gets a generic name once, instead of asking for /sensors on every check.
          for (const l of own) names[l.sensor_id] ??= 'Sensor Notion';
          names._at = Date.now();
          await save('notion_names', names);
        }
        const events = [], wasMissing = new Set(Object.keys(doors).filter(k => k.startsWith('m:') && doors[k] === true).map(k => k.slice(2)));
        const nowMissing = new Set(own.filter(l => l.definition_id === 10 && l.insights?.primary?.value === 'missing').map(l => String(l.sensor_id)));
        for (const l of own) {
          const id = String(l.sensor_id), name = names[id] || 'Sensor Notion', v = l.insights?.primary?.value;
          if (l.definition_id === 10) {
            if (v !== 'missing' && v !== 'not_missing') continue;
            const k = 'm:' + id, miss = v === 'missing';
            if (doors[k] !== undefined && doors[k] !== miss) events.push(miss ? ['📵 ' + name + ': sensor sin conexión', 'Sus puertas no se vigilan hasta que vuelva.', 'sin conexión', k + miss + Math.floor(Date.now() / 600e3), Date.now()] : ['📶 ' + name + ': sensor conectado de nuevo', 'Vuelve a vigilarse.', 'conectado', k + miss + Math.floor(Date.now() / 600e3), Date.now()]);
            doors[k] = miss; continue;
          }
          // Keyed by listener, so a sensor with more than one door listener never mixes them up.
          const key = l.id != null ? 'l:' + l.id : id, prev = doors[key], at = Date.parse(l.insights?.primary?.data_received_at), real = Number.isFinite(at);
          // During a recalibration the state is unreliable; the first reading after it is taken silently.
          if (NOTION_RESYNC.has(v)) { if (prev && !prev.resync) doors[key] = { ...prev, resync: true }; continue; }
          if (v !== 'open' && v !== 'closed') continue;
          if (!prev || prev.resync) { doors[key] = { v, since: real ? at : null }; continue; }
          if (prev.v !== v) {
            const when = real ? at : Date.now();
            doors[key] = { v, since: when };
            events.push(v === 'open'
              ? ['🚪 ' + name + ': puerta abierta', 'Se abrió a las ' + notionClock(when) + '.', 'abierta', key + '@' + when, when, name]
              : ['✅ ' + name + ': puerta cerrada', 'Se cerró a las ' + notionClock(when) + (prev.since && when > prev.since ? ' tras ' + notionSpan(when - prev.since) + ' abierta.' : '.'), 'cerrada', key + '@' + when, when, name]);
          } else if (real && (!prev.since || at > prev.since + 1000)) {
            // Same state but a newer change time: the door moved and came back between two checks.
            // A sensor coming back online may resend its last change, so that case is recorded without a notice.
            doors[key] = { v, since: at };
            if (prev.since && !wasMissing.has(id) && !nowMissing.has(id)) events.push(v === 'closed'
              ? ['🚪 ' + name + ': se abrió y se cerró', 'Apertura corta; se cerró a las ' + notionClock(at) + '.', 'se abrió y se cerró', key + '@' + at, at, name]
              : ['🚪 ' + name + ': se cerró y se volvió a abrir', 'Sigue abierta desde las ' + notionClock(at) + '.', 'se cerró y se volvió a abrir', key + '@' + at, at, name]);
          }
        }
        // If the new state cannot be stored (daily KV write limit), the next run would see the same movement again and repeat
        // the notice every minute until the limit resets, so nothing is sent; Antonio gets an hourly notice instead.
        // The audit history rides in the same KV value as the door state, so it costs no extra writes, and its own
        // 300-entry cap keeps door traffic from pushing people's actions out of the main 500-entry audit log.
        if (events.length) {
          const seen = new Set();
          doors._h = [...(Array.isArray(doors._h) ? doors._h : []), ...events.map(e => ({ ts: e[4], a: (e[0].replace(/^\S+ /, '') + ' · ' + e[1]).slice(0, 160), id: notionTag(e[3]) }))]
            .filter(x => x && !seen.has(x.id) && seen.add(x.id)).slice(-300);
        }
        if (!await save('notion_doors', doors)) events.length = 0;
        // With the alarm on, opening one of these doors triggers it like the Tedee. Only alarm-door openings read the alarm
        // state, so a normal check costs nothing extra. The trigger time is the sensor's own change time, so two overlapping
        // runs store the same trigger and «Parar» stops both.
        let alarmTrig = null;
        const opening = events.filter(e => e[5] && ALARM_NOTION_DOORS.includes(e[5]) && ['abierta', 'se abrió y se cerró', 'se cerró y se volvió a abrir'].includes(e[2]));
        if (opening.length && !kvFull) {
          try {
            const { days, mode, st } = await alarmLoad(env);
            const nowD = new Date(Date.now()), since = alarmArmed(mode, days, nowD) && alarmSince(mode, days, nowD, st);
            const e = since && !alarmSounding(st, mode) && opening.find(x => x[4] >= since);
            if (e) {
              alarmTrig = { at: Math.min(e[4], Date.now()), lock: e[5], what: e[2] === 'abierta' ? 'puerta abierta' : e[2], by: null, src: 'notion' };
              await kv.put('alarm_notion', JSON.stringify({ at: alarmTrig.at, lock: alarmTrig.lock, what: alarmTrig.what }));
              await logAct(env, 'robot', '🚨 alarma: ' + alarmText(alarmTrig).replace(/ Abre Vallehouse.*$/, ''));
            }
          } catch {}
        }
        // One notice per check keeps the run inside the request limit even if every door moves at once.
        // The tag depends only on the door and the time of the change, so if two runs overlap or one reads an older copy
        // of the state (KV takes up to 60 s to reach other machines) and words it differently, the phone still shows it once.
        if (alarmTrig) ctr.n += await notifySchedules(env, alarmTitle(alarmTrig), alarmText(alarmTrig), 'alarm', { cat: 'alarm', urgent: true, urgency: 'high', tag: 'alarm', ttl: 120 });
        else if (events.length === 1) await send(events[0][0], events[0][1], { cat: 'notion', tag: notionTag(events[0][3]) });
        else if (events.length > 1) await send('🚪 Movimiento en varias puertas', events.map(e => e[0].replace(/^\S+ /, '').split(':')[0] + ': ' + e[2]).join(' · '), { cat: 'notion', tag: notionTag(events.map(e => e[3]).join('|')) });
      }
    } catch (e) { lastErr = e.message; }
    if (Date.now() + every >= until) break;
    await new Promise(r => setTimeout(r, every));
  }
  // Only Antonio is told when the watch itself fails for 3 minutes, and again when it recovers.
  // The state is stored before the notice, so a notice that cannot be remembered is never repeated every minute.
  const now = Date.now();
  let notice = null;
  if (ok) {
    if (health.alerted) notice = ['✅ Notion: vigilancia de puertas recuperada', 'Vuelve a avisar de los movimientos de las puertas.'];
    if (health.fail) health = {};
  } else if (!health.fail) health = { fail: now };
  else if (!health.alerted && now - health.fail >= 180e3) {
    notice = ['⚠️ Notion: no se están vigilando las puertas', 'Sin respuesta desde las ' + notionClock(health.fail) + (lastErr ? ' (' + lastErr + ')' : '') + '. Te avisaré cuando se recupere.'];
    health = { ...health, alerted: true };
  }
  if (await save('notion_health', health) && notice) await send(notice[0], notice[1], { only: 'antonio', tag: 'notion-health' });
  if (kvFull && new Date(scheduledTime).getUTCMinutes() === 0) await send('⚠️ Notion: avisos de puertas en pausa', 'La memoria de Cloudflare ha llegado a su límite diario y no puede guardar el estado de las puertas. Los avisos vuelven solos cuando se reinicie el límite (01:00).', { only: 'antonio', tag: 'notion-kv' });
}
// Runs in the main cron: warns Antonio (every 6 h at most) if the Notion trigger has stopped running.
async function watchNotionAlive(env) {
  if (!env.NOTION_EMAIL || !env.NOTION_PASSWORD || !auditOk(env)) return;
  try {
    if (!await env.AUDIT.get('notion_watch_on') || await env.AUDIT.get('notion_alive') || await env.AUDIT.get('notion_dead_sent')) return;
    await env.AUDIT.put('notion_dead_sent', '1', { expirationTtl: 21600 });
    await notifySchedules(env, '⚠️ Notion: vigilancia de puertas parada', 'La tarea automática de Notion lleva más de media hora sin ejecutarse. Revisa en Cloudflare que sigue el disparador */1 * * * *.', 'notion', { only: 'antonio', tag: 'notion-alive' });
  } catch {}
}
// Door history for one sensor: read only when the user opens it or presses refresh, never in the 5-second polling.
// Cached 30 s per sensor so repeated taps from several phones cost one request.
const notionHistCache = {};
async function notionHistory(env, name) {
  const def = NOTION_SENSORS.find(d => d.name === name);
  if (!def) throw new Error('Sensor no válido');
  const c = notionHistCache[def.hw];
  if (c && Date.now() - c.at < 30e3) return c.data;
  if (!notionSensors || !notionListeners) await notionState(env);
  const s = notionSensors.find(x => x && x.hardware_id === def.hw);
  const l = s && notionListeners.find(x => x && x.sensor_id === s.uuid && x.definition_id === 6);
  if (!l || typeof l.id !== 'string') throw new Error('Este sensor no tiene puerta en Notion');
  const r = await notionFetch(env, mieleKV(env), '/listeners/' + encodeURIComponent(l.id) + '/observations?include_missing=true', {}, { allow404: true });
  const list = r.status === 404 ? [] : (await r.json().catch(() => null))?.observations;
  if (!Array.isArray(list)) throw new Error('Notion devolvió datos no válidos');
  const items = list.filter(o => o && typeof o === 'object')
    .map(o => ({ value: notionVal(o.trigger_value), at: notionDate(o.data_received_at) }))
    .filter(o => o.at).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 20);
  const data = { name: def.name, at: Date.now(), items };
  notionHistCache[def.hw] = { at: Date.now(), data };
  return data;
}// Each tick reads only /sensor/listeners with If-None-Match; /sensors (UUIDs and last_reported_at) every 5 minutes.
async function notionState(env) {
  const now = Date.now();
  // Several phones polling at once share one reading.
  if (notionCache && now - notionCache.at < 4000) return { sensors: notionCache.data, at: notionCache.at };
  const kv = mieleKV(env);
  if (now < await notionPausedUntil(kv)) {
    if (notionCache) return { sensors: notionCache.data, at: notionCache.at, paused: true };
    throw new Error('Notion pide esperar; se reintentará en unos minutos');
  }
  try {
    let changed = false;
    if (!notionSensors || now - notionSensorsAt > 300e3) {
      notionSensors = (await (await notionFetch(env, kv, '/sensors')).json())?.sensors || [];
      notionSensorsAt = now; changed = true;
      // The bridge is read together with /sensors, every 5 minutes; if it fails the sensors are still shown.
      try {
        const br = await notionFetch(env, kv, '/base_stations', {}, { soft: true });
        const bs = br.ok ? (await br.json().catch(() => null))?.base_stations : null;
        if (Array.isArray(bs)) {
          const b = bs.find(x => x && (x.id === NOTION_BRIDGE.id || x.hardware_id === NOTION_BRIDGE.hw));
          notionBridge = b ? { found: true, missingAt: notionDate(b.missing_at) } : { found: false };
        }
      } catch {}
    }
    const r = await notionFetch(env, kv, '/sensor/listeners', notionEtag && notionListeners ? { 'if-none-match': notionEtag } : {});
    if (r.status !== 304) { notionListeners = (await r.json())?.listeners || []; notionEtag = r.headers.get('etag'); changed = true; }
    const data = changed || !notionCache ? notionMap() : notionCache.data;
    notionCache = { at: Date.now(), data };
    return { sensors: data, at: notionCache.at };
  } catch (e) {
    if (notionCache && Date.now() < await notionPausedUntil(kv)) return { sensors: notionCache.data, at: notionCache.at, paused: true };
    throw e;
  }
}
export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const path = new URL(req.url).pathname;
    try {
      if (path === '/miele/authorize' || path === '/miele/callback') return await mieleOAuth(req, env);
      if (path === '/hue/authorize' || path === '/hue/callback') return await hueOAuth(req, env);
      if (path === '/google/authorize' || path === '/google/callback') return await googleOAuth(req, env);
      if (path === '/login') return json({ error: 'La entrada con contraseña está desactivada. Usa Face ID o la huella.' }, 410);
      if (path === '/webauthn/login/start' || path === '/webauthn/login/finish') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const body = await req.json().catch(() => ({}));
        const kv = mieleKV(env);
        if (path === '/webauthn/login/start') {
          const challenge = await waSignedChallenge(env, 'auth');
          return json({ challenge, rpId: waRp(env), allowCredentials: [] });
        }
        try {
          const { user: u, id } = await waVerifyAssertion(env, kv, body, 'auth');
          await logAct(env, u, 'inició sesión con Face ID');
          return json(await sessionReply(env, u, id));
        } catch (e) { return json({ error: e.message === 'no activado' ? 'no activado' : 'Face ID: ' + e.message }, 401); }
      }
      if (path === '/webauthn/register/start' || path === '/webauthn/register/finish') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const body = await req.json().catch(() => ({}));
        const kv = mieleKV(env);
        if (path === '/webauthn/register/start') {
          let u, ticket;
          if (body.invite) {
            ticket = 'invite:' + String(body.invite).slice(0, 100);
            const inv = JSON.parse(await kv.get(ticket) || 'null');
            if (!inv || !users(env)[inv.user]) return json({ error: 'La invitación no es válida o ha caducado. Pide otra a Antonio.' }, 403);
            u = inv.user;
          } else if (body.recovery) {
            const fails = +(await kv.get('recovery_fails') || 0);
            if (fails >= 5) return json({ error: 'Demasiados intentos fallidos. Espera una hora.' }, 429);
            if (!env.RECOVERY_CODE || !users(env).antonio || String(body.recovery) !== env.RECOVERY_CODE) {
              await kv.put('recovery_fails', String(fails + 1), { expirationTtl: 3600 });
              await logAct(env, 'antonio', 'intento fallido con el código de recuperación');
              return json({ error: 'Código de recuperación incorrecto.' }, 403);
            }
            await kv.delete('recovery_fails');
            u = 'antonio'; ticket = 'recovery';
          } else return json({ error: 'Necesitas una invitación de Antonio para registrar este terminal.' }, 403);
          const ids = JSON.parse(await kv.get(waKey('creds', u)) || '[]');
          if (ids.length >= 10) return json({ error: 'Ya hay 10 aparatos registrados. Quita alguno en Admin › Accesos.' }, 409);
          const challenge = waChallenge();
          await kv.put(waKey('ch', challenge), JSON.stringify({ mode: 'reg', user: u, ticket }), { expirationTtl: 300 });
          return json({
            challenge,
            rp: { id: waRp(env), name: "Valle's House" },
            user: { id: pushEncode(new TextEncoder().encode(u)), name: u, displayName: u },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            authenticatorSelection: { userVerification: 'required', residentKey: 'required', requireResidentKey: true },
            attestation: 'none', timeout: 60000,
            excludeCredentials: ids.map(id => ({ type: 'public-key', id }))
          });
        }
        try {
          const st = await waTakeChallenge(env, kv, body.clientDataJSON, 'reg');
          const u = st.user;
          if (!users(env)[u]) throw new Error('usuario no válido');
          waClientData(body.clientDataJSON, 'webauthn.create', st.challenge, waOrigin(env));
          const { credId, jwk } = await waRegisterKey(body.attestationObject, waRp(env));
          if (String(body.id || '') !== credId) throw new Error('la credencial no coincide');
          if (await kv.get(waKey('cred', credId))) throw new Error('esta llave ya está registrada');
          if (st.ticket.startsWith('invite:')) {
            if (!await kv.get(st.ticket)) throw new Error('la invitación ha caducado o ya se usó');
            await kv.delete(st.ticket);
          }
          const name = String(body.device || 'Aparato').replace(/[^\p{L}\p{N} ·.,:/()-]/gu, '').slice(0, 40) || 'Aparato';
          await kv.put(waKey('cred', credId), JSON.stringify({ user: u, jwk, name, created: new Date().toISOString() }));
          const ids = JSON.parse(await kv.get(waKey('creds', u)) || '[]');
          await kv.put(waKey('creds', u), JSON.stringify([...ids.filter(x => x !== credId), credId]));
          await logAct(env, u, (st.ticket === 'recovery' ? 'registró «' + name + '» con el código de recuperación' : 'registró «' + name + '» con una invitación'));
          return json(await sessionReply(env, u, credId));
        } catch (e) { return json({ error: 'Face ID: ' + e.message }, 400); }
      }
      const user = await check(req, env);
      if (!user) return json({ error: 'login' }, 401);
      if (path === '/webauthn/step/start' || path === '/webauthn/step/finish') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const kv = mieleKV(env);
        if (path === '/webauthn/step/start') {
          const challenge = await waSignedChallenge(env, 'step', user);
          const ids = JSON.parse(await kv.get(waKey('creds', user)) || '[]');
          return json({ challenge, rpId: waRp(env), allowCredentials: ids.map(id => ({ type: 'public-key', id })) });
        }
        try {
          await waVerifyAssertion(env, kv, await req.json().catch(() => ({})), 'step', user);
          return json(await newStep(env, user));
        } catch (e) { return json({ error: 'Face ID: ' + e.message }, 403); }
      }
      if (path.startsWith('/admin/') && user !== 'antonio') return json({ error: 'solo el administrador' }, 403);
      const sensitive = path === '/open' || path === '/audit' || path.startsWith('/admin/') || path === '/tedee/action' || (path === '/cmode' && req.method === 'POST') || (path === '/alarm' && req.method === 'POST');
      if (sensitive && !await stepOk(req, env, user)) return json({ error: 'reauth' }, 403);
      if (path === '/admin/google/connect') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        googleConfig(env);
        const state = crypto.randomUUID() + crypto.randomUUID(), verifier = pushEncode(crypto.getRandomValues(new Uint8Array(32)));
        await mieleKV(env).put('google_oauth:' + state, JSON.stringify({ user, signature: await sign(env, user), verifier, created: Date.now() }), { expirationTtl: 600 });
        return json({ url: new URL('/google/authorize?state=' + state, GOOGLE_CALLBACK).href });
      }
      if (path === '/google') {
        if (req.method !== 'GET') return json({ error: 'método no permitido' }, 405);
        const configured = !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
        if (!configured || !await mieleKV(env).get('google_token')) return json({ configured, connected: false });
        try { return json({ configured, ...await googleHome(env) }); } catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/admin/devices') {
        const kv = mieleKV(env);
        if (req.method === 'POST') {
          const remove = String((await req.json().catch(() => ({}))).remove || '');
          const cred = JSON.parse(await kv.get(waKey('cred', remove)) || 'null');
          if (!remove || !cred) return json({ error: 'Ese aparato ya no está registrado.' }, 404);
          await kv.delete(waKey('cred', remove));
          const ids = JSON.parse(await kv.get(waKey('creds', cred.user)) || '[]');
          await kv.put(waKey('creds', cred.user), JSON.stringify(ids.filter(x => x !== remove)));
          await logAct(env, user, 'quitó el aparato «' + (cred.name || 'sin nombre') + '» de ' + cred.user);
          return json({ ok: true });
        }
        const devices = [];
        for (const u of Object.keys(users(env))) {
          for (const id of JSON.parse(await kv.get(waKey('creds', u)) || '[]')) {
            const c = JSON.parse(await kv.get(waKey('cred', id)) || 'null');
            if (c) devices.push({ id, user: u, name: c.name || 'Registrado antes del cambio', created: c.created || null, lastUsed: c.lastUsed || null });
          }
        }
        return json({ users: Object.keys(users(env)), devices, recovery: !!env.RECOVERY_CODE });
      }
      if (path === '/admin/notify') {
        const kv = pushKV(env);
        if (req.method === 'GET') return json({ users: Object.keys(users(env)), cats: NOTIFY_CATS, required: NOTIFY_REQUIRED, off: notifyOff(JSON.parse(await kv.get('notify_prefs') || '{}'), env) });
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const off = notifyOff((await req.json().catch(() => ({}))).off, env);
        const lost = NOTIFY_REQUIRED.filter(c => Object.values(off).every(list => list.includes(c)));
        if (lost.length) return json({ error: 'Al menos una persona tiene que recibir: ' + lost.map(c => NOTIFY_CATS.find(x => x[0] === c)[1]).join(' y ') + '.' }, 400);
        await kv.put('notify_prefs', JSON.stringify(off));
        await logAct(env, user, 'cambió qué notificaciones recibe cada usuario');
        return json({ ok: true, off });
      }
      if (path === '/admin/notify/test') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const who = String((await req.json().catch(() => ({}))).user || '');
        if (!users(env)[who]) return json({ error: 'Ese usuario no está en USERS.' }, 400);
        const sent = await notifySchedules(env, '🧪 Aviso de prueba', 'Si ves esto, a ' + who + ' le llegan los avisos de Vallehouse en este móvil.', 'home', { only: who, tag: 'test-' + Date.now() });
        return json({ sent });
      }
      if (path === '/admin/alarm') {
        if (!auditOk(env)) return json({ error: 'falta el KV AUDIT' }, 500);
        if (req.method === 'GET') return json({ days: alarmDays(JSON.parse(await env.AUDIT.get('alarm_cfg') || '{}').days) });
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const days = alarmDays((await req.json().catch(() => ({}))).days);
        await env.AUDIT.put('alarm_cfg', JSON.stringify({ days }));
        await logAct(env, user, 'actualizó el horario de la alarma (' + days.filter(d => d.on).length + ' días)');
        return json({ days });
      }
      if (path === '/admin/notion/resync') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const name = String((await req.json().catch(() => ({}))).name || '');
        try {
          await notionResync(env, name);
          await logAct(env, user, 'inició la recalibración de la puerta Notion «' + name.slice(0, 40) + '»');
          return json({ ok: true });
        } catch (e) {
          await logAct(env, user, 'no se pudo recalibrar Notion «' + name.slice(0, 40) + '»: ' + e.message);
          return json({ error: e.message }, 502);
        }
      }
      if (path === '/admin/invite') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const who = String((await req.json().catch(() => ({}))).user || '').trim().toLowerCase();
        if (!users(env)[who]) return json({ error: 'Ese usuario no está en USERS.' }, 400);
        const code = waChallenge();
        await mieleKV(env).put('invite:' + code, JSON.stringify({ user: who, created: Date.now() }), { expirationTtl: 900 });
        await logAct(env, user, 'creó una invitación para ' + who);
        return json({ code, user: who, expiresAt: new Date(Date.now() + 900e3).toISOString() });
      }
      if (path === '/miele/connect') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        if (user !== 'antonio') return json({ error: 'solo el administrador puede conectar Miele' }, 403);
        mieleConfig(env);
        const state = crypto.randomUUID() + crypto.randomUUID(), verifier = pushEncode(crypto.getRandomValues(new Uint8Array(32)));
        await mieleKV(env).put('miele_oauth:' + state, JSON.stringify({ user, signature: await sign(env, user), verifier, created: Date.now() }), { expirationTtl: 600 });
        return json({ url: new URL('/miele/authorize?state=' + state, MIELE_CALLBACK).href });
      }
      if (path === '/miele') {
        if (req.method !== 'GET') return json({ error: 'método no permitido' }, 405);
        const configured = !!(env.MIELE_CLIENT_ID && env.MIELE_CLIENT_SECRET);
        if (!configured || !await mieleKV(env).get('miele_token')) return json({ configured, connected: false, devices: [] });
        try {
          const devices = await mieleRequest(env, '/devices?language=es');
          if (!devices || typeof devices !== 'object' || Array.isArray(devices)) throw new Error('Lista de Miele no válida');
          return json({ configured, connected: true, checkedAt: new Date().toISOString(), devices: Object.entries(devices).filter(([, d]) => d && typeof d === 'object').map(([id, d]) => mieleDevice(id, d)) });
        } catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/miele/placa' || path === '/miele/lavavajillas') {
        if (req.method !== 'GET') return json({ error: 'método no permitido' }, 405);
        const configured = !!(env.MIELE_CLIENT_ID && env.MIELE_CLIENT_SECRET);
        const kv = mieleKV(env);
        const want = path === '/miele/placa' ? 'placa' : 'lavavajillas';
        const empty = want === 'placa' ? { hob: null } : { dw: null };
        if (!configured || !await kv.get('miele_token')) return json({ configured, connected: false, ...empty });
        const serve = (devices, at, cached) => {
          const list = Object.entries(devices).filter(([, d]) => d && typeof d === 'object').map(([id, d]) => mieleDevice(id, d));
          const found = list.find(x => want === 'placa' ? /placa|inducci|hob/i.test([x.type, x.name].filter(Boolean).join(' ')) : /lavavajillas|dishwasher|vajilla/i.test([x.type, x.name].filter(Boolean).join(' ')));
          const brief = found ? {
            id: found.id, name: found.name, type: found.type, status: found.status, statusRaw: found.statusRaw, failure: found.failure, info: found.info,
            ...(want === 'lavavajillas' ? { program: found.program, phase: found.phase, remaining: found.remaining, startIn: found.startIn } : {})
          } : null;
          const laundry = want === 'lavavajillas' ? list.filter(x => /lavadora|secadora|washing|washer|dryer/i.test([x.type, x.name].filter(Boolean).join(' '))).map(x => ({ id: x.id, name: x.name, type: x.type, status: x.status, statusRaw: x.statusRaw })) : undefined;
          return json({ configured, connected: true, checkedAt: new Date(at).toISOString(), [want === 'placa' ? 'hob' : 'dw']: brief, ...(laundry ? { laundry } : {}), ...(cached ? { cached: true } : {}) });
        };
        const cached = await kv.get('miele_dev_cache', 'json');
        // The hob is a safety warning, so it tolerates only a short cache; it also skips writing to KV to stay within write limits.
        if (cached && Date.now() - cached.at < (want === 'placa' ? 20000 : 120000)) return serve(cached.devices, cached.at, true);
        try {
          const devices = await mieleRequest(env, '/devices?language=es');
          if (!devices || typeof devices !== 'object' || Array.isArray(devices)) throw new Error('Lista de Miele no válida');
          if (want !== 'placa') try { await kv.put('miele_dev_cache', JSON.stringify({ at: Date.now(), devices }), { expirationTtl: 600 }); } catch {}
          return serve(devices, Date.now(), false);
        } catch (e) {
          if (cached) return serve(cached.devices, cached.at, true);
          return json({ error: e.message }, 502);
        }
      }
      if (path === '/hue/connect') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        if (user !== 'antonio') return json({ error: 'solo el administrador puede conectar Hue' }, 403);
        hueConfig(env);
        const state = crypto.randomUUID() + crypto.randomUUID();
        await mieleKV(env).put('hue_oauth:' + state, JSON.stringify({ user, signature: await sign(env, user), created: Date.now() }), { expirationTtl: 600 });
        return json({ url: new URL('/hue/authorize?state=' + state, HUE_CALLBACK).href });
      }
      if (path === '/hue') {
        if (req.method !== 'GET') return json({ error: 'método no permitido' }, 405);
        try { return json(await hueState(env)); }
        catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/hue/resource') {
        if (user !== 'antonio') return json({ error: 'Solo Antonio puede gestionar la configuración de Hue.' }, 403);
        if (!['GET', 'POST'].includes(req.method)) return json({ error: 'método no permitido' }, 405);
        const q = new URL(req.url).searchParams;
        const b = req.method === 'POST' ? await req.json().catch(() => null) : { kind: q.get('kind') || '', id: q.get('id') || '', method: 'GET' };
        if (!b || typeof b.kind !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(b.kind) || (b.id !== undefined && b.id !== '' && (typeof b.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(b.id)))) return json({ error: 'Recurso Hue no válido' }, 400);
        if (!['GET', 'POST', 'PUT', 'DELETE'].includes(b.method) || (['PUT', 'DELETE'].includes(b.method) && !b.id) || (b.method === 'POST' && b.id)) return json({ error: 'Operación Hue no válida' }, 400);
        if (b.method !== 'GET' && b.confirmed !== true) return json({ error: 'Confirma la operación de Hue' }, 400);
        if (['POST', 'PUT'].includes(b.method) && (!b.data || typeof b.data !== 'object' || Array.isArray(b.data) || JSON.stringify(b.data).length > 65536)) return json({ error: 'Datos Hue no válidos' }, 400);
        try {
          const result = await hueRequest(env, b.method, '/clip/v2/resource/' + b.kind + (b.id ? '/' + b.id : ''), ['POST', 'PUT'].includes(b.method) ? b.data : undefined);
          if (b.method !== 'GET') await logAct(env, user, 'Hue: ' + b.method + ' ' + b.kind);
          return json(result || { ok: true });
        } catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/miele/resource' || path === '/miele/events') {
        if (!['GET', 'POST'].includes(req.method) || (path === '/miele/events' && req.method !== 'GET')) return json({ error: 'método no permitido' }, 405);
        const q = new URL(req.url).searchParams;
        const b = req.method === 'POST' ? await req.json().catch(() => null) : { id: q.get('id'), resource: q.get('resource') };
        if (!b || typeof b.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(b.id)) return json({ error: 'Aparato Miele no válido' }, 400);
        const read = ['device', 'ident', 'state', 'actions', 'programs', 'rooms', 'camera', 'lastUsedPrograms', 'fillingLevels', 'failureDetails'];
        if (path !== '/miele/events' && !read.includes(b.resource)) return json({ error: 'Consulta Miele no válida' }, 400);
        try {
          if (path === '/miele/events') {
            const r = await fetch('https://api.mcs3.miele.com/v1/devices/' + encodeURIComponent(b.id) + '/events', {
              headers: { authorization: 'Bearer ' + await mieleToken(env), accept: 'text/event-stream' },
              redirect: 'manual', signal: AbortSignal.any([req.signal, AbortSignal.timeout(60000)])
            });
            if (!r.ok) throw new Error('Miele no permite consultar los eventos (' + r.status + ')');
            return new Response(r.body, { headers: { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
          }
          const target = '/devices/' + encodeURIComponent(b.id) + (b.resource === 'device' ? '' : '/' + b.resource);
          if (req.method === 'GET') return json(await mieleRequest(env, target));
          if (user !== 'antonio') return json({ error: 'Solo Antonio puede usar las órdenes avanzadas.' }, 403);
          if (b.confirmed !== true || !['actions', 'programs', 'rooms'].includes(b.resource) || !b.data || typeof b.data !== 'object' || Array.isArray(b.data) || !Object.keys(b.data).length || JSON.stringify(b.data).length > 65536) return json({ error: 'Confirma una orden Miele válida' }, 400);
          await mieleRequest(env, target, b.data);
          await logAct(env, user, 'Miele: orden avanzada ' + b.resource);
          return json({ ok: true });
        } catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/hue/light' || path === '/hue/group') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        let body; try { body = await req.json(); } catch { return json({ error: 'datos no válidos' }, 400); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'datos no válidos' }, 400);
        const isLight = path === '/hue/light';
        if (typeof body.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(body.id)) return json({ error: isLight ? 'luz no válida' : 'habitación no válida' }, 400);
        let change;
        try { change = hueChange(body, isLight ? 'light' : 'group'); } catch (e) { return json({ error: e.message }, 400); }
        if (!Object.keys(change).length) return json({ error: 'nada que cambiar' }, 400);
        try {
          await hueRequest(env, 'PUT', '/clip/v2/resource/' + (isLight ? 'light' : 'grouped_light') + '/' + body.id, change);
          await logAct(env, user, hueLabel(body.label) || (isLight ? 'cambió una luz de Hue' : 'cambió un grupo de luces de Hue'));
          return json({ ok: true });
        } catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/hue/identify' || path === '/hue/sensor' || path === '/hue/automation' || path === '/hue/smartscene') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        let body; try { body = await req.json(); } catch { return json({ error: 'datos no válidos' }, 400); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'datos no válidos' }, 400);
        if (typeof body.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(body.id)) return json({ error: 'elemento no válido' }, 400);
        let resource, change, act;
        if (path === '/hue/identify') {
          resource = 'device'; change = { identify: { action: 'identify' } }; act = 'hizo parpadear una luz de Hue';
        } else if (path === '/hue/sensor') {
          if (typeof body.enabled !== 'boolean') return json({ error: 'datos no válidos' }, 400);
          if (!['motion', 'temperature', 'light_level', 'contact'].includes(body.kind)) return json({ error: 'sensor no válido' }, 400);
          resource = body.kind; change = { enabled: body.enabled }; act = (body.enabled ? 'activó' : 'desactivó') + ' un sensor de Hue';
        } else if (path === '/hue/automation') {
          if (typeof body.enabled !== 'boolean') return json({ error: 'datos no válidos' }, 400);
          resource = 'behavior_instance'; change = { enabled: body.enabled }; act = (body.enabled ? 'activó' : 'desactivó') + ' una automatización de Hue';
        } else {
          resource = 'smart_scene'; change = { recall: { action: body.on === false ? 'deactivate' : 'activate' } };
          act = (body.on === false ? 'desactivó' : 'activó') + ' una escena natural de Hue';
        }
        try {
          await hueRequest(env, 'PUT', '/clip/v2/resource/' + resource + '/' + body.id, change);
          await logAct(env, user, hueLabel(body.label) || act);
          return json({ ok: true });
        } catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/hue/scene') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        let body; try { body = await req.json(); } catch { return json({ error: 'datos no válidos' }, 400); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'datos no válidos' }, 400);
        if (typeof body.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(body.id)) return json({ error: 'escena no válida' }, 400);
        const action = body.action === undefined ? 'active' : body.action;
        if (!['active', 'dynamic_palette', 'static'].includes(action)) return json({ error: 'forma de activar la escena no válida' }, 400);
        const recall = { action };
        if (body.brightness !== undefined) {
          const b = Math.round(Number(body.brightness));
          if (!Number.isFinite(b) || b < 1 || b > 100) return json({ error: 'el brillo va de 1 a 100' }, 400);
          recall.dimming = { brightness: b };
        }
        if (body.duration !== undefined) {
          const d = Math.round(Number(body.duration));
          if (!Number.isFinite(d) || d < 0 || d > 6000000) return json({ error: 'la transición va de 0 a 100 minutos' }, 400);
          recall.duration = d;
        }
        const settings = {};
        if (body.speed !== undefined) {
          const s = Number(body.speed);
          if (!Number.isFinite(s) || s < 0 || s > 1) return json({ error: 'la velocidad va de 0 a 1' }, 400);
          settings.speed = s;
        }
        if (typeof body.autoDynamic === 'boolean') settings.auto_dynamic = body.autoDynamic;
        const scenePath = '/clip/v2/resource/scene/' + body.id;
        try {
          // Speed and auto_dynamic are stored settings, so they go in their own request before the scene is recalled.
          if (Object.keys(settings).length) await hueRequest(env, 'PUT', scenePath, settings);
          if (body.recall !== false) await hueRequest(env, 'PUT', scenePath, { recall });
          await logAct(env, user, hueLabel(body.label) || ('activó la escena de Hue «' + (hueLabel(body.name) || body.id.slice(0, 12)) + '»'));
          return json({ ok: true });
        } catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/miele/actions' || path === '/miele/action') {
        if (req.method !== (path === '/miele/actions' ? 'GET' : 'POST')) return json({ error: 'método no permitido' }, 405);
        let body = null;
        if (path === '/miele/action') {
          try { body = await req.json(); } catch { return json({ error: 'datos no válidos' }, 400); }
          if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'datos no válidos' }, 400);
        }
        const id = body?.id ?? new URL(req.url).searchParams.get('id');
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return json({ error: 'Aparato Miele no válido' }, 400);
        const action = body && MIELE_ACTIONS.find(a => a.key === body.action);
        const param = body && ['program', 'temperature', 'ventilation', 'startTime', 'mode', 'color', 'runOnTime', 'deviceName'].includes(body.action) ? body.action : null;
        if (body && ((!action && !param) || body.confirmed !== true)) return json({ error: 'Confirma una acción Miele válida' }, 400);
        try {
          const devicePath = '/devices/' + encodeURIComponent(id) + '/actions';
          const available = await mieleRequest(env, devicePath);
          if (!body) {
            const out = { actions: mieleAllowed(available).map(({ key, label }) => ({ key, label })) };
            if (Array.isArray(available?.programId) && available.programId.length) {
              try {
                out.programs = await mielePrograms(env, id, available);
              } catch { out.programs = []; }
            }
            if (Array.isArray(available?.targetTemperature)) out.temperatures = available.targetTemperature.filter(t => t && Number.isInteger(t.zone) && Number.isFinite(t.min) && Number.isFinite(t.max) && t.min < t.max).map(t => ({ zone: t.zone, min: t.min, max: t.max }));
            if (Array.isArray(available?.ventilationStep) && available.ventilationStep.length) out.ventilation = available.ventilationStep.filter(v => Number.isInteger(v) && v >= 0 && v <= 10);
            out.startTime = Array.isArray(available?.startTime) && available.startTime.length > 0;
            if (Array.isArray(available?.modes) && available.modes.length) out.modes = available.modes.filter(m => Number.isInteger(m)).map(m => ({ id: m, name: MIELE_MODES[m] || 'Modo ' + m }));
            if (Array.isArray(available?.colors) && available.colors.length) out.colors = available.colors.filter(c => typeof c === 'string' && /^[a-z]{2,20}$/.test(c)).slice(0, 20).map(c => ({ id: c, name: MIELE_COLORS[c] || c }));
            if (Array.isArray(available?.runOnTime) && available.runOnTime.length) out.runOnTime = available.runOnTime.filter(v => Number.isInteger(v) && v >= 0 && v <= 1440).slice(0, 30);
            out.deviceName = available?.deviceName === true;
            return json(out);
          }
          let payload, label, writePath = devicePath;
          if (action) {
            if (!mieleAllowed(available).includes(action)) return json({ error: 'Esta acción ya no está disponible. Actualiza el aparato.' }, 409);
            payload = { [action.field]: action.value }; label = action.label;
          } else if (param === 'program') {
            if (!Number.isInteger(body.programId) || !Array.isArray(available?.programId) || !available.programId.includes(body.programId)) return json({ error: 'Ese programa no está disponible ahora. Actualiza el aparato.' }, 409);
            const program = (await mielePrograms(env, id, available)).find(p => p.id === body.programId);
            if (!program) return json({ error: 'Ese programa ya no está disponible.' }, 409);
            payload = { programId: body.programId }; label = 'Seleccionar e iniciar programa';
            for (const key of ['temperature', 'duration']) {
              const spec = program[key], value = body[key];
              if (value === undefined && !spec?.mandatory) continue;
              if (!spec || !Number.isFinite(value) || value < spec.min || value > spec.max || (key === 'duration' && !Number.isInteger(value)) || (key === 'temperature' && Math.abs((value - spec.min) / spec.step - Math.round((value - spec.min) / spec.step)) > 1e-6)) return json({ error: 'Revisa la temperatura y la duración del programa.' }, 400);
              payload[key] = key === 'duration' ? [Math.floor(value / 60), value % 60] : value;
            }
            writePath = '/devices/' + encodeURIComponent(id) + '/programs';
          } else if (param === 'temperature') {
            const t = Array.isArray(available?.targetTemperature) ? available.targetTemperature.find(x => x && x.zone === body.zone) : null;
            if (!Number.isInteger(body.zone) || !Number.isFinite(body.value) || !t || body.value < t.min || body.value > t.max) return json({ error: 'Temperatura no disponible o fuera de rango. Actualiza el aparato.' }, 409);
            payload = { targetTemperature: [{ zone: body.zone, value: body.value }] }; label = 'Ajustar temperatura a ' + body.value + '° (zona ' + body.zone + ')';
          } else if (param === 'ventilation') {
            if (!Number.isInteger(body.step) || !Array.isArray(available?.ventilationStep) || !available.ventilationStep.includes(body.step)) return json({ error: 'Ese nivel de ventilación no está disponible ahora.' }, 409);
            payload = { ventilationStep: body.step }; label = 'Ventilación nivel ' + body.step;
          } else if (param === 'mode') {
            if (!Number.isInteger(body.value) || !Array.isArray(available?.modes) || !available.modes.includes(body.value)) return json({ error: 'Ese modo no está disponible ahora.' }, 409);
            payload = { modes: body.value }; label = MIELE_MODES[body.value] || ('Modo ' + body.value);
          } else if (param === 'color') {
            if (typeof body.value !== 'string' || !Array.isArray(available?.colors) || !available.colors.includes(body.value)) return json({ error: 'Ese color no está disponible ahora.' }, 409);
            payload = { colors: body.value }; label = 'Color ' + (MIELE_COLORS[body.value] || body.value);
          } else if (param === 'runOnTime') {
            if (!Number.isInteger(body.value) || !Array.isArray(available?.runOnTime) || !available.runOnTime.includes(body.value)) return json({ error: 'Ese tiempo de marcha no está disponible ahora.' }, 409);
            payload = { runOnTime: body.value }; label = 'Seguir funcionando ' + body.value + ' min';
          } else if (param === 'deviceName') {
            const name = typeof body.value === 'string' ? body.value.trim() : '';
            if (!name || name.length > 60) return json({ error: 'El nombre debe tener entre 1 y 60 caracteres' }, 400);
            if (available?.deviceName !== true) return json({ error: 'Este aparato no permite cambiar el nombre ahora.' }, 409);
            payload = { deviceName: name }; label = 'Renombrar a «' + name + '»';
          } else {
            const h = body.hours, m = body.minutes;
            if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59 || h + m === 0) return json({ error: 'Inicio diferido no válido: horas 0-23 y minutos 0-59' }, 400);
            if (!Array.isArray(available?.startTime) || !available.startTime.length) return json({ error: 'El inicio diferido no está disponible ahora.' }, 409);
            payload = { startTime: [h, m] }; label = 'Inicio diferido en ' + h + ' h ' + m + ' min';
          }
          await mieleRequest(env, writePath, payload);
          await logAct(env, user, 'Miele: ' + label);
          return json({ ok: true });
        } catch (e) {
          if (body) await logAct(env, user, 'no se confirmó una orden de Miele');
          return json({ error: e.message }, 502);
        }
      }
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
      if (path === '/tedee' || path === '/tedee/action' || path === '/tedee/history') {
        if (req.method !== (path === '/tedee/action' ? 'POST' : 'GET')) return json({ error: 'método no permitido' }, 405);
        try {
          if (path === '/tedee') return json({ configured: !!env.TEDEE_KEY, locks: env.TEDEE_KEY ? await tedeeLocks(env) : [] });
          if (path === '/tedee/history') {
            const id = new URL(req.url).searchParams.get('id');
            if (!/^[1-9]\d{0,9}$/.test(id || '') || +id > 2147483647) return json({ error: 'Cerradura de Tedee no válida' }, 400);
            return json({ events: await tedeeHistory(env, +id) });
          }
          let body;
          try { body = await req.json(); } catch { return json({ error: 'datos no válidos' }, 400); }
          const result = await tedeeCommand(env, body);
          if (result.error) return json({ error: result.error }, result.status);
          const label = { lock: 'cerrar con llave', unlock: 'abrir', unlockOnly: 'desbloquear sin abrir', pull: 'recoger el resbalón' }[body.action];
          await logAct(env, user, 'envió orden de ' + label + ' a Tedee: ' + result.lock.name);
          try {
            const orders = JSON.parse(await env.AUDIT.get('tedee_orders') || '[]');
            await env.AUDIT.put('tedee_orders', JSON.stringify([...orders.filter(o => Date.now() - o.at < 3600000), { lock: result.lock.id, at: Date.now() }].slice(-50)));
          } catch {}
          return json({ ok: true });
        } catch (e) { return json({ error: e.message }, 502); }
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
      if (path === '/velux') {
        if (!env.VELUX_USER || !env.VELUX_PASS) return json({ configured: false, homes: [] });
        try { return json({ configured: true, homes: await veluxState(env) }); }
        catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/velux/history') {
        if (!env.VELUX_USER || !env.VELUX_PASS) return json({ error: 'Velux no está conectado' }, 400);
        const q = new URL(req.url).searchParams, bridge = vxId(q.get('bridge')), mod = vxId(q.get('module'));
        if (!bridge || !mod) return json({ error: 'sensor no válido' }, 400);
        const ask = types => veluxCall(env, '/api/getmeasure', { device_id: bridge, module_id: mod, scale: '30min', type: types.join(','), date_begin: String(Math.floor(Date.now() / 1000) - 86400), optimize: 'false', real_time: 'true' }, true);
        let types = ['temperature', 'co2', 'humidity'], d;
        try { d = await ask(types); } catch { types = ['co2', 'humidity']; try { d = await ask(types); } catch (e) { return json({ error: e.message }, 502); } }
        const points = Object.entries(d.body || {}).map(([t, v]) => {
          const p = { t: +t * 1000 };
          types.forEach((k, i) => { p[k] = Array.isArray(v) && Number.isFinite(+v[i]) && v[i] !== null ? +v[i] : null; });
          if (p.temperature > 60) p.temperature /= 10;
          return p;
        }).filter(p => Number.isFinite(p.t)).sort((a, b) => a.t - b.t);
        return json({ points });
      }
      if (path === '/velux/cmd') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        if (!env.VELUX_USER || !env.VELUX_PASS) return json({ error: 'Velux no está conectado' }, 400);
        const b = await req.json().catch(() => ({}));
        const home = vxId(b.home), tz = /^[\w/+-]{1,40}$/.test(String(b.tz || '')) ? String(b.tz) : 'Europe/Madrid';
        const label = String(b.name || '').slice(0, 40);
        const covers = (Array.isArray(b.covers) ? b.covers : [b]).slice(0, 30).map(c => ({ id: vxId(c.id), bridge: vxId(c.bridge) }));
        let modules, legacy = false, act;
        if (!home) return json({ error: 'orden no válida' }, 400);
        if (b.action === 'position' && Number.isFinite(+b.position) && covers.every(c => c.id && c.bridge)) {
          const p = Math.max(0, Math.min(100, Math.round(+b.position)));
          modules = covers.map(c => ({ id: c.id, bridge: c.bridge, target_position: p })); legacy = true;
          act = (covers.length > 1 ? 'movió todas las persianas Velux' : 'movió «' + label + '»') + ' al ' + p + ' %';
        } else if (b.action === 'stop' && covers.every(c => c.id && c.bridge)) {
          modules = covers.map(c => ({ id: c.id, bridge: c.bridge, target_position: -1 })); legacy = true; act = 'paró «' + label + '»';
        } else if (b.action === 'stopall' && vxId(b.bridge)) {
          modules = [{ id: vxId(b.bridge), stop_movements: 'all' }]; act = 'paró todas las persianas Velux';
        } else if (b.action === 'silent' && covers[0].id && covers[0].bridge && typeof b.on === 'boolean') {
          modules = [{ id: covers[0].id, bridge: covers[0].bridge, silent: b.on }]; act = (b.on ? 'activó' : 'desactivó') + ' el modo silencioso de «' + label + '»';
        } else if (b.action === 'identify' && covers[0].id) {
          modules = [{ id: covers[0].id, identify: true }]; act = 'pidió a «' + label + '» que se identifique';
        } else return json({ error: 'orden no válida' }, 400);
        try { await veluxSet(env, home, tz, modules, legacy); }
        catch (e) { await logAct(env, user, 'error Velux: ' + e.message); return json({ error: e.message }, 502); }
        await logAct(env, user, act);
        return json({ ok: true });
      }
      if (path === '/notion') {
        if (req.method !== 'GET') return json({ error: 'método no permitido' }, 405);
        try { return json({ ...await notionState(env), bridge: notionBridge }); }
        catch (e) { return json({ error: e.message }, 502); }
      }
      if (path === '/notion/history') {
        if (req.method !== 'GET') return json({ error: 'método no permitido' }, 405);
        try { return json(await notionHistory(env, new URL(req.url).searchParams.get('name'))); }
        catch (e) { return json({ error: e.message }, 502); }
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
        if (!['GET', 'POST'].includes(req.method)) return json({ error: 'método no permitido' }, 405);
        if (req.method === 'GET') {
          if (env.CM_TIMER) return cmTimerCall(env, '/state');
          try { const { op } = await nukiOpener(env); return json({ active: !!(op.state && op.state.mode === 3), timerAvailable: false }); }
          catch (e) { return json({ error: e.message }, 502); }
        }
        const { active, duration, requestId } = await req.json().catch(() => ({}));
        if (typeof active !== 'boolean' || (duration !== undefined && (duration !== 60 || !active || typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId)))) return json({ error: 'datos no válidos' }, 400);
        if (env.CM_TIMER) return cmTimerCall(env, '/mode', { active, duration, requestId, user });
        if (duration !== undefined) return json({ error: 'Configura el temporizador CM_TIMER en Cloudflare antes de usar los 60 segundos.' }, 503);
        try { await nukiAction(env, active ? 6 : 7); } catch (e) { await logAct(env, user, 'error modo continuo: ' + e.message); return json({ error: e.message }, 502); }
        await logAct(env, user, active ? 'activó el modo continuo' : 'desactivó el modo continuo');
        return json({ ok: true });
      }
      if (path === '/alarm') {
        if (!auditOk(env)) return json({ error: 'falta el KV AUDIT' }, 500);
        const { days, mode, st } = await alarmLoad(env);
        if (req.method === 'GET') return json(alarmReply(days, mode, st));
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const action = (await req.json().catch(() => ({}))).action;
        if (!['on', 'off', 'stop'].includes(action)) return json({ error: 'orden no válida' }, 400);
        const next = action === 'on' ? {} : { mode: 'off' };
        const wasPending = alarmPending(mode);
        if (action === 'on') {
          next.mode = 'on';
          // A second «Activar» keeps the running countdown; if the schedule already has it on, it stays on with no countdown.
          if (mode.mode === 'on') { if (mode.at) next.at = mode.at; }
          else if (!alarmArmed(mode, days, new Date(Date.now()))) next.at = Date.now();
        }
        if (st.trig && (action === 'stop' || action === 'off')) next.stopped = st.trig.at;
        else if (mode.stopped) next.stopped = mode.stopped;
        // Repeated taps change nothing, so they must not spend the daily KV write limit.
        if (JSON.stringify(next) === JSON.stringify(mode)) return json(alarmReply(days, mode, st));
        const now = new Date(Date.now()), wasArmed = alarmArmed(mode, days, now), wasSounding = alarmSounding(st, mode, now.getTime());
        await env.AUDIT.put('alarm_mode', JSON.stringify(next));
        await logAct(env, user, action === 'on' ? 'activó la alarma' : action === 'stop' ? 'paró la alarma' : 'desactivó la alarma');
        // Everyone learns who switched it off, so a stolen session cannot silence the alarm unnoticed.
        if (action !== 'on' && (wasArmed || wasSounding)) {
          await notifySchedules(env, wasSounding ? '🔕 Alarma parada' : '💤 Alarma desactivada', (wasSounding ? 'La ha parado ' : 'La ha desactivado ') + user + ' a las ' + madridTime(now) + '.', 'alarm', { cat: 'alarm', tag: 'alarm' });
        } else if (action !== 'on' && wasPending) {
          await notifySchedules(env, '💤 Activación de la alarma cancelada', 'La ha cancelado ' + user + ' a las ' + madridTime(now) + ', durante la cuenta atrás.', 'alarm', { cat: 'alarm', tag: 'alarm-armed' });
        }
        return json(alarmReply(days, next, st));
      }
      if (path === '/cmsched') {
        if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return json({ error: 'falta el KV AUDIT' }, 500);
        if (req.method === 'GET') return env.CM_TIMER ? cmTimerCall(env, '/schedules') : json({ entries: JSON.parse(await env.AUDIT.get('cmsched') || '[]') });
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        const { entries } = await req.json();
        if (!Array.isArray(entries) || entries.length > 20) return json({ error: 'datos no válidos' }, 400);
        const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
        const clean = entries.filter(e => hm.test(e.time || '') && hm.test(e.end || '') && e.time !== e.end).map(e => ({ time: e.time, end: e.end, days: cleanDays(e.days) }));
        if (env.CM_TIMER) {
          const r = await cmTimerCall(env, '/schedules', { entries: clean });
          if (!r.ok) return r;
        } else await env.AUDIT.put('cmsched', JSON.stringify(clean));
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
        const audit = env.AUDIT && typeof env.AUDIT.get === 'function' ? JSON.parse(await env.AUDIT.get('log') || '[]') : [];
        const kindOf = a => /abrió el portal/.test(a) ? 3 : /desactivó el modo continuo/.test(a) ? 7 : /activó el modo continuo/.test(a) ? 6 : 0;
        const used = new Set();
        // Nuki records app actions under the account owner; the audit log knows which app user (or schedule) did them.
        const appUser = e => {
          const t = Date.parse(e.date);
          if (![3, 6, 7].includes(e.action) || !Number.isFinite(t)) return '';
          let best = -1, gap = 120001;
          audit.forEach((a, i) => {
            if (used.has(i) || kindOf(a.action) !== e.action) return;
            const d = Math.abs(Date.parse(a.ts) - t);
            if (d < gap) { gap = d; best = i; }
          });
          if (best < 0) return '';
          used.add(best);
          return audit[best].user === 'robot' ? 'Horario' : audit[best].user;
        };
        const VIA = { 0: 'sistema', 1: 'manual', 2: 'botón del aparato', 3: 'automático', 4: 'web', 5: 'app de Nuki', 6: 'cierre automático', 7: 'accesorio', 255: 'teclado' };
        const entries = (await g.json()).map(e => {
          // Rings and door sensor events come from the device itself, never from the account holder Nuki names.
          const mine = [224, 240, 241].includes(e.action) ? 'Robot' : appUser(e);
          const via = mine === 'Robot' ? '' : mine ? 'app Valle\'s House' : VIA[e.trigger];
          return { ts: e.date, who: mine || e.name || '', text: (ACT[e.action] || ('Acción ' + e.action)) + (via ? ' · ' + via : '') };
        });
        return json({ entries });
      }
      if (path === '/heating/fix') {
        if (req.method !== 'POST') return json({ error: 'método no permitido' }, 405);
        if (!env.AUDIT || typeof env.AUDIT.put !== 'function') return json({ error: 'falta el KV AUDIT' }, 500);
        const { temps, update } = await req.json();
        const clean = Object.fromEntries(Object.entries(temps || {}).filter(([id, v]) => /^\d+$/.test(id) && typeof v === 'number' && v >= 5 && v <= 35).slice(0, 48));
        if (!Object.keys(clean).length) return json({ error: 'datos no válidos' }, 400);
        // Un cambio manual de modo o temperatura manda sobre un horario pendiente de reintento.
        await env.AUDIT.delete('heat_retry');
        if (update === true) {
          const fix = JSON.parse(await env.AUDIT.get('heat_fix') || 'null');
          if (fix && Date.now() <= Number(fix.at) + 300000) await env.AUDIT.put('heat_fix', JSON.stringify({ at: fix.at, temps: { ...fix.temps, ...clean } }));
        } else {
          await env.AUDIT.put('heat_fix', JSON.stringify({ at: Date.now() + Number(env.HEAT_FIX_DELAY_MS ?? 75000), temps: clean }));
        }
        return json({ ok: true });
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
        const { action } = await req.json().catch(() => ({}));
        // Solo los mensajes que genera la app; el resto de Auditoría lo escribe el propio Worker.
        const ok = typeof action === 'string' && action.length <= 400 && (
          /^cambió [^\n]{1,60} a \d{1,2}\.\d°$/.test(action) ||
          /^(activó|quitó) ECO \(todas a \d{1,2}°( salvo [^\n]{1,300} por horario)?\)$/.test(action) ||
          action === 'aviso: no pudo programarse la reposición de consignas tras el cambio de modo');
        if (!ok) return json({ error: 'registro no permitido' }, 400);
        await logAct(env, user, action);
        return json({ ok: true });
      }
      if (path === '/audit') {
        if (user !== 'antonio') return json({ error: 'solo el administrador' }, 403);
        if (!env.AUDIT || typeof env.AUDIT.get !== 'function') return json({ error: 'auditoría no configurada: AUDIT debe ser un KV, no un Secret' }, 500);
        const a = JSON.parse(await env.AUDIT.get('log') || '[]');
        const manual = JSON.parse(await env.AUDIT.get('tedee_manual') || '{"entries":[]}');
        let nd = {}; try { nd = JSON.parse(await env.AUDIT.get('notion_doors') || '{}'); } catch {}
        const doorLog = (Array.isArray(nd?._h) ? nd._h : []).filter(x => x && Number.isFinite(x.ts)).map(x => ({ ts: new Date(x.ts).toISOString(), user: 'Notion', action: String(x.a).slice(0, 160) }));
        return json({ entries: [...a.reverse(), ...(manual.entries || []).map(e => ({ ...e, user: auditUser(e.user) })), ...doorLog].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)) });
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    if (NOTION_CRONS.includes(event.cron)) return ctx.waitUntil(watchNotion(env, event.scheduledTime));
    ctx.waitUntil(Promise.all([watchNotionAlive(env), runSchedules(env), runCmSchedules(env), watchRing(env), collectTedeeManual(env), watchFreezer(env), watchCo2(env), watchBatteries(env), watchDoorNight(env), watchPower(env), watchOnline(env), watchUponor(env), watchMiele(env), watchAlarm(env)]));
  }
};
