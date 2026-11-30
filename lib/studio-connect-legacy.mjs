import http from 'node:http';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { studioAdmin, studioBrowserSession } from './studio-native.mjs';
import { currentLocale, embedJson, escapeHtml, textFor } from './i18n.mjs';

const LINGER_MS = 2 * 60 * 1000;
const TIMEOUT_ZH = 'Magpie 本轮连接等待已到 10 分钟。已打开的官方账号管理页仍可继续下载浏览器和登录，已导入的账号会保留。请等准备完成，再回到 Magpie 选「添加账号并连接（推荐）」并选择已有账号。';
const TIMEOUT_EN = 'Magpie stopped waiting after 10 minutes. The official account admin page that is already open can keep downloading the browser and signing in, and imported accounts are kept. When preparation finishes, go back to Magpie, choose "Add an account and connect (recommended)", and select the existing account.';
const eligible = account => typeof account?.id === 'string' && account.id && account.enabled !== false &&
  !['auth_required', 'disabled'].includes(account.state);

// This short-lived page prepares the managed service and returns one chosen account.
// No API key, admin password or Google cookie is placed in HTML or URLs.
// A standalone page opens the service origin in another window. Mounted on the authorization
// page, accountsURL stays on that same origin so an embedded window is not sent to another port.
function legacyCopy(tr) {
  return {
    lang: tr('en', 'zh-CN'),
    title: tr('Connect Google AI Studio', '连接 Google AI Studio'),
    preparing: tr('Preparing the local service. Please wait…', '正在准备本地服务，请稍候…'),
    preparingShort: tr('Preparing the local service…', '正在准备本地服务…'),
    addStep: tr('1. Add or sign in to a Google account', '1. 添加或登录 Google 账号'),
    addHelp: tr('Open account management and, under Add account, choose Chrome import, paste a Cookie, or browser sign-in. What is available depends on the system and the service. An account that is already there can go straight to the next step.', '打开账号管理页，在“添加账户”中选择 Chrome 导入、粘贴 Cookie 或浏览器登录。可用方式由系统和服务决定；已有账号可以直接进行下一步。'),
    manage: tr('Open account management ↗', '打开账号管理页 ↗'),
    chooseStep: tr('2. Choose an account and connect to Magpie', '2. 选择账号，连接到 Magpie'),
    chooseHelp: tr('After the import, come back to this page. The account list refreshes on its own. One connection is one account. After importing more than one, sign in again in Magpie and choose another.', '完成导入后回到此页，账号列表会自动刷新。一次连接一个账号；导入多个账号后，可以在 Magpie 中再次登录并选择。'),
    accountLabel: tr('Google account', 'Google 账号'),
    waiting: tr('Waiting for an account…', '等待账号…'),
    connect: tr('Connect to Magpie', '连接到 Magpie'),
    cancel: tr('Cancel', '取消'),
    actionFail: tr('That did not finish. Please try again.', '操作没有完成，请重试。'),
    popupBlocked: tr('The browser blocked account management. Allow this page to open a new window, then try again.', '浏览器阻止了账号管理页，请允许本页打开新窗口后重试。'),
    connected: tr('Connected. You can close this page and return to Magpie.', '连接完成，可以关闭此页并回到 Magpie。'),
    cancelled: tr('Sign-in cancelled. Imported accounts are kept.', '已取消登录。已导入的账号会保留。'),
    statusFail: tr('Accounts could not be read. Check that the local service is still running.', '暂时无法读取账号，请确认本地服务仍在运行。'),
    reauthStep: tr('1. Sign in to the original account again', '1. 重新登录原账号'),
    reauthHelp: tr('Open account management, find the original account named above, and click Re-login for that account. Then return here and confirm the connection.', '打开账号管理页，找到上方提示的原账号，点击该账号的「重新登录」。完成后返回此页确认连接。'),
    chooseAccount: tr('Choose an account', '请选择账号'),
    waitingImport: tr('Waiting for an imported or signed-in account…', '等待导入或登录账号…'),
    needsLogin: tr(' (needs sign-in or to be enabled)', '（需要登录或启用）'),
    reauthDetail: tr(
      'On the account admin page, find account {id}, click Re-login for that account, then return here and confirm the connection.',
      '请在账号管理页找到账号 {id}，点击该账号的「重新登录」，完成后返回这里确认连接。'
    ),
    readyDetail: tr('Finish the import or sign-in on the account admin page, then come back here and choose an account.', '在账号管理页完成导入或登录，然后回到这里选择账号。'),
    closed: tr('The sign-in page was closed. Sign in again in Magpie.', '登录页面已关闭，请在 Magpie 中重新登录。'),
    alreadyDone: tr('Sign-in already finished. Return to Magpie.', '登录已经完成，请回到 Magpie。'),
    cancelKept: tr('Sign-in cancelled. Imported accounts are kept, and you can choose them in Magpie later.', '已取消登录。已导入的账号会保留，可以稍后在 Magpie 中选择。'),
    notReady: tr('The local service is still being prepared.', '本地服务还在准备中。'),
    badSession: tr('The local service did not return a valid admin session.', '本地服务没有返回有效的管理会话。'),
    stayHere: tr('Account management has to stay on this sign-in page.', '账号管理页必须留在当前登录页。'),
    unavailable: tr('This account is not signed in, is disabled, or was removed. Fix it on the account admin page and try again.', '这个账号尚未登录、已停用或已移除，请在账号管理页处理后重试。'),
    localOnly: tr('Account management only supports the local AI Studio service this plugin runs.', '账号管理只支持插件托管的本机 AI Studio 服务。')
  };
}

function renderLegacyPage(nonce, copy) {
  let html = PAGE;
  for (const [key, value] of Object.entries(copy)) html = html.replaceAll(`@@${key}@@`, escapeHtml(value));
  return html.replaceAll('__UI__', embedJson(copy)).replaceAll('NONCE', nonce);
}

export function createStudioConnect({ prepare, progress = () => '', deadline, accountId, fetchFn, originOf, accountsURL, onClose }) {
  // Request callbacks do not inherit AsyncLocalStorage. Agent2API's fetch throws without the
  // store that was active when this page opened, so restore that context for every request.
  // The page's language is captured now for the same reason: a later request has no locale store.
  const tr = textFor(currentLocale());
  const copy = legacyCopy(tr);
  const bindContext = AsyncLocalStorage.snapshot();
  const token = crypto.randomBytes(24).toString('hex');
  const nonce = crypto.randomBytes(16).toString('base64');
  let ownOrigin = '', local, started, ended = false, error = '', chosen, linger, timer;
  let resolveResult, rejectResult;
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  result.catch(() => {}); // authorize may return before the host starts its callback
  const adminOptions = () => ({ fetchFn, timeoutMs: Math.max(1, Math.min(5000, deadline - Date.now())) });
  const pageOrigin = () => originOf ? originOf() : ownOrigin;

  function finish(err, account) {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    error = err?.message || '';
    chosen = account;
    if (err) rejectResult(err);
    else resolveResult({ local, account });
    linger = setTimeout(close, LINGER_MS);
    linger.unref();
  }
  function close() {
    if (!ended) finish(new Error(copy.closed));
    clearTimeout(linger);
    onClose?.();
  }
  async function accounts() {
    const response = await studioAdmin(local, 'GET', '/api/accounts', null, adminOptions());
    return (Array.isArray(response?.accounts) ? response.accounts : [])
      .filter(a => a && typeof a.id === 'string' && (!accountId || a.id === accountId));
  }
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  const base = `/${token}`;
  async function handle(req, res) {
    const route = req.url;
    const here = pageOrigin();
    if (!here || req.headers.host !== new URL(here).host || ![base, `${base}/status`, `${base}/manage`, `${base}/select`, `${base}/cancel`].includes(route)) {
      res.writeHead(404, headers).end();
      return;
    }
    // The random URL protects reads. Mutations additionally require the page's exact origin;
    // another localhost port must not be able to select an account or obtain an admin session.
    if (req.method === 'POST' && (req.headers.origin !== here ||
        (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))) {
      res.writeHead(403, headers).end();
      return;
    }
    if (req.method === 'GET' && route === base) {
      res.writeHead(200, {
        ...headers, 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`
      }).end(renderLegacyPage(nonce, copy));
      return;
    }
    if (req.method === 'GET' && route === `${base}/status`) {
      const list = local && !ended ? await accounts() : [];
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json' }).end(JSON.stringify({
        ready: !!local, done: ended, error, account: chosen?.id,
        reauth: !!accountId,
        detail: local ? (accountId
          ? copy.reauthDetail.replaceAll('{id}', accountId)
          : copy.readyDetail) : progress(),
        accounts: list.map(a => ({ id: a.id, label: String(a.label || a.id), state: a.state, available: !!eligible(a) }))
      }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, headers).end();
      return;
    }
    if (ended) {
      res.writeHead(410, { ...headers, 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error || copy.alreadyDone }));
      return;
    }
    if (route === `${base}/cancel`) {
      finish(new Error(copy.cancelKept));
      res.writeHead(204, headers).end();
      return;
    }
    if (!local) {
      res.writeHead(409, { ...headers, 'Content-Type': 'application/json' }).end(JSON.stringify({ error: copy.notReady }));
      return;
    }
    if (route === `${base}/manage`) {
      const cookie = await studioBrowserSession(local, adminOptions());
      if (ended) { res.writeHead(410, headers).end(); return; }
      if (!/^aistudio_admin=[A-Za-z0-9._~-]+$/.test(cookie || '')) throw new Error(copy.badSession);
      // The session cookie is host-scoped. A mounted page returns an account URL on this same
      // origin; the authorization server forwards that UI to the managed service. A standalone
      // page still opens the service's own origin.
      const next = accountsURL ? new URL(accountsURL()) : new URL(`${local.origin}/?tab=accounts`);
      if (next.protocol !== 'http:' || next.hostname !== '127.0.0.1' || next.username || next.password || (accountsURL && next.origin !== new URL(here).origin)) {
        throw new Error(copy.stayHere);
      }
      res.writeHead(200, {
        ...headers, 'Set-Cookie': `${cookie}; Path=/api; HttpOnly; SameSite=Strict`,
        'Content-Type': 'application/json'
      }).end(JSON.stringify({ url: next.href }));
      return;
    }
    if (route === `${base}/select`) {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 4096) { res.writeHead(413, headers).end(); return; }
      }
      let id;
      try { id = JSON.parse(body).id; } catch { res.writeHead(400, headers).end(); return; }
      // Re-read at selection time: an account may have been removed, disabled or signed out
      // since the browser's last poll. Never trust account details submitted by the page.
      const account = (await accounts()).find(a => a.id === id && eligible(a));
      if (ended) { res.writeHead(410, headers).end(); return; }
      if (!account) {
        res.writeHead(409, { ...headers, 'Content-Type': 'application/json' }).end(JSON.stringify({ error: copy.unavailable }));
        return;
      }
      finish(null, account);
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, headers).end();
  }
  timer = setTimeout(() => finish(new Error(tr(TIMEOUT_EN, TIMEOUT_ZH))), Math.max(1, deadline - Date.now()));
  timer.unref();
  return {
    token, base, headers, bindContext, handle, close,
    setOrigin(value) { ownOrigin = value; },
    start() {
      if (!started && !ended) {
        started = Promise.resolve().then(prepare).then(value => {
          if (ended) return;
          const target = new URL(value.origin);
          if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
            throw new Error(copy.localOnly);
          }
          local = value;
        }).catch(err => finish(err));
      }
      return result;
    }
  };
}

export async function openStudioConnect(options) {
  let server;
  const app = createStudioConnect({ ...options, onClose() { server?.close(); server?.closeAllConnections?.(); } });
  server = http.createServer((req, res) => {
    app.bindContext(() => {
      app.handle(req, res).catch(err => {
        if (!res.headersSent) res.writeHead(502, { ...app.headers, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  const origin = `http://127.0.0.1:${server.address().port}`;
  app.setOrigin(origin);
  return { url: `${origin}/${app.token}`, close: app.close, start: app.start };
}

const PAGE = `<!doctype html>
<html lang="@@lang@@"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>@@title@@</title>
<style>
:root { color-scheme: light dark; font: 15px/1.65 system-ui, sans-serif; }
body { max-width: 640px; margin: 48px auto; padding: 0 24px; }
h1 { font-size: 24px; } h2 { font-size: 18px; margin-top: 28px; }
p { opacity: .8; } button, select { font: inherit; padding: 9px 14px; border-radius: 8px; }
button { cursor: pointer; } button:disabled { cursor: default; opacity: .5; }
select { display: block; width: 100%; margin: 12px 0; } #message { white-space: pre-wrap; }
#message.error { color: #d33; } .actions { display: flex; gap: 12px; flex-wrap: wrap; }
</style></head><body>
<h1>@@title@@</h1>
<p id="detail" role="status">@@preparing@@</p>
<section id="connect" hidden>
<h2 id="account-step">@@addStep@@</h2>
<p id="account-help">@@addHelp@@</p>
<button id="manage">@@manage@@</button>
<h2>@@chooseStep@@</h2>
<p>@@chooseHelp@@</p>
<label for="account">@@accountLabel@@</label><select id="account"><option value="">@@waiting@@</option></select>
</section>
<div class="actions"><button id="submit" disabled>@@connect@@</button><button id="cancel">@@cancel@@</button></div>
<p id="message" role="status" aria-live="polite"></p>
<script nonce="NONCE">
const UI = __UI__;
const base = location.pathname;
const account = document.getElementById('account');
const submit = document.getElementById('submit');
const cancel = document.getElementById('cancel');
const message = document.getElementById('message');
const manage = document.getElementById('manage');
let stopped = false, busy = false, online = false, accountList = '', messageSource = '';
function say(text, error = false, source = 'action') {
  message.textContent = text; message.className = error ? 'error' : ''; messageSource = source;
}
function stop() {
  stopped = true; submit.disabled = true; cancel.disabled = true;
  manage.disabled = true; account.disabled = true;
}
async function post(path, body) {
  const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  if (!res.ok) { const data = await res.json().catch(() => ({})); throw new Error(data.error || UI.actionFail); }
  return res.status === 204 ? null : res.json();
}
manage.onclick = async () => {
  manage.disabled = true;
  try {
    const data = await post('/manage');
    if (stopped) return;
    const next = new URL(data.url, location.href);
    // An account page on this same origin can replace this tab. Embedded windows block popups
    // and any navigation to another loopback port; Back returns here to choose the account.
    if (location.origin && next.origin === location.origin && typeof location.assign === 'function') {
      location.assign(data.url);
      say('');
      return;
    }
    const target = window.open('about:blank', '_blank');
    if (!target) { say(UI.popupBlocked, true); return; }
    target.opener = null;
    target.location.replace(data.url);
    say('');
  } catch (err) { if (!stopped) say(err.message, true); }
  finally { manage.disabled = stopped; }
};
account.onchange = () => {
  submit.disabled = stopped || busy || !online || !account.value;
  if (!stopped && messageSource === 'action') say('');
};
submit.onclick = async () => {
  busy = true; submit.disabled = true;
  try { await post('/select', { id: account.value }); stop(); say(UI.connected); }
  catch (err) { if (!stopped) say(err.message, true); }
  finally { busy = false; submit.disabled = stopped || !online || !account.value; }
};
cancel.onclick = async () => {
  try { await post('/cancel'); stop(); say(UI.cancelled); }
  catch (err) { if (!stopped) say(err.message, true); }
};
async function poll() {
  if (stopped) return;
  try {
    const res = await fetch(base + '/status', { cache: 'no-store' });
    if (!res.ok) throw new Error(UI.statusFail);
    const state = await res.json();
    if (stopped) return;
    online = state.ready && !state.done;
    if (messageSource === 'poll') say('');
    document.getElementById('detail').textContent = state.detail || UI.preparingShort;
    document.getElementById('connect').hidden = !state.ready;
    if (state.reauth) {
      document.getElementById('account-step').textContent = UI.reauthStep;
      document.getElementById('account-help').textContent = UI.reauthHelp;
    }
    if (state.done) { stop(); say(state.error || UI.connected, !!state.error); return; }
    const nextList = JSON.stringify(state.accounts);
    if (nextList !== accountList) {
      accountList = nextList;
      const previous = account.value;
      account.replaceChildren();
      const placeholder = document.createElement('option');
      placeholder.value = ''; placeholder.textContent = state.accounts.length ? UI.chooseAccount : UI.waitingImport;
      account.append(placeholder);
      for (const item of state.accounts) {
        const option = document.createElement('option'); option.value = item.id;
        option.textContent = item.label + (item.available ? '' : UI.needsLogin); option.disabled = !item.available;
        account.append(option);
      }
      account.value = previous;
      if (account.selectedOptions[0]?.disabled) account.value = '';
    }
    submit.disabled = busy || !online || !account.value;
  } catch (err) {
    if (!stopped) { online = false; submit.disabled = true; say(err.message, true, 'poll'); }
  }
  if (!stopped) setTimeout(poll, 1500);
}
poll();
</script></body></html>`;
