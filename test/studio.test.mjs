import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GeminiWebPlugin, AIStudioPlugin } from '../index.mjs';
import { studioSettings, listStudioModels, orderAccounts, cooldownWindows, accountGroupEmail, poolUsage, accountUsage, dailyUsageWindows, accountQuestion, signInProgress, STUDIO_ID, STUDIO_BASE } from '../lib/studio.mjs';
import { forward, settings, UNREACHABLE_HEADER } from '../lib/backend.mjs';
import { serviceEnv, saveStudioProxy, studioLogin, localStudio, computeFileHash, ensureStudio } from '../lib/studio-native.mjs';
import { STUDIO_VERSION, PINNED_ARCHIVES, CAMOUFOX_VERSION } from './helpers/studio-legacy.mjs';
import { emptyStaticSelects, resolvePrompts, retainAnswered, magpiePassesInputs, apiKeyField, multilineKeyLabel } from './helpers/host-login-contract.mjs';

describe('AI Studio Plugin & Models Unit Tests', () => {
  let mockServer;
  let serverPort;
  let serverURL;
  let serverRequests = [];
  let serverResponses = {};
  let tempStudioDataDir;
  let tempWebDataDir;
  let origStudioDataDir;
  let origWebDataDir;
  let origDockerContainer;

  it('passes backend estimated prices and context tiers to Magpie without pricing unknown models', async () => {
    const flat = { input: 1.5, output: 7.5, cache_read: 0.075 };
    const tiered = { input: 2, output: 12, cache_read: 0.2, tiers: [{ above: 200000, input: 4, output: 18, cache_read: 0.4 }] };
    const items = [
      ['gemini-4-hydrogen', flat], ['gemini-4-hydrogen-search', flat], ['gemini-3.1-pro-preview-search', tiered],
      ['gemini-unknown', undefined], ['gemini-bad-price', { ...flat, input: -1 }], ['gemini-missing-cache', { input: 2, output: 12 }],
      ['gemini-bad-tier', { ...tiered, tiers: [{ above: 200000, input: 4, output: null, cache_read: 0.4 }] }]
    ];
    serverResponses['/v1/models'] = { body: JSON.stringify({ data: items.map(([id, estimated_cost]) => ({ id, estimated_cost, capabilities: { chat_model: true }, supported_generation_methods: ['generateContent'] })) }) };
    try {
      const models = await listStudioModels({ baseURL: serverURL, key: 'test-key' }, studioSettings(), true);
      assert.deepEqual(models['gemini-4-hydrogen'].cost, { preferred: true, input: 1.5, output: 7.5, cache: { read: 0.075, write: 0 } });
      assert.deepEqual(models['gemini-4-hydrogen-search'].cost, models['gemini-4-hydrogen'].cost);
      assert.deepEqual(models['gemini-3.1-pro-preview-search'].cost, { preferred: true, input: 2, output: 12, cache: { read: 0.2, write: 0 }, tiers: [{ above: 200000, input: 4, output: 18, cache_read: 0.4, cache_write: 0 }] });
      for (const [id] of items.slice(3)) assert.deepEqual(models[id].cost, { input: 0, output: 0, cache: { read: 0, write: 0 } }, id);
      for (const input of [{}, { magpie: { capabilities: { modelCost: 1 } } }]) {
        const plugin = await AIStudioPlugin(input, { studio: { baseURL: serverURL } });
        const listed = await plugin.provider.models({ models: {} }, { auth: { type: 'api', key: 'test-key' } });
        assert.deepEqual(listed['gemini-3.1-pro-preview-search'].cost, input.magpie ? models['gemini-3.1-pro-preview-search'].cost : { input: 0, output: 0, cache: { read: 0, write: 0 } });
      }
    } finally { delete serverResponses['/v1/models']; }
  });

  before(async () => {
    origStudioDataDir = process.env.AI_STUDIO_DATA_DIR;
    origWebDataDir = process.env.GEMINI_WEB_DATA_DIR;
    origDockerContainer = process.env.DOCKER_CONTAINER;
    tempStudioDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-studio-data-test-'));
    tempWebDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-web-data-test-'));
    process.env.AI_STUDIO_DATA_DIR = tempStudioDataDir;
    process.env.GEMINI_WEB_DATA_DIR = tempWebDataDir;
    process.env.DOCKER_CONTAINER = '0';
    mockServer = http.createServer((req, res) => {
      let reqBody = '';
      req.on('data', chunk => { reqBody += chunk; });
      req.on('end', () => {
        const url = req.url;
        serverRequests.push({ method: req.method, url, headers: req.headers, body: reqBody });

        const resp = serverResponses[url] || serverResponses[url.split('?')[0]];
        if (resp) {
          if (typeof resp === 'function') {
            resp(req, res, reqBody);
          } else {
            res.writeHead(resp.status || 200, resp.headers || { 'Content-Type': 'application/json' });
            res.end(resp.body || '');
          }
          return;
        }

        // Management API of the stand-in for the managed service (see standInSetup)
        if (url === '/api/auth/login') {
          res.writeHead(200, { 'Set-Cookie': 'aistudio_admin=stand-in; Path=/', 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        if (url === '/api/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            version: STUDIO_VERSION,
            state: 'RUNNING',
            running: true,
            ready: true,
            accounts: { total: 1, ready: 1, busy: 0, cooldown: 0, auth_required: 0 }
          }));
          return;
        }

        if (url === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'gemini-4-argon',
                object: 'model',
                name: 'Gemini 4 Argon',
                supported_generation_methods: ['generateContent', 'countTokens'],
                input_token_limit: 1048576,
                output_token_limit: 32768,
                capabilities: {
                  chat_model: true,
                  thinking_level: true,
                  function_declarations: true,
                  media_resolution: true
                }
              },
              {
                id: 'gemini-2.5-flash-tts',
                object: 'model',
                name: 'Gemini TTS',
                supported_generation_methods: ['generateContent'],
                capabilities: { chat_model: true }
              },
              {
                id: 'gemini-live-model',
                object: 'model',
                supported_generation_methods: ['generateContent'],
                capabilities: { chat_model: true }
              },
              {
                id: 'gemini-nano-banana-pro',
                object: 'model',
                supported_generation_methods: ['generateContent'],
                capabilities: { chat_model: true }
              },
              {
                id: 'gemini-nonthinking',
                object: 'model',
                name: 'Gemini Non-Thinking',
                supported_generation_methods: ['generateContent'],
                input_token_limit: 500000,
                output_token_limit: 4000,
                capabilities: {
                  chat_model: true,
                  thinking: false,
                  thinking_level: false,
                  function_declarations: false
                }
              }
            ]
          }));
          return;
        }

        if (url === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl_test',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK [cite: 1]' }, finish_reason: 'stop' }]
          }));
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', () => {
      serverPort = mockServer.address().port;
      serverURL = `http://127.0.0.1:${serverPort}/v1`;
      resolve();
    }));
  });

  after(async () => {
    if (mockServer) {
      await new Promise(resolve => mockServer.close(resolve));
    }
    if (tempStudioDataDir) fs.rmSync(tempStudioDataDir, { recursive: true, force: true });
    if (tempWebDataDir) fs.rmSync(tempWebDataDir, { recursive: true, force: true });
    if (origStudioDataDir !== undefined) process.env.AI_STUDIO_DATA_DIR = origStudioDataDir;
    else delete process.env.AI_STUDIO_DATA_DIR;
    if (origWebDataDir !== undefined) process.env.GEMINI_WEB_DATA_DIR = origWebDataDir;
    else delete process.env.GEMINI_WEB_DATA_DIR;
    if (origDockerContainer !== undefined) process.env.DOCKER_CONTAINER = origDockerContainer;
    else delete process.env.DOCKER_CONTAINER;
  });

  it('1. exported functions register both providers without overwriting Web', async () => {
    const web = await GeminiWebPlugin();
    const studio = await AIStudioPlugin();
    const cfg = { provider: {} };

    await web.config(cfg);
    assert.ok(cfg.provider['gemini-web']);
    assert.equal(cfg.provider['gemini-web'].name, 'Gemini Web');

    await studio.config(cfg);
    assert.ok(cfg.provider['gemini-web'], 'Web provider must still be present');
    assert.ok(cfg.provider[STUDIO_ID], 'Studio provider must be present');
    assert.equal(cfg.provider[STUDIO_ID].name, 'Google AI Studio');
    assert.equal(cfg.provider[STUDIO_ID].api, STUDIO_BASE);

    const custom = await AIStudioPlugin({}, { studio: { baseURL: 'http://127.0.0.1:2049/v1' } });
    const customCfg = {};
    await custom.config(customCfg);
    assert.equal(customCfg.provider[STUDIO_ID].api, 'http://127.0.0.1:2049/v1', 'studio.baseURL is the provider default');
  });

  it('2. root Web baseURL/limits do not leak into Studio, while studio nested options apply', () => {
    assert.equal(studioSettings().proxy, undefined, 'Unspecified proxy must be undefined');
    assert.equal(studioSettings({ studio: { proxy: '' } }).proxy, '', 'Explicit empty proxy must be empty string');

    const sampleConfig = { port: 2048, apiKey: 'k', adminUsername: 'u', adminPassword: 'p', proxy: 'http://127.0.0.1:9999' };
    const savedEnv = process.env.AI_STUDIO_PROXY;
    try {
      delete process.env.AI_STUDIO_PROXY;
      assert.equal('PROXY' in serviceEnv(tempStudioDataDir, sampleConfig), false, 'Without studio.proxy the service takes the PROXY saved in .env');
      assert.equal('PROXY' in serviceEnv(tempStudioDataDir, sampleConfig, { proxy: '' }), false, 'An empty studio.proxy names none');
      assert.equal(serviceEnv(tempStudioDataDir, sampleConfig, { proxy: 'http://127.0.0.1:1082' }).PROXY, 'http://127.0.0.1:1082');
    } finally {
      if (savedEnv === undefined) delete process.env.AI_STUDIO_PROXY;
      else process.env.AI_STUDIO_PROXY = savedEnv;
    }

    const rootOptions = {
      baseURL: 'http://127.0.0.1:8083/v1',
      contextLimit: 500000,
      outputLimit: 4096,
      stripCitations: true,
      allowTools: false,
      allowImages: true,
      requestTimeoutMs: 120000,
      modelTimeoutMs: 5000
    };

    const studioOpts = studioSettings(rootOptions);
    assert.equal(studioOpts.baseURL, STUDIO_BASE, 'Root baseURL must not leak into Studio');
    assert.equal(studioOpts.explicitContextLimit, null, 'Root contextLimit must not leak into Studio');
    assert.equal(studioOpts.explicitOutputLimit, null, 'Root outputLimit must not leak into Studio');
    assert.equal(studioOpts.stripCitations, false, 'Studio stripCitations must always be false');
    assert.equal(studioOpts.nativeThinking, true, 'Studio nativeThinking must be true');
    assert.equal(studioOpts.allowTools, false, 'allowTools should be inherited');
    assert.equal(studioOpts.allowImages, true, 'allowImages should be inherited');
    assert.equal(studioOpts.requestTimeoutMs, 120000);
    assert.equal(studioOpts.modelTimeoutMs, 5000);

    const withNested = studioSettings({
      ...rootOptions,
      studio: {
        baseURL: 'http://127.0.0.1:2049/v1',
        contextLimit: 600000,
        outputLimit: 16384,
        allowTools: true,
        proxy: 'http://127.0.0.1:1082',
        accountOrder: ['b@example.com', 'a@example.com'],
        modelAccounts: { 'gemini-4-argon': ['b@example.com', 'a@example.com'] }
      }
    });
    assert.equal(withNested.baseURL, 'http://127.0.0.1:2049/v1');
    assert.equal(withNested.explicitContextLimit, 600000);
    assert.equal(withNested.explicitOutputLimit, 16384);
    assert.equal(withNested.allowTools, true);
    assert.equal(withNested.proxy, 'http://127.0.0.1:1082');
    assert.equal(withNested.accountOrder, 'b@example.com,a@example.com');
    assert.equal(withNested.modelAccounts, 'gemini-4-argon:b@example.com|a@example.com');

    // Image input is on for both providers unless turned off, for both providers or for it alone
    assert.equal(studioSettings().allowImages, true);
    assert.equal(studioSettings({ allowImages: false }).allowImages, false);
    assert.equal(studioSettings({ studio: { allowImages: false } }).allowImages, false);
    assert.equal(studioSettings({ allowImages: false, studio: { allowImages: true } }).allowImages, true);
    assert.equal(settings().allowImages, true);
    assert.equal(settings({ allowImages: false }).allowImages, false);

    assert.equal(studioSettings().allowInsecureBaseURL, false, 'Non-local HTTP is off by default');
    assert.equal(studioSettings({ allowInsecureBaseURL: true }).allowInsecureBaseURL, true);
    assert.equal(studioSettings({ studio: { allowInsecureBaseURL: true } }).allowInsecureBaseURL, true);
    assert.equal(
      studioSettings({ allowInsecureBaseURL: true, studio: { allowInsecureBaseURL: false } }).allowInsecureBaseURL,
      false,
      'studio.allowInsecureBaseURL overrides the shared option'
    );
    assert.equal(
      studioSettings({ allowInsecureBaseURL: true, studio: { baseURL: 'http://192.168.1.5:2048' } }).baseURL,
      'http://192.168.1.5:2048/v1'
    );
    assert.throws(() => studioSettings({ studio: { baseURL: 'http://192.168.1.5:2048' } }), /HTTP only allowed/);
    assert.throws(() => studioSettings({ allowInsecureBaseURL: 'yes' }), /allowInsecureBaseURL: must be a boolean/);
    assert.throws(() => studioSettings({ studio: { allowInsecureBaseURL: 'yes' } }), /studio\.allowInsecureBaseURL: must be a boolean/);

    assert.equal(studioSettings().imageModels, true, 'Image models are listed by default');
    assert.equal(studioSettings({ studio: { imageModels: false } }).imageModels, false);
    assert.throws(() => studioSettings({ studio: { imageModels: 'no' } }), /studio\.imageModels: must be a boolean/);
    assert.throws(() => studioSettings({ studio: { accountOrder: 123 } }), /Invalid studio\.accountOrder/);
    assert.throws(() => studioSettings({ studio: { modelAccounts: 'bad' } }), /Invalid studio\.modelAccounts/);

    assert.throws(() => studioSettings({ studio: { stripCitations: true } }), /cannot be stripped/);
    assert.throws(() => studioSettings({ studio: { outputLimit: 10000, contextLimit: 5000 } }), /cannot exceed contextLimit/);
    assert.throws(() => studioSettings({ studio: { unknownKey: true } }), /Unknown studio option/);
  });

  it('3. models allow Argon with correct limits and variants, excludes specialist models', async () => {
    const c = { baseURL: serverURL, key: 'test-key' };
    const opts = studioSettings();
    const models = await listStudioModels(c, opts);

    assert.ok(models['gemini-4-argon']);
    const argon = models['gemini-4-argon'];
    assert.equal(argon.limit.context, 1048576);
    assert.equal(argon.limit.output, 32768);
    assert.deepEqual(argon.variants, { minimal: {}, low: {}, medium: {}, high: {} });
    assert.equal(argon.capabilities.toolcall, true);
    assert.equal(argon.capabilities.reasoning, true);
    assert.equal(argon.capabilities.temperature, true);
    assert.equal(argon.providerID, STUDIO_ID);

    // Specialists must be excluded
    assert.equal(models['gemini-2.5-flash-tts'], undefined);
    assert.equal(models['gemini-live-model'], undefined);
    assert.equal(models['gemini-nano-banana-pro'], undefined);

    // Non-thinking model has no variants and toolcall disabled when function_declarations is false
    assert.ok(models['gemini-nonthinking']);
    const nonthinking = models['gemini-nonthinking'];
    assert.deepEqual(nonthinking.variants, {});
    assert.equal(nonthinking.capabilities.toolcall, false);
    assert.equal(nonthinking.capabilities.reasoning, false);
  });

  it('3b. real v0.2.12 catalog yields the text chat models, Deep Research models, and image models the account can call', async () => {
    // AIStudio2API v0.2.12 /v1/models, captured 2026-10-17; opaque capability_code_* flags removed.
    const catalog = JSON.parse(fs.readFileSync(new URL('./fixtures/studio-catalog-v0.2.12.json', import.meta.url), 'utf8'));
    const c = { baseURL: serverURL, key: 'test-key' };
    const opts = studioSettings();
    const textIds = [
      'gemini-3-flash-preview',
      'gemini-3.1-flash-lite',
      'gemini-3.1-pro-preview',
      'gemini-3.5-flash-lite',
      'gemini-3.6-flash',
      'gemini-3.8-flash',
      'gemini-4-argon',
      'gemini-flash-latest',
      'gemini-flash-lite-latest',
      'gemini-pro-latest'
    ];
    const researchIds = [
      'deep-research-max-preview-04-2026',
      'deep-research-preview-04-2026'
    ];
    const imageIds = [
      'gemini-2.5-flash-image',
      'gemini-3-pro-image',
      'gemini-3.1-flash-image',
      'gemini-3.1-flash-lite-image',
      'gemini-nano-banana-2.1'
    ];

    serverResponses['/v1/models'] = { status: 200, body: JSON.stringify(catalog) };
    try {
      const models = await listStudioModels(c, opts);
      assert.deepEqual(Object.keys(models).sort(), [...textIds, ...researchIds, ...imageIds].sort());
      // Marked chat_model but made for images or non-Deep-Research interactions (aspect_ratio, interactions_api)
      assert.equal(models['gemini-omni-1.1-flash'], undefined);
      assert.equal(models['gemini-omni-flash-preview'], undefined);
      assert.equal(models['antigravity-preview-09-2026'], undefined);
      for (const id of textIds) {
        const model = models[id];
        assert.equal(model.capabilities.toolcall, true, `${model.id} declares function calling`);
        assert.equal(model.capabilities.temperature, true);
        assert.deepEqual(model.variants, { minimal: {}, low: {}, medium: {}, high: {} });
        assert.deepEqual(model.capabilities.output, { text: true, image: false });
        assert.equal(model.capabilities.input.image, true, `${model.id} reads a chat's images by default (media_resolution)`);
        assert.equal(model.capabilities.attachment, true);
        assert.equal(model.api.npm, '@ai-sdk/openai-compatible');
      }
      // Deep Research agents run on /chat/completions via AIStudio2API's interaction route without
      // client tool calls, temperature, or thinking_level variants.
      for (const id of researchIds) {
        const model = models[id];
        assert.equal(model.api.npm, '@ai-sdk/openai-compatible');
        assert.equal(model.api.url, serverURL);
        assert.equal(model.capabilities.toolcall, false);
        assert.equal(model.capabilities.reasoning, true);
        assert.equal(model.capabilities.temperature, false);
        assert.equal(model.capabilities.attachment, false);
        assert.deepEqual(model.capabilities.input, { text: true, image: false });
        assert.deepEqual(model.capabilities.output, { text: true, image: false });
        assert.deepEqual(model.variants, {});
        assert.deepEqual(model.limit, { context: 131072, output: 65536 });
      }
      // An image model draws, on Gemini's API, where Magpie draws with a plugin's Gemini image
      // model, and takes images to edit or draw from without allowImages
      for (const id of imageIds) {
        const model = models[id];
        assert.equal(model.api.npm, '@ai-sdk/google');
        assert.equal(model.api.url, serverURL);
        assert.deepEqual(model.capabilities.output, { text: true, image: true });
        assert.equal(model.capabilities.input.image, true);
        assert.equal(model.capabilities.attachment, true);
        assert.equal(model.capabilities.toolcall, false);
      }
      const banana = models['gemini-3.1-flash-image'];
      assert.equal(banana.name, 'Nano Banana 2');
      assert.equal(banana.limit.context, 65536);
      assert.deepEqual(banana.variants, { minimal: {}, low: {}, medium: {}, high: {} });
      assert.deepEqual(models['gemini-3-pro-image'].variants, {});

      // Turned off, only the text and Deep Research models are listed
      const textOnly = await listStudioModels(c, studioSettings({ studio: { imageModels: false } }));
      assert.deepEqual(Object.keys(textOnly).sort(), [...textIds, ...researchIds].sort());

      // Image input turned off, for both providers or for AI Studio alone: the text models take
      // no images, while an image model still takes them to edit or draw from
      for (const off of [{ allowImages: false }, { studio: { allowImages: false } }]) {
        const noImages = await listStudioModels(c, studioSettings(off));
        for (const id of textIds) {
          assert.equal(noImages[id].capabilities.input.image, false, `${id} with ${JSON.stringify(off)}`);
          assert.equal(noImages[id].capabilities.attachment, false);
        }
        for (const id of imageIds) assert.equal(noImages[id].capabilities.input.image, true);
      }

      // A model no account's subscription covers is listed without channels (or with none)
      const argon = catalog.data.find(m => m.id === 'gemini-4-argon');
      const uncovered = {
        ...catalog,
        data: [
          ...catalog.data,
          { ...argon, id: 'gemini-4-ultra-only', channels: undefined },
          { ...argon, id: 'gemini-4-no-channel', channels: [] }
        ]
      };
      serverResponses['/v1/models'] = { status: 200, body: JSON.stringify(uncovered) };
      const covered = await listStudioModels(c, opts);
      assert.ok(covered['gemini-4-argon']);
      assert.equal(covered['gemini-4-ultra-only'], undefined);
      assert.equal(covered['gemini-4-no-channel'], undefined);

      // A backend that lists no channels at all keeps its models
      const noChannels = { ...catalog, data: catalog.data.map(({ channels, ...m }) => m) };
      serverResponses['/v1/models'] = { status: 200, body: JSON.stringify(noChannels) };
      assert.equal(Object.keys(await listStudioModels(c, opts)).length, 17);
    } finally {
      delete serverResponses['/v1/models'];
    }
  });

  it('lists Nano Banana 3 when the image model is also marked interactions_api', async () => {
    // AIStudio2API v0.4.0 publishes gemini-nano-banana-3 as an image model and, when the AI Studio
    // page lists it (flag 45898955), stamps interactions_api. That cap used to hide it: it is
    // allowed on Deep Research only, and the id matches the nano-banana name filter once
    // image_route is ignored. The id is not special-cased.
    const catalog = JSON.parse(fs.readFileSync(new URL('./fixtures/studio-catalog-v0.2.12.json', import.meta.url), 'utf8'));
    const banana = catalog.data.find(m => m.id === 'gemini-nano-banana-2.1');
    const argon = catalog.data.find(m => m.id === 'gemini-4-argon');
    const nano3 = {
      ...banana,
      id: 'gemini-nano-banana-3',
      name: 'Nano Banana 3',
      description: 'Gemini Nano Banana 3.',
      input_token_limit: 131072,
      output_token_limit: 65536,
      capabilities: {
        ...banana.capabilities,
        interactions_api: true,
        interaction_stream: true,
        interaction_model: true
      }
    };
    const withoutImageRoute = {
      ...nano3,
      id: 'gemini-nano-banana-3-unmarked',
      capabilities: { chat_model: true, interactions_api: true, thinking: true, thinking_level: true }
    };
    const withSpeech = {
      ...nano3,
      id: 'gemini-nano-banana-3-speech',
      capabilities: { ...nano3.capabilities, speech_route: true }
    };
    const textOnInteractions = {
      ...argon,
      id: 'gemini-4-argon-interactions',
      capabilities: { ...argon.capabilities, interactions_api: true, interaction_model: true }
    };
    const c = { baseURL: serverURL, key: 'test-key' };
    serverResponses['/v1/models'] = { status: 200, body: JSON.stringify({
      data: [nano3, banana, argon, withoutImageRoute, withSpeech, textOnInteractions]
    }) };
    try {
      const models = await listStudioModels(c, studioSettings());
      assert.deepEqual(Object.keys(models).sort(), ['gemini-4-argon', 'gemini-nano-banana-2.1', 'gemini-nano-banana-3']);
      const listed = models['gemini-nano-banana-3'];
      assert.equal(listed.name, 'Nano Banana 3');
      assert.equal(listed.api.npm, '@ai-sdk/google');
      assert.equal(listed.api.url, serverURL);
      assert.deepEqual(listed.limit, { context: 131072, output: 65536 });
      assert.deepEqual(listed.capabilities.output, { text: true, image: true });
      assert.equal(listed.capabilities.input.image, true);
      assert.equal(listed.capabilities.attachment, true);
      assert.equal(listed.capabilities.toolcall, false);
      assert.deepEqual(listed.variants, models['gemini-nano-banana-2.1'].variants);
      assert.equal(models['gemini-nano-banana-3-unmarked'], undefined);
      assert.equal(models['gemini-nano-banana-3-speech'], undefined);
      assert.equal(models['gemini-4-argon-interactions'], undefined);

      const textOnly = await listStudioModels(c, studioSettings({ studio: { imageModels: false } }));
      assert.deepEqual(Object.keys(textOnly), ['gemini-4-argon']);
    } finally {
      delete serverResponses['/v1/models'];
    }
  });

  it('uses catalog thinking levels, including v0.3.7 Extra High, and keeps the older fallback', async () => {
    const catalog = JSON.parse(fs.readFileSync(new URL('./fixtures/studio-catalog-v0.2.12.json', import.meta.url), 'utf8'));
    const base = catalog.data.find(m => m.id === 'gemini-4-argon');
    serverResponses['/v1/models'] = { status: 200, body: JSON.stringify({ data: [
      { ...base, id: 'gemini-two-levels', thinking_levels: ['low', 'high'] },
      { ...base, id: 'gemini-no-levels', thinking_levels: [] },
      { ...base, id: 'gemini-extra-high', thinking_levels: ['low', 'high', 'extra_high'] },
      { ...base, id: 'gemini-invalid-levels', thinking_levels: ['high', '__proto__', null, 'high'] },
      base
    ] }) };
    try {
      const models = await listStudioModels({ baseURL: serverURL, key: 'test-key' }, studioSettings());
      assert.deepEqual(models['gemini-two-levels'].variants, { low: {}, high: {} });
      assert.deepEqual(models['gemini-no-levels'].variants, {});
      assert.deepEqual(models['gemini-extra-high'].variants, { low: {}, high: {}, xhigh: {} });
      assert.deepEqual(models['gemini-invalid-levels'].variants, { high: {} });
      assert.deepEqual(models[base.id].variants, { minimal: {}, low: {}, medium: {}, high: {} });
    } finally {
      delete serverResponses['/v1/models'];
    }
  });

  it('Studio defaults to a 30-minute wait and still respects explicit timeouts', () => {
    assert.equal(studioSettings().requestTimeoutMs, 1800000);
    assert.equal(studioSettings({ requestTimeoutMs: 120000 }).requestTimeoutMs, 120000);
    assert.equal(studioSettings({ requestTimeoutMs: 120000, studio: { requestTimeoutMs: 600000 } }).requestTimeoutMs, 600000);
  });

  it('v0.2.13 Build assistant models are excluded without hiding ordinary chat models', async () => {
    const catalog = JSON.parse(fs.readFileSync(new URL('./fixtures/studio-catalog-v0.2.12.json', import.meta.url), 'utf8'));
    const base = catalog.data.find(m => m.id === 'gemini-4-argon');
    // Matches upstream assistantModelEntry: only chat/thinking capabilities survive.
    const assistant = { ...base, id: 'gemini-4-argon-build', channels: ['assistant'],
      capabilities: { assistant_route: true, chat_model: true, thinking: true, thinking_level: true } };
    serverResponses['/v1/models'] = { status: 200, body: JSON.stringify({ data: [base, assistant,
      { ...assistant, id: 'gemini-assistant-alias' },
      { ...base, id: 'gemini-legacy-build', capabilities: { chat_model: true } }
    ] }) };
    try {
      const models = await listStudioModels({ baseURL: serverURL, key: 'test-key' }, studioSettings());
      assert.deepEqual(Object.keys(models), ['gemini-4-argon']);
      assert.equal(models['gemini-4-argon'].capabilities.toolcall, true);
    } finally {
      delete serverResponses['/v1/models'];
    }
  });

  it('4. explicit ceilings override only Studio output limit', async () => {
    const c = { baseURL: serverURL, key: 'test-key' };
    const opts = studioSettings({ studio: { outputLimit: 8192 } });
    const models = await listStudioModels(c, opts);
    assert.equal(models['gemini-4-argon'].limit.output, 8192);
    assert.equal(models['gemini-4-argon'].limit.context, 1048576);
  });

  it('5. model 401 expiry/error and malformed catalog rejected', async () => {
    const c = { baseURL: serverURL, key: 'test-key' };
    const opts = studioSettings();

    serverResponses['/v1/models'] = { status: 401, body: JSON.stringify({ error: 'unauthorized' }) };
    try {
      await listStudioModels(c, opts);
      assert.fail('should throw');
    } catch (err) {
      assert.equal(err.status, 401);
      assert.equal(err.signIn, 'expired');
    }

    serverResponses['/v1/models'] = { status: 500, body: 'Internal Error' };
    try {
      await listStudioModels(c, opts);
      assert.fail('should throw');
    } catch (err) {
      assert.equal(err.status, 500);
      assert.equal(err.signIn, undefined);
    }

    serverResponses['/v1/models'] = { status: 200, body: JSON.stringify({ data: 'not an array' }) };
    await assert.rejects(() => listStudioModels(c, opts), /expected data array/);

    serverResponses['/v1/models'] = { status: 200, body: JSON.stringify({ data: [] }) };
    await assert.rejects(() => listStudioModels(c, opts), /No usable Gemini models found/);

    delete serverResponses['/v1/models'];
  });

  it('6. forwarding preserves literal [cite: 1] and extra_content.google.thought_signature in SSE and JSON', async () => {
    const toolCall = {
      id: 'call_test',
      type: 'function',
      function: { name: 'probe', arguments: '{"test":"[cite: 1]"}' },
      extra_content: { google: { thought_signature: 'sig_fixture' } }
    };

    serverResponses['/v1/chat/completions'] = (req, res) => {
      const body = JSON.parse(serverRequests[serverRequests.length - 1].body);
      if (body.stream) {
        const chunk1 = { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Echo [cite: 1] ', tool_calls: [toolCall] } }] };
        const chunk2 = { id: 'c2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'c_json',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Literal [cite: 1]', tool_calls: [toolCall] }, finish_reason: 'stop' }]
        }));
      }
    };

    const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
    const auth = { type: 'api', key: 'test-key', metadata: { mode: 'studio', baseURL: serverURL } };
    const loader = await plugin.auth.loader(async () => auth);

    // Test SSE
    const reqSSE = {
      model: 'gemini-4-argon',
      stream: true,
      messages: [{ role: 'user', content: 'hello' }]
    };
    const resSSE = await loader.fetch(`${serverURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reqSSE)
    });
    assert.equal(resSSE.status, 200);
    const textSSE = await resSSE.text();
    assert.ok(textSSE.includes('[cite: 1]'), 'Citation marker must be preserved');
    assert.ok(textSSE.includes('sig_fixture'), 'Thought signature must be preserved');

    // Test JSON
    const reqJSON = {
      model: 'gemini-4-argon',
      stream: false,
      messages: [{ role: 'user', content: 'hello' }]
    };
    const resJSON = await loader.fetch(`${serverURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reqJSON)
    });
    assert.equal(resJSON.status, 200);
    const bodyJSON = await resJSON.json();
    assert.equal(bodyJSON.choices[0].message.content, 'Literal [cite: 1]');
    assert.deepEqual(bodyJSON.choices[0].message.tool_calls[0].extra_content, toolCall.extra_content);

    delete serverResponses['/v1/chat/completions'];
  });

  it('a chat\'s images reach the service by default, and are refused once image input is off', async () => {
    serverResponses['/v1/chat/completions'] = { status: 200, body: JSON.stringify({
      id: 'c_img', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'left=red, right=blue' }, finish_reason: 'stop' }]
    }) };
    const auth = { type: 'api', key: 'test-key', metadata: { mode: 'studio', baseURL: serverURL } };
    const chat = {
      model: 'gemini-3.5-flash-lite',
      stream: false,
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'What color is each half?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1n' } }
      ] }]
    };
    const ask = async options => {
      const plugin = await AIStudioPlugin({}, options);
      const loader = await plugin.auth.loader(async () => auth);
      return loader.fetch(`${serverURL}/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chat)
      });
    };
    try {
      let res = await ask({ studio: { baseURL: serverURL } });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).choices[0].message.content, 'left=red, right=blue');
      assert.equal(serverRequests[serverRequests.length - 1].url, '/v1/chat/completions');
      assert.deepEqual(JSON.parse(serverRequests[serverRequests.length - 1].body).messages, chat.messages);

      const sent = serverRequests.length;
      for (const off of [{ allowImages: false, studio: { baseURL: serverURL } }, { studio: { baseURL: serverURL, allowImages: false } }]) {
        res = await ask(off);
        assert.equal(res.status, 400);
        assert.match((await res.json()).error.message, /Image input is turned off/);
      }
      assert.equal(serverRequests.length, sent, 'nothing refused reached the service');
    } finally {
      delete serverResponses['/v1/chat/completions'];
    }
  });

  it('an image model draws on Gemini\'s API at the service\'s /v1beta, its prompt\'s aspect ratio asked as imageConfig', async () => {
    const sse = 'data: {"candidates":[{"content":{"role":"model","parts":[{"inlineData":{"mimeType":"image/png","data":"aW1n"}}]},"finishReason":"STOP","index":0}]}\n\n';
    const streamPath = model => `/v1beta/models/${model}:streamGenerateContent?alt=sse`;
    const unaryPath = '/v1beta/models/gemini-3.1-flash-image:generateContent';
    const image = (id, aspects) => ({
      id, object: 'model', supported_generation_methods: ['generateContent'],
      capabilities: { chat_model: true, image_route: true, aspect_ratio: true },
      ...(aspects ? { capability_options: { image_aspect_ratios: aspects } } : {})
    });
    const catalog = { data: [
      { id: 'gemini-4-argon', object: 'model', supported_generation_methods: ['generateContent'], capabilities: { chat_model: true, function_declarations: true } },
      // As v0.2.17 lists Nano Banana 2's: the usual ten, and four long ones
      image('gemini-3.1-flash-image', ['1:1', '9:16', '16:9', '3:4', '4:3', '3:2', '2:3', '5:4', '4:5', '21:9', '4:1', '1:4', '8:1', '1:8']),
      // One whose entry lists none, which the service takes the usual ten for
      image('gemini-2.5-flash-image')
    ] };
    for (const model of ['gemini-3.1-flash-image', 'gemini-2.5-flash-image', 'gemini-4-argon']) {
      serverResponses[streamPath(model)] = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sse);
      };
    }
    serverResponses[unaryPath] = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"candidates":[]}');
    };
    serverResponses['/v1/models'] = { status: 200, body: JSON.stringify(catalog) };
    const auth = { type: 'api', key: 'test-key', metadata: { mode: 'studio', baseURL: serverURL } };
    const last = () => serverRequests[serverRequests.length - 1];
    // As Magpie asks a plugin's Gemini image model to draw: its prompt, a size's aspect ratio on a
    // line after it, an edit's picture, and images asked for beside text
    const drawing = (prompt, generationConfig = { responseModalities: ['TEXT', 'IMAGE'] }) => ({
      contents: [{ role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType: 'image/png', data: 'cmVm' } }] }],
      generationConfig
    });
    try {
      // Magpie lists the models before it draws with one
      await listStudioModels({ baseURL: serverURL, key: 'test-key' }, studioSettings());
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const loader = await plugin.auth.loader(async () => auth);
      const draw = (body, path = '/models/gemini-3.1-flash-image:streamGenerateContent?alt=sse', method = 'POST', via = loader) =>
        via.fetch(`${serverURL}${path}`, {
          method, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': 'test-key' }, body: body && JSON.stringify(body)
        });
      const askedRatio = () => JSON.parse(last().body).generationConfig.imageConfig?.aspectRatio;

      let res = await draw(drawing('a magpie\n\nAspect ratio: 16:9. Transparent background.'));
      assert.equal(res.status, 200);
      assert.equal(await res.text(), sse);
      assert.equal(last().url, streamPath('gemini-3.1-flash-image'));
      assert.equal(last().headers.authorization, 'Bearer test-key');
      assert.deepEqual(JSON.parse(last().body), drawing('a magpie Transparent background.', {
        responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '16:9' }
      }));

      // A ratio the model takes is asked as it is, the long ones too
      for (const ratio of ['1:4', '1:8', '4:1', '8:1', '21:9']) {
        await draw(drawing(`a magpie\n\nAspect ratio: ${ratio}.`));
        assert.equal(askedRatio(), ratio);
        assert.equal(JSON.parse(last().body).contents[0].parts[0].text, 'a magpie');
      }
      // One it doesn't, as the nearest it does
      await draw(drawing('a magpie\n\nAspect ratio: 2:1.'));
      assert.equal(askedRatio(), '16:9');
      // A model whose entry lists none takes the usual ten
      await draw(drawing('a magpie\n\nAspect ratio: 4:1.'), '/models/gemini-2.5-flash-image:streamGenerateContent?alt=sse');
      assert.equal(last().url, streamPath('gemini-2.5-flash-image'));
      assert.equal(askedRatio(), '21:9');

      // One asked for already, or a prompt without the line, goes on as it came
      const asked = drawing('a magpie\n\nAspect ratio: 16:9.', { imageConfig: { aspectRatio: '1:1' } });
      await draw(asked);
      assert.deepEqual(JSON.parse(last().body), asked);
      await draw(drawing('a magpie'));
      assert.deepEqual(JSON.parse(last().body), drawing('a magpie'));

      res = await draw(drawing('a magpie'), '/models/gemini-3.1-flash-image:generateContent');
      assert.equal(res.status, 200);
      assert.equal(last().url, unaryPath);

      // The service refusing the key, as v0.2.18 says so on Gemini's API, asks for a sign-in again.
      // Google's own 403 is about the account, and goes on as it came, as any other error does.
      const unary = serverResponses[unaryPath];
      const geminiError = (code, status, message, details) => ({ error: { code, message, status, ...(details && { details }) } });
      const invalidKey = geminiError(400, 'INVALID_ARGUMENT', 'API key not valid. Please pass a valid API key.',
        [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }]);
      for (const [status, body] of [
        [400, invalidKey],
        // A streamGenerateContent without alt=sse has it in an array
        [400, [invalidKey]],
        [403, geminiError(403, 'PERMISSION_DENIED', "Method doesn't allow unregistered callers (callers without established identity). Please use API Key or other form of API consumer identity to call this API.")]
      ]) {
        serverResponses[unaryPath] = { status, body: JSON.stringify(body) };
        res = await draw(drawing('a magpie'), '/models/gemini-3.1-flash-image:generateContent');
        assert.equal(res.status, 401);
        assert.equal(res.headers.get('X-Magpie-Sign-In'), 'expired');
      }
      for (const [status, body] of [
        [403, JSON.stringify(geminiError(403, 'PERMISSION_DENIED', 'The caller does not have permission'))],
        [400, JSON.stringify(geminiError(400, 'INVALID_ARGUMENT', 'Unsupported aspect ratio'))],
        [400, 'not json']
      ]) {
        serverResponses[unaryPath] = { status, body };
        res = await draw(drawing('a magpie'), '/models/gemini-3.1-flash-image:generateContent');
        assert.equal(res.status, status);
        assert.equal(res.headers.get('X-Magpie-Sign-In'), null);
        assert.equal(await res.text(), body);
      }
      serverResponses[unaryPath] = unary;

      // Tools go on only as allowTools lets them, as on chat completions
      const withTools = { ...drawing('a magpie'), tools: [{ functionDeclarations: [{ name: 'probe', parameters: { type: 'object' } }] }] };
      await draw(withTools);
      assert.deepEqual(JSON.parse(last().body).tools, withTools.tools);

      const before = serverRequests.length;
      const noTools = await AIStudioPlugin({}, { studio: { baseURL: serverURL, allowTools: false } });
      const noToolsLoader = await noTools.auth.loader(async () => auth);
      res = await draw(withTools, undefined, 'POST', noToolsLoader);
      assert.equal(res.status, 400);
      assert.match((await res.json()).error.message, /Tool calls are turned off/);
      res = await draw(withTools, '/models/gemini-4-argon:generateContent', 'POST', noToolsLoader);
      assert.equal(res.status, 400);

      // A text model is asked on chat completions, where allowImages holds
      res = await draw(drawing('a magpie'), '/models/gemini-4-argon:streamGenerateContent?alt=sse');
      assert.equal(res.status, 400);
      assert.match((await res.json()).error.message, /gemini-4-argon isn't one of AI Studio's image models/);
      res = await draw(drawing('a magpie'), '/models/gemini-unknown:generateContent');
      assert.equal(res.status, 400);

      assert.equal((await draw(undefined, '/models/gemini-3.1-flash-image:streamGenerateContent?alt=sse', 'GET')).status, 400);
      assert.equal((await draw(drawing('a magpie'), '/models/gemini-3.1-flash-image:streamGenerateContent?key=leak')).status, 400);
      assert.equal((await draw(drawing('a magpie'), '/models/gemini-3.1-flash-image:countTokens')).status, 404);
      // No images API: Magpie draws with these models on Gemini's API only
      assert.equal((await draw({ prompt: 'a magpie' }, '/images/generations')).status, 404);

      // Turned off, as for Gemini Web, there is no Gemini API
      const off = await AIStudioPlugin({}, { studio: { baseURL: serverURL, imageModels: false } });
      const offLoader = await off.auth.loader(async () => auth);
      assert.equal((await draw(drawing('a magpie'), '/models/gemini-3.1-flash-image:generateContent', 'POST', offLoader)).status, 404);
      const web = await forward(`${serverURL}/models/gemini-3.1-flash-image:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(drawing('a magpie'))
      }, async () => ({ type: 'api', key: 'test-key', metadata: { baseURL: serverURL } }), settings({ baseURL: serverURL }));
      assert.equal(web.status, 404);
      assert.deepEqual(serverRequests.slice(before).filter(r => r.url.startsWith('/v1beta/')), [], 'nothing refused reached the service');

      // A list grown old that can't be had again: the last one still holds, for the ratios a model
      // takes and for which models draw
      serverResponses['/v1/models'] = { status: 503, body: 'restarting' };
      const now = Date.now;
      Date.now = () => now() + 11 * 60 * 1000;
      try {
        const listed = serverRequests.filter(r => r.url === '/v1/models').length;
        res = await draw(drawing('a magpie\n\nAspect ratio: 1:4.'));
        assert.equal(res.status, 200);
        assert.equal(askedRatio(), '1:4');
        assert.equal(serverRequests.filter(r => r.url === '/v1/models').length, listed + 1, 'the old list was asked for again');
        const sent = serverRequests.length;
        res = await draw(drawing('a magpie'), '/models/gemini-4-argon:streamGenerateContent?alt=sse');
        assert.equal(res.status, 400);
        assert.match((await res.json()).error.message, /gemini-4-argon isn't one of AI Studio's image models/);
        assert.deepEqual(serverRequests.slice(sent).filter(r => r.url.startsWith('/v1beta/')), []);
      } finally {
        Date.now = now;
      }

      // With no list at all, what a model is isn't known: nothing goes on to the service
      const unlisted = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const unlistedLoader = await unlisted.auth.loader(async () => ({ ...auth, key: 'unlisted-key' }));
      const sent = serverRequests.length;
      res = await draw(drawing('a magpie\n\nAspect ratio: 1:4.'), undefined, 'POST', unlistedLoader);
      assert.equal(res.status, 503);
      assert.match((await res.json()).error.message, /Can't tell whether gemini-3\.1-flash-image is one of AI Studio's image models: .*HTTP 503/);
      serverResponses['/v1/models'] = { status: 401, body: 'bad key' };
      res = await draw(drawing('a magpie'), undefined, 'POST', unlistedLoader);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('X-Magpie-Sign-In'), 'expired');
      assert.deepEqual(serverRequests.slice(sent).filter(r => r.url.startsWith('/v1beta/')), []);

      // An unreachable service is answered as one, for a managed one to be started again
      const closed = http.createServer();
      await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
      const goneURL = `http://127.0.0.1:${closed.address().port}/v1`;
      await new Promise(resolve => closed.close(resolve));
      const gone = await AIStudioPlugin({}, { studio: { baseURL: goneURL } });
      const goneLoader = await gone.auth.loader(async () => ({ ...auth, metadata: { mode: 'studio', baseURL: goneURL } }));
      res = await goneLoader.fetch(`${goneURL}/models/gemini-3.1-flash-image:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(drawing('a magpie'))
      });
      assert.equal(res.status, 502);
      assert.equal(res.headers.get(UNREACHABLE_HEADER), 'unreachable');
    } finally {
      for (const model of ['gemini-3.1-flash-image', 'gemini-2.5-flash-image', 'gemini-4-argon']) delete serverResponses[streamPath(model)];
      delete serverResponses[unaryPath];
      delete serverResponses['/v1/models'];
    }
  });

  it('stream interruption errors pass through without a successful finish or retry', async () => {
    const stream = 'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n' +
      'data: {"error":{"message":"upstream stream interrupted","type":"server_error"}}\n\n';
    let requests = 0;
    serverResponses['/v1/chat/completions'] = (_req, res) => {
      requests++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(stream);
    };
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const loader = await plugin.auth.loader(async () => ({ type: 'api', key: 'test-key', metadata: { mode: 'studio', baseURL: serverURL } }));
      const res = await loader.fetch(`${serverURL}/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-argon', stream: true, messages: [{ role: 'user', content: 'test' }] })
      });
      assert.equal(await res.text(), stream);
      assert.equal(requests, 1);
    } finally {
      delete serverResponses['/v1/chat/completions'];
    }
  });

  it('Deep Research streaming forwards reasoning_content, content, [DONE], client tools/temperature, and async task errors', async () => {
    let lastBody = null;
    let mode = 'success';
    const okStream = [
      'data: {"id":"chatcmpl_dr1","object":"chat.completion.chunk","model":"deep-research-preview-04-2026","choices":[{"index":0,"delta":{"role":"assistant","content":"","reasoning_content":"Planning search queries..."},"finish_reason":null}]}',
      'data: {"id":"chatcmpl_dr1","object":"chat.completion.chunk","model":"deep-research-preview-04-2026","choices":[{"index":0,"delta":{"content":"# Research Report\\nFindings [cite: 1]."},"finish_reason":null}]}',
      'data: {"id":"chatcmpl_dr1","object":"chat.completion.chunk","model":"deep-research-preview-04-2026","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: [DONE]'
    ].join('\n\n') + '\n\n';
    const errStream = [
      'data: {"id":"chatcmpl_dr2","object":"chat.completion.chunk","model":"deep-research-preview-04-2026","choices":[{"index":0,"delta":{"role":"assistant","content":"","reasoning_content":"Starting interaction..."},"finish_reason":null}]}',
      'data: {"error":{"message":"Interaction failed: upstream research task aborted","type":"server_error","code":null}}'
    ].join('\n\n') + '\n\n';

    serverResponses['/v1/chat/completions'] = (_req, res, bodyStr) => {
      lastBody = JSON.parse(bodyStr);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(mode === 'success' ? okStream : errStream);
    };

    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const loader = await plugin.auth.loader(async () => ({ type: 'api', key: 'test-key', metadata: { mode: 'studio', baseURL: serverURL } }));

      // 1. Streaming reasoning_content + content + [DONE] with client tools & temperature present
      const reqPayload = {
        model: 'deep-research-preview-04-2026',
        stream: true,
        temperature: 0.7,
        tools: [{ type: 'function', function: { name: 'local_tool', parameters: { type: 'object' } } }],
        messages: [{ role: 'user', content: 'Research quantum error correction' }]
      };
      const resOk = await loader.fetch(`${serverURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqPayload)
      });
      assert.equal(resOk.status, 200);
      const textOk = await resOk.text();
      assert.equal(textOk, okStream);
      assert.equal(lastBody.model, 'deep-research-preview-04-2026');
      assert.equal(lastBody.stream, true);
      assert.equal(lastBody.temperature, 0.7);
      assert.equal(lastBody.tools.length, 1);

      const events = textOk.trim().split('\n\n').map(line => line.slice(6));
      assert.equal(events[events.length - 1], '[DONE]');
      const chunks = events.slice(0, -1).map(JSON.parse);
      assert.equal(chunks[0].choices[0].delta.reasoning_content, 'Planning search queries...');
      assert.equal(chunks[1].choices[0].delta.content, '# Research Report\nFindings [cite: 1].');
      assert.equal(chunks[2].choices[0].finish_reason, 'stop');

      // 2. Async interaction failure / stream interruption passes through without [DONE]
      mode = 'error';
      const resErr = await loader.fetch(`${serverURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deep-research-preview-04-2026', stream: true, messages: [{ role: 'user', content: 'fail' }] })
      });
      assert.equal(resErr.status, 200);
      const textErr = await resErr.text();
      assert.equal(textErr, errStream);
      assert.ok(!textErr.includes('[DONE]'));
    } finally {
      delete serverResponses['/v1/chat/completions'];
    }
  });

  it('7. medium reasoning does not fetch thinking twins or rewrite model ID', async () => {
    let receivedModel = null;
    serverResponses['/v1/chat/completions'] = (req, res, bodyStr) => {
      const parsed = JSON.parse(bodyStr);
      receivedModel = parsed.model;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp1', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
    };

    const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
    const auth = { type: 'api', key: 'test-key', metadata: { mode: 'studio', baseURL: serverURL } };
    const loader = await plugin.auth.loader(async () => auth);

    await loader.fetch(`${serverURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-argon',
        reasoning_effort: 'medium',
        messages: [{ role: 'user', content: 'test' }]
      })
    });

    assert.equal(receivedModel, 'gemini-4-argon', 'Model name must not be rewritten to thinking twin');
    delete serverResponses['/v1/chat/completions'];
  });

  it('8. AbortSignal aborts stalled request and subsequent independent call succeeds', async () => {
    let unblockStall;
    const stallPromise = new Promise(resolve => { unblockStall = resolve; });
    serverResponses['/v1/chat/completions'] = async (req, res) => {
      await stallPromise;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'late' } }] }));
    };

    const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
    const auth = { type: 'api', key: 'test-key', metadata: { mode: 'studio', baseURL: serverURL } };
    const loader = await plugin.auth.loader(async () => auth);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);

    await assert.rejects(async () => {
      await loader.fetch(`${serverURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-argon', messages: [{ role: 'user', content: 'stall' }] }),
        signal: controller.signal
      });
    });

    unblockStall();

    serverResponses['/v1/chat/completions'] = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'fast' } }] }));
    };

    const nextRes = await loader.fetch(`${serverURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-argon', messages: [{ role: 'user', content: 'next' }] })
    });
    assert.equal(nextRes.status, 200);
    const json = await nextRes.json();
    assert.equal(json.choices[0].message.content, 'fast');

    delete serverResponses['/v1/chat/completions'];
  });

  // standInSetup makes the data dir hold a managed setup whose service is the mock server, so a
  // managed sign-in finds it up and nothing is downloaded or started. It returns a cleanup.
  function standInSetup(apiKey) {
    const configPath = path.join(tempStudioDataDir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      version: 1, port: serverPort, apiKey, adminUsername: 'magpie', adminPassword: 'stand-in-pw', proxy: ''
    }) + '\n', { mode: 0o600 });
    const bin = path.join(tempStudioDataDir, 'package', process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api');
    fs.mkdirSync(path.dirname(bin), { recursive: true, mode: 0o700 });
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(tempStudioDataDir, 'install-manifest.json'), JSON.stringify({
      version: STUDIO_VERSION.slice(1),
      platform: process.platform,
      arch: process.arch,
      archiveSha256: PINNED_ARCHIVES[`${process.platform}-${process.arch}`].sha256,
      binarySha256: computeFileHash(bin)
    }) + '\n', { mode: 0o600 });
    return {
      setKey(key) {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        fs.writeFileSync(configPath, JSON.stringify({ ...config, apiKey: key }) + '\n', { mode: 0o600 });
      },
      remove() {
        const pkg = path.join(tempStudioDataDir, 'package');
        if (fs.existsSync(pkg)) fs.chmodSync(pkg, 0o755);
        for (const name of ['config.json', 'install-manifest.json', '.env', 'package', 'auth']) {
          fs.rmSync(path.join(tempStudioDataDir, name), { recursive: true, force: true });
        }
      }
    };
  }

  it('9. managed auth mismatched key/URL refuses, external does not start managed', async () => {
    const setup = standInSetup('managed-key');
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });

      // Managed auth with mismatched key: the service is up, and its key is another
      const badManagedAuth = {
        type: 'api',
        key: 'wrong-key',
        metadata: { mode: 'studio', managed: true, baseURL: serverURL }
      };
      await assert.rejects(plugin.auth.loader(async () => badManagedAuth), err => err.signIn === 'expired');

      // Managed auth that matches the local setup loads
      const managedAuth = {
        type: 'api',
        key: 'managed-key',
        metadata: { mode: 'studio', managed: true, baseURL: serverURL }
      };
      const loader = await plugin.auth.loader(async () => managedAuth);
      assert.equal(loader.apiKey, 'managed-key');
      assert.equal(loader.baseURL, serverURL);

      // The local key changes under a loaded sign-in: requests answer 401 with the expired
      // sign-in marker instead of throwing
      setup.setKey('rotated-key');
      const res = await loader.fetch(`${serverURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-argon', messages: [{ role: 'user', content: 'hi' }] })
      });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('x-magpie-sign-in'), 'expired');

      // External auth does not enforce localStudio matching
      const externalAuth = {
        type: 'api',
        key: 'ext-key',
        metadata: { mode: 'studio', managed: false, baseURL: serverURL }
      };
      const extLoader = await plugin.auth.loader(async () => externalAuth);
      assert.equal(extLoader.baseURL, serverURL);
      assert.equal(extLoader.apiKey, 'ext-key');
    } finally {
      setup.remove();
    }
  });

  it('9b. a managed sign-in whose install went missing is not marked expired before the service is back', async () => {
    const setup = standInSetup('managed-key');
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const managedAuth = {
        type: 'api',
        key: 'managed-key',
        metadata: { mode: 'studio', managed: true, baseURL: serverURL }
      };
      const loader = await plugin.auth.loader(async () => managedAuth);

      // The binary disappears (as mid-reinstall) while the service still answers: the request
      // goes through instead of reporting an expired sign-in
      fs.chmodSync(path.join(tempStudioDataDir, 'package'), 0o755);
      fs.rmSync(path.join(tempStudioDataDir, 'package'), { recursive: true, force: true });
      const res = await loader.fetch(`${serverURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-argon', messages: [{ role: 'user', content: 'hi' }] })
      });
      assert.equal(res.status, 200);

      const usage = await plugin.auth.usage(async () => managedAuth);
      assert.equal(usage.signIn, 'kept', 'a missing install is not a stale sign-in');
    } finally {
      setup.remove();
    }
  });

  it('a model refresh with every account disabled does not start or fail', { timeout: 5000 }, async () => {
    const setup = standInSetup('managed-key');
    const refusal = '请先启用一个可用账户';
    const json = { 'Content-Type': 'application/json' };
    const disabledAccounts = { total: 2, ready: 0, busy: 0, cooldown: 0, auth_required: 0 };
    let phase = 'disabled';
    try {
      serverResponses['/api/status'] = (req, res) => {
        const running = phase === 'running';
        const accounts = phase === 'disabled'
          ? disabledAccounts
          : { total: 2, ready: 1, busy: 0, cooldown: 0, auth_required: 0 };
        res.writeHead(200, json);
        res.end(JSON.stringify({
          version: STUDIO_VERSION, state: running ? 'RUNNING' : 'STOPPED', running, ready: running, accounts
        }));
      };
      serverResponses['/api/control/start'] = (req, res) => {
        phase = 'running';
        res.writeHead(200, json);
        res.end('{}');
      };
      serverResponses['/v1/models'] = (req, res) => {
        if (phase !== 'running') {
          res.writeHead(503, json);
          res.end(JSON.stringify({ error: { message: refusal } }));
          return;
        }
        res.writeHead(200, json);
        res.end(JSON.stringify({
          object: 'list',
          data: [{
            id: 'gemini-4-argon',
            name: 'Gemini 4 Argon',
            supported_generation_methods: ['generateContent'],
            capabilities: { chat_model: true, function_declarations: true }
          }]
        }));
      };

      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const managedAuth = {
        type: 'api',
        key: 'managed-key',
        metadata: { mode: 'studio', managed: true, baseURL: serverURL }
      };
      const existing = { 'gemini-4-argon': { id: 'gemini-4-argon', name: 'kept' } };
      const from = serverRequests.length;
      const started = Date.now();
      const listed = await plugin.provider.models({ models: existing }, { auth: managedAuth });
      const during = serverRequests.slice(from);
      assert.ok(Date.now() - started < 2000, 'the refresh must not wait out generation startup');
      assert.equal(listed[Symbol.for('magpie.fellBack')], true);
      assert.equal(listed['gemini-4-argon'].name, 'kept');
      assert.equal(during.some(r => r.url === '/api/control/start'), false);
      assert.equal(during.some(r => r.url === '/v1/models'), false, 'a stopped backend is not asked for models');

      phase = 'enabled';
      const recoveredFrom = serverRequests.length;
      const recovered = await plugin.provider.models({ models: existing }, { auth: managedAuth });
      const recovery = serverRequests.slice(recoveredFrom);
      assert.equal(recovery.filter(r => r.method === 'POST' && r.url === '/api/control/start').length, 1);
      assert.equal(recovered[Symbol.for('magpie.fellBack')], undefined);
      assert.equal(recovered['gemini-4-argon'].name, 'Gemini 4 Argon');
    } finally {
      delete serverResponses['/api/status'];
      delete serverResponses['/api/control/start'];
      delete serverResponses['/v1/models'];
      setup.remove();
    }
  });

  it('a signed-in restricted or region-blocked account is explained instead of asking to enable it', async () => {
    const setup = standInSetup('managed-key');
    const verifyMessage = 'Google 要求先验证该账户才能继续使用 Gemini API，在官网完成账户验证，官网跳转 https://aistudio.google.com/verify-account';
    const blocked = [
      { id: 'verify@example.com', label: 'verify@example.com', enabled: true, state: 'restricted', verification_required: true, message: verifyMessage },
      { id: 'region@example.com', label: 'region@example.com', enabled: true, state: 'unavailable', message: 'Region not supported.' }
    ];
    const logged = [];
    const origError = console.error;
    console.error = (...args) => { logged.push(args.map(part => String(part)).join(' ')); };
    try {
      serverResponses['/api/status'] = (req, res) => {
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({
          version: STUDIO_VERSION, state: 'STOPPED', running: false, ready: false,
          accounts: { total: 2, ready: 0, busy: 0, cooldown: 0, auth_required: 0 }
        }));
      };
      serverResponses['/api/accounts'] = (req, res) => {
        if (req.method === 'POST') {
          res.writeHead(202, jsonHeaders);
          res.end(JSON.stringify({ task: { id: 't-blocked', kind: 'login', state: 'running', items: [{ label: 'verify@example.com', state: 'running' }] } }));
          return;
        }
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({ accounts: blocked }));
      };
      serverResponses['/api/accounts/tasks'] = {
        status: 200, headers: jsonHeaders,
        body: JSON.stringify({ tasks: [{ id: 't-blocked', kind: 'login', state: 'done', items: [{ label: 'verify@example.com', state: 'done' }] }] })
      };
      serverResponses['/api/accounts/tasks/t-blocked'] = { status: 204 };
      serverResponses['/api/control/start'] = (req, res) => {
        res.writeHead(400, jsonHeaders);
        res.end(JSON.stringify({ error: { message: '请先启用一个可用账户' } }));
      };

      const from = serverRequests.length;
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const managedAuth = {
        type: 'api',
        key: 'managed-key',
        metadata: { mode: 'studio', managed: true, baseURL: serverURL }
      };
      const kept = { 'gemini-4-argon': { id: 'gemini-4-argon', name: 'kept' } };
      await assert.rejects(plugin.provider.models({ models: kept }, { auth: managedAuth }), err => {
        assert.match(err.message, /verify@example.com/);
        assert.match(err.message, /验证/);
        assert.match(err.message, /Region not supported/);
        assert.doesNotMatch(err.message, /请先启用一个可用账户/);
        return true;
      });
      await assert.rejects(plugin.auth.loader(async () => managedAuth), /Region not supported/);

      const oneClick = plugin.auth.methods[1];
      const pending = await oneClick.authorize();
      const signedIn = await pending.callback();
      assert.equal(signedIn.type, 'success');
      assert.equal(signedIn.metadata.account, 'verify@example.com');
      await new Promise(resolve => setTimeout(resolve, 50));
      const lines = logged.join('\n');
      assert.match(lines, /could not start the local AI Studio service:.*Region not supported/s);
      assert.match(lines, /generation did not start after sign-in:.*验证/s);
      assert.doesNotMatch(lines, /请先启用一个可用账户/);
      assert.equal(serverRequests.slice(from).some(request => request.method === 'POST' && request.url === '/api/control/start'), false);
    } finally {
      console.error = origError;
      delete serverResponses['/api/status'];
      delete serverResponses['/api/accounts'];
      delete serverResponses['/api/accounts/tasks'];
      delete serverResponses['/api/accounts/tasks/t-blocked'];
      delete serverResponses['/api/control/start'];
      setup.remove();
    }
  });

  const jsonHeaders = { 'Content-Type': 'application/json' };
  // fakeCamoufox puts where the service would have downloaded Camoufox an executable of its name
  // (and the version the service pins in its application.ini)
  const fakeCamoufox = () => {
    const exe = { win32: 'camoufox.exe', linux: 'camoufox-bin', darwin: path.join('Camoufox.app', 'Contents', 'MacOS', 'camoufox') }[process.platform];
    const file = path.join(tempStudioDataDir, 'runtime', 'camoufox', exe);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    fs.writeFileSync(path.join(path.dirname(file), 'application.ini'), `[App]\nVersion=${CAMOUFOX_VERSION}\n`);
  };

  it('9c. one-click sign-in reports a failed login, and returns once the account is saved', async () => {
    const setup = standInSetup('managed-key');
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const oneClick = plugin.auth.methods[1];
      assert.equal(oneClick.label, 'Open the Google sign-in window');
      assert.match(oneClick.labels.zh, /直接打开/);

      serverResponses['/api/accounts'] = (req, res) => {
        if (req.method === 'POST') {
          res.writeHead(202, jsonHeaders);
          res.end(JSON.stringify({ task: { id: 't-fail', kind: 'login', state: 'running', items: [{ label: '', state: 'running' }] } }));
          return;
        }
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({ accounts: [] }));
      };
      serverResponses['/api/accounts/tasks'] = {
        status: 200,
        headers: jsonHeaders,
        body: JSON.stringify({ tasks: [{ id: 't-fail', kind: 'login', state: 'failed', items: [{ label: '', state: 'failed', error: 'login window closed' }] }] })
      };
      serverResponses['/api/accounts/tasks/t-fail'] = { status: 204 };
      // Before an account is signed in, only the sign-in can show the proxy the login window goes through
      serverResponses['/api/config'] = { status: 200, headers: jsonHeaders, body: JSON.stringify({ proxy: '', active_proxy: 'http://127.0.0.1:9393', service_restart_required: false }) };
      // Camoufox not downloaded yet: the sign-in opens a page that shows how that goes
      const failing = await oneClick.authorize();
      assert.match(failing.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/);
      assert.match(failing.instructions, /^下载和登录的进度显示在刚打开的浏览器页面里[^\n]*\n第一次登录要先下载登录用的浏览器 Camoufox/, 'a running service needs no setup line');
      assert.match(failing.instructions, /每个账号一张卡片/);
      assert.match(failing.instructions, /\n本地服务的代理出口：http:\/\/127\.0\.0\.1:9393（自动检测：系统代理设置）$/);
      assert.match(await (await fetch(failing.url)).text(), /<title>Google AI Studio 登录进度<\/title>/);
      const failed = await failing.callback();
      assert.equal(failed.type, 'failed');
      assert.match(failed.error, /login window closed[^]*本地服务的代理出口：http:\/\/127\.0\.0\.1:9393/);
      assert.ok(serverRequests.some(r => r.method === 'DELETE' && r.url === '/api/accounts/tasks/t-fail'));
      const shown = await (await fetch(`${failing.url}/status`)).json();
      assert.deepEqual(shown.steps.map(s => s.state), ['done', 'failed', 'pending'], 'it failed while Camoufox was missing');
      assert.equal(shown.error, failed.error);
      delete serverResponses['/api/config'];

      // With Camoufox there, a running service has nothing to wait for: no page
      fakeCamoufox();

      // Saved while generation is still launching: the sign-in doesn't wait for it
      let launching = true;
      serverResponses['/api/status'] = (req, res) => {
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify(launching
          ? { version: STUDIO_VERSION, state: 'LAUNCHING', running: false, ready: false, accounts: { total: 1, ready: 0, busy: 0, cooldown: 0, auth_required: 0 } }
          : { version: STUDIO_VERSION, state: 'RUNNING', running: true, ready: true, accounts: { total: 1, ready: 1, busy: 0, cooldown: 0, auth_required: 0 } }));
      };
      serverResponses['/api/accounts'] = (req, res) => {
        if (req.method === 'POST') {
          res.writeHead(202, jsonHeaders);
          res.end(JSON.stringify({ task: { id: 't-ok', kind: 'login', state: 'running', items: [{ label: '', state: 'running' }] } }));
          return;
        }
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({ accounts: [{ id: 'user@example.com', label: 'user@example.com', enabled: true, state: 'ready' }] }));
      };
      serverResponses['/api/accounts/tasks'] = {
        status: 200,
        headers: jsonHeaders,
        body: JSON.stringify({ tasks: [{ id: 't-ok', kind: 'login', state: 'done', items: [{ label: 'user@example.com', state: 'done' }] }] })
      };
      serverResponses['/api/accounts/tasks/t-ok'] = { status: 204 };
      const pending = await oneClick.authorize();
      assert.equal(pending.url, '');
      assert.match(pending.instructions, /^第一次登录要先下载登录用的浏览器 Camoufox/);
      const result = await Promise.race([pending.callback(), new Promise(r => setTimeout(() => r('waited'), 2000))]);
      assert.notEqual(result, 'waited', 'the sign-in must not wait for generation to launch');
      assert.equal(result.type, 'success');
      assert.equal(result.key, 'managed-key');
      // Each Google account is a sign-in of its own, named by its email
      assert.deepEqual(result.metadata, { mode: 'studio', managed: true, baseURL: serverURL, account: 'user@example.com', email: 'user@example.com' });
      assert.ok(serverRequests.some(r => r.method === 'DELETE' && r.url === '/api/accounts/tasks/t-ok'));

      // Let the start the sign-in left running see generation come up
      launching = false;
      await new Promise(r => setTimeout(r, 400));
    } finally {
      delete serverResponses['/api/accounts'];
      delete serverResponses['/api/accounts/tasks'];
      delete serverResponses['/api/accounts/tasks/t-fail'];
      delete serverResponses['/api/accounts/tasks/t-ok'];
      delete serverResponses['/api/status'];
      delete serverResponses['/api/config'];
      fs.rmSync(path.join(tempStudioDataDir, 'runtime'), { recursive: true, force: true });
      setup.remove();
    }
  });

  const POOL = [
    { id: 'a@example.com', label: 'a@example.com', enabled: true, state: 'ready', models: ['gemini-4-argon', 'gemini-3-flash'] },
    { id: 'b@example.com', label: 'b@example.com', enabled: true, state: 'auth_required', message: 'refresh token revoked' },
    { id: 'c@example.com', label: 'c@example.com', enabled: false, state: 'disabled' }
  ];
  const accountsResponse = accounts => ({ status: 200, headers: jsonHeaders, body: JSON.stringify({ accounts }) });

  const signInFor = account => ({ type: 'success', key: 'managed-key', metadata: { mode: 'studio', managed: true, baseURL: serverURL, account, email: account } });

  it('automatically connects exactly the accounts from the upstream sign-in task', async () => {
    const setup = standInSetup('managed-key');
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const google = plugin.auth.methods[0];
      serverResponses['/api/accounts'] = accountsResponse([]);
      serverResponses['/api/accounts/tasks'] = { status: 200, headers: jsonHeaders, body: JSON.stringify({ tasks: [], magpie_signin: 1 }) };
      const pending = await google.authorize({});
      assert.match(pending.instructions, /Chrome 导入或粘贴 Cookie/);
      const callback = pending.callback();
      const post = (path, body = {}) => fetch(`${pending.url}${path}`, {
        method: 'POST', redirect: 'manual', headers: { Origin: new URL(pending.url).origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      let status;
      for (let i = 0; i < 40; i++) {
        status = await (await fetch(`${pending.url}/status`)).json();
        if (status.ready) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(status.ready, true);
      const manage = await post('/manage');
      assert.equal(manage.status, 200);
      const destination = new URL((await manage.json()).url);
      assert.equal(destination.origin, new URL(pending.url).origin);
      assert.equal(destination.pathname, '/');
      assert.equal(destination.searchParams.get('tab'), 'accounts');
      assert.notEqual(destination.origin, new URL(serverURL).origin);
      const fragment = new URLSearchParams(destination.hash.slice(1));
      assert.equal(fragment.get('callback'), pending.url + '/finish');
      const client = fragment.get('magpie');
      assert.match(manage.headers.get('set-cookie'), /HttpOnly/);
      // A fully completed task connects all accounts selected in the upstream import page.
      serverResponses['/api/accounts'] = accountsResponse([POOL[0], { ...POOL[1], state: 'ready' }]);
      serverResponses['/api/accounts/tasks'] = { status: 200, headers: jsonHeaders, body: JSON.stringify({ tasks: [
        { id: 'import', client_id: client, state: 'done', items: [POOL[0], POOL[1]].map(a => ({ account_id: a.id, state: 'done' })) }
      ] }) };
      const signed = await callback;
      assert.deepEqual(signed, { type: 'success', key: 'managed-key', metadata: {
        mode: 'studio', managed: true, baseURL: serverURL, accounts: [POOL[0].id, POOL[1].id], email: accountGroupEmail([POOL[0], POOL[1]])
      } });
      assert.equal((await (await fetch(`${pending.url}/status`)).json()).done, true);
      const ready = await google.authorize({ account: POOL[0].id });
      assert.equal(ready.url, '');
      assert.deepEqual(await ready.callback(), signInFor(POOL[0].id));
      await new Promise(resolve => setTimeout(resolve, 100));
    } finally {
      delete serverResponses['/api/accounts/tasks'];
      delete serverResponses['/api/accounts'];
      setup.remove();
    }
  });

  for (const custom of [false, true]) it(`connects an official backend through ${custom ? 'the advanced path option' : 'normal Google login'} and retains account cards`, async () => {
    const setup = standInSetup('managed-key');
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-user-signin-'));
    const binary = path.join(userDir, process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api');
    fs.writeFileSync(binary, 'user-owned backend', { mode: 0o755 });
    const configPath = path.join(tempStudioDataDir, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (custom) fs.writeFileSync(configPath, JSON.stringify({ ...config, backend: { mode: 'user', binaryPath: binary } }));
    serverResponses['/api/status'] = { status: 200, headers: jsonHeaders, body: JSON.stringify({
      version: 'v99.0.0', state: 'RUNNING', running: true, ready: true, accounts: { total: 1, ready: 1 }
    }) };
    serverResponses['/api/accounts'] = accountsResponse([POOL[0]]);
    serverResponses['/api/accounts/tasks'] = { status: 200, headers: jsonHeaders, body: JSON.stringify({ tasks: [] }) };
    try {
      const plugin = await AIStudioPlugin({});
      const method = custom ? plugin.auth.methods.find(m => m.label === 'Choose an AIStudio2API program path (advanced)') : plugin.auth.methods[0];
      if (custom) {
        assert.equal(method.prompts[0].validate(binary), undefined);
        assert.match(method.prompts[0].validate(''), /executable/);
      } else {
        assert.equal(method.prompts.some(p => p.key === 'binaryPath'), false);
      }
      const login = await method.authorize(custom ? { binaryPath: binary } : {});
      assert.match(login.instructions, /返回连接页，选择账号并点「连接到 Magpie」/);
      const pending = login.callback();
      let ready = false;
      for (let i = 0; i < 40; i++) {
        if ((await (await fetch(login.url + '/status')).json()).ready) { ready = true; break; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(ready);
      const { url } = await (await fetch(login.url + '/manage', {
        method: 'POST', headers: { Origin: new URL(login.url).origin }
      })).json();
      const selected = await fetch(url + '/select', {
        method: 'POST', headers: { Origin: new URL(url).origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: POOL[0].id })
      });
      assert.equal(selected.status, 200);
      const signed = await pending;
      assert.deepEqual(signed, signInFor(POOL[0].id));
      const auth = { type: 'api', key: signed.key, metadata: signed.metadata };
      const loader = await plugin.auth.loader(async () => auth);
      assert.equal(loader.apiKey, 'managed-key');
      const usage = await plugin.auth.usage(async () => auth);
      assert.equal(usage.signIn, 'kept');
      assert.match(usage.windows.find(w => w.name === '后端管理')?.display, custom ? /版本与更新由你管理/ : /自动跟随官方最新稳定版/);
      for (const secret of [localStudio().binaryPath, localStudio().dataDir, 'config.json', 'adminPassword']) assert.ok(!JSON.stringify(usage.windows).includes(JSON.stringify(secret).slice(1, -1)));
      assert.equal(fs.readFileSync(binary, 'utf8'), 'user-owned backend');
    } finally {
      delete serverResponses['/api/status'];
      delete serverResponses['/api/accounts'];
      delete serverResponses['/api/accounts/tasks'];
      setup.remove();
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  it('directs an expired official account to re-login instead of adding it again', async () => {
    const setup = standInSetup('managed-key');
    serverResponses['/api/accounts'] = accountsResponse([POOL[1]]);
    try {
      const plugin = await AIStudioPlugin({});
      const login = await plugin.auth.methods[0].authorize({ account: POOL[1].id });
      assert.match(login.instructions, /b@example.com.*该账号的「重新登录」/);
      assert.match(login.instructions, /选择原账号/);
      await fetch(login.url + '/cancel', { method: 'POST', headers: { Origin: new URL(login.url).origin } });
      assert.equal((await login.callback()).type, 'failed');
    } finally {
      delete serverResponses['/api/accounts'];
      setup.remove();
    }
  });

  it('9d. one sign-in way asks nothing the first time, then offers a new account or a local one', async () => {
    const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
    assert.deepEqual(plugin.auth.methods.map(m => m.label), ['Add an account and connect (recommended)', 'Open the Google sign-in window', 'Sign in by pasting a Cookie (for headless / remote environments)', 'Choose an AIStudio2API program path (advanced)', 'Connect an existing AIStudio2API (address + API key)']);
    assert.deepEqual(plugin.auth.methods.map(m => m.labels.zh), ['添加账号并连接（推荐）', '直接打开 Google 登录窗口', '通过粘贴 Cookie 登录（无头 / 远程环境适用）', '指定 AIStudio2API 程序路径（高级）', '连接已有 AIStudio2API（地址 + API key）']);
    const google = plugin.auth.methods[1];

    // Nothing set up: no question, and asking installs nothing (authorize sets it up)
    assert.equal(await google.ask({}), null);
    assert.equal(fs.existsSync(path.join(tempStudioDataDir, 'package')), false, 'nothing may be installed');

    // Nor does the sign-in before its instructions show: the download waits in the callback
    const first = await google.authorize({});
    assert.match(first.instructions, /^本地 AI Studio 服务还没启动[^\n]*下载官方最新版[^\n]*studio\.proxy[^\n]*\n下载和登录的进度显示在[^]*Camoufox/);
    assert.equal(fs.existsSync(path.join(tempStudioDataDir, 'package')), false, 'authorize may not install');
    const shown = await (await fetch(`${first.url}/status`)).json();
    assert.deepEqual(shown.steps.map(s => [s.state, s.detail ?? '']), [['active', '正在检查'], ['pending', ''], ['pending', '']]);

    const setup = standInSetup('managed-key');
    try {
      serverResponses['/api/accounts'] = accountsResponse([POOL[2]]);
      assert.equal(await google.ask({}), null, 'no enabled account: straight to adding one');

      serverResponses['/api/accounts'] = accountsResponse(POOL);
      const question = await google.ask({});
      assert.deepEqual(question.options, [
        { label: 'Add a new Google account', labels: { zh: '添加新的 Google 账号' }, value: '+new', hint: 'Opens a sign-in window', hints: { zh: '打开登录窗口' } },
        { label: 'a@example.com', value: 'a@example.com', hint: 'Ready', hints: { zh: '账号就绪' } },
        { label: 'b@example.com', value: 'b@example.com', hint: 'Needs to sign in again: a sign-in window will open', hints: { zh: '需要重新登录：会打开登录窗口' } }
      ]);
      assert.equal(await google.ask({ account: 'a@example.com' }), null, 'answered: nothing more to ask');

      // An account that serves gets its card at once
      const ready = await google.authorize({ account: 'a@example.com' });
      assert.equal(ready.instructions, '');
      assert.deepEqual(await ready.callback(), signInFor('a@example.com'));

      // A new one opens the login window
      assert.match((await google.authorize({ account: '+new' })).instructions, /Camoufox/);
      await assert.rejects(google.authorize({ account: 'c@example.com' }), /没有启用的账号 c@example\.com/);
    } finally {
      delete serverResponses['/api/accounts'];
      setup.remove();
    }
  });

  it('9f. the account question doesn\'t wait out a long start, which the new account\'s page shows', async () => {
    const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
    const setup = standInSetup('managed-key');
    const configPath = path.join(tempStudioDataDir, 'config.json');
    const lockPath = path.join(tempStudioDataDir, '.setup.lock');
    try {
      // Nothing answers on its port, and another start (this process, alive) holds the setup lock
      const closed = http.createServer();
      await new Promise(r => closed.listen(0, '127.0.0.1', r));
      const { port } = closed.address();
      await new Promise(r => closed.close(r));
      fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, 'utf8')), port }) + '\n', { mode: 0o600 });
      fs.writeFileSync(lockPath, `${process.pid}\n${Date.now()}\nanother\n`);

      const asked = Date.now();
      assert.equal(await accountQuestion({}, 200), null, 'no list of accounts: straight to a new one');
      assert.ok(Date.now() - asked < 5000);

      // whose sign-in shows the start still under way on its page
      const signIn = await plugin.auth.methods[1].authorize({});
      assert.match(signIn.instructions, /^本地 AI Studio 服务还没启动/);
      const shown = await (await fetch(`${signIn.url}/status`)).json();
      assert.deepEqual(shown.steps.map(s => s.state), ['active', 'pending', 'pending']);
    } finally {
      fs.rmSync(lockPath, { force: true });
      // The start that waited goes on (and fails: the stand-in exits at once) before the next test
      await ensureStudio({ managementOnly: true }).catch(() => {});
      for (const name of ['backend.log', 'backend.pid', 'backend.launch.json']) fs.rmSync(path.join(tempStudioDataDir, name), { force: true });
      setup.remove();
    }
  });

  it('9h. Agent2API lists a running service and returns at once when that service is stopped', async () => {
    const setup = standInSetup('managed-key');
    const configPath = path.join(tempStudioDataDir, 'config.json');
    const lockPath = path.join(tempStudioDataDir, '.setup.lock');
    const accountAsks = plugin => plugin.auth.methods.filter(item =>
      typeof item.ask === 'function' && !item.prompts.some(prompt => prompt.key === 'proxy'));
    const agent = await AIStudioPlugin({ project: { id: 'agent2api' } }, { studio: { baseURL: serverURL } });
    const magpie = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
    const hosted = accountAsks(agent);
    const localAsks = accountAsks(magpie);
    assert.equal(hosted.length, 2);
    assert.equal(localAsks.length, 2);
    let magpieAsk;
    let stopped = false;
    try {
      serverResponses['/api/accounts'] = accountsResponse(POOL);
      const connect = await hosted[0].ask({});
      assert.deepEqual(connect.options, [
        { label: 'Add a new Google account', labels: { zh: '添加新的 Google 账号' }, value: '+new', hint: 'Import from Chrome or a Cookie, or sign in with the browser', hints: { zh: '导入 Chrome / Cookie，或浏览器登录' } },
        { label: 'a@example.com', value: 'a@example.com', hint: 'Ready', hints: { zh: '账号就绪' } },
        { label: 'b@example.com', value: 'b@example.com', hint: 'Sign in again on the account admin page', hints: { zh: '需要在账号管理页重新登录' } }
      ]);
      const browser = await hosted[1].ask({});
      assert.equal(browser.options[1].value, 'a@example.com');
      assert.equal(browser.options[0].hint, 'Opens a sign-in window');
      assert.equal(browser.options[0].hints.zh, '打开登录窗口');
      assert.equal(await hosted[0].ask({ account: 'a@example.com' }), null);

      const closed = http.createServer();
      await new Promise(r => closed.listen(0, '127.0.0.1', r));
      const { port } = closed.address();
      await new Promise(r => closed.close(r));
      fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, 'utf8')), port }) + '\n', { mode: 0o600 });
      stopped = true;

      for (const method of hosted) {
        const asked = Date.now();
        assert.equal(await method.ask({}), null);
        assert.ok(Date.now() - asked < 2000, `stopped service ask took ${Date.now() - asked}ms`);
      }
      await new Promise(r => setTimeout(r, 400));
      assert.equal(fs.existsSync(path.join(tempStudioDataDir, 'backend.log')), false, 'ask must not start the service after the fields request');
      assert.equal(fs.existsSync(path.join(tempStudioDataDir, 'backend.pid')), false);

      fs.writeFileSync(lockPath, `${process.pid}\n${Date.now()}\nanother\n`);
      const asked = Date.now();
      magpieAsk = localAsks[0].ask({});
      const winner = await Promise.race([
        magpieAsk.then(value => ({ value }), err => ({ err })),
        new Promise(resolve => setTimeout(() => resolve('waiting'), 400))
      ]);
      assert.equal(winner, 'waiting', 'Magpie still waits for a start that has not finished');
      assert.ok(Date.now() - asked < 2000);
    } finally {
      fs.rmSync(lockPath, { force: true });
      if (stopped) {
        const outcome = await ensureStudio({ managementOnly: true }).then(
          () => ({ message: '' }),
          err => ({ message: err.message })
        );
        // The stand-in is a shell script. Unix runs it and it exits; Windows cannot execute
        // that text as aistudio2api.exe, so CreateProcess fails with "spawn UNKNOWN". Either
        // message means this later start, not ask(), reached the binary.
        const startedBinary = /exited during startup|^spawn /;
        assert.match(outcome.message, startedBinary);
        if (magpieAsk) await magpieAsk.catch(err => assert.match(err.message, startedBinary));
      }
      for (const name of ['backend.log', 'backend.pid', 'backend.launch.json']) fs.rmSync(path.join(tempStudioDataDir, name), { force: true });
      delete serverResponses['/api/accounts'];
      setup.remove();
    }
  });

  it('9g. a progress page keeps how its sign-in ended, whatever ends after', async () => {
    const late = await signInProgress(false);
    const status = async () => (await fetch(`${late.url}/status`)).json();
    late.end('Google 登录没有完成：超过了 Magpie 等登录的 10 分钟。');
    // The setup it gave up on finishes, and so does the login after it
    late.login();
    late.end();
    const shown = await status();
    assert.equal(shown.done, false);
    assert.match(shown.error, /10 分钟/);
    assert.deepEqual(shown.steps.map(s => s.state), ['failed', 'pending', 'pending']);
  });

  it('9e. choosing an account that must sign in again opens the login window, and reports a login that failed', async () => {
    const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
    const google = plugin.auth.methods[1];
    const setup = standInSetup('managed-key');
    const loginURL = '/api/accounts/b%40example.com/login';
    try {
      serverResponses['/api/accounts'] = accountsResponse(POOL);
      const pending = await google.authorize({ account: 'b@example.com' });
      assert.match(pending.instructions, /Camoufox/);

      serverResponses[loginURL] = {
        status: 202,
        headers: jsonHeaders,
        body: JSON.stringify({ task: { id: 't-relogin', kind: 'relogin', state: 'running', items: [{ label: 'b@example.com', state: 'running' }] } })
      };
      serverResponses['/api/accounts/tasks/t-relogin'] = { status: 204 };
      serverResponses['/api/accounts/tasks'] = {
        status: 200,
        headers: jsonHeaders,
        body: JSON.stringify({ tasks: [{ id: 't-relogin', kind: 'relogin', state: 'failed', items: [{ label: 'b@example.com', state: 'failed', error: 'login window closed' }] }] })
      };
      const failed = await pending.callback();
      assert.equal(failed.type, 'failed');
      assert.match(failed.error, /b@example\.com 没有重新登录：.*login window closed/);

      serverResponses['/api/accounts/tasks'] = {
        status: 200,
        headers: jsonHeaders,
        body: JSON.stringify({ tasks: [{ id: 't-relogin', kind: 'relogin', state: 'done', items: [{ label: 'b@example.com', state: 'done' }] }] })
      };
      serverResponses['/api/accounts'] = accountsResponse([POOL[0], { ...POOL[1], state: 'auth_required', message: 'still revoked' }, POOL[2]]);
      const stillExpired = await pending.callback();
      assert.equal(stillExpired.type, 'failed');
      assert.match(stillExpired.error, /still revoked/);

      serverResponses['/api/accounts'] = accountsResponse([POOL[0], { ...POOL[1], state: 'ready', message: '' }, POOL[2]]);
      const before = serverRequests.length;
      const result = await pending.callback();
      assert.deepEqual(result, signInFor('b@example.com'), 'the account signed in again keeps its own card');
      assert.ok(serverRequests.slice(before).some(r => r.method === 'POST' && r.url === loginURL));
      assert.ok(serverRequests.slice(before).some(r => r.method === 'DELETE' && r.url === '/api/accounts/tasks/t-relogin'));

      await new Promise(r => setTimeout(r, 300));
    } finally {
      delete serverResponses['/api/accounts'];
      delete serverResponses['/api/accounts/tasks'];
      delete serverResponses['/api/accounts/tasks/t-relogin'];
      delete serverResponses[loginURL];
      setup.remove();
    }
  });

  it('classifies login deadlines inside requests and body reads, and still cancels the exact task', async t => {
    const setup = standInSetup('managed-key');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      for (const stage of ['start', 'poll', 'body', 'request-timeout', 'expired']) {
        const calls = [];
        const deadline = Date.now() + (stage === 'expired' ? -1 : stage === 'request-timeout' ? 60000 : 1000);
        const fail = name => {
          t.mock.timers.tick(stage === 'request-timeout' ? 10000 : 1001);
          throw new DOMException('fixture timeout', name);
        };
        const fetchFn = async (url, init) => {
          const route = new URL(url).pathname;
          calls.push(`${init.method} ${route}`);
          if (route === '/api/auth/login') return new Response('{}', { headers: { 'Set-Cookie': 'aistudio_admin=deadline-fixture; Path=/api' } });
          if (init.method === 'DELETE') return new Response(null, { status: 204 });
          if (init.method === 'POST') {
            if (stage === 'start') fail('TimeoutError');
            return Response.json({ task: { id: 'deadline-task', state: stage === 'body' ? 'done' : 'running', items: [{ label: 'b@example.com', state: 'done' }] } });
          }
          if (route === '/api/accounts/tasks') fail('TimeoutError');
          assert.equal(route, '/api/accounts');
          const response = Response.json({ accounts: [] });
          response.json = async () => fail('AbortError');
          return response;
        };
        await assert.rejects(studioLogin(localStudio(), 'b@example.com', { deadline, pollMs: 0, fetchFn }),
          err => stage === 'request-timeout' ? !err.timedOut && err.cause?.name === 'TimeoutError' : err.timedOut === true);
        assert.equal(calls.includes('DELETE /api/accounts/tasks/deadline-task'), !['start', 'expired'].includes(stage));
        if (stage === 'expired') assert.deepEqual(calls, [], 'an expired login must not start a task');
      }
    } finally {
      t.mock.timers.reset();
      setup.remove();
    }
  });

  it('10. usage never calls Web usage and external usage returns unavailable', async () => {
    const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });

    const extAuth = {
      type: 'api',
      key: 'ext-key',
      metadata: { mode: 'studio', managed: false, baseURL: serverURL }
    };
    const extUsage = await plugin.auth.usage(async () => extAuth);
    assert.deepEqual(extUsage.windows, []);
    assert.equal(extUsage.signIn, 'kept');
    assert.ok(extUsage.error.includes('外部服务不提供管理接口') || extUsage.error.includes('读不到'));

    const loggedOutUsage = await plugin.auth.usage(async () => null);
    assert.deepEqual(loggedOutUsage.windows, []);
    assert.ok(loggedOutUsage.error.includes('还没有登录'));
  });

  it('rechecks verification on the selected cards and shows the recovered account on the same refresh', { timeout: 5000 }, async () => {
    const setup = standInSetup('managed-key');
    const verified = { id: 'phone+verified@example.com', enabled: true, state: 'restricted', verification_required: true };
    const outside = { id: 'legacy@example.com', enabled: true, state: 'restricted', message: '官网跳转 https://aistudio.google.com/verify-account' };
    const region = { id: 'region@example.com', enabled: true, state: 'restricted', message: 'Region not supported' };
    const otherPage = { ...region, id: 'other-page', message: 'https://aistudio.google.com/verify-account-help' };
    const disabled = { ...verified, id: 'disabled@example.com', enabled: false };
    const refreshing = { ...verified, id: 'refreshing@example.com', transition: 'refreshing' };
    let accounts = [verified, outside, region, otherPage, disabled, refreshing, ...POOL];
    let snapshotsLeft = 0;
    const bothListed = Promise.withResolvers();
    const refresh = account => `/api/accounts/${encodeURIComponent(account.id)}/refresh`;
    const accountPosts = from => serverRequests.slice(from).filter(r => r.method === 'POST' && r.url.startsWith('/api/accounts')).map(r => r.url);
    try {
      serverResponses['/api/accounts'] = (_req, res) => {
        res.writeHead(200, jsonHeaders);
        res.end(accountsResponse(accounts).body);
        if (snapshotsLeft > 0 && --snapshotsLeft === 0) bothListed.resolve();
      };
      for (const account of [verified, outside]) {
        serverResponses[refresh(account)] = async (_req, res) => {
          // Both overlapping cards must see the original restriction before the POST can finish.
          if (snapshotsLeft > 0) await bothListed.promise;
          const ready = { id: account.id, enabled: true, state: 'ready' };
          accounts = accounts.map(a => a.id === account.id ? ready : a);
          res.writeHead(200, jsonHeaders);
          res.end(JSON.stringify({ account: ready }));
        };
      }
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const read = metadata => plugin.auth.usage(async () => ({
        type: 'api', key: 'managed-key', metadata: { mode: 'studio', managed: true, baseURL: serverURL, ...metadata }
      }));
      const emptyFrom = serverRequests.length;
      const empty = await read({ accounts: [] });
      assert.match(empty.error, /本次导入.*停用或移除/);
      assert.deepEqual(accountPosts(emptyFrom), []);
      const from = serverRequests.length;
      snapshotsLeft = 2;
      const [single, group] = await Promise.all([
        read({ account: verified.id }), read({ accounts: [verified.id, region.id, disabled.id, ...POOL.map(a => a.id)] })
      ]);
      assert.deepEqual(accountPosts(from), [refresh(verified)], 'overlapping cards share a single check for their flagged account');
      for (const card of [single, group]) {
        assert.equal(card.signIn, 'kept');
        assert.equal(card.error, undefined);
        assert.deepEqual(card.windows.find(w => w.name === verified.id), { name: verified.id, display: '账号就绪' });
      }
      const next = serverRequests.length;
      const pool = await read({});
      assert.deepEqual(accountPosts(next), [refresh(outside)], 'the legacy pool still rechecks its other flagged member');
      assert.deepEqual(pool.windows.find(w => w.name === outside.id), { name: outside.id, display: '账号就绪' });
    } finally {
      bothListed.resolve();
      delete serverResponses['/api/accounts'];
      for (const account of [verified, outside]) delete serverResponses[refresh(account)];
      setup.remove();
    }
  });

  it('keeps the last known verification state when a refresh cannot confirm recovery', async () => {
    const setup = standInSetup('managed-key');
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      for (const [name, status, result] of [
        ['unavailable', 503, {}], ['legacy', 404, {}], ['missing', 200, {}],
        ['wrong-account', 200, { account: POOL[0] }], ['incomplete', 200, { account: { id: 'incomplete' } }],
        ['conflicting', 200, { account: { id: 'conflicting', state: 'ready', verification_required: true } }],
        ['still-flagged', 200, { account: { id: 'still-flagged', state: 'restricted', verification_required: true } }]
      ]) {
        const account = { id: name, enabled: true, state: 'restricted', verification_required: true };
        const route = `/api/accounts/${name}/refresh`;
        serverResponses['/api/accounts'] = accountsResponse([account]);
        serverResponses[route] = { status, headers: jsonHeaders, body: JSON.stringify(result) };
        try {
          const from = serverRequests.length;
          const card = await plugin.auth.usage(async () => ({ ...signInFor(name), type: 'api' }));
          assert.equal(serverRequests.slice(from).filter(r => r.method === 'POST' && r.url === route).length, 1, name);
          assert.match(card.error, /验证/, name);
          assert.equal(card.signIn, 'kept', name);
        } finally {
          delete serverResponses[route];
        }
      }
    } finally {
      delete serverResponses['/api/accounts'];
      setup.remove();
    }
  });

  it('keeps the last reported state when the host stops waiting for a slow verification', async () => {
    const setup = standInSetup('managed-key');
    const account = { id: 'slow', state: 'restricted', verification_required: true };
    const route = '/api/accounts/slow/refresh';
    const controller = new AbortController();
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      serverResponses['/api/accounts'] = accountsResponse([account]);
      serverResponses[route] = () => controller.abort();
      const card = await plugin.auth.usage(async () => ({ ...signInFor(account.id), type: 'api' }), {}, { signal: controller.signal });
      assert.equal(controller.signal.aborted, true);
      assert.match(card.error, /验证/);
      assert.equal(card.signIn, 'kept');
    } finally {
      delete serverResponses[route];
      delete serverResponses['/api/accounts'];
      setup.remove();
    }
  });

  it('backs off verification checks during polling and retries when Magpie asks again after a poll', async t => {
    const setup = standInSetup('managed-key');
    const account = { id: 'poll', enabled: true, state: 'restricted', verification_required: true };
    const route = '/api/accounts/poll/refresh';
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      const read = () => plugin.auth.usage(async () => ({ ...signInFor(account.id), type: 'api' }));
      const group = signInFor(undefined);
      group.metadata.accounts = [account.id];
      const readGroup = () => plugin.auth.usage(async () => ({ ...group, type: 'api' }));
      serverResponses['/api/accounts'] = accountsResponse([account]);
      serverResponses[route] = { headers: jsonHeaders, body: JSON.stringify({ account }) };
      const from = serverRequests.length;
      const checks = () => serverRequests.slice(from).filter(r => r.method === 'POST' && r.url === route).length;
      assert.match((await read()).error, /验证/);
      t.mock.timers.tick(1000);
      await read();
      assert.equal(checks(), 1, 'a double click shares the recent result');
      for (let minute = 1; minute <= 9; minute++) {
        // Both cards cover the account and poll once a minute, half a minute apart.
        t.mock.timers.tick(30_000);
        await readGroup();
        t.mock.timers.tick(30_000);
        assert.match((await read()).error, /验证/);
        await read();
      }
      assert.equal(checks(), 1, 'once-a-minute polling must not keep probing Google');
      t.mock.timers.tick(60_000);
      await read();
      assert.equal(checks(), 2, 'background checks resume when the backoff elapses');
      serverResponses[route].body = JSON.stringify({ account: { id: account.id, enabled: true, state: 'ready' } });
      t.mock.timers.tick(3000);
      const recovered = await read();
      assert.equal(checks(), 3);
      assert.equal(recovered.error, undefined);
      assert.deepEqual(recovered.windows[0], { name: account.id, display: '账号就绪' });
    } finally {
      t.mock.timers.reset();
      delete serverResponses['/api/accounts'];
      delete serverResponses[route];
      setup.remove();
    }
  });

  it('shows local daily tokens and API-price estimates scoped to the account or imported group', async () => {
    const setup = standInSetup('managed-key');
    const auth = { type: 'api', key: 'managed-key', metadata: signInFor('a@example.com').metadata };
    const seen = [];
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      serverResponses['/api/accounts'] = accountsResponse([
        { ...POOL[0], id: 'account-a', label: 'a@example.com' },
        { ...POOL[0], id: 'account-b', label: 'b+tag@example.com' },
        { ...POOL[0], id: 'unrelated', label: 'other@example.com' }
      ]);
      serverResponses['/api/usage'] = (req, res) => {
        const query = new URL(req.url, serverURL).searchParams;
        seen.push(query);
        const grouped = query.get('account') === 'a@example.com,b+tag@example.com';
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({ totals: { total_tokens: grouped ? 11000000 : 10000000 }, cost: grouped ? 12.5 : 10.25, unpriced_models: [] }));
      };
      const single = await plugin.auth.usage(async () => ({ ...auth, metadata: { ...auth.metadata, account: 'account-a' } }));
      const daily = single.windows.find(w => w.name === '今日用量（本地）');
      assert.deepEqual(daily, { name: '今日用量（本地）', display: '10M tokens · API 标价估算 $10.25' });
      assert.equal(single.signIn, 'kept');
      assert.ok(single.windows.indexOf(daily) < single.windows.findIndex(w => w.name === '管理页'));
      assert.equal(seen[0].get('account'), 'a@example.com', 'the ledger records labels, not internal IDs');
      const from = new Date(seen[0].get('from')), to = new Date(seen[0].get('to'));
      const midnight = new Date(to); midnight.setHours(0, 0, 0, 0);
      assert.equal(from.getTime(), midnight.getTime());
      assert.ok(to > from && to <= new Date());

      const grouped = await plugin.auth.usage(async () => ({ ...auth, metadata: { ...auth.metadata, account: undefined, accounts: ['account-a', 'account-b'] } }));
      assert.deepEqual(grouped.windows.find(w => w.name === daily.name), { name: daily.name, display: '11M tokens · API 标价估算 $12.50' });
      assert.equal(seen[1].get('account'), 'a@example.com,b+tag@example.com');
      const count = seen.length;
      await plugin.auth.usage(async () => ({ ...auth, metadata: { ...auth.metadata, account: 'removed' } }));
      await plugin.auth.usage(async () => ({ ...auth, metadata: { ...auth.metadata, account: undefined, accounts: ['removed'] } }));
      assert.equal(seen.length, count, 'a missing account must never fall back to all-account totals');
    } finally {
      delete serverResponses['/api/accounts'];
      delete serverResponses['/api/usage'];
      setup.remove();
    }
  });

  it('does not present missing prices or failed usage reads as zero spending', async () => {
    const setup = standInSetup('managed-key');
    const accounts = [{ id: 'a@example.com' }];
    const now = new Date(2026, 10, 16, 12, 30);
    try {
      for (const [cost, unpriced, expected] of [
        [0, [], '0 tokens · API 标价估算 $0.00'],
        [0.001, [], '0 tokens · API 标价估算 <$0.01'],
        [1.234, ['image-model'], '0 tokens · API 标价估算 $1.23（部分模型未计价）'],
        [0, ['image-model'], '0 tokens · 费用未计价']
      ]) {
        serverResponses['/api/usage'] = { status: 200, headers: jsonHeaders, body: JSON.stringify({ totals: { total_tokens: 0 }, cost, unpriced_models: unpriced }) };
        assert.deepEqual(await dailyUsageWindows(localStudio(), accounts, now), [{ name: '今日用量（本地）', display: expected }]);
      }
      for (const response of [
        { status: 404, body: '{}' }, { status: 500, body: '{}' }, { status: 200, body: 'not json' },
        { status: 200, body: '{}' },
        { status: 200, body: JSON.stringify({ totals: { total_tokens: -1 }, cost: 1, unpriced_models: [] }) },
        { status: 200, body: JSON.stringify({ totals: { total_tokens: 1 }, cost: null, unpriced_models: [] }) }
      ]) {
        serverResponses['/api/usage'] = { headers: jsonHeaders, ...response };
        assert.deepEqual(await dailyUsageWindows(localStudio(), accounts, now), []);
      }
      const before = serverRequests.length;
      assert.deepEqual(await dailyUsageWindows(localStudio(), [], now), []);
      assert.deepEqual(await dailyUsageWindows(localStudio(), [{ id: 'a,b' }], now), []);
      assert.equal(serverRequests.length, before, 'empty or ambiguous filters must not query another account');
    } finally {
      delete serverResponses['/api/usage'];
      setup.remove();
    }
  });

  it('shows each account state as text before service information, including when cooldowns cannot be read', async () => {
    const setup = standInSetup('managed-key');
    const auth = { type: 'api', key: 'managed-key', metadata: signInFor('a@example.com').metadata };
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      for (const [status, body, readable] of [[200, '{"cooldowns":[]}', true], [500, '{}', false], [200, '{}', false]]) {
        serverResponses['/api/cooldowns'] = { status, headers: jsonHeaders, body };
        for (const [state, display] of [['ready', '账号就绪'], ['busy', '使用中'], ['cooldown', '冷却中']]) {
          serverResponses['/api/accounts'] = accountsResponse([{ ...POOL[0], state }, POOL[1]]);
          const card = await plugin.auth.usage(async () => auth);
          assert.equal(card.user, 'a@example.com');
          assert.equal(card.error, undefined);
          assert.equal(card.signIn, 'kept');
          assert.deepEqual(card.windows[0], { name: 'a@example.com', display });
          assert.equal(card.windows.some(w => Object.hasOwn(w, 'used')), false, 'state is not a quota percentage');
          const warning = card.windows.find(w => w.name === '模型冷却');
          assert.deepEqual(warning, readable ? undefined : { name: '模型冷却', display: '未能读取冷却状态，请刷新重试' });
          assert.ok(card.windows.some(w => w.name === '管理页'));
        }
      }
    } finally {
      delete serverResponses['/api/accounts'];
      delete serverResponses['/api/cooldowns'];
      setup.remove();
    }
  });

  it('shows the states of a mixed account pool in routing order', () => {
    const accounts = [
      { id: 'a', label: 'a@example.com', state: 'ready' },
      { id: 'b', label: 'b@example.com', state: 'busy' },
      { id: 'c', state: 'cooldown' },
      { id: 'd', state: 'auth_required' }
    ];
    const card = poolUsage(accounts, [], Date.now(), { accountOrder: 'b,a' });
    assert.equal(card.error, undefined);
    assert.deepEqual(card.windows, [
      { name: 'b@example.com', display: '使用中' },
      { name: 'a@example.com', display: '账号就绪' },
      { name: 'c', display: '冷却中' },
      { name: 'd', display: '需要重新登录' }
    ]);
    assert.deepEqual(poolUsage(accounts, [], Date.now(), { routingStrategy: 'round-robin', accountOrder: 'b,a' }).windows.map(w => w.name),
      ['a@example.com', 'b@example.com', 'c', 'd']);
  });

  it('10b. an account\'s usage card shows its own cooldowns, or why it can\'t serve', async () => {
    const setup = standInSetup('managed-key');
    const authFor = account => ({ type: 'api', key: 'managed-key', metadata: signInFor(account).metadata });
    const until = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      serverResponses['/api/accounts'] = accountsResponse(POOL);
      serverResponses['/api/cooldowns'] = {
        status: 200,
        headers: jsonHeaders,
        body: JSON.stringify({ cooldowns: [
          { account_id: 'a@example.com', model_id: 'gemini-4-argon', until, reason: 'quota exhausted' },
          { account_id: 'b@example.com', model_id: 'gemini-3-flash', until }
        ] })
      };
      const a = await plugin.auth.usage(async () => authFor('a@example.com'));
      const [status, cooldown, admin, backend] = a.windows;
      assert.deepEqual(status, { name: 'a@example.com', display: '账号就绪' });
      assert.deepEqual({ ...a, windows: [cooldown] }, { user: 'a@example.com', windows: [{ name: 'gemini-4-argon', used: 100, resetsAt: until, display: '冷却中：quota exhausted' }], signIn: 'kept' });
      // Below the account's own windows, where the service's admin page is (its proxy can't be read here)
      assert.equal(a.windows.length, 4);
      assert.equal(backend.name, '后端管理');
      assert.ok(!backend.display.includes(localStudio().binaryPath));
      assert.equal(admin.name, '管理页');
      assert.equal(Object.hasOwn(admin, 'used'), false, 'service information must not become a 100% remaining meter (#34)');
      assert.ok(admin.display.startsWith(serverURL.replace(/\/v1$/, '')));
      assert.match(admin.display, /已认证的账号管理页/);
      for (const secret of [localStudio().dataDir, 'adminPassword', 'config.json', '用户名']) assert.ok(!JSON.stringify(a.windows).includes(secret));

      serverResponses['/api/cooldowns'].body = JSON.stringify({ cooldowns: [] });
      const ready = await plugin.auth.usage(async () => authFor('a@example.com'));
      assert.equal(ready.error, undefined);
      assert.deepEqual(ready.windows, [status, admin, backend], 'without cooldowns only text remains, not an invented allowance');

      const b = await plugin.auth.usage(async () => authFor('b@example.com'));
      assert.match(b.error, /这个 Google 账号需要重新登录.*添加账号并连接（推荐）.*再选这个账号/);
      assert.equal(b.signIn, 'kept', 'signing the account in again fixes this card as it is');

      const gone = await plugin.auth.usage(async () => authFor('c@example.com'));
      assert.match(gone.error, /已经没有这个账号（c@example\.com）/);

      serverResponses['/api/accounts'] = { status: 200, headers: jsonHeaders, body: '{}' };
      const unreadable = await plugin.auth.usage(async () => authFor('a@example.com'));
      assert.deepEqual(unreadable, { error: '无法读取本地 AI Studio 账号列表，请刷新重试', windows: [], signIn: 'kept' });
    } finally {
      delete serverResponses['/api/accounts'];
      delete serverResponses['/api/cooldowns'];
      setup.remove();
    }
  });

  it('keeps group card identities stable and separates overlapping groups with the same labels', () => {
    const a = { id: 'a', label: 'Same' }, b = { id: 'b', label: 'Same' }, c = { id: 'c', label: 'Same' };
    assert.equal(accountGroupEmail([a, b]), accountGroupEmail([b, a]));
    assert.equal(accountGroupEmail([a, b]), accountGroupEmail([a, b, a]));
    assert.notEqual(accountGroupEmail([a, b]), accountGroupEmail([a, c]));
    assert.match(accountGroupEmail([a, b]), /^Same \+1 \[[a-f0-9]{16}\]$/);
  });

  it('10b2. a 0.5.0 sign-in for the whole pool names the pool and shows its cooldowns', async () => {
    const setup = standInSetup('managed-key');
    const managedAuth = { type: 'api', key: 'managed-key', metadata: { mode: 'studio', managed: true, baseURL: serverURL } };
    const until = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    try {
      const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
      serverResponses['/api/accounts'] = accountsResponse(POOL);
      serverResponses['/api/cooldowns'] = {
        status: 200,
        headers: jsonHeaders,
        body: JSON.stringify({ cooldowns: [{ account_id: 'a@example.com', account_label: 'a@example.com', model_id: 'gemini-4-argon', until, reason: 'quota exhausted' }] })
      };
      const card = await plugin.auth.usage(async () => managedAuth);
      assert.equal(card.error, undefined, 'a pool that serves is no error');
      assert.equal(card.signIn, 'kept');
      assert.equal(card.user, 'a@example.com +1（1 个需要重新登录）', 'the disabled account is left out');
      const pool = card.windows.filter(w => Object.hasOwn(w, 'used'));
      assert.deepEqual(pool, [{ name: 'gemini-4-argon', used: 100, resetsAt: until, display: '1/1 个账号冷却中：quota exhausted' }]);
      const batchAuth = { ...managedAuth, metadata: { ...managedAuth.metadata, accounts: ['a@example.com'] } };
      const batch = await plugin.auth.usage(async () => batchAuth);
      assert.equal(batch.user, 'a@example.com', 'an imported group does not display unrelated accounts');
      assert.deepEqual(batch.windows.filter(w => !Object.hasOwn(w, 'used')).map(w => w.name), ['a@example.com', '管理页', '后端管理']);
      serverResponses['/api/accounts'] = accountsResponse(POOL.map(a => ({ ...a, state: 'ready' })));
      const unrelated = await plugin.auth.usage(async () => ({ ...managedAuth, metadata: { ...managedAuth.metadata, accounts: ['b@example.com'] } }));
      assert.deepEqual(unrelated.windows.filter(w => Object.hasOwn(w, 'used')), [], 'cooldowns of other groups must not leak into this card');
      serverResponses['/api/accounts'] = accountsResponse(POOL);
      const missing = await plugin.auth.usage(async () => ({ ...managedAuth, metadata: { ...managedAuth.metadata, accounts: ['removed'] } }));
      assert.match(missing.error, /本次导入.*停用或移除/);

      // The proxy the service goes out through, and why the one saved in the admin page isn't it yet
      serverResponses['/api/config'] = { status: 200, headers: jsonHeaders, body: JSON.stringify({ proxy: '', active_proxy: 'http://127.0.0.1:9393' }) };
      saveStudioProxy(tempStudioDataDir, 'socks5://127.0.0.1:7890');
      const proxied = await plugin.auth.usage(async () => managedAuth);
      const proxyWindow = proxied.windows.find(w => w.name === '代理出口');
      assert.deepEqual(proxied.windows.filter(w => Object.hasOwn(w, 'used')), pool,
        'only real cooldowns have a percentage; proxy and admin information stay textual (#34)');
      assert.equal(proxyWindow.display, 'http://127.0.0.1:9393（服务启动时的设置）；管理页设置的是 socks5://127.0.0.1:7890，停止并重新启动本地服务（操作步骤见插件说明）后生效');
      delete serverResponses['/api/config'];

      // Cooldowns that can't be read leave the rest of the card
      serverResponses['/api/cooldowns'] = { status: 500, headers: jsonHeaders, body: '{}' };
      const partial = await plugin.auth.usage(async () => managedAuth);
      assert.equal(partial.error, undefined);
      assert.deepEqual(partial.windows.map(w => w.name), ['a@example.com', 'b@example.com', '模型冷却', '管理页', '后端管理']);

      // No account can serve until one signs in again: say how to fix it
      serverResponses['/api/accounts'] = accountsResponse([POOL[1]]);
      const expired = await plugin.auth.usage(async () => managedAuth);
      assert.match(expired.error, /1 个 Google 账号都需要重新登录.*添加账号并连接（推荐）/);
      assert.equal(expired.signIn, 'kept', 'signing the account in again fixes this card as it is');

      // The service isn't running: it starts on the next request
      const closed = http.createServer();
      await new Promise(r => closed.listen(0, '127.0.0.1', r));
      const closedPort = closed.address().port;
      await new Promise(r => closed.close(r));
      const configPath = path.join(tempStudioDataDir, 'config.json');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      fs.writeFileSync(configPath, JSON.stringify({ ...config, port: closedPort }) + '\n', { mode: 0o600 });
      const downAuth = { ...managedAuth, metadata: { ...managedAuth.metadata, baseURL: `http://127.0.0.1:${closedPort}/v1` } };
      const down = await plugin.auth.usage(async () => downAuth);
      assert.match(down.error, /没有在运行，下一次请求时会自动启动/);
    } finally {
      delete serverResponses['/api/accounts'];
      delete serverResponses['/api/cooldowns'];
      setup.remove();
    }
  });

  it('10c. cooldown windows: one a model, as full as its share of accounts cooling, soonest back first', () => {
    const now = Date.parse('2026-10-17T12:00:00Z');
    const at = minutes => new Date(now + minutes * 60000).toISOString();
    const accounts = [
      { id: 'a', label: 'a@x', state: 'cooldown', models: ['m1', 'm2'] },
      { id: 'b', label: 'b@x', state: 'ready', models: ['m1'] },
      { id: 'c', label: 'c@x', state: 'auth_required', models: ['m1', 'm2'] }
    ];
    const windows = cooldownWindows([
      { account_id: 'a', model_id: 'm1', until: at(20), reason: 'r1' },
      { account_id: 'b', model_id: 'm1', until: at(10), reason: 'r2' },
      { account_id: 'a', model_id: 'm2', until: at(5), reason: 'x'.repeat(41) },
      { account_id: 'b', model_id: 'm2', until: at(-1) },
      { account_id: 'b', until: at(30) },
      { account_id: 'a', model_id: 'm3', until: 'not a time' }
    ], accounts, now);
    assert.deepEqual(windows, [
      // only a serves m2 (c must sign in again); b's cooldown ended; a reason too long is left out.
      // As full as m1, it is back sooner, so it comes first
      { name: 'm2', used: 100, resetsAt: at(5), display: '1/1 个账号冷却中' },
      // both accounts serving m1 cool down: none can serve it until the first is back; two reasons say neither
      { name: 'm1', used: 100, resetsAt: at(10), display: '2/2 个账号冷却中' },
      // a cooldown with no model is the account's: of the two that serve
      { name: '所有模型', used: 50, resetsAt: at(30), display: '1/2 个账号冷却中' }
    ]);

    assert.deepEqual(poolUsage([{ id: 'solo', state: 'ready' }], [], now), { user: 'solo', windows: [{ name: 'solo', display: '账号就绪' }] });
    assert.match(poolUsage([], [], now).error, /还没有 Google 账号/);
    // One account: its cooldowns alone, soonest back first; one with no model is all of them
    const mine = accountUsage(accounts[0], [
      { account_id: 'a', model_id: 'm1', until: at(20), reason: 'r1' },
      { account_id: 'b', model_id: 'm1', until: at(10) },
      { account_id: 'a', until: at(5), reason: 'x'.repeat(41) },
      { account_id: 'a', model_id: 'm2', until: at(-1) }
    ], now);
    assert.deepEqual(mine, { user: 'a@x', windows: [
      { name: 'a@x', display: '冷却中' },
      { name: '所有模型', used: 100, resetsAt: at(5), display: '冷却中' },
      { name: 'm1', used: 100, resetsAt: at(20), display: '冷却中：r1' }
    ] });
    assert.deepEqual(accountUsage({ id: 'u', state: 'unavailable', message: 'proxy down' }, [], now), { user: 'u', error: '这个 Google 账号暂时不可用：proxy down', windows: [] });
    assert.deepEqual(accountUsage({ id: 'r', state: 'restricted', message: 'age requirement' }, [], now), { user: 'r', error: '这个 Google 账号服务受限：age requirement', windows: [] });
    assert.match(accountUsage({ id: 'v', state: 'restricted', verification_required: true }, [], now).error, /服务受限：Google 要求先完成账户验证才能使用 Gemini API/);
    assert.match(accountUsage({ id: 'g', state: 'unavailable', catalog_error: 'Region not supported.' }, [], now).error, /暂时不可用：Region not supported/);

    const restricted = poolUsage([{ id: 'r', label: 'r@x', state: 'restricted' }], [], now);
    assert.equal(restricted.user, 'r@x（1 个服务受限）');
    assert.match(restricted.error, /服务限制.*管理页查看/);
    const unavailable = poolUsage([{ id: 'u', label: 'u@x', state: 'unavailable' }], [], now);
    assert.equal(unavailable.user, 'u@x（1 个暂时不可用）');
    assert.match(unavailable.error, /暂时都不可用/);
    const blockedPool = poolUsage([
      { id: 'v', label: 'v@x', state: 'restricted', verification_required: true, message: 'Google 要求先验证该账户才能继续使用 Gemini API' },
      { id: 'g', label: 'g@x', state: 'unavailable', message: 'Region not supported.' }
    ], [], now);
    assert.match(blockedPool.error, /v@x 服务受限：Google 要求先验证该账户才能继续使用 Gemini API/);
    assert.match(blockedPool.error, /g@x 暂时不可用：Region not supported/);
    assert.doesNotMatch(blockedPool.error, /请先启用一个可用账户|管理页查看/);
  });

  it('10d. ACCOUNT_ORDER orders pool card and account selector, and MODEL_ACCOUNTS scopes model cooldowns and card lines', async () => {
    const now = Date.parse('2026-10-17T12:00:00Z');
    const at = minutes => new Date(now + minutes * 60000).toISOString();
    const accounts = [
      { id: 'a@example.com', label: 'a@example.com', enabled: true, state: 'ready', models: ['gemini-4-argon', 'gemini-3-flash'] },
      { id: 'b@example.com', label: 'b@example.com', enabled: true, state: 'ready', models: ['gemini-4-argon', 'gemini-3-flash'] },
      { id: 'c@example.com', label: 'c@example.com', enabled: true, state: 'ready', models: ['gemini-4-argon', 'gemini-3-flash'] }
    ];

    assert.deepEqual(
      orderAccounts(accounts, 'c@example.com,a@example.com').map(a => a.id),
      ['c@example.com', 'a@example.com', 'b@example.com']
    );

    const pooled = poolUsage(accounts, [
      { account_id: 'c@example.com', model_id: 'gemini-4-argon', until: at(10), reason: 'quota' },
      { account_id: 'b@example.com', model_id: 'gemini-3-flash', until: at(15), reason: 'quota' }
    ], now, {
      accountOrder: 'c@example.com,a@example.com',
      modelAccounts: 'gemini-4-argon:c@example.com|a@example.com,gemini-3-flash:a@example.com'
    });
    assert.equal(pooled.user, 'c@example.com +2');
    // gemini-4-argon is bound to 2 accounts (c and a), with c cooling -> 1/2 (50%).
    // gemini-3-flash is bound only to a, so b's cooldown on gemini-3-flash does not affect its bound pool.
    assert.deepEqual(pooled.windows.filter(w => Object.hasOwn(w, 'used')), [
      { name: 'gemini-4-argon', used: 50, resetsAt: at(10), display: '1/2 个账号冷却中：quota' }
    ]);
    // When a model's bound accounts have no match in the enabled pool, upstream falls back to the full pool (1/3 = 33%)
    const fallbackPool = poolUsage(accounts, [
      { account_id: 'c@example.com', model_id: 'gemini-4-argon', until: at(10), reason: 'quota' }
    ], now, {
      modelAccounts: 'gemini-4-argon:missing@example.com'
    });
    assert.deepEqual(fallbackPool.windows.filter(w => Object.hasOwn(w, 'used')), [
      { name: 'gemini-4-argon', used: 33, resetsAt: at(10), display: '1/3 个账号冷却中：quota' }
    ]);

    const setup = standInSetup('managed-key');
    try {
      serverResponses['/api/accounts'] = accountsResponse(accounts);
      serverResponses['/api/cooldowns'] = {
        status: 200,
        headers: jsonHeaders,
        body: JSON.stringify({ cooldowns: [] })
      };
      const plugin = await AIStudioPlugin({}, {
        studio: {
          baseURL: serverURL,
          accountOrder: ['c@example.com', 'b@example.com'],
          modelAccounts: { 'gemini-4-argon': ['c@example.com', 'b@example.com'] }
        }
      });
      const question = await plugin.auth.methods[0].ask({});
      assert.deepEqual(question.options.map(o => o.value), ['+new', 'c@example.com', 'b@example.com', 'a@example.com']);

      const managedAuth = { type: 'api', key: 'managed-key', metadata: { mode: 'studio', managed: true, baseURL: serverURL } };
      const card = await plugin.auth.usage(async () => managedAuth);
      assert.equal(card.user, 'c@example.com +2');
      assert.deepEqual(card.windows.slice(0, 3), [
        { name: 'c@example.com', display: '账号就绪' },
        { name: 'b@example.com', display: '账号就绪' },
        { name: 'a@example.com', display: '账号就绪' }
      ]);
      assert.deepEqual(card.windows.slice(3, 5), [
        { name: '账号顺序', display: 'c@example.com → b@example.com' },
        { name: '模型绑定', display: 'gemini-4-argon → c@example.com, b@example.com' }
      ]);
      assert.equal(card.windows.some(w => Object.hasOwn(w, 'used')), false);
    } finally {
      delete serverResponses['/api/accounts'];
      delete serverResponses['/api/cooldowns'];
      setup.remove();
    }
  });
});

describe('AI Studio sign-in contract for Agent2API and Magpie', () => {
  it('keeps dynamic account lists off the static prompts and returns a submitted API key', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-studio-login-contract-'));
    const previous = process.env.AI_STUDIO_DATA_DIR;
    process.env.AI_STUDIO_DATA_DIR = dataDir;
    try {
      const plugin = await AIStudioPlugin({});
      const agent = await AIStudioPlugin({ project: { id: 'agent2api' } });
      assert.deepEqual(emptyStaticSelects(plugin.auth.methods), []);
      assert.deepEqual(emptyStaticSelects(agent.auth.methods), []);

      // Labels change in a container and on an unsupported architecture. Connect and the
      // direct browser flow are the ask() methods that do not collect a proxy.
      const dynamicAccountMethods = methods => methods.filter(item =>
        typeof item.ask === 'function' && !item.prompts.some(prompt => prompt.key === 'proxy'));
      const methods = dynamicAccountMethods(plugin.auth.methods);
      const hostedMethods = dynamicAccountMethods(agent.auth.methods);
      assert.equal(methods.length, 2);
      assert.equal(hostedMethods.length, 2);
      for (const method of methods) {
        const hosted = hostedMethods.find(item => item.label === method.label);
        assert.ok(hosted);
        assert.equal(method.prompts[0].key, 'dynamic_prompt');
        assert.equal(method.prompts[0].condition(), false);
        assert.equal(method.prompts.some(prompt => prompt.key === 'account'), false);
        assert.equal(magpiePassesInputs(method), true);
        assert.deepEqual(hosted.prompts, []);
        const shown = [{ key: 'account', type: 'select', label: '选择 Google 账号', options: [{ value: 'a@example.com', label: 'a@example.com' }] }];
        const kept = retainAnswered(method, shown, await resolvePrompts(method, { account: 'a@example.com' }), { account: 'a@example.com' });
        assert.equal(kept.some(prompt => prompt.key === 'account'), true);
      }

      const api = plugin.auth.methods.find(item => item.type === 'api');
      const key = apiKeyField(api);
      assert.equal(api.prompts[0].key, 'baseURL');
      assert.equal(key.type, 'password');
      assert.equal(key.message, 'AIStudio2API API key');
      assert.equal(multilineKeyLabel(api), false);
      assert.equal(key.validate('  studio-key  '), undefined);
      assert.equal(key.validate(''), 'API key must not be empty');
      assert.deepEqual(await api.authorize({ baseURL: 'http://127.0.0.1:2048' }), {
        type: 'success',
        metadata: { mode: 'studio', managed: false, baseURL: 'http://127.0.0.1:2048/v1' }
      });
      assert.deepEqual(await api.authorize({ baseURL: 'http://127.0.0.1:2048', key: '  studio-key  ' }), {
        type: 'success',
        key: 'studio-key',
        metadata: { mode: 'studio', managed: false, baseURL: 'http://127.0.0.1:2048/v1' }
      });
      // The AIStudio2API instance may run on the Docker host while the plugin runs in a container.
      assert.deepEqual(await api.authorize({ baseURL: 'http://host.docker.internal:2048', key: 'studio-key' }), {
        type: 'success',
        key: 'studio-key',
        metadata: { mode: 'studio', managed: false, baseURL: 'http://host.docker.internal:2048/v1' }
      });
      // A LAN address still needs the explicit opt-in; it reaches the same validator as Web.
      assert.match(api.prompts[0].validate('http://192.168.1.5:2048'), /allowInsecureBaseURL/);
      const insecure = await AIStudioPlugin({}, { allowInsecureBaseURL: true });
      const insecureApi = insecure.auth.methods.find(item => item.type === 'api');
      assert.equal(insecureApi.prompts[0].validate('http://192.168.1.5:2048'), undefined);
      assert.deepEqual(await insecureApi.authorize({ baseURL: 'http://192.168.1.5:2048', key: 'studio-key' }), {
        type: 'success',
        key: 'studio-key',
        metadata: { mode: 'studio', managed: false, baseURL: 'http://192.168.1.5:2048/v1' }
      });
      assert.equal((await api.authorize({ key: 'bad\nkey' })).type, 'failed');
    } finally {
      if (previous === undefined) delete process.env.AI_STUDIO_DATA_DIR;
      else process.env.AI_STUDIO_DATA_DIR = previous;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
