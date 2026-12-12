import { normalizeBaseURL, credentials, forward, makeOpenAIError, UNREACHABLE_HEADER, PLUGIN_ICON } from './backend.mjs';
import { createHash } from 'node:crypto';
import { acquireStudioUse, holdStudioResponse, watchStudioUpdates } from './studio-updates.mjs';
import { localStudio, ensureStudio as ensureStudioBackend, useStudioBinary, validateStudioBinary, studioAdmin, studioAccounts, studioLogin, studioImportCookie, parseStudioCookieInput, normalizeStudioProxy, studioProxy, studioCommand, validateProxy, isConnectRefused, PROXY_SOURCES, proxySourceLabel, downloadProxy, redactProxy, studioDataDir, studioAutoUpdates, readStudioConfig, checkStudioHealth, setupStep, camoufoxState, readStudioEnv, parseAccountOrder, validateAccountOrder, parseModelAccounts, validateModelAccounts, studioAccountsDisabled } from './studio-native.mjs';
import { registerMagpieCleanup } from './cleanup.mjs';
import { openProgressPage } from './studio-page.mjs';
import { openStudioConnect } from './studio-connect.mjs';
import { supportsOfficialStudio, unsupportedStudioMessage } from './studio-upstream.mjs';
import { isContainerEnv, dockerProxyHint } from './proc.mjs';
import { parseAuthuser, dynamicAskPrompts, apiKeyPrompt, extractApiKey } from './setup.mjs';
import { t, isChinese, labelFields, messageFields, hintFields, textFor, currentLocale } from './i18n.mjs';

export const STUDIO_ID = 'ai-studio';
export const STUDIO_BASE = 'http://127.0.0.1:2048/v1';

const STUDIO_EXCLUDE = /(?:image|nano-banana|tts|audio|live|transcribe|robotics|research|video|music|canvas)/i;
// Catalog capabilities of models made for images, speech or live sessions. Such a model can be
// marked chat_model and named like a text model too (gemini-omni-*), so the name can't tell.
const NON_TEXT_CAPS = ['image_route', 'speech_route', 'live_route', 'aspect_ratio', 'output_resolution', 'interactions_api', 'transcription_output'];
// Of those, the ones an image model (image_route) has. Such a model is listed for Magpie's image
// generation (one with any other is left out still): on Gemini's own API (@ai-sdk/google), as
// Magpie draws only with a plugin's Gemini image model there, asking generateContent for images
// (see forward). Magpie keeps it in its chat model lists too, if it is ticked there.
// interactions_api is one of them. AIStudio2API v0.4.0 stamps it on image models the AI Studio
// page routes through Interactions (gemini-nano-banana-3, Nano Banana 3) while generateContent
// still draws. A model that is not image_route keeps interactions_api as a reason to leave it
// out, unless it is a Deep Research agent.
const IMAGE_CAPS = new Set(['image_route', 'aspect_ratio', 'output_resolution', 'interactions_api']);
// The aspect ratios of an image model whose catalog entry lists none (capability_options
// .image_aspect_ratios), as the service takes them then (openAIImageAspectRatios).
const DEFAULT_ASPECTS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const ASPECT = /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/;
// The image models each backend's last list named (listStudioModels), with their aspect ratios,
// for the requests on Gemini's API (imageModelOf); asked again once this old.
const IMAGE_CATALOG_MS = 10 * 60 * 1000;
const imageCatalogs = new Map();
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

// Magpie waits 10 minutes for a sign-in once authorize returns (signInTimeout), downloads and the
// login window included, and doesn't stop the callback when it gives up: the callback ends a
// little before, saying so, and the service's login window closes with its request.
const SIGN_IN_BUDGET_MS = 10 * 60 * 1000 - 20 * 1000;
// How long the question which account to sign in waits for the service to start: Magpie gives
// the question a minute, with nothing on screen. A start that takes longer (an update to
// download) goes on behind a new account's sign-in, whose progress page shows it.
const ASK_WAIT_MS = 15 * 1000;
// Agent2API bounds method.ask at 10s and closes that RPC's fetch context when it returns.
// A start left running there keeps failing after the close, and the connect page joins the same
// shared promise. The shorter cap only covers listing accounts on a service that is already up.
const AGENT2API_ASK_WAIT_MS = 8 * 1000;
const STUDIO_CHAT_URL = 'https://aistudio.google.com/prompts/new_chat';
// A progress page stays up this long after its sign-in ends, to say how it ended.
const PAGE_LINGER_MS = 2 * 60 * 1000;
// AdminAccount.state as the account list shows it. The plain hint is English;
// hints.zh is the existing Chinese, which Magpie shows for zh and zh-TW.
const STATE_TEXT = {
  ready: ['Ready', '账号就绪'],
  busy: ['In use', '使用中'],
  cooldown: ['Cooling down', '冷却中'],
  auth_required: ['Needs to sign in again', '需要重新登录'],
  restricted: ['Service restricted', '服务受限'],
  unavailable: ['Temporarily unavailable', '暂时不可用'],
  disabled: ['Disabled', '已停用']
};
const ADD_ACCOUNT = ['Add an account and connect (recommended)', '添加账号并连接（推荐）'];
const COOKIE_DESKTOP = ['Sign in by pasting a Cookie (for headless / remote environments)', '通过粘贴 Cookie 登录（无头 / 远程环境适用）'];
const COOKIE_CONTAINER = ['Paste a Cookie (recommended for Docker / remote servers)', '粘贴 Cookie 无头登录（Docker / 远程服务器推荐）'];

function lateMessage() {
  return t(
    'Magpie stopped waiting after 10 minutes. Anything already downloaded is kept, and signing in again continues from there.',
    '超过了 Magpie 等登录的 10 分钟。已经下载的部分会保留，再登录一次会接着来。'
  );
}

function loginWindowText() {
  return t(
    'The first sign-in downloads the Camoufox browser used for login (about 1.3 GB). The window can take a few minutes to appear, and nothing here changes while that happens.\nThe sign-in window is separate from the browser you normally use. Magpie waits at most 10 minutes (the download counts). Sign in promptly; you can close the sign-in window when you are done.',
    '第一次登录要先下载登录用的浏览器 Camoufox（约 1.3 GB），可能要等几分钟窗口才出现，期间这里没有变化，请耐心等待。\n登录窗口是独立的，不影响你平时用的浏览器。Magpie 最多等 10 分钟（下载的时间也算在内），请尽快在窗口里登录；完成后可以关掉登录窗口。'
  );
}

function loginSteps() {
  const windowText = loginWindowText();
  return isChinese()
    ? `${windowText}\n想加更多 Google 账号，再来一次即可，每个账号一张卡片。`
    : `${windowText}\nTo add another Google account, do this again. Each account gets its own card.`;
}

function studioCookieSteps(loginURL) {
  return t(
    `1. Open Google AI Studio in your own browser and finish signing in:\n${loginURL}\n2. Open developer tools (F12) → Network, filter for aistudio.google.com or reload the page\n3. Select any request to aistudio.google.com → Request Headers → copy the full cookie line (do not copy entries one by one from the Application panel). A Cookie-Editor JSON export or Netscape cookies.txt also works\n4. Paste it here and submit. The plugin checks it headlessly through the local AIStudio2API and saves the account (no 127.0.0.1 browser page, and no 1.3 GB Camoufox download)`,
    `1. 用自己的浏览器打开 Google AI Studio 并完成登录：\n${loginURL}\n2. 打开开发者工具（F12）→ Network（网络），筛选 aistudio.google.com 或刷新页面\n3. 选中任意发往 aistudio.google.com 的请求 → Request Headers → 复制 cookie 一行的完整值（不要从 Application 面板逐条复制）；也可粘贴 Cookie-Editor 导出的 JSON 或 Netscape cookies.txt\n4. 回到此处粘贴并提交；插件会通过本地 AIStudio2API 无头校验并写入账号（无需打开 127.0.0.1 浏览器页面，也无需下载 1.3 GB Camoufox）`
  );
}

function setupProxyHint() {
  return t(
    'If GitHub cannot be reached, set a proxy in the plugin option studio.proxy or the AI_STUDIO_PROXY environment variable, then sign in again.',
    '连不上 GitHub 时，请先在插件选项 studio.proxy 或环境变量 AI_STUDIO_PROXY 里设置代理，再重新登录。'
  );
}

function pageLine() {
  return t(
    'Download and sign-in progress is on the browser page that just opened. If it did not open, copy the link below into a browser.',
    '下载和登录的进度显示在刚打开的浏览器页面里；没有自动打开的话，把下面的链接复制到浏览器里打开。'
  );
}

function stateLabel(state) {
  const pair = STATE_TEXT[state];
  if (pair) return t(pair[0], pair[1]);
  return state || t('Temporarily unavailable', '暂时不可用');
}

function stateHint(state) {
  const pair = STATE_TEXT[state];
  if (!pair) {
    const text = state || '';
    return text ? { hint: text, hints: { zh: text } } : { hint: '' };
  }
  return hintFields(pair[0], pair[1]);
}

function signInHow() {
  return t(
    'In Magpie, sign in to Google AI Studio and choose "Add an account and connect (recommended)"',
    '在 Magpie 里登录 Google AI Studio，选「添加账号并连接（推荐）」'
  );
}
// The choice of a new account among the local service's (whose ids are emails, so none is this)
const NEW_ACCOUNT = '+new';

const KNOWN_STUDIO_NESTED = new Set([
  'baseURL',
  'allowTools',
  'allowImages',
  'imageModels',
  'contextLimit',
  'outputLimit',
  'requestTimeoutMs',
  'modelTimeoutMs',
  'proxy',
  'accountOrder',
  'modelAccounts',
  'stripCitations',
  'allowInsecureBaseURL'
]);

export function studioSettings(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Plugin options must be an object');
  }

  let allowTools = true;
  if (options.allowTools !== undefined) {
    if (typeof options.allowTools !== 'boolean') {
      throw new Error('Invalid option allowTools: must be a boolean');
    }
    allowTools = options.allowTools;
  }

  // On unless turned off: AI Studio's chat models read a chat's images (seen on AIStudio2API
  // 0.2.17). Gemini Web keeps it off by default (settings), as gemini-3.6-flash there never
  // answered a chat with an image, each of two times.
  let allowImages = true;
  if (options.allowImages !== undefined) {
    if (typeof options.allowImages !== 'boolean') {
      throw new Error('Invalid option allowImages: must be a boolean');
    }
    allowImages = options.allowImages;
  }

  let requestTimeoutMs = 30 * 60 * 1000;
  if (options.requestTimeoutMs !== undefined) {
    if (!Number.isInteger(options.requestTimeoutMs) || options.requestTimeoutMs <= 0) {
      throw new Error('Invalid option requestTimeoutMs: must be a positive integer');
    }
    requestTimeoutMs = options.requestTimeoutMs;
  }

  let modelTimeoutMs = 10000;
  if (options.modelTimeoutMs !== undefined) {
    if (!Number.isInteger(options.modelTimeoutMs) || options.modelTimeoutMs <= 0) {
      throw new Error('Invalid option modelTimeoutMs: must be a positive integer');
    }
    modelTimeoutMs = options.modelTimeoutMs;
  }

  // Shared with the Web plugin: plain HTTP to a non-local host is off unless explicitly allowed.
  let allowInsecureBaseURL = false;
  if (options.allowInsecureBaseURL !== undefined) {
    if (typeof options.allowInsecureBaseURL !== 'boolean') {
      throw new Error('Invalid option allowInsecureBaseURL: must be a boolean');
    }
    allowInsecureBaseURL = options.allowInsecureBaseURL;
  }

  let imageModels = true;
  let baseURL = STUDIO_BASE;
  let proxy;
  let accountOrder;
  let modelAccounts;
  let explicitContextLimit = null;
  let explicitOutputLimit = null;

  if (options.studio !== undefined) {
    if (!options.studio || typeof options.studio !== 'object' || Array.isArray(options.studio)) {
      throw new Error('Invalid option studio: must be an object');
    }
    for (const key of Object.keys(options.studio)) {
      if (!KNOWN_STUDIO_NESTED.has(key)) {
        throw new Error(`Unknown studio option: ${key}`);
      }
    }

    const s = options.studio;
    if (s.stripCitations !== undefined && s.stripCitations !== false) {
      throw new Error('Invalid option stripCitations: AI Studio citations cannot be stripped (must be false)');
    }

    if (s.allowInsecureBaseURL !== undefined) {
      if (typeof s.allowInsecureBaseURL !== 'boolean') {
        throw new Error('Invalid option studio.allowInsecureBaseURL: must be a boolean');
      }
      allowInsecureBaseURL = s.allowInsecureBaseURL;
    }
    if (s.baseURL !== undefined) {
      baseURL = normalizeBaseURL(s.baseURL, { allowInsecureBaseURL });
    }
    if (s.proxy !== undefined) {
      proxy = validateProxy(s.proxy);
    }
    if (s.accountOrder !== undefined) {
      accountOrder = validateAccountOrder(s.accountOrder);
    }
    if (s.modelAccounts !== undefined) {
      modelAccounts = validateModelAccounts(s.modelAccounts);
    }
    if (s.allowTools !== undefined) {
      if (typeof s.allowTools !== 'boolean') {
        throw new Error('Invalid option studio.allowTools: must be a boolean');
      }
      allowTools = s.allowTools;
    }
    if (s.allowImages !== undefined) {
      if (typeof s.allowImages !== 'boolean') {
        throw new Error('Invalid option studio.allowImages: must be a boolean');
      }
      allowImages = s.allowImages;
    }
    if (s.imageModels !== undefined) {
      if (typeof s.imageModels !== 'boolean') {
        throw new Error('Invalid option studio.imageModels: must be a boolean');
      }
      imageModels = s.imageModels;
    }
    if (s.requestTimeoutMs !== undefined) {
      if (!Number.isInteger(s.requestTimeoutMs) || s.requestTimeoutMs <= 0) {
        throw new Error('Invalid option studio.requestTimeoutMs: must be a positive integer');
      }
      requestTimeoutMs = s.requestTimeoutMs;
    }
    if (s.modelTimeoutMs !== undefined) {
      if (!Number.isInteger(s.modelTimeoutMs) || s.modelTimeoutMs <= 0) {
        throw new Error('Invalid option studio.modelTimeoutMs: must be a positive integer');
      }
      modelTimeoutMs = s.modelTimeoutMs;
    }
    if (s.contextLimit !== undefined) {
      if (!Number.isInteger(s.contextLimit) || s.contextLimit <= 0) {
        throw new Error('Invalid option studio.contextLimit: must be a positive integer');
      }
      explicitContextLimit = s.contextLimit;
    }
    if (s.outputLimit !== undefined) {
      if (!Number.isInteger(s.outputLimit) || s.outputLimit <= 0) {
        throw new Error('Invalid option studio.outputLimit: must be a positive integer');
      }
      explicitOutputLimit = s.outputLimit;
    }
    if (explicitContextLimit !== null && explicitOutputLimit !== null && explicitOutputLimit > explicitContextLimit) {
      throw new Error('Invalid option studio.outputLimit: cannot exceed contextLimit');
    }
  }

  return {
    baseURL,
    allowInsecureBaseURL,
    allowTools,
    allowImages,
    imageModels,
    requestTimeoutMs,
    modelTimeoutMs,
    proxy,
    accountOrder,
    modelAccounts,
    stripCitations: false,
    nativeThinking: true,
    explicitContextLimit,
    explicitOutputLimit
  };
}

// Use the backend's usage-page rates, including cached input and whole-request context tiers.
// Missing or malformed prices stay unknown; the model list remains usable on older backends.
function studioModelCost(value) {
  const valid = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const rate = p => p && ['input', 'output', 'cache_read'].every(k => valid(p[k]));
  if (!rate(value)) return undefined;
  const tiers = value.tiers ?? [];
  if (!Array.isArray(tiers) || tiers.some((p, i) => !rate(p) || !Number.isSafeInteger(p.above) || p.above <= (i ? tiers[i - 1].above : 0))) return undefined;
  return {
    preferred: true, input: value.input, output: value.output,
    cache: { read: value.cache_read, write: 0 },
    ...(tiers.length ? { tiers: tiers.map(p => ({ above: p.above, input: p.input, output: p.output, cache_read: p.cache_read, cache_write: 0 })) } : {})
  };
}

export async function listStudioModels(c, opts, modelCost = false) {
  const url = `${c.baseURL}/models`;
  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${c.key}`,
        'Accept': 'application/json'
      },
      redirect: 'error',
      signal: AbortSignal.timeout(opts.modelTimeoutMs)
    });
  } catch (err) {
    const error = new Error('Failed to reach AI Studio backend models endpoint: ' + (err?.message || err));
    error.status = 502;
    error.unreachable = true;
    throw error;
  }

  if (!res.ok) {
    const error = new Error(`Failed to list AI Studio models: HTTP ${res.status}`);
    error.status = res.status;
    if (res.status === 401) {
      error.signIn = 'expired';
    }
    throw error;
  }

  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error('Invalid models response: failed to parse JSON');
  }

  if (!body || typeof body !== 'object' || !Array.isArray(body.data)) {
    throw new Error('Invalid models response: expected data array');
  }

  const result = Object.create(null);
  const seen = new Set();
  const images = new Map();
  // A model no enabled account's subscription covers is listed without channels, and calls to it
  // get a 403. A backend that lists no channels at all is older than that rule: keep its models.
  const listsChannels = body.data.some(item => Array.isArray(item?.channels));

  for (const item of body.data) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
      throw new Error('Invalid model entry in response: expected object with string id');
    }
    const id = item.id;
    if (!id || CONTROL_CHARS.test(id)) {
      throw new Error('Invalid model entry in response: invalid id format');
    }
    const caps = item.capabilities && typeof item.capabilities === 'object' ? item.capabilities : {};
    // Deep Research agents (deep-research-*) are interaction_route models that AIStudio2API
    // serves on /chat/completions via CreateInteraction + GetInteractionStream, without tool calls.
    const researches = id.startsWith('deep-research-') && caps.interaction_route === true;
    if (!id.startsWith('gemini-') && !researches) continue;
    // Build assistant models inject Google's coding-agent prompt and do not expose
    // ordinary function calling. Keep them out of this general-purpose provider.
    if (/-build$/i.test(id)) continue;

    const methods = Array.isArray(item.supported_generation_methods) ? item.supported_generation_methods : [];
    if (!methods.includes('generateContent')) continue;

    if (caps.chat_model !== true || caps.assistant_route === true) continue;
    // An image model is named for images, and a Deep Research agent for research, so the name
    // filter is for the others only.
    const draws = caps.image_route === true;
    if (draws ? !opts.imageModels : !researches && STUDIO_EXCLUDE.test(id)) continue;
    if (NON_TEXT_CAPS.some(cap => caps[cap] === true && !(draws && IMAGE_CAPS.has(cap)) && !(researches && cap === 'interactions_api'))) continue;
    if (listsChannels && !(Array.isArray(item.channels) && item.channels.length > 0)) continue;

    if (seen.has(id)) continue;
    seen.add(id);

    const upstreamInput = Number.isInteger(item.input_token_limit) && item.input_token_limit > 0
      ? item.input_token_limit
      : 1000000;
    const upstreamOutput = Number.isInteger(item.output_token_limit) && item.output_token_limit > 0
      ? item.output_token_limit
      : 8192;

    let context = opts.explicitContextLimit ? Math.min(upstreamInput, opts.explicitContextLimit) : upstreamInput;
    let output = opts.explicitOutputLimit ? Math.min(upstreamOutput, opts.explicitOutputLimit) : upstreamOutput;
    output = Math.min(output, context);

    const toolcall = Boolean(opts.allowTools && caps.function_declarations === true);
    const reasoning = Boolean(caps.thinking === true || caps.thinking_level === true);
    // Newer catalogs expose each model's supported levels; older external services do not.
    // AIStudio2API 0.3.7 calls Hydrogen's top level extra_high; Magpie's reasoning_effort name is xhigh.
    const levels = Array.isArray(item.thinking_levels)
      ? item.thinking_levels
        .map(level => level === 'extra_high' || level === 'xhigh' ? 'xhigh' : level)
        .filter(level => ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(level))
      : ['minimal', 'low', 'medium', 'high'];
    const variants = caps.thinking_level === true ? Object.fromEntries(levels.map(level => [level, {}])) : {};
    // An image model takes images to edit or draw from, which allowImages (images in a chat on
    // chat completions) doesn't cover.
    const image = draws || Boolean(opts.allowImages && caps.media_resolution === true);
    if (draws) {
      const listed = item.capability_options?.image_aspect_ratios;
      const aspects = Array.isArray(listed) ? listed.filter(r => typeof r === 'string' && ASPECT.test(r)) : [];
      images.set(id, aspects.length > 0 ? aspects : DEFAULT_ASPECTS);
    }

    result[id] = {
      id,
      providerID: STUDIO_ID,
      name: item.name || id,
      api: {
        id,
        url: c.baseURL,
        npm: draws ? '@ai-sdk/google' : '@ai-sdk/openai-compatible'
      },
      limit: {
        context,
        output
      },
      capabilities: {
        temperature: !researches,
        reasoning,
        attachment: image,
        toolcall,
        input: {
          text: true,
          image
        },
        output: {
          text: true,
          image: draws
        }
      },
      cost: (modelCost ? studioModelCost(item.estimated_cost) : undefined) ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
      options: {},
      headers: {},
      variants,
      status: 'active'
    };
  }

  if (Object.keys(result).length === 0) {
    throw new Error('No usable Gemini models found in AI Studio response');
  }

  imageCatalogs.set(catalogKey(c), { images, at: Date.now() });
  return result;
}

function catalogKey(c) {
  return `${c.baseURL}\n${c.key}`;
}

// imageModelOf is the aspect ratios of the image model id, which a request on Gemini's API names
// (see forward), as the backend's list says, asking it again once its last is old: null for a
// model that isn't one. When the list can't be had again, its last still holds; with none, what
// the model is isn't known, and the list's error is thrown for forward to answer with.
async function imageModelOf(c, opts, id) {
  const key = catalogKey(c);
  const cached = imageCatalogs.get(key);
  if (!cached || Date.now() - cached.at > IMAGE_CATALOG_MS) {
    try {
      await listStudioModels(c, opts);
    } catch (err) {
      if (!cached) throw err;
    }
  }
  return imageCatalogs.get(key).images.get(id) ?? null;
}

function sameBackend(c, local) {
  return c.key === local.apiKey && c.baseURL === local.baseURL;
}

function managedMismatch() {
  const err = new Error('Managed AI Studio key or baseURL mismatch; please re-authenticate');
  err.signIn = 'expired';
  return err;
}

// Magpie keeps the list it already has, and does not log an error, when a models hook
// returns one marked magpie.fellBack. The models it passed in are copied so that mark is
// not written onto its own object.
function keptModelList(models) {
  const kept = Object.create(null);
  if (models && typeof models === 'object') Object.assign(kept, models);
  kept[Symbol.for('magpie.fellBack')] = true;
  return kept;
}

// staleManagedSignIn says whether a managed sign-in names a key or URL the local service no
// longer has. Without a local setup there is nothing to tell by: the request finds out when it
// reaches the service, which is installed again if it is down. Unusable credentials are left to
// forward(), which answers them as an expired sign-in.
function staleManagedSignIn(auth, opts) {
  const local = localStudio(opts);
  if (!local) return false;
  let c;
  try {
    c = credentials(auth, opts);
  } catch {
    return false;
  }
  return !sameBackend(c, local);
}

async function forwardManagedStudio(input, init, getAuth, opts) {
  const retryInput = input instanceof Request ? input.clone() : input;
  const forwardOpts = {
    ...opts,
    nativeThinking: true,
    stripCitations: false,
    imageModel: opts.imageModels ? (c, id) => imageModelOf(c, opts, id) : undefined
  };
  const auth = await getAuth();
  if (auth?.metadata?.managed === true && staleManagedSignIn(auth, opts)) {
    return makeOpenAIError(401, 'Managed AI Studio key or baseURL changed; sign in to AI Studio again');
  }
  const callerSignal = input instanceof Request ? input.signal : init?.signal;
  const release = auth?.metadata?.managed
    ? await acquireStudioUse({ ...opts, signal: callerSignal }) : () => {};
  try {
    let res = await forward(input, init, getAuth, forwardOpts);
    if (res.headers.get(UNREACHABLE_HEADER) === 'unreachable' && !callerSignal?.aborted && auth?.metadata?.managed) {
      try {
        await ensureStudio({ ...opts, proxy: opts.proxy });
        if (!callerSignal?.aborted) {
          const retried = await forward(retryInput, init, getAuth, forwardOpts);
          await res.body?.cancel();
          res = retried;
        }
      } catch {
        // Return the original connection error if the service cannot restart.
      }
    }
    return auth?.metadata?.managed ? holdStudioResponse(res, release, callerSignal) : res;
  } catch (err) { release(); throw err; }
}

// accountSignIn is the Magpie sign-in for one Google account of the local service: the service's
// key, with the account's id for its usage card and its email (the account's label, or its id,
// which upstream makes the lowercased email), which names the card and keeps each account a
// sign-in of its own, as Gemini Web's are. The service still picks the account for each request
// itself (fill-first): a sign-in can't pin one.
function accountSignIn(local, account) {
  return {
    type: 'success',
    key: local.apiKey,
    metadata: { mode: 'studio', managed: true, baseURL: local.baseURL, account: account.id, email: labelOf(account) }
  };
}

const SERVING_STATES = new Set(['ready', 'busy', 'cooldown']);
const labelOf = a => String(a.label || a.id);

function needsVerification(account) {
  // Before AIStudio2API v0.3.14 only the verification URL distinguished this restriction.
  return account.state === 'restricted' && (account.verification_required === true ||
    (account.verification_required === undefined && /https:\/\/aistudio\.google\.com\/verify-account(?:$|[?#\s，。）])/.test(account.message)));
}

async function refreshVerification(local, id, signal) {
  const release = await acquireStudioUse({ dataDir: local.dataDir, timeoutMs: 0 });
  try {
    // The synchronous refresh checks verification on the resident worker. The /verify
    // endpoint opens a browser window even when the host is just polling in the background.
    const { account } = await studioAdmin(local, 'POST', `/api/accounts/${encodeURIComponent(id)}/refresh`, null, { signal, timeoutMs: 8000 });
    if (account?.id !== id || typeof account.state !== 'string' || !account.state) return null;
    if (account.verification_required === true && SERVING_STATES.has(account.state)) return null;
    return account;
  } finally { release(); }
}

// Magpie calls usage for both the refresh button and periodic reads. Share overlapping
// checks, and let a second ask inside Magpie's one-minute cache interval retry early.
async function recheckVerification(local, account, checks, cardKey, listedAt, signal) {
  if (signal.aborted || !needsVerification(account) || typeof account.id !== 'string' || !account.id) return account;
  const key = `${local.origin}/${account.id}`;
  const now = Date.now();
  const previous = checks.get(key);
  // Magpie caches by card. A group and a single-account card may poll on different schedules.
  const asks = previous?.asks ?? new Map();
  const sinceAsk = now - asks.get(cardKey);
  asks.set(cardKey, now);
  if (previous) {
    // A card can arrive here with a list it requested before another card's check finished.
    if (previous.completedAt === undefined || listedAt <= previous.completedAt) return (await previous.result) ?? account;
    if (now < previous.retryAt && !(sinceAsk >= 2000 && sinceAsk < 60000)) return account;
  }
  if (account.transition) return account;

  const entry = { asks, result: refreshVerification(local, account.id, signal).catch(() => null) };
  checks.set(key, entry);
  const fresh = await entry.result;
  entry.completedAt = performance.now();
  entry.retryAt = Date.now() + (fresh && !needsVerification(fresh) ? 2000 : 10 * 60000);
  return fresh ?? account;
}

async function recheckCardAccounts(local, selected, checks, cardKey, listedAt, callerSignal) {
  // Match the upstream batch concurrency, with one time budget for the whole card.
  const now = Date.now();
  for (const [key, entry] of checks) {
    if (entry.retryAt <= now && entry.completedAt < listedAt) checks.delete(key);
  }
  if (!selected.some(needsVerification) || callerSignal?.aborted) return selected;
  const timeout = AbortSignal.timeout(8000);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const refreshed = [...selected];
  const rows = selected.entries();
  async function worker() {
    for (const [i, account] of rows) refreshed[i] = await recheckVerification(local, account, checks, cardKey, listedAt, signal);
  }
  // A worker may have joined another card's check with a later deadline.
  const stopped = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  await Promise.race([Promise.all(Array.from({ length: Math.min(4, selected.length) }, worker)), stopped]);
  return refreshed.filter(account => account.enabled !== false);
}

// Keep identity and state visible in compact cards too; no used value, since this is not quota.
function accountStateWindow(account) {
  return { name: labelOf(account), display: stateLabel(account.state) };
}

// Magpie deduplicates cards by key + email. The sorted ID set keeps a batch stable across
// retries/order changes and distinguishes groups with the same first label and count.
export function accountGroupEmail(accounts) {
  const ids = [...new Set(accounts.map(a => a.id))].sort();
  const first = accounts.find(a => a.id === ids[0]);
  const identity = createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 16);
  return `${labelOf(first)} +${ids.length - 1} [${identity}]`;
}

// orderAccounts orders accounts by accountOrder (ACCOUNT_ORDER), keeping any unlisted accounts
// after the listed ones in their original order.
export function orderAccounts(accounts, accountOrder = '') {
  const order = parseAccountOrder(accountOrder);
  if (!order.length || !Array.isArray(accounts) || accounts.length <= 1) return Array.isArray(accounts) ? [...accounts] : [];
  const rank = new Map();
  order.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx);
  });
  return [...accounts].map((a, idx) => ({ a, idx })).sort((x, y) => {
    const rx = rank.get(x.a?.id);
    const ry = rank.get(y.a?.id);
    if (rx !== undefined && ry !== undefined) return rx - ry || x.idx - y.idx;
    if (rx !== undefined) return -1;
    if (ry !== undefined) return 1;
    return x.idx - y.idx;
  }).map(x => x.a);
}

// cooldownWindows is the usage card's windows for the pool's cooldowns (AdminCooldown, one for each
// account and model): one window a model, as full as the share of its accounts cooling down on it,
// so a full one is a model no account can serve now, and starting again when the first of them
// does. A cooldown with no model stands for all of an account's models.
export function cooldownWindows(cooldowns, accounts, now = Date.now(), options = {}) {
  const serving = accounts.filter(a => SERVING_STATES.has(a.state));
  const bindings = parseModelAccounts(options?.modelAccounts ?? '');
  const accountIds = new Set(accounts.map(a => a?.id).filter(Boolean));
  const effectiveBound = model => {
    if (!model) return null;
    const ids = bindings.get(model);
    if (!ids?.length) return null;
    const matched = ids.filter(id => accountIds.has(id));
    return matched.length ? new Set(matched) : null;
  };
  const byModel = new Map();
  for (const c of cooldowns) {
    const until = Date.parse(c?.until ?? '');
    if (!c || !accountIds.has(c.account_id) || !Number.isFinite(until) || until <= now) continue;
    const model = typeof c.model_id === 'string' ? c.model_id : '';
    const bound = effectiveBound(model);
    if (bound && !bound.has(c.account_id)) continue;
    const m = byModel.get(model) ?? { accounts: new Set(), until: Infinity, reasons: new Set() };
    m.accounts.add(c.account_id);
    m.until = Math.min(m.until, until);
    if (typeof c.reason === 'string' && c.reason.trim()) m.reasons.add(c.reason.trim());
    byModel.set(model, m);
  }
  const out = [];
  for (const [model, m] of byModel) {
    const bound = effectiveBound(model);
    const serves = serving.filter(a => (!bound || bound.has(a.id)) && (!model || !Array.isArray(a.models) || !a.models.length || a.models.includes(model))).length;
    const total = Math.max(serves, m.accounts.size);
    const [reason] = m.reasons;
    const why = m.reasons.size === 1 && reason.length <= 40 ? (isChinese() ? `：${reason}` : `: ${reason}`) : '';
    const cooling = isChinese()
      ? `${m.accounts.size}/${total} 个账号冷却中${why}`
      : `${m.accounts.size}/${total} ${m.accounts.size === 1 ? 'account' : 'accounts'} cooling down${why}`;
    out.push({
      name: model || t('All models', '所有模型'),
      used: Math.round((m.accounts.size / total) * 100),
      resetsAt: new Date(m.until).toISOString(),
      display: cooling
    });
  }
  return out.sort((a, b) => b.used - a.used || Date.parse(a.resetsAt) - Date.parse(b.resetsAt));
}

// accountProblemBits is the account's own error: verification required, its message, and a catalog
// error such as a region the exit does not support. A message that already says so is not repeated.
// The backend's own sentence is quoted as sent; only the hint this plugin adds follows the UI language.
function accountProblemBits(account) {
  const message = typeof account.message === 'string' ? account.message.trim() : '';
  const catalog = typeof account.catalog_error === 'string' ? account.catalog_error.trim() : '';
  const bits = [];
  if (account.verification_required && !/验证|verif/i.test(message)) {
    bits.push(t(
      'Google requires account verification before this account can use the Gemini API',
      'Google 要求先完成账户验证才能使用 Gemini API'
    ));
  }
  if (message) bits.push(message);
  if (catalog && !bits.some(bit => bit.includes(catalog))) bits.push(catalog);
  return bits;
}

function accountProblemDetail(account) {
  return accountProblemBits(account).join(isChinese() ? '；' : '; ');
}

// accountUsage is the usage card of one account of the local service: its own cooldowns, one
// window a model (or one for all its models), full until the cooldown ends; an account that can't
// serve says why instead.
export function accountUsage(account, cooldowns, now = Date.now()) {
  const user = labelOf(account);
  if (account.state === 'auth_required') {
    return { user, error: t(
      `This Google account needs to sign in again: ${signInHow()}, then choose this account`,
      `这个 Google 账号需要重新登录：${signInHow()}，再选这个账号`
    ), windows: [] };
  }
  if (!SERVING_STATES.has(account.state)) {
    const known = STATE_TEXT[account.state];
    const detail = accountProblemDetail(account);
    const error = isChinese()
      ? `这个 Google 账号${known ? known[1] : (account.state || '暂时不可用')}${detail ? `：${detail}` : ''}`
      : `This Google account is ${(known ? known[0] : (account.state || 'Temporarily unavailable')).toLowerCase()}${detail ? `: ${detail}` : ''}`;
    return { user, error, windows: [] };
  }
  const windows = [];
  for (const c of cooldowns) {
    const until = Date.parse(c?.until ?? '');
    if (c?.account_id !== account.id || !Number.isFinite(until) || until <= now) continue;
    const reason = typeof c.reason === 'string' ? c.reason.trim() : '';
    windows.push({
      name: typeof c.model_id === 'string' && c.model_id ? c.model_id : t('All models', '所有模型'),
      used: 100,
      resetsAt: new Date(until).toISOString(),
      display: reason && reason.length <= 40 ? t(`Cooling down: ${reason}`, `冷却中：${reason}`) : t('Cooling down', '冷却中')
    });
  }
  return { user, windows: [accountStateWindow(account), ...windows.sort((a, b) => Date.parse(a.resetsAt) - Date.parse(b.resetsAt))] };
}

// poolUsage is the usage card of the local service's accounts: they go by their labels (Google
// emails), with the ones that can't serve counted beside them. The service gives no allowance to
// show, only the models its accounts cool down on (see cooldownWindows); a pool none of whose
// accounts can serve until one signs in again is an error, since every request fails.
export function poolUsage(accounts, cooldowns, now = Date.now(), options = {}) {
  if (!accounts.length) {
    return { error: t(
      `The local AI Studio has no Google account yet: ${signInHow()}`,
      `本地 AI Studio 里还没有 Google 账号：${signInHow()}`
    ), windows: [] };
  }
  const isRoundRobin = String(options?.routingStrategy || '').trim().toLowerCase() === 'round-robin';
  const ordered = isRoundRobin
    ? accounts
    : orderAccounts(accounts, options?.accountOrder);
  const expired = ordered.filter(a => a.state === 'auth_required').length;
  const restricted = ordered.filter(a => a.state === 'restricted').length;
  const unavailable = ordered.filter(a => a.state === 'unavailable').length;
  const named = ordered.length > 1 ? `${labelOf(ordered[0])} +${ordered.length - 1}` : labelOf(ordered[0]);
  const notes = [];
  if (isChinese()) {
    if (expired) notes.push(`${expired} 个需要重新登录`);
    if (restricted) notes.push(`${restricted} 个服务受限`);
    if (unavailable) notes.push(`${unavailable} 个暂时不可用`);
  } else {
    if (expired) notes.push(`${expired} ${expired === 1 ? 'needs' : 'need'} to sign in again`);
    if (restricted) notes.push(`${restricted} service restricted`);
    if (unavailable) notes.push(`${unavailable} temporarily unavailable`);
  }
  const user = notes.length ? (isChinese() ? `${named}（${notes.join('，')}）` : `${named} (${notes.join(', ')})`) : named;
  if (!ordered.some(a => SERVING_STATES.has(a.state))) {
    const detailed = ordered.filter(account => accountProblemBits(account).length);
    const onlySignedOut = expired > 0 && !restricted && !unavailable && ordered.every(a => a.state === 'auth_required' || a.state === 'disabled' || a.enabled === false);
    const sep = isChinese() ? '；' : '; ';
    const lines = ordered.filter(a => !SERVING_STATES.has(a.state)).map(a => {
      const detail = accountProblemDetail(a);
      return `${labelOf(a)} ${stateLabel(a.state)}${detail ? `${isChinese() ? '：' : ': '}${detail}` : ''}`;
    });
    const joined = lines.join(sep);
    const error = detailed.length && !onlySignedOut
      ? (isChinese()
        ? `本地 AI Studio 的 Google 账号现在都不能生成：${joined}`
        : `No Google account on the local AI Studio can generate right now: ${joined}`)
      : expired
        ? t(
          `${expired} Google ${expired === 1 ? 'account needs' : 'accounts need'} to sign in again: ${signInHow()}, then choose the account to sign in again`,
          `${expired} 个 Google 账号都需要重新登录：${signInHow()}，再选要重新登录的账号`
        )
        : restricted
          ? t(
            `${restricted} Google ${restricted === 1 ? 'account is' : 'accounts are'} restricted by AI Studio. See each account's reason on the admin page`,
            `${restricted} 个 Google 账号受 AI Studio 服务限制；请在管理页查看各账号的原因`
          )
          : t('Every Google account on the local AI Studio is temporarily unavailable', '本地 AI Studio 的 Google 账号暂时都不可用');
    return { user, error, windows: [] };
  }
  return { user, windows: [...ordered.map(accountStateWindow), ...cooldownWindows(cooldowns, ordered, now, options)] };
}

// The backend prices its own request ledger per model (including cached input and long-context
// tiers). This is API-price equivalent usage, not a Google bill or remaining subscription quota.
// Today follows the Magpie host's local midnight, as the admin page follows its viewer's day.
export async function dailyUsageWindows(local, accounts, now = new Date()) {
  const labels = [...new Set(accounts.map(labelOf))];
  // The ledger filters labels, with commas as separators. Never fall back to an unscoped read.
  if (!labels.length || labels.some(label => !label.trim() || label.includes(','))) return [];
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  if (from >= now) return [];
  const query = new URLSearchParams({
    from: from.toISOString(), to: now.toISOString(), account: labels.join(','), bucket: 'auto', pairs: '0'
  });
  try {
    const report = await studioAdmin(local, 'GET', `/api/usage?${query}`, null, { timeoutMs: 3000 });
    const tokens = report?.totals?.total_tokens, cost = report?.cost;
    if (!Number.isSafeInteger(tokens) || tokens < 0 || !Number.isFinite(cost) || cost < 0 || !Array.isArray(report?.unpriced_models)) return [];
    const partial = report.unpriced_models.length > 0;
    const dollars = cost > 0 && cost < 0.01 ? '<$0.01' : `$${cost.toFixed(2)}`;
    const estimate = isChinese()
      ? (partial && cost === 0 ? '费用未计价' : `API 标价估算 ${dollars}${partial ? '（部分模型未计价）' : ''}`)
      : (partial && cost === 0 ? 'not priced' : `API list price about ${dollars}${partial ? ' (some models are not priced)' : ''}`);
    const count = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(tokens);
    return [{ name: t('Today (local)', '今日用量（本地）'), display: `${count} tokens · ${estimate}` }];
  } catch {
    // Older backends and failed reads leave the account/cooldown card intact, never a fake zero.
    return [];
  }
}

// proxyLine says which proxy the local service goes out through, where that comes from, a saved
// one set aside for another, and what it takes for the one set to apply (see studioProxy).
function proxyLineEn(proxy, local, commands) {
  const named = p => p || 'no proxy';
  const restart = commands
    ? `restart the local service (${studioCommand('stop', { dataDir: local.dataDir })}; the next request starts it)`
    : 'stop and start the local service again (see the plugin readme)';
  let line = `${named(proxy.active)} (${proxySourceLabel(proxy.source)})`;
  if (proxy.overridden === 'unknown') {
    line += `; the admin page saved ${named(proxy.saved)}, but the environment variables from when the service started override it (a service the previous plugin started does this). After you ${restart} it should follow the admin page. If Magpie starts it again and it is still overridden, check the plugin option studio.proxy and the environment variable AI_STUDIO_PROXY`;
    return line;
  }
  if (proxy.source === 'legacy') {
    return `${line}. If it came from the environment at startup (for example HTTPS_PROXY in Magpie or a terminal), ${restart} and it will stop using that and follow the admin page instead. If it came from system proxy settings, a restart still uses it`;
  }
  if (proxy.pending === 'restart') {
    line += `; ${proxySourceLabel(proxy.wantedSource)} is set to ${named(proxy.wanted)}, which applies after you ${restart}`;
  } else if (proxy.pending === 'generation') {
    line += proxy.source === 'unknown'
      ? '; the admin page has a change that is not applied yet. Restart the service on the admin page to apply it'
      : `; ${named(proxy.wanted)} saved on the admin page applies after you restart the service there`;
  }
  if (proxy.overridden) {
    const by = proxySourceLabel(proxy.overridden);
    line += `; ${proxy.saved} saved on the admin page is overridden by ${by} and will not apply. To use it, remove ${by}, then ${restart}`;
  }
  return line;
}

export function proxyLine(proxy, local, { commands = true } = {}) {
  if (!isChinese()) return proxyLineEn(proxy, local, commands);
  const named = p => p || '不走代理';
  const restart = commands ? `重启本地服务（${studioCommand('stop', { dataDir: local.dataDir })}，下一次请求会自动启动）` : '停止并重新启动本地服务（操作步骤见插件说明）';
  let line = `${named(proxy.active)}（${PROXY_SOURCES[proxy.source]}）`;
  if (proxy.overridden === 'unknown') {
    line += `；管理页保存的是 ${named(proxy.saved)}，但服务启动时的环境变量盖住了它（旧版插件启动的服务会这样）。${restart}后应按管理页设置生效；如果由 Magpie 再次启动后仍被盖住，检查插件选项 studio.proxy 和环境变量 AI_STUDIO_PROXY`;
    return line;
  }
  if (proxy.source === 'legacy') {
    return `${line}。如果它来自启动时的环境变量（例如 Magpie 或终端里的 HTTPS_PROXY），${restart}后就不再使用它，改按管理页设置；如果来自系统代理设置，重启后仍会使用`;
  }
  if (proxy.pending === 'restart') {
    line += `；${PROXY_SOURCES[proxy.wantedSource]}设置的是 ${named(proxy.wanted)}，${restart}后生效`;
  } else if (proxy.pending === 'generation') {
    line += proxy.source === 'unknown'
      ? '；管理页有改动还没生效，在管理页重启服务后生效'
      : `；管理页保存的 ${named(proxy.wanted)} 要在管理页重启服务后生效`;
  }
  if (proxy.overridden) {
    const by = PROXY_SOURCES[proxy.overridden];
    line += `；管理页保存的 ${proxy.saved} 被 ${by} 覆盖，不会生效。要改用它，先去掉 ${by}，再${restart}`;
  }
  return line;
}

// serviceWindows are the usage card's lines about the local service itself: the proxy it goes out
// through (when it could be read), account ordering / model bindings (when configured), and where
// its admin page is. Omit used: these are text, not allowance readings; used: 0 makes Magpie draw
// misleading "100% remaining" meters (#34).
function serviceWindows(local, proxy, routing = {}) {
  const windows = [];
  if (proxy) windows.push({ name: t('Proxy exit', '代理出口'), display: proxyLine(proxy, local, { commands: false }) });
  if (String(routing?.routingStrategy || '').trim().toLowerCase() !== 'round-robin') {
    const order = parseAccountOrder(routing?.accountOrder || '');
    if (order.length) {
      windows.push({ name: t('Account order', '账号顺序'), display: order.join(' → ') });
    }
  }
  const bindings = parseModelAccounts(routing?.modelAccounts ?? '');
  if (bindings.size) {
    const parts = [];
    for (const [model, ids] of bindings) {
      parts.push(`${model} → ${ids.join(', ')}`);
    }
    windows.push({ name: t('Model bindings', '模型绑定'), display: parts.join(isChinese() ? '；' : '; ') });
  }
  windows.push({
    name: t('Admin page', '管理页'),
    display: t(
      `${local.origin} (when signing in, choose add a new account, then open the already-authenticated account admin page from the connection page)`,
      `${local.origin}（登录时选择添加新账号，可从连接页打开已认证的账号管理页）`
    )
  });
  windows.push({ name: t('Backend', '后端管理'), display: studioAutoUpdates(local.dataDir)
    ? t('Follows the latest official stable release automatically, and waits while the service is in use', '自动跟随官方最新稳定版，使用中会延后更新')
    : t('You manage the version and updates. Check for updates on the backend admin page', '版本与更新由你管理，可在后端管理页检查更新') });
  return windows;
}

// TooLate is a deadline passing before what was waited for (byDeadline).
class TooLate extends Error {}

// byDeadline is work, or a TooLate when deadline (ms since the epoch) passes first; the work goes
// on behind it.
function byDeadline(work, deadline) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new TooLate()), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

// failedWhy is why a sign-in failed, as its error says it: LATE once its deadline has passed (a
// request or login task cut off by it fails with a timeout/abort of its own).
function failedWhy(err, deadline) {
  return err instanceof TooLate || err?.timedOut || Date.now() >= deadline ? lateMessage() : err.message;
}

// accountQuestion is the sign-in's question which Google account to sign in (opts the plugin's):
// a new one, or one the local service has. null when there is nothing to ask: no service set up,
// no account in it, or a service not up within waitMs. deferUntilUp (Agent2API) returns at once
// when the service is not already up, and does not start it: that host closes the ask() fetch
// context when the fields RPC returns, so a shared start begun here fails and the connect page
// joins the failure. The sign-in request starts the service in its own context.
export async function accountQuestion(opts, waitMs = ASK_WAIT_MS, browserOnly = false, deferUntilUp = false) {
  const local = localStudio(opts);
  if (!local && !supportsOfficialStudio()) throw new Error(unsupportedStudioMessage());
  if (!local) return null;
  const deadline = Date.now() + waitMs;
  async function listedAccounts() {
    let env = {};
    try {
      env = readStudioEnv(local.dataDir);
    } catch {}
    const routingStrategy = (env.ROUTING_STRATEGY || '').trim().toLowerCase();
    const accountOrder = routingStrategy === 'round-robin' ? '' : (env.ACCOUNT_ORDER || opts?.accountOrder || '');
    const accounts = orderAccounts(await studioAccounts(opts), accountOrder);
    if (!accounts.length) return null;
    return {
      type: 'select',
      key: 'account',
      ...messageFields('Choose a Google account', '选择 Google 账号'),
      placeholder: '',
      options: [
        {
          ...labelFields('Add a new Google account', '添加新的 Google 账号'),
          value: NEW_ACCOUNT,
          ...hintFields(
            browserOnly ? 'Opens a sign-in window' : 'Import from Chrome or a Cookie, or sign in with the browser',
            browserOnly ? '打开登录窗口' : '导入 Chrome / Cookie，或浏览器登录'
          )
        },
        ...accounts.map(a => ({
          label: labelOf(a),
          value: a.id,
          ...(a.state === 'auth_required'
            ? hintFields(
              browserOnly ? 'Needs to sign in again: a sign-in window will open' : 'Sign in again on the account admin page',
              browserOnly ? '需要重新登录：会打开登录窗口' : '需要在账号管理页重新登录'
            )
            : stateHint(a.state))
        }))
      ]
    };
  }
  if (deferUntilUp) {
    const probe = checkStudioHealth(local, globalThis.fetch);
    let health = null;
    try {
      health = await byDeadline(probe, deadline);
    } catch (err) {
      if (err instanceof TooLate) probe.catch(() => {});
    }
    // Not up, refused, timed out, or another program on the port: ask nothing and do not
    // start. authorize starts the service while its own fetch context is still open.
    if (health?.state !== 'up') return null;
    const list = listedAccounts();
    try {
      return await byDeadline(list, deadline);
    } catch (err) {
      if (err instanceof TooLate) {
        list.catch(() => {});
        return null;
      }
      throw err;
    }
  }
  const start = ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true });
  try {
    await byDeadline(start, deadline);
  } catch (err) {
    if (err instanceof TooLate) {
      start.catch(() => {});
      return null;
    }
    throw err;
  }
  return listedAccounts();
}

// signInProgress opens a progress page for a sign-in with something to wait for that Magpie can't
// show as it goes (its card shows the instructions authorize gives, and nothing after): the
// service to set up (serviceUp false), or Camoufox to download. Magpie opens the page as the
// sign-in's url. null when there is nothing to wait for, or the page can't open; login() says the
// service is up and the login has begun, end(error) that the sign-in ended.
export async function signInProgress(serviceUp) {
  const dataDir = studioDataDir();
  if (serviceUp && camoufoxState(dataDir).ready) return null;
  const sign = { at: 'service', error: '' };
  const tr = textFor(currentLocale());
  let page;
  try {
    page = await openProgressPage(() => progressSteps(sign, dataDir, tr));
  } catch (err) {
    console.error(`[ai-studio] could not open the sign-in progress page: ${err.message}`);
    return null;
  }
  // The first end stands: a step that ends after the sign-in did changes nothing.
  let ended = false;
  return {
    url: page.url,
    login() {
      if (!ended) sign.at = 'login';
    },
    end(error) {
      if (ended) return;
      ended = true;
      if (error) sign.error = error;
      else sign.at = 'done';
      setTimeout(page.close, PAGE_LINGER_MS).unref();
    }
  };
}

// progressSteps is what a sign-in's progress page shows: the service set up, Camoufox downloaded,
// the login itself, and how far the one under way has got.
function progressSteps(sign, dataDir, tr = t) {
  const steps = [
    { label: tr('Prepare the local AI Studio service', '准备本地 AI Studio 服务'), state: 'done' },
    { label: tr('Prepare the Camoufox browser used for sign-in', '准备登录用的浏览器 Camoufox'), state: 'pending' },
    { label: tr('Sign in to the Google account in the window that opens', '在弹出的登录窗口里登录 Google 账号'), state: 'pending' }
  ];
  let current;
  if (sign.at === 'service') {
    current = steps[0];
    const setup = setupStep(dataDir);
    if (setup?.step === 'download') Object.assign(current, { detail: tr('Downloading from GitHub', '正在从 GitHub 下载'), received: setup.received, total: setup.total });
    else current.detail = { install: tr('Installing', '正在安装'), start: tr('Starting', '正在启动') }[setup?.step] ?? tr('Checking', '正在检查');
  } else if (sign.at === 'login') {
    const camoufox = camoufoxState(dataDir);
    if (camoufox.ready) {
      steps[1].state = 'done';
      current = steps[2];
      current.detail = tr('The sign-in window opens on its own. Sign in there, then you can close it.', '登录窗口是单独弹出的，在里面登录即可，登录完可以关掉它。');
    } else {
      current = steps[1];
      if (camoufox.unpacking) current.detail = tr('Unpacking', '正在解压');
      else Object.assign(current, { detail: tr('Downloading from GitHub (about 1.3 GB)', '正在从 GitHub 下载（约 1.3 GB）'), received: camoufox.received, total: camoufox.total });
    }
  } else {
    for (const step of steps) step.state = 'done';
  }
  if (current && sign.error) Object.assign(current, { state: 'failed', detail: tr('Did not finish', '没有完成') });
  else if (current) current.state = 'active';
  return {
    note: tr('This page only shows progress. The magpie-gemini-web plugin opened it. Google sign-in happens in a separate window.', '这个页面只显示进度，由 Magpie 的 magpie-gemini-web 插件打开；Google 登录在另外弹出的窗口里完成。'),
    steps,
    done: sign.at === 'done',
    doneText: tr('Sign-in is done. You can close this page and return to Magpie.', '登录完成了，可以关掉这个页面，回到 Magpie。'),
    error: sign.error
  };
}

async function ensureStudio(options) {
  const resolved = { ...options, dataDir: options.dataDir || studioDataDir() };
  try { return await ensureStudioBackend(resolved); }
  finally { watchStudioUpdates(resolved); }
}

export const AIStudioPlugin = async (_input, options = {}) => {
  const opts = studioSettings(options);
  const verificationChecks = new Map();
  // Older hosts consume only base rates, silently underpricing long-context requests.
  const modelCost = _input?.magpie?.capabilities?.modelCost === 1;
  const inContainer = isContainerEnv();
  const cookiePair = inContainer ? COOKIE_CONTAINER : COOKIE_DESKTOP;
  const cookieMethodLabel = () => t(cookiePair[0], cookiePair[1]);
  const studioProxyPrompt = {
    type: 'text',
    key: 'proxy',
    ...(inContainer
      ? messageFields(
        'Proxy address for reaching Google (on a container bridge network do not use 127.0.0.1; use http://host.docker.internal:<port> or the host\'s LAN IP. Leave blank if you need no proxy or one is already set on the admin page)',
        '访问 Google 的代理地址（容器 bridge 网络勿填 127.0.0.1，请填 http://host.docker.internal:<端口> 或宿主机局域网 IP；无需代理或已在管理页配置可留空）'
      )
      : messageFields(
        'Proxy address for reaching Google (leave blank if you need no proxy or a default proxy is already set)',
        '访问 Google 的代理地址（无需代理或已配置默认代理可留空）'
      )),
    placeholder: opts.proxy || (inContainer ? 'http://host.docker.internal:7890' : 'http://127.0.0.1:7890'),
    validate: value => {
      try {
        normalizeStudioProxy(value);
      } catch (e) {
        return e.message;
      }
    }
  };
  const studioAuthuserPrompt = {
    type: 'text',
    key: 'authuser',
    ...messageFields(
      'Google account index (the N in /u/N/ in the same window you copied the Cookie from; leave blank for 0 on a single account)',
      'Google 账号索引（复制 Cookie 的同一窗口中 /u/N/ 里的 N；单账号留空为 0）'
    ),
    placeholder: '0',
    validate: value => {
      try {
        parseAuthuser(value);
      } catch (e) {
        return e.message;
      }
    }
  };
  registerMagpieCleanup(_input);

  if (localStudio(opts)) {
    ensureStudio({ ...opts, proxy: opts.proxy }).catch(err => {
      console.error(`[ai-studio] could not start the local AI Studio service: ${err.message}`);
    });
  }

  // afterLogin is the sign-in once an account is signed in. Generation may still be starting;
  // the first request waits for it, so a slow start doesn't fail a sign-in that worked (and a
  // retry doesn't open another login window for the same account).
  function afterLogin(local, account) {
    ensureStudio({ ...opts, proxy: opts.proxy }).catch(err => {
      console.error(`[ai-studio] generation did not start after sign-in: ${err.message}`);
    });
    if (Array.isArray(account)) {
      if (account.length === 1) return accountSignIn(local, account[0]);
      return {
        type: 'success', key: local.apiKey,
        metadata: { mode: 'studio', managed: true, baseURL: local.baseURL, accounts: account.map(a => a.id), email: accountGroupEmail(account) }
      };
    }
    return accountSignIn(local, account);
  }

  // proxyNote is a line on the proxy the local service goes out through, for a sign-in to show
  // before its login window opens and when it fails: a wrong proxy is the usual reason the window
  // can't reach Google, and nothing else shows it before an account is signed in.
  async function proxyNote(local) {
    if (!local) return '';
    try {
      return t(
        `\nLocal service proxy: ${proxyLine(await studioProxy(local, opts), local)}`,
        `\n本地服务的代理出口：${proxyLine(await studioProxy(local, opts), local)}`
      );
    } catch {
      return '';
    }
  }

  // setupNote says a sign-in must set the service up first, which can take minutes.
  function setupNote() {
    const local = localStudio(opts);
    if (local?.backendMode === 'user') return t(
      `Starting the AIStudio2API you chose: ${local.binaryPath}. That backend prepares what browser sign-in needs.\n`,
      `正在启动你选择的 AIStudio2API：${local.binaryPath}。浏览器登录所需的组件由该后端准备。\n`
    );
    let proxy = '';
    try {
      proxy = downloadProxy(studioDataDir(), opts.proxy);
    } catch {}
    const via = proxy
      ? t(`through the proxy ${redactProxy(proxy)}`, `走代理 ${redactProxy(proxy)}`)
      : t('using Magpie\'s proxy settings', '按 Magpie 的代理设置');
    const updates = readStudioConfig(local?.dataDir || studioDataDir())?.autoUpdate === false
      ? t('updates are manual', '当前使用手动更新')
      : t('it will update later while idle', '之后会在空闲时自动更新');
    return t(
      `The local AI Studio service is not running yet. It has to start first. The first time it is not installed, the latest official release is downloaded from GitHub (${via}), ${updates}. This can take a few minutes. ${setupProxyHint()}\n`,
      `本地 AI Studio 服务还没启动：要先启动它，首次未安装时会从 GitHub 下载官方最新版（${via}），${updates}，可能要等几分钟。${setupProxyHint()}\n`
    );
  }

  // addAccount signs a new Google account in through the service's own login window, setting the
  // service up first if this is the first. Setting it up waits in the callback, after the
  // instructions show, so the sign-in doesn't sit without a word while it downloads.
  async function addAccount() {
    const installed = localStudio(opts);
    const serviceUp = !!installed && (await checkStudioHealth(installed, globalThis.fetch)).state === 'up';
    const note = serviceUp ? await proxyNote(installed) : '';
    const progress = await signInProgress(serviceUp);
    const deadline = Date.now() + SIGN_IN_BUDGET_MS;
    return {
      url: progress?.url ?? '',
      method: 'auto',
      instructions: (serviceUp ? '' : setupNote()) + (progress ? `${pageLine()}\n` : '') + loginSteps() +
        t(
          `\nIf this is Docker or a machine without a display and the sign-in window cannot open, go back and choose "${cookieMethodLabel()}" instead.`,
          `\n若部署在 Docker / 无图形界面环境无法打开登录窗口，请返回改选「${cookieMethodLabel()}」。`
        ) + note,
      async callback() {
        let local, account;
        try {
          local = await byDeadline(ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true }), deadline);
          progress?.login();
          account = await studioLogin(local, null, { deadline });
          if (!account || typeof account.id !== 'string' || !account.id || account.enabled === false) {
            throw new Error('AIStudio2API did not return an enabled account');
          }
        } catch (err) {
          const hint = local ? await proxyNote(local) : `\n${setupProxyHint()}`;
          const error = t(
            `Google sign-in did not finish: ${failedWhy(err, deadline)}${hint}`,
            `Google 登录没有完成：${failedWhy(err, deadline)}${hint}`
          );
          progress?.end(error);
          return { type: 'failed', error };
        }
        progress?.end();
        return afterLogin(local, account);
      }
    };
  }

  // signInAgain signs an account whose Google sign-in expired in again, in a login window.
  async function signInAgain(ready, chosen) {
    const progress = await signInProgress(true);
    const deadline = Date.now() + SIGN_IN_BUDGET_MS;
    return {
      url: progress?.url ?? '',
      method: 'auto',
      instructions: (progress ? `${pageLine()}\n` : '') + loginWindowText() + await proxyNote(ready),
      async callback() {
        let local;
        try {
          local = await byDeadline(ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true }), deadline);
          progress?.login();
          const account = await studioLogin(local, chosen.id, { deadline });
          if (account?.state === 'auth_required') throw new Error(account.message || t('The account still needs to sign in again', '账号仍然需要重新登录'));
        } catch (err) {
          const error = t(
            `${labelOf(chosen)} did not sign in again: ${failedWhy(err, deadline)}${await proxyNote(local)}`,
            `${labelOf(chosen)} 没有重新登录：${failedWhy(err, deadline)}${await proxyNote(local)}`
          );
          progress?.end(error);
          return { type: 'failed', error };
        }
        progress?.end();
        return afterLogin(local, chosen);
      }
    };
  }

  // A capable backend owns import/login and tags this page's tasks. A successful task
  // completes the managed sign-in automatically, without a second account-selection screen.
  async function manageAccounts(accountId) {
    if (!supportsOfficialStudio() && !localStudio(opts)) throw new Error(unsupportedStudioMessage());
    const tr = textFor(currentLocale());
    const page = await openStudioConnect({
      deadline: Date.now() + SIGN_IN_BUDGET_MS,
      accountId,
      prepare: () => ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true }),
      progress: () => {
        const step = setupStep(studioDataDir());
        if (step?.step === 'download') {
          const received = (step.received / 1048576).toFixed(1);
          const total = step.total ? ` / ${(step.total / 1048576).toFixed(1)} MB` : ' MB';
          return tr(`Downloading the local AI Studio service: ${received}${total}`, `正在下载本地 AI Studio 服务：${received}${total}`);
        }
        return step?.step === 'install'
          ? tr('Installing the local AI Studio service…', '正在安装本地 AI Studio 服务…')
          : tr('Preparing the local AI Studio service…', '正在准备本地 AI Studio 服务…');
      }
    });
    return {
      url: page.url,
      method: 'auto',
      instructions: (accountId
        ? tr(
          `On the account admin page, find account ${accountId} and click Re-login for that account. Then return to the connection page, choose the original account, and click "Connect to Magpie". You do not need an address, an API key, or an admin password.\n`,
          `请在账号管理页找到账号 ${accountId}，点击该账号的「重新登录」；完成后返回连接页，选择原账号并点「连接到 Magpie」。无需填写地址、API key 或管理员密码。\n`
        )
        : tr(
          'When the local service is ready, click "Open account management" on the connection page and add a Google account. Then return to the connection page, choose the account, and click "Connect to Magpie". You do not need an address, an API key, or an admin password.\n',
          '本地服务准备完成后，在连接页点「打开账号管理页」，添加 Google 账号；完成后返回连接页，选择账号并点「连接到 Magpie」。无需填写地址、API key 或管理员密码。\n'
        )) +
        tr(
          `Chrome import or pasting a Cookie can use a sign-in you already have. Browser sign-in downloads about 1.3 GB of Camoufox the first time. You can finish the download and sign-in on the account admin page, then return to connect. If this is Docker or a remote server and a 127.0.0.1 page cannot be opened, go back and choose "${cookieMethodLabel()}" to paste a Cookie directly.\n`,
          `Chrome 导入或粘贴 Cookie 可以使用已有登录状态。浏览器登录首次需下载约 1.3 GB 的 Camoufox；可先在账号管理页完成下载和登录，再返回连接。若部署在 Docker / 远程服务器打不开 127.0.0.1 页面，请返回改选「${cookieMethodLabel()}」直接粘贴 Cookie。\n`
        ) +
        tr(
          'Magpie waits at most 10 minutes this round. Timing out does not cancel a download or sign-in still running on the official admin page. When preparation finishes, start the connection again and choose the existing account.\n',
          'Magpie 本轮最多等 10 分钟，超时不会取消官方管理页的后台下载和登录；准备完成后重新发起连接并选择已有账号即可。\n'
        ) + setupProxyHint(),
      async callback() {
        try {
          const { local, accounts } = await page.start();
          return afterLogin(local, accounts);
        } catch (err) {
          return { type: 'failed', error: tr(`Google AI Studio did not finish connecting: ${err.message}`, `Google AI Studio 连接没有完成：${err.message}`) };
        }
      }
    };
  }

  // accountAsk is the account question. Agent2API must answer inside its 10s ask budget, and
  // must not keep a start alive after that RPC closes its fetch context.
  function accountAsk(inputs, browserOnly) {
    if (inputs?.account) return null;
    const hosted = _input?.project?.id === 'agent2api';
    return accountQuestion(opts, hosted ? AGENT2API_ASK_WAIT_MS : ASK_WAIT_MS, browserOnly, hosted);
  }

  const connectLabel = inContainer
    ? (supportsOfficialStudio()
      ? ['Open the connection page (this computer\'s browser must reach 127.0.0.1)', '打开连接页登录（需本机浏览器可访问 127.0.0.1）']
      : ['Add an account and connect (this platform needs your own program or an existing service, and a browser that can reach 127.0.0.1)', '添加账号并连接（此平台需自备程序或已有服务，且需可访问 127.0.0.1）'])
    : (supportsOfficialStudio()
      ? ADD_ACCOUNT
      : ['Add an account and connect (this platform needs your own program or an existing service)', '添加账号并连接（此平台需自备程序或已有服务）']);
  const connectMethod = {
    type: 'oauth',
    ...labelFields(connectLabel[0], connectLabel[1]),
    prompts: dynamicAskPrompts(_input, messageFields('Choose a Google account', '选择 Google 账号')),
    ask(inputs) {
      return accountAsk(inputs, false);
    },
    async authorize(inputs) {
      const id = inputs?.account;
      if (!id || id === NEW_ACCOUNT) return manageAccounts();
      const local = await ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true });
      const chosen = (await studioAccounts(opts)).find(a => a.id === id);
      if (!chosen) throw new Error(t(`The local Google AI Studio has no enabled account ${id}`, `本地 Google AI Studio 里没有启用的账号 ${id}`));
      if (chosen.state === 'auth_required') return manageAccounts(chosen.id);
      return { url: '', method: 'auto', instructions: '', callback: async () => afterLogin(local, chosen) };
    }
  };

  const browserMethod = {
    // Retain the direct isolated browser flow for hosts that cannot open a local page.
    type: 'oauth',
    ...labelFields('Open the Google sign-in window', '直接打开 Google 登录窗口'),
    prompts: dynamicAskPrompts(_input, messageFields('Choose a Google account', '选择 Google 账号')),
    ask(inputs) {
      return accountAsk(inputs, true);
    },
    async authorize(inputs) {
      const id = inputs?.account;
      if (!id || id === NEW_ACCOUNT) return addAccount();
      const local = await ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true });
      const chosen = (await studioAccounts(opts)).find(a => a.id === id);
      if (!chosen) throw new Error(t(`The local Google AI Studio has no enabled account ${id}`, `本地 Google AI Studio 里没有启用的账号 ${id}`));
      if (chosen.state === 'auth_required') return signInAgain(local, chosen);
      return { url: '', method: 'auto', instructions: '', callback: async () => accountSignIn(local, chosen) };
    }
  };

  const cookieMethod = {
    type: 'oauth',
    ...labelFields(cookiePair[0], cookiePair[1]),
    prompts: [studioProxyPrompt, studioAuthuserPrompt],
    ask(inputs) {
      if (!inputs || !('proxy' in inputs)) return studioProxyPrompt;
      return 'authuser' in inputs ? null : studioAuthuserPrompt;
    },
    async authorize(inputs) {
      if (!supportsOfficialStudio() && !localStudio(opts)) throw new Error(unsupportedStudioMessage());
      const explicitProxy = normalizeStudioProxy(inputs?.proxy || '');
      const proxy = explicitProxy || normalizeStudioProxy(opts.proxy || '');
      const authuser = parseAuthuser(inputs?.authuser);
      const loginURL = authuser ? `https://aistudio.google.com/u/${authuser}/prompts/new_chat` : STUDIO_CHAT_URL;
      const firstInstall = !localStudio(opts);
      const containerProxyWarning = dockerProxyHint(proxy, { container: inContainer });
      const instructions = [
        firstInstall ? setupNote().trimEnd() : '',
        studioCookieSteps(loginURL),
        containerProxyWarning ? t(`Note: ${containerProxyWarning}`, `注意：${containerProxyWarning}`) : ''
      ].filter(Boolean).join('\n');
      return {
        url: loginURL,
        method: 'code',
        instructions,
        async callback(code) {
          const deadline = Date.now() + SIGN_IN_BUDGET_MS;
          let local;
          try {
            const cookie = parseStudioCookieInput(code);
            const ensureOpts = {
              ...opts,
              proxy: proxy || undefined,
              managementOnly: true,
              ...(firstInstall && explicitProxy && !opts.proxy ? { savedProxy: explicitProxy } : {})
            };
            local = await byDeadline(ensureStudio(ensureOpts), deadline);
            const account = await studioImportCookie(local, cookie, {
              authuser,
              proxy,
              deadline
            });
            if (!account || typeof account.id !== 'string' || !account.id || account.enabled === false) {
              throw new Error('AIStudio2API did not return an enabled account');
            }
            return afterLogin(local, account);
          } catch (err) {
            const proxyHint = dockerProxyHint(proxy, { container: inContainer });
            const note = local ? await proxyNote(local) : `\n${setupProxyHint()}`;
            const hint = proxyHint ? `\n${proxyHint}${note}` : note;
            return { type: 'failed', error: t(
              `Cookie import did not finish: ${failedWhy(err, deadline)}${hint}`,
              `Cookie 导入没有完成：${failedWhy(err, deadline)}${hint}`
            ) };
          }
        }
      };
    }
  };

  const binaryMethod = {
    type: 'oauth',
    ...labelFields('Choose an AIStudio2API program path (advanced)', '指定 AIStudio2API 程序路径（高级）'),
    prompts: [{
      type: 'text',
      key: 'binaryPath',
      ...messageFields(
        'Path to the extracted AIStudio2API executable (normal sign-in installs it; stop the running service before switching programs)',
        '已解压的 AIStudio2API 可执行文件路径（普通登录会自动安装；切换程序前请停止已有服务）'
      ),
      placeholder: process.platform === 'win32' ? 'C:\\AIStudio2API\\aistudio2api.exe' : '~/Applications/AIStudio2API/aistudio2api',
      validate: value => {
        try { validateStudioBinary(value); } catch (err) { return err.message; }
      }
    }],
    async authorize(inputs) {
      await useStudioBinary(inputs?.binaryPath, opts);
      return manageAccounts();
    }
  };

  const apiMethod = {
    type: 'api',
    ...labelFields('Connect an existing AIStudio2API (address + API key)', '连接已有 AIStudio2API（地址 + API key）'),
    placeholder: 'AIStudio2API PROXY_API_KEY',
    prompts: [{
      type: 'text',
      key: 'baseURL',
      ...messageFields(
        'AIStudio2API base URL (blank: default http://127.0.0.1:2048/v1)',
        'AIStudio2API 地址（留空则用默认 http://127.0.0.1:2048/v1）'
      ),
      placeholder: opts.baseURL,
      validate: value => {
        try {
          normalizeBaseURL(value || opts.baseURL, opts);
        } catch (e) {
          return e.message;
        }
      }
    }, apiKeyPrompt('AIStudio2API API key', 'AIStudio2API PROXY_API_KEY', { zh: 'AIStudio2API 的 API 密钥' })],
    authorize: async inputs => {
      let key;
      try {
        key = extractApiKey(inputs);
      } catch (err) {
        return { type: 'failed', error: err.message };
      }
      return {
        type: 'success',
        ...(key === undefined ? {} : { key }),
        metadata: {
          mode: 'studio',
          managed: false,
          baseURL: normalizeBaseURL(inputs?.baseURL || opts.baseURL, opts)
        }
      };
    }
  };

  const plugin = {
    config: async cfg => {
      cfg.provider ??= {};
      cfg.provider[STUDIO_ID] ??= {
        name: 'Google AI Studio',
        npm: '@ai-sdk/openai-compatible',
        api: opts.baseURL,
        models: {}
      };
    },
    auth: {
      provider: STUDIO_ID,
      icon: PLUGIN_ICON,
      maxConcurrency: 1,
      methods: inContainer
        ? [cookieMethod, connectMethod, browserMethod, binaryMethod, apiMethod]
        : [connectMethod, browserMethod, cookieMethod, binaryMethod, apiMethod],
      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== 'api') return {};
        const c = credentials(auth, opts);
        if (auth.metadata?.managed === true) {
          // Bring the service up (installing it again if it went missing) before comparing:
          // only a setup that is there can tell that the sign-in's key is no longer its own.
          const local = await ensureStudio({ ...opts, proxy: opts.proxy });
          if (!sameBackend(c, local)) throw managedMismatch();
        }
        return {
          apiKey: c.key,
          baseURL: c.baseURL,
          fetch: (input, init) => forwardManagedStudio(input, init, getAuth, opts)
        };
      },
      async usage(getAuth, _provider, options) {
        const auth = await getAuth();
        if (auth?.type !== 'api') return { error: t('AI Studio is not signed in yet', 'AI Studio 还没有登录'), windows: [], signIn: 'kept' };
        if (!auth.metadata?.managed) {
          return { error: t('A connection to an existing AIStudio2API cannot read local account state (an external service has no admin API)', '连接已有 AIStudio2API 时读不到本地账户状态（外部服务不提供管理接口）'), windows: [], signIn: 'kept' };
        }
        let c;
        try {
          c = credentials(auth, opts);
        } catch (err) {
          return { error: err.message, windows: [], signIn: 'kept' };
        }
        const local = localStudio(opts);
        if (!local) {
          return { error: t('The local AI Studio service is not installed yet. The next request installs it.', '本地 AI Studio 服务还没有装好，下一次请求时会自动安装'), windows: [], signIn: 'kept' };
        }
        if (!sameBackend(c, local)) {
          return { error: t('The local AI Studio configuration does not match. Sign in again.', '本地 AI Studio 配置不匹配，请重新登录'), windows: [], signIn: 'expired' };
        }

        const listedAt = performance.now();
        let accounts, cooldowns, proxy;
        try {
          [accounts, cooldowns, proxy] = await Promise.all([
            studioAdmin(local, 'GET', '/api/accounts', null, { timeoutMs: 3000 }),
            // Without its cooldowns or proxy the card still says whose accounts these are.
            studioAdmin(local, 'GET', '/api/cooldowns', null, { timeoutMs: 3000 }).catch(() => null),
            studioProxy(local, opts).catch(() => null)
          ]);
        } catch (err) {
          if (isConnectRefused(err)) {
            return { error: t('The local AI Studio service is not running. The next request starts it.', '本地 AI Studio 服务没有在运行，下一次请求时会自动启动'), windows: [], signIn: 'kept' };
          }
          return { error: t(`Could not read the local AI Studio status: ${err.message}`, `无法读取本地 AI Studio 状态: ${err.message}`), windows: [], signIn: 'kept' };
        }
        if (!Array.isArray(accounts?.accounts)) {
          return { error: t('Could not read the local AI Studio account list. Refresh and try again.', '无法读取本地 AI Studio 账号列表，请刷新重试'), windows: [], signIn: 'kept' };
        }
        const enabled = accounts.accounts.filter(a => a && a.enabled !== false);
        const hasCooldownsData = Array.isArray(cooldowns?.cooldowns);
        const cooling = hasCooldownsData ? cooldowns.cooldowns : [];
        const id = auth.metadata.account;
        let env = {};
        try {
          env = readStudioEnv(local.dataDir);
        } catch {}
        const routing = {
          routingStrategy: (env.ROUTING_STRATEGY || '').trim().toLowerCase(),
          accountOrder: env.ACCOUNT_ORDER || opts.accountOrder || '',
          modelAccounts: env.MODEL_ACCOUNTS || opts.modelAccounts || ''
        };
        const service = serviceWindows(local, proxy, routing);
        const single = typeof id === 'string' && id.length > 0;
        const ids = single ? [id] : auth.metadata.accounts;
        const members = Array.isArray(ids) ? enabled.filter(a => ids.includes(a.id)) : enabled;
        const cardKey = JSON.stringify(single ? id : (Array.isArray(ids) ? [...ids].sort() : null));
        const selected = await recheckCardAccounts(local, members, verificationChecks, cardKey, listedAt, options?.signal);
        let card;
        if (!single) {
          card = selected.length || !Array.isArray(ids)
            ? poolUsage(selected, cooling, Date.now(), routing)
            : { error: t('Every AI Studio account from this import is disabled or gone. Sign in again.', '本次导入的 AI Studio 账号均已停用或移除，请重新登录'), windows: [] };
        } else {
          const [account] = selected;
          card = account
            ? accountUsage(account, cooling)
            : { error: t(
              `This account is no longer in the local AI Studio (${auth.metadata.email || id}). It may have been disabled or deleted.`,
              `本地 AI Studio 里已经没有这个账号（${auth.metadata.email || id}），可能被停用或删除了`
            ), windows: [] };
        }
        if (!card.error && !hasCooldownsData) {
          card.windows.push({
            name: t('Model cooldowns', '模型冷却'),
            display: t('Could not read cooldown state. Refresh and try again.', '未能读取冷却状态，请刷新重试')
          });
        }
        const daily = await dailyUsageWindows(local, selected);
        return { ...card, windows: [...card.windows, ...daily, ...service], signIn: 'kept' };
      }
    },
    provider: {
      id: STUDIO_ID,
      async models(provider, { auth } = {}) {
        if (auth?.type !== 'api') return provider.models;
        const c = credentials(auth, opts);
        if (auth.metadata?.managed === true) {
          const local = await ensureStudio({ ...opts, proxy: opts.proxy });
          if (!sameBackend(c, local)) throw managedMismatch();
          // Every account is disabled: generation was left stopped. Listing models
          // against that service fails, and Magpie would log the failure on each refresh.
          if (studioAccountsDisabled(local)) return keptModelList(provider.models);
        }
        try {
          return await listStudioModels(c, opts, modelCost);
        } catch (err) {
          if (!err.unreachable || !auth.metadata?.managed) throw err;
          const local = await ensureStudio({ ...opts, proxy: opts.proxy });
          if (studioAccountsDisabled(local)) return keptModelList(provider.models);
          return listStudioModels(c, opts, modelCost);
        }
      }
    }
  };
  for (const method of plugin.auth.methods) {
    if (method.type !== 'oauth') continue;
    const authorize = method.authorize;
    method.authorize = async function (...args) {
      const release = await acquireStudioUse(opts);
      const expiry = setTimeout(release, SIGN_IN_BUDGET_MS);
      expiry.unref?.();
      const finish = () => { clearTimeout(expiry); release(); };
      try {
        const flow = await authorize.apply(this, args);
        if (typeof flow?.callback !== 'function') { finish(); return flow; }
        const callback = flow.callback;
        return { ...flow, callback: async (...args) => {
          try { return await callback.apply(flow, args); } finally { finish(); }
        } };
      } catch (err) { finish(); throw err; }
    };
  }
  return plugin;
};

export default AIStudioPlugin;
