import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GeminiWebPlugin, AIStudioPlugin } from '../index.mjs';
import {
  DEFAULT_BASE,
  PLUGIN_ICON,
  normalizeBaseURL,
  settings,
  credentials,
  listModels,
  forward
} from '../lib/backend.mjs';
import { emptyStaticSelects } from './helpers/host-login-contract.mjs';
import { resetProxyRecoveryState } from '../lib/setup.mjs';

// The plugin starts the backend it manages in the data dir; keep tests away from the real one.
process.env.GEMINI_WEB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-gemini-web-test-'));
process.env.AI_STUDIO_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-studio-icon-test-'));
after(() => fs.rmSync(process.env.AI_STUDIO_DATA_DIR, { recursive: true, force: true }));

describe('1. URL normalization/root/subpath/HTTPS/local IPv6', () => {
  it('normalizes root path to /v1', () => {
    assert.equal(normalizeBaseURL('http://127.0.0.1:8083'), 'http://127.0.0.1:8083/v1');
    assert.equal(normalizeBaseURL('http://127.0.0.1:8083/'), 'http://127.0.0.1:8083/v1');
  });

  it('preserves existing /v1 and strips trailing slashes', () => {
    assert.equal(normalizeBaseURL('http://127.0.0.1:8083/v1'), 'http://127.0.0.1:8083/v1');
    assert.equal(normalizeBaseURL('http://127.0.0.1:8083/v1/'), 'http://127.0.0.1:8083/v1');
  });

  it('supports subpaths ending in /v1 on HTTPS', () => {
    assert.equal(normalizeBaseURL('https://gateway.example.com/proxy/v1'), 'https://gateway.example.com/proxy/v1');
    assert.equal(normalizeBaseURL('https://gateway.example.com/proxy/v1/'), 'https://gateway.example.com/proxy/v1');
  });

  it('supports local loopback IPv6, localhost and all of 127.0.0.0/8', () => {
    assert.equal(normalizeBaseURL('http://[::1]:8083'), 'http://[::1]:8083/v1');
    assert.equal(normalizeBaseURL('http://localhost:8083/'), 'http://localhost:8083/v1');
    assert.equal(normalizeBaseURL('http://foo.localhost:8083'), 'http://foo.localhost:8083/v1');
    assert.equal(normalizeBaseURL('http://127.0.0.2:8083'), 'http://127.0.0.2:8083/v1');
    assert.equal(normalizeBaseURL('http://127.1.2.3:8083'), 'http://127.1.2.3:8083/v1');
    assert.equal(normalizeBaseURL('http://[::ffff:127.0.0.1]:8083'), 'http://[::ffff:7f00:1]:8083/v1');
  });

  it('supports container host aliases over HTTP for a backend on the Docker host', () => {
    assert.equal(normalizeBaseURL('http://host.docker.internal:8083/v1'), 'http://host.docker.internal:8083/v1');
    assert.equal(normalizeBaseURL('http://host.docker.internal:2048'), 'http://host.docker.internal:2048/v1');
    assert.equal(normalizeBaseURL('http://HOST.DOCKER.INTERNAL:8083/v1/'), 'http://host.docker.internal:8083/v1');
    assert.equal(normalizeBaseURL('http://gateway.docker.internal:8083/v1'), 'http://gateway.docker.internal:8083/v1');
    assert.equal(normalizeBaseURL('http://host.containers.internal:8083/v1'), 'http://host.containers.internal:8083/v1');
    for (const host of [
      'host.lima.internal',
      'host.orb.internal',
      'host.minikube.internal',
      'host.k3d.internal',
      'kubernetes.docker.internal',
      'docker.for.mac.host.internal',
      'docker.for.win.localhost'
    ]) {
      assert.equal(normalizeBaseURL(`http://${host}:8083`), `http://${host}:8083/v1`);
    }
  });
});

describe('2. Reject remote HTTP, userinfo, query, fragment', () => {
  it('rejects remote and private-network HTTP by default', () => {
    assert.throws(() => normalizeBaseURL('http://remote-server.com/v1'), /HTTP only allowed for local loopback/);
    assert.throws(() => normalizeBaseURL('http://host.docker.internal.example.com/v1'), /HTTP only allowed for local loopback/);
    assert.throws(() => normalizeBaseURL('http://notlocalhost:8083/v1'), /HTTP only allowed for local loopback/);
    assert.throws(() => normalizeBaseURL('http://192.168.1.5:8083/v1'), /HTTP only allowed for local loopback/);
    assert.throws(() => normalizeBaseURL('http://10.0.0.5:8083/v1'), /HTTP only allowed for local loopback/);
    assert.throws(() => normalizeBaseURL('http://backend.lan:8083/v1'), /set allowInsecureBaseURL: true/);
  });

  it('allows non-local HTTP only with an explicit allowInsecureBaseURL', () => {
    assert.equal(
      normalizeBaseURL('http://192.168.1.5:8083/v1', { allowInsecureBaseURL: true }),
      'http://192.168.1.5:8083/v1'
    );
    assert.equal(
      normalizeBaseURL('http://backend.lan:8083', { allowInsecureBaseURL: true }),
      'http://backend.lan:8083/v1'
    );
    assert.throws(
      () => normalizeBaseURL('http://192.168.1.5:8083/v1', { allowInsecureBaseURL: false }),
      /HTTP only allowed for local loopback/
    );
  });

  it('rejects userinfo credentials in URL', () => {
    assert.throws(() => normalizeBaseURL('http://user:secret@127.0.0.1:8083/v1'), /credentials not allowed/);
  });

  it('rejects query parameters', () => {
    assert.throws(() => normalizeBaseURL('http://127.0.0.1:8083/v1?api_key=secret'), /query parameters not allowed/);
  });

  it('rejects URL fragments', () => {
    assert.throws(() => normalizeBaseURL('http://127.0.0.1:8083/v1#token'), /URL fragment not allowed/);
  });

  it('rejects invalid paths not ending in /v1', () => {
    assert.throws(() => normalizeBaseURL('http://127.0.0.1:8083/v2'), /path must end in \/v1/);
    assert.throws(() => normalizeBaseURL('http://127.0.0.1:8083/chat'), /path must end in \/v1/);
  });

  it('does not echo secret input in error message', () => {
    const sensitive = 'http://127.0.0.1:8083/v1?token=SUPER_SECRET_12345';
    try {
      normalizeBaseURL(sensitive);
      assert.fail('should have thrown');
    } catch (e) {
      assert.equal(e.message.includes('SUPER_SECRET_12345'), false);
    }
  });
});

describe('3. Invalid options validation', () => {
  it('accepts valid options and sets defaults', () => {
    const s = settings();
    assert.equal(s.baseURL, DEFAULT_BASE);
    assert.equal(s.allowInsecureBaseURL, false);
    assert.equal(s.allowTools, true);
    assert.equal(s.allowImages, true);
    assert.equal(settings({ allowImages: false }).allowImages, false);
    assert.equal(s.contextLimit, 1000000);
    assert.equal(s.outputLimit, 65536);
    assert.equal(settings({ outputLimit: 16384 }).outputLimit, 16384);
    assert.equal(settings({ outputLimit: 65536 }).outputLimit, 65536);
    // A context-only option below the new default still loads; the advertisement clamps.
    assert.equal(settings({ contextLimit: 32768 }).outputLimit, 32768);
    assert.equal(settings({ contextLimit: 32768, outputLimit: 8192 }).outputLimit, 8192);
    assert.equal(s.requestTimeoutMs, 570000);
    assert.equal(s.modelTimeoutMs, 10000);
    assert.equal(s.stripCitations, true);
    assert.equal(s.proxy, '');
    assert.equal(settings({ stripCitations: false }).stripCitations, false);
    assert.equal(settings({ proxy: ' http://127.0.0.1:7890 ' }).proxy, 'http://127.0.0.1:7890');
    assert.equal(settings({ allowInsecureBaseURL: true }).allowInsecureBaseURL, true);
    assert.equal(
      settings({ baseURL: 'http://192.168.1.5:8083/v1', allowInsecureBaseURL: true }).baseURL,
      'http://192.168.1.5:8083/v1'
    );
  });

  it('rejects unknown options to catch typos', () => {
    assert.throws(() => settings({ unknownOption: true }), /Unknown plugin option/);
  });

  it('rejects invalid option types', () => {
    assert.throws(() => settings({ allowTools: 'yes' }), /allowTools: must be a boolean/);
    assert.throws(() => settings({ allowImages: 'no' }), /allowImages: must be a boolean/);
    assert.throws(() => settings({ contextLimit: -10 }), /contextLimit: must be a positive integer/);
    assert.throws(() => settings({ outputLimit: 0 }), /outputLimit: must be a positive integer/);
    assert.throws(() => settings({ outputLimit: 50000, contextLimit: 32768 }), /outputLimit: cannot exceed contextLimit/);
    assert.throws(() => settings({ requestTimeoutMs: 'slow' }), /requestTimeoutMs: must be a positive integer/);
    assert.throws(() => settings({ modelTimeoutMs: -1 }), /modelTimeoutMs: must be a positive integer/);
    assert.throws(() => settings({ stripCitations: 'off' }), /stripCitations: must be a boolean/);
    assert.throws(() => settings({ proxy: 123 }), /proxy: must be a string/);
    assert.throws(() => settings({ proxy: '127.0.0.1:7890' }), /代理地址/);
    assert.throws(() => settings({ allowInsecureBaseURL: 'yes' }), /allowInsecureBaseURL: must be a boolean/);
    assert.throws(() => settings({ baseURL: 'http://192.168.1.5:8083/v1' }), /HTTP only allowed for local loopback/);
  });
});

describe('4. Auth metadata precedence and key CRLF', () => {
  it('extracts trimmed key and default baseURL', () => {
    const creds = credentials({ type: 'api', key: '  gw_testkey123  ' }, settings());
    assert.equal(creds.key, 'gw_testkey123');
    assert.equal(creds.baseURL, DEFAULT_BASE);
  });

  it('metadata.baseURL takes precedence over opts.baseURL', () => {
    const opts = settings({ baseURL: 'http://127.0.0.1:9000/v1' });
    const creds = credentials({
      type: 'api',
      key: 'gw_key',
      metadata: { baseURL: 'https://proxy.example.com/v1' }
    }, opts);
    assert.equal(creds.baseURL, 'https://proxy.example.com/v1');
  });

  it('revalidates metadata.baseURL with the allowInsecureBaseURL option', () => {
    const auth = { type: 'api', key: 'gw_key', metadata: { baseURL: 'http://192.168.1.5:8083/v1' } };
    assert.throws(() => credentials(auth, settings()), /HTTP only allowed for local loopback/);
    assert.equal(
      credentials(auth, settings({ allowInsecureBaseURL: true })).baseURL,
      'http://192.168.1.5:8083/v1'
    );
  });

  it('rejects CR or LF in API key', () => {
    assert.throws(() => credentials({ type: 'api', key: 'gw_key\r\n' }, settings()), /API key must not contain newline/);
    assert.throws(() => credentials({ type: 'api', key: 'gw_\nkey' }, settings()), /API key must not contain newline/);
  });

  it('rejects empty or missing API key', () => {
    assert.throws(() => credentials({ type: 'api', key: '   ' }, settings()), /API key must not be empty/);
    assert.throws(() => credentials({ type: 'api' }, settings()), /API key must be a string/);
  });
});

describe('5. Config preserves user override', () => {
  it('does not overwrite existing config.provider["gemini-web"]', async () => {
    const plugin = await GeminiWebPlugin({}, { baseURL: 'http://127.0.0.1:8083/v1' });
    const cfg = {
      provider: {
        'gemini-web': { name: 'Custom Name', api: 'http://custom:1234/v1', models: { custom: {} } }
      }
    };
    await plugin.config(cfg);
    assert.equal(cfg.provider['gemini-web'].name, 'Custom Name');
    assert.equal(cfg.provider['gemini-web'].api, 'http://custom:1234/v1');
  });
});

describe('6. Logged out loader returns {}', () => {
  it('returns empty object when getAuth returns null or non-api', async () => {
    const plugin = await GeminiWebPlugin({});
    const res1 = await plugin.auth.loader(async () => null);
    assert.deepEqual(res1, {});

    const res2 = await plugin.auth.loader(async () => ({ type: 'oauth' }));
    assert.deepEqual(res2, {});
  });
});

describe('7. API prompt default validation', () => {
  it('validates blank or valid URL and returns error string for invalid', async () => {
    const plugin = await GeminiWebPlugin({});
    const validate = plugin.auth.methods.find(m => m.type === 'api').prompts[0].validate;

    assert.equal(validate(''), undefined);
    assert.equal(validate('http://127.0.0.1:8083/v1'), undefined);
    assert.equal(validate('http://127.0.0.1:8083'), undefined);
    const err = validate('ftp://invalid');
    assert.equal(typeof err, 'string');
    assert.match(err, /protocol must be HTTP or HTTPS/);
  });

  it('authorize persists the resolved baseURL when the prompt is left blank', async () => {
    const plugin = await GeminiWebPlugin({}, { baseURL: 'http://127.0.0.1:9000' });
    const authorize = plugin.auth.methods.find(m => m.type === 'api').authorize;

    assert.deepEqual(await authorize({ baseURL: '' }), {
      type: 'success',
      metadata: { baseURL: 'http://127.0.0.1:9000/v1' }
    });
    assert.deepEqual(await authorize({}), {
      type: 'success',
      metadata: { baseURL: 'http://127.0.0.1:9000/v1' }
    });
    assert.deepEqual(await authorize({ baseURL: 'https://proxy.example.com/' }), {
      type: 'success',
      metadata: { baseURL: 'https://proxy.example.com/v1' }
    });
  });

  it('allows a non-local HTTP backend only with allowInsecureBaseURL', async () => {
    const plugin = await GeminiWebPlugin({}, { allowInsecureBaseURL: true });
    const method = plugin.auth.methods.find(item => item.type === 'api');

    assert.equal(method.prompts[0].validate('http://192.168.1.5:8083'), undefined);
    assert.deepEqual(await method.authorize({ baseURL: 'http://192.168.1.5:8083', key: 'gw_key' }), {
      type: 'success',
      key: 'gw_key',
      metadata: { baseURL: 'http://192.168.1.5:8083/v1' }
    });
  });

  it('asks for the API key in a single-line password field and returns it only when the prompt submitted one', async () => {
    const plugin = await GeminiWebPlugin({});
    const method = plugin.auth.methods.find(item => item.type === 'api');
    const key = method.prompts[1];
    assert.equal(method.prompts[0].key, 'baseURL');
    assert.equal(key.key, 'key');
    assert.equal(key.type, 'password');
    assert.equal(key.message, 'Backend API key');
    assert.doesNotMatch(key.message, /JSON|Cookie|PEM/i);
    assert.equal(key.validate(''), 'API key must not be empty');
    assert.equal(key.validate('   '), 'API key must not be empty');
    assert.match(key.validate('gw_\nkey'), /newline/);
    assert.equal(key.validate('  gw_testkey123  '), undefined);

    assert.deepEqual(await method.authorize({ baseURL: 'https://proxy.example.com/', key: '  gw_testkey123  ' }), {
      type: 'success',
      key: 'gw_testkey123',
      metadata: { baseURL: 'https://proxy.example.com/v1' }
    });
    assert.deepEqual(await method.authorize({ key: 'gw_\r\nkey' }), {
      type: 'failed',
      error: 'API key must not contain newline characters'
    });
    assert.deepEqual(emptyStaticSelects(plugin.auth.methods), []);
  });
});

describe('8. Dynamic model list dedup/media exclusion/empty/malformed 401 expired vs 429/403 not expired', () => {
  let server;
  let serverPort;
  let serverHandler;

  before(async () => {
    server = http.createServer((req, res) => serverHandler(req, res));
    await new Promise(resolve => server.listen(0, '127.0.0.1', () => {
      serverPort = server.address().port;
      resolve();
    }));
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  it('filters models, deduplicates, excludes media special models', async () => {
    serverHandler = (req, res) => {
      assert.equal(req.url, '/v1/models');
      assert.equal(req.headers['authorization'], 'Bearer test_key');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'gemini-2.5-flash', object: 'model' },
          { id: 'gemini-2.5-flash', object: 'model' },
          { id: 'gemini-2.5-flash-image', object: 'model' },
          { id: 'gemini-canvas-pro', object: 'model' },
          { id: 'gemini-research-agent', object: 'model' },
          { id: 'gpt-4o', object: 'model' },
          { id: 'gemini-3.1-pro', object: 'model' }
        ]
      }));
    };

    const c = { key: 'test_key', baseURL: `http://127.0.0.1:${serverPort}/v1` };
    const opts = settings();
    const models = await listModels(c, opts);

    assert.deepEqual(Object.keys(models), ['gemini-2.5-flash', 'gemini-3.1-pro']);
    assert.equal(models['gemini-2.5-flash'].id, 'gemini-2.5-flash');
    assert.equal(models['gemini-2.5-flash'].name, 'gemini-2.5-flash');
    assert.equal(models['gemini-2.5-flash'].cost.input, 0);
  });

  it('throws error when no usable Gemini models are returned', async () => {
    serverHandler = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [{ id: 'gemini-video-preview' }]
      }));
    };

    const c = { key: 'test_key', baseURL: `http://127.0.0.1:${serverPort}/v1` };
    await assert.rejects(
      async () => listModels(c, settings()),
      /No usable Gemini models found/
    );
  });

  it('throws error on malformed model response', async () => {
    serverHandler = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'error', data: 'not an array' }));
    };

    const c = { key: 'test_key', baseURL: `http://127.0.0.1:${serverPort}/v1` };
    await assert.rejects(
      async () => listModels(c, settings()),
      /expected data array/
    );
  });

  it('sets signIn=expired ONLY on HTTP 401', async () => {
    serverHandler = (req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    };
    const c = { key: 'test_key', baseURL: `http://127.0.0.1:${serverPort}/v1` };
    try {
      await listModels(c, settings());
      assert.fail('should reject');
    } catch (err) {
      assert.equal(err.status, 401);
      assert.equal(err.signIn, 'expired');
    }
  });

  it('does NOT set signIn=expired on HTTP 429 or 403', async () => {
    const c = { key: 'test_key', baseURL: `http://127.0.0.1:${serverPort}/v1` };

    serverHandler = (req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'rate limited' }));
    };
    try {
      await listModels(c, settings());
      assert.fail('should reject');
    } catch (err) {
      assert.equal(err.status, 429);
      assert.equal(err.signIn, undefined);
    }

    serverHandler = (req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden' }));
    };
    try {
      await listModels(c, settings());
      assert.fail('should reject');
    } catch (err) {
      assert.equal(err.status, 403);
      assert.equal(err.signIn, undefined);
    }
  });
});

describe('9. Conservative tool+image caps toggled & OpenCode Model shape', () => {
  let server;
  let serverPort;

  before(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [{ id: 'gemini-2.5-flash', object: 'model' }]
      }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', () => {
      serverPort = server.address().port;
      resolve();
    }));
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  it('reports conservative capabilities when tool and image flags disabled', async () => {
    const c = { key: 'test_key', baseURL: `http://127.0.0.1:${serverPort}/v1` };
    const opts = settings({ allowTools: false, allowImages: false });
    const models = await listModels(c, opts);
    const m = models['gemini-2.5-flash'];

    assert.equal(m.capabilities.toolcall, false);
    assert.equal(m.capabilities.attachment, false);
    assert.deepEqual(m.capabilities.input, { text: true, image: false });
    assert.deepEqual(m.capabilities.output, { text: true });
    assert.equal(m.capabilities.reasoning, true);
    assert.equal(m.capabilities.temperature, false);
    assert.equal(m.status, 'active');
  });

  it('reports enabled capabilities when tool and image flags enabled', async () => {
    const c = { key: 'test_key', baseURL: `http://127.0.0.1:${serverPort}/v1` };
    const opts = settings({ allowTools: true, allowImages: true });
    const models = await listModels(c, opts);
    const m = models['gemini-2.5-flash'];

    assert.equal(m.capabilities.toolcall, true);
    assert.equal(m.capabilities.attachment, true);
    assert.deepEqual(m.capabilities.input, { text: true, image: true });
    assert.deepEqual(m.capabilities.output, { text: true });
    assert.equal(m.capabilities.reasoning, true);
  });

  it('advertises outputLimit as model metadata, including a user override', async () => {
    const c = { key: 'test_key', baseURL: `http://127.0.0.1:${serverPort}/v1` };
    const defaults = await listModels(c, settings());
    assert.equal(defaults['gemini-2.5-flash'].limit.context, 1000000);
    assert.equal(defaults['gemini-2.5-flash'].limit.output, 65536);
    const overridden = await listModels(c, settings({ outputLimit: 16384 }));
    assert.equal(overridden['gemini-2.5-flash'].limit.output, 16384);
    assert.equal(overridden['gemini-2.5-flash'].limit.context, 1000000);
    const clamped = await listModels(c, settings({ contextLimit: 32768 }));
    assert.equal(clamped['gemini-2.5-flash'].limit.output, 32768);
    assert.equal(clamped['gemini-2.5-flash'].limit.context, 32768);
  });
});

describe('10. Per-account models isolation', () => {
  let server1, serverPort1;
  let server2, serverPort2;

  before(async () => {
    server1 = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [{ id: 'gemini-2.5-flash' }]
      }));
    });
    await new Promise(resolve => server1.listen(0, '127.0.0.1', () => {
      serverPort1 = server1.address().port;
      resolve();
    }));

    server2 = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [{ id: 'gemini-3.1-pro' }]
      }));
    });
    await new Promise(resolve => server2.listen(0, '127.0.0.1', () => {
      serverPort2 = server2.address().port;
      resolve();
    }));
  });

  after(async () => {
    await Promise.all([
      new Promise(resolve => server1.close(resolve)),
      new Promise(resolve => server2.close(resolve))
    ]);
  });

  it('sets m.api.url and discovers models without cross-account contamination', async () => {
    const account1 = { key: 'key1', baseURL: `http://127.0.0.1:${serverPort1}/v1` };
    const account2 = { key: 'key2', baseURL: `http://127.0.0.1:${serverPort2}/v1` };
    const opts = settings();

    const models1 = await listModels(account1, opts);
    const models2 = await listModels(account2, opts);

    assert.deepEqual(Object.keys(models1), ['gemini-2.5-flash']);
    assert.equal(models1['gemini-2.5-flash'].api.url, `http://127.0.0.1:${serverPort1}/v1`);

    assert.deepEqual(Object.keys(models2), ['gemini-3.1-pro']);
    assert.equal(models2['gemini-3.1-pro'].api.url, `http://127.0.0.1:${serverPort2}/v1`);

    // Plugin provider.models hook per-account check
    const plugin = await GeminiWebPlugin({}, opts);
    const reported1 = await plugin.provider.models({}, {
      auth: { type: 'api', key: 'key1', metadata: { baseURL: `http://127.0.0.1:${serverPort1}/v1` } }
    });
    const reported2 = await plugin.provider.models({}, {
      auth: { type: 'api', key: 'key2', metadata: { baseURL: `http://127.0.0.1:${serverPort2}/v1` } }
    });

    assert.deepEqual(Object.keys(reported1), ['gemini-2.5-flash']);
    assert.equal(reported1['gemini-2.5-flash'].api.url, `http://127.0.0.1:${serverPort1}/v1`);

    assert.deepEqual(Object.keys(reported2), ['gemini-3.1-pro']);
    assert.equal(reported2['gemini-3.1-pro'].api.url, `http://127.0.0.1:${serverPort2}/v1`);
  });
});

describe('11-21. Forwarding, security stripping, tool/image validation, and streaming', () => {
  let server;
  let serverPort;
  let serverHandler;

  before(async () => {
    server = http.createServer((req, res) => serverHandler(req, res));
    await new Promise(resolve => server.listen(0, '127.0.0.1', () => {
      serverPort = server.address().port;
      resolve();
    }));
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  it('11. Request input+init honored', async () => {
    serverHandler = (req, res) => {
      assert.equal(req.headers['accept'], 'application/json');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [] }));
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });
    const opts = settings({ baseURL });

    // Construct actual Request with initial headers, then pass init override
    const initialReq = new Request(`${baseURL}/models`, {
      method: 'GET',
      headers: { 'Accept': 'text/plain' }
    });

    const res = await forward(initialReq, {
      headers: { 'Accept': 'application/json' }
    }, getAuth, opts);
    assert.equal(res.status, 200);
  });

  it('12. Exact body preservation', async () => {
    const rawPayload = JSON.stringify({
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'hello world' }],
      temperature: 0.7,
      stream: true
    });

    let receivedBody = '';
    serverHandler = async (req, res) => {
      for await (const chunk of req) receivedBody += chunk;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'chatcmpl-1' }));
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });
    const opts = settings({ baseURL });

    await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawPayload
    }, getAuth, opts);

    assert.equal(receivedBody, rawPayload);
  });

  it('13. Fresh auth per call', async () => {
    let callCount = 0;
    const keysUsed = [];
    serverHandler = (req, res) => {
      keysUsed.push(req.headers['authorization']);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => {
      callCount++;
      return { type: 'api', key: `key_call_${callCount}`, metadata: { baseURL } };
    };
    const opts = settings({ baseURL });

    await forward(`${baseURL}/models`, { method: 'GET' }, getAuth, opts);
    await forward(`${baseURL}/models`, { method: 'GET' }, getAuth, opts);

    assert.deepEqual(keysUsed, ['Bearer key_call_1', 'Bearer key_call_2']);
  });

  it('14. Caller auth+cookie stripped', async () => {
    let capturedHeaders;
    serverHandler = (req, res) => {
      capturedHeaders = req.headers;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'backend_key', metadata: { baseURL } });
    const opts = settings({ baseURL });

    await forward(`${baseURL}/models`, {
      method: 'GET',
      headers: {
        'Cookie': 'user_session=secret; GoogleCookie=secret',
        'Authorization': 'Bearer caller_secret_token',
        'x-api-key': 'caller_api_key',
        'anthropic-version': '2023-06-01',
        'x-magpie-key': 'internal_key',
        'Accept': 'application/json'
      }
    }, getAuth, opts);

    assert.equal(capturedHeaders['authorization'], 'Bearer backend_key');
    assert.equal(capturedHeaders['cookie'], undefined);
    assert.equal(capturedHeaders['x-api-key'], undefined);
    assert.equal(capturedHeaders['anthropic-version'], undefined);
    assert.equal(capturedHeaders['x-magpie-key'], undefined);
  });

  it('15. Foreign endpoint and redirect target never receive auth', async () => {
    let serverHit = false;
    serverHandler = () => { serverHit = true; };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'secret_key', metadata: { baseURL } });
    const opts = settings({ baseURL });

    // Cross-origin / foreign URL
    const res = await forward('https://evil.attacker.com/v1/models', { method: 'GET' }, getAuth, opts);
    assert.equal(res.status, 404);
    assert.equal(serverHit, false);

    // Redirect attempt from backend
    serverHandler = (req, res) => {
      res.writeHead(302, { 'Location': 'https://evil.attacker.com/leak' });
      res.end();
    };
    const resRedirect = await forward(`${baseURL}/models`, { method: 'GET' }, getAuth, opts);
    assert.equal(resRedirect.status, 502);
  });

  it('16. Upstream 401/429 status, retry-after preserved, and content-encoding stripped', async () => {
    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });
    const opts = settings({ baseURL });

    // 401 adds X-Magpie-Sign-In: expired
    serverHandler = (req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    };
    const res401 = await forward(`${baseURL}/models`, { method: 'GET' }, getAuth, opts);
    assert.equal(res401.status, 401);
    assert.equal(res401.headers.get('x-magpie-sign-in'), 'expired');

    // 429 preserves Retry-After
    serverHandler = (req, res) => {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '120'
      });
      res.end(JSON.stringify({ error: 'rate limited' }));
    };
    const res429 = await forward(`${baseURL}/models`, { method: 'GET' }, getAuth, opts);
    assert.equal(res429.status, 429);
    assert.equal(res429.headers.get('retry-after'), '120');

    // Gzip compressed upstream response: decoded body readable and headers deleted
    serverHandler = (req, res) => {
      const gzipped = zlib.gzipSync(Buffer.from(JSON.stringify({ status: 'ok', compressed: true })));
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Content-Length': gzipped.length.toString()
      });
      res.end(gzipped);
    };

    const resGzip = await forward(`${baseURL}/models`, { method: 'GET' }, getAuth, opts);
    assert.equal(resGzip.status, 200);
    assert.equal(resGzip.headers.get('content-encoding'), null);
    assert.equal(resGzip.headers.get('content-length'), null);
    const parsedGzip = await resGzip.json();
    assert.deepEqual(parsedGzip, { status: 'ok', compressed: true });
  });

  it('passes a strict_model downgrade 429 through for Magpie to fail over on', async () => {
    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });
    const body = {
      error: {
        message: 'every cookie account was recently downgraded on 4 Neon (quota exhausted; strict_model is on), retry after 300s',
        type: 'insufficient_quota',
        code: 'model_downgraded'
      }
    };
    serverHandler = (req, res) => {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '300'
      });
      res.end(JSON.stringify(body));
    };
    const res = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-thinking',
        messages: [{ role: 'user', content: 'hello' }]
      })
    }, getAuth, settings({ baseURL }));
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '300');
    assert.equal(res.headers.get('x-magpie-sign-in'), null);
    assert.deepEqual(await res.json(), body);
  });

  it('17. Tools disabled failure returns 400 without fetch vs opt-in pass', async () => {
    let fetched = false;
    serverHandler = (req, res) => {
      fetched = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });

    // allowTools: false -> reject with 400
    const optsDisabled = settings({ baseURL, allowTools: false });
    const resDisabled = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'test' }],
        tools: [{ type: 'function', function: { name: 'get_weather' } }]
      })
    }, getAuth, optsDisabled);

    assert.equal(resDisabled.status, 400);
    assert.equal(fetched, false);
    const jsonErr = await resDisabled.json();
    assert.match(jsonErr.error.message, /Tool calls are turned off.*magpie plugin options magpie-gemini-web '\{"allowTools":true\}'/);

    // allowTools: true -> passes
    const optsEnabled = settings({ baseURL, allowTools: true });
    const resEnabled = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'test' }],
        tools: [{ type: 'function', function: { name: 'get_weather' } }]
      })
    }, getAuth, optsEnabled);

    assert.equal(resEnabled.status, 200);
    assert.equal(fetched, true);
  });

  it('18. Images disabled returns 400 without fetch vs opt-in pass & media narrowness', async () => {
    let fetched = false;
    serverHandler = (req, res) => {
      fetched = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });

    // allowImages: false -> reject image_url
    const optsDisabled = settings({ baseURL, allowImages: false });
    const resDisabled = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'what is this?' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }
          ]
        }]
      })
    }, getAuth, optsDisabled);

    assert.equal(resDisabled.status, 400);
    assert.equal(fetched, false);
    const jsonErr = await resDisabled.json();
    assert.match(jsonErr.error.message, /Image input is turned off.*magpie plugin options magpie-gemini-web '\{"allowImages":true\}'/);

    // allowImages: true -> passes with valid image_url
    const optsEnabled = settings({ baseURL, allowImages: true });
    const resEnabled = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'what is this?' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }
          ]
        }]
      })
    }, getAuth, optsEnabled);

    assert.equal(resEnabled.status, 200);
    assert.equal(fetched, true);

    // Media narrowness: reject unsupported types even when allowImages is true
    fetched = false;
    const resAudio = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{
          role: 'user',
          content: [{ type: 'input_audio', input_audio: { data: 'abc' } }]
        }]
      })
    }, getAuth, optsEnabled);
    assert.equal(resAudio.status, 400);
    assert.equal(fetched, false);
    const audioErr = await resAudio.json();
    assert.match(audioErr.error.message, /Unsupported content type/);

    // Reject malformed image_url (missing url or empty string)
    const resBadImage = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: '   ' } }]
        }]
      })
    }, getAuth, optsEnabled);
    assert.equal(resBadImage.status, 400);
    const badImgErr = await resBadImage.json();
    assert.match(badImgErr.error.message, /Image content must contain an image_url URL/);

    // Reject malformed text part (text property not string)
    const resBadText = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{
          role: 'user',
          content: [{ type: 'text', text: 12345 }]
        }]
      })
    }, getAuth, optsEnabled);
    assert.equal(resBadText.status, 400);
    const badTextErr = await resBadText.json();
    assert.match(badTextErr.error.message, /Text content must contain a text string/);
  });

  it('19. SSE first chunk available before upstream closes + model not rewritten + DONE unchanged', async () => {
    let closeServerRes;
    serverHandler = (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      res.write('data: {"id":"chatcmpl-1","model":"gemini-2.5-flash","choices":[{"delta":{"content":"Hello"}}]}\n\n');
      closeServerRes = () => {
        res.write('data: [DONE]\n\n');
        res.end();
      };
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });
    const opts = settings({ baseURL });

    const res = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })
    }, getAuth, opts);

    assert.equal(res.status, 200);
    const reader = res.body.getReader();

    // First chunk can be read BEFORE upstream closes
    const firstChunk = await reader.read();
    const text1 = new TextDecoder().decode(firstChunk.value);
    assert.match(text1, /gemini-2.5-flash/);
    assert.match(text1, /Hello/);

    // Now close upstream
    closeServerRes();
    const secondChunk = await reader.read();
    const text2 = new TextDecoder().decode(secondChunk.value);
    assert.match(text2, /\[DONE\]/);
  });

  it('20. Caller abort closes upstream', async () => {
    let clientCloseResolve;
    const clientClosePromise = new Promise(resolve => {
      clientCloseResolve = resolve;
    });

    serverHandler = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: chunk1\n\n');
      res.on('close', () => {
        clientCloseResolve();
      });
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });
    const opts = settings({ baseURL });

    const controller = new AbortController();
    const res = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      signal: controller.signal
    }, getAuth, opts);

    const reader = res.body.getReader();
    const firstChunk = await reader.read();
    assert.ok(firstChunk.value);

    // Abort from caller
    controller.abort();

    try {
      await reader.read();
    } catch {}

    const closed = await Promise.race([
      clientClosePromise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 2000))
    ]);
    assert.equal(closed, true, 'Upstream server connection should close upon caller abort');
  });

  it('21. Finite timeout with 502/504', async () => {
    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });

    // Timeout (504)
    serverHandler = () => {
      // intentionally hang
    };
    const optsTimeout = settings({ baseURL, requestTimeoutMs: 50 });
    const res504 = await forward(`${baseURL}/models`, { method: 'GET' }, getAuth, optsTimeout);
    assert.equal(res504.status, 504);
    const body504 = await res504.json();
    assert.equal(body504.error.code, 'gateway_timeout');

    // Connection refused (502)
    const unreachableBase = 'http://127.0.0.1:54321/v1';
    const opts502 = settings({ baseURL: unreachableBase });
    const res502 = await forward(`${unreachableBase}/models`, { method: 'GET' }, async () => ({
      type: 'api',
      key: 'key',
      metadata: { baseURL: unreachableBase }
    }), opts502);
    assert.equal(res502.status, 502);
    const body502 = await res502.json();
    assert.equal(body502.error.code, 'bad_gateway');
  });

  it('21. A streamed reply longer than requestTimeoutMs runs to the end while pieces keep coming', async () => {
    serverHandler = (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        let n = 0;
        const tick = setInterval(() => {
          res.write(`data: {"choices":[{"index":0,"delta":{"content":"${n}"}}]}\n\n`);
          if (++n === 8) {
            clearInterval(tick);
            res.end('data: [DONE]\n\n');
          }
        }, 60);
      });
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });
    const opts = settings({ baseURL, requestTimeoutMs: 200 });

    const started = Date.now();
    const res = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] })
    }, getAuth, opts);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(Date.now() - started > 400, 'the reply must outlast requestTimeoutMs');
    for (let n = 0; n < 8; n++) assert.match(text, new RegExp(`"content":"${n}"`));
    assert.match(text, /\[DONE\]/);
  });

  it('21. A reply that goes quiet for requestTimeoutMs is cut off', async () => {
    let upstreamClosed;
    const closed = new Promise(resolve => { upstreamClosed = resolve; });
    serverHandler = (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"index":0,"delta":{"content":"first"}}]}\n\n');
        res.on('close', upstreamClosed);
      });
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });
    const opts = settings({ baseURL, requestTimeoutMs: 150 });

    const res = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] })
    }, getAuth, opts);
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /first/);
    await assert.rejects(async () => {
      for (;;) if ((await reader.read()).done) break;
    }, err => err.name === 'TimeoutError' && /sent nothing for 150 ms/.test(err.message));
    await closed;
  });

  it('keeps Gemini Web inside 10 attachments and leaves AI Studio images alone (#106)', async () => {
    const seen = [];
    serverHandler = async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      seen.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    };

    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const getAuth = async () => ({ type: 'api', key: 'key_123', metadata: { baseURL } });
    const web = { ...settings({ baseURL }), maxImages: 'auto' };
    const studio = settings({ baseURL });
    const img = id => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${id}` } });
    const urlsOf = body => body.messages.flatMap(m => (Array.isArray(m.content) ? m.content : []))
      .filter(p => p.type === 'image_url').map(p => p.image_url.url);
    const notesOf = body => body.messages.flatMap(m => (Array.isArray(m.content) ? m.content : []))
      .filter(p => p.type === 'text' && typeof p.text === 'string' && p.text.startsWith('['))
      .map(p => p.text);

    async function send(opts, body) {
      seen.length = 0;
      const raw = JSON.stringify(body);
      const res = await forward(`${baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: raw
      }, getAuth, opts);
      assert.equal(res.status, 200);
      assert.equal(seen.length, 1);
      return { raw, sent: seen[0], json: JSON.parse(seen[0]) };
    }

    const ten = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(img);
    const short = { model: 'gemini-4-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, ...ten] }] };
    const kept = await send(web, short);
    assert.equal(kept.sent, kept.raw, 'ten unique images under the prompt budget are forwarded unchanged');

    const fat = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(id => ({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${id}${'A'.repeat(20000)}` }
    }));
    const fatBody = { model: 'gemini-4-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, ...fat] }] };
    const fatSent = await send(web, fatBody);
    assert.equal(fatSent.sent, fatSent.raw, 'image bytes themselves do not count toward the prompt budget');

    const eleven = await send(web, {
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(img)] }]
    });
    assert.deepEqual(urlsOf(eleven.json), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(id => `data:image/png;base64,${id}`));
    assert.deepEqual(notesOf(eleven.json), [
      "[Earlier image omitted to stay within Gemini Web's limit of 10 attachments per request]"
    ]);

    // 12 images: 10 unique, the newest copies of 8 and 9 repeated, plus a prompt the
    // backend will upload as message.txt. That file takes a slot, so 9 images remain.
    const packed = await send(web, {
      model: 'gemini-4-neon',
      messages: [
        { role: 'user', content: [0, 1, 2, 3, 8].map(img) },
        { role: 'user', content: [4, 5, 6, 7, 9].map(img) },
        { role: 'user', content: [{ type: 'text', text: 'x'.repeat(152 * 1024) }, img(8), img(9)] }
      ]
    });
    assert.deepEqual(urlsOf(packed.json), [1, 2, 3, 4, 5, 6, 7, 8, 9].map(id => `data:image/png;base64,${id}`));
    assert.deepEqual(notesOf(packed.json), [
      "[Earlier image omitted to stay within Gemini Web's limit of 10 attachments per request]",
      '[Duplicate image omitted: identical to attached image #8 in this request]',
      '[Duplicate image omitted: identical to attached image #9 in this request]'
    ]);
    assert.equal(packed.sent.includes('data:image/png;base64,0'), false);

    const cjkOver = await send(web, {
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: '测'.repeat(40000) }, ...ten] }]
    });
    assert.equal(urlsOf(cjkOver.json).length, 9, 'UTF-8 bytes, not UTF-16 code units, decide the context-file slot');
    const cjkUnder = await send(web, {
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: '测'.repeat(30000) }, ...ten] }]
    });
    assert.equal(urlsOf(cjkUnder.json).length, 10);

    const rawOver = await send(web, {
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(100 * 1024) }, ...ten] }]
    });
    assert.equal(urlsOf(rawOver.json).length, 9, 'raw text past 96 KB reserves the message.txt slot');
    const rawUnder = await send(web, {
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(90 * 1024) }, ...ten] }]
    });
    assert.equal(urlsOf(rawUnder.json).length, 10);

    const hugeTool = [{ type: 'function', function: { name: 'read', description: 'd'.repeat(130000), parameters: { type: 'object' } } }];
    const withTools = await send(web, {
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, ...ten] }],
      tools: hugeTool
    });
    assert.equal(urlsOf(withTools.json).length, 9);
    const toolsIgnored = await send(web, {
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, ...ten] }],
      tools: hugeTool,
      tool_choice: 'none'
    });
    assert.equal(urlsOf(toolsIgnored.json).length, 10, 'tool_choice none keeps tool schemas out of the prompt');

    const studioSent = await send(studio, {
      model: 'gemini-3.5-flash-lite',
      messages: [
        { role: 'user', content: [0, 1, 2, 3, 8].map(img) },
        { role: 'user', content: [4, 5, 6, 7, 9].map(img) },
        { role: 'user', content: [{ type: 'text', text: 'x'.repeat(152 * 1024) }, img(8), img(9)] }
      ]
    });
    assert.equal(studioSent.sent, studioSent.raw, 'AI Studio forwards every image');

    seen.length = 0;
    const refused = await forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: [img(1)] }] })
    }, getAuth, { ...settings({ baseURL, allowImages: false }), maxImages: 'auto' });
    assert.equal(refused.status, 400);
    assert.equal(seen.length, 0);
  });

  it('the Gemini Web plugin applies the attachment cap on its own fetch', async () => {
    const seen = [];
    serverHandler = async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      seen.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    };
    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const plugin = await GeminiWebPlugin({}, { baseURL, requestTimeoutMs: 5000 });
    const pluginFetch = (await plugin.auth.loader(async () => ({
      type: 'api',
      key: 'key_123',
      metadata: { baseURL }
    }))).fetch;
    const img = id => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${id}` } });
    const res = await pluginFetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon',
        messages: [
          { role: 'user', content: [0, 1, 2, 3, 8].map(img) },
          { role: 'user', content: [4, 5, 6, 7, 9].map(img) },
          { role: 'user', content: [{ type: 'text', text: 'x'.repeat(152 * 1024) }, img(8), img(9)] }
        ]
      })
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(seen[0]);
    const urls = body.messages.flatMap(m => m.content).filter(p => p.type === 'image_url').map(p => p.image_url.url);
    assert.deepEqual(urls, [1, 2, 3, 4, 5, 6, 7, 8, 9].map(id => `data:image/png;base64,${id}`));
  });
});

describe('22. Reasoning effort maps onto the backend -thinking twin', () => {
  let server;
  let serverPort;
  let modelIds;
  let modelsStatus;
  let modelsCalls;
  let chatModels;

  before(async () => {
    server = http.createServer(async (req, res) => {
      if (req.url === '/v1/models') {
        modelsCalls++;
        res.writeHead(modelsStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: modelIds.map(id => ({ id, object: 'model' })) }));
        return;
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      chatModels.push(JSON.parse(raw).model);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'chatcmpl-1' }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', () => {
      serverPort = server.address().port;
      resolve();
    }));
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  const reset = () => {
    modelIds = ['gemini-4-argon', 'gemini-4-argon-thinking-medium', 'gemini-4-argon-thinking', 'gemini-3.6-flash', 'gemini-3.6-flash-thinking', 'gemini-canvas', 'gemini-solo', 'gemini-lone-thinking'];
    modelsStatus = 200;
    modelsCalls = 0;
    chatModels = [];
  };

  const send = (key, body) => {
    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    return forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], ...body })
    }, async () => ({ type: 'api', key, metadata: { baseURL } }), settings({ baseURL }));
  };

  it('declares low/medium/high variants on base models with thinking twins, and hides the twins', async () => {
    reset();
    const c = { key: 'variants_key', baseURL: `http://127.0.0.1:${serverPort}/v1` };
    const models = await listModels(c, settings({ baseURL: c.baseURL }));

    assert.deepEqual(models['gemini-4-argon'].variants, { low: {}, medium: {}, high: {} });
    assert.deepEqual(models['gemini-3.6-flash'].variants, { low: {}, high: {} });
    assert.equal(models['gemini-4-argon-thinking-medium'], undefined);
    assert.equal(models['gemini-4-argon-thinking'], undefined);
    assert.equal(models['gemini-3.6-flash-thinking'], undefined);
    assert.deepEqual(models['gemini-solo'].variants, {});
    assert.deepEqual(models['gemini-lone-thinking'].variants, {}, 'a twin with no base stays');
    assert.equal(models['gemini-canvas'], undefined);
  });

  it('keeps gemini-4-hydrogen and gemini-4-neon in the provider list and folds only their thinking twins', async () => {
    reset();
    modelIds = ['gemini-4-hydrogen', 'gemini-4-hydrogen-thinking', 'gemini-4-neon', 'gemini-4-neon-thinking', 'gemini-3.6-flash'];
    const c = { key: 'neon_hydrogen_key', baseURL: `http://127.0.0.1:${serverPort}/v1` };
    const models = await listModels(c, settings({ baseURL: c.baseURL }));
    assert.deepEqual(models['gemini-4-hydrogen'].variants, { low: {}, high: {} });
    assert.deepEqual(models['gemini-4-neon'].variants, { low: {}, high: {} });
    assert.equal(models['gemini-4-hydrogen-thinking'], undefined);
    assert.equal(models['gemini-4-neon-thinking'], undefined);
    assert.equal(models['gemini-4-neon'].name, 'gemini-4-neon');
    assert.equal(models['gemini-4-hydrogen'].name, 'gemini-4-hydrogen');
  });

  it('routes medium to -thinking-medium when available, high and other non-low efforts to -thinking, low/none/absent to the base', async () => {
    reset();
    const cases = [
      [{ model: 'gemini-4-argon', reasoning_effort: 'high' }, 'gemini-4-argon-thinking'],
      [{ model: 'gemini-4-argon', reasoning_effort: 'medium' }, 'gemini-4-argon-thinking-medium'],
      [{ model: 'gemini-4-argon', reasoning_effort: 'xhigh' }, 'gemini-4-argon-thinking'],
      [{ model: 'gemini-3.6-flash', reasoning_effort: 'medium' }, 'gemini-3.6-flash-thinking'],
      [{ model: 'gemini-3.6-flash', reasoning_effort: 'high' }, 'gemini-3.6-flash-thinking'],
      [{ model: 'gemini-4-argon', reasoning_effort: 'low' }, 'gemini-4-argon'],
      [{ model: 'gemini-4-argon', reasoning_effort: 'minimal' }, 'gemini-4-argon'],
      [{ model: 'gemini-4-argon', reasoning_effort: 'none' }, 'gemini-4-argon'],
      [{ model: 'gemini-4-argon' }, 'gemini-4-argon'],
      [{ model: 'gemini-4-argon-thinking', reasoning_effort: 'low' }, 'gemini-4-argon-thinking'],
      [{ model: 'gemini-4-argon-thinking-medium', reasoning_effort: 'low' }, 'gemini-4-argon-thinking-medium'],
      [{ model: 'gemini-solo', reasoning_effort: 'high' }, 'gemini-solo']
    ];
    for (const [body] of cases) {
      const res = await send('route_key', body);
      assert.equal(res.status, 200);
    }
    assert.deepEqual(chatModels, cases.map(([, want]) => want));
    assert.equal(modelsCalls, 1, 'model list fetched once and cached');
  });

  it('keeps the exact body when no twin applies', async () => {
    reset();
    const baseURL = `http://127.0.0.1:${serverPort}/v1`;
    const raw = '{"model":"gemini-4-argon","reasoning_effort":"low","messages":[{"role":"user","content":"hi"}]}';
    let received;
    const original = server.listeners('request')[0];
    server.removeAllListeners('request');
    server.on('request', async (req, res) => {
      received = '';
      for await (const chunk of req) received += chunk;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    try {
      await forward(`${baseURL}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw },
        async () => ({ type: 'api', key: 'exact_key', metadata: { baseURL } }), settings({ baseURL }));
    } finally {
      server.removeAllListeners('request');
      server.on('request', original);
    }
    assert.equal(received, raw);
  });

  it('sends the request unchanged when the model list cannot be fetched', async () => {
    reset();
    modelsStatus = 500;
    const res = await send('broken_models_key', { model: 'gemini-4-argon', reasoning_effort: 'high' });
    assert.equal(res.status, 200);
    assert.deepEqual(chatModels, ['gemini-4-argon']);
  });
});

describe('23. Plugin metadata for Magpie', () => {
  it('declares a valid base64 SVG data URI in package.json and both provider auth hooks', async () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.magpie?.icon, PLUGIN_ICON);
    assert.match(PLUGIN_ICON, /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/);

    const svg = Buffer.from(PLUGIN_ICON.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8');
    assert.match(svg, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*>[\s\S]*<\/svg>$/);

    const web = await GeminiWebPlugin();
    const studio = await AIStudioPlugin();
    assert.equal(web.auth.icon, PLUGIN_ICON);
    assert.equal(studio.auth.icon, PLUGIN_ICON);
  });

  it('lets each Gemini Web sign-in take two requests at once and AI Studio one', async () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.magpie?.maxConcurrency, 2);

    const web = await GeminiWebPlugin();
    const studio = await AIStudioPlugin();
    assert.equal(web.auth.maxConcurrency, 2);
    assert.equal(studio.auth.maxConcurrency, 1);
  });
});

describe('24. Cooled proxy pool is lifted once for model tests and chat (#88)', { concurrency: false }, () => {
  const API_KEY = 'gw_proxy_recovery_test';
  const ADMIN = 'adm_proxy_recovery_test';
  const UNAVAILABLE = 'upstream error: proxy_unavailable: all configured proxies are disabled or in circuit-breaker cooldown';
  const DIAL = 'upstream error: Post "https://gemini.google.com/app": proxyconnect tcp: dial tcp 127.0.0.1:1: connect: connection refused';
  const CHAT_BODY = JSON.stringify({
    model: 'gemini-3.5-flash-lite',
    messages: [{ role: 'user', content: 'hi' }]
  });

  let server;
  let port;
  let baseURL;
  let pluginFetch;
  let proxies;
  let state;
  let calls;

  const dataDir = process.env.GEMINI_WEB_DATA_DIR;

  function writeLocal() {
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port }) + '\n');
    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({ apiKey: API_KEY, adminToken: ADMIN }) + '\n', { mode: 0o600 });
  }

  function clearLocal() {
    fs.rmSync(path.join(dataDir, 'config.json'), { force: true });
    fs.rmSync(path.join(dataDir, 'secrets.json'), { force: true });
    fs.rmSync(path.join(dataDir, 'bin'), { recursive: true, force: true });
  }

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  function dispatch(req, res) {
    const pathname = req.url.split('?')[0];
    if (pathname.startsWith('/admin/api/') && state.rejectAdmin) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    if (req.method === 'GET' && pathname === '/admin/api/proxies') {
      json(res, 200, { items: proxies });
      return;
    }
    const reset = pathname.match(/^\/admin\/api\/proxies\/(\d+)\/reset$/);
    if (req.method === 'POST' && reset) {
      state.resets += 1;
      const item = proxies.find(proxy => proxy.id === Number(reset[1]));
      if (item) {
        item.fail_count = 0;
        item.last_error = '';
      }
      if (state.aliveOnReset) state.alive = true;
      json(res, 200, { ok: true });
      return;
    }
    if (pathname === '/admin/api/config' || req.method === 'PATCH' || req.method === 'PUT') {
      state.mutations += 1;
      json(res, 500, { error: 'unexpected mutation' });
      return;
    }
    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      state.chats += 1;
      state.bodies.push(calls.at(-1).body);
      if (state.forceMessage) {
        const message = state.forceMessage;
        state.forceMessage = '';
        json(res, 502, { error: { message } });
        return;
      }
      const unusable = proxies.length > 0 && proxies.every(proxy => !proxy.enabled || (proxy.fail_count ?? 0) >= 5);
      if (unusable) {
        json(res, 502, { error: { message: UNAVAILABLE } });
        return;
      }
      if (state.alive) {
        json(res, 200, { id: 'chatcmpl-ok', choices: [{ message: { content: 'Hi!' } }] });
        return;
      }
      const target = proxies.find(proxy => proxy.enabled);
      if (target) target.fail_count = (target.fail_count ?? 0) + 3;
      json(res, 502, { error: { message: DIAL } });
      return;
    }
    json(res, 404, { error: { message: 'missing ' + pathname } });
  }

  before(async () => {
    server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push({ method: req.method, url: req.url.split('?')[0], body: Buffer.concat(chunks).toString('utf8'), auth: req.headers.authorization });
      try {
        dispatch(req, res);
      } catch (err) {
        if (!res.headersSent) json(res, 500, { error: err.message });
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    baseURL = `http://127.0.0.1:${port}/v1`;
    const plugin = await GeminiWebPlugin({}, { baseURL, requestTimeoutMs: 5000 });
    pluginFetch = (await plugin.auth.loader(async () => ({
      type: 'api',
      key: API_KEY,
      metadata: { baseURL }
    }))).fetch;
  });

  after(async () => {
    clearLocal();
    resetProxyRecoveryState();
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    resetProxyRecoveryState();
    clearLocal();
    proxies = [];
    calls = [];
    state = { chats: 0, resets: 0, mutations: 0, alive: false, aliveOnReset: false, rejectAdmin: false, bodies: [], forceMessage: '' };
  });

  async function chat(input) {
    const res = await pluginFetch(input ?? `${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: CHAT_BODY
    });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text), text };
  }

  it('retries a pool that is already in cooldown, and does not reset again when that exit is still dead', async () => {
    writeLocal();
    proxies = [{ id: 1, name: 'dead', url: 'http://127.0.0.1:1', enabled: true, fail_count: 6, last_error: 'connection refused' }];

    const first = await chat();
    assert.equal(first.status, 502);
    assert.match(first.body.error.message, /127\.0\.0\.1:1/);
    assert.match(first.body.error.message, /拒绝连接/);
    assert.match(first.body.error.message, /熔断已自动解开一次/);
    assert.doesNotMatch(first.body.error.message, /proxy_unavailable/);
    assert.equal(state.resets, 1);
    assert.equal(state.chats, 2, 'the cooled request is retried once after the breaker is lifted');
    assert.equal(proxies[0].fail_count, 3, 'the dead exit is dialed again and records the retry');
    assert.deepEqual(state.bodies, [CHAT_BODY, CHAT_BODY]);

    const second = await chat();
    assert.equal(second.status, 502);
    assert.match(second.body.error.message, /拒绝连接/);
    assert.doesNotMatch(second.body.error.message, /熔断已自动解开一次/);
    assert.equal(state.resets, 1);
    assert.equal(proxies[0].fail_count, 6);

    const third = await chat();
    assert.equal(third.status, 502);
    assert.match(third.body.error.message, /没有再次重置/);
    assert.match(third.body.error.message, /1 分钟/);
    assert.doesNotMatch(third.body.error.message, /proxy_unavailable/);
    assert.equal(state.resets, 1, 'a dead pool is not reset on every cooled request');
    assert.equal(state.mutations, 0);
    assert.equal(calls.some(call => call.url === '/admin/api/config' || call.method === 'PATCH'), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'bin')), false);
  });

  it('lets a later model test succeed when the cooled exit works after one reset', async () => {
    writeLocal();
    state.aliveOnReset = true;
    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: true, fail_count: 6 }];
    const req = new Request(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: CHAT_BODY
    });
    const raw = await pluginFetch(req);
    const first = { status: raw.status, body: await raw.json() };
    assert.equal(first.status, 200);
    assert.equal(first.body.choices[0].message.content, 'Hi!');
    assert.equal(state.resets, 1);
    assert.equal(state.chats, 2);
    assert.deepEqual(state.bodies, [CHAT_BODY, CHAT_BODY]);

    const second = await chat();
    assert.equal(second.status, 200);
    assert.equal(state.resets, 1);
    assert.equal(state.chats, 3);

    proxies[0].fail_count = 6;
    state.alive = false;
    const third = await chat();
    assert.equal(third.status, 200, 'a success clears the hold, so the next cooldown can be lifted');
    assert.equal(state.resets, 2);
    assert.equal(state.mutations, 0);
  });

  it('explains a disabled pool without enabling it or falling back to direct', async () => {
    writeLocal();
    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: false, fail_count: 0 }];
    const res = await chat();
    assert.equal(res.status, 502);
    assert.match(res.body.error.message, /都已停用/);
    assert.match(res.body.error.message, /连通性测试/);
    assert.match(res.body.error.message, new RegExp(`http://127\\.0\\.0\\.1:${port}/admin`));
    assert.doesNotMatch(res.body.error.message, /proxy_unavailable/);
    assert.equal(state.resets, 0);
    assert.equal(state.chats, 1);
    assert.equal(proxies[0].enabled, false);
    assert.equal(state.mutations, 0);
  });

  it('explains proxy_unavailable from a backend this plugin does not manage, without calling its admin API', async () => {
    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: true, fail_count: 6 }];
    const res = await chat();
    assert.equal(res.status, 502);
    assert.match(res.body.error.message, /fallback_direct/);
    assert.match(res.body.error.message, /测试模型/);
    assert.equal(state.chats, 1);
    assert.equal(calls.some(call => call.url.startsWith('/admin/')), false);
  });

  it('leaves an unrelated upstream 502 unchanged and does not reset a dial that has not cooled the pool', async () => {
    writeLocal();
    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: true, fail_count: 0 }];
    const dial = await chat();
    assert.equal(dial.status, 502);
    assert.match(dial.body.error.message, /拒绝连接/);
    assert.doesNotMatch(dial.body.error.message, /熔断已自动解开/);
    assert.equal(state.resets, 0);
    assert.equal(state.chats, 1);

    state.forceMessage = 'upstream error: account quota exceeded';
    const other = await chat();
    assert.equal(other.status, 502);
    assert.equal(other.body.error.message, 'upstream error: account quota exceeded');
    assert.equal(state.resets, 0);
    assert.equal(state.chats, 2);
    assert.equal(state.mutations, 0);
  });

  it('shares one reset when two cooled model tests run together, then both retry', async () => {
    writeLocal();
    state.aliveOnReset = true;
    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: true, fail_count: 6 }];
    const [a, b] = await Promise.all([chat(), chat()]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(state.resets, 1);
    assert.equal(state.chats, 4);
    assert.equal(state.mutations, 0);
  });

  it('says when the cooldown could not be lifted, instead of the raw proxy_unavailable string', async () => {
    writeLocal();
    state.rejectAdmin = true;
    proxies = [{ id: 1, url: 'http://127.0.0.1:1', enabled: true, fail_count: 6 }];
    const res = await chat();
    assert.equal(res.status, 502);
    assert.match(res.body.error.message, /自动重置没有成功/);
    assert.doesNotMatch(res.body.error.message, /proxy_unavailable/);
    assert.equal(state.chats, 1);
    assert.equal(state.resets, 0);
  });
});
