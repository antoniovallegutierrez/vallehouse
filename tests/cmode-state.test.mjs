import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const source = await readFile(new URL('../worker.js', import.meta.url), 'utf8');
const { default: worker, ContinuousModeTimer, newSession, newStep } = await import(
  'data:text/javascript;base64,' + Buffer.from(source + '\nexport { newSession, newStep };').toString('base64')
);

function setup(t) {
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  const records = new Map([['webauthn:cred:qa', JSON.stringify({ user: 'qa' })]]);
  const env = {
    USERS: 'qa:synthetic-only', NUKI_TOKEN: 'synthetic-only', UPONOR_PW: 'synthetic-only',
    AUDIT: {
      get: async key => records.get(key) ?? null,
      put: async (key, value) => { records.set(key, value); },
      delete: async key => records.delete(key)
    }
  };
  const saved = new Map();
  const storage = {
    alarmAt: null,
    get: async key => structuredClone(saved.get(key)),
    put: async (key, value) => { saved.set(key, structuredClone(value)); },
    delete: async key => saved.delete(key),
    async setAlarm(at) { this.alarmAt = at; },
    async deleteAlarm() { this.alarmAt = null; }
  };
  let queue = Promise.resolve();
  const ctx = {
    storage,
    blockConcurrencyWhile(fn) {
      const next = queue.then(fn);
      queue = next.catch(() => {});
      return next;
    }
  };
  const object = new ContinuousModeTimer(ctx, env);
  env.CM_TIMER = { idFromName: name => name, get: () => ({ fetch: req => object.fetch(req) }) };
  const nuki = { mode: 2, readFailure: false, failReadsAfterOn: false, missing: false, actions: [] };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    assert.equal(url.origin, 'https://api.nuki.io');
    if (url.pathname === '/smartlock') {
      if (nuki.readFailure) throw new Error('simulated read outage');
      return Response.json(nuki.missing ? [] : [{ type: 2, smartlockId: 42, state: { mode: nuki.mode } }]);
    }
    assert.equal(url.pathname, '/smartlock/42/action');
    const { action } = JSON.parse(init.body);
    assert.ok(action === 6 || action === 7);
    nuki.actions.push(action);
    nuki.mode = action === 6 ? 3 : 2;
    if (action === 6 && nuki.failReadsAfterOn) nuki.readFailure = true;
    return new Response(null, { status: 204 });
  };
  return {
    storage, object, nuki,
    async call(body) {
      const user = 'qa';
      const headers = {
        'content-type': 'application/json',
        authorization: 'Bearer ' + await newSession(env, user, 'qa'),
        'x-step': (await newStep(env, user)).step
      };
      const response = await worker.fetch(new Request('https://api.vallehouse.app/cmode', {
        method: body === undefined ? 'GET' : 'POST', headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      }), env);
      return { status: response.status, data: await response.json() };
    },
    start() { return this.call({ active: true, duration: 60, requestId: crypto.randomUUID() }); }
  };
}

test('unavailable Nuki preserves timer metadata with an unknown physical state', async t => {
  const h = setup(t);
  const started = await h.start();
  const cutoff = h.storage.alarmAt;
  h.nuki.readFailure = true;
  const result = await h.call();
  assert.equal(result.status, 200);
  assert.equal(result.data.active, null);
  assert.equal(result.data.timerAvailable, true);
  assert.equal(result.data.timer.id, started.data.timer.id);
  assert.equal(result.data.timer.expiresAt, started.data.timer.expiresAt);
  assert.ok(result.data.timer.remainingMs > 0 && result.data.timer.remainingMs <= 60000);
  assert.match(result.data.stateError, /sin confirmar/);
  assert.equal(result.data.error, undefined);
  assert.equal(h.storage.alarmAt, cutoff);
  assert.deepEqual(h.nuki.actions, [6]);
});

test('unknown Nuki mode does not hide an existing timer or claim deactivation', async t => {
  const h = setup(t);
  await h.start();
  h.nuki.mode = 0;
  const result = await h.call();
  assert.equal(result.status, 200);
  assert.equal(result.data.active, null);
  assert.ok(result.data.timer);
  assert.ok(result.data.stateError);
});

test('an Opener missing from the Nuki list does not erase persistent timer metadata', async t => {
  const h = setup(t);
  await h.start();
  h.nuki.missing = true;
  const result = await h.call();
  assert.equal(result.status, 200);
  assert.equal(result.data.active, null);
  assert.ok(result.data.timer);
});

test('a failed state read immediately after ON still returns the newly persisted timer', async t => {
  const h = setup(t);
  h.nuki.failReadsAfterOn = true;
  const result = await h.start();
  assert.equal(result.status, 200);
  assert.equal(result.data.active, null);
  assert.equal(result.data.timer.phase, 'running');
  assert.ok(h.storage.alarmAt);
  assert.deepEqual(h.nuki.actions, [6]);
});

test('stop sends OFF to the saved Opener during an outage and preserves confirmation retries', async t => {
  const h = setup(t);
  const started = await h.start();
  h.nuki.readFailure = true;
  const result = await h.call({ active: false });
  assert.equal(result.status, 200);
  assert.deepEqual(h.nuki.actions, [6, 7]);
  assert.equal(result.data.active, null);
  assert.equal(result.data.timer.id, started.data.timer.id);
  assert.equal(result.data.timer.phase, 'stopping');
  assert.match(result.data.timer.error, /pendiente/);
  assert.ok(h.storage.alarmAt);
});

test('state recovery confirms OFF, removes the timer and clears the temporary warning', async t => {
  const h = setup(t);
  await h.start();
  h.nuki.readFailure = true;
  await h.call({ active: false });
  h.nuki.readFailure = false;
  await h.object.alarm();
  const result = await h.call();
  assert.equal(result.status, 200);
  assert.equal(result.data.active, false);
  assert.equal(result.data.timer, null);
  assert.equal(result.data.stateError, undefined);
  assert.equal(h.storage.alarmAt, null);
});

test('an unavailable Nuki without a timer remains an error and cannot activate anything', async t => {
  const h = setup(t);
  h.nuki.readFailure = true;
  assert.equal((await h.call()).status, 502);
  assert.equal((await h.start()).status, 502);
  assert.deepEqual(h.nuki.actions, []);
  assert.equal(h.storage.alarmAt, null);
});

test('a timer storage failure is not presented as a successful partial snapshot', async t => {
  const h = setup(t);
  await h.start();
  h.storage.get = async key => {
    if (key === 'timer') throw new Error('simulated storage failure');
  };
  assert.equal((await h.call()).status, 502);
});
