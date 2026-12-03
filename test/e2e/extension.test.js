'use strict';

/*
 * End-to-end test: loads the unpacked extension into Chromium, serves
 * test/fixtures/post.html as https://www.instagram.com/p/FIXTURE1/ through
 * request interception, and mocks Instagram's profile endpoint. No real
 * Instagram traffic is made.
 *
 * Set IFIQ_SCREENSHOTS=/some/dir to also save preview screenshots.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const EXT_DIR = fs.realpathSync(path.join(ROOT, 'extension'));
const FIXTURE = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'post.html'), 'utf8');
const ORIGIN = 'https://www.instagram.com';
const POST_URL = ORIGIN + '/p/FIXTURE1/';
const SHOTS = process.env.IFIQ_SCREENSHOTS || '';

const FOLLOWERS = {
  author_one: 1_284_000,
  alice_wonder: 12_345,
  verified_val: 58_300_000,
  small_sam: 87,
  big_ben: 245_000,
  reply_rita: 31_000,
  reply_ray: 1_500,
  old_style: 999,
  legacy_reply: 20,
  mid_mia: 4_560,
  liker_person: 640,
  late_comer: 2_000_000,
};
for (let i = 1; i <= 30; i++) FOLLOWERS['filler_' + String(i).padStart(2, '0')] = i * 1000 + 7;
for (let i = 1; i <= 5; i++) FOLLOWERS['more_0' + i] = i * 111;

/** Chrome derives an unpacked extension's id from its absolute path. */
function extensionId(dir) {
  const hex = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 32);
  return Array.from(hex, (c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}
const POPUP_URL = `chrome-extension://${extensionId(EXT_DIR)}/popup/popup.html`;

async function launch(apiMode) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ifiq-e2e-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1180, height: 700 },
    deviceScaleFactor: SHOTS ? 2 : 1,
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`],
  });
  const apiCalls = [];
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === 'chrome-extension:') return route.continue();
    if (url.hostname !== 'www.instagram.com') return route.abort();
    if (url.pathname === '/api/v1/users/web_profile_info/') {
      const username = url.searchParams.get('username');
      apiCalls.push({ username, headers: route.request().headers() });
      if (apiMode === 'rate-limit') {
        return route.fulfill({
          status: 429,
          contentType: 'application/json',
          body: JSON.stringify({ message: 'Please wait a few minutes before you try again.', status: 'fail' }),
        });
      }
      const count = FOLLOWERS[username];
      if (count === undefined) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"status":"fail"}' });
      const user = { username, full_name: username.replace(/_/g, ' '), edge_followed_by: { count }, is_verified: username === 'verified_val', is_private: false };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { user }, status: 'ok' }) });
    }
    if (url.pathname === '/' || url.pathname.startsWith('/p/')) {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: FIXTURE });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  return {
    context,
    apiCalls,
    async close() {
      await context.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

/** Waits until every badge after a link to /user/ is in the given state. */
function waitForBadge(page, user, state = 'ready') {
  return page.waitForFunction(
    ([u, s]) => {
      const list = document.querySelectorAll(`a[href="/${u}/"] + .ifiq-badge`);
      return list.length > 0 && Array.from(list).every((b) => b.dataset.state === s);
    },
    [user, state],
    { timeout: 10_000 }
  );
}

/** Scrolls a commenter's name into view (lookups are lazy), then waits for its badge. */
async function revealBadge(page, user, state = 'ready') {
  await page.$eval(`a[href="/${user}/"]:not(:has(img))`, (a) => a.scrollIntoView({ block: 'center' }));
  return waitForBadge(page, user, state);
}

/** Visible text, tier and so on of the first badge after a link to /user/. */
function badge(page, user) {
  return page.$eval(`a[href="/${user}/"] + .ifiq-badge`, (b) => ({
    text: b.firstChild ? b.firstChild.textContent : '',
    full: b.textContent,
    state: b.dataset.state,
    tier: b.dataset.tier,
    hidden: b.hidden,
    title: b.title,
  }));
}

const settle = (page, ms = 400) => page.waitForTimeout(ms);

describe('InstaFollowIQ in Chromium', () => {
  let env;
  let page;
  let popup;

  before(async () => {
    env = await launch('ok');
    page = await env.context.newPage();
    await page.goto(POST_URL);
    await waitForBadge(page, 'alice_wonder');
  });

  after(async () => {
    if (env) await env.close();
  });

  it('shows compact follower counts next to comment authors', async () => {
    const expected = {
      author_one: ['1.2M', '4'], // the caption
      alice_wonder: ['12.3K', '2'],
      verified_val: ['58.3M', '4'], // name link also holds an SVG "Verified" mark
      small_sam: ['87', '0'],
      big_ben: ['245K', '3'],
      reply_rita: ['31K', '2'], // replies
      reply_ray: ['1.5K', '1'],
      old_style: ['999', '0'], // older layout: timestamp in a footer
      legacy_reply: ['20', '0'],
    };
    for (const [user, [text, tier]] of Object.entries(expected)) {
      await revealBadge(page, user);
      const b = await badge(page, user);
      assert.equal(b.text, text, user);
      assert.equal(b.tier, tier, user);
    }
    const alice = await badge(page, 'alice_wonder');
    assert.equal(alice.full, '12.3K followers', 'screen readers hear the noun');
    assert.equal(alice.title, '12,345 followers · alice wonder (@alice_wonder)');
    assert.match((await badge(page, 'verified_val')).title, /Verified/);
  });

  it('leaves the post header, @mentions, avatars and navigation alone', async () => {
    assert.equal(await page.locator('.head .ifiq-badge').count(), 0, 'post header');
    assert.equal(await page.locator('nav .ifiq-badge').count(), 0, 'left navigation');
    assert.equal(await page.locator('a[href="/bob/"] + .ifiq-badge').count(), 0, '@bob mentions');
    assert.equal(await page.locator('a[href="/big_ben/"] + .ifiq-badge').count(), 1, 'big_ben’s own comment, not the @big_ben mention');
    assert.equal(await page.locator('a:has(img) + .ifiq-badge').count(), 0, 'avatar links');
    const asked = new Set(env.apiCalls.map((c) => c.username));
    assert.ok(!asked.has('bob'), 'mentioned-only users are not looked up');
    assert.ok(!asked.has('me_user'), 'the viewer’s own profile link is not looked up');
    assert.equal(env.apiCalls[0].headers['x-ig-app-id'], '936619743392459');
  });

  it('hides the badge for accounts that no longer exist', async () => {
    await revealBadge(page, 'ghost_user', 'missing');
    assert.equal((await badge(page, 'ghost_user')).hidden, true);
  });

  it('only looks up commenters once they scroll into view', async () => {
    await page.$eval('#comments', (el) => (el.scrollTop = 0));
    await settle(page, 1500);
    const asked = () => new Set(env.apiCalls.map((c) => c.username));
    assert.ok(!asked().has('filler_30'), 'off-screen comments wait');
    await page.$eval('#comments', (el) => (el.scrollTop = el.scrollHeight));
    await waitForBadge(page, 'filler_30');
    assert.equal((await badge(page, 'filler_30')).text, '30K');
  });

  it('looks each username up at most once', async () => {
    const counts = {};
    for (const c of env.apiCalls) counts[c.username] = (counts[c.username] || 0) + 1;
    assert.deepEqual(Object.entries(counts).filter(([, n]) => n > 1), []);
  });

  it('badges comments that load later', async () => {
    await page.click('#load-more');
    await page.$eval('#comments', (el) => (el.scrollTop = el.scrollHeight));
    await waitForBadge(page, 'more_05');
    assert.equal((await badge(page, 'more_05')).text, '555');
  });

  it('puts the badge back when Instagram re-renders a comment', async () => {
    await page.$eval('#comments', (el) => (el.scrollTop = 0));
    const before = env.apiCalls.length;
    await page.evaluate(() => window.__fixture.rerender('alice_wonder'));
    await waitForBadge(page, 'alice_wonder');
    assert.equal((await badge(page, 'alice_wonder')).text, '12.3K');
    assert.equal(await page.locator('a[href="/alice_wonder/"] ~ .ifiq-badge').count(), 1, 'no duplicate badges');
    assert.equal(env.apiCalls.length, before, 'served from memory');
  });

  it('serves a repeat visit from the shared cache', async () => {
    const before = env.apiCalls.length;
    const again = await env.context.newPage();
    await again.goto(POST_URL);
    await waitForBadge(again, 'alice_wonder');
    await waitForBadge(again, 'big_ben');
    await settle(again);
    assert.equal(env.apiCalls.length, before);
    await again.close();
  });

  it('applies popup settings to open pages immediately', async () => {
    popup = await env.context.newPage();
    await popup.setViewportSize({ width: 320, height: 600 });
    await popup.goto(POPUP_URL);
    await popup.waitForSelector('#cache-stats:not(:has-text("Counting"))');

    await popup.check('input[name="format"][value="full"]');
    await page.waitForFunction(() => document.querySelector('a[href="/alice_wonder/"] + .ifiq-badge').firstChild.textContent === '12,345');

    await popup.check('#showLabel');
    await page.waitForFunction(() => document.querySelector('a[href="/alice_wonder/"] + .ifiq-badge').textContent === '12,345 followers');

    await popup.selectOption('#minFollowers', '10000');
    await page.waitForFunction(() => document.querySelector('a[href="/small_sam/"] + .ifiq-badge').hidden);
    assert.equal((await badge(page, 'alice_wonder')).hidden, false);

    await popup.uncheck('#colorTiers');
    await page.waitForFunction(() => document.querySelector('a[href="/alice_wonder/"] + .ifiq-badge').dataset.tier === '0');

    await popup.evaluate(() => chrome.storage.sync.remove('settings'));
    await page.waitForFunction(() => document.querySelector('a[href="/alice_wonder/"] + .ifiq-badge').textContent === '12.3K followers');
  });

  it('removes every badge when switched off and restores them when switched on', async () => {
    await popup.reload();
    await popup.uncheck('#enabled');
    await page.waitForFunction(() => document.querySelectorAll('.ifiq-badge').length === 0);
    await popup.check('#enabled');
    await waitForBadge(page, 'alice_wonder');
  });

  it('popup reports the cache size and clears it', async () => {
    await popup.reload();
    const stats = await popup.waitForSelector('#cache-stats:has-text("cached")');
    assert.match(await stats.textContent(), /^\d+ profiles cached$/);
    await popup.click('#clear');
    await popup.waitForSelector('#cache-stats:has-text("0 profiles cached")');
    assert.equal(await popup.isDisabled('#clear'), true);
  });

  it('starts working after client-side navigation to a post', async () => {
    const spa = await env.context.newPage();
    await spa.goto(ORIGIN + '/');
    await settle(spa, 800);
    assert.equal(await spa.locator('.ifiq-badge').count(), 0, 'inactive outside post routes');
    await spa.evaluate(() => {
      history.pushState(null, '', '/p/FIXTURE1/');
      window.__fixture.addComment('late_comer');
    });
    await waitForBadge(spa, 'alice_wonder');
    await spa.$eval('#comments', (el) => (el.scrollTop = el.scrollHeight));
    await waitForBadge(spa, 'late_comer');
    assert.equal((await badge(spa, 'late_comer')).text, '2M');
    await spa.close();
  });

  it('switches to dark-theme colors on a dark page', async () => {
    const dark = await env.context.newPage();
    await dark.goto(POST_URL + '?theme=dark');
    await waitForBadge(dark, 'alice_wonder');
    assert.equal(await dark.evaluate(() => document.documentElement.dataset.ifiqTheme), 'dark');
    const color = await dark.$eval('a[href="/alice_wonder/"] + .ifiq-badge', (b) => getComputedStyle(b).color);
    assert.equal(color, 'rgb(96, 165, 250)');
    if (SHOTS) {
      await waitForBadge(dark, 'big_ben');
      await settle(dark);
      await dark.locator('.side').screenshot({ path: path.join(SHOTS, 'preview-dark.png') });
    }
    await dark.close();
  });

  it('saves preview screenshots when asked', { skip: !SHOTS }, async () => {
    await page.$eval('#comments', (el) => (el.scrollTop = 0));
    await waitForBadge(page, 'big_ben');
    await settle(page);
    await page.locator('.side').screenshot({ path: path.join(SHOTS, 'preview-light.png') });
    await popup.setViewportSize({ width: 320, height: 200 }); // fullPage then grows to fit the content
    await popup.reload();
    await popup.waitForSelector('#cache-stats:has-text("cached")');
    await popup.screenshot({ path: path.join(SHOTS, 'preview-popup.png'), fullPage: true });
  });
});

describe('InstaFollowIQ when Instagram rate-limits', () => {
  let env;

  before(async () => {
    env = await launch('rate-limit');
  });

  after(async () => {
    if (env) await env.close();
  });

  it('pauses lookups, says so on the badge, and warns in the popup', async () => {
    const page = await env.context.newPage();
    await page.goto(POST_URL);
    await waitForBadge(page, 'alice_wonder', 'paused');
    const b = await badge(page, 'alice_wonder');
    assert.equal(b.text, 'paused');
    assert.match(b.title, /resume around/);
    await settle(page, 2000);
    assert.ok(env.apiCalls.length <= 2, `stopped after the first 429s (made ${env.apiCalls.length})`);

    const popup = await env.context.newPage();
    await popup.goto(POPUP_URL);
    await popup.waitForSelector('#status:not([hidden])');
    assert.match(await popup.textContent('#status'), /rate-limiting/);
  });
});
