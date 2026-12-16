import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { GeminiWebPlugin } from '../index.mjs';
import { binaryPath, ensureBackend, installBackend, localBackend, pinnedBinary } from '../lib/native.mjs';
import { parseCookieInput, parseSignInPaste, parseAuthuser, importCookie, ensureProxy, validateProxyURL, requireLoginBackend, REQUIRED_COOKIES, recoverCooledProxies, resetProxyRecoveryState, noteProxyPoolHealthy, classifyProxyFailure, explainProxyFailure, PROXY_RECOVERY_BACKOFF_MS } from '../lib/setup.mjs';
import { emptyStaticSelects, resolvePrompts, retainAnswered, magpiePassesInputs } from './helpers/host-login-contract.mjs';

const LOGIN_CAPABILITIES = { capabilities: { account_proxy_binding: true } };

const SIGNED_IN = REQUIRED_COOKIES.map(n => `${n}=v-${n}`).join('; ');

function makeDataDir({ port = 8083, binary = 'fake backend', platform = 'darwin' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-gemini-web-setup-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  if (binary !== null) fs.writeFileSync(binaryPath(dir, platform), binary, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port }));
  fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_test', adminToken: 'admin_test' }));
  return dir;
}

// trustBinary marks the fake binary as a known local build, the way backend:install:argon does.
function trustBinary(dir, platform = 'darwin') {
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(binaryPath(dir, platform))).digest('hex');
  fs.writeFileSync(path.join(dir, 'argon-build.json'), JSON.stringify({ sha256 }));
}

function fakeSpawn(calls) {
  return (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.pid = 4242;
    child.unref = () => {};
    return child;
  };
}

describe('24. Cookie input parsing', () => {
  it('accepts the Cookie request header, with or without prefix and quotes', () => {
    assert.equal(parseCookieInput(SIGNED_IN), SIGNED_IN);
    assert.equal(parseCookieInput(`cookie: ${SIGNED_IN}`), SIGNED_IN);
    assert.equal(parseCookieInput(`"${SIGNED_IN}; NID=x"`), `${SIGNED_IN}; NID=x`);
  });

  it('keeps google.com rows from a DevTools cookie table and drops other domains', () => {
    const rows = REQUIRED_COOKIES.map(n => `${n}\tv-${n}\t.google.com\t/\t2027-01-01\t10`);
    rows.push('OTHER\tx\t.youtube.com\t/\t2027-01-01\t5');
    rows.push('_ga\ty\tgemini.google.com\t/\t2027-01-01\t5');
    assert.equal(parseCookieInput(rows.join('\n')), `${SIGNED_IN}; _ga=y`);
  });

  it('accepts cookie-editor JSON exports', () => {
    const json = REQUIRED_COOKIES.map(n => ({ name: n, value: `v-${n}`, domain: '.google.com' }));
    json.push({ name: 'OTHER', value: 'x', domain: '.example.com' });
    assert.equal(parseCookieInput(JSON.stringify(json)), SIGNED_IN);
    assert.equal(parseCookieInput(JSON.stringify({ cookie: SIGNED_IN })), SIGNED_IN);
  });

  it('names the sign-in cookies that are missing', () => {
    assert.throws(() => parseCookieInput(''), /没有收到 Cookie/);
    assert.throws(() => parseCookieInput('SID=a; HSID=b; NID=c'), /缺少 SSID、APISID、SAPISID、__Secure-1PSID、OSID/);
  });

  it('rejects a cookie that has the older sign-in set but no OSID', () => {
    const without = REQUIRED_COOKIES.filter(n => n !== 'OSID').map(n => `${n}=v-${n}`).join('; ');
    assert.throws(() => parseCookieInput(without), /缺少 OSID/);
  });
});

describe('Google session index', () => {
  it('defaults single-account sessions to zero and accepts explicit indices', () => {
    for (const value of [undefined, null, '', ' ', '0', 0]) assert.equal(parseAuthuser(value), 0);
    for (const value of [4, '4', ' 4 ']) assert.equal(parseAuthuser(value), 4);
    assert.equal(parseAuthuser('9'), 9);
  });

  it('rejects malformed indices before any backend request', async () => {
    for (const value of [-1, 10, '1.5', '1e2', '0x4', '/u/4/app', true, [], {}, Infinity, '9007199254740992']) {
      await assert.rejects(importCookie({}, SIGNED_IN, {
        authuser: value,
        fetchFn: () => assert.fail('invalid authuser must not reach the backend')
      }), /账号索引须为 0–9 的整数/);
    }
  });
});

describe('25. Cookie import through the admin API', () => {
  const setup = { origin: 'http://127.0.0.1:1', adminToken: 'admin_test' };

  function adminFetch(check, calls) {
    return async (url, init) => {
      calls.push({ path: new URL(url).pathname, method: init.method, auth: init.headers?.Authorization, body: init.body });
      if (new URL(url).pathname === '/') return Response.json(LOGIN_CAPABILITIES);
      if (init.method === 'POST' && url.endsWith('/cookies')) return Response.json({ id: 7 });
      if (url.endsWith('/check')) return check();
      return Response.json({ ok: true });
    };
  }

  it('adds the account and checks it', async () => {
    const calls = [];
    const r = await importCookie(setup, SIGNED_IN, { fetchFn: adminFetch(() => Response.json({ ok: true, detail: 'fine' }), calls) });
    assert.deepEqual(r, { id: 7, detail: 'fine' });
    assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['GET /', 'POST /admin/api/cookies', 'POST /admin/api/cookies/7/check']);
    assert.equal(calls[1].auth, 'Bearer admin_test');
    assert.equal(JSON.parse(calls[1].body).cookie, SIGNED_IN);
    assert.equal(JSON.parse(calls[1].body).authuser, 0);
  });

  it('removes an account that fails the check', async () => {
    const calls = [];
    await assert.rejects(
      importCookie(setup, SIGNED_IN, { fetchFn: adminFetch(() => Response.json({ ok: false, detail: 'signed out' }), calls) }),
      /无法登录 Gemini：signed out/
    );
    assert.equal(calls.at(-1).method, 'DELETE');
    assert.equal(calls.at(-1).path, '/admin/api/cookies/7');
  });

  it('removes the account when the check itself errors', async () => {
    const calls = [];
    await assert.rejects(
      importCookie(setup, SIGNED_IN, { fetchFn: adminFetch(() => Response.json({ error: 'boom' }, { status: 500 }), calls) }),
      /HTTP 500/
    );
    assert.equal(calls.at(-1).method, 'DELETE');
  });

  // The check is the backend fetching gemini.google.com; one that never answers is the backend
  // not reaching Google, not the plugin not reaching the backend.
  it('says a check that times out is the backend not reaching Google, and removes the account', async () => {
    const calls = [];
    const timeout = () => { throw new DOMException('The operation timed out.', 'TimeoutError'); };
    await assert.rejects(importCookie(setup, SIGNED_IN, { fetchFn: adminFetch(timeout, calls) }), err => {
      assert.match(err.message, /60 秒内没检测完这个 Cookie/);
      assert.match(err.message, /http:\/\/127\.0\.0\.1:1\/admin 的代理池/);
      assert.doesNotMatch(err.message, /连不上本地/);
      return true;
    });
    assert.equal(calls.at(-1).method, 'DELETE');
  });

  it('says the backend could not reach Google when its check fetch fails, not that the cookie is bad', async () => {
    const calls = [];
    const failed = () => Response.json({ ok: false, detail: '检测失败：dial tcp 1.2.3.4:443: i/o timeout' });
    await assert.rejects(importCookie(setup, SIGNED_IN, { fetchFn: adminFetch(failed, calls) }), err => {
      assert.match(err.message, /没能访问 gemini\.google\.com.*i\/o timeout/);
      assert.match(err.message, /代理池/);
      assert.doesNotMatch(err.message, /无法登录/);
      return true;
    });
    assert.equal(calls.at(-1).method, 'DELETE');
  });

  it('still says the backend is unreachable when the request itself fails', async () => {
    const refused = async () => { throw new TypeError('fetch failed'); };
    await assert.rejects(importCookie(setup, SIGNED_IN, { fetchFn: refused }), /无法确认本地 Gemini Web 后端的登录能力.*fetch failed/);
  });

  it('validates proxy URLs and configures the backend proxy pool before checking a cookie', async () => {
    assert.equal(validateProxyURL(''), '');
    assert.equal(validateProxyURL('  http://127.0.0.1:7890 '), 'http://127.0.0.1:7890');
    assert.equal(validateProxyURL('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
    assert.throws(() => validateProxyURL('127.0.0.1:7890'), /代理地址/);
    assert.throws(() => validateProxyURL('ftp://127.0.0.1:21'), /http:\/\/、https:\/\/、socks5:\/\//);

    const calls = [];
    let proxies = [];
    const fetchFn = async (url, init) => {
      const pathname = new URL(url).pathname;
      calls.push({ path: pathname, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      if (pathname === '/') return Response.json(LOGIN_CAPABILITIES);
      if (pathname === '/admin/api/proxies' && init.method === 'GET') return Response.json({ items: proxies });
      if (pathname === '/admin/api/proxies' && init.method === 'POST') {
        proxies = [{ id: 3, name: 'Magpie', url: JSON.parse(init.body).url, enabled: true, fail_count: 0 }];
        return Response.json({ id: 3 });
      }
      if (pathname === '/admin/api/proxies/3' && init.method === 'PATCH') {
        Object.assign(proxies[0], JSON.parse(init.body));
        return Response.json({ ok: true });
      }
      if (pathname === '/admin/api/proxies/3/reset' && init.method === 'POST') {
        proxies[0].fail_count = 0;
        return Response.json({ ok: true });
      }
      if (pathname === '/admin/api/cookies' && init.method === 'POST') return Response.json({ id: 7 });
      if (pathname === '/admin/api/cookies/7/check') return Response.json({ ok: true, detail: 'via proxy' });
      return Response.json({ ok: true });
    };

    const r = await importCookie(setup, SIGNED_IN, { proxy: 'http://127.0.0.1:7890', fetchFn });
    assert.deepEqual(r, { id: 7, detail: 'via proxy' });
    assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), [
      'GET /',
      'GET /admin/api/proxies',
      'POST /admin/api/proxies',
      'POST /admin/api/cookies',
      'POST /admin/api/cookies/7/check'
    ]);
    assert.equal(calls.find(c => c.path === '/admin/api/cookies').body.proxy_id, 3, 'account must be bound to the chosen proxy before check');

    // Updating the Magpie proxy URL and resetting failures reuses the existing pool row in-place.
    calls.length = 0;
    proxies[0].enabled = false;
    proxies[0].fail_count = 5;
    await ensureProxy(setup, 'http://127.0.0.1:10809', { fetchFn });
    assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), [
      'GET /admin/api/proxies',
      'PATCH /admin/api/proxies/3',
      'POST /admin/api/proxies/3/reset'
    ]);
    assert.equal(proxies[0].url, 'http://127.0.0.1:10809');
    assert.equal(proxies[0].enabled, true);
    assert.equal(proxies[0].fail_count, 0);
  });

  it('rejects legacy, upstream and unadvertised builds before sending cookies or changing proxies', async () => {
    for (const info of [
      { version: '4.22.0-magpie.1' }, { version: '4.26.0' },
      { version: '4.26.0-magpie.1' }, { capabilities: { account_proxy_binding: 'true' } }
    ]) {
      const calls = [];
      await assert.rejects(importCookie(setup, SIGNED_IN, {
        proxy: 'http://127.0.0.1:7890',
        fetchFn: async (url, init) => { calls.push([url, init]); return Response.json(info); }
      }), /不支持登录时绑定代理/);
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], `${setup.origin}/`);
      assert.equal(calls[0][1].method, 'GET');
      assert.equal(calls[0][1].body, undefined);
    }
  });

  it('includes the correct custom data directory and PowerShell literal quoting in recovery instructions', async () => {
    await assert.rejects(requireLoginBackend(setup, {
      platform: 'win32', dataDir: path.resolve("review user's $data space"),
      fetchFn: async () => Response.json({ version: '4.22.0-magpie.1' })
    }), err => {
      assert.match(err.message, /任务管理器.*gemini-web2api-go\.exe/);
      assert.match(err.message, /backend\.mjs' install --data-dir='/);
      assert.ok(err.message.includes("user''s $data space'"));
      assert.match(err.message, /GEMINI_WEB_PROXY/);
      return true;
    });
  });
});

describe('26. ensureBackend', () => {
  it('leaves a backend that already answers with this key alone', async () => {
    const dataDir = makeDataDir();
    const spawned = [];
    const setup = await ensureBackend({
      dataDir,
      platform: 'darwin',
      arch: 'arm64',
      fetchFn: async (url, init) => {
        const pathname = new URL(url).pathname;
        if (pathname === '/v1/models') {
          assert.equal(init.headers.Authorization, 'Bearer gw_test');
          return Response.json({ data: [] });
        }
        if (pathname === '/admin/api/config') {
          assert.equal(init.headers.Authorization, 'Bearer admin_test');
          return Response.json({ config: { strict_model: true } });
        }
        throw new Error(`unexpected ${init?.method || 'GET'} ${pathname}`);
      },
      spawnFn: fakeSpawn(spawned)
    });
    assert.equal(setup.baseURL, 'http://127.0.0.1:8083/v1');
    assert.equal(setup.apiKey, 'gw_test');
    assert.equal(spawned.length, 0);
    const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    assert.equal(config.strict_model, true);
    assert.equal(Object.hasOwn(config, 'fallback_direct'), false);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('starts a trusted backend in the background and waits for it', async () => {
    const dataDir = makeDataDir();
    trustBinary(dataDir);
    const spawned = [];
    const setup = await ensureBackend({
      dataDir,
      platform: 'darwin',
      arch: 'arm64',
      fetchFn: async () => {
        if (!spawned.length) throw new Error('ECONNREFUSED');
        return Response.json({ data: [] });
      },
      spawnFn: fakeSpawn(spawned)
    });
    assert.equal(setup.origin, 'http://127.0.0.1:8083');
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, path.join(dataDir, 'bin', 'gemini-web2api-go'));
    assert.equal(spawned[0].opts.detached, true);
    assert.equal(spawned[0].opts.env.API_KEY, 'gw_test');
    assert.equal(spawned[0].opts.env.ADMIN_TOKEN, 'admin_test');
    assert.equal(fs.readFileSync(path.join(dataDir, 'backend.pid'), 'utf8'), '4242\n');
    assert.equal(fs.existsSync(path.join(dataDir, '.setup.lock')), false);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('refuses a port held by another service', async () => {
    const dataDir = makeDataDir();
    trustBinary(dataDir);
    const spawned = [];
    await assert.rejects(
      ensureBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        fetchFn: async () => new Response('unauthorized', { status: 401 }),
        spawnFn: fakeSpawn(spawned)
      }),
      /already used by another service/
    );
    assert.equal(spawned.length, 0);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('fetches the pinned release and does not launch or delete the old binary on a bad download', async () => {
    const dataDir = makeDataDir();
    const spawned = [];
    const urls = [];
    await assert.rejects(
      ensureBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        fetchFn: async url => {
          urls.push(String(url));
          if (String(url).includes('github.com')) return new Response('tampered', { status: 200 });
          throw new Error('ECONNREFUSED');
        },
        spawnFn: fakeSpawn(spawned)
      }),
      /SHA256 checksum mismatch/
    );
    assert.ok(urls.includes(pinnedBinary('darwin', 'arm64').url));
    assert.equal(fs.readFileSync(path.join(dataDir, 'bin', 'gemini-web2api-go'), 'utf8'), 'fake backend');
    assert.equal(spawned.length, 0);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('localBackend is null until a backend is installed', () => {
    const dataDir = makeDataDir({ binary: null });
    assert.equal(localBackend({ dataDir, platform: 'darwin' }), null);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('kills the spawned child and cleans up backend.pid when startup times out', async () => {
    const dataDir = makeDataDir();
    trustBinary(dataDir);
    const signals = [];
    await assert.rejects(
      ensureBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        startTimeoutMs: 50,
        fetchFn: async () => { throw new Error('ECONNREFUSED'); },
        spawnFn: () => {
          const child = new EventEmitter();
          child.pid = 999999;
          child.kill = sig => { signals.push(sig); };
          child.unref = () => {};
          return child;
        }
      }),
      /did not start within/
    );
    assert.deepEqual(signals, ['SIGTERM']);
    assert.equal(fs.existsSync(path.join(dataDir, 'backend.pid')), false);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('forwards proxy to installBackend and downloads through a local HTTP proxy', async () => {
    const dataDir = makeDataDir({ binary: null });
    const payload = Buffer.from('proxied backend binary');
    const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');
    const proxiedRequests = [];
    const proxyServer = http.createServer((req, res) => {
      proxiedRequests.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(payload);
    });
    await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyURL = `http://127.0.0.1:${proxyServer.address().port}`;
    try {
      await installBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        url: 'http://release.invalid/gemini-web2api-go',
        expectedHash,
        proxy: proxyURL
      });
      assert.equal(proxiedRequests.length, 1);
      assert.equal(proxiedRequests[0], 'http://release.invalid/gemini-web2api-go');
      assert.deepEqual(fs.readFileSync(path.join(dataDir, 'bin', 'gemini-web2api-go')), payload);
    } finally {
      await new Promise(resolve => proxyServer.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  function openKv(dataDir, raw) {
    const db = new DatabaseSync(path.join(dataDir, 'gemini.db'));
    db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)');
    if (raw !== undefined) db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('runtime_config', raw);
    db.close();
  }

  function readKv(dataDir) {
    const db = new DatabaseSync(path.join(dataDir, 'gemini.db'), { readOnly: true });
    try {
      return db.prepare("SELECT v FROM kv WHERE k = 'runtime_config'").get()?.v ?? null;
    } finally {
      db.close();
    }
  }

  // adminConfig is what a running backend reports before strict_model is switched on.
  function runningFetch(puts, current = {
    strict_model: false, fallback_direct: false, temporary_chat: true, retry_attempts: 3
  }) {
    return async (url, init) => {
      const pathname = new URL(url).pathname;
      const method = init?.method || 'GET';
      if (pathname === '/v1/models') {
        assert.equal(init.headers.Authorization, 'Bearer gw_test');
        return Response.json({ data: [] });
      }
      if (pathname === '/admin/api/config' && method === 'GET') {
        assert.equal(init.headers.Authorization, 'Bearer admin_test');
        return Response.json({ config: current });
      }
      if (pathname === '/admin/api/config' && method === 'PUT') {
        assert.equal(init.headers.Authorization, 'Bearer admin_test');
        assert.equal(init.headers['Content-Type'], 'application/json');
        const body = JSON.parse(init.body);
        puts.push(body);
        return Response.json({ ok: true, config: body });
      }
      throw new Error(`unexpected ${method} ${pathname}`);
    };
  }

  it('turns strict_model on for a running backend that inherited the installer default', async () => {
    const dataDir = makeDataDir();
    openKv(dataDir);
    const puts = [];
    const opts = {
      dataDir,
      platform: 'darwin',
      arch: 'arm64',
      fetchFn: runningFetch(puts),
      spawnFn: () => { throw new Error('must not restart'); }
    };
    try {
      const setup = await ensureBackend(opts);
      assert.equal(setup.apiKey, 'gw_test');
      const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
      assert.equal(config.host, '127.0.0.1');
      assert.equal(config.port, 8083);
      assert.equal(config.strict_model, true);
      assert.equal(Object.hasOwn(config, 'fallback_direct'), false);
      assert.equal(puts.length, 1);
      assert.equal(puts[0].strict_model, true);
      assert.equal(puts[0].fallback_direct, false);
      assert.equal(puts[0].temporary_chat, true);
      assert.equal(puts[0].retry_attempts, 3);
      assert.equal(readKv(dataDir), '{"strict_model":true}');

      await ensureBackend(opts);
      assert.equal(puts.length, 1);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps other saved runtime keys when strict_model was not chosen', async () => {
    const dataDir = makeDataDir();
    openKv(dataDir, '{"retry_attempts":4}');
    const puts = [];
    try {
      await ensureBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        fetchFn: runningFetch(puts),
        spawnFn: () => { throw new Error('must not restart'); }
      });
      assert.equal(puts.length, 1);
      assert.equal(puts[0].strict_model, true);
      assert.equal(puts[0].retry_attempts, 3);
      assert.equal(readKv(dataDir), '{"retry_attempts":4,"strict_model":true}');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not override a strict_model boolean saved by the admin panel', async () => {
    const dataDir = makeDataDir();
    const saved = '{"strict_model":false,"temporary_chat":false}';
    openKv(dataDir, saved);
    const puts = [];
    const calls = [];
    try {
      await ensureBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        fetchFn: async (url, init) => {
          calls.push(new URL(url).pathname);
          return runningFetch(puts)(url, init);
        },
        spawnFn: () => { throw new Error('must not restart'); }
      });
      assert.deepEqual(calls, ['/v1/models']);
      assert.equal(puts.length, 0);
      assert.equal(readKv(dataDir), saved);
      const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
      assert.equal(config.strict_model, true);
      assert.equal(config.port, 8083);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not change a config.json that already chooses strict_model', async () => {
    const dataDir = makeDataDir();
    const configPath = path.join(dataDir, 'config.json');
    const written = JSON.stringify({ host: '127.0.0.1', port: 8083, strict_model: false, temporary_chat: false });
    fs.writeFileSync(configPath, written);
    openKv(dataDir);
    const puts = [];
    try {
      await ensureBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        fetchFn: runningFetch(puts),
        spawnFn: () => { throw new Error('must not restart'); }
      });
      assert.equal(puts.length, 0);
      assert.equal(fs.readFileSync(configPath, 'utf8'), written);
      assert.equal(readKv(dataDir), null);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not create gemini.db and does not rewrite a non-database file', async () => {
    const missing = makeDataDir();
    const puts = [];
    try {
      await ensureBackend({
        dataDir: missing,
        platform: 'darwin',
        arch: 'arm64',
        fetchFn: runningFetch(puts),
        spawnFn: () => { throw new Error('must not restart'); }
      });
      assert.equal(puts.length, 1);
      assert.equal(fs.existsSync(path.join(missing, 'gemini.db')), false);
    } finally {
      fs.rmSync(missing, { recursive: true, force: true });
    }

    const dataDir = makeDataDir();
    const dbPath = path.join(dataDir, 'gemini.db');
    fs.writeFileSync(dbPath, 'existing account database');
    const before = fs.readFileSync(dbPath);
    const admin = [];
    try {
      await ensureBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        fetchFn: async (url, init) => {
          const pathname = new URL(url).pathname;
          if (pathname === '/admin/api/config') admin.push(pathname);
          if (pathname !== '/v1/models') throw new Error(`unexpected ${pathname}`);
          return Response.json({ data: [] });
        },
        spawnFn: () => { throw new Error('must not restart'); }
      });
      assert.deepEqual(admin, []);
      assert.deepEqual(fs.readFileSync(dbPath), before);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).strict_model, true);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('still returns the running backend when the admin config call fails', async () => {
    const dataDir = makeDataDir();
    const errors = [];
    const orig = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const setup = await ensureBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        fetchFn: async (url, init) => {
          const pathname = new URL(url).pathname;
          if (pathname === '/v1/models') return Response.json({ data: [] });
          assert.equal(init.headers.Authorization, 'Bearer admin_test');
          return new Response('no', { status: 500 });
        },
        spawnFn: () => { throw new Error('must not restart'); }
      });
      assert.equal(setup.baseURL, 'http://127.0.0.1:8083/v1');
      assert.match(errors.join('\n'), /could not turn on strict_model: HTTP 500/);
      assert.equal(errors.join('\n').includes('admin_test'), false);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).strict_model, true);
    } finally {
      console.error = orig;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('27. One-click sign-in through the plugin', () => {
  let backendCapabilities = LOGIN_CAPABILITIES;
  let server;
  let dataDir;
  let previousDataDir;
  const accounts = new Map();
  let nextId = 1;
  // The backend's database, which the plugin reads the pool from: the fake backend keeps its
  // accounts there too.
  let db;
  const PROXY_ENV = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'GEMINI_WEB_PROXY'];
  const savedEnv = {};

  before(async () => {
    // Magpie's host has no proxy variables of its own (see egress in lib/usage.mjs).
    PROXY_ENV.forEach(k => { savedEnv[k] = process.env[k]; delete process.env[k]; });
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const send = (status, data) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(data));
        };
        if (req.url === '/') return send(200, backendCapabilities);
        if (req.url === '/v1/models') {
          return req.headers.authorization === 'Bearer gw_test' ? send(200, { data: [] }) : send(401, { error: 'bad key' });
        }
        if (req.headers.authorization !== 'Bearer admin_test') return send(401, { error: 'bad admin token' });
        if (req.method === 'GET' && req.url === '/admin/api/proxies') {
          const items = db.prepare('SELECT id, name, url, enabled FROM proxies ORDER BY id').all()
            .map(p => ({ ...p, enabled: p.enabled === 1, fail_count: 0 }));
          return send(200, { items });
        }
        if (req.method === 'POST' && req.url === '/admin/api/proxies') {
          const parsed = JSON.parse(body);
          const id = nextId++;
          db.prepare('INSERT INTO proxies (id, name, url, enabled) VALUES (?, ?, ?, 1)').run(id, parsed.name, parsed.url);
          return send(200, { id });
        }
        if (req.method === 'POST' && req.url === '/admin/api/cookies') {
          const parsed = JSON.parse(body);
          const id = nextId++;
          const proxyId = Number.isInteger(parsed.proxy_id) ? parsed.proxy_id : 0;
          accounts.set(id, { cookie: parsed.cookie, proxyId, checkedProxyId: null });
          db.prepare(`INSERT INTO accounts (id, label, cookie, status, proxy_id, authuser) VALUES (?, 'Magpie', ?, 'enabled', ?, ?)`)
            .run(id, parsed.cookie, proxyId, parsed.authuser ?? 0);
          return send(200, { id });
        }
        const m = req.url.match(/^\/admin\/api\/cookies\/(\d+)(\/check)?$/);
        if (m && req.method === 'POST' && m[2]) {
          const entry = accounts.get(Number(m[1]));
          const cookie = entry?.cookie || '';
          if (entry) {
            const row = db.prepare('SELECT proxy_id, authuser FROM accounts WHERE id = ?').get(Number(m[1]));
            entry.checkedProxyId = row?.proxy_id ?? 0;
            entry.checkedAuthuser = row?.authuser ?? 0;
          }
          return send(200, cookie.includes('SID=good') ? { ok: true, detail: 'ok' } : { ok: false, detail: 'not signed in' });
        }
        if (m && req.method === 'DELETE') {
          accounts.delete(Number(m[1]));
          db.prepare('DELETE FROM accounts WHERE id = ?').run(Number(m[1]));
          return send(200, {});
        }
        send(404, { error: 'not found' });
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    dataDir = makeDataDir({ port: server.address().port, platform: process.platform });
    db = new DatabaseSync(path.join(dataDir, 'gemini.db'));
    db.exec(`CREATE TABLE proxies (id INTEGER PRIMARY KEY, name TEXT, url TEXT, enabled INTEGER);
      CREATE TABLE accounts (id INTEGER PRIMARY KEY, label TEXT, cookie TEXT, status TEXT, proxy_id INTEGER,
        last_used_at INTEGER NOT NULL DEFAULT 0, authuser INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE requests (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, account_id INTEGER);`);
    previousDataDir = process.env.GEMINI_WEB_DATA_DIR;
    process.env.GEMINI_WEB_DATA_DIR = dataDir;
  });

  after(() => {
    server.close();
    db.close();
    PROXY_ENV.forEach(k => {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    });
    if (previousDataDir === undefined) delete process.env.GEMINI_WEB_DATA_DIR;
    else process.env.GEMINI_WEB_DATA_DIR = previousDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function oauthMethod() {
    const plugin = await GeminiWebPlugin({});
    const method = plugin.auth.methods[0];
    assert.equal(method.type, 'oauth');
    return method;
  }

  it('offers one-click setup first and keeps the custom-backend method', async () => {
    const plugin = await GeminiWebPlugin({});
    assert.deepEqual(plugin.auth.methods.map(m => m.type), ['oauth', 'api', 'oauth']);
  });

  it('blocks a reused live legacy backend before changing its pool, and permits login after its upgrade', async () => {
    const method = await oauthMethod();
    const before = nextId;
    backendCapabilities = { version: '4.22.0-magpie.1' };
    try {
      // authorize returns at once (see the first-download test); the check comes in the callback.
      const blocked = await method.authorize({ proxy: 'http://127.0.0.1:7890' });
      const result = await blocked.callback(SIGNED_IN);
      assert.equal(result.type, 'failed');
      assert.match(result.error, /请先升级/);
      assert.equal(nextId, before, 'no proxy or account may be added to the old backend');
    } finally { backendCapabilities = LOGIN_CAPABILITIES; }
    const pending = await method.authorize();
    assert.equal(pending.method, 'code');
  });

  it('rechecks capability if an old service replaces the backend while the cookie form is open', async () => {
    const pending = await (await oauthMethod()).authorize();
    const before = nextId;
    backendCapabilities = { version: '4.22.0-magpie.1' };
    try {
      const result = await pending.callback(SIGNED_IN);
      assert.equal(result.type, 'failed');
      assert.match(result.error, /请先升级/);
      assert.equal(nextId, before);
    } finally { backendCapabilities = LOGIN_CAPABILITIES; }
  });

  it('signs in with the local backend key after a working cookie is imported', async () => {
    const pending = await (await oauthMethod()).authorize();
    assert.equal(pending.method, 'code');
    assert.match(pending.url, /^https:\/\/gemini\.google\.com\//);
    assert.match(pending.instructions, /cookie/);

    // the Google email comes from the signed-in app page, answered here
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => url === 'https://gemini.google.com/app'
      ? Promise.resolve(new Response('{"oPEP7c":"setup@gmail.com"}'))
      : realFetch(url, init);
    let result;
    try {
      result = await pending.callback(`cookie: ${SIGNED_IN.replace('SID=v-SID', 'SID=good')}`);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(result, {
      type: 'success',
      key: 'gw_test',
      metadata: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, account: [...accounts.keys()][0], email: 'setup@gmail.com' }
    });
    assert.equal(accounts.size, 1);
  });

  it('signs in without the email while the new account has no known way out', async () => {
    // A pool with proxies: the backend binds the account to one on its first request.
    db.exec(`INSERT INTO proxies VALUES (1, 'p1', 'http://127.0.0.1:7890', 1)`);
    const pending = await (await oauthMethod()).authorize();
    const realFetch = globalThis.fetch;
    const google = [];
    globalThis.fetch = (url, init) => {
      if (String(url).startsWith('https://gemini.google.com/')) google.push(url);
      return realFetch(url, init);
    };
    let result;
    try {
      result = await pending.callback(SIGNED_IN.replace('SID=v-SID', 'SID=good-pooled'));
    } finally {
      globalThis.fetch = realFetch;
      db.exec('DELETE FROM proxies');
    }
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.account, nextId - 1);
    assert.equal(result.metadata.email, undefined);
    assert.deepEqual(google, []);
  });

  it('fails without keeping the account when the cookie does not sign in', async () => {
    const before = accounts.size;
    const pending = await (await oauthMethod()).authorize();
    const result = await pending.callback(SIGNED_IN);
    assert.equal(result.type, 'failed');
    assert.match(result.error, /not signed in/);
    assert.equal(accounts.size, before);
  });

  it('signs in to an account already in the backend pool, one sign-in per Google account', async () => {
    // Only these accounts in the pool.
    db.exec(`UPDATE accounts SET status = 'disabled';
      INSERT INTO accounts (id, label, cookie, status, proxy_id) VALUES (41, 'Magpie', 'SID=pool-a', 'enabled', 0),
        (42, 'Magpie', 'SID=pool-b', 'enabled', 0), (43, 'Magpie', 'SID=pool-c', 'disabled', 0);`);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url !== 'https://gemini.google.com/app') return realFetch(url, init);
      return new Response(init.headers.Cookie === 'SID=pool-a' ? '{"oPEP7c":"pool-a@gmail.com"}' : '<html></html>');
    };
    try {
      const method = (await GeminiWebPlugin({})).auth.methods[2];
      assert.equal(method.prompts[0].key, 'dynamic_prompt');
      assert.equal(method.prompts[0].condition(), false);
      assert.equal(magpiePassesInputs(method), true);
      assert.deepEqual(emptyStaticSelects([method]), []);
      const question = await method.ask({});
      assert.equal(question.type, 'select');
      assert.deepEqual(question.options.map(o => [o.label, o.value]), [['pool-a@gmail.com', '41'], ['#42', '42']]);
      assert.equal(await method.ask({ account: '41' }), null);

      const pending = await method.authorize({ account: '41' });
      assert.equal(pending.method, 'auto');
      assert.deepEqual(await pending.callback(), {
        type: 'success',
        key: 'gw_test',
        metadata: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, account: 41, email: 'pool-a@gmail.com' }
      });
      await assert.rejects(method.authorize({ account: '43' }), /没有启用的账号 #43/);

      const listed = await resolvePrompts(method, {});
      assert.deepEqual(listed.map(prompt => prompt.key), ['account']);
      const chosen = retainAnswered(method, listed, await resolvePrompts(method, { account: '41' }), { account: '41' });
      assert.equal(chosen.some(prompt => prompt.key === 'account' && prompt.options.some(option => option.value === '41')), true);

      const agent = (await GeminiWebPlugin({ project: { id: 'agent2api' } })).auth.methods[2];
      assert.deepEqual(agent.prompts, []);
      assert.deepEqual(emptyStaticSelects([agent]), []);
      const agentListed = await resolvePrompts(agent, {});
      assert.deepEqual(agentListed.map(prompt => prompt.key), ['account']);
    } finally {
      globalThis.fetch = realFetch;
      db.exec(`DELETE FROM accounts WHERE id IN (41, 42, 43); UPDATE accounts SET status = 'enabled';`);
    }
  });

  it('fails with the missing cookie names before calling the backend', async () => {
    const before = nextId;
    const pending = await (await oauthMethod()).authorize();
    const result = await pending.callback('NID=1');
    assert.equal(result.type, 'failed');
    assert.match(result.error, /缺少 SID/);
    assert.equal(nextId, before);
  });

  it('shows the cookie steps while a first download runs, and fails in the callback if it does', { timeout: 5000 }, async () => {
    // Magpie gives authorize one minute, less than a first download can take.
    const fresh = makeDataDir({ binary: null, platform: process.platform });
    process.env.GEMINI_WEB_DATA_DIR = fresh;
    let finish;
    const download = new Promise(resolve => { finish = resolve; });
    const realFetch = globalThis.fetch;
    globalThis.fetch = () => download;
    try {
      const pending = await (await oauthMethod()).authorize();
      assert.equal(pending.method, 'code');
      finish(new Response('', { status: 503 }));
      const result = await pending.callback(SIGNED_IN);
      assert.equal(result.type, 'failed');
      assert.match(result.error, /HTTP 503/);
    } finally {
      globalThis.fetch = realFetch;
      process.env.GEMINI_WEB_DATA_DIR = dataDir;
      fs.rmSync(fresh, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('uses the selected session for account checking and the saved email identity (#53)', async () => {
    const method = await oauthMethod();
    await assert.rejects(method.authorize({ authuser: '-1' }), /账号索引/);
    const pending = await method.authorize({ authuser: '4' });
    assert.equal(pending.url, 'https://gemini.google.com/u/4/app');
    assert.ok(pending.instructions.includes(pending.url));
    const realFetch = globalThis.fetch;
    const google = [];
    globalThis.fetch = (url, init) => {
      if (String(url).startsWith('https://gemini.google.com/')) {
        google.push(String(url));
        return Promise.resolve(new Response('{"oPEP7c":"session-four@gmail.com"}'));
      }
      return realFetch(url, init);
    };
    try {
      const result = await pending.callback(SIGNED_IN.replace('SID=v-SID', 'SID=good-four'));
      assert.equal(result.type, 'success');
      assert.equal(accounts.get(result.metadata.account).checkedAuthuser, 4);
      assert.equal(db.prepare('SELECT authuser FROM accounts WHERE id = ?').get(result.metadata.account).authuser, 4);
      assert.equal(result.metadata.email, 'session-four@gmail.com');
      assert.equal(result.metadata.authuser, 4);
      assert.deepEqual(google, [pending.url]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('reads the account index from a JSON paste and keeps a plain cookie paste at the asked index', () => {
    assert.deepEqual(parseSignInPaste(SIGNED_IN), { cookie: SIGNED_IN, authuser: undefined });
    assert.deepEqual(parseSignInPaste(JSON.stringify({ cookie: SIGNED_IN, authuser: 4 })), { cookie: SIGNED_IN, authuser: 4 });
    assert.deepEqual(parseSignInPaste(JSON.stringify({ cookie: SIGNED_IN, authuser: '2' })), { cookie: SIGNED_IN, authuser: 2 });
    const json = JSON.stringify({ cookie: SIGNED_IN, authuser: 4 });
    assert.deepEqual(parseSignInPaste(`"${json}"`), { cookie: SIGNED_IN, authuser: 4 });
    assert.deepEqual(parseSignInPaste(`'${json}'`), { cookie: SIGNED_IN, authuser: 4 });
    assert.deepEqual(parseSignInPaste(`cookie: ${json}`), { cookie: SIGNED_IN, authuser: 4 });
    assert.throws(() => parseSignInPaste(JSON.stringify({ cookie: SIGNED_IN, authuser: 12 })), /账号索引/);
    const flat = Object.fromEntries(SIGNED_IN.split('; ').map(p => p.split('=')));
    assert.equal(parseCookieInput(JSON.stringify({ ...flat, authuser: '3' })), SIGNED_IN, 'authuser is not a cookie');
  });

  it('quickSignIn asks nothing before the cookie and openBrowser: false opens no page', async () => {
    const plugin = await GeminiWebPlugin({}, { quickSignIn: true, openBrowser: false });
    const method = plugin.auth.methods[0];
    assert.deepEqual(method.prompts, []);
    assert.equal(method.ask({}), null);
    const pending = await method.authorize({});
    assert.equal(pending.url, '');
    assert.equal(pending.method, 'code');
    assert.ok(pending.instructions.includes('https://gemini.google.com/app'));
    assert.match(pending.instructions, /authuser/);
    assert.doesNotMatch(pending.instructions, /刚才填写/);
    const defaults = await (await oauthMethod()).authorize({});
    assert.equal(defaults.url, 'https://gemini.google.com/app');
    assert.match(defaults.instructions, /刚才填写/);
    await assert.rejects(GeminiWebPlugin({}, { quickSignIn: 'yes' }), /quickSignIn/);
    await assert.rejects(GeminiWebPlugin({}, { openBrowser: 0 }), /openBrowser/);
  });

  it('quickSignIn stores 0 for a raw cookie and the pasted index for JSON', async () => {
    const method = (await GeminiWebPlugin({}, { quickSignIn: true })).auth.methods[0];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => String(url).startsWith('https://gemini.google.com/')
      ? Promise.resolve(new Response('{"oPEP7c":"quick@gmail.com"}'))
      : realFetch(url, init);
    try {
      const raw = await method.authorize({});
      const rawResult = await raw.callback(SIGNED_IN.replace('SID=v-SID', 'SID=good-quick-raw'));
      assert.equal(rawResult.type, 'success');
      assert.equal(accounts.get(rawResult.metadata.account).checkedAuthuser, 0);
      assert.equal(rawResult.metadata.authuser, undefined);

      const pasted = await method.authorize({});
      const pastedResult = await pasted.callback(JSON.stringify({
        cookie: SIGNED_IN.replace('SID=v-SID', 'SID=good-quick-four'),
        authuser: 4
      }));
      assert.equal(pastedResult.type, 'success');
      assert.equal(accounts.get(pastedResult.metadata.account).checkedAuthuser, 4);
      assert.equal(pastedResult.metadata.authuser, 4);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('takes the account index from a JSON paste, and refuses one that contradicts the answered index', async () => {
    const method = await oauthMethod();
    const conflict = await method.authorize({ proxy: '', authuser: '1' });
    const refused = await conflict.callback(JSON.stringify({ cookie: SIGNED_IN, authuser: 4 }));
    assert.equal(refused.type, 'failed');
    assert.match(refused.error, /不一致/);

    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => String(url).startsWith('https://gemini.google.com/')
      ? Promise.resolve(new Response('{"oPEP7c":"pasted-four@gmail.com"}'))
      : realFetch(url, init);
    try {
      const pending = await method.authorize({ proxy: '', authuser: '' });
      const result = await pending.callback(JSON.stringify({ cookie: SIGNED_IN.replace('SID=v-SID', 'SID=good-pasted'), authuser: 4 }));
      assert.equal(result.type, 'success');
      assert.equal(accounts.get(result.metadata.account).checkedAuthuser, 4);
      assert.equal(result.metadata.authuser, 4);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('asks for an optional proxy up front, binds the new account to it before checking, and uses it even when another proxy is in the pool', async () => {
    const method = await oauthMethod();
    assert.equal(method.prompts[0].key, 'proxy');
    const question = method.ask({});
    assert.equal(question.key, 'proxy');
    assert.equal(question.validate(''), undefined);
    assert.equal(question.validate('http://127.0.0.1:7890'), undefined);
    assert.match(question.validate('bad-proxy'), /代理地址/);
    const indexQuestion = method.ask({ proxy: '' });
    assert.equal(indexQuestion.key, 'authuser');
    assert.equal(indexQuestion.validate('4'), undefined);
    assert.match(indexQuestion.validate('-1'), /账号索引/);
    assert.equal(method.ask({ proxy: '', authuser: '' }), null);
    assert.equal(method.ask({ proxy: 'http://127.0.0.1:7890', authuser: '4' }), null);

    // Pre-populate Proxy A in the pool so Proxy B is the second entry.
    db.exec(`INSERT INTO proxies VALUES (1, 'proxy-a', 'http://127.0.0.1:18080', 1)`);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => url === 'https://gemini.google.com/app'
      ? Promise.resolve(new Response('{"oPEP7c":"proxied@gmail.com"}'))
      : realFetch(url, init);
    try {
      // authorize returns at once; the proxy pool is set up in the callback.
      const pending = await method.authorize({ proxy: 'http://127.0.0.1:7890' });
      const result = await pending.callback(SIGNED_IN.replace('SID=v-SID', 'SID=good-proxied'));
      assert.equal(result.type, 'success');

      const rows = db.prepare('SELECT id, name, url, enabled FROM proxies ORDER BY id').all();
      assert.equal(rows.length, 2);
      const proxyB = rows[1];
      assert.equal(proxyB.name, 'Magpie');
      assert.equal(proxyB.url, 'http://127.0.0.1:7890');
      assert.equal(proxyB.enabled, 1);

      const acctId = result.metadata.account;
      assert.equal(accounts.get(acctId).checkedProxyId, proxyB.id, 'check must run with the account already bound to Proxy B');
      const acctRow = db.prepare('SELECT proxy_id FROM accounts WHERE id = ?').get(acctId);
      assert.equal(acctRow.proxy_id, proxyB.id);
    } finally {
      globalThis.fetch = realFetch;
      db.exec('DELETE FROM proxies');
    }
  });
});

describe('proxy pool cooldown recovery', { concurrency: false }, () => {
  const setup = { origin: 'http://127.0.0.1:18083', adminToken: 'adm-test' };
  let proxies;
  let calls;

  beforeEach(() => {
    resetProxyRecoveryState();
    proxies = [];
    calls = [];
  });

  const fetchFn = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ method: init.method, path: parsed.pathname, auth: init.headers.Authorization, body: init.body });
    if (init.headers.Authorization !== `Bearer ${setup.adminToken}`) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }
    if (parsed.pathname === '/admin/api/config' || init.method === 'PATCH' || init.method === 'PUT') {
      return Response.json({ error: 'config or enable must not be written' }, { status: 500 });
    }
    if (parsed.pathname === '/admin/api/proxies' && init.method === 'GET') {
      return Response.json({ items: proxies });
    }
    const reset = parsed.pathname.match(/^\/admin\/api\/proxies\/(\d+)\/reset$/);
    if (reset && init.method === 'POST') {
      const item = proxies.find(proxy => proxy.id === Number(reset[1]));
      if (item) item.fail_count = 0;
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'unexpected ' + parsed.pathname }, { status: 500 });
  };

  it('resets enabled cooled exits once, and not again until the backoff passes', async () => {
    proxies = [
      { id: 2, url: 'http://127.0.0.1:1', enabled: true, fail_count: 6 },
      { id: 1, url: 'http://127.0.0.1:2', enabled: true, fail_count: 5 }
    ];
    const t0 = 10_000_000;
    const first = await recoverCooledProxies(setup, { fetchFn, now: t0 });
    assert.equal(first.action, 'reset');
    assert.deepEqual([...first.ids].sort((a, b) => a - b), [1, 2]);
    assert.equal(first.backoffMs, PROXY_RECOVERY_BACKOFF_MS);
    assert.equal(calls.filter(call => call.method === 'POST').length, 2);
    assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.path).sort(), [
      '/admin/api/proxies/1/reset',
      '/admin/api/proxies/2/reset'
    ]);

    // The pool is still cooled: a dead exit records failures again. Do not reset-loop it.
    proxies.forEach(proxy => { proxy.fail_count = 6; });
    calls.length = 0;
    const held = await recoverCooledProxies(setup, { fetchFn, now: t0 + PROXY_RECOVERY_BACKOFF_MS - 1 });
    assert.equal(held.action, 'held');
    assert.equal(calls.filter(call => call.method === 'POST').length, 0);

    const again = await recoverCooledProxies(setup, { fetchFn, now: t0 + PROXY_RECOVERY_BACKOFF_MS });
    assert.equal(again.action, 'reset');
    assert.equal(calls.filter(call => call.method === 'POST').length, 2);
  });

  it('resets again inside the backoff after a chat succeeded, and when a new exit is cooled', async () => {
    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: true, fail_count: 6 }];
    const t0 = 5_000;
    assert.equal((await recoverCooledProxies(setup, { fetchFn, now: t0 })).action, 'reset');
    proxies[0].fail_count = 6;
    noteProxyPoolHealthy(setup.origin);
    assert.equal((await recoverCooledProxies(setup, { fetchFn, now: t0 + 1 })).action, 'reset');

    proxies = [
      { id: 1, url: 'http://127.0.0.1:1', enabled: true, fail_count: 6 },
      { id: 4, url: 'http://127.0.0.1:9', enabled: true, fail_count: 5 }
    ];
    const added = await recoverCooledProxies(setup, { fetchFn, now: t0 + 2 });
    assert.equal(added.action, 'reset');
    assert.deepEqual(added.ids, [1, 4]);
  });

  it('lets a sibling retry a lift that already cleared fail_count, without resetting again', async () => {
    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: true, fail_count: 6 }];
    const t0 = 1000;
    assert.equal((await recoverCooledProxies(setup, { fetchFn, now: t0 })).action, 'reset');
    assert.equal(proxies[0].fail_count, 0);
    calls.length = 0;
    const sibling = await recoverCooledProxies(setup, { fetchFn, now: t0 + 10 });
    assert.equal(sibling.action, 'reset');
    assert.deepEqual(sibling.ids, []);
    assert.equal(sibling.already, true);
    assert.equal(calls.filter(call => call.method === 'POST').length, 0);

    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: false, fail_count: 0 }];
    const disabled = await recoverCooledProxies(setup, { fetchFn, now: t0 + 20 });
    assert.equal(disabled.action, 'disabled');
    assert.equal(calls.filter(call => call.method === 'POST').length, 0);
  });

  it('does not enable or reset a pool whose exits are all disabled', async () => {
    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: false, fail_count: 9 }];
    const result = await recoverCooledProxies(setup, { fetchFn, now: 1 });
    assert.equal(result.action, 'disabled');
    assert.deepEqual(calls.map(call => `${call.method} ${call.path}`), ['GET /admin/api/proxies']);
  });

  it('resets only the cooled enabled exit when another exit is disabled', async () => {
    proxies = [
      { id: 1, url: 'http://127.0.0.1:1', enabled: false, fail_count: 8 },
      { id: 2, url: 'http://127.0.0.1:2', enabled: true, fail_count: 6 },
      { id: 3, url: 'http://127.0.0.1:3', enabled: true, fail_count: 0 }
    ];
    const result = await recoverCooledProxies(setup, { fetchFn });
    assert.deepEqual(result.ids, [2]);
    assert.equal(proxies[0].enabled, false);
    assert.equal(proxies[0].fail_count, 8);
    assert.equal(proxies[1].fail_count, 0);
    assert.equal(calls.some(call => call.method === 'PATCH' || call.path === '/admin/api/config'), false);
  });

  it('shares one in-flight recovery across concurrent callers', async () => {
    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: true, fail_count: 6 }];
    let listed = 0;
    const slow = async (url, init) => {
      if (new URL(url).pathname === '/admin/api/proxies' && init.method === 'GET') {
        listed += 1;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      return fetchFn(url, init);
    };
    const [a, b] = await Promise.all([
      recoverCooledProxies(setup, { fetchFn: slow }),
      recoverCooledProxies(setup, { fetchFn: slow })
    ]);
    assert.equal(a.action, 'reset');
    assert.equal(b.action, 'reset');
    assert.equal(listed, 1);
    assert.equal(calls.filter(call => call.path.endsWith('/reset')).length, 1);
  });

  it('names a dead dial and a cooled or disabled pool without promising a direct connection', () => {
    assert.equal(classifyProxyFailure('upstream error: proxy_unavailable: all configured proxies are disabled or in circuit-breaker cooldown'), 'unavailable');
    assert.equal(classifyProxyFailure('upstream error: Post "https://gemini.google.com/app": proxyconnect tcp: dial tcp 127.0.0.1:1: connect: connection refused'), 'dial');
    assert.equal(classifyProxyFailure('upstream error: something else'), null);
    const dial = explainProxyFailure('dial', 'upstream error: proxyconnect tcp: dial tcp 127.0.0.1:1: connect: connection refused', { action: 'retried' });
    assert.match(dial, /127\.0\.0\.1:1/);
    assert.match(dial, /熔断已自动解开一次/);
    assert.match(dial, /不会因此改走直连/);
    const held = explainProxyFailure('unavailable', '', { action: 'held', origin: setup.origin, backoffMs: PROXY_RECOVERY_BACKOFF_MS });
    assert.match(held, /没有再次重置/);
    assert.match(held, /1 分钟内不会重复自动重置/);
    assert.doesNotMatch(held, /proxy_unavailable/);
    const disabled = explainProxyFailure('unavailable', '', { action: 'disabled', origin: setup.origin });
    assert.match(disabled, /都已停用/);
    assert.match(disabled, /连通性测试/);
    assert.match(disabled, /不会/);
    const unmanaged = explainProxyFailure('unavailable', '');
    assert.match(unmanaged, /fallback_direct/);
    assert.match(unmanaged, /测试模型/);
  });
});
