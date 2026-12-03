'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const IFIQ = require('../../extension/src/shared.js');

test('formatCount compact truncates like Instagram', () => {
  const cases = [
    [0, '0'],
    [7, '7'],
    [999, '999'],
    [1000, '1K'],
    [1049, '1K'],
    [1290, '1.2K'],
    [12399, '12.3K'],
    [99999, '99.9K'],
    [100000, '100K'],
    [999999, '999K'],
    [1000000, '1M'],
    [1250000, '1.2M'],
    [58300000, '58.3M'],
    [672000000, '672M'],
    [1500000000, '1.5B'],
  ];
  for (const [n, expected] of cases) assert.equal(IFIQ.formatCount(n, 'compact'), expected, `n=${n}`);
});

test('formatCount full uses grouping separators', () => {
  assert.equal(IFIQ.formatCount(12345, 'full'), '12,345');
  assert.equal(IFIQ.formatCount(5, 'full'), '5');
  assert.equal(IFIQ.formatCount(1234567890, 'full'), '1,234,567,890');
});

test('formatCount rejects junk', () => {
  for (const bad of [-1, NaN, Infinity, undefined, null, '12']) assert.equal(IFIQ.formatCount(bad, 'compact'), '?');
});

test('tierFor buckets by order of magnitude', () => {
  assert.deepEqual(
    [0, 999, 1000, 9999, 10000, 99999, 100000, 999999, 1e6, 5e8].map(IFIQ.tierFor),
    [0, 0, 1, 1, 2, 2, 3, 3, 4, 4]
  );
});

test('usernameFromHref accepts profile links only', () => {
  assert.equal(IFIQ.usernameFromHref('/jane.doe/'), 'jane.doe');
  assert.equal(IFIQ.usernameFromHref('/Jane_Doe'), 'jane_doe');
  assert.equal(IFIQ.usernameFromHref('https://www.instagram.com/someone/'), 'someone');
  assert.equal(IFIQ.usernameFromHref('/someone/?hl=en'), 'someone');
  assert.equal(IFIQ.usernameFromHref('/explore/'), null);
  assert.equal(IFIQ.usernameFromHref('/reels/'), null);
  assert.equal(IFIQ.usernameFromHref('/p/ABC123/'), null);
  assert.equal(IFIQ.usernameFromHref('/someone/tagged/'), null);
  assert.equal(IFIQ.usernameFromHref('/explore/tags/cats/'), null);
  assert.equal(IFIQ.usernameFromHref('https://example.com/someone/'), null);
  assert.equal(IFIQ.usernameFromHref('/has space/'), null);
  assert.equal(IFIQ.usernameFromHref('/' + 'a'.repeat(31) + '/'), null);
  assert.equal(IFIQ.usernameFromHref(''), null);
  assert.equal(IFIQ.usernameFromHref(null), null);
});

test('isPostRoute matches post, reel and tv URLs', () => {
  for (const p of ['/p/Cx1y2Z3/', '/p/Cx1y2Z3/c/1789/', '/reel/AbC_-9/', '/reels/AbC/', '/tv/xyz/', '/someone/p/Cx1/', '/someone/reel/Cx1/']) {
    assert.ok(IFIQ.isPostRoute(p), p);
  }
  for (const p of ['/', '/explore/', '/someone/', '/direct/inbox/', '/reels/', '/stories/someone/123/']) {
    assert.ok(!IFIQ.isPostRoute(p), p);
  }
});

test('parseProfileResponse reads web_profile_info payloads', () => {
  const json = {
    data: { user: { edge_followed_by: { count: 4321 }, is_verified: true, is_private: false, full_name: 'Jane' } },
    status: 'ok',
  };
  assert.deepEqual(IFIQ.parseProfileResponse(json), { followers: 4321, verified: true, isPrivate: false, fullName: 'Jane' });
  assert.equal(IFIQ.parseProfileResponse({ data: { user: { follower_count: 9 } } }).followers, 9);
  assert.equal(IFIQ.parseProfileResponse({ data: { user: null } }), null);
  assert.equal(IFIQ.parseProfileResponse({ data: { user: { edge_followed_by: {} } } }), null);
  assert.equal(IFIQ.parseProfileResponse(null), null);
});

test('describeProfile builds a readable tooltip', () => {
  assert.equal(
    IFIQ.describeProfile('jane', { followers: 12345, verified: true, isPrivate: true, fullName: 'Jane D' }),
    '12,345 followers · Jane D (@jane) · Verified · Private account'
  );
  assert.equal(IFIQ.describeProfile('solo', { followers: 1, verified: false, isPrivate: false, fullName: '' }), '1 follower · @solo');
});

test('normalizeSettings fills defaults and drops invalid values', () => {
  assert.deepEqual(IFIQ.normalizeSettings(undefined), IFIQ.DEFAULT_SETTINGS);
  const s = IFIQ.normalizeSettings({ enabled: false, format: 'full', minFollowers: 10000, cacheHours: 5, colorTiers: 'yes', extra: 1 });
  assert.equal(s.enabled, false);
  assert.equal(s.format, 'full');
  assert.equal(s.minFollowers, 10000);
  assert.equal(s.cacheHours, IFIQ.DEFAULT_SETTINGS.cacheHours);
  assert.equal(s.colorTiers, IFIQ.DEFAULT_SETTINGS.colorTiers);
  assert.equal('extra' in s, false);
});
