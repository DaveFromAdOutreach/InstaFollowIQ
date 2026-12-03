/* InstaFollowIQ popup: edits settings in chrome.storage.sync and shows cache state. */
(function () {
  'use strict';

  const IFIQ = globalThis.IFIQ;
  const KEYS = IFIQ.STORAGE_KEYS;
  const $ = (id) => document.getElementById(id);

  let settings = IFIQ.normalizeSettings(null);
  let statsTimer = 0;

  function render() {
    $('enabled').checked = settings.enabled;
    $('settings').classList.toggle('off', !settings.enabled);
    for (const radio of document.querySelectorAll('input[name="format"]')) {
      radio.checked = radio.value === settings.format;
    }
    $('showLabel').checked = settings.showLabel;
    $('colorTiers').checked = settings.colorTiers;
    $('legend').classList.toggle('off', !settings.colorTiers);
    $('minFollowers').value = String(settings.minFollowers);
    $('cacheHours').value = String(settings.cacheHours);
  }

  async function save(patch) {
    settings = IFIQ.normalizeSettings(Object.assign({}, settings, patch));
    render();
    await chrome.storage.sync.set({ [KEYS.settings]: settings });
  }

  async function refreshStats() {
    const all = await chrome.storage.local.get(null);
    const count = Object.keys(all).filter((k) => k.startsWith(KEYS.profilePrefix)).length;
    $('cache-stats').textContent = count === 1 ? '1 profile cached' : `${count.toLocaleString()} profiles cached`;
    $('clear').disabled = count === 0;

    const meta = all[KEYS.meta];
    const until = meta && Number(meta.cooldownUntil);
    const status = $('status');
    if (until && until > Date.now()) {
      const at = new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      status.textContent = `Instagram is rate-limiting profile lookups. New counts resume around ${at}; cached counts still show.`;
      status.hidden = false;
    } else {
      status.hidden = true;
    }
  }

  async function clearCache() {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith(KEYS.profilePrefix));
    if (keys.length) await chrome.storage.local.remove(keys);
    await refreshStats();
  }

  function bind() {
    $('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
    for (const radio of document.querySelectorAll('input[name="format"]')) {
      radio.addEventListener('change', (e) => save({ format: e.target.value }));
    }
    $('showLabel').addEventListener('change', (e) => save({ showLabel: e.target.checked }));
    $('colorTiers').addEventListener('change', (e) => save({ colorTiers: e.target.checked }));
    $('minFollowers').addEventListener('change', (e) => save({ minFollowers: Number(e.target.value) }));
    $('cacheHours').addEventListener('change', (e) => save({ cacheHours: Number(e.target.value) }));
    $('clear').addEventListener('click', clearCache);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local') {
        clearTimeout(statsTimer);
        statsTimer = setTimeout(refreshStats, 250);
      }
      if (area === 'sync' && changes[KEYS.settings]) {
        settings = IFIQ.normalizeSettings(changes[KEYS.settings].newValue);
        render();
      }
    });
  }

  async function init() {
    const res = await chrome.storage.sync.get(KEYS.settings);
    settings = IFIQ.normalizeSettings(res[KEYS.settings]);
    render();
    bind();
    await refreshStats();
  }

  init();
})();
