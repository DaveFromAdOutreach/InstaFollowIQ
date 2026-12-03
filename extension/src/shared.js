/*
 * InstaFollowIQ: shared helpers.
 *
 * Loaded first in the content script and the popup. Everything here is pure
 * (no DOM, no chrome.* APIs) so it can also be required from Node tests.
 */
(function (root) {
  'use strict';

  const IFIQ = (root.IFIQ = root.IFIQ || {});

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    format: 'compact', // 'compact' -> 12.3K, 'full' -> 12,345
    showLabel: false, // append the word "followers"
    colorTiers: true, // tint badges by audience size
    minFollowers: 0, // hide badges for accounts below this count
    cacheHours: 24,
  });

  const STORAGE_KEYS = Object.freeze({
    settings: 'settings', // chrome.storage.sync
    meta: 'meta', // chrome.storage.local: shared rate-limit state
    profilePrefix: 'p:', // chrome.storage.local: one key per cached profile
  });

  const FORMATS = ['compact', 'full'];
  const CACHE_HOURS = [6, 24, 72, 168];
  const MIN_FOLLOWER_OPTIONS = [0, 1e3, 1e4, 1e5, 1e6];

  // First path segments that are Instagram routes, not usernames.
  const RESERVED_PATHS = new Set([
    'about', 'accounts', 'api', 'ar', 'challenge', 'create', 'developer',
    'direct', 'directory', 'emails', 'explore', 'graphql', 'help', 'legal',
    'lite', 'locations', 'meta', 'nametag', 'oauth', 'p', 'privacy', 'reel',
    'reels', 'session', 'static', 'stories', 'tags', 'terms', 'threads',
    'topics', 'tv', 'web', 'your_activity',
  ]);

  const USERNAME_RE = /^[a-z0-9._]{1,30}$/i;
  const POST_ROUTE_RE = /^\/(?:[a-z0-9._]{1,30}\/)?(?:p|reels?|tv)\/[a-z0-9_-]+/i;

  /**
   * Returns the lowercased username for a profile link such as "/jane.doe/",
   * or null if the href points anywhere else.
   */
  function usernameFromHref(href) {
    if (typeof href !== 'string' || href === '') return null;
    let url;
    try {
      url = new URL(href, 'https://www.instagram.com');
    } catch (_) {
      return null;
    }
    if (!/(^|\.)instagram\.com$/i.test(url.hostname)) return null;
    const m = /^\/([^/]+)\/?$/.exec(url.pathname);
    if (!m) return null;
    const name = m[1];
    if (!USERNAME_RE.test(name)) return null;
    if (RESERVED_PATHS.has(name.toLowerCase())) return null;
    return name.toLowerCase();
  }

  /** True for routes that show a post with its comments (page or modal). */
  function isPostRoute(pathname) {
    return typeof pathname === 'string' && POST_ROUTE_RE.test(pathname);
  }

  function trimZero(s) {
    return s.replace(/\.0$/, '');
  }

  /**
   * Formats a follower count. Compact mode truncates rather than rounds, the
   * same way Instagram does, so 12,399 shows as 12.3K and 999,999 as 999K.
   */
  function formatCount(n, format) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '?';
    n = Math.floor(n);
    if (format === 'full') return n.toLocaleString('en-US');
    if (n < 1000) return String(n);
    const units = [
      [1e9, 'B'],
      [1e6, 'M'],
      [1e3, 'K'],
    ];
    for (const [div, suffix] of units) {
      if (n < div) continue;
      const decimals = n / div < 100 ? 1 : 0;
      const step = div / Math.pow(10, decimals); // integer, so the division is exact enough
      const value = Math.floor(n / step) / Math.pow(10, decimals);
      return trimZero(value.toFixed(decimals)) + suffix;
    }
    return String(n);
  }

  /** 0: under 1K, 1: 1K+, 2: 10K+, 3: 100K+, 4: 1M+ */
  function tierFor(n) {
    if (!(n >= 1e3)) return 0;
    if (n < 1e4) return 1;
    if (n < 1e5) return 2;
    if (n < 1e6) return 3;
    return 4;
  }

  /**
   * Pulls what we need out of /api/v1/users/web_profile_info/. Returns null
   * when the payload has no usable follower count.
   */
  function parseProfileResponse(json) {
    const user = json && json.data && json.data.user;
    if (!user || typeof user !== 'object') return null;
    let followers = user.edge_followed_by && user.edge_followed_by.count;
    if (typeof followers !== 'number') followers = user.follower_count;
    if (typeof followers !== 'number' || !Number.isFinite(followers)) return null;
    return {
      followers,
      verified: Boolean(user.is_verified),
      isPrivate: Boolean(user.is_private),
      fullName: typeof user.full_name === 'string' ? user.full_name : '',
    };
  }

  /** Tooltip text for a loaded profile. */
  function describeProfile(username, profile) {
    const parts = [formatCount(profile.followers, 'full') + (profile.followers === 1 ? ' follower' : ' followers')];
    const who = profile.fullName ? `${profile.fullName} (@${username})` : `@${username}`;
    parts.push(who);
    if (profile.verified) parts.push('Verified');
    if (profile.isPrivate) parts.push('Private account');
    return parts.join(' · ');
  }

  /** Merges stored settings over the defaults, dropping anything invalid. */
  function normalizeSettings(raw) {
    const s = Object.assign({}, DEFAULT_SETTINGS);
    if (!raw || typeof raw !== 'object') return s;
    if (typeof raw.enabled === 'boolean') s.enabled = raw.enabled;
    if (FORMATS.includes(raw.format)) s.format = raw.format;
    if (typeof raw.showLabel === 'boolean') s.showLabel = raw.showLabel;
    if (typeof raw.colorTiers === 'boolean') s.colorTiers = raw.colorTiers;
    if (MIN_FOLLOWER_OPTIONS.includes(raw.minFollowers)) s.minFollowers = raw.minFollowers;
    if (CACHE_HOURS.includes(raw.cacheHours)) s.cacheHours = raw.cacheHours;
    return s;
  }

  Object.assign(IFIQ, {
    DEFAULT_SETTINGS,
    STORAGE_KEYS,
    FORMATS,
    CACHE_HOURS,
    MIN_FOLLOWER_OPTIONS,
    usernameFromHref,
    isPostRoute,
    formatCount,
    tierFor,
    parseProfileResponse,
    describeProfile,
    normalizeSettings,
  });

  if (typeof module === 'object' && module.exports) module.exports = IFIQ;
})(typeof globalThis !== 'undefined' ? globalThis : this);
