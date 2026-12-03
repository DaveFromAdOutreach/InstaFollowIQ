'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

require('../../extension/src/shared.js');
const IFIQ = require('../../extension/src/service.js');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const flush = async () => {
  for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r));
};

function createClock(start = 1_700_000_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        await flush();
        let next = null;
        for (const [id, t] of timers) if (t.at <= target && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = target;
      await flush();
    },
  };
}

function createStorage(initial = {}) {
  const data = JSON.parse(JSON.stringify(initial));
  return {
    data,
    async get(keys) {
      if (keys === null) return JSON.parse(JSON.stringify(data));
      const out = {};
      for (const k of [].concat(keys)) if (k in data) out[k] = JSON.parse(JSON.stringify(data[k]));
      return out;
    },
    async set(items) {
      Object.assign(data, JSON.parse(JSON.stringify(items)));
    },
    async remove(keys) {
      for (const k of [].concat(keys)) delete data[k];
    },
  };
}

function response({ status = 200, body = null, redirected = false, url = '' } = {}) {
  const text = typeof body === 'string' ? body : body == null ? '' : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, redirected, url, text: async () => text };
}

const profile = (count, user = {}) => ({
  status: 200,
  body: { data: { user: Object.assign({ edge_followed_by: { count }, is_verified: false, is_private: false, full_name: '' }, user) }, status: 'ok' },
});

function setup({ handler, storage, clockStart, ...opts } = {}) {
  const clock = createClock(clockStart);
  const store = storage || createStorage();
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchFn = async (url, init) => {
    const username = new URL(url, 'https://www.instagram.com').searchParams.get('username');
    calls.push({ url, init, username, at: clock.now() });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return response(await (handler || (() => profile(100)))(username, calls.length, clock));
    } finally {
      inFlight--;
    }
  };
  const svc = IFIQ.createProfileService({
    minGapMs: 0,
    fetchFn,
    storage: store,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...opts,
  });
  return { svc, clock, store, calls, get maxInFlight() { return maxInFlight; } };
}

/** Tracks a promise's outcome without awaiting it. */
function track(promise) {
  const t = { done: false, value: undefined, error: undefined };
  promise.then(
    (v) => Object.assign(t, { done: true, value: v }),
    (e) => Object.assign(t, { done: true, error: e })
  );
  return t;
}

test('fetches a profile once, then serves it from memory and storage', async () => {
  const { svc, store, calls, clock } = setup({ handler: () => profile(1234, { is_verified: true, full_name: 'Jane' }) });
  const entry = await svc.lookup('Jane');
  assert.equal(entry.followers, 1234);
  assert.equal(entry.verified, true);
  assert.equal(entry.fullName, 'Jane');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/v1\/users\/web_profile_info\/\?username=jane$/);
  assert.equal(calls[0].init.headers['X-IG-App-ID'], IFIQ.APP_ID);
  assert.equal(calls[0].init.credentials, 'include');

  await flush();
  assert.deepEqual(store.data['p:jane'], { f: 1234, v: 1, pr: 0, n: 'Jane', t: clock.now() });

  assert.equal((await svc.lookup('jane')).followers, 1234);
  assert.equal(svc.peek('JANE').followers, 1234);
  assert.equal(calls.length, 1);
});

test('uses a fresh stored entry without touching the network', async () => {
  const clockStart = 1_700_000_000_000;
  const storage = createStorage({ 'p:bob': { f: 50, v: 0, pr: 1, n: '', t: clockStart - HOUR } });
  const { svc, calls } = setup({ storage, clockStart });
  const entry = await svc.lookup('bob');
  assert.equal(entry.followers, 50);
  assert.equal(entry.isPrivate, true);
  assert.equal(calls.length, 0);
});

test('refetches when the stored entry is older than the cache period', async () => {
  const clockStart = 1_700_000_000_000;
  const storage = createStorage({ 'p:bob': { f: 50, t: clockStart - 25 * HOUR } });
  const { svc, calls } = setup({ storage, clockStart, handler: () => profile(75) });
  assert.equal((await svc.lookup('bob')).followers, 75);
  assert.equal(calls.length, 1);
});

test('setCacheTtl shortens how long entries count as fresh', async () => {
  const clockStart = 1_700_000_000_000;
  const storage = createStorage({ 'p:bob': { f: 50, t: clockStart - 7 * HOUR } });
  const { svc, calls } = setup({ storage, clockStart, handler: () => profile(75) });
  svc.setCacheTtl(6 * HOUR);
  assert.equal((await svc.lookup('bob')).followers, 75);
  assert.equal(calls.length, 1);
});

test('concurrent lookups for one user share a single request', async () => {
  const { svc, calls } = setup({ handler: () => profile(9) });
  const [a, b, c] = await Promise.all([svc.lookup('x'), svc.lookup('X'), svc.lookup('x')]);
  assert.equal(calls.length, 1);
  assert.equal(a, b);
  assert.equal(b, c);
});

test('never runs more than maxConcurrent requests and spaces their starts', async () => {
  const ctx = setup({
    maxConcurrent: 2,
    minGapMs: 600,
    handler: (u, n, clock) => new Promise((r) => clock.setTimer(() => r(profile(n)), 1500)),
  });
  const results = ['a', 'b', 'c', 'd', 'e'].map((u) => track(ctx.svc.lookup(u)));
  await ctx.clock.advance(20_000);
  assert.ok(results.every((r) => r.done && !r.error));
  assert.equal(ctx.calls.length, 5);
  assert.equal(ctx.maxInFlight, 2);
  for (let i = 1; i < ctx.calls.length; i++) assert.ok(ctx.calls[i].at - ctx.calls[i - 1].at >= 600);
});

test('HTTP 429 pauses all lookups, then probes with one request and backs off exponentially', async () => {
  let n = 0;
  const ctx = setup({ maxConcurrent: 2, handler: () => (++n <= 2 ? { status: 429, body: {} } : profile(42)) });
  const t0 = ctx.clock.now();
  const result = track(ctx.svc.lookup('a'));
  await flush();
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.svc.getState().cooldownUntil, t0 + 2 * MIN);
  assert.deepEqual(ctx.store.data.meta, { cooldownUntil: t0 + 2 * MIN, strikes: 1, lastStrikeAt: t0 });

  const other = track(ctx.svc.lookup('b'));
  await ctx.clock.advance(2 * MIN - 1);
  assert.equal(ctx.calls.length, 1, 'nothing is sent during the pause');

  await ctx.clock.advance(1);
  assert.equal(ctx.calls.length, 2, 'a single probe request once the pause ends');
  assert.equal(ctx.calls[1].username, 'a', 'the request that hit the limit goes first');
  assert.equal(ctx.svc.getState().strikes, 2);
  assert.equal(ctx.svc.getState().cooldownUntil, t0 + 2 * MIN + 4 * MIN, 'second strike doubles the pause');

  await ctx.clock.advance(4 * MIN);
  assert.ok(result.done && result.value.followers === 42);
  assert.ok(other.done && other.value.followers === 42);
  assert.equal(ctx.calls.length, 4);
});

test('after a successful probe, full concurrency returns', async () => {
  let n = 0;
  const ctx = setup({
    maxConcurrent: 2,
    handler: (u, i, clock) => (++n === 1 ? { status: 429 } : new Promise((r) => clock.setTimer(() => r(profile(1)), 1000))),
  });
  track(ctx.svc.lookup('a'));
  await flush();
  ['b', 'c', 'd'].forEach((u) => track(ctx.svc.lookup(u)));
  await ctx.clock.advance(2 * MIN);
  assert.deepEqual(ctx.calls.map((c) => c.username), ['a', 'a'], 'one probe after the pause');
  await ctx.clock.advance(1000);
  assert.deepEqual(ctx.calls.map((c) => c.username), ['a', 'a', 'b', 'c'], 'two in parallel once the probe succeeded');
});

test('a success that started before the pause does not end probing', async () => {
  const ctx = setup({
    maxConcurrent: 2,
    handler: (u, i, clock) =>
      u === 'a' && i === 1 ? { status: 429 } : new Promise((r) => clock.setTimer(() => r(profile(1)), 1000)),
  });
  ['a', 'b', 'c', 'd'].forEach((u) => track(ctx.svc.lookup(u)));
  await flush();
  assert.deepEqual(ctx.calls.map((c) => c.username), ['a', 'b']);
  await ctx.clock.advance(2 * MIN); // b succeeds during the pause; it began before it
  assert.deepEqual(ctx.calls.map((c) => c.username), ['a', 'b', 'a'], 'still a single probe');
});

test('strikes are forgotten after strikeResetMs', async () => {
  const clockStart = 1_700_000_000_000;
  const storage = createStorage({ meta: { cooldownUntil: 0, strikes: 4, lastStrikeAt: clockStart - 7 * HOUR } });
  let n = 0;
  const ctx = setup({ storage, clockStart, handler: () => (++n === 1 ? { status: 429 } : profile(1)) });
  await ctx.svc.init();
  track(ctx.svc.lookup('a'));
  await flush();
  assert.equal(ctx.svc.getState().strikes, 1);
  assert.equal(ctx.svc.getState().cooldownUntil, clockStart + 2 * MIN);
});

test('pause length is capped at maxCooldownMs', async () => {
  const clockStart = 1_700_000_000_000;
  const storage = createStorage({ meta: { cooldownUntil: 0, strikes: 10, lastStrikeAt: clockStart - MIN } });
  const ctx = setup({ storage, clockStart, handler: () => ({ status: 429 }) });
  await ctx.svc.init();
  track(ctx.svc.lookup('a'));
  await flush();
  assert.equal(ctx.svc.getState().cooldownUntil, clockStart + HOUR);
});

test('"Please wait a few minutes" with a 401 counts as a rate limit, not a logout', async () => {
  let n = 0;
  const ctx = setup({
    handler: () =>
      ++n === 1 ? { status: 401, body: { message: 'Please wait a few minutes before you try again.', require_login: true, status: 'fail' } } : profile(5),
  });
  const result = track(ctx.svc.lookup('a'));
  await flush();
  assert.equal(ctx.svc.getState().authFailed, false);
  assert.ok(ctx.svc.getState().cooldownUntil > ctx.clock.now());
  await ctx.clock.advance(2 * MIN);
  assert.equal(result.value.followers, 5);
});

test('404 and null users are remembered as missing', async () => {
  const ctx = setup({ handler: (u) => (u === 'gone' ? { status: 404, body: { status: 'fail' } } : { status: 200, body: { data: { user: null } } }) });
  assert.deepEqual(await ctx.svc.lookup('gone'), { missing: true, fetchedAt: ctx.clock.now() });
  assert.equal((await ctx.svc.lookup('nulled')).missing, true);
  await flush();
  assert.equal(ctx.store.data['p:gone'].m, 1);
  await ctx.svc.lookup('gone');
  assert.equal(ctx.calls.length, 2);
});

test('a logged-out response fails every pending and future lookup with kind "auth"', async () => {
  const ctx = setup({
    maxConcurrent: 1,
    handler: (u) => (u === 'a' ? { status: 401, body: { require_login: true, message: '' } } : profile(1)),
  });
  const a = track(ctx.svc.lookup('a'));
  const b = track(ctx.svc.lookup('b'));
  await ctx.clock.advance(5000);
  assert.equal(a.error.kind, 'auth');
  assert.equal(b.error.kind, 'auth');
  await assert.rejects(ctx.svc.lookup('c'), (e) => e.kind === 'auth');
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.svc.getState().authFailed, true);
});

test('a redirect to the login page counts as logged out', async () => {
  const ctx = setup({ handler: () => ({ status: 200, body: '<html>login</html>', redirected: true, url: 'https://www.instagram.com/accounts/login/?next=x' }) });
  await assert.rejects(ctx.svc.lookup('a'), (e) => e.kind === 'auth');
});

test('server errors reject with kind "http" and are not cached', async () => {
  let n = 0;
  const ctx = setup({ minGapMs: 0, handler: () => (++n === 1 ? { status: 500 } : profile(3)) });
  await assert.rejects(ctx.svc.lookup('a'), (e) => e.kind === 'http' && /500/.test(e.message));
  assert.equal((await ctx.svc.lookup('a')).followers, 3);
});

test('non-JSON success bodies reject with kind "parse"', async () => {
  const ctx = setup({ handler: () => ({ status: 200, body: '<html></html>' }) });
  await assert.rejects(ctx.svc.lookup('a'), (e) => e.kind === 'parse');
});

test('network failures reject with kind "network"', async () => {
  const ctx = setup({
    handler: () => {
      throw new TypeError('Failed to fetch');
    },
  });
  await assert.rejects(ctx.svc.lookup('a'), (e) => e.kind === 'network');
});

test('lookups for users no longer on screen are cancelled before any request', async () => {
  const wanted = new Set(['keep']);
  const ctx = setup({ isWanted: (u) => wanted.has(u) });
  await assert.rejects(ctx.svc.lookup('gone'), (e) => e.kind === 'cancelled');
  assert.equal((await ctx.svc.lookup('keep')).followers, 100);
  assert.deepEqual(ctx.calls.map((c) => c.username), ['keep']);
});

test('a pause written by another tab is honoured and can be lifted', async () => {
  const ctx = setup();
  ctx.svc.applyMeta({ cooldownUntil: ctx.clock.now() + 10 * MIN, strikes: 1, lastStrikeAt: ctx.clock.now() });
  const result = track(ctx.svc.lookup('a'));
  await ctx.clock.advance(MIN);
  assert.equal(ctx.calls.length, 0);
  ctx.svc.applyMeta({ cooldownUntil: 0, strikes: 1, lastStrikeAt: ctx.clock.now() });
  await flush();
  assert.equal(ctx.calls.length, 1);
  assert.equal(result.value.followers, 100);
});

test('onChange reports pauses to listeners', async () => {
  const ctx = setup({ handler: () => ({ status: 429 }) });
  const seen = [];
  ctx.svc.onChange((s) => seen.push(s.cooldownUntil));
  track(ctx.svc.lookup('a'));
  await flush();
  assert.deepEqual(seen, [ctx.clock.now() + 2 * MIN]);
});

test('prune drops expired profiles and the oldest beyond the cap', async () => {
  const now = 1_700_000_000_000;
  const storage = createStorage({
    'p:old': { f: 1, t: now - 30 * HOUR },
    'p:a': { f: 1, t: now - 3 * HOUR },
    'p:b': { f: 1, t: now - 2 * HOUR },
    'p:c': { f: 1, t: now - 1 * HOUR },
    'p:gone': { m: 1, t: now - 7 * HOUR },
    'p:junk': 'nope',
    settings: { enabled: true },
  });
  const ctx = setup({ storage, clockStart: now, maxCachedProfiles: 2 });
  assert.equal(await ctx.svc.prune(), 4);
  assert.deepEqual(Object.keys(ctx.store.data).sort(), ['p:b', 'p:c', 'settings']);
});

test('maybePrune runs at most once per pruneEveryMs', async () => {
  const now = 1_700_000_000_000;
  const storage = createStorage({ 'p:old': { f: 1, t: now - 30 * HOUR } });
  const ctx = setup({ storage, clockStart: now });
  assert.equal(await ctx.svc.maybePrune(), 1);
  ctx.store.data['p:old2'] = { f: 1, t: now - 30 * HOUR };
  assert.equal(await ctx.svc.maybePrune(), 0);
  await ctx.clock.advance(13 * HOUR);
  assert.equal(await ctx.svc.maybePrune(), 1);
});

test('encodeEntry and decodeEntry round-trip', () => {
  const e = { missing: false, followers: 7, verified: true, isPrivate: false, fullName: 'Z', fetchedAt: 5 };
  assert.deepEqual(IFIQ.decodeEntry(IFIQ.encodeEntry(e)), e);
  assert.deepEqual(IFIQ.decodeEntry(IFIQ.encodeEntry({ missing: true, fetchedAt: 9 })), { missing: true, fetchedAt: 9 });
  assert.equal(IFIQ.decodeEntry({ f: 'x', t: 1 }), null);
  assert.equal(IFIQ.decodeEntry(undefined), null);
});
