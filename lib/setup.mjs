// Sign-in helpers for the one-click setup: turn what the user pasted into a Cookie header and
// add it to the local backend's account pool through its admin API.
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { t, isChinese } from './i18n.mjs';

// Do not infer support from a version: upstream and local builds can have the same version
// while silently ignoring proxy_id. Recheck at submission too, in case the service restarted.
export async function requireLoginBackend(setup, options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  let res, info;
  try {
    res = await fetchFn(`${setup.origin}/`, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    info = await res.json();
  } catch (err) {
    throw new Error(t(
      `Could not check whether the local Gemini Web backend can sign in (${setup.origin}): ${err.message}`,
      `无法确认本地 Gemini Web 后端的登录能力（${setup.origin}）：${err.message}`
    ));
  }
  if (info?.capabilities?.account_proxy_binding === true) return;
  const dataDir = options.dataDir || process.env.GEMINI_WEB_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'magpie-gemini-web');
  const platform = options.platform || process.platform;
  const script = fileURLToPath(new URL('../scripts/backend.mjs', import.meta.url));
  // PowerShell and POSIX shells both accept single-quoted literal arguments, but escape
  // apostrophes differently. Never interpolate credentials or proxy URLs into the hint.
  const quote = value => `'${value.replaceAll("'", platform === 'win32' ? "''" : "'\\''")}'`;
  const command = `node ${quote(script)} install --data-dir=${quote(path.resolve(dataDir))}`;
  const stop = platform === 'win32'
    ? t('end the gemini-web2api-go.exe for this data directory in Task Manager → Details', '在任务管理器的「详细信息」中结束本数据目录对应的 gemini-web2api-go.exe')
    : t('stop the gemini-web2api-go for this data directory in Activity Monitor or your process manager', '在活动监视器或进程管理器中停止本数据目录对应的 gemini-web2api-go');
  throw new Error(t(
    `The Gemini Web backend that is running cannot bind a proxy at sign-in. Upgrade it first. Quit Magpie, ${stop}, then run:\n${command}\nData directory: ${path.resolve(dataDir)}. If the download needs a proxy, set GEMINI_WEB_PROXY first. After the upgrade, open Magpie and sign in again; accounts and settings are kept.`,
    `正在运行的 Gemini Web 后端不支持登录时绑定代理，请先升级。先退出 Magpie，${stop}，再执行：\n${command}\n数据目录：${path.resolve(dataDir)}。如下载需要代理，请先设置 GEMINI_WEB_PROXY 环境变量。升级后重新打开 Magpie 并登录；账号和配置会保留。`
  ));
}

// The sign-in cookies a gemini.google.com request carries; without these the backend serves
// the request anonymously (or the account check fails). Since 2026-11-20, gemini.google.com
// redirects to the Google sign-in page when OSID is missing (upstream v4.31.1). A paste from
// a google.com page, or a copy of only the older seven names, drops it.
export const REQUIRED_COOKIES = ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', '__Secure-1PSID', 'OSID'];

// Domains whose cookies the browser sends to gemini.google.com.
const GEMINI_COOKIE_DOMAIN = /^\.?(gemini\.)?google\.com$/i;

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function pairsFromHeader(text) {
  const pairs = [];
  for (const part of text.split(/;|\r?\n/)) {
    const p = part.trim();
    const i = p.indexOf('=');
    if (i > 0) pairs.push([p.slice(0, i).trim(), p.slice(i + 1).trim()]);
  }
  return pairs;
}

// DevTools › Application › Cookies rows copied as text: name, value, domain, path, … separated
// by tabs. Only cookies for google.com / gemini.google.com are kept.
function pairsFromTable(text) {
  const pairs = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split('\t').map(c => c.trim());
    if (cols.length < 3 || !COOKIE_NAME.test(cols[0]) || !cols[1]) continue;
    if (GEMINI_COOKIE_DOMAIN.test(cols[2])) pairs.push([cols[0], cols[1]]);
  }
  return pairs;
}

function pairsFromJSON(text) {
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(v)) {
    // Cookie-editor style exports: [{ name, value, domain }, …]
    return v.filter(c => c && typeof c.name === 'string' && typeof c.value === 'string' &&
      (typeof c.domain !== 'string' || GEMINI_COOKIE_DOMAIN.test(c.domain)))
      .map(c => [c.name, c.value]);
  }
  if (v && typeof v === 'object') {
    if (typeof v.cookie === 'string') return pairsFromHeader(v.cookie);
    return Object.entries(v).filter(([k, val]) => k !== 'authuser' && typeof val === 'string').map(([k, val]) => [k, val]);
  }
  return null;
}

// Wrapping quotes and a leading "cookie:" label are stripped once, for both the cookie and a
// JSON authuser. Otherwise `"{"cookie","authuser":4}"` or `cookie: {"cookie","authuser":4}`
// imports the cookie and silently drops the index.
function cookiePasteText(input) {
  const text = String(input ?? '').trim().replace(/^['"]|['"]$/g, '').trim();
  return text.replace(/^cookie\s*:\s*/i, '');
}

// parseCookieInput accepts the Cookie request header (with or without the "cookie:" prefix),
// rows copied from DevTools' cookie table, or a JSON export, and returns a "k=v; k=v" header.
// It throws a message meant for the user when the sign-in cookies are missing.
export function parseCookieInput(input) {
  const text = cookiePasteText(input);
  if (!text) throw new Error(t(
    'No Cookie was received. Paste the cookie line from a gemini.google.com request header.',
    '没有收到 Cookie：请粘贴 gemini.google.com 请求头里 cookie 一行的值'
  ));

  let pairs = null;
  if (text.startsWith('{') || text.startsWith('[')) pairs = pairsFromJSON(text);
  if (!pairs && text.includes('\t')) pairs = pairsFromTable(text);
  if (!pairs) pairs = pairsFromHeader(text);

  const cookies = new Map();
  for (const [name, value] of pairs) {
    if (!COOKIE_NAME.test(name) || /[\x00-\x1f\x7f;]/.test(value) || !value) continue;
    if (!cookies.has(name)) cookies.set(name, value);
  }

  const missing = REQUIRED_COOKIES.filter(n => !cookies.has(n));
  if (missing.length) {
    throw new Error(isChinese()
      ? `Cookie 不完整，缺少 ${missing.join('、')}。请在开发者工具 Network 面板里，从发往 gemini.google.com 的请求的请求头复制 cookie 一行的完整值（不要从 Application 面板逐条复制）。`
      : `The Cookie is incomplete; missing ${missing.join(', ')}. In DevTools → Network, copy the full cookie line from a request to gemini.google.com (do not copy entries one by one from the Application panel).`);
  }
  return [...cookies].map(([n, v]) => `${n}=${v}`).join('; ');
}

// Pure ask() methods cannot declare an empty static select: Agent2API rejects empty select
// options with 502 for the whole provider. They also must not reuse the dynamic prompt's key:
// Agent2API keeps static prompts and drops an answered field whose key appears there, so the
// chosen account never reaches authorize(). Agent2API passes inputs whenever ask is a function.
// Magpie forwards inputs only when prompts.length > 0, so other hosts keep one inert text field.
export function dynamicAskPrompts(input, message) {
  if (input?.project?.id === 'agent2api') return [];
  const fields = message && typeof message === 'object' ? message : { message };
  return [{ type: 'text', key: 'dynamic_prompt', optional: true, condition: () => false, ...fields }];
}

const API_KEY_NEWLINE = /[\r\n]/;

// Same rules as credentials(): a key is a non-empty string with no newline. Checked before trim
// so a newline hidden after spaces is rejected rather than stored.
export function parseApiKeyInput(value) {
  if (typeof value !== 'string') throw new Error('API key must be a string');
  if (API_KEY_NEWLINE.test(value)) throw new Error('API key must not contain newline characters');
  const key = value.trim();
  if (!key) throw new Error('API key must not be empty');
  return key;
}

export function validateApiKeyPrompt(value) {
  try {
    parseApiKeyInput(value);
  } catch (err) {
    return err.message;
  }
}

// Hosts that declare prompts and authorize no longer draw their own API key box. The message
// must not mention Cookie, JSON, or PEM: Agent2API turns those labels into a multiline field.
export function apiKeyPrompt(message, placeholder, messages) {
  return {
    type: 'password',
    key: 'key',
    message,
    ...(messages ? { messages } : {}),
    placeholder,
    validate: validateApiKeyPrompt
  };
}

// Older hosts collect the key outside prompts and call authorize without it. Only a prompt that
// actually submitted `key` is validated and returned for the host to store.
export function extractApiKey(inputs) {
  if (!inputs || !Object.hasOwn(inputs, 'key')) return undefined;
  return parseApiKeyInput(inputs.key);
}

// authuser is the index in the exact browser session whose Cookie is copied, not an
// account ID. Reject malformed values before starting or mutating the local backend.
export function parseAuthuser(value) {
  if (value === undefined || value === null || value === '') return 0;
  const text = typeof value === 'string' ? value.trim() : String(value);
  if (!text && typeof value === 'string') return 0;
  const index = Number(text);
  if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(text) || !Number.isInteger(index) || index > 9) {
    throw new Error(t(
      'The account index must be an integer from 0 to 9: use the N from /u/N/app in the same window you copied the Cookie from. A single-account session can be left blank (0).',
      '账号索引须为 0–9 的整数：请填写复制 Cookie 的同一窗口中 /u/N/app 的 N；单账号会话可留空（0）'
    ));
  }
  return index;
}

// parseSignInPaste reads what was pasted into the one-click setup: the cookie, as
// parseCookieInput takes it, and the account index when the paste is a JSON object that names
// one ({"cookie": "...", "authuser": 4}), as a userscript copying from the /u/4/app tab can
// write it. authuser is undefined when the paste names none.
export function parseSignInPaste(input) {
  const cookie = parseCookieInput(input);
  let authuser;
  const text = cookiePasteText(input);
  if (text.startsWith('{')) {
    let v;
    try {
      v = JSON.parse(text);
    } catch {
      v = null;
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && v.authuser !== undefined && v.authuser !== null) {
      authuser = parseAuthuser(typeof v.authuser === 'number' ? String(v.authuser) : v.authuser);
    }
  }
  return { cookie, authuser };
}

const ADMIN_TIMEOUT_MS = 60000;
const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

// validateProxyURL checks a proxy URL meant for the backend's proxy pool (http, https, socks5,
// or socks5h). An empty or omitted value returns '', meaning no proxy is set here.
export function validateProxyURL(proxy) {
  if (proxy === undefined || proxy === null || proxy === '') return '';
  if (typeof proxy !== 'string') {
    throw new Error('Invalid option proxy: must be a string');
  }
  const trimmed = proxy.trim();
  if (!trimmed) return '';
  if (/[\r\n]/.test(trimmed)) {
    throw new Error('Invalid proxy URL: must not contain newlines');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(t(
      'Invalid proxy URL. Enter a full URL, for example http://127.0.0.1:7890 or socks5://127.0.0.1:1080.',
      '代理地址格式无效：请填写完整的 URL，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080'
    ));
  }
  if (!PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(t(
      'The proxy URL must start with http://, https://, socks5://, or socks5h://.',
      '代理地址必须以 http://、https://、socks5:// 或 socks5h:// 开头'
    ));
  }
  return trimmed;
}

// adminCall is one request to the backend's admin API. A request that gets no answer within
// ADMIN_TIMEOUT_MS fails with timeoutMessage when one is given: the backend was reached, but what
// it does for the request took too long.
async function adminCall(setup, fetchFn, method, path, body, timeoutMessage) {
  let res;
  try {
    res = await fetchFn(`${setup.origin}/admin/api/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${setup.adminToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS)
    });
  } catch (err) {
    if (timeoutMessage && err?.name === 'TimeoutError') throw new Error(timeoutMessage);
    throw new Error(t(
      `Could not reach the local Gemini Web backend (${setup.origin}): ${err?.message || err}`,
      `连不上本地 Gemini Web 后端（${setup.origin}）：${err?.message || err}`
    ));
  }
  let data = {};
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) throw new Error(t(
    `The local backend rejected the request (HTTP ${res.status}): ${data.error || 'unknown error'}`,
    `本地后端拒绝了请求（HTTP ${res.status}）：${data.error || 'unknown error'}`
  ));
  return data;
}

// ensureProxy makes sure the given proxy URL is present, enabled, and not circuit-broken in the
// backend's proxy pool before the backend reaches gemini.google.com to check a cookie.
export async function ensureProxy(setup, proxy, options = {}) {
  const url = validateProxyURL(proxy);
  if (!url) return null;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const name = options.name || 'Magpie';
  const listed = await adminCall(setup, fetchFn, 'GET', 'proxies');
  const items = Array.isArray(listed?.items) ? listed.items : [];
  const exact = items.find(p => p && p.url === url && Number.isInteger(p.id));
  if (exact) {
    if (!exact.enabled) {
      await adminCall(setup, fetchFn, 'PATCH', `proxies/${exact.id}`, { enabled: true });
    }
    if ((exact.fail_count ?? 0) > 0) {
      await adminCall(setup, fetchFn, 'POST', `proxies/${exact.id}/reset`);
    }
    return { id: exact.id, url };
  }
  const managed = items.find(p => p && p.name === name && Number.isInteger(p.id));
  if (managed) {
    await adminCall(setup, fetchFn, 'PATCH', `proxies/${managed.id}`, { name, url, enabled: true });
    if ((managed.fail_count ?? 0) > 0) {
      await adminCall(setup, fetchFn, 'POST', `proxies/${managed.id}/reset`);
    }
    return { id: managed.id, url };
  }
  const created = await adminCall(setup, fetchFn, 'POST', 'proxies', { name, url, weight: 1 });
  return { id: created.id, url };
}

// A cooled pool stays unusable for proxy_cooldown_min (120 by default) once fail_count reaches
// the backend's threshold. Login already resets the configured exit (ensureProxy); model tests
// and chat do not, so one tripped exit wedges every later request on proxy_unavailable (#88).
// Recover once, then wait out this backoff before trying again: a dead exit re-trips in a couple
// of client requests, and resetting on every one of those would dial it in a loop. Disabled
// exits are left disabled, and fallback_direct is never changed — a configured pool must not
// silently start using the machine's own address.
export const PROXY_RECOVERY_BACKOFF_MS = 60 * 1000;

let recoveryHold = null;
// lastLift stays up for the backoff even after a chat succeeds. A model test sends several
// requests at once; the ones already answered with proxy_unavailable must still retry the lift
// a sibling just performed, including when that sibling's success has cleared the hold.
let lastLift = null;
const recoveryFlights = new Map();

// resetProxyRecoveryState drops the in-process backoff. Tests use it so cases don't share a hold.
export function resetProxyRecoveryState() {
  recoveryHold = null;
  lastLift = null;
  recoveryFlights.clear();
}

// noteProxyPoolHealthy forgets a hold after a chat to that origin actually succeeded, so a later
// trip can be lifted immediately instead of waiting out the backoff.
export function noteProxyPoolHealthy(origin) {
  if (recoveryHold && recoveryHold.origin === origin) recoveryHold = null;
}

function cooledProxies(items) {
  const cooled = [];
  const seen = new Set();
  for (const proxy of items) {
    if (!proxy || !proxy.enabled || !Number.isInteger(proxy.id) || seen.has(proxy.id)) continue;
    if ((proxy.fail_count ?? 0) > 0) {
      seen.add(proxy.id);
      cooled.push(proxy);
    }
  }
  return cooled;
}

async function recoverCooledProxiesOnce(setup, options) {
  const now = options.now ?? Date.now();
  const backoffMs = options.backoffMs ?? PROXY_RECOVERY_BACKOFF_MS;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const listed = await adminCall(setup, fetchFn, 'GET', 'proxies');
  const items = Array.isArray(listed?.items) ? listed.items : [];
  if (items.length === 0) return { action: 'empty', origin: setup.origin };
  const enabled = items.filter(proxy => proxy && proxy.enabled && Number.isInteger(proxy.id));
  const cooled = cooledProxies(items);
  if (cooled.length === 0) {
    if (enabled.length === 0) return { action: 'disabled', origin: setup.origin };
    if (lastLift && lastLift.origin === setup.origin && now < lastLift.until) {
      return { action: 'reset', ids: [], origin: setup.origin, backoffMs: lastLift.backoffMs, already: true };
    }
    return { action: 'stuck', origin: setup.origin };
  }
  const fingerprint = cooled.map(proxy => proxy.id).sort((a, b) => a - b).join(',');
  if (recoveryHold && recoveryHold.origin === setup.origin && recoveryHold.fingerprint === fingerprint && now < recoveryHold.until) {
    return { action: 'held', origin: setup.origin, backoffMs: recoveryHold.backoffMs };
  }
  for (const proxy of cooled) {
    await adminCall(setup, fetchFn, 'POST', `proxies/${proxy.id}/reset`);
  }
  recoveryHold = { until: now + backoffMs, fingerprint, origin: setup.origin, backoffMs };
  lastLift = { until: now + backoffMs, origin: setup.origin, backoffMs };
  return { action: 'reset', ids: cooled.map(proxy => proxy.id), origin: setup.origin, backoffMs };
}

// recoverCooledProxies lifts circuit breakers on enabled exits that have recorded failures, once
// per cooled set per origin until the backoff passes or a chat to that origin succeeds. Callers
// that arrive while a lift is in flight share that one attempt. It does not enable a proxy and
// does not write runtime config.
export function recoverCooledProxies(setup, options = {}) {
  if (!setup || typeof setup.origin !== 'string' || !setup.origin || typeof setup.adminToken !== 'string' || !setup.adminToken) {
    return Promise.reject(new Error(t(
      'The local backend\'s admin credentials are missing, so the proxy circuit breaker cannot be reset.',
      '缺少本地后端的管理凭据，无法重置代理熔断'
    )));
  }
  const key = setup.origin;
  if (!options.isolated && recoveryFlights.has(key)) return recoveryFlights.get(key);
  let wrapped;
  const run = (async () => {
    await Promise.resolve();
    return recoverCooledProxiesOnce(setup, options);
  })();
  wrapped = run.finally(() => {
    if (recoveryFlights.get(key) === wrapped) recoveryFlights.delete(key);
  });
  if (!options.isolated) recoveryFlights.set(key, wrapped);
  return wrapped;
}

// classifyProxyFailure names the two backend 502s a fully unusable pool produces: the breaker
// message, and a dial that never reached Gemini because the exit itself refused the connection.
export function classifyProxyFailure(message) {
  if (typeof message !== 'string' || !message) return null;
  if (message.includes('proxy_unavailable')) return 'unavailable';
  if (message.includes('upstream error:') && /connection refused/i.test(message) && /proxyconnect|socks connect|proxy/i.test(message)) {
    return 'dial';
  }
  return null;
}

function proxyDialWhere(message) {
  const v4 = /dial tcp (\d{1,3}(?:\.\d{1,3}){3}):(\d+)/.exec(message);
  if (v4) return `${v4[1]}:${v4[2]}`;
  const v6 = /dial tcp \[([^\]]+)\]:(\d+)/.exec(message);
  if (v6) return `[${v6[1]}]:${v6[2]}`;
  return '';
}

function recoveryWait(backoffMs) {
  const seconds = Math.max(1, Math.round((backoffMs ?? PROXY_RECOVERY_BACKOFF_MS) / 1000));
  if (isChinese()) {
    if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
    return `${seconds} 秒`;
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return minutes === 1 ? '1 minute' : `${minutes} minutes`;
  }
  return seconds === 1 ? '1 second' : `${seconds} seconds`;
}

// explainProxyFailure is the toast text for those 502s. It names what to do next and that chat
// will not silently switch to a direct connection (the admin connectivity test still may).
export function explainProxyFailure(kind, upstreamMessage, recovery = {}) {
  const admin = recovery.origin ? `${recovery.origin}/admin` : t('the local admin panel', '本地管理面板');
  const wait = recoveryWait(recovery.backoffMs);
  if (kind === 'dial') {
    const where = proxyDialWhere(upstreamMessage);
    const target = where ? `${where} ` : '';
    const place = where ? ` at ${where}` : '';
    if (recovery.action === 'retried') {
      return t(
        `The proxy${place} refused the connection. The circuit breaker was reset once already, so this is not the usual 120-minute cooldown: check that the proxy is running and that the address and port are right. The plugin will not switch to a direct connection because of this.`,
        `代理连不上（${target}拒绝连接）。熔断已自动解开一次，所以不是在等约 120 分钟的冷却结束：请确认这个代理已启动、地址和端口正确。插件不会因此改走直连。`
      );
    }
    return t(
      `The proxy${place} refused the connection. Check that the proxy is running and that the address and port are right. The plugin will not switch to a direct connection.`,
      `代理连不上（${target}拒绝连接）。请确认代理已启动、地址和端口正确。插件不会改走直连。`
    );
  }
  if (recovery.action === 'disabled') {
    return t(
      `Every exit in the proxy pool is disabled, so the request was not sent. The plugin will not turn them back on, and it will not switch to a direct connection. Enable a working proxy at ${admin}, or clear the pool and try again. The admin panel's connectivity test can still succeed over a direct connection in this case. "Test model" and chat will not.`,
      `代理池里的出口都已停用，请求没有发出。插件不会自动重新启用它们，也不会改走直连。请到 ${admin} 启用可用代理，或清空代理池后再试。管理面板的连通性测试在这种情况下仍可能直连成功，「测试模型」和对话不会。`
    );
  }
  if (recovery.action === 'held') {
    return t(
      `Every proxy is in a circuit-breaker cooldown (about 120 minutes by default). The plugin already reset them once, but those exits are still unusable, so it did not reset them again (it will not reset them again within ${wait}). Check that the proxy is running and the address is right; wait and try again after it is fixed, or reset it manually at ${admin}. It will not switch to a direct connection (the admin panel's connectivity test may still show success).`,
      `代理都在熔断冷却中（默认约 120 分钟）。插件刚刚已重置过一次，但这些出口仍不可用，所以没有再次重置（${wait}内不会重复自动重置）。请确认代理已启动且地址正确；修好后稍等再测，或到 ${admin} 手动重置。不会自动改走直连（管理面板的连通性测试这时可能仍显示成功）。`
    );
  }
  if (recovery.action === 'error') {
    return t(
      `Every proxy is in a circuit-breaker cooldown or disabled, and the automatic reset failed (${recovery.message || 'unknown error'}). Reset them manually at ${admin}. The plugin will not switch to a direct connection.`,
      `代理都在熔断冷却或已停用，自动重置没有成功（${recovery.message || '未知错误'}）。请到 ${admin} 手动重置。插件不会改走直连。`
    );
  }
  if (recovery.action === 'empty' || recovery.action === 'stuck') {
    return t(
      `The proxy pool has no usable exit, so the request was not sent. Check at ${admin} whether a proxy is enabled and whether it is still in a circuit breaker. The plugin will not switch to a direct connection. The admin panel's connectivity test can still succeed over a direct connection.`,
      `代理池当前没有可用出口，请求没有发出。请到 ${admin} 查看代理是否启用、是否仍在熔断。插件不会改走直连，管理面板的连通性测试这时仍可能直连成功。`
    );
  }
  return t(
    'Every proxy is disabled or in a circuit-breaker cooldown (about 120 minutes by default), so the request was not sent. Reset the breaker or enable a proxy in the backend admin panel. The plugin will not turn on fallback_direct, so the admin panel\'s connectivity test can succeed while "Test model" and chat still fail.',
    '代理都已停用或在熔断冷却中（默认约 120 分钟），请求没有发出。请到后端管理面板重置熔断或启用代理。插件不会自动打开 fallback_direct，所以管理面板的连通性测试可能成功，而「测试模型」和对话仍会失败。'
  );
}

// The check is the backend fetching gemini.google.com with the cookie, directly or through the
// backend's own proxy pool: neither Magpie's proxy nor HTTP_PROXY reach it.
function proxyHint(setup) {
  return t(
    `The backend does not use Magpie's proxy and does not read the system proxy (HTTP_PROXY / HTTPS_PROXY). If Google is only reachable through a proxy, enter the proxy address when signing in (or set the plugin option proxy / the GEMINI_WEB_PROXY environment variable, or add it to the proxy pool at ${setup.origin}/admin; the sign-in password is adminToken in secrets.json in the data directory), then try again.`,
    `后端不走 Magpie 的代理，也不读系统代理（HTTP_PROXY / HTTPS_PROXY）：需要代理才能访问 Google 的话，请在登录时填写代理地址（或设置插件选项 proxy / 环境变量 GEMINI_WEB_PROXY，也可以在管理面板 ${setup.origin}/admin 的代理池里添加，登录口令是数据目录 secrets.json 里的 adminToken），然后重试。`
  );
}

// checkFailure is the error for a check that came back not ok. The backend words the cookie's
// own verdicts (signed out, redirected to sign-in, rate limited) itself and prefixes everything
// else, a failed fetch of gemini.google.com among it, with "检测失败" (explainCookieFailure).
function checkFailure(setup, detail) {
  if (detail.startsWith('检测失败')) {
    return new Error(t(
      `The backend could not reach gemini.google.com to check this Cookie (${detail}). ${proxyHint(setup)}`,
      `后端没能访问 gemini.google.com 来检测这个 Cookie（${detail}）。${proxyHint(setup)}`
    ));
  }
  return new Error(t(
    `This Cookie cannot sign in to Gemini: ${detail || 'the check did not pass'}`,
    `这个 Cookie 无法登录 Gemini：${detail || '检测未通过'}`
  ));
}

// importCookie adds the cookie to the backend's account pool and checks it signs in. An
// account that fails the check is removed again, and the error says why.
export async function importCookie(setup, cookie, options = {}) {
  const authuser = parseAuthuser(options.authuser);
  const fetchFn = options.fetchFn || globalThis.fetch;
  await requireLoginBackend(setup, options);
  let proxyId = Number.isInteger(options.proxyId) ? options.proxyId : undefined;
  if (options.proxy) {
    const ensured = await ensureProxy(setup, options.proxy, { fetchFn });
    if (ensured && Number.isInteger(ensured.id)) proxyId = ensured.id;
  }
  const label = options.label || `Magpie ${new Date().toISOString().slice(0, 10)}`;
  const added = await adminCall(setup, fetchFn, 'POST', 'cookies', {
    label,
    cookie,
    note: 'Added by Magpie one-click setup',
    authuser,
    ...(proxyId !== undefined ? { proxy_id: proxyId } : {})
  });
  if (!Number.isInteger(added.id)) throw new Error(t(
    'The local backend did not return an id for the new account.',
    '本地后端没有返回新账号的 id'
  ));

  let check;
  try {
    check = await adminCall(setup, fetchFn, 'POST', `cookies/${added.id}/check`, undefined,
      t(
        `The backend did not finish checking this Cookie within ${ADMIN_TIMEOUT_MS / 1000} seconds. The check needs the backend to reach gemini.google.com, and that step never returned, which usually means the backend cannot reach Google. ${proxyHint(setup)}`,
        `后端 ${ADMIN_TIMEOUT_MS / 1000} 秒内没检测完这个 Cookie：检测要由后端访问 gemini.google.com，这一步一直没有返回，多半是后端连不上 Google。${proxyHint(setup)}`
      ));
  } catch (err) {
    await adminCall(setup, fetchFn, 'DELETE', `cookies/${added.id}`).catch(() => {});
    throw err;
  }
  if (!check.ok) {
    await adminCall(setup, fetchFn, 'DELETE', `cookies/${added.id}`).catch(() => {});
    throw checkFailure(setup, check.detail || '');
  }
  return { id: added.id, detail: check.detail || '' };
}
