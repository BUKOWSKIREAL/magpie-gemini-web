import { normalizeBaseURL, settings, credentials, listModels, forward, makeOpenAIError, UNREACHABLE_HEADER, PLUGIN_ICON } from './lib/backend.mjs';
import { ensureBackend, localBackend, localSetup } from './lib/native.mjs';
import { registerMagpieCleanup, isPluginRemovedInActiveMagpie } from './lib/cleanup.mjs';
import { parseSignInPaste, parseAuthuser, importCookie, ensureProxy, validateProxyURL, requireLoginBackend, dynamicAskPrompts, apiKeyPrompt, extractApiKey, recoverCooledProxies, noteProxyPoolHealthy, classifyProxyFailure, explainProxyFailure } from './lib/setup.mjs';
import { usage, poolChoices, poolAccounts, accountEmail } from './lib/usage.mjs';
import { isContainerEnv, dockerProxyHint } from './lib/proc.mjs';
import { t, labelFields, messageFields } from './lib/i18n.mjs';

const ID = 'gemini-web';
const GEMINI_URL = 'https://gemini.google.com/app';

// Saved macOS Task sign-ins predate removal of the native bridge. Reject them here so their
// local key is not sent to the Gemini Web backend.
function retiredTask(auth) {
  return auth?.type === 'api' && auth.metadata?.mode === 'task';
}

function retiredTaskError() {
  return Object.assign(new Error(t(
    'The macOS native Task sign-in is retired. Sign in with Gemini Web instead.',
    'macOS 原生 Task 已停用，请改用 Gemini Web 登录'
  )), { signIn: 'expired' });
}

// The backend keeps the session alive by rotating its cookies, which signs the browser it came
// from out of Google. A private window that is closed afterwards gives the backend a session of
// its own.
function cookieSteps(loginURL, quick) {
  const indexStep = quick
    ? t(
      'For more than one account, paste the cookie together with the index from the address bar. When the address is /u/4/app, paste {"cookie":"…","authuser":4}. A cookie pasted on its own uses 0. A private window may use a different index from a normal window.',
      '多账号请把 cookie 和地址栏里的索引一起粘贴，例如地址是 /u/4/app 时粘贴 {"cookie":"…","authuser":4}；只粘贴 cookie 原文则按 0。无痕窗口中的索引可能和普通窗口不同。'
    )
    : t(
      'Check that this window\'s account index matches the one you just entered. A private window may use a different index from a normal window. If the address is /u/4/app, enter 4. If it is wrong, cancel and sign in again.',
      '确认这个窗口的目标账号索引与刚才填写的一致；无痕窗口中的索引可能和普通窗口不同。如地址是 /u/4/app，应填 4；填错请取消并重新登录。'
    );
  const pasteStep = quick
    ? t(
      '4. Find the cookie line and copy its full value (it must include OSID; copy it from a gemini.google.com request, not an export from a google.com page). For one account, paste that value. For more than one, paste {"cookie":"<that value>","authuser":N}',
      '4. 找到 cookie 那一行并复制它的完整值（必须含 OSID；从 gemini.google.com 的请求复制，不要从 google.com 页面导出）。单账号直接粘贴该值；多账号粘贴 {"cookie":"<该值>","authuser":N}'
    )
    : t(
      '4. Find the cookie line and copy its full value (it must include OSID; copy it from a gemini.google.com request, not an export from a google.com page), then paste it below',
      '4. 找到 cookie 那一行，复制它的完整值（必须含 OSID；从 gemini.google.com 的请求复制，不要从 google.com 页面导出），粘贴到下面'
    );
  return [
    t(
      'Use a private / incognito window (Firefox recommended), not the window where you normally stay signed in to Google. The backend refreshes this sign-in on a timer, and sharing it with your browser gets you signed out of Google.',
      '请用浏览器的无痕 / 隐私窗口（推荐 Firefox），不要用你平时登录着 Google 的窗口：后端会定时刷新这份登录，和浏览器共用会被 Google 踢出登录。'
    ),
    t(
      `1. Open ${loginURL} in that private window and sign in to the Google account you want to use`,
      `1. 在无痕窗口打开 ${loginURL} 并登录要使用的 Google 账号`
    ),
    indexStep,
    t(
      '2. Press F12 (⌥⌘I on macOS) to open developer tools, switch to the Network panel, and reload the page',
      '2. 按 F12（macOS 按 ⌥⌘I）打开开发者工具，切到 Network（网络）面板，刷新页面'
    ),
    t(
      '3. Click any gemini.google.com request in the list → Headers → Request Headers',
      '3. 点列表里任意一个 gemini.google.com 的请求 → Headers（标头）→ Request Headers（请求标头）'
    ),
    pasteStep,
    t(
      '5. Close the private window directly. Do not click Sign out (signing out invalidates this Cookie)',
      '5. 直接关掉无痕窗口，不要点「退出登录」（退出会让这份 Cookie 失效）'
    ),
    t(
      'The Cookie stays in the Gemini Web backend on this computer. It is not sent anywhere else.',
      'Cookie 只保存在本机的 Gemini Web 后端里，不会发到别处。'
    )
  ].join('\n');
}

// signInFor is the Magpie sign-in for one account of the local backend's pool: the backend's
// key, with the account's id for its usage card and its Google email, which names the card and
// keeps each Google account a sign-in of its own (Magpie takes two sign-ins with one email for
// one account, and two with neither for one when their key is the same). The account is the
// pool's own entry (see poolAccounts), which says the way out to read the email by; without
// one the email isn't read.
async function signInFor(local, account) {
  const email = account.email || await accountEmail(account).catch(() => undefined);
  return {
    type: 'success',
    key: local.apiKey,
    metadata: {
      baseURL: local.baseURL, account: account.id, ...(email ? { email } : {}),
      // The account index (/u/N) the email is for; usage takes the email only while it holds.
      ...(email && account.authuser > 0 ? { authuser: account.authuser } : {})
    }
  };
}

// managedBackend is the local backend this plugin set up, when baseURL points at it.
function managedBackend(baseURL, key) {
  if (isPluginRemovedInActiveMagpie()) return null;
  const local = localBackend() || (key ? localSetup() : null);
  return local && local.baseURL === baseURL && (!key || local.apiKey === key) ? local : null;
}

function requestURL(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  if (input && typeof input.url === 'string') return input.url;
  return '';
}

function isChatCompletion(input) {
  try {
    return new URL(requestURL(input)).pathname.endsWith('/chat/completions');
  } catch {
    return false;
  }
}

async function upstreamErrorMessage(res) {
  if (!res || res.status !== 502) return '';
  const type = res.headers.get('content-type') || '';
  if (type && !type.includes('json')) return '';
  let text;
  try {
    text = await res.clone().text();
  } catch {
    return '';
  }
  try {
    const message = JSON.parse(text)?.error?.message;
    return typeof message === 'string' ? message : '';
  } catch {
    return '';
  }
}

async function managedLocal(getAuth, opts) {
  try {
    const c = credentials(await getAuth(), opts);
    return managedBackend(c.baseURL, c.key);
  } catch {
    return null;
  }
}

// forwardManaged is forward(), but when the backend this plugin manages can't be reached it
// starts the backend and tries once more. A chat the managed backend rejects because every
// proxy is in circuit-breaker cooldown is lifted once and retried (#88); a dead or disabled
// pool is explained instead of being reset on every request.
async function forwardManaged(input, init, getAuth, opts) {
  const spare = input instanceof Request ? input.clone() : input;
  let res = await forward(input, init, getAuth, opts);
  let retryInput = spare;
  if (res.headers.get(UNREACHABLE_HEADER) === 'unreachable') {
    let c;
    try {
      c = credentials(await getAuth(), opts);
    } catch {
      return res;
    }
    if (!managedBackend(c.baseURL, c.key)) return res;
    try {
      await ensureBackend({ proxy: opts.proxy });
    } catch {
      return res;
    }
    retryInput = input instanceof Request ? spare.clone() : spare;
    res = await forward(spare, init, getAuth, opts);
  }
  return releaseCooledProxies(res, retryInput, init, getAuth, opts);
}

async function releaseCooledProxies(res, retryInput, init, getAuth, opts) {
  if (!isChatCompletion(retryInput)) return res;
  let origin = '';
  try {
    origin = new URL(requestURL(retryInput)).origin;
  } catch {
    return res;
  }
  if (res.ok) {
    noteProxyPoolHealthy(origin);
    return res;
  }

  const message = await upstreamErrorMessage(res);
  const kind = classifyProxyFailure(message);
  if (!kind) return res;

  let recovery = {};
  if (kind === 'unavailable') {
    const local = await managedLocal(getAuth, opts);
    if (local) {
      try {
        recovery = await recoverCooledProxies(local);
      } catch (err) {
        recovery = { action: 'error', message: String(err?.message || err).slice(0, 300), origin: local.origin };
      }
      if (recovery.action === 'reset') {
        const retried = await forward(retryInput, init, getAuth, opts);
        if (retried.ok) {
          noteProxyPoolHealthy(origin);
          return retried;
        }
        const retryMessage = await upstreamErrorMessage(retried);
        const retryKind = classifyProxyFailure(retryMessage);
        if (!retryKind) return retried;
        const retryRecovery = retryKind === 'dial'
          ? { action: 'retried', origin: local.origin }
          : { action: 'held', origin: local.origin, backoffMs: recovery.backoffMs };
        return makeOpenAIError(502, explainProxyFailure(retryKind, retryMessage, retryRecovery));
      }
    }
  }
  return makeOpenAIError(502, explainProxyFailure(kind, message, recovery));
}

export const GeminiWebPlugin = async (_input, options = {}) => {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    settings(options);
  }
  const { studio: _studio, ...webOptions } = options;
  const opts = settings(webOptions);
  registerMagpieCleanup(_input);
  const inContainer = isContainerEnv();
  const proxyPrompt = {
    type: 'text',
    key: 'proxy',
    ...(inContainer
      ? messageFields(
        'Proxy address for reaching Google (on a container bridge network do not use 127.0.0.1; use http://host.docker.internal:<port> or the host\'s LAN IP. Leave blank if you need no proxy or one is already in the proxy pool)',
        '访问 Google 的代理地址（容器 bridge 网络勿填 127.0.0.1，请填 http://host.docker.internal:<端口> 或宿主机局域网 IP；无需代理或已在代理池配置可留空）'
      )
      : messageFields(
        'Proxy address for reaching Google (leave blank if you need no proxy or one is already in the proxy pool)',
        '访问 Google 的代理地址（无需代理或已在代理池配置可留空）'
      )),
    placeholder: opts.proxy || (inContainer ? 'http://host.docker.internal:7890' : 'http://127.0.0.1:7890'),
    validate: value => {
      try {
        validateProxyURL(value);
      } catch (e) {
        return e.message;
      }
    }
  };

  const authuserPrompt = {
    type: 'text',
    key: 'authuser',
    ...messageFields(
      'Google account index (the N in /u/N/app in the same window you copied the Cookie from; leave blank for 0 on a single account; a private window may differ)',
      'Google 账号索引（复制 Cookie 的同一窗口中 /u/N/app 的 N；单账号留空为 0，无痕窗口可能不同）'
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

  // Bring a backend set up earlier back after Magpie or the computer restarts. Not awaited:
  // requests that arrive first start it themselves through forwardManaged.
  if (localBackend()) {
    ensureBackend({ proxy: opts.proxy })
      .then(async local => {
        if (!opts.proxy) return;
        await requireLoginBackend(local);
        await ensureProxy(local, opts.proxy);
      })
      .catch(err => console.error(`[gemini-web] could not start the local backend: ${err.message}`));
  }

  return {
    config: async cfg => {
      cfg.provider ??= {};
      cfg.provider[ID] ??= { name: 'Gemini Web', npm: '@ai-sdk/openai-compatible', api: opts.baseURL, models: {} };
    },
    auth: {
      provider: ID,
      icon: PLUGIN_ICON,
      // Two at once per sign-in, as a person with two Gemini tabs: an agent's first turn and
      // the session title it asks for alongside no longer wait one behind the other, which
      // Gemini Web can take minutes to answer (#33). The backend still caps each way out to
      // Google (per-IP limits), and Magpie's own setting on the provider goes over this.
      maxConcurrency: 2,
      methods: [{
        type: 'oauth',
        ...labelFields('Set up local Gemini Web (recommended)', '一键配置本地 Gemini Web（推荐）'),
        // quickSignIn asks nothing before the cookie: the proxy comes from the options, the
        // environment or the pool, and the account index from the paste (else 0).
        prompts: opts.quickSignIn ? [] : [proxyPrompt, authuserPrompt],
        ask(inputs) {
          if (opts.quickSignIn) return null;
          if (!inputs || !('proxy' in inputs)) return proxyPrompt;
          return 'authuser' in inputs ? null : authuserPrompt;
        },
        // Installs and starts the pinned backend while the user copies the Gemini cookie; the
        // callback then waits for it, configures its proxy pool when a proxy URL is given, and
        // imports the cookie (importCookie checks the backend can bind the account to a proxy).
        // The result carries the backend's own API key, so Magpie saves an API-key sign-in,
        // one for each Google account (see signInFor).
        async authorize(inputs) {
          const proxy = validateProxyURL(inputs?.proxy || opts.proxy || '');
          const answered = inputs?.authuser !== undefined && inputs?.authuser !== null && String(inputs.authuser).trim() !== '';
          const asked = parseAuthuser(inputs?.authuser);
          const loginURL = asked ? `https://gemini.google.com/u/${asked}/app` : GEMINI_URL;
          const ready = ensureBackend({ proxy });
          ready.catch(() => {});
          const proxyHint = dockerProxyHint(proxy, { container: inContainer });
          return {
            // An empty url keeps Magpie from opening a browser (openBrowser: false).
            url: opts.openBrowser ? loginURL : '',
            method: 'code',
            instructions: cookieSteps(loginURL, opts.quickSignIn) + (proxyHint ? t(`\n\nNote: ${proxyHint}`, `\n\n注意：${proxyHint}`) : ''),
            async callback(code) {
              let local, pasted, added, authuser = asked;
              try {
                pasted = parseSignInPaste(code);
                if (pasted.authuser !== undefined) {
                  if (answered && pasted.authuser !== asked) {
                    throw new Error(t(
                      `The pasted account index is ${pasted.authuser}, which does not match the ${asked} you entered. Check the window you copied the Cookie from, then sign in again.`,
                      `粘贴内容里的账号索引是 ${pasted.authuser}，和刚才填写的 ${asked} 不一致：请确认复制 Cookie 的窗口后重新登录`
                    ));
                  }
                  authuser = pasted.authuser;
                }
                local = await ready;
                added = await importCookie(local, pasted.cookie, { authuser, ...(proxy ? { proxy } : {}) });
              } catch (err) {
                const hint = dockerProxyHint(proxy, { container: inContainer });
                return { type: 'failed', error: hint ? `${err.message}\n${hint}` : err.message };
              }
              const account = (await poolAccounts().catch(() => [])).find(a => a.id === added.id);
              return signInFor(local, account || { id: added.id });
            }
          };
        }
      }, {
        type: 'api',
        ...labelFields('Connect an existing backend (custom address + API key)', '连接已有后端（自定义地址 + API key）'),
        placeholder: 'Backend API key (not a Google cookie)',
        prompts: [{
          type: 'text',
          key: 'baseURL',
          ...messageFields('Backend OpenAI base URL (blank: plugin default)', '后端的 OpenAI 地址（留空则用插件默认值）'),
          placeholder: opts.baseURL,
          validate: value => {
            try {
              normalizeBaseURL(value || opts.baseURL, opts);
            } catch (e) {
              return e.message;
            }
          }
        }, apiKeyPrompt('Backend API key', 'Backend API key (not a Google cookie)', { zh: '后端 API 密钥' })],
        // Magpie stores raw prompt inputs as metadata unless authorize returns its own;
        // write the resolved URL so a blank answer doesn't persist as baseURL: "".
        // A host that still collects the key itself omits `key`; return metadata only then.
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
            metadata: { baseURL: normalizeBaseURL(inputs?.baseURL || opts.baseURL, opts) }
          };
        }
      }, {
        type: 'oauth',
        ...labelFields('Add a Google account already in the local backend', '添加本地后端里已有的 Google 账号'),
        // ask() lists the pool as it is now. The static prompt only keeps prompts non-empty
        // for Magpie, and does not share the account key Agent2API would then drop.
        prompts: dynamicAskPrompts(_input, messageFields('Choose a Google account', '选择 Google 账号')),
        async ask(inputs) {
          if (inputs?.account) return null;
          if (!localBackend()) throw new Error(t(
            'There is no local backend yet. Set up local Gemini Web first.',
            '还没有本地后端：请先用「一键配置本地 Gemini Web」'
          ));
          const choices = await poolChoices();
          if (!choices.length) throw new Error(t(
            'The local backend has no enabled Google account.',
            '本地后端里没有启用的 Google 账号'
          ));
          return {
            type: 'select',
            key: 'account',
            ...messageFields('Choose a Google account', '选择 Google 账号'),
            placeholder: '',
            options: choices.map(c => ({ label: c.label, value: String(c.id), hint: c.hint }))
          };
        },
        async authorize(inputs) {
          const local = localBackend();
          if (!local) throw new Error(t(
            'There is no local backend yet. Set up local Gemini Web first.',
            '还没有本地后端：请先用「一键配置本地 Gemini Web」'
          ));
          const id = Number(inputs?.account);
          const chosen = (await poolChoices()).find(c => c.id === id);
          if (!chosen) throw new Error(t(
            `The local backend has no enabled account #${inputs?.account}`,
            `本地后端里没有启用的账号 #${inputs?.account}`
          ));
          return {
            url: '',
            method: 'auto',
            instructions: '',
            callback: async () => signInFor(local, chosen)
          };
        }
      }],
      async loader(getAuth) {
        const auth = await getAuth();
        if (retiredTask(auth)) throw retiredTaskError();
        if (auth?.type !== 'api') return {};
        const c = credentials(auth, opts);
        return {
          apiKey: c.key,
          baseURL: c.baseURL,
          // Gemini Web allows 10 attachments, and a signed-in prompt over max_prompt_bytes is
          // uploaded as message.txt, which takes one of those slots. AI Studio calls forward()
          // without this flag.
          fetch: (input, init) => forwardManaged(input, init, getAuth, { ...opts, maxImages: 'auto' })
        };
      },
      // Magpie's usage card: the 5-hour and weekly limits of each Google account in the local
      // backend's pool, as gemini.google.com/usage shows them. A backend this plugin doesn't
      // manage keeps its accounts out of reach. No read marks the sign-in: the Magpie key
      // belongs to the backend, not to Google.
      async usage(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== 'api') return { error: t('Gemini Web is not signed in yet', 'Gemini Web 还没有登录'), windows: [], signIn: 'kept' };
        if (retiredTask(auth)) return { error: retiredTaskError().message, windows: [], signIn: 'expired' };
        let c;
        try {
          c = credentials(auth, opts);
        } catch (err) {
          return { error: err.message, windows: [], signIn: 'kept' };
        }
        if (!managedBackend(c.baseURL, c.key)) {
          return { error: t(
            'Usage can only be read from the local backend this plugin manages (an existing backend connection cannot be read).',
            '只能读取插件自己管理的本地后端的额度（连接已有后端时读不到）'
          ), windows: [], signIn: 'kept' };
        }
        const { account, email, authuser } = auth.metadata || {};
        return { ...(await usage(Number.isInteger(account) ? { account, email, authuser } : {})), signIn: 'kept' };
      }
    },
    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        if (auth?.type !== 'api') return provider.models;
        if (retiredTask(auth)) throw retiredTaskError();
        const c = credentials(auth, opts);
        try {
          return await listModels(c, opts);
        } catch (err) {
          if (!err.unreachable || !managedBackend(c.baseURL, c.key)) throw err;
          await ensureBackend({ proxy: opts.proxy });
          return listModels(c, opts);
        }
      }
    }
  };
};

export { AIStudioPlugin } from './lib/studio.mjs';
export default GeminiWebPlugin;
