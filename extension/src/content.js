/*
 * InstaFollowIQ: content script.
 *
 * Watches instagram.com for post and reel views, finds comment authors, and
 * places a follower-count badge after each name. Counts are looked up only
 * when a badge scrolls into view, and each username is fetched at most once
 * per cache period no matter how many times it appears.
 */
(function () {
  'use strict';

  const IFIQ = globalThis.IFIQ;
  if (!IFIQ || !IFIQ.dom || !IFIQ.createProfileService || IFIQ.contentStarted) return;
  IFIQ.contentStarted = true;

  const KEYS = IFIQ.STORAGE_KEYS;
  const BADGE_CLASS = IFIQ.dom.BADGE_CLASS;
  const HOUR = 60 * 60 * 1000;
  const SCAN_THROTTLE_MS = 120;
  const ERROR_RETRY_MS = 60 * 1000;
  const PRUNE_DELAY_MS = 15 * 1000;

  let settings = IFIQ.normalizeSettings(null);
  let alive = true;
  let scanTimer = 0;
  let cooldownTimer = 0;
  let theme = '';

  const records = new Set(); // { anchor, badge, username, visible, key }
  const recordByAnchor = new WeakMap();
  const recordByBadge = new WeakMap();
  const recordsByUser = new Map(); // username -> Set<record>
  const userStates = new Map(); // username -> { state, profile?, error?, at }

  const service = IFIQ.createProfileService({
    origin: location.origin,
    fetchFn: (url, init) => fetch(url, init),
    storage: {
      get: (keys) => chrome.storage.local.get(keys),
      set: (items) => chrome.storage.local.set(items),
      remove: (keys) => chrome.storage.local.remove(keys),
    },
    isWanted: isUserVisible,
    cacheTtlMs: settings.cacheHours * HOUR,
  });

  const io = new IntersectionObserver(onIntersect, { rootMargin: '200px 0px' });
  const mo = new MutationObserver(onMutations);

  // ---------------------------------------------------------------- lifecycle

  function contextValid() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  /** The extension was reloaded or removed; this copy of the script is orphaned. */
  function shutdown() {
    alive = false;
    mo.disconnect();
    io.disconnect();
    clearTimeout(scanTimer);
    clearTimeout(cooldownTimer);
  }

  async function start() {
    try {
      const [res] = await Promise.all([chrome.storage.sync.get(KEYS.settings), service.init()]);
      applySettings(res && res[KEYS.settings]);
    } catch (_) {
      /* keep defaults */
    }
    chrome.storage.onChanged.addListener(onStorageChanged);
    service.onChange(onServiceChange);
    onServiceChange(service.getState());
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
    scan();
    setTimeout(() => {
      if (alive) service.maybePrune().catch(() => {});
    }, PRUNE_DELAY_MS);
  }

  function onStorageChanged(changes, area) {
    if (!alive) return;
    if (area === 'sync' && changes[KEYS.settings]) applySettings(changes[KEYS.settings].newValue);
    if (area !== 'local') return;
    if (changes[KEYS.meta]) service.applyMeta(changes[KEYS.meta].newValue);
    for (const key of Object.keys(changes)) {
      if (key.startsWith(KEYS.profilePrefix) && changes[key].newValue === undefined) {
        service.forget(key.slice(KEYS.profilePrefix.length));
      }
    }
  }

  function onServiceChange(state) {
    renderAll();
    clearTimeout(cooldownTimer);
    const wait = state.cooldownUntil - Date.now();
    if (wait > 0) cooldownTimer = setTimeout(renderAll, wait + 50);
  }

  function applySettings(raw) {
    const wasEnabled = settings.enabled;
    settings = IFIQ.normalizeSettings(raw);
    service.setCacheTtl(settings.cacheHours * HOUR);
    if (!settings.enabled) {
      for (const rec of Array.from(records)) detach(rec);
      return;
    }
    if (!wasEnabled) scheduleScan();
    renderAll(true);
  }

  // ------------------------------------------------------------------ scanning

  function isBadgeNode(node) {
    return node.nodeType === 1 && node.classList.contains(BADGE_CLASS);
  }

  function onlyBadges(nodes) {
    for (let i = 0; i < nodes.length; i++) if (!isBadgeNode(nodes[i])) return false;
    return true;
  }

  /** Ignore the mutations we cause ourselves; anything else triggers a scan. */
  function onMutations(mutations) {
    for (const m of mutations) {
      const target = m.target;
      if (target.nodeType === 1 && target.closest('.' + BADGE_CLASS)) continue;
      if (m.type === 'childList' && onlyBadges(m.addedNodes) && onlyBadges(m.removedNodes)) continue;
      scheduleScan();
      return;
    }
  }

  function scheduleScan() {
    if (!scanTimer && alive) scanTimer = setTimeout(scan, SCAN_THROTTLE_MS);
  }

  function scan() {
    scanTimer = 0;
    if (!alive) return;
    if (!contextValid()) {
      shutdown();
      return;
    }
    cleanup();
    if (!settings.enabled || !IFIQ.isPostRoute(location.pathname)) return;
    const found = IFIQ.dom.findCommentAuthorLinks(document, (a) => recordByAnchor.has(a));
    for (const { anchor, username } of found) attach(anchor, username);
    updateTheme();
  }

  /** Drops badges whose comment was removed, re-rendered or re-pointed. */
  function cleanup() {
    for (const rec of Array.from(records)) {
      const a = rec.anchor;
      const ok =
        a.isConnected &&
        rec.badge.isConnected &&
        rec.badge.parentNode === a.parentNode &&
        IFIQ.usernameFromHref(a.getAttribute('href')) === rec.username;
      if (!ok) detach(rec);
    }
  }

  function attach(anchor, username) {
    const badge = document.createElement('span');
    badge.className = BADGE_CLASS;
    badge.addEventListener('click', onBadgeClick);
    const rec = { anchor, badge, username, visible: false, key: '' };
    anchor.insertAdjacentElement('afterend', badge);
    records.add(rec);
    recordByAnchor.set(anchor, rec);
    recordByBadge.set(badge, rec);
    let set = recordsByUser.get(username);
    if (!set) recordsByUser.set(username, (set = new Set()));
    set.add(rec);

    if (!userStates.has(username)) {
      const cached = service.peek(username);
      if (cached) userStates.set(username, stateFromEntry(cached));
    }
    render(rec);
    io.observe(badge);
  }

  function detach(rec) {
    io.unobserve(rec.badge);
    rec.badge.remove();
    records.delete(rec);
    recordByAnchor.delete(rec.anchor);
    recordByBadge.delete(rec.badge);
    const set = recordsByUser.get(rec.username);
    if (set) {
      set.delete(rec);
      if (set.size === 0) recordsByUser.delete(rec.username);
    }
  }

  /** Pick badge colors that suit Instagram's current light or dark theme. */
  function updateTheme() {
    const sample = records.values().next().value;
    const el = (sample && sample.anchor) || document.body;
    if (!el) return;
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(el).color);
    if (!m) return;
    const luminance = (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255;
    const next = luminance > 0.5 ? 'dark' : 'light'; // light text means a dark background
    if (next !== theme) {
      theme = next;
      document.documentElement.setAttribute('data-ifiq-theme', theme);
    }
  }

  // ------------------------------------------------------------ data loading

  function isUserVisible(username) {
    const set = recordsByUser.get(username);
    if (!set) return false;
    for (const rec of set) if (rec.visible) return true;
    return false;
  }

  function onIntersect(entries) {
    for (const entry of entries) {
      const rec = recordByBadge.get(entry.target);
      if (!rec) continue;
      rec.visible = entry.isIntersecting;
      if (rec.visible) request(rec.username, false);
    }
  }

  function stateFromEntry(entry) {
    return entry.missing ? { state: 'missing', at: Date.now() } : { state: 'ready', profile: entry, at: Date.now() };
  }

  function setState(username, state) {
    if (state) userStates.set(username, state);
    else userStates.delete(username);
    const set = recordsByUser.get(username);
    if (set) for (const rec of set) render(rec);
  }

  function request(username, force) {
    if (!alive || !settings.enabled) return;
    const current = userStates.get(username);
    if (current) {
      if (current.state !== 'error') return; // loading, ready, missing or auth
      if (!force && Date.now() - current.at < ERROR_RETRY_MS) return;
    }
    setState(username, { state: 'loading', at: Date.now() });
    service.lookup(username).then(
      (entry) => setState(username, stateFromEntry(entry)),
      (err) => {
        const kind = err && err.kind;
        if (kind === 'cancelled') {
          setState(username, null);
          if (isUserVisible(username)) request(username, false); // scrolled back meanwhile
        } else if (kind === 'auth') {
          setState(username, { state: 'auth', at: Date.now() });
        } else {
          setState(username, { state: 'error', error: err, at: Date.now() });
        }
      }
    );
  }

  function onBadgeClick(event) {
    event.preventDefault();
    event.stopPropagation();
    const rec = recordByBadge.get(event.currentTarget);
    if (!rec) return;
    const st = userStates.get(rec.username);
    if (st && st.state === 'error') request(rec.username, true);
  }

  // --------------------------------------------------------------- rendering

  function renderAll(force) {
    for (const rec of records) {
      if (force) rec.key = '';
      render(rec);
    }
  }

  function clockTime(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function render(rec) {
    const st = userStates.get(rec.username) || { state: 'idle' };
    let state = st.state;
    const cooldownUntil = service.getState().cooldownUntil;
    if ((state === 'idle' || state === 'loading') && cooldownUntil > Date.now()) state = 'paused';

    let text = '';
    let srText = '';
    let title = '';
    let tier = '0';
    let hidden = false;

    switch (state) {
      case 'ready': {
        const p = st.profile;
        const noun = p.followers === 1 ? 'follower' : 'followers';
        text = IFIQ.formatCount(p.followers, settings.format);
        if (settings.showLabel) text += ' ' + noun;
        else srText = ' ' + noun;
        title = IFIQ.describeProfile(rec.username, p);
        tier = settings.colorTiers ? String(IFIQ.tierFor(p.followers)) : '0';
        hidden = p.followers < settings.minFollowers;
        break;
      }
      case 'missing':
        hidden = true;
        break;
      case 'error':
        text = '↻';
        title = 'Could not load the follower count. Click to retry.';
        break;
      case 'auth':
        text = '–';
        title = 'Log in to Instagram to see follower counts.';
        break;
      case 'paused':
        text = 'paused';
        title = `Instagram asked for a break from profile lookups. Counts resume around ${clockTime(cooldownUntil)}.`;
        break;
      default:
        title = 'Loading follower count…';
    }

    const key = [state, text, srText, title, tier, hidden].join('|');
    if (key === rec.key) return; // nothing changed; avoid needless DOM writes
    rec.key = key;

    const b = rec.badge;
    b.dataset.state = state;
    b.dataset.tier = tier;
    b.title = title;
    b.hidden = hidden;
    if (srText) {
      const sr = document.createElement('span');
      sr.className = 'ifiq-sr';
      sr.textContent = srText;
      b.replaceChildren(text, sr);
    } else {
      b.textContent = text;
    }
    if (state === 'loading' || state === 'idle') b.setAttribute('aria-busy', 'true');
    else b.removeAttribute('aria-busy');
  }

  start();
})();
