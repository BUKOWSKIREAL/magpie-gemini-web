import { citeStream, citeJSON, dropLateReasoning } from './cite.mjs';
import { isLocalHTTPHost, LOCAL_HTTP_HOST_HINT } from './proc.mjs';
import { validateProxyURL } from './setup.mjs';

export const DEFAULT_BASE = 'http://127.0.0.1:8083/v1';
export const PLUGIN_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIj48ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9ImEiIHgxPSIyIiB5MT0iMyIgeDI9IjIwIiB5Mj0iMjEiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj48c3RvcCBvZmZzZXQ9IjAlIiBzdG9wLWNvbG9yPSIjMDZCNkQ0Ii8+PHN0b3Agb2Zmc2V0PSI1MCUiIHN0b3AtY29sb3I9IiMzQjgyRjYiLz48c3RvcCBvZmZzZXQ9IjEwMCUiIHN0b3AtY29sb3I9IiM4QjVDRjYiLz48L2xpbmVhckdyYWRpZW50PjxsaW5lYXJHcmFkaWVudCBpZD0iYiIgeDE9IjE0IiB5MT0iMiIgeDI9IjIyIiB5Mj0iMTAiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj48c3RvcCBvZmZzZXQ9IjAlIiBzdG9wLWNvbG9yPSIjOEI1Q0Y2Ii8+PHN0b3Agb2Zmc2V0PSIxMDAlIiBzdG9wLWNvbG9yPSIjRUM0ODk5Ii8+PC9saW5lYXJHcmFkaWVudD48L2RlZnM+PHBhdGggZD0iTTEwIDMuMkMxMC4zNSAzLjIgMTAuNjIgMy40NSAxMC43MiAzLjhDMTEuNDUgNi44NSAxMy4xNSA4LjU1IDE2LjIgOS4yOEMxNi41NSA5LjM4IDE2LjggOS42NSAxNi44IDEwQzE2LjggMTAuMzUgMTYuNTUgMTAuNjIgMTYuMiAxMC43MkMxMy4xNSAxMS40NSAxMS40NSAxMy4xNSAxMC43MiAxNi4yQzEwLjYyIDE2LjU1IDEwLjM1IDE2LjggMTAgMTYuOEM5LjY1IDE2LjggOS4zOCAxNi41NSA5LjI4IDE2LjJDOC41NSAxMy4xNSA2Ljg1IDExLjQ1IDMuOCAxMC43MkMzLjQ1IDEwLjYyIDMuMiAxMC4zNSAzLjIgMTBDMy4yIDkuNjUgMy40NSA5LjM4IDMuOCA5LjI4QzYuODUgOC41NSA4LjU1IDYuODUgOS4yOCAzLjhDOS4zOCAzLjQ1IDkuNjUgMy4yIDEwIDMuMloiIHRyYW5zZm9ybT0idHJhbnNsYXRlKC0wLjUgMi41KSBzY2FsZSgxLjEyKSIgZmlsbD0idXJsKCNhKSIvPjxwYXRoIGQ9Ik0xOC4yIDEuOEMxOC40MiAxLjggMTguNiAxLjk1IDE4LjY2IDIuMTZDMTkuMDggMy44MiAyMC4wMiA0Ljc2IDIxLjY4IDUuMThDMjEuODkgNS4yNCAyMi4wNCA1LjQyIDIyLjA0IDUuNjRDMjIuMDQgNS44NiAyMS44OSA2LjA0IDIxLjY4IDYuMUMyMC4wMiA2LjUyIDE5LjA4IDcuNDYgMTguNjYgOS4xMkMxOC42IDkuMzMgMTguNDIgOS40OCAxOC4yIDkuNDhDMTcuOTggOS40OCAxNy44IDkuMzMgMTcuNzQgOS4xMkMxNy4zMiA3LjQ2IDE2LjM4IDYuNTIgMTQuNzIgNi4xQzE0LjUxIDYuMDQgMTQuMzYgNS44NiAxNC4zNiA1LjY0QzE0LjM2IDUuNDIgMTQuNTEgNS4yNCAxNC43MiA1LjE4QzE2LjM4IDQuNzYgMTcuMzIgMy44MiAxNy43NCAyLjE2QzE3LjggMS45NSAxNy45OCAxLjggMTguMiAxLjhaIiBmaWxsPSJ1cmwoI2IpIi8+PGNpcmNsZSBjeD0iMTcuOCIgY3k9IjE4LjIiIHI9IjEuMzUiIGZpbGw9IiM2MzY2RjEiLz48L3N2Zz4=';

const MEDIA_SPECIAL = /(?:^|[-_])(image|music|canvas|video|research)(?:[-_]|$)/i;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const NEWLINE_CHARS = /[\r\n]/;

// The backend has no effort parameter: extended thinking uses separate "<id>-thinking-medium"
// and "<id>-thinking" models. A base model with such twins offers low (itself), medium (when
// "<id>-thinking-medium" exists), and high ("<id>-thinking"), while the twins aren't listed on
// their own; a request that names one directly still goes through. Magpie maps any other level
// to the nearest declared one before it reaches us; direct callers get the same rule.
const THINKING_SUFFIX = '-thinking';
const MEDIUM_THINKING_SUFFIX = '-thinking-medium';
const LOW_EFFORTS = new Set(['none', 'minimal', 'low']);
const MODEL_CACHE_MS = 10 * 60 * 1000;
const knownModels = new Map();

// Set on the 502 forward() returns when the backend can't be reached at all, so a caller that
// manages the backend can start it and retry.
export const UNREACHABLE_HEADER = 'X-Gemini-Web-Backend';

const KNOWN_OPTIONS = new Set([
  'baseURL',
  'proxy',
  'allowTools',
  'allowImages',
  'contextLimit',
  'outputLimit',
  'requestTimeoutMs',
  'modelTimeoutMs',
  'stripCitations',
  'quickSignIn',
  'openBrowser',
  'allowInsecureBaseURL'
]);

export function makeOpenAIError(status, message, extraHeaders = {}) {
  const codeMap = {
    400: 'invalid_request_error',
    401: 'unauthorized',
    404: 'not_found',
    502: 'bad_gateway',
    504: 'gateway_timeout'
  };
  const body = JSON.stringify({
    error: {
      message,
      type: status >= 500 ? 'api_error' : 'invalid_request_error',
      param: null,
      code: codeMap[status] || null
    }
  });
  const headers = new Headers({
    'content-type': 'application/json',
    ...extraHeaders
  });
  if (status === 401) {
    headers.set('X-Magpie-Sign-In', 'expired');
  }
  return new Response(body, { status, headers });
}

export function normalizeBaseURL(value, opts = {}) {
  if (typeof value !== 'string') {
    throw new Error('Invalid base URL: must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('Invalid base URL: must not be empty');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid base URL: malformed URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid base URL: protocol must be HTTP or HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid base URL: credentials not allowed in URL');
  }
  if (parsed.search) {
    throw new Error('Invalid base URL: query parameters not allowed');
  }
  if (parsed.hash) {
    throw new Error('Invalid base URL: URL fragment not allowed');
  }
  if (parsed.protocol === 'http:' && opts.allowInsecureBaseURL !== true && !isLocalHTTPHost(parsed.hostname)) {
    throw new Error(`Invalid base URL: HTTP only allowed for local loopback (${LOCAL_HTTP_HOST_HINT}); remote must use HTTPS or set allowInsecureBaseURL: true`);
  }
  let pathname = parsed.pathname;
  while (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }
  if (pathname === '/' || pathname === '') {
    pathname = '/v1';
  } else if (pathname === '/v1' || pathname.endsWith('/v1')) {
    // valid
  } else {
    throw new Error('Invalid base URL: path must end in /v1 or be root');
  }
  return `${parsed.origin}${pathname}`;
}

export function settings(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Plugin options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (!KNOWN_OPTIONS.has(key)) {
      throw new Error(`Unknown plugin option: ${key}`);
    }
  }

  // Off by default: plain HTTP to a non-local host is almost always a mistake. The explicit
  // opt-in allows an HTTP backend on a LAN or a private domain (a NAS, a reverse proxy).
  let allowInsecureBaseURL = false;
  if (options.allowInsecureBaseURL !== undefined) {
    if (typeof options.allowInsecureBaseURL !== 'boolean') {
      throw new Error('Invalid option allowInsecureBaseURL: must be a boolean');
    }
    allowInsecureBaseURL = options.allowInsecureBaseURL;
  }

  let baseURL = DEFAULT_BASE;
  if (options.baseURL !== undefined) {
    baseURL = normalizeBaseURL(options.baseURL, { allowInsecureBaseURL });
  }

  let proxy = '';
  if (options.proxy !== undefined) {
    proxy = validateProxyURL(options.proxy);
  } else if (process.env.GEMINI_WEB_PROXY) {
    proxy = validateProxyURL(process.env.GEMINI_WEB_PROXY);
  }

  // On by default: coding agents send tools with every request and don't read toolcall,
  // so turning this off only means every one of their requests gets a 400.
  let allowTools = true;
  if (options.allowTools !== undefined) {
    if (typeof options.allowTools !== 'boolean') {
      throw new Error('Invalid option allowTools: must be a boolean');
    }
    allowTools = options.allowTools;
  }

  // On by default: multimodal chat models read images in a chat.
  let allowImages = true;
  if (options.allowImages !== undefined) {
    if (typeof options.allowImages !== 'boolean') {
      throw new Error('Invalid option allowImages: must be a boolean');
    }
    allowImages = options.allowImages;
  }

  let contextLimit = 1000000;
  if (options.contextLimit !== undefined) {
    if (!Number.isInteger(options.contextLimit) || options.contextLimit <= 0) {
      throw new Error('Invalid option contextLimit: must be a positive integer');
    }
    contextLimit = options.contextLimit;
  }

  // Advertised as each model's limit.output, which Magpie exposes as max_output_tokens.
  // The plugin does not send this as max_tokens and does not cut the reply to it.
  // 65536 is Gemini's documented maximum output for current models; 8192 only made
  // clients stop early (#116). A contextLimit below that, with no outputLimit of its
  // own, clamps the advertisement so a context-only option still loads.
  let outputLimit = 65536;
  let explicitOutputLimit = false;
  if (options.outputLimit !== undefined) {
    if (!Number.isInteger(options.outputLimit) || options.outputLimit <= 0) {
      throw new Error('Invalid option outputLimit: must be a positive integer');
    }
    outputLimit = options.outputLimit;
    explicitOutputLimit = true;
  }

  if (outputLimit > contextLimit) {
    if (!explicitOutputLimit) {
      outputLimit = contextLimit;
    } else {
      throw new Error('Invalid option outputLimit: cannot exceed contextLimit');
    }
  }

  // The backend sends nothing until a reply's first words, and Gemini Web can queue a request
  // for minutes before them (3.6 Flash: 48 s to 6.5 minutes), sending the backend only a heartbeat
  // a minute, which it waits through. The plugin can't tell that queue from a stuck backend, so
  // it waits as long as it may: under the 10 minutes Magpie gives a provider to begin answering,
  // so this timeout reaches the client rather than Magpie's. That also outlasts
  // 4.26.0-magpie.1's three tries of 180 s each, 2 s apart: 544 s (#33).
  let requestTimeoutMs = 570000;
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

  // Gemini's citation markers come out of replies unless this is false: text that means them,
  // as code about them does, would lose them too.
  let stripCitations = true;
  if (options.stripCitations !== undefined) {
    if (typeof options.stripCitations !== 'boolean') {
      throw new Error('Invalid option stripCitations: must be a boolean');
    }
    stripCitations = options.stripCitations;
  }

  // Off by default: one-click setup asks for the proxy and the account index before the cookie.
  // On, it asks neither (the proxy comes from the proxy option, GEMINI_WEB_PROXY or the pool,
  // and the index from the paste, else 0), for people who add accounts often.
  let quickSignIn = false;
  if (options.quickSignIn !== undefined) {
    if (typeof options.quickSignIn !== 'boolean') {
      throw new Error('Invalid option quickSignIn: must be a boolean');
    }
    quickSignIn = options.quickSignIn;
  }

  // On by default: one-click setup opens gemini.google.com in the default browser. Off, it only
  // shows the address, for people who copy the cookie from a private window anyway.
  let openBrowser = true;
  if (options.openBrowser !== undefined) {
    if (typeof options.openBrowser !== 'boolean') {
      throw new Error('Invalid option openBrowser: must be a boolean');
    }
    openBrowser = options.openBrowser;
  }

  return {
    baseURL,
    allowInsecureBaseURL,
    proxy,
    allowTools,
    allowImages,
    contextLimit,
    outputLimit,
    requestTimeoutMs,
    modelTimeoutMs,
    stripCitations,
    quickSignIn,
    openBrowser
  };
}

export function credentials(auth, opts) {
  if (!auth || typeof auth !== 'object' || auth.type !== 'api') {
    throw new Error('Invalid authentication: expected api type');
  }
  if (typeof auth.key !== 'string') {
    throw new Error('API key must be a string');
  }
  if (NEWLINE_CHARS.test(auth.key)) {
    throw new Error('API key must not contain newline characters');
  }
  const key = auth.key.trim();
  if (key.length === 0) {
    throw new Error('API key must not be empty');
  }

  let baseURL = opts?.baseURL || DEFAULT_BASE;
  const metaBase = auth.metadata?.baseURL;
  if (typeof metaBase === 'string' && metaBase.trim().length > 0) {
    baseURL = normalizeBaseURL(metaBase, opts);
  }

  return { key, baseURL };
}

export async function listModels(c, opts) {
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
    const error = new Error('Failed to reach backend models endpoint: ' + (err?.message || err));
    error.status = 502;
    error.unreachable = true;
    throw error;
  }

  if (!res.ok) {
    const error = new Error(`Failed to list models: HTTP ${res.status}`);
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

  const seen = new Set();
  const validIds = [];

  for (const item of body.data) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
      throw new Error('Invalid model entry in response: expected object with string id');
    }
    const id = item.id;
    if (!id || CONTROL_CHARS.test(id)) {
      throw new Error('Invalid model entry in response: invalid id format');
    }
    if (!id.startsWith('gemini-')) {
      continue;
    }
    if (MEDIA_SPECIAL.test(id)) {
      continue;
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    validIds.push(id);
  }

  if (validIds.length === 0) {
    throw new Error('No usable Gemini models found in backend response');
  }

  const ids = new Set(validIds);
  knownModels.set(modelCacheKey(c), { ids, at: Date.now() });

  const result = Object.create(null);
  for (const id of validIds) {
    if (id.endsWith(THINKING_SUFFIX) && ids.has(id.slice(0, -THINKING_SUFFIX.length))) continue;
    if (id.endsWith(MEDIUM_THINKING_SUFFIX) && ids.has(id.slice(0, -MEDIUM_THINKING_SUFFIX.length))) continue;
    const isTwin = id.endsWith(THINKING_SUFFIX) || id.endsWith(MEDIUM_THINKING_SUFFIX);
    const hasMedium = !isTwin && ids.has(id + MEDIUM_THINKING_SUFFIX);
    const hasHigh = !isTwin && ids.has(id + THINKING_SUFFIX);
    const variants = {};
    if (hasMedium || hasHigh) {
      variants.low = {};
      if (hasMedium) variants.medium = {};
      if (hasHigh) variants.high = {};
    }
    result[id] = {
      id,
      providerID: 'gemini-web',
      name: id,
      api: {
        id,
        url: c.baseURL,
        npm: '@ai-sdk/openai-compatible'
      },
      limit: {
        context: opts.contextLimit,
        output: opts.outputLimit
      },
      capabilities: {
        temperature: false,
        reasoning: true,
        attachment: opts.allowImages,
        toolcall: opts.allowTools,
        input: {
          text: true,
          image: opts.allowImages
        },
        output: {
          text: true
        }
      },
      cost: {
        input: 0,
        output: 0,
        cache: {
          read: 0,
          write: 0
        }
      },
      options: {},
      headers: {},
      variants,
      status: 'active'
    };
  }

  return result;
}

function modelCacheKey(c) {
  return `${c.baseURL}\n${c.key}`;
}

// thinkingTwin returns the model a chat request should run on for its reasoning_effort, or null
// to leave it alone. The twin is only used when the backend lists it; if the list can't be
// fetched the request goes out unchanged.
async function thinkingTwin(body, c, opts) {
  const effort = body.reasoning_effort;
  const model = body.model;
  if (typeof effort !== 'string' || LOW_EFFORTS.has(effort)) return null;
  if (typeof model !== 'string' || model.endsWith(THINKING_SUFFIX) || model.endsWith(MEDIUM_THINKING_SUFFIX)) return null;

  let cached = knownModels.get(modelCacheKey(c));
  if (!cached || Date.now() - cached.at > MODEL_CACHE_MS) {
    try {
      await listModels(c, opts);
    } catch {
      return null;
    }
    cached = knownModels.get(modelCacheKey(c));
  }
  if (effort === 'medium' && cached?.ids.has(model + MEDIUM_THINKING_SUFFIX)) {
    return model + MEDIUM_THINKING_SUFFIX;
  }
  const twin = model + THINKING_SUFFIX;
  return cached?.ids.has(twin) ? twin : null;
}

// waitTimer aborts its signal when one wait on the backend, from start() to stop(), outlasts ms.
function waitTimer(ms) {
  const controller = new AbortController();
  let timeout;
  return {
    signal: controller.signal,
    start() {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        controller.abort(new DOMException(`The backend sent nothing for ${ms} ms`, 'TimeoutError'));
      }, ms);
    },
    stop() {
      clearTimeout(timeout);
    }
  };
}

// timedBody passes a response body on, timing each read from the backend with timer. Time the
// reader of the returned stream takes between reads doesn't count.
function timedBody(body, timer) {
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      timer.start();
      let piece;
      try {
        piece = await reader.read();
      } finally {
        timer.stop();
      }
      if (piece.done) controller.close();
      else controller.enqueue(piece.value);
    },
    cancel(reason) {
      timer.stop();
      return reader.cancel(reason);
    }
  });
}

// keyRefused says whether an error on Gemini's own API is the AI Studio service refusing the key.
// From 0.2.18 it says so as Gemini does: 400 API_KEY_INVALID for a wrong key, 403 for none. A 403
// from Google itself ("The caller does not have permission") is about the account, not the key.
function keyRefused(status, text) {
  let error;
  try {
    const body = JSON.parse(text);
    error = (Array.isArray(body) ? body[0] : body)?.error;
  } catch {
    return false;
  }
  if (status === 400) return Array.isArray(error?.details) && error.details.some(detail => detail?.reason === 'API_KEY_INVALID');
  return error?.status === 'PERMISSION_DENIED' && /unregistered callers/.test(error.message);
}

const GEMINI_CALL = /^\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;

// geminiTarget is where a call on Gemini's own API goes at the AI Studio service, with the model
// it names: the service's /v1beta, beside the /v1 that baseURL always ends in. Magpie draws with
// an image model there (the model's npm is @ai-sdk/google, see listStudioModels), asking
// <baseURL>/models/<id>:streamGenerateContent?alt=sse. null for any other request, and for one
// with any other query.
function geminiTarget(url, baseURL) {
  const base = new URL(baseURL);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname + '/')) return null;
  const m = GEMINI_CALL.exec(url.pathname.slice(base.pathname.length));
  if (!m || url.hash || (url.search && url.search !== '?alt=sse')) return null;
  let model;
  try {
    model = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  return { url: `${baseURL}beta/models/${m[1]}:${m[2]}${url.search}`, model };
}

// The line Magpie ends a drawing's prompt with when a size is asked for (drawPrompt): a ratio
// given as one, or the nearest of its usual ones to a WIDTHxHEIGHT size.
const ASPECT_LINE = /\n\nAspect ratio: (\d+(?:\.\d+)?):(\d+(?:\.\d+)?)\./;

// aspectRatio moves the aspect ratio a generateContent request's prompt names to
// imageConfig.aspectRatio, as one of aspects, the model's: the one named when the model takes it,
// else the nearest. With the line in its prompt, gemini-3.1-flash-lite-image (seen on
// AIStudio2API 0.2.17) answered with no image at all, each of three times; with imageConfig it
// drew. A request that names a ratio in imageConfig already is left as it is.
function aspectRatio(body, aspects) {
  const config = body.generationConfig && typeof body.generationConfig === 'object' ? body.generationConfig : {};
  if (config.imageConfig?.aspectRatio) return;
  const contents = Array.isArray(body.contents) ? body.contents : [];
  const content = contents.findLast(c => c?.role === 'user' && Array.isArray(c.parts));
  const part = content?.parts.find(p => typeof p?.text === 'string' && ASPECT_LINE.test(p.text));
  if (!part) return;
  const [, w, h] = ASPECT_LINE.exec(part.text);
  const asked = `${w}:${h}`;
  const log = r => Math.log(Number(r.split(':')[0]) / Number(r.split(':')[1]));
  const nearest = aspects.includes(asked)
    ? asked
    : aspects.reduce((best, r) => Math.abs(log(r) - log(asked)) < Math.abs(log(best) - log(asked)) ? r : best);
  part.text = part.text.replace(ASPECT_LINE, '');
  body.generationConfig = { ...config, imageConfig: { ...config.imageConfig, aspectRatio: nearest } };
}

// Gemini Web rejects a request with more than 10 attachments (gemini-web2api-go's
// maxAttachmentFiles). A signed-in prompt longer than max_prompt_bytes (default 128000)
// is uploaded as message.txt and takes one of those slots, so 10 images plus that file
// is 11. Only the Gemini Web plugin sets maxImages: 'auto'; AI Studio does not.
const GEMINI_WEB_ATTACHMENT_LIMIT = 10;
const GEMINI_WEB_MAX_PROMPT_BYTES = 128000;
// Room for formatToolResult's rewrite and for the tool-protocol wording this estimate
// approximates rather than copies. messagesToPrompt's own labels are counted below.
const GEMINI_WEB_PROMPT_SLACK = 8192;
// Raw text and tool JSON, before those labels. Past this, formatting can push the
// prompt over max_prompt_bytes, so the message.txt slot is reserved early (#106).
const GEMINI_WEB_RAW_RESERVE_AT = 96000;
const ROLE_PREFIX_BYTES = {
  system: Buffer.byteLength('[System instruction]: '),
  assistant: Buffer.byteLength('[Assistant]: '),
  tool: Buffer.byteLength('[Tool result]: ')
};
const PROMPT_GAP_BYTES = 2;
const TOOL_CALL_WRAP_BYTES = Buffer.byteLength('```tool_call\n{"name": "", "arguments": }\n```');
const TOOL_PROTOCOL_BYTES = 2048;
const TOOL_RESULT_WRAP_BYTES = 256;

function utf8Bytes(value) {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (value == null) return 0;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return GEMINI_WEB_MAX_PROMPT_BYTES;
  }
}

function textContentBytes(content) {
  if (typeof content === 'string') return content ? utf8Bytes(content) : 0;
  if (!Array.isArray(content)) return 0;
  let bytes = 0;
  let parts = 0;
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string' && part.text) {
      bytes += utf8Bytes(part.text);
      parts++;
    }
  }
  if (parts > 1) bytes += parts - 1;
  return bytes;
}

// toolDefinitionJSON is the compact tool list messagesToPrompt embeds. tool_choice "none"
// leaves the tools out of the prompt, so they do not count toward the file.
function toolDefinitionJSON(body) {
  const tools = Array.isArray(body.tools) && body.tools.length > 0 ? body.tools
    : Array.isArray(body.functions) && body.functions.length > 0 ? body.functions
    : null;
  if (!tools || body.tool_choice === 'none') return '';
  let forced = '';
  const choice = body.tool_choice;
  if (choice && typeof choice === 'object') {
    const name = choice.function?.name ?? choice.name;
    if (typeof name === 'string') forced = name;
  }
  const defs = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const fn = tool.type === 'function' && tool.function && typeof tool.function === 'object' ? tool.function : tool;
    const name = typeof fn.name === 'string' ? fn.name : '';
    if (forced && name !== forced) continue;
    defs.push({
      name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters ?? null
    });
  }
  return defs.length ? JSON.stringify(defs) : '';
}

// estimateGeminiWebPromptBytes approximates the UTF-8 length messagesToPrompt produces,
// which is what max_prompt_bytes compares. Image URLs are not part of that prompt.
function estimateGeminiWebPromptBytes(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let bytes = 0;
  let parts = 0;
  const addPart = n => {
    if (n <= 0) return;
    bytes += n;
    parts++;
  };
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'system' || msg.role === 'assistant' || msg.role === 'tool' ? msg.role : '';
    let piece = textContentBytes(msg.content);
    if (role) piece += ROLE_PREFIX_BYTES[role];
    if (msg.role === 'tool') piece += TOOL_RESULT_WRAP_BYTES;
    if (typeof msg.name === 'string') piece += utf8Bytes(msg.name);
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        const fn = call?.function;
        piece += TOOL_CALL_WRAP_BYTES;
        if (fn && typeof fn === 'object') {
          piece += utf8Bytes(fn.name);
          piece += utf8Bytes(fn.arguments);
        }
      }
    }
    addPart(piece);
  }
  const defs = toolDefinitionJSON(body);
  if (defs) {
    bytes += TOOL_PROTOCOL_BYTES + utf8Bytes(defs);
    parts += 2;
  }
  if (parts > 1) bytes += (parts - 1) * PROMPT_GAP_BYTES;
  return bytes;
}

function rawGeminiWebPromptBytes(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let bytes = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    bytes += textContentBytes(msg.content);
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        const fn = call?.function;
        if (fn && typeof fn === 'object') {
          bytes += utf8Bytes(fn.name);
          bytes += utf8Bytes(fn.arguments);
        }
      }
    }
  }
  const defs = toolDefinitionJSON(body);
  if (defs) bytes += utf8Bytes(defs);
  return bytes;
}

function contextFileLikely(body) {
  return estimateGeminiWebPromptBytes(body) > GEMINI_WEB_MAX_PROMPT_BYTES - GEMINI_WEB_PROMPT_SLACK
    || rawGeminiWebPromptBytes(body) > GEMINI_WEB_RAW_RESERVE_AT;
}

function duplicateImageText(n) {
  return `[Duplicate image omitted: identical to attached image #${n} in this request]`;
}

function omittedImageText() {
  return `[Earlier image omitted to stay within Gemini Web's limit of ${GEMINI_WEB_ATTACHMENT_LIMIT} attachments per request]`;
}

function imageSpots(messages) {
  const spots = [];
  messages.forEach((msg, mi) => {
    if (!Array.isArray(msg?.content)) return;
    msg.content.forEach((part, pi) => {
      if (part?.type !== 'image_url') return;
      const url = part.image_url?.url;
      if (typeof url !== 'string' || !url.trim()) return;
      spots.push({ mi, pi, url });
    });
  });
  return spots;
}

// planImageSlots keeps the newest copy of each image URL, then the newest `limit` of those.
// Earlier copies become a short note so the model still knows an image was there.
function planImageSlots(spots, limit) {
  const newest = new Map();
  for (let i = spots.length - 1; i >= 0; i--) {
    if (!newest.has(spots[i].url)) newest.set(spots[i].url, i);
  }
  const uniqueIdx = [];
  for (let i = 0; i < spots.length; i++) {
    if (newest.get(spots[i].url) === i) uniqueIdx.push(i);
  }
  const drop = new Set(uniqueIdx.slice(0, Math.max(0, uniqueIdx.length - limit)));
  const numberOf = new Map();
  let n = 0;
  for (const i of uniqueIdx) {
    if (!drop.has(i)) numberOf.set(spots[i].url, ++n);
  }
  let extra = 0;
  const texts = spots.map((spot, i) => {
    if (newest.get(spot.url) === i && !drop.has(i)) return null;
    const kept = numberOf.get(spot.url);
    const text = kept ? duplicateImageText(kept) : omittedImageText();
    extra += utf8Bytes(text) + 1;
    return text;
  });
  return { texts, extra };
}

// fitGeminiWebImages rewrites a chat body so Gemini Web is not asked for an 11th attachment.
// Returns whether the body changed. A request that already fits is left byte for byte.
function fitGeminiWebImages(body) {
  if (!Array.isArray(body?.messages)) return false;
  const spots = imageSpots(body.messages);
  if (!spots.length) return false;
  const base = estimateGeminiWebPromptBytes(body);
  const raw = rawGeminiWebPromptBytes(body);
  let limit = contextFileLikely(body) ? GEMINI_WEB_ATTACHMENT_LIMIT - 1 : GEMINI_WEB_ATTACHMENT_LIMIT;
  let plan = planImageSlots(spots, limit);
  // Placeholders are new prompt text. If they cross the line, reserve the slot too.
  if (limit === GEMINI_WEB_ATTACHMENT_LIMIT && (
    base + plan.extra > GEMINI_WEB_MAX_PROMPT_BYTES - GEMINI_WEB_PROMPT_SLACK
    || raw + plan.extra > GEMINI_WEB_RAW_RESERVE_AT
  )) {
    limit = GEMINI_WEB_ATTACHMENT_LIMIT - 1;
    plan = planImageSlots(spots, limit);
  }
  if (plan.texts.every(text => text == null)) return false;
  for (let i = 0; i < spots.length; i++) {
    if (plan.texts[i] == null) continue;
    const { mi, pi } = spots[i];
    body.messages[mi].content[pi] = { type: 'text', text: plan.texts[i] };
  }
  return true;
}

export async function forward(input, init, getAuth, opts) {
  const req = new Request(input, init);

  let auth;
  try {
    auth = await getAuth();
  } catch {
    return makeOpenAIError(401, 'Authentication loader failed');
  }

  if (!auth || auth.type !== 'api') {
    return makeOpenAIError(401, 'Unauthorized: backend API key required');
  }

  let c;
  try {
    c = credentials(auth, opts);
  } catch (err) {
    return makeOpenAIError(401, 'Unauthorized: ' + err.message);
  }

  let reqUrl;
  try {
    reqUrl = new URL(req.url);
  } catch {
    return makeOpenAIError(400, 'Invalid request URL');
  }

  // AI Studio's image models are asked on Gemini's own API (opts.imageModel, see imageModelOf)
  const gemini = opts.imageModel ? geminiTarget(reqUrl, c.baseURL) : null;
  const geminiUrl = gemini?.url;

  if ((reqUrl.search || reqUrl.hash) && !geminiUrl) {
    return makeOpenAIError(400, 'Query parameters and fragments are not allowed');
  }

  const chatUrl = `${c.baseURL}/chat/completions`;
  const modelsUrl = `${c.baseURL}/models`;
  const incomingUrl = `${reqUrl.origin}${reqUrl.pathname}`;

  if (incomingUrl !== chatUrl && incomingUrl !== modelsUrl && !geminiUrl) {
    return makeOpenAIError(404, 'Endpoint not found');
  }

  if (incomingUrl === chatUrl && req.method !== 'POST') {
    return makeOpenAIError(400, 'Method not allowed: /chat/completions requires POST');
  }
  if (geminiUrl && req.method !== 'POST') {
    return makeOpenAIError(400, 'Method not allowed: generateContent requires POST');
  }
  if (incomingUrl === modelsUrl && req.method !== 'GET') {
    return makeOpenAIError(400, 'Method not allowed: /models requires GET');
  }

  const headers = new Headers();
  headers.set('Authorization', `Bearer ${c.key}`);
  const accept = req.headers.get('accept');
  if (accept) {
    headers.set('accept', accept);
  } else {
    headers.set('accept', 'application/json');
  }
  const contentType = req.headers.get('content-type');
  if (contentType) {
    headers.set('content-type', contentType);
  }

  let rawBody = null;
  if (incomingUrl === chatUrl) {
    try {
      rawBody = await req.text();
    } catch {
      return makeOpenAIError(400, 'Failed to read request body');
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return makeOpenAIError(400, 'Invalid JSON body');
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return makeOpenAIError(400, 'Request body must be a JSON object');
    }

    const hasTools = (Array.isArray(body.tools) && body.tools.length > 0) ||
                     (Array.isArray(body.functions) && body.functions.length > 0);
    if (!opts.allowTools && hasTools) {
      return makeOpenAIError(400, `Tool calls are turned off for magpie-gemini-web. Turn them on with: magpie plugin options magpie-gemini-web '{"allowTools":true}'`);
    }

    if (body.messages !== undefined) {
      if (!Array.isArray(body.messages)) {
        return makeOpenAIError(400, 'messages must be an array');
      }
      for (const msg of body.messages) {
        if (!msg || typeof msg !== 'object') {
          return makeOpenAIError(400, 'Message entries must be objects');
        }
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (!part || typeof part !== 'object') {
              return makeOpenAIError(400, 'Message content parts must be objects');
            }
            if (part.type === 'text') {
              if (typeof part.text !== 'string') {
                return makeOpenAIError(400, 'Text content must contain a text string');
              }
            } else if (part.type === 'image_url') {
              if (!opts.allowImages) {
                return makeOpenAIError(400, `Image input is turned off for magpie-gemini-web. Turn it on with: magpie plugin options magpie-gemini-web '{"allowImages":true}'`);
              }
              if (!part.image_url || typeof part.image_url.url !== 'string' || !part.image_url.url.trim()) {
                return makeOpenAIError(400, 'Image content must contain an image_url URL');
              }
            } else {
              return makeOpenAIError(400, 'Unsupported content type; only text and image_url are supported');
            }
          }
        } else if (msg.content !== null && msg.content !== undefined && typeof msg.content !== 'string') {
          return makeOpenAIError(400, 'Message content must be string or array of parts');
        }
      }
    }

    let imagesTrimmed = false;
    if (opts?.maxImages === 'auto' && fitGeminiWebImages(body)) imagesTrimmed = true;

    const twin = opts.nativeThinking ? null : await thinkingTwin(body, c, opts);
    if (twin) {
      body.model = twin;
      rawBody = JSON.stringify(body);
    } else if (imagesTrimmed) {
      rawBody = JSON.stringify(body);
    }
  } else if (geminiUrl) {
    try {
      rawBody = await req.text();
    } catch {
      return makeOpenAIError(400, 'Failed to read request body');
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return makeOpenAIError(400, 'Invalid JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return makeOpenAIError(400, 'Request body must be a JSON object');
    }

    if (!opts.allowTools && Array.isArray(body.tools) && body.tools.length > 0) {
      return makeOpenAIError(400, `Tool calls are turned off for magpie-gemini-web. Turn them on with: magpie plugin options magpie-gemini-web '{"allowTools":true}'`);
    }

    // A text model is asked on chat completions, where allowImages holds. One the service's list
    // can't tell of goes no further: an unreachable service is answered as one, for a managed one
    // to be started again (forwardManagedStudio).
    let aspects;
    try {
      aspects = await opts.imageModel(c, gemini.model);
    } catch (err) {
      if (err?.unreachable) {
        return makeOpenAIError(502, 'Bad gateway: failed to reach backend service', { [UNREACHABLE_HEADER]: 'unreachable' });
      }
      if (err?.signIn === 'expired') {
        return makeOpenAIError(401, 'Unauthorized: AI Studio refused the key');
      }
      return makeOpenAIError(503, `Can't tell whether ${gemini.model} is one of AI Studio's image models: ${err?.message || err}`);
    }
    if (!aspects) {
      return makeOpenAIError(400, `${gemini.model} isn't one of AI Studio's image models: generateContent here is for those alone, and a text model is asked on /chat/completions`);
    }
    aspectRatio(body, aspects);
    rawBody = JSON.stringify(body);
  }

  // requestTimeoutMs bounds each wait on the backend, for the response headers and then for each
  // piece of the body, so a long streamed reply that keeps coming is never cut off.
  const timer = waitTimer(opts.requestTimeoutMs);
  const signal = AbortSignal.any([req.signal, timer.signal]);

  let upstreamRes;
  timer.start();
  try {
    // Bun's fetch drops a connection idle for 300 s; the timer sets the deadline instead.
    upstreamRes = await fetch(geminiUrl || incomingUrl, {
      method: req.method,
      headers,
      body: rawBody,
      signal,
      redirect: 'error',
      timeout: false
    });
  } catch (err) {
    if (req.signal.aborted) {
      throw req.signal.reason || new DOMException('The operation was aborted.', 'AbortError');
    }
    if (timer.signal.aborted || err?.name === 'TimeoutError') {
      return makeOpenAIError(504, 'Gateway timeout: backend request timed out');
    }
    if (err?.name === 'AbortError') {
      throw err;
    }
    return makeOpenAIError(502, 'Bad gateway: failed to reach backend service', { [UNREACHABLE_HEADER]: 'unreachable' });
  } finally {
    timer.stop();
  }

  const respHeaders = new Headers(upstreamRes.headers);
  respHeaders.delete('content-encoding');
  respHeaders.delete('content-length');
  if (upstreamRes.status === 401) {
    respHeaders.set('X-Magpie-Sign-In', 'expired');
  }

  // Gemini's citation markers come out of a chat reply, streamed or whole (see cite.mjs).
  // On a Gemini Web chat stream, stripping runs first and releases a held reasoning tail
  // before the answer text. dropLateReasoning then removes reasoning that still arrives
  // after the answer, including a tail flushed on the finish chunk. It also runs when
  // stripping is off. AI Studio sets nativeThinking and keeps its reasoning stream,
  // including Deep Research.
  let respBody = upstreamRes.body && timedBody(upstreamRes.body, timer);
  if (geminiUrl && (upstreamRes.status === 400 || upstreamRes.status === 403) && respBody) {
    const text = await new Response(respBody).text();
    if (keyRefused(upstreamRes.status, text)) {
      return makeOpenAIError(401, 'Unauthorized: AI Studio refused the key');
    }
    respBody = text;
  }
  const type = upstreamRes.headers.get('content-type') || '';
  const chatBody = incomingUrl === chatUrl && upstreamRes.ok && respBody;
  if (chatBody && type.includes('text/event-stream')) {
    if (opts.stripCitations) {
      respBody = citeStream(respBody, { releaseReasoningBeforeContent: !opts.nativeThinking });
    }
    if (!opts.nativeThinking) respBody = dropLateReasoning(respBody);
  } else if (opts.stripCitations && chatBody && type.includes('json')) {
    respBody = citeJSON(await new Response(respBody).text());
  }

  return new Response(respBody, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: respHeaders
  });
}
