import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GeminiWebPlugin } from '../index.mjs';
import { parseUsage, parseUsageFromPage, windowsOf, accountUsage, accountEmail, poolAccounts, usage } from '../lib/usage.mjs';

// A reply the Usage page's query gets, cut to what the plugin reads. getUsageInfo is nested
// under if_can_see_usage_limits; legacy keeps the previous viewer.rpcs shape.
function reply(five, week, shape = 'current') {
  const info = {
    subscriptionTier: 'TIER1',
    pools: [
      { poolType: 'GXU_FIVE_HOURLY', percentageUsed: five, gxu: { windowRefreshesAt: '2026-10-14T11:48:06.036796Z' } },
      { poolType: 'GXU_WEEKLY', percentageUsed: week, gxu: { windowRefreshesAt: '2026-10-20T23:48:06.036949Z' } }
    ]
  };
  const viewer = shape === 'legacy'
    ? { rpcs: { getUsageInfo: info } }
    : { if_can_see_usage_limits: { rpcs: { getUsageInfo: info } } };
  return JSON.stringify([{ data: { viewer }, path: [] }]);
}

// Usage 页面把一份 Relay JSON 分片放进多个 preload script。
function usagePage(five = 0.2, week = 0.3) {
  const payload = reply(five, week);
  const cuts = [17, 53];
  const parts = [payload.slice(0, cuts[0]), payload.slice(cuts[0], cuts[1]), payload.slice(cuts[1])];
  return '<html>' + parts.map(part => `<script type="application/json" data-bg3-relay-preload>${JSON.stringify({ events: [{ id: 'usage:0', kind: 'chunk', chunk: part }] })}</script>`).join('') + '</html>';
}

function invalidQuery() {
  return JSON.stringify([{ errors: [{ errorType: 'VALIDATION_ERROR', message: 'field does not exist: ViewerRpcs.getUserStatus' }] }]);
}

// fakeFetch 按 cookie 返回查询结果、app 页邮箱和 Usage 页面。
function fakeFetch(byCookie, calls = [], emails = {}, pages = {}) {
  return async (url, init) => {
    calls.push({ url, init });
    const cookie = init.headers.Cookie;
    const r = byCookie[cookie];
    if (/^https:\/\/gemini\.google\.com(\/u\/\d+)?\/usage$/.test(url)) {
      const page = pages[cookie] ?? '<html></html>';
      if (page instanceof Error) throw page;
      return new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (typeof r === 'number') return new Response('', { status: r });
    if (r instanceof Error) throw r;
    if (/^https:\/\/gemini\.google\.com(\/u\/\d+)?\/app$/.test(url)) {
      const page = emails[cookie] ? `<script>window.WIZ_global_data = {"oPEP7c":"${emails[cookie]}","qwAQke":"BardChatUi"};</script>` : '<html></html>';
      return new Response(page, { status: 200 });
    }
    return new Response(r, { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

describe('28. Gemini usage limits', () => {
  // Reads are made as Magpie's host makes them, with no proxy variables of its own.
  const PROXY_ENV = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  const saved = {};
  before(() => PROXY_ENV.forEach(k => { saved[k] = process.env[k]; delete process.env[k]; }));
  after(() => PROXY_ENV.forEach(k => { if (saved[k] !== undefined) process.env[k] = saved[k]; }));

  it('parses the pools, with or without the )]}\' guard', () => {
    assert.equal(parseUsage(reply(0.35, 0.05)).pools.length, 2);
    assert.equal(parseUsage(`)]}'\n${reply(0.35, 0.05)}`).tier, 'TIER1');
    assert.equal(parseUsage(reply(0.35, 0.05, 'legacy')).tier, 'TIER1');
    assert.throws(() => parseUsage(JSON.stringify([{ errors: [{ message: 'unknown query' }] }])), /unknown query/);
    assert.throws(() => parseUsage('<html>'), /无法识别/);
  });

  it('parses streamed Usage page preload chunks', () => {
    const html = '<script data-bg3-relay-preload>not json</script>' + usagePage(0.4, 0.1);
    assert.equal(parseUsageFromPage(html).pools.length, 2);
    assert.throws(() => parseUsageFromPage('<html></html>'), /无法识别|usage data/);
  });

  it('ignores an empty usage decoy and accepts complete next events', () => {
    const decoy = JSON.stringify([{ data: { viewer: { rpcs: { getUsageInfo: { subscriptionTier: 'TIER0', pools: [] } } } } }]);
    const html = `<script data-bg3-relay-preload>${JSON.stringify({ events: [{ id: 'decoy', kind: 'chunk', chunk: decoy }] })}</script>` + usagePage(0.4, 0.1);
    assert.equal(parseUsageFromPage(html).pools.length, 2);
    const payloads = JSON.parse(reply(0.4, 0.1));
    for (const data of [payloads[0].data, payloads]) {
      const next = `<script data-bg3-relay-preload>${JSON.stringify({ events: [{ id: 'usage:0', kind: 'next', data }] })}</script>`;
      assert.equal(parseUsageFromPage(next).pools.length, 2);
    }
  });

  it('does not hide a corrupt usage chunk behind an empty one', () => {
    const empty = JSON.stringify([{ data: { viewer: { rpcs: { getUsageInfo: { subscriptionTier: 'TIER0', pools: [] } } } } }]);
    const truncated = reply(0.4, 0.1).slice(0, -20);
    const html = `<script data-bg3-relay-preload>${JSON.stringify({ events: [{ id: 'empty', kind: 'chunk', chunk: empty }] })}</script>`
      + `<script data-bg3-relay-preload>${JSON.stringify({ events: [{ id: 'usage:0', kind: 'chunk', chunk: truncated }] })}</script>`;
    assert.throws(() => parseUsageFromPage(html), /无法识别|usage data/);
  });

  it('turns the pools into 5-hour and weekly windows in percent', () => {
    const { pools } = parseUsage(reply(0.35, 0.0503));
    assert.deepEqual(windowsOf(pools), [
      { name: '5 hours', used: 35, span: 18000, resetsAt: '2026-10-14T11:48:06.036Z' },
      { name: '7 days', used: 5, span: 604800, resetsAt: '2026-10-20T23:48:06.036Z' }
    ]);
    assert.equal(windowsOf(parseUsage(reply(1.2, 0)).pools)[0].used, 100);
    assert.deepEqual(windowsOf([{ poolType: 'GXU_WEEKLY' }]), []);
  });

  it('sends the Usage page query with the account cookie, the way out the backend takes', async () => {
    const calls = [];
    await accountUsage({ cookie: 'c1', proxy: 'http://127.0.0.1:7890', proxyEnabled: 1, pooled: 1 }, { fetchFn: fakeFetch({ c1: reply(0, 0) }, calls) });
    const url = new URL(calls[0].url);
    assert.equal(url.origin + url.pathname, 'https://gemini.google.com/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery');
    assert.equal(url.searchParams.get('query_signature'), '2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=');
    assert.ok(JSON.parse(url.searchParams.get('variables')).g1Request);
    assert.equal(calls[0].init.headers.Cookie, 'c1');
    assert.equal(calls[0].init.proxy, 'http://127.0.0.1:7890');
    assert.equal(calls[0].init.redirect, 'manual');

    await assert.rejects(
      accountUsage({ cookie: 'c1', proxy: 'socks5://127.0.0.1:1080', proxyEnabled: 1, pooled: 1 }, { fetchFn: fakeFetch({ c1: reply(0, 0) }, calls) }),
      /只支持 HTTP \/ HTTPS 代理/
    );
    assert.equal(calls.length, 1);

    // The backend goes direct when its pool has no proxy, and so does the read: it names no
    // proxy, so Magpie's host doesn't give it Magpie's own.
    await accountUsage({ cookie: 'c1', pooled: 0 }, { fetchFn: fakeFetch({ c1: reply(0, 0) }, calls) });
    assert.ok('proxy' in calls[1].init);
    assert.equal(calls[1].init.proxy, undefined);

    // Unless proxy variables would take it through a proxy all the same.
    await assert.rejects(
      accountUsage({ cookie: 'c1', pooled: 0 }, { fetchFn: fakeFetch({ c1: reply(0, 0) }, calls), env: { https_proxy: 'http://127.0.0.1:1082' } }),
      /设置了 https_proxy/
    );

    // No known way out, no read: an account the backend hasn't bound to one of its pool's
    // proxies yet, one bound to a disabled proxy (also when every proxy is), one the pool
    // didn't describe.
    const fetchFn = fakeFetch({ c1: reply(0, 0) }, calls);
    await assert.rejects(accountUsage({ cookie: 'c1', proxy: null, pooled: 1 }, { fetchFn }), /还没绑定代理池里的出口/);
    await assert.rejects(
      accountUsage({ cookie: 'c1', proxy: 'http://127.0.0.1:7890', proxyEnabled: 0, pooled: 1 }, { fetchFn }),
      /绑定的代理已停用/
    );
    await assert.rejects(accountUsage({ cookie: 'c1' }, { fetchFn }), /不知道后端给这个账号走哪个出口/);
    assert.equal(calls.length, 2);
  });

  it('falls back to the Usage page when the persisted query is invalid', async () => {
    const calls = [];
    const account = { id: 301, cookie: 'c1', proxy: 'http://127.0.0.1:7890', proxyEnabled: 1, pooled: 1 };
    const fetchFn = fakeFetch({ c1: invalidQuery() }, calls, {}, { c1: usagePage(0.4, 0.1) });
    const out = await accountUsage(account, { fetchFn });
    assert.equal(out.pools.length, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://gemini.google.com/usage');
    assert.equal(calls[1].init.headers.Cookie, 'c1');
    assert.equal(calls[1].init.proxy, calls[0].init.proxy);
    assert.equal(calls[1].init.redirect, 'manual');
  });

  it('falls back when Google removed the query id with HTTP 404', async () => {
    const calls = [];
    const account = { id: 302, cookie: 'c2', pooled: 0 };
    const out = await accountUsage(account, { fetchFn: fakeFetch({ c2: 404 }, calls, {}, { c2: usagePage() }) });
    assert.equal(out.pools.length, 2);
    assert.equal(calls.length, 2);
  });

  it('keeps the account index on the Usage page fallback', async () => {
    const calls = [];
    const account = { id: 303, cookie: 'c3', authuser: 2, pooled: 0 };
    await accountUsage(account, { fetchFn: fakeFetch({ c3: invalidQuery() }, calls, {}, { c3: usagePage() }) });
    assert.equal(calls[1].url, 'https://gemini.google.com/u/2/usage');
    assert.equal(calls[1].init.headers['X-Goog-AuthUser'], '2');
  });

  it('does not hide auth, rate-limit, network or permission errors behind the fallback', async () => {
    const permission = JSON.stringify([{ errors: [{ errorType: 'DATA_FETCHING_EXCEPTION', message: 'field does not exist: ViewerRpcs.getUserStatus' }] }]);
    const cases = [
      ['redirect', 302, /Cookie 已失效/],
      ['limited', 429, /HTTP 429/],
      ['denied', permission, /ViewerRpcs\.getUserStatus/],
      ['offline', new Error('socket closed'), /socket closed/]
    ];
    for (const [cookie, value, pattern] of cases) {
      const calls = [];
      await assert.rejects(
        accountUsage({ id: 304, cookie, pooled: 0 }, { fetchFn: fakeFetch({ [cookie]: value }, calls) }),
        pattern
      );
      assert.equal(calls.length, 1, cookie);
    }
  });

  it('keeps the query error when the Usage page fallback fails', async () => {
    const calls = [];
    const account = { id: 305, cookie: 'c4', pooled: 0 };
    await assert.rejects(
      accountUsage(account, { fetchFn: fakeFetch({ c4: invalidQuery() }, calls, {}, { c4: '<html></html>' }) }),
      error => {
        assert.match(error.message, /ViewerRpcs\.getUserStatus/);
        assert.match(error.message, /无法识别|usage data/);
        return true;
      }
    );
    assert.equal(calls.length, 2);
  });

  it('wraps read-only timeout errors without losing the query failure', async () => {
    const calls = [];
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const account = { id: 307, cookie: 'c6', pooled: 0 };
    await assert.rejects(
      accountUsage(account, { fetchFn: fakeFetch({ c6: invalidQuery() }, calls, {}, { c6: timeout }) }),
      error => {
        assert.match(error.message, /ViewerRpcs\.getUserStatus/);
        assert.match(error.message, /timeout/);
        assert.equal(error.cause, timeout);
        return true;
      }
    );
  });

  it('does not memoize a broken query when the fallback fails', async () => {
    const calls = [];
    const account = { id: 308, cookie: 'c7', pooled: 0 };
    const fetchFn = fakeFetch({ c7: invalidQuery() }, calls, {}, { c7: new Error('page down') });
    await assert.rejects(accountUsage(account, { fetchFn }), /page down/);
    await assert.rejects(accountUsage(account, { fetchFn }), /page down/);
    assert.equal(calls.filter(c => c.url.includes('executeQuery')).length, 2);
  });

  it('skips the known-broken query until its retry window expires', async () => {
    const calls = [];
    const account = { id: 306, cookie: 'c5', pooled: 0 };
    const fetchFn = fakeFetch({ c5: invalidQuery() }, calls, {}, { c5: usagePage() });
    await accountUsage(account, { fetchFn });
    await accountUsage(account, { fetchFn });
    assert.equal(calls.filter(c => c.url.includes('executeQuery')).length, 1);
    assert.equal(calls.filter(c => c.url.endsWith('/usage')).length, 2);
  });

  it('asks for no email without a way out, and asks once there is one', async () => {
    const calls = [];
    const fetchFn = fakeFetch({ c1: reply(0, 0) }, calls, { c1: 'later@gmail.com' });
    const account = { id: 111, cookie: 'c1', proxy: null, pooled: 1 };
    await assert.rejects(accountEmail(account, { fetchFn }), /还没绑定代理池里的出口/);
    await assert.rejects(accountEmail({ id: 111 }, { fetchFn }), /不知道后端给这个账号走哪个出口/);
    assert.equal(calls.length, 0);
    Object.assign(account, { proxy: 'http://127.0.0.1:7890', proxyEnabled: 1 });
    assert.equal(await accountEmail(account, { fetchFn }), 'later@gmail.com');
    assert.equal(calls[0].init.proxy, 'http://127.0.0.1:7890');
  });

  it('presents the browser the backend does', async () => {
    const calls = [];
    const fetchFn = fakeFetch({ c1: reply(0, 0) }, calls, { c1: 'h@gmail.com' });
    await accountUsage({ cookie: 'c1', pooled: 0 }, { fetchFn });
    await accountEmail({ id: 151, cookie: 'c1', pooled: 0 }, { fetchFn });
    for (const { init } of calls) {
      assert.match(init.headers['User-Agent'], /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\).* Chrome\/146\.0\.0\.0 /);
      assert.match(init.headers['Sec-CH-UA'], /"Google Chrome";v="146"/);
      assert.equal(init.headers['Sec-CH-UA-Platform'], '"Windows"');
      assert.equal(init.headers['Accept-Language'], 'en-US,en;q=0.9');
    }
    assert.equal(calls[0].init.headers['Sec-Fetch-Mode'], 'cors');
    assert.equal(calls[1].init.headers['Sec-Fetch-Mode'], 'navigate');
  });

  it('reads an account again whenever Magpie asks, once its last reading is 30 seconds old (#34)', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const calls = [];
    const reads = () => calls.filter(c => c.url.includes('executeQuery')).length;
    const answers = { c31: reply(0, 0.31) };
    const fetchFn = fakeFetch(answers, calls, { c31: 'r@gmail.com' });
    const pool = async () => [{ id: 31, cookie: 'c31', pooled: 0 }];
    const fiveHours = async () => (await usage({ poolAccounts: pool, fetchFn })).windows[0].used;
    assert.equal(await fiveHours(), 0);

    // 30% of the 5 hours used in the Gemini app, which the backend never sees: Magpie's own
    // next ask, a minute and more later, reads it.
    answers.c31 = reply(0.3, 0.32);
    t.mock.timers.tick(65 * 1000);
    assert.equal(await fiveHours(), 30);

    // More used: a refresh pressed before Magpie asks again on its own reads that too.
    answers.c31 = reply(0.5, 0.34);
    t.mock.timers.tick(61 * 1000);
    assert.equal(await fiveHours(), 50);

    // Pressed again within half a minute: that reading stands.
    t.mock.timers.tick(1000);
    assert.equal(await fiveHours(), 50);
    t.mock.timers.tick(28 * 1000);
    assert.equal(await fiveHours(), 50);
    assert.equal(reads(), 3);
    t.mock.timers.tick(1000);
    await fiveHours();
    assert.equal(reads(), 4);
  });

  it('shares a read under way, however long it takes', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    // Google answers every read once the gate opens.
    let open;
    const gate = new Promise(resolve => { open = resolve; });
    let calls = 0;
    const fetchFn = async url => {
      if (!url.includes('executeQuery')) return new Response('<html></html>');
      calls++;
      await gate;
      return new Response(reply(0.4, 0.1));
    };
    const pool = async () => [{ id: 35, cookie: 'c35', pooled: 0 }];
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const first = usage({ poolAccounts: pool, fetchFn });
    await settle();
    t.mock.timers.tick(40 * 1000);
    const second = usage({ poolAccounts: pool, fetchFn });
    await settle();
    open();
    assert.deepEqual(await second, await first);
    assert.equal(calls, 1);
  });

  it('reads an account whose last read failed again after 10 minutes', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const calls = [];
    const reads = () => calls.filter(c => c.url.includes('executeQuery')).length;
    const fetchFn = fakeFetch({ c32: 429 }, calls);
    const pool = async () => [{ id: 32, cookie: 'c32', pooled: 0 }];
    const first = await usage({ poolAccounts: pool, fetchFn });
    assert.match(first.error, /HTTP 429/);
    // Magpie's own asks, a minute apart, take the failure.
    for (let i = 1; i < 10; i++) {
      t.mock.timers.tick(60 * 1000);
      assert.deepEqual(await usage({ poolAccounts: pool, fetchFn }), first);
    }
    assert.equal(reads(), 1);
    t.mock.timers.tick(60 * 1000);
    await usage({ poolAccounts: pool, fetchFn });
    assert.equal(reads(), 2);
  });

  it('reads a failed account again at once when Magpie asks again within its minute', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const calls = [];
    const reads = () => calls.filter(c => c.url.includes('executeQuery')).length;
    const answers = { c344: 429 };
    const fetchFn = fakeFetch(answers, calls, { c344: 'e@gmail.com' });
    const pool = async () => [{ id: 344, cookie: 'c344', pooled: 0 }];
    assert.match((await usage({ poolAccounts: pool, fetchFn })).error, /HTTP 429/);
    answers.c344 = reply(0.2, 0.2);
    // Asked again straight away, a refresh pressed twice: the failure stands.
    t.mock.timers.tick(10 * 1000);
    assert.match((await usage({ poolAccounts: pool, fetchFn })).error, /HTTP 429/);
    // Asked again within the minute, half a minute after it failed: tried again.
    t.mock.timers.tick(20 * 1000);
    assert.equal((await usage({ poolAccounts: pool, fetchFn })).windows[0].used, 20);
    assert.equal(reads(), 2);
  });

  it('takes a bound account\'s email from its sign-in instead of the app page', async () => {
    const calls = [];
    const out = await usage({
      poolAccounts: async () => [{ id: 41, cookie: 'c41', pooled: 0 }],
      fetchFn: fakeFetch({ c41: reply(0.1, 0.1) }, calls),
      account: 41,
      email: 'known@gmail.com'
    });
    assert.equal(out.user, 'known@gmail.com');
    assert.deepEqual(calls.map(c => new URL(c.url).pathname), ['/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery']);
  });

  it('says a cookie Google sends to sign-in has expired', async () => {
    await assert.rejects(accountUsage({ cookie: 'c1', pooled: 0 }, { fetchFn: fakeFetch({ c1: 302 }) }), /Cookie 已失效/);
    await assert.rejects(accountUsage({ cookie: 'c1', pooled: 0 }, { fetchFn: fakeFetch({ c1: 500 }) }), /HTTP 500/);
  });

  it('reads the account email from the app page and keeps it', async () => {
    const calls = [];
    const fetchFn = fakeFetch({ c1: reply(0, 0) }, calls, { c1: 'a@gmail.com' });
    assert.equal(await accountEmail({ id: 101, cookie: 'c1', pooled: 0 }, { fetchFn }), 'a@gmail.com');
    assert.equal(await accountEmail({ id: 101, cookie: 'c1', pooled: 0 }, { fetchFn }), 'a@gmail.com');
    assert.equal(calls.length, 1);
    const noEmail = [];
    const pageFetch = fakeFetch({ c2: reply(0, 0) }, noEmail);
    assert.equal(await accountEmail({ id: 102, cookie: 'c2', pooled: 0 }, { fetchFn: pageFetch }), undefined);
    assert.equal(await accountEmail({ id: 102, cookie: 'c2', pooled: 0 }, { fetchFn: pageFetch }), undefined);
    assert.equal(noEmail.length, 1);
    await accountEmail({ id: 102, cookie: 'c2', pooled: 0 }, { fetchFn: pageFetch, emailRetryMs: 0 });
    assert.equal(noEmail.length, 2);
  });

  it('reads an account again, email and usage, once its account index (authuser) changes', async () => {
    // One browser cookie with two Google accounts: /u/0 and /u/1 are different people.
    const calls = [];
    const byIndex = { 0: ['zero@gmail.com', 0.1], 1: ['one@gmail.com', 0.6] };
    const fetchFn = async (url, init) => {
      calls.push({ url, init });
      const [email, used] = byIndex[/\/u\/(\d+)\//.exec(new URL(url).pathname)?.[1] ?? 0];
      if (new URL(url).pathname.endsWith('/app')) {
        return new Response(`<script>window.WIZ_global_data = {"oPEP7c":"${email}"};</script>`, { status: 200 });
      }
      return new Response(reply(used, 0), { status: 200 });
    };
    let authuser = 0;
    const poolAccounts = async () => [{ id: 61, cookie: 'c61', authuser, pooled: 0 }];
    const read = () => usage({ poolAccounts, fetchFn, freshMs: 60000 });

    assert.deepEqual(await read(), { user: 'zero@gmail.com', windows: windowsOf(parseUsage(reply(0.1, 0)).pools) });
    authuser = 1; // changed in the backend's panel
    const out = await read();
    assert.equal(out.user, 'one@gmail.com');
    assert.equal(out.windows[0].used, 60);
    assert.equal(calls.length, 4);

    // A sign-in's email is for the index it was made at: it names the card only while that holds.
    calls.length = 0;
    authuser = 2;
    byIndex[2] = ['two@gmail.com', 0];
    const stale = await usage({ poolAccounts, fetchFn, account: 61, email: 'zero@gmail.com' });
    assert.equal(stale.user, 'two@gmail.com');
    assert.equal(calls.filter(c => c.url.endsWith('/u/2/app')).length, 1);
    authuser = 3;
    byIndex[3] = ['three@gmail.com', 0];
    const kept = await usage({ poolAccounts, fetchFn, account: 61, email: 'three@gmail.com', authuser: 3 });
    assert.equal(kept.user, 'three@gmail.com');
    assert.equal(calls.filter(c => c.url.endsWith('/u/3/app')).length, 0);
  });

  it('shows several accounts as one card at its tightest account, each account in the tooltip', async () => {
    const accounts = [{ id: 5, cookie: 'c5', pooled: 0 }, { id: 6, cookie: 'c6', pooled: 0 }, { id: 7, cookie: 'c7', pooled: 0 }];
    const out = await usage({
      poolAccounts: async () => accounts,
      fetchFn: fakeFetch({ c5: reply(0.35, 0.05), c6: reply(0.37, 0.02), c7: 302 }, [], { c5: 'five@gmail.com' })
    });
    assert.equal(out.user, 'five@gmail.com +2');
    assert.equal(out.error, undefined);
    assert.deepEqual(out.windows.map(w => [w.name, w.used]), [['5 hours', 37], ['7 days', 5]]);
    assert.equal(out.windows[0].display, '各账号已用 five 35%，#6 37%，#7 读取失败');
    assert.equal(out.windows[1].resetsAt, '2026-10-20T23:48:06.036Z');
  });

  it('takes the soonest reset among equally used accounts', async () => {
    const later = reply(0.5, 0.1).replace('2026-10-14T11:48:06.036796Z', '2026-10-14T15:00:00Z');
    const out = await usage({
      poolAccounts: async () => [{ id: 11, cookie: 'a', pooled: 0 }, { id: 12, cookie: 'b', pooled: 0 }],
      fetchFn: fakeFetch({ a: later, b: reply(0.5, 0.1) })
    });
    assert.equal(out.windows[0].resetsAt, '2026-10-14T11:48:06.036Z');
  });

  it('reports every account when none can be read', async () => {
    const out = await usage({ poolAccounts: async () => [{ id: 13, cookie: 'a', pooled: 0 }, { id: 14, cookie: 'b', pooled: 0 }], fetchFn: fakeFetch({ a: 302, b: 500 }) });
    assert.deepEqual(out.windows, []);
    assert.match(out.error, /#13：Cookie 已失效.*；#14：Gemini 返回 HTTP 500/);
  });

  it('makes a single account the card\'s user and reports when nothing can be read', async () => {
    const one = await usage({
      poolAccounts: async () => [{ id: 8, cookie: 'c8', pooled: 0 }],
      fetchFn: fakeFetch({ c8: reply(0.1, 0.2) }, [], { c8: 'one@gmail.com' })
    });
    assert.deepEqual(one.windows.map(w => w.name), ['5 hours', '7 days']);
    assert.equal(one.user, 'one@gmail.com');

    const dead = await usage({ poolAccounts: async () => [{ id: 9, cookie: 'c9', pooled: 0 }], fetchFn: fakeFetch({ c9: 302 }) });
    assert.deepEqual(dead.windows, []);
    assert.match(dead.error, /Cookie 已失效/);

    assert.match((await usage({ poolAccounts: async () => [] })).error, /没有启用/);
    assert.match((await usage({ poolAccounts: async () => { throw new Error('no db'); } })).error, /no db/);
  });

  it('reads only the account a sign-in is bound to', async () => {
    const accounts = async () => [{ id: 21, cookie: 'a', pooled: 0 }, { id: 22, cookie: 'b', pooled: 0 }];
    const fetchFn = fakeFetch({ a: reply(0.9, 0.5), b: reply(0.1, 0.2) }, [], { b: 'b@gmail.com' });
    const out = await usage({ poolAccounts: accounts, fetchFn, account: 22 });
    assert.equal(out.user, 'b@gmail.com');
    assert.deepEqual(out.windows.map(w => [w.name, w.used, w.display]), [['5 hours', 10, undefined], ['7 days', 20, undefined]]);
    assert.match((await usage({ poolAccounts: accounts, fetchFn, account: 99 })).error, /已经没有这个账号（#99）/);
  });

  it('reads enabled accounts, their proxy and whether the pool has any from the backend database', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-gemini-web-usage-'));
    const db = new DatabaseSync(path.join(dir, 'gemini.db'));
    db.exec(`CREATE TABLE proxies (id INTEGER PRIMARY KEY, name TEXT, url TEXT, enabled INTEGER);
      CREATE TABLE accounts (id INTEGER PRIMARY KEY, label TEXT, cookie TEXT, status TEXT, proxy_id INTEGER);
      INSERT INTO proxies VALUES (1, 'p1', 'http://p1', 1), (2, 'p2', 'http://p2', 0);
      INSERT INTO accounts VALUES (5, 'a', 'c5', 'enabled', 1), (6, 'b', 'c6', 'disabled', 0), (7, 'c', 'c7', 'enabled', 2);`);
    const rows = async () => (await poolAccounts(dir)).map(r => ({ ...r }));
    assert.deepEqual(await rows(), [
      { id: 5, label: 'a', cookie: 'c5', proxy: 'http://p1', proxyEnabled: 1, pooled: 1 },
      { id: 7, label: 'c', cookie: 'c7', proxy: 'http://p2', proxyEnabled: 0, pooled: 1 }
    ]);

    // A pool whose proxies are all disabled is still a pool: the backend doesn't go direct.
    db.exec('UPDATE proxies SET enabled = 0');
    assert.deepEqual((await rows()).map(r => [r.id, r.proxyEnabled, r.pooled]), [[5, 0, 1], [7, 0, 1]]);
    db.exec('DELETE FROM proxies');
    assert.deepEqual((await rows()).map(r => [r.id, r.proxy, r.pooled]), [[5, null, 0], [7, null, 0]]);
    db.exec('ALTER TABLE accounts ADD COLUMN authuser INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE accounts SET authuser = 2 WHERE id = 7');
    assert.deepEqual((await rows()).map(r => [r.id, r.authuser]), [[5, 0], [7, 2]]);
    db.close();

    const calls = [];
    const fetchFn = fakeFetch({ c7: reply(0.25, 0.1) }, calls, { c7: 'u2@gmail.com' });
    await accountUsage({ id: 7, cookie: 'c7', authuser: 2, pooled: 0 }, { fetchFn });
    assert.equal(await accountEmail({ id: 707, cookie: 'c7', authuser: 2, pooled: 0 }, { fetchFn }), 'u2@gmail.com');
    assert.equal(new URL(calls[0].url).pathname, '/u/2/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery');
    assert.equal(calls[0].init.headers.Referer, 'https://gemini.google.com/u/2/usage');
    assert.equal(calls[0].init.headers['X-Goog-AuthUser'], '2');
    assert.equal(calls[1].url, 'https://gemini.google.com/u/2/app');
  });

  it('reads no usage for a backend the plugin does not manage', async () => {
    const plugin = await GeminiWebPlugin({}, {});
    const out = await plugin.auth.usage(async () => ({ type: 'api', key: 'k', metadata: { baseURL: 'http://127.0.0.1:9/v1' } }));
    assert.deepEqual(out.windows, []);
    assert.match(out.error, /本地后端/);
    assert.equal(out.signIn, 'kept');
    assert.match((await plugin.auth.usage(async () => undefined)).error, /还没有登录/);
  });
});
