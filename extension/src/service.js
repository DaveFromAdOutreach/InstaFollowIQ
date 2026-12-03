/*
 * InstaFollowIQ: profile lookup service.
 *
 * Resolves a username to its follower count with, in order of preference:
 *   1. an in-memory cache for this page,
 *   2. chrome.storage.local (shared by every tab, expires after cacheHours),
 *   3. Instagram's own web endpoint, through a small throttled queue.
 *
 * All dependencies (fetch, storage, clock, timers) are injected so the queue
 * and backoff logic can be tested in Node without a browser.
 */
(function (root) {
  'use strict';

  const IFIQ = (root.IFIQ = root.IFIQ || {});

  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;

  // Public app id the instagram.com web client sends with its own API calls.
  const APP_ID = '936619743392459';
  const ENDPOINT = '/api/v1/users/web_profile_info/?username=';
  const LAST_PRUNE_KEY = 'lastPrune';
  const RATE_LIMIT_MESSAGE_RE = /wait a few minutes|try again later|rate.?limit|too many requests/i;

  class LookupError extends Error {
    /** kind: 'cancelled' | 'auth' | 'network' | 'http' | 'parse' */
    constructor(kind, message) {
      super(message || kind);
      this.name = 'LookupError';
      this.kind = kind;
    }
  }

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function encodeEntry(e) {
    if (e.missing) return { m: 1, t: e.fetchedAt };
    return { f: e.followers, v: e.verified ? 1 : 0, pr: e.isPrivate ? 1 : 0, n: e.fullName || '', t: e.fetchedAt };
  }

  function decodeEntry(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.t !== 'number') return null;
    if (raw.m) return { missing: true, fetchedAt: raw.t };
    if (typeof raw.f !== 'number') return null;
    return {
      missing: false,
      followers: raw.f,
      verified: Boolean(raw.v),
      isPrivate: Boolean(raw.pr),
      fullName: typeof raw.n === 'string' ? raw.n : '',
      fetchedAt: raw.t,
    };
  }

  function createProfileService(options) {
    const opts = Object.assign(
      {
        origin: '',
        maxConcurrent: 2,
        minGapMs: 600, // spacing between request starts
        cacheTtlMs: 24 * HOUR,
        missingTtlMs: 6 * HOUR, // remember "no such user" for less time
        baseCooldownMs: 2 * MINUTE, // first rate-limit pause; doubles per strike
        maxCooldownMs: 60 * MINUTE,
        strikeResetMs: 6 * HOUR, // strikes are forgotten after this long without a new one
        pruneEveryMs: 12 * HOUR,
        maxCachedProfiles: 20000,
        now: () => Date.now(),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (id) => clearTimeout(id),
        isWanted: () => true,
      },
      options
    );
    const { fetchFn, storage } = opts;
    if (typeof fetchFn !== 'function') throw new TypeError('fetchFn is required');
    if (!storage) throw new TypeError('storage is required');

    const PREFIX = IFIQ.STORAGE_KEYS.profilePrefix;
    const META_KEY = IFIQ.STORAGE_KEYS.meta;

    const memory = new Map(); // username -> entry
    const inflight = new Map(); // username -> deferred
    const queue = []; // usernames waiting for a network slot
    const listeners = new Set();
    const stats = { requests: 0, cacheHits: 0 };

    let cacheTtlMs = opts.cacheTtlMs;
    let active = 0;
    let lastStartAt = -Infinity;
    let pumpTimer = null;
    let cooldown = { until: 0, strikes: 0, lastStrikeAt: 0 };
    let probing = false; // after a pause, send one request at a time until one succeeds
    let authFailed = false;

    function isFresh(entry) {
      const ttl = entry.missing ? Math.min(opts.missingTtlMs, cacheTtlMs) : cacheTtlMs;
      return opts.now() - entry.fetchedAt < ttl;
    }

    function getState() {
      return {
        cooldownUntil: cooldown.until,
        strikes: cooldown.strikes,
        authFailed,
        queued: queue.length,
        active,
        requests: stats.requests,
        cacheHits: stats.cacheHits,
      };
    }

    function notify() {
      const state = getState();
      for (const fn of listeners) {
        try {
          fn(state);
        } catch (_) {
          /* a listener's failure must not break the queue */
        }
      }
    }

    function settle(username, entry) {
      const job = inflight.get(username);
      if (!job) return;
      inflight.delete(username);
      job.resolve(entry);
    }

    function fail(username, error) {
      const job = inflight.get(username);
      if (!job) return;
      inflight.delete(username);
      job.reject(error);
    }

    async function readStored(username) {
      try {
        const key = PREFIX + username;
        const res = await storage.get(key);
        return decodeEntry(res && res[key]);
      } catch (_) {
        return null;
      }
    }

    function remember(username, entry) {
      memory.set(username, entry);
      Promise.resolve()
        .then(() => storage.set({ [PREFIX + username]: encodeEntry(entry) }))
        .catch(() => {});
    }

    function persistMeta() {
      const meta = { cooldownUntil: cooldown.until, strikes: cooldown.strikes, lastStrikeAt: cooldown.lastStrikeAt };
      Promise.resolve()
        .then(() => storage.set({ [META_KEY]: meta }))
        .catch(() => {});
    }

    function enterCooldown() {
      const t = opts.now();
      // Parallel requests that hit the same limit count as one strike.
      if (t < cooldown.until) return;
      const prior = t - cooldown.lastStrikeAt > opts.strikeResetMs ? 0 : cooldown.strikes;
      const strikes = prior + 1;
      const wait = Math.min(opts.maxCooldownMs, opts.baseCooldownMs * Math.pow(2, strikes - 1));
      cooldown = { until: t + wait, strikes, lastStrikeAt: t };
      probing = true;
      persistMeta();
      notify();
    }

    function schedulePump(ms) {
      if (pumpTimer !== null) return;
      pumpTimer = opts.setTimer(() => {
        pumpTimer = null;
        pump();
      }, Math.max(0, ms));
    }

    function reschedule() {
      if (pumpTimer !== null) {
        opts.clearTimer(pumpTimer);
        pumpTimer = null;
      }
      pump();
    }

    function pump() {
      if (pumpTimer !== null) return;
      while (active < (probing ? 1 : opts.maxConcurrent) && queue.length > 0) {
        const t = opts.now();
        const readyAt = Math.max(cooldown.until, lastStartAt + opts.minGapMs);
        if (t < readyAt) {
          schedulePump(readyAt - t);
          return;
        }
        const username = queue.shift();
        if (!opts.isWanted(username)) {
          fail(username, new LookupError('cancelled', 'No longer on screen'));
          continue;
        }
        lastStartAt = t;
        active++;
        fetchProfile(username)
          .catch((err) => fail(username, new LookupError('network', String((err && err.message) || err))))
          .finally(() => {
            active--;
            pump();
          });
      }
    }

    function classify(res, json) {
      const message = json && typeof json === 'object' ? String(json.message || json.feedback_message || '') : '';
      if (res.status === 429 || RATE_LIMIT_MESSAGE_RE.test(message) || (json && json.spam === true)) return 'rate-limit';
      if (res.status === 404) return 'missing';
      if (res.redirected && /\/(accounts\/login|challenge)\b/.test(res.url || '')) return 'auth';
      if (res.status === 401 || res.status === 403 || (json && json.require_login === true)) return 'auth';
      if (!res.ok) return 'http';
      if (!json) return 'parse';
      if (json.data && json.data.user === null) return 'missing';
      return 'ok';
    }

    function failEverything(error) {
      queue.length = 0;
      for (const username of Array.from(inflight.keys())) fail(username, error);
    }

    /** A success only proves the limit has lifted if the request began after the pause. */
    function noteSuccess(startedAt) {
      if (probing && startedAt >= cooldown.until) probing = false;
    }

    async function fetchProfile(username) {
      const startedAt = opts.now();
      stats.requests++;
      let res;
      try {
        res = await fetchFn(opts.origin + ENDPOINT + encodeURIComponent(username), {
          method: 'GET',
          credentials: 'include',
          headers: {
            Accept: 'application/json',
            'X-IG-App-ID': APP_ID,
            'X-Requested-With': 'XMLHttpRequest',
          },
        });
      } catch (err) {
        fail(username, new LookupError('network', String((err && err.message) || err)));
        return;
      }

      let json = null;
      try {
        const text = await res.text();
        json = text ? JSON.parse(text) : null;
      } catch (_) {
        json = null;
      }

      switch (classify(res, json)) {
        case 'rate-limit':
          enterCooldown();
          queue.unshift(username); // keep the caller waiting; retried after the pause
          return;
        case 'missing':
          {
            noteSuccess(startedAt);
            const entry = { missing: true, fetchedAt: opts.now() };
            remember(username, entry);
            settle(username, entry);
          }
          return;
        case 'auth':
          authFailed = true;
          failEverything(new LookupError('auth', 'Instagram needs you to log in'));
          notify();
          return;
        case 'http':
          fail(username, new LookupError('http', `HTTP ${res.status}`));
          return;
        case 'parse':
          fail(username, new LookupError('parse', 'Unexpected response from Instagram'));
          return;
        default: {
          const profile = IFIQ.parseProfileResponse(json);
          if (!profile) {
            fail(username, new LookupError('parse', 'Response had no follower count'));
            return;
          }
          noteSuccess(startedAt);
          const entry = Object.assign({ missing: false, fetchedAt: opts.now() }, profile);
          remember(username, entry);
          settle(username, entry);
        }
      }
    }

    /** Synchronous memory-cache read. Returns a fresh entry or null. */
    function peek(name) {
      const entry = memory.get(String(name).toLowerCase());
      return entry && isFresh(entry) ? entry : null;
    }

    /** Resolves to an entry ({missing:true} or {followers,...}); rejects with LookupError. */
    function lookup(name) {
      const username = String(name).toLowerCase();
      const cached = peek(username);
      if (cached) {
        stats.cacheHits++;
        return Promise.resolve(cached);
      }
      const pending = inflight.get(username);
      if (pending) return pending.promise;
      if (authFailed) return Promise.reject(new LookupError('auth', 'Instagram needs you to log in'));

      const job = deferred();
      inflight.set(username, job);
      readStored(username).then((stored) => {
        if (inflight.get(username) !== job) return; // settled elsewhere meanwhile
        if (stored && isFresh(stored)) {
          memory.set(username, stored);
          stats.cacheHits++;
          settle(username, stored);
        } else {
          queue.push(username);
          pump();
        }
      });
      return job.promise;
    }

    /** Applies rate-limit state written by another tab (or at startup). */
    function applyMeta(meta) {
      if (!meta || typeof meta !== 'object') return;
      const next = {
        until: Number(meta.cooldownUntil) || 0,
        strikes: Number(meta.strikes) || 0,
        lastStrikeAt: Number(meta.lastStrikeAt) || 0,
      };
      const changed = next.until !== cooldown.until;
      cooldown = next;
      if (next.until > opts.now()) probing = true;
      if (changed) {
        reschedule();
        notify();
      }
    }

    async function init() {
      try {
        const res = await storage.get(META_KEY);
        applyMeta(res && res[META_KEY]);
      } catch (_) {
        /* start with no cooldown */
      }
    }

    /** Deletes expired profiles, and the oldest ones past maxCachedProfiles. */
    async function prune() {
      const all = (await storage.get(null)) || {};
      const remove = [];
      const keep = [];
      for (const [key, value] of Object.entries(all)) {
        if (!key.startsWith(PREFIX)) continue;
        const entry = decodeEntry(value);
        if (!entry || !isFresh(entry)) remove.push(key);
        else keep.push([key, entry.fetchedAt]);
      }
      if (keep.length > opts.maxCachedProfiles) {
        keep.sort((a, b) => a[1] - b[1]);
        for (const [key] of keep.slice(0, keep.length - opts.maxCachedProfiles)) remove.push(key);
      }
      if (remove.length) await storage.remove(remove);
      return remove.length;
    }

    /** Runs prune() if it has not run in the last pruneEveryMs (across tabs). */
    async function maybePrune() {
      const res = await storage.get(LAST_PRUNE_KEY);
      const last = Number(res && res[LAST_PRUNE_KEY]) || 0;
      if (opts.now() - last < opts.pruneEveryMs) return 0;
      await storage.set({ [LAST_PRUNE_KEY]: opts.now() });
      return prune();
    }

    return {
      lookup,
      peek,
      init,
      applyMeta,
      prune,
      maybePrune,
      getState,
      setCacheTtl(ms) {
        if (ms > 0) cacheTtlMs = ms;
      },
      forget(name) {
        memory.delete(String(name).toLowerCase());
      },
      onChange(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
  }

  Object.assign(IFIQ, { createProfileService, LookupError, APP_ID, PROFILE_ENDPOINT: ENDPOINT, encodeEntry, decodeEntry });

  if (typeof module === 'object' && module.exports) module.exports = IFIQ;
})(typeof globalThis !== 'undefined' ? globalThis : this);
