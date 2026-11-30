import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GeminiWebPlugin } from '../index.mjs';
import { AIStudioPlugin, accountUsage, poolUsage, cooldownWindows } from '../lib/studio.mjs';
import { openStudioConnect as openLegacyConnect } from '../lib/studio-connect-legacy.mjs';
import { explainProxyFailure } from '../lib/setup.mjs';
import {
  currentLocale, detectLocale, magpieSettingsPath, sysLocale, t, textFor, withLocale
} from '../lib/i18n.mjs';

const CJK = /[\u3400-\u9fff]/;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-i18n-'));
}

function env(over) {
  return {
    LANG: '', LC_ALL: '', LC_MESSAGES: '', LANGUAGE: '',
    XDG_CONFIG_HOME: '', HOME: os.homedir(),
    ...over
  };
}

describe('plugin UI locale', () => {
  it('follows Magpie settings, then the OS, with the same language tags', () => {
    assert.equal(sysLocale('zh-TW'), 'zh-TW');
    assert.equal(sysLocale('zh_HK.UTF-8'), 'zh-TW');
    assert.equal(sysLocale('zh-Hant'), 'zh-TW');
    assert.equal(sysLocale('zh_CN.UTF-8'), 'zh');
    assert.equal(sysLocale('ja_JP'), 'ja');
    assert.equal(sysLocale('de_DE'), 'de');
    assert.equal(sysLocale('en_US.UTF-8'), 'en');
    assert.equal(sysLocale('fr'), 'en');
    assert.equal(sysLocale('C'), 'en');

    const root = tempDir();
    try {
      const magpie = path.join(root, 'magpie');
      fs.mkdirSync(magpie);
      const file = path.join(magpie, 'settings.json');
      fs.writeFileSync(file, JSON.stringify({ lang: 'en' }));
      assert.equal(magpieSettingsPath(env({ XDG_CONFIG_HOME: root })), file);
      assert.equal(detectLocale(env({ XDG_CONFIG_HOME: root, LANG: 'zh_CN.UTF-8' })), 'en');
      fs.writeFileSync(file, JSON.stringify({ lang: 'zh-TW' }));
      assert.equal(detectLocale(env({ XDG_CONFIG_HOME: root, LANG: 'en_US.UTF-8' })), 'zh-TW');
      fs.writeFileSync(file, JSON.stringify({ lang: 'system' }));
      assert.equal(detectLocale(env({ XDG_CONFIG_HOME: root, LANGUAGE: 'zh_CN:en', LANG: 'en_US.UTF-8' })), 'en');
      assert.equal(detectLocale(env({ XDG_CONFIG_HOME: root, LC_ALL: 'C.UTF-8', LANG: 'zh_CN.UTF-8' })), 'zh');
      assert.equal(detectLocale(env({ XDG_CONFIG_HOME: root, LC_MESSAGES: 'de_DE.UTF-8', LANG: 'zh_CN.UTF-8' })), 'de');
      assert.equal(detectLocale(env({ XDG_CONFIG_HOME: root, LC_ALL: 'C', LC_MESSAGES: 'POSIX', LANGUAGE: 'ja_JP' })), 'ja');
      fs.writeFileSync(file, JSON.stringify({ lang: 'ja' }));
      assert.equal(detectLocale(env({ XDG_CONFIG_HOME: root })), 'ja');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('honors MAGPIE_PLUGIN_LOCALE outside the test runner', () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = (locale) => {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', "import { t } from './lib/i18n.mjs'; process.stdout.write(t('Hello', '你好'));"], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...env, MAGPIE_PLUGIN_LOCALE: locale },
        encoding: 'utf8'
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    assert.equal(run('zh'), '你好');
    assert.equal(run('zh-TW'), '你好');
    assert.equal(run('en'), 'Hello');
  });

  it('keeps the test runner on Chinese unless withLocale says otherwise', () => {
    assert.equal(currentLocale(), 'zh');
    assert.equal(t('Hello', '你好'), '你好');
    assert.equal(withLocale('en', () => currentLocale()), 'en');
    assert.equal(withLocale('zh-TW', () => t('Hello', '你好')), '你好');
    assert.equal(withLocale('ja', () => textFor(currentLocale())('Hello', '你好')), 'Hello');
    assert.equal(withLocale('de', () => t('Hello', '你好')), 'Hello');
    assert.equal(currentLocale(), 'zh');
  });

  it('sends English as the plain label and Simplified Chinese on labels.zh', async () => {
    const studioDir = tempDir();
    const webDir = tempDir();
    const previousStudio = process.env.AI_STUDIO_DATA_DIR;
    const previousWeb = process.env.GEMINI_WEB_DATA_DIR;
    process.env.AI_STUDIO_DATA_DIR = studioDir;
    process.env.GEMINI_WEB_DATA_DIR = webDir;
    try {
      const studio = await AIStudioPlugin({});
      const web = await GeminiWebPlugin({});
      const studioLabels = [
        ['Add an account and connect (recommended)', '添加账号并连接（推荐）'],
        ['Open the Google sign-in window', '直接打开 Google 登录窗口'],
        ['Sign in by pasting a Cookie (for headless / remote environments)', '通过粘贴 Cookie 登录（无头 / 远程环境适用）'],
        ['Choose an AIStudio2API program path (advanced)', '指定 AIStudio2API 程序路径（高级）'],
        ['Connect an existing AIStudio2API (address + API key)', '连接已有 AIStudio2API（地址 + API key）']
      ];
      assert.deepEqual(studio.auth.methods.map(method => [method.label, method.labels.zh]), studioLabels);
      const webLabels = [
        ['Set up local Gemini Web (recommended)', '一键配置本地 Gemini Web（推荐）'],
        ['Connect an existing backend (custom address + API key)', '连接已有后端（自定义地址 + API key）'],
        ['Add a Google account already in the local backend', '添加本地后端里已有的 Google 账号']
      ];
      assert.deepEqual(web.auth.methods.map(method => [method.label, method.labels.zh]), webLabels);
      for (const method of [...studio.auth.methods, ...web.auth.methods]) {
        assert.equal(CJK.test(method.label), false, method.label);
        assert.equal(CJK.test(method.labels.zh), true, method.labels.zh);
        assert.ok([...method.labels.zh].length <= 300, method.labels.zh);
        for (const prompt of method.prompts ?? []) {
          if (typeof prompt.message === 'string') assert.equal(CJK.test(prompt.message), false, prompt.message);
          const zh = prompt.messages?.zh;
          if (typeof zh === 'string') {
            assert.equal(CJK.test(zh), true, zh);
            assert.ok([...zh].length <= 300, zh);
          }
        }
      }
    } finally {
      if (previousStudio === undefined) delete process.env.AI_STUDIO_DATA_DIR;
      else process.env.AI_STUDIO_DATA_DIR = previousStudio;
      if (previousWeb === undefined) delete process.env.GEMINI_WEB_DATA_DIR;
      else process.env.GEMINI_WEB_DATA_DIR = previousWeb;
      fs.rmSync(studioDir, { recursive: true, force: true });
      fs.rmSync(webDir, { recursive: true, force: true });
    }
  });

  it('keeps Chinese usage-card copy, and shows the admin-page hint in English', () => {
    const now = Date.parse('2026-11-30T00:00:00Z');
    const ready = { id: 'a@example.com', label: 'a@example.com', state: 'ready' };
    const cooling = [{ account_id: ready.id, model_id: '', until: new Date(now + 60000).toISOString(), reason: 'quota exhausted' }];
    assert.equal(accountUsage(ready, []).windows[0].display, '账号就绪');
    assert.equal(accountUsage({ id: 'b', state: 'auth_required' }, []).error,
      '这个 Google 账号需要重新登录：在 Magpie 里登录 Google AI Studio，选「添加账号并连接（推荐）」，再选这个账号');
    assert.deepEqual(cooldownWindows(cooling, [ready], now), [{
      name: '所有模型', used: 100, resetsAt: new Date(now + 60000).toISOString(), display: '1/1 个账号冷却中：quota exhausted'
    }]);
    assert.match(poolUsage([], []).error, /添加账号并连接（推荐）/);
    assert.match(accountUsage({ id: 'v', state: 'restricted', verification_required: true }, []).error, /服务受限：Google 要求先完成账户验证才能使用 Gemini API/);
    assert.match(accountUsage({ id: 'g', state: 'unavailable', catalog_error: 'Region not supported.' }, []).error, /暂时不可用：Region not supported/);
    assert.match(poolUsage([
      { id: 'v', label: 'v@x', state: 'restricted', verification_required: true },
      { id: 'g', label: 'g@x', state: 'unavailable', message: 'Region not supported.' }
    ], []).error, /现在都不能生成：v@x 服务受限：Google 要求先完成账户验证才能使用 Gemini API；g@x 暂时不可用：Region not supported/);
    const held = explainProxyFailure('unavailable', '', { action: 'held', origin: 'http://127.0.0.1:9', backoffMs: 60000 });
    assert.match(held, /1 分钟内不会重复自动重置/);
    assert.match(held, /不会自动改走直连/);
    assert.doesNotMatch(held, /fallback_direct/);

    const english = withLocale('en', () => ({
      state: accountUsage(ready, []).windows[0].display,
      again: accountUsage({ id: 'b', state: 'auth_required' }, []).error,
      cooling: cooldownWindows(cooling, [ready], now)[0],
      empty: poolUsage([], []).error,
      oneAgain: poolUsage([{ id: 'a@x', state: 'auth_required' }], []).user,
      twoAgain: poolUsage([{ id: 'a@x', state: 'auth_required' }, { id: 'b@x', state: 'auth_required' }], []).user,
      held: explainProxyFailure('unavailable', '', { action: 'held', origin: 'http://127.0.0.1:9', backoffMs: 60000 }),
      verify: accountUsage({ id: 'v', state: 'restricted', verification_required: true }, []).error,
      region: accountUsage({ id: 'g', state: 'unavailable', catalog_error: 'Region not supported.' }, []).error,
      blocked: poolUsage([
        { id: 'v', label: 'v@x', state: 'restricted', verification_required: true },
        { id: 'g', label: 'g@x', state: 'unavailable', message: 'Region not supported.' }
      ], []).error
    }));
    assert.equal(english.state, 'Ready');
    assert.match(english.again, /Add an account and connect \(recommended\)/);
    assert.equal(english.cooling.name, 'All models');
    assert.equal(english.cooling.display, '1/1 account cooling down: quota exhausted');
    assert.match(english.empty, /Add an account and connect \(recommended\)/);
    assert.equal(english.oneAgain, 'a@x (1 needs to sign in again)');
    assert.equal(english.twoAgain, 'a@x +1 (2 need to sign in again)');
    assert.match(english.verify, /service restricted: Google requires account verification before this account can use the Gemini API/);
    assert.match(english.region, /temporarily unavailable: Region not supported/);
    assert.match(english.blocked, /No Google account on the local AI Studio can generate right now: v@x Service restricted: Google requires account verification before this account can use the Gemini API; g@x Temporarily unavailable: Region not supported/);
    assert.doesNotMatch(english.blocked, /请先启用一个可用账户|管理页/);
    assert.match(english.held, /within 1 minute/);
    assert.match(english.held, /will not switch to a direct connection/);
    assert.doesNotMatch(english.held, /fallback_direct|打开 fallback_direct/);
  });

  it('shows the connection page and the usage-card admin hint in the active language', async () => {
    const studioDir = tempDir();
    const previous = process.env.AI_STUDIO_DATA_DIR;
    process.env.AI_STUDIO_DATA_DIR = studioDir;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/auth/login') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'aistudio_admin=test-session; Path=/api; HttpOnly' });
        res.end('{}');
        return;
      }
      const body = {
        '/api/status': { version: 'v0', state: 'RUNNING', running: true, ready: true, accounts: { total: 1, ready: 1 } },
        '/api/accounts': { accounts: [{ id: 'a@example.com', label: 'a@example.com', enabled: true, state: 'ready' }] },
        '/api/cooldowns': { cooldowns: [] },
        '/api/config': { proxy: '', active_proxy: '', service_restart_required: false },
        '/v1/models': { data: [] }
      }[req.url];
      if (!body) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    fs.writeFileSync(path.join(studioDir, 'config.json'), JSON.stringify({
      version: 1, autoUpdate: false, port, apiKey: 'managed-key',
      adminUsername: 'magpie', adminPassword: 'secret',
      backend: { mode: 'user', binaryPath: process.execPath }
    }) + '\n', { mode: 0o600 });
    const auth = {
      type: 'api', key: 'managed-key',
      metadata: { mode: 'studio', managed: true, baseURL: `http://127.0.0.1:${port}/v1`, account: 'a@example.com' }
    };
    try {
      const zhPage = await openLegacyConnect({ prepare: async () => ({ origin: `http://127.0.0.1:${port}` }), deadline: Date.now() + 10000 });
      const zhHtml = await (await fetch(zhPage.url)).text();
      assert.match(zhHtml, /打开账号管理页/);
      assert.match(zhHtml, /连接到 Magpie/);
      assert.doesNotMatch(zhHtml, /Open account management/);
      zhPage.close();

      const enHtml = await withLocale('en', async () => {
        const page = await openLegacyConnect({ prepare: async () => ({ origin: `http://127.0.0.1:${port}` }), deadline: Date.now() + 10000 });
        try { return await (await fetch(page.url)).text(); }
        finally { page.close(); }
      });
      assert.match(enHtml, /Open account management/);
      assert.match(enHtml, /Connect to Magpie/);
      assert.doesNotMatch(enHtml, /打开账号管理页|连接到 Magpie/);

      const plugin = await AIStudioPlugin({});
      const zhCard = await plugin.auth.usage(async () => auth);
      const admin = zhCard.windows.find(window => window.name === '管理页');
      assert.match(admin.display, /登录时选择添加新账号，可从连接页打开已认证的账号管理页/);
      const enCard = await withLocale('en', () => plugin.auth.usage(async () => auth));
      const enAdmin = enCard.windows.find(window => window.name === 'Admin page');
      assert.ok(enAdmin, JSON.stringify(enCard.windows.map(window => window.name)));
      assert.match(enAdmin.display, /choose add a new account/);
      assert.match(enAdmin.display, /already-authenticated account admin page/);
      assert.doesNotMatch(enAdmin.display, /管理页|密码|adminPassword|secret/);
      const connect = plugin.auth.methods[0];
      const zhFlow = await connect.authorize({});
      assert.match(zhFlow.instructions, /打开账号管理页/);
      assert.match(zhFlow.instructions, /连接到 Magpie/);
      zhFlow.callback().catch(() => {});
      await fetch(zhFlow.url + '/cancel', { method: 'POST', headers: { Origin: new URL(zhFlow.url).origin } });
      const enFlow = await withLocale('en', () => connect.authorize({}));
      assert.match(enFlow.instructions, /Open account management/);
      assert.match(enFlow.instructions, /Connect to Magpie/);
      assert.doesNotMatch(enFlow.instructions, /打开账号管理页/);
      enFlow.callback().catch(() => {});
      await fetch(enFlow.url + '/cancel', { method: 'POST', headers: { Origin: new URL(enFlow.url).origin } });
    } finally {
      server.close();
      if (previous === undefined) delete process.env.AI_STUDIO_DATA_DIR;
      else process.env.AI_STUDIO_DATA_DIR = previous;
      fs.rmSync(studioDir, { recursive: true, force: true });
    }
  });
});
