import { normalizeBaseURL, credentials, forward, makeOpenAIError, UNREACHABLE_HEADER, PLUGIN_ICON } from './backend.mjs';
import { createHash } from 'node:crypto';
import { acquireStudioUse, holdStudioResponse, watchStudioUpdates } from './studio-updates.mjs';
import { localStudio, ensureStudio as ensureStudioBackend, useStudioBinary, validateStudioBinary, studioAdmin, studioAccounts, studioLogin, studioImportCookie, parseStudioCookieInput, normalizeStudioProxy, studioProxy, studioCommand, validateProxy, isConnectRefused, PROXY_SOURCES, downloadProxy, redactProxy, studioDataDir, studioAutoUpdates, readStudioConfig, checkStudioHealth, setupStep, camoufoxState, readStudioEnv, parseAccountOrder, validateAccountOrder, parseModelAccounts, validateModelAccounts, studioAccountsDisabled } from './studio-native.mjs';
import { registerMagpieCleanup } from './cleanup.mjs';
import { openProgressPage } from './studio-page.mjs';
import { openStudioConnect } from './studio-connect.mjs';
import { supportsOfficialStudio, unsupportedStudioMessage } from './studio-upstream.mjs';
import { isContainerEnv, dockerProxyHint } from './proc.mjs';
import { parseAuthuser, dynamicAskPrompts, apiKeyPrompt, extractApiKey } from './setup.mjs';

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
const IMAGE_CAPS = new Set(['image_route', 'aspect_ratio', 'output_resolution']);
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
const LATE = '超过了 Magpie 等登录的 10 分钟。已经下载的部分会保留，再登录一次会接着来。';
// How long the question which account to sign in waits for the service to start: Magpie gives
// the question a minute, with nothing on screen. A start that takes longer (an update to
// download) goes on behind a new account's sign-in, whose progress page shows it.
const ASK_WAIT_MS = 15 * 1000;
// Agent2API bounds method.ask at 10s and closes that RPC's fetch context when it returns.
// A start left running there keeps failing after the close, and the connect page joins the same
// shared promise. The shorter cap only covers listing accounts on a service that is already up.
const AGENT2API_ASK_WAIT_MS = 8 * 1000;
// Upstream logs in with Camoufox even when generation runs in Go, and downloads it on the first
// login, so that one can take minutes before a window shows.
const LOGIN_WINDOW = [
  '第一次登录要先下载登录用的浏览器 Camoufox（约 1.3 GB），可能要等几分钟窗口才出现，期间这里没有变化，请耐心等待。',
  '登录窗口是独立的，不影响你平时用的浏览器。Magpie 最多等 10 分钟（下载的时间也算在内），请尽快在窗口里登录；完成后可以关掉登录窗口。'
];
const LOGIN_STEPS = [
  ...LOGIN_WINDOW,
  '想加更多 Google 账号，再来一次即可，每个账号一张卡片。'
].join('\n');
const RELOGIN_STEPS = LOGIN_WINDOW.join('\n');
const STUDIO_CHAT_URL = 'https://aistudio.google.com/prompts/new_chat';
const STUDIO_COOKIE_STEPS = [
  '1. 用自己的浏览器打开 Google AI Studio 并完成登录：',
  STUDIO_CHAT_URL,
  '2. 打开开发者工具（F12）→ Network（网络），筛选 aistudio.google.com 或刷新页面',
  '3. 选中任意发往 aistudio.google.com 的请求 → Request Headers → 复制 cookie 一行的完整值（不要从 Application 面板逐条复制）；也可粘贴 Cookie-Editor 导出的 JSON 或 Netscape cookies.txt',
  '4. 回到此处粘贴并提交；插件会通过本地 AIStudio2API 无头校验并写入账号（无需打开 127.0.0.1 浏览器页面，也无需下载 1.3 GB Camoufox）'
].join('\n');
// Where to set a proxy when the service can't be downloaded from GitHub
const SETUP_PROXY_HINT = '连不上 GitHub 时，请先在插件选项 studio.proxy 或环境变量 AI_STUDIO_PROXY 里设置代理，再重新登录。';
// A sign-in's progress page (see signInProgress), as its instructions point to it
const PAGE_LINE = '下载和登录的进度显示在刚打开的浏览器页面里；没有自动打开的话，把下面的链接复制到浏览器里打开。';
// A progress page stays up this long after its sign-in ends, to say how it ended.
const PAGE_LINGER_MS = 2 * 60 * 1000;
// AdminAccount.state as the account list shows it
const ACCOUNT_STATES = {
  ready: '账号就绪',
  busy: '使用中',
  cooldown: '冷却中',
  auth_required: '需要重新登录',
  restricted: '服务受限',
  unavailable: '暂时不可用',
  disabled: '已停用'
};
const SIGN_IN_METHOD = '添加账号并连接（推荐）';
// How to sign an account in again, or add one, as messages say it
const SIGN_IN_HOW = `在 Magpie 里登录 Google AI Studio，选「${SIGN_IN_METHOD}」`;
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
  'stripCitations'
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

    if (s.baseURL !== undefined) {
      baseURL = normalizeBaseURL(s.baseURL);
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

// Keep identity and state visible in compact cards too; no used value, since this is not quota.
function accountStateWindow(account) {
  return { name: labelOf(account), display: ACCOUNT_STATES[account.state] || account.state || '暂时不可用' };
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
    const why = m.reasons.size === 1 && reason.length <= 40 ? `：${reason}` : '';
    out.push({
      name: model || '所有模型',
      used: Math.round((m.accounts.size / total) * 100),
      resetsAt: new Date(m.until).toISOString(),
      display: `${m.accounts.size}/${total} 个账号冷却中${why}`
    });
  }
  return out.sort((a, b) => b.used - a.used || Date.parse(a.resetsAt) - Date.parse(b.resetsAt));
}

// accountUsage is the usage card of one account of the local service: its own cooldowns, one
// window a model (or one for all its models), full until the cooldown ends; an account that can't
// serve says why instead.
export function accountUsage(account, cooldowns, now = Date.now()) {
  const user = labelOf(account);
  if (account.state === 'auth_required') {
    return { user, error: `这个 Google 账号需要重新登录：${SIGN_IN_HOW}，再选这个账号`, windows: [] };
  }
  if (!SERVING_STATES.has(account.state)) {
    const why = ACCOUNT_STATES[account.state] || account.state || '暂时不可用';
    return { user, error: `这个 Google 账号${why}${account.message ? `：${account.message}` : ''}`, windows: [] };
  }
  const windows = [];
  for (const c of cooldowns) {
    const until = Date.parse(c?.until ?? '');
    if (c?.account_id !== account.id || !Number.isFinite(until) || until <= now) continue;
    const reason = typeof c.reason === 'string' ? c.reason.trim() : '';
    windows.push({
      name: typeof c.model_id === 'string' && c.model_id ? c.model_id : '所有模型',
      used: 100,
      resetsAt: new Date(until).toISOString(),
      display: reason && reason.length <= 40 ? `冷却中：${reason}` : '冷却中'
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
    return { error: `本地 AI Studio 里还没有 Google 账号：${SIGN_IN_HOW}`, windows: [] };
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
  if (expired) notes.push(`${expired} 个需要重新登录`);
  if (restricted) notes.push(`${restricted} 个服务受限`);
  if (unavailable) notes.push(`${unavailable} 个暂时不可用`);
  const user = notes.length ? `${named}（${notes.join('，')}）` : named;
  if (!ordered.some(a => SERVING_STATES.has(a.state))) {
    const error = expired
      ? `${expired} 个 Google 账号都需要重新登录：${SIGN_IN_HOW}，再选要重新登录的账号`
      : restricted
        ? `${restricted} 个 Google 账号受 AI Studio 服务限制；请在管理页查看各账号的原因`
        : '本地 AI Studio 的 Google 账号暂时都不可用';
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
    const estimate = partial && cost === 0 ? '费用未计价'
      : `API 标价估算 ${dollars}${partial ? '（部分模型未计价）' : ''}`;
    const count = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(tokens);
    return [{ name: '今日用量（本地）', display: `${count} tokens · ${estimate}` }];
  } catch {
    // Older backends and failed reads leave the account/cooldown card intact, never a fake zero.
    return [];
  }
}

// proxyLine says which proxy the local service goes out through, where that comes from, a saved
// one set aside for another, and what it takes for the one set to apply (see studioProxy).
export function proxyLine(proxy, local, { commands = true } = {}) {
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
  if (proxy) windows.push({ name: '代理出口', display: proxyLine(proxy, local, { commands: false }) });
  if (String(routing?.routingStrategy || '').trim().toLowerCase() !== 'round-robin') {
    const order = parseAccountOrder(routing?.accountOrder || '');
    if (order.length) {
      windows.push({ name: '账号顺序', display: order.join(' → ') });
    }
  }
  const bindings = parseModelAccounts(routing?.modelAccounts ?? '');
  if (bindings.size) {
    const parts = [];
    for (const [model, ids] of bindings) {
      parts.push(`${model} → ${ids.join(', ')}`);
    }
    windows.push({ name: '模型绑定', display: parts.join('；') });
  }
  windows.push({
    name: '管理页',
    display: `${local.origin}（登录时选择添加新账号，可从连接页打开已认证的账号管理页）`
  });
  windows.push({ name: '后端管理', display: studioAutoUpdates(local.dataDir)
    ? '自动跟随官方最新稳定版，使用中会延后更新'
    : '版本与更新由你管理，可在后端管理页检查更新' });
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
  return err instanceof TooLate || err?.timedOut || Date.now() >= deadline ? LATE : err.message;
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
      message: '选择 Google 账号',
      placeholder: '',
      options: [
        { label: '添加新的 Google 账号', value: NEW_ACCOUNT, hint: browserOnly ? '打开登录窗口' : '导入 Chrome / Cookie，或浏览器登录' },
        ...accounts.map(a => ({
          label: labelOf(a),
          value: a.id,
          hint: a.state === 'auth_required'
            ? (browserOnly ? '需要重新登录：会打开登录窗口' : '需要在账号管理页重新登录')
            : ACCOUNT_STATES[a.state] || a.state || ''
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
  let page;
  try {
    page = await openProgressPage(() => progressSteps(sign, dataDir));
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
function progressSteps(sign, dataDir) {
  const steps = [
    { label: '准备本地 AI Studio 服务', state: 'done' },
    { label: '准备登录用的浏览器 Camoufox', state: 'pending' },
    { label: '在弹出的登录窗口里登录 Google 账号', state: 'pending' }
  ];
  let current;
  if (sign.at === 'service') {
    current = steps[0];
    const setup = setupStep(dataDir);
    if (setup?.step === 'download') Object.assign(current, { detail: '正在从 GitHub 下载', received: setup.received, total: setup.total });
    else current.detail = { install: '正在安装', start: '正在启动' }[setup?.step] ?? '正在检查';
  } else if (sign.at === 'login') {
    const camoufox = camoufoxState(dataDir);
    if (camoufox.ready) {
      steps[1].state = 'done';
      current = steps[2];
      current.detail = '登录窗口是单独弹出的，在里面登录即可，登录完可以关掉它。';
    } else {
      current = steps[1];
      if (camoufox.unpacking) current.detail = '正在解压';
      else Object.assign(current, { detail: '正在从 GitHub 下载（约 1.3 GB）', received: camoufox.received, total: camoufox.total });
    }
  } else {
    for (const step of steps) step.state = 'done';
  }
  if (current && sign.error) Object.assign(current, { state: 'failed', detail: '没有完成' });
  else if (current) current.state = 'active';
  return {
    note: '这个页面只显示进度，由 Magpie 的 magpie-gemini-web 插件打开；Google 登录在另外弹出的窗口里完成。',
    steps,
    done: sign.at === 'done',
    doneText: '登录完成了，可以关掉这个页面，回到 Magpie。',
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
  // Older hosts consume only base rates, silently underpricing long-context requests.
  const modelCost = _input?.magpie?.capabilities?.modelCost === 1;
  const inContainer = isContainerEnv();
  const cookieMethodLabel = inContainer
    ? '粘贴 Cookie 无头登录（Docker / 远程服务器推荐）'
    : '通过粘贴 Cookie 登录（无头 / 远程环境适用）';
  const studioProxyPrompt = {
    type: 'text',
    key: 'proxy',
    message: inContainer
      ? '访问 Google 的代理地址（容器 bridge 网络勿填 127.0.0.1，请填 http://host.docker.internal:<端口> 或宿主机局域网 IP；无需代理或已在管理页配置可留空）'
      : '访问 Google 的代理地址（无需代理或已配置默认代理可留空）',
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
    message: 'Google 账号索引（复制 Cookie 的同一窗口中 /u/N/ 里的 N；单账号留空为 0）',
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
      return `\n本地服务的代理出口：${proxyLine(await studioProxy(local, opts), local)}`;
    } catch {
      return '';
    }
  }

  // setupNote says a sign-in must set the service up first, which can take minutes.
  function setupNote() {
    const local = localStudio(opts);
    if (local?.backendMode === 'user') return `正在启动你选择的 AIStudio2API：${local.binaryPath}。浏览器登录所需的组件由该后端准备。\n`;
    let proxy = '';
    try {
      proxy = downloadProxy(studioDataDir(), opts.proxy);
    } catch {}
    const via = proxy ? `走代理 ${redactProxy(proxy)}` : '按 Magpie 的代理设置';
    const updates = readStudioConfig(local?.dataDir || studioDataDir())?.autoUpdate === false
      ? '当前使用手动更新' : '之后会在空闲时自动更新';
    return `本地 AI Studio 服务还没启动：要先启动它，首次未安装时会从 GitHub 下载官方最新版（${via}），${updates}，可能要等几分钟。${SETUP_PROXY_HINT}\n`;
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
      instructions: (serviceUp ? '' : setupNote()) + (progress ? `${PAGE_LINE}\n` : '') + LOGIN_STEPS +
        `\n若部署在 Docker / 无图形界面环境无法打开登录窗口，请返回改选「${cookieMethodLabel}」。` + note,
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
          const hint = local ? await proxyNote(local) : `\n${SETUP_PROXY_HINT}`;
          const error = `Google 登录没有完成：${failedWhy(err, deadline)}${hint}`;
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
      instructions: (progress ? `${PAGE_LINE}\n` : '') + RELOGIN_STEPS + await proxyNote(ready),
      async callback() {
        let local;
        try {
          local = await byDeadline(ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true }), deadline);
          progress?.login();
          const account = await studioLogin(local, chosen.id, { deadline });
          if (account?.state === 'auth_required') throw new Error(account.message || '账号仍然需要重新登录');
        } catch (err) {
          const error = `${labelOf(chosen)} 没有重新登录：${failedWhy(err, deadline)}${await proxyNote(local)}`;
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
    const page = await openStudioConnect({
      deadline: Date.now() + SIGN_IN_BUDGET_MS,
      accountId,
      prepare: () => ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true }),
      progress: () => {
        const step = setupStep(studioDataDir());
        if (step?.step === 'download') {
          const received = (step.received / 1048576).toFixed(1);
          const total = step.total ? ` / ${(step.total / 1048576).toFixed(1)} MB` : ' MB';
          return `正在下载本地 AI Studio 服务：${received}${total}`;
        }
        return step?.step === 'install' ? '正在安装本地 AI Studio 服务…' : '正在准备本地 AI Studio 服务…';
      }
    });
    return {
      url: page.url,
      method: 'auto',
      instructions: (accountId
        ? `请在账号管理页找到账号 ${accountId}，点击该账号的「重新登录」；完成后返回连接页，选择原账号并点「连接到 Magpie」。无需填写地址、API key 或管理员密码。\n`
        : '本地服务准备完成后，在连接页点「打开账号管理页」，添加 Google 账号；完成后返回连接页，选择账号并点「连接到 Magpie」。无需填写地址、API key 或管理员密码。\n') +
        `Chrome 导入或粘贴 Cookie 可以使用已有登录状态。浏览器登录首次需下载约 1.3 GB 的 Camoufox；可先在账号管理页完成下载和登录，再返回连接。若部署在 Docker / 远程服务器打不开 127.0.0.1 页面，请返回改选「${cookieMethodLabel}」直接粘贴 Cookie。\n` +
        'Magpie 本轮最多等 10 分钟，超时不会取消官方管理页的后台下载和登录；准备完成后重新发起连接并选择已有账号即可。\n' + SETUP_PROXY_HINT,
      async callback() {
        try {
          const { local, accounts } = await page.start();
          return afterLogin(local, accounts);
        } catch (err) {
          return { type: 'failed', error: `Google AI Studio 连接没有完成：${err.message}` };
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

  const connectMethod = {
    type: 'oauth',
    label: inContainer
      ? (supportsOfficialStudio() ? '打开连接页登录（需本机浏览器可访问 127.0.0.1）' : '添加账号并连接（此平台需自备程序或已有服务，且需可访问 127.0.0.1）')
      : (supportsOfficialStudio() ? SIGN_IN_METHOD : '添加账号并连接（此平台需自备程序或已有服务）'),
    prompts: dynamicAskPrompts(_input, '选择 Google 账号'),
    ask(inputs) {
      return accountAsk(inputs, false);
    },
    async authorize(inputs) {
      const id = inputs?.account;
      if (!id || id === NEW_ACCOUNT) return manageAccounts();
      const local = await ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true });
      const chosen = (await studioAccounts(opts)).find(a => a.id === id);
      if (!chosen) throw new Error(`本地 Google AI Studio 里没有启用的账号 ${id}`);
      if (chosen.state === 'auth_required') return manageAccounts(chosen.id);
      return { url: '', method: 'auto', instructions: '', callback: async () => afterLogin(local, chosen) };
    }
  };

  const browserMethod = {
    // Retain the direct isolated browser flow for hosts that cannot open a local page.
    type: 'oauth',
    label: '直接打开 Google 登录窗口',
    prompts: dynamicAskPrompts(_input, '选择 Google 账号'),
    ask(inputs) {
      return accountAsk(inputs, true);
    },
    async authorize(inputs) {
      const id = inputs?.account;
      if (!id || id === NEW_ACCOUNT) return addAccount();
      const local = await ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true });
      const chosen = (await studioAccounts(opts)).find(a => a.id === id);
      if (!chosen) throw new Error(`本地 Google AI Studio 里没有启用的账号 ${id}`);
      if (chosen.state === 'auth_required') return signInAgain(local, chosen);
      return { url: '', method: 'auto', instructions: '', callback: async () => accountSignIn(local, chosen) };
    }
  };

  const cookieMethod = {
    type: 'oauth',
    label: cookieMethodLabel,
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
      const containerProxyWarning = dockerProxyHint(proxy);
      const instructions = [
        firstInstall ? setupNote().trimEnd() : '',
        STUDIO_COOKIE_STEPS.replaceAll(STUDIO_CHAT_URL, loginURL),
        containerProxyWarning ? `注意：${containerProxyWarning}` : ''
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
            const proxyHint = dockerProxyHint(proxy);
            const note = local ? await proxyNote(local) : `\n${SETUP_PROXY_HINT}`;
            const hint = proxyHint ? `\n${proxyHint}${note}` : note;
            return { type: 'failed', error: `Cookie 导入没有完成：${failedWhy(err, deadline)}${hint}` };
          }
        }
      };
    }
  };

  const binaryMethod = {
    type: 'oauth',
    label: '指定 AIStudio2API 程序路径（高级）',
    prompts: [{
      type: 'text',
      key: 'binaryPath',
      message: '已解压的 AIStudio2API 可执行文件路径（普通登录会自动安装；切换程序前请停止已有服务）',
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
    label: '连接已有 AIStudio2API（地址 + API key）',
    placeholder: 'AIStudio2API PROXY_API_KEY',
    prompts: [{
      type: 'text',
      key: 'baseURL',
      message: 'AIStudio2API base URL (blank: default http://127.0.0.1:2048/v1)',
      placeholder: opts.baseURL,
      validate: value => {
        try {
          normalizeBaseURL(value || opts.baseURL);
        } catch (e) {
          return e.message;
        }
      }
    }, apiKeyPrompt('AIStudio2API API key', 'AIStudio2API PROXY_API_KEY')],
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
          baseURL: normalizeBaseURL(inputs?.baseURL || opts.baseURL)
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
      async usage(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== 'api') return { error: 'AI Studio 还没有登录', windows: [], signIn: 'kept' };
        if (!auth.metadata?.managed) {
          return { error: '连接已有 AIStudio2API 时读不到本地账户状态（外部服务不提供管理接口）', windows: [], signIn: 'kept' };
        }
        let c;
        try {
          c = credentials(auth, opts);
        } catch (err) {
          return { error: err.message, windows: [], signIn: 'kept' };
        }
        const local = localStudio(opts);
        if (!local) {
          return { error: '本地 AI Studio 服务还没有装好，下一次请求时会自动安装', windows: [], signIn: 'kept' };
        }
        if (!sameBackend(c, local)) {
          return { error: '本地 AI Studio 配置不匹配，请重新登录', windows: [], signIn: 'expired' };
        }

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
            return { error: '本地 AI Studio 服务没有在运行，下一次请求时会自动启动', windows: [], signIn: 'kept' };
          }
          return { error: `无法读取本地 AI Studio 状态: ${err.message}`, windows: [], signIn: 'kept' };
        }
        if (!Array.isArray(accounts?.accounts)) {
          return { error: '无法读取本地 AI Studio 账号列表，请刷新重试', windows: [], signIn: 'kept' };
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
        let card, selected;
        if (typeof id !== 'string' || !id) {
          const ids = auth.metadata.accounts;
          const group = Array.isArray(ids) && ids.length ? enabled.filter(a => ids.includes(a.id)) : enabled;
          selected = group;
          card = group.length || !Array.isArray(ids)
            ? poolUsage(group, cooling, Date.now(), routing)
            : { error: '本次导入的 AI Studio 账号均已停用或移除，请重新登录', windows: [] };
        } else {
          const account = enabled.find(a => a.id === id);
          selected = account ? [account] : [];
          card = account
            ? accountUsage(account, cooling)
            : { error: `本地 AI Studio 里已经没有这个账号（${auth.metadata.email || id}），可能被停用或删除了`, windows: [] };
        }
        if (!card.error && !hasCooldownsData) {
          card.windows.push({ name: '模型冷却', display: '未能读取冷却状态，请刷新重试' });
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
