# <img src="docs/logo.svg" width="28" height="28" align="top" alt="" /> magpie-gemini-web

[![npm version](https://img.shields.io/npm/v/magpie-gemini-web?style=flat-square&logo=npm&color=4f46e5)](https://www.npmjs.com/package/magpie-gemini-web) [![npm downloads](https://img.shields.io/npm/dw/magpie-gemini-web?style=flat-square&color=06b6d4)](https://www.npmjs.com/package/magpie-gemini-web) [![Magpie Plugin](https://img.shields.io/badge/Magpie-Plugin-3b82f6?style=flat-square)](https://usemagpie.ai/) [![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-8b5cf6?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/) [![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-6366f1?style=flat-square)](https://github.com/BUKOWSKIREAL/magpie-gemini-web) [![License: MIT](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)

[中文](README.md) | English | [Contributing & issue guide](CONTRIBUTING.md)

Use **Google AI Studio** and **Gemini on the web** through your Google account in [Magpie](https://usemagpie.ai/). [Agent2API](https://github.com/aimod-cc/Agent2API) can load the same plugin. The plugin runs [AIStudio2API](https://github.com/Mag1cFall/AIStudio2API) and [gemini-web2api-go](https://github.com/zexadev/gemini-web2api-go) locally, providing chat, native function calling, Nano Banana image generation, and Deep Research through OpenAI-compatible and Gemini APIs.

> **New model support:** Both providers now list **`gemini-4-hydrogen`** and **`gemini-4-carbon`**. AI Studio follows official stable backend releases and maps Hydrogen's `xhigh` thinking tier. Gemini Web's one-click local backend exposes dedicated model IDs starting with **`4.30.0-magpie.1`**: Hydrogen works with signed-in accounts (including free accounts), Carbon requires an eligible paid/Ultra account, and the legacy `gemini-4-argon` name remains a Carbon alias. Upstream v4.31.0 already includes paid `gemini-4-neon` and its thinking tier, with `gemini-3.1-pro` retained as a Neon alias. Optimized backend **`4.37.0-magpie.1`** (upstream v4.37.0) keeps that catalog, strips Gemini Web cite markers before parsing tool calls, stops Argon/Carbon identity errors from tripping the proxy circuit breaker, requires cookies to include `OSID`, and keeps `__Secure-1PSIDTS` rotation running across an idle sign-in redirect while an unrejected XSRF token is cached. Upstream v4.34.0 adds the anti-hang parameter on paid accounts' normal-tier Hydrogen and Auto requests. Upstream v4.35.0 resumes a rewritten stream from the alignment point, and Workspace accounts send `inner[49]=0` for Neon and Carbon. Upstream v4.36.0 maps a client reasoning effort onto the thinking model id, retries one unparseable tool call on the same conversation, and skips a SIDCC keepalive right after a proven 1PSIDTS rotation. Upstream v4.37.0 tracks egress health while fetching `/app`, handles a long prompt by account tier with an embedded o200k tokenizer, and deletes an abandoned multi-turn conversation on the web when `auto_delete_conversation` is on.

## Which Provider Should I Choose?

The plugin provides two independent providers that can be used individually or together:

| Feature | Google AI Studio (`ai-studio`) | Gemini Web (`gemini-web`) |
| :--- | :--- | :--- |
| **Best for** | **Primary use & coding agents (recommended)** | General chat & web quota |
| **Key models** | `gemini-4-carbon` (Ultra / eligible accounts), `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-3.1-pro`, Flash series, Deep Research | `gemini-4-hydrogen` (signed-in, including free accounts), `gemini-4-carbon` (paid/Ultra), `gemini-4-neon` (paid/Ultra), `gemini-3.6-flash`, `gemini-3.5-flash-lite` |
| **Tool calling** | **Native Function Calling**, reliable | Prompt-emulated (experimental; Flash often skips tools) |
| **Thinking levels** | Supported levels from the model catalog: `minimal` / `low` / `medium` / `high` / `xhigh` (Hydrogen) | `low` (base) / `medium` (`-thinking-medium`, `gemini-4-argon` only) / `high` (`-thinking` extended thinking) |
| **Image input** | On by default; chat models read images | On by default; chat models read images (needs a signed-in cookie) |
| **Image generation** | Nano Banana models, for Magpie's image generation (Magpie v0.1.2075+, see below) | Not supported |
| **Sign-in method** | Automatic official installation; confirm an imported account | Copy `cookie` from a private/incognito window |
| **Usage cards** | Shows models currently on cooldown and recovery times | Syncs **5-hour** & **weekly** usage and reset times from the web |
| **Local backend** | AIStudio2API (automatic installation and stable updates) | gemini-web2api-go (`4.37.0-magpie.1` optimized build) |

---

## Quick Start

Install **magpie-gemini-web** from the Magpie plugin market, then sign in to either (or both) providers below. By default, the plugin downloads the backend, verifies its SHA-256 checksum, and runs it in the background, with no Go installation required. AI Studio automatically follows official stable releases by default. You can disable automatic updates, select your own executable or connect an independent service.

### Option 1: Google AI Studio (`ai-studio`)

1. Sign in to **Google AI Studio** in Magpie and choose **「添加账号并连接（推荐）」** (Add an account and connect).
2. On first use, the plugin **automatically downloads, verifies and starts the latest stable official AIStudio2API backend**. No manual download, executable path, API key copying or administrator credentials are needed.
3. Click **「打开账号管理页」** (Open account management) on the connection page, then add a Google account using Chrome import, cookie import or browser login.
4. Return to the connection page, select the account and click **「连接到 Magpie」** (Connect to Magpie). The existing `ai-studio` provider, models, image generation and usage cards remain available. Repeat sign-in to add more accounts.

The plugin follows Magpie’s language. English is the plain text (what you see when Magpie’s language is English, Japanese, or German, and on a host that only reads the plain label). 简体中文 and 繁體中文 show the Chinese labels, including **添加账号并连接（推荐）**, **打开账号管理页**, and **连接到 Magpie**. Open account management from that connection page: it starts an already-authenticated admin session. Signing in at `http://127.0.0.1:2048` with a password you were not shown fails, because the plugin does not display that password.

If an existing account needs to sign in again, select that account in Magpie, use its **Re-login** action in account management, then return to confirm the connection.

Subsequent starts reuse the installed executable. **Automatic stable updates are enabled by default:** while Magpie is running, the plugin checks in the background, caching successful release checks for an hour. After downloading and verifying an update, it waits for generation requests (including streams), account login and browser preparation to finish before upgrading and restarting. Accounts, port, credentials and settings remain in place; no new plugin release is needed. Failed checks or downloads leave the current version running. A failed new executable triggers an attempted rollback and blocks repeated attempts to install that archive.

Use `npm run studio:updates -- manual` to manage versions yourself, or `npm run studio:updates -- auto` to resume automatic updates. Custom executables and independent services remain user-managed.

Browser login downloads Camoufox (about 1.3 GB with v0.3.7+); Chrome / cookie import can use existing sessions. In Docker containers or headless remote servers where `127.0.0.1` pages are unreachable from your desktop browser, choose **「通过粘贴 Cookie 登录（无头 / 远程环境适用）」** (automatically promoted to first option as **「粘贴 Cookie 无头登录（Docker / 远程服务器推荐）」** inside containers): copy the `cookie` header from an `aistudio.google.com` request in your local browser DevTools Network tab (or Cookie-Editor JSON / Netscape `cookies.txt`) and paste it into Magpie for headless verification—no `127.0.0.1` web UI and no 1.3 GB Camoufox download required. Magpie limits each connection attempt to 10 minutes. On slow connections, finish preparation in the official account management page: its background download and login tasks continue after Magpie times out. Then start a new connection in Magpie and select the imported account. Alternatively, run `npm run studio:prepare-browser` from the plugin directory before signing in. It waits up to an hour; closing the command does not cancel the backend download. Set `studio.proxy` or `AI_STUDIO_PROXY` if GitHub is unreachable. **「直接打开 Google 登录窗口」** still opens an isolated browser login window. Existing backends with Magpie task correlation can still complete the account connection automatically.

Automatic installation supports macOS / Linux x64 and arm64, and Windows x64. macOS / Linux use official CLI archives. The official Windows archive contains a desktop executable, installed beside `.env` and `runtime/` in the data directory to retain its settings. Windows arm64 currently needs a compatible executable selected through the advanced path option (for example, an x64 executable supported by the system), or an independent backend. Unsupported targets receive guidance before a release lookup.

**Existing installations and version selection:**

- Accounts, port, credentials and Magpie cards are preserved. The plugin can also automatically replace an older `-magpie` build in the default directory with a newer official stable release. Its compiled updater restriction does not prevent this. Automatic replacement is deferred if an older backend lacks the APIs needed to confirm idle status. To switch immediately, quit Magpie, run these commands from the plugin directory, then reopen Magpie:

  ```bash
  npm run studio:stop
  npm run studio:install                 # Current official stable release
  npm run studio:start
  ```

- To choose an official version, stop the service and run `npm run studio:install -- --version v0.3.7`. This verifies the official SHA-256 and selects manual updates to preserve your choice. Run `npm run studio:updates -- auto` to follow stable releases again. Historical installation hashes do not force file restoration, and automatic updates never downgrade a newer running version. Back up the entire data directory before downgrading: older versions may not read data migrated by newer ones.
- **Advanced option:** Select 「指定 AIStudio2API 程序路径（高级）」 (Specify executable path) or run `npm run studio:use -- "/absolute/path/to/aistudio2api"`. Use an executable extracted from an [official archive](https://github.com/Mag1cFall/AIStudio2API/releases), outside the plugin and AI Studio data directories; stop the old service before switching. A missing custom executable produces an error and is never replaced by a download. `studio:use-default` returns to the default directory, reusing its executable or installing the official CLI if absent.
- Existing configurations receive a one-time migration of missing legacy defaults: `SEARCH_MODEL_ALIASES=false`, per-account concurrency / warm worker limit / maximum workers / warm startup concurrency all `1`, `ROUTING_STRATEGY=fill-first`, and `REQUEST_TIMEOUT=30m`, along with the earlier disabled hedging policy. Explicit settings and unknown keys remain intact. Later admin choices, including defaults omitted by upstream Save, are not seeded again.
- Fresh installations follow upstream defaults. With v0.3.7+ this enables search model aliases, per-account concurrency 2, 10 warm / 20 maximum workers, round-robin routing, and SpiderMonkey generation. A future version changing the `WAA_BACKEND` default could also require Camoufox or other browser components for generation; choose explicit settings in the admin page if needed.
- The plugin maintains the local connection and account access. Other settings belong to the backend, including future configuration keys. Uninstall or `studio:clean` removes downloaded programs from the default directory while retaining accounts and settings. With a custom path, the process, executable and entire data directory are preserved; use `studio:stop` to stop it.

For an independently running service, choose **Connect an existing AIStudio2API (URL + API key)**. With official v0.3.7+, Hydrogen Extra High maps to Magpie's `xhigh` variant.

### Option 2: Gemini Web (`gemini-web`)

1. Sign in to **Gemini Web** in Magpie and choose **「一键配置本地 Gemini Web（推荐）」** (One-click local setup). If you need a proxy to reach Google, enter its URL (e.g. `http://127.0.0.1:7890`) when prompted at the start of sign-in, or leave it blank for direct connection / existing proxy pool.
2. Enter the **Google account index** when prompted: for `/u/4/app` in the same window you copy cookies from, enter `4`; leave it blank for a single-account session (`0`). Private windows may assign different indices from your regular browser. Copy your cookie using a **private / incognito window** (Firefox recommended):
   1. Open <https://gemini.google.com/app> in the private window and sign in to your Google account.
   2. Press `F12` (`⌥⌘I` on macOS), switch to the **Network** tab, and reload the page.
   3. Click any `gemini.google.com` request → **Headers** → **Request Headers**, copy the full `cookie` value, and paste it into Magpie. The value must include `OSID` (copy it from a gemini.google.com request; exporting from a google.com page, or copying only the older names, drops it and Google redirects the account to the sign-in page).
   4. **Close the private window directly—do not sign out** (signing out invalidates the cookie).
3. The plugin verifies the account and completes sign-in. Repeat the steps above to add more accounts.

> **Backend upgrade required during sign-in?** An older background process may still be running. Exit Magpie, stop the matching `gemini-web2api-go` process (Windows: Task Manager → Details → `gemini-web2api-go.exe`), then run the full installation command shown in the error. It preserves accounts and configuration and selects the plugin's managed backend. Set `GEMINI_WEB_PROXY` first if the download needs a proxy. Reopen Magpie and sign in after installation.

> **Why is a private window required?** The backend periodically refreshes this session to keep it alive. If it shares a session with your daily browser, Google will revoke the session and sign your browser out of all Google services. A private window (or a dedicated secondary Google account) gives the backend an isolated session.

### Using it in Agent2API

[Agent2API](https://github.com/aimod-cc/Agent2API) can load this plugin alongside other Magpie / OpenCode plugins. Install `magpie-gemini-web` from its plugin catalog and follow the sign-in steps above. Models come from the local Google AI Studio and Gemini Web backends.

- Both providers list their login methods. When the local service is stopped, it starts once you begin sign-in.
- To connect a backend you already run, enter its API key in the password field.
- The AI Studio account page stays on the loopback login page you already authorized.

---

## Multiple Accounts & Usage Cards

- **Account usage cards:** Individual accounts use their email address. An AI Studio batch gets a separate group card; importing the same group in a different order keeps its identity.
  - *Migrating older Gemini Web accounts:* For accounts added in earlier versions, add a Gemini Web account in Magpie and choose **「添加本地后端里已有的 Google 账号」** (Add an existing Google account from the local backend) to create individual cards, then remove the old pooled `API key …` card.
- **Automatic account rotation:** The local backend selects which Google account serves each request (Gemini Web rotates across the pool; AI Studio uses one account until cooldown and switches to the next, with optional account priority order and per-model account bindings configurable in the admin page or via `studio.accountOrder` and `studio.modelAccounts`). Switching cards in Magpie does not change which account the backend picks.
- **Usage reporting:**
  - `gemini-web`: Available only with the one-click local backend. Usage is read from Google again whenever Magpie asks for it (at most once every 30 seconds per account), so pressing refresh shows the current allowance, including usage from the Gemini app, the website or other devices. On its own, Magpie asks about once a minute while the Usage page or the menu bar's allowances panel is open, whenever it updates allowances shown in the menu bar (every 3 minutes by default), and at most once a minute while it routes requests among accounts; otherwise it doesn't ask. A failed read isn't retried on its own for 10 minutes; pressing refresh in that time retries it at once (press it again if the first press doesn't).
  - `ai-studio`: AI Studio does not report remaining total quota; cards display models currently on cooldown and their recovery times, or prompt when re-authentication is needed. After completing Google verification on your phone, refresh the card to recheck its flagged accounts through the local AIStudio2API. Background reads also refresh the card. If the account is still restricted or the check fails, automatic retries back off for 10 minutes. If a refresh still shows the old status, wait a few seconds and press it again.
    Cards also show today's tokens and estimated USD at API list prices from the local backend's request ledger, filtered to that account or imported group. Today starts at midnight in the Magpie host's timezone. These are estimates for traffic through this backend, not actual charges or remaining credits. The backend handles model pricing, cached input and long-context tiers; unpriced models are marked as missing or partial pricing. If the backend cannot provide this report, the daily row is omitted.

    When the backend's `/v1/models` supplies `estimated_cost`, the plugin passes the same input, output, cached-input and context-tier rates to Magpie. Magpie hosts advertising `magpie.capabilities.modelCost: 1` use those backend rates on the Usage page, with user-set prices taking precedence. Older Magpie hosts, OpenCode, and backends without that field keep their existing catalog pricing. Account cards cover the backend's traffic; Usage covers requests recorded by Magpie, so token costs can be compared for the same requests.

---

## Image Generation (AI Studio)

`ai-studio` lists the Nano Banana image models your account can use (such as `gemini-3.1-flash-image` and `gemini-3-pro-image`), for Magpie's image generation. **This needs Magpie v0.1.2075 or later**, the first to take a plugin's Gemini image models as models that draw.

**Drawing from an agent** (pi, Claude Code, Codex and the rest alike):

1. **Pick the model to draw with:** Magpie's Settings list these models under **Images → Image generation**. Pick one (such as `ai-studio/gemini-nano-banana-2.1`), or leave it on Automatic. There's no need to tick them in any model list.
2. **Give the agent the drawing tool:** click **Give agents Magpie Image…** under that row, tick the agents that should draw in the Library it opens, then start a new session in the agent. With the Library turned off, the row says **Turn on the Library** instead: click that first. From the command line: `magpie library mcp add magpie-image magpie mcp image agents=pi` (several agents separated by commas, as in `agents=pi,claude`).
3. **Chat as usual:** keep the agent on its usual chat model and ask it to draw something. It calls the `generate_image` tool, which draws with the model from step 1 and saves the image in the project's `generated-images/` folder; reference images make it an edit.

- **Don't pick an image model as the chat model:** Magpie still keeps a plugin's models that draw in its chat model lists ([yetone/magpie#2792](https://github.com/yetone/magpie/issues/2792)). Picked there, they show no picture: an agent such as pi has no place for an image in the model's reply, so the image the model draws is dropped, while the model believes it was shown. They take no tool calls either, and have 32K–128K context windows.
- **Drawing from the command line:** `magpie tool generate_image "a magpie on a branch, watercolour" --size 16:9 -o magpie.png`; add `--model ai-studio/gemini-3-pro-image` to draw with another model this once. If the terminal can't find the `magpie` command (step 2's command too), click **Add to PATH** on the **Command line** row of Magpie's Settings, then open a new terminal.
- **Size:** `size` gives the aspect ratio. A ratio (such as `16:9` or `1:4`) is used as it is when the model takes it, else the nearest one it does; a size such as `1536x1024` is made the nearest usual ratio by Magpie first. `quality` makes no difference for these models.
- If you don't want the image models, turn them off with `studio.imageModels` (see the options below).

---

## Configuration & Advanced Usage

<details>
<summary><b>⚙️ Plugin Options & Proxy Setup</b> (image input, proxy configuration, custom backends)</summary>

<br>

Tool calling and image input are enabled by default. Configure plugin options via the CLI:

```bash
# Turn image input off only for Gemini Web, keeping it on for AI Studio
magpie plugin options magpie-gemini-web '{"allowImages":false,"studio":{"allowImages":true}}'

# Turn image input off for AI Studio
magpie plugin options magpie-gemini-web '{"studio":{"allowImages":false}}'

# Configure a proxy for AI Studio
magpie plugin options magpie-gemini-web '{"studio":{"proxy":"http://127.0.0.1:7890"}}'
```

> **Windows PowerShell**: `magpie` runs the `magpie.cmd` wrapper, which loses the double quotes inside the JSON when it passes the arguments on. Call the program behind it directly instead: it is in the same folder as `magpie.cmd` (which `where.exe magpie` finds), named something like `magpie-windows-amd64.exe`, and Magpie's Settings > Command line shows it too. How to write it depends on the PowerShell version (`$PSVersionTable.PSVersion` shows it):
> - PowerShell 7.3 or later, default settings: `& "<full path to the program>" plugin options magpie-gemini-web '{"allowImages":true}'`
> - Windows PowerShell 5.1 (built into Windows): it doesn't escape the double quotes in an argument for you, so write them as `\"`: `& "<full path to the program>" plugin options magpie-gemini-web '{\"allowImages\":true}'`

| Option | Default | Scope | Description |
| :--- | :--- | :--- | :--- |
| `allowTools` | `true` | Shared (override via `studio.allowTools`) | Allow tool calls. When `false`, requests with tools return 400 |
| `allowImages` | `true` | Shared (override via `studio.allowImages`) | Allow image input in a chat (an image model's reference images don't need it). Gemini Web reads images only when signed in and returns 400 otherwise |
| `requestTimeoutMs` / `modelTimeoutMs` | Web: `570000` / `10000`; Studio: `1800000` / `10000` | Shared (override via `studio.*`) | Timeout (ms) per backend wait or model list fetch; resets on stream data, explicit settings take precedence |
| `stripCitations` | `true` | `gemini-web` only | Strip `[cite: 1]` and `[cite_start]` markers from replies and tool arguments (not supported on AI Studio) |
| `proxy` | none | `gemini-web` only | Proxy for the managed Gemini Web backend to reach Google (`http` / `https` / `socks5` / `socks5h`), or set `GEMINI_WEB_PROXY` env var / enter during sign-in |
| `quickSignIn` | `false` | `gemini-web` only | One-click setup asks for neither the proxy nor the account index: the proxy comes from the `proxy` option, `GEMINI_WEB_PROXY` or the proxy pool, and the index from the paste (paste `{"cookie":"…","authuser":4}` to name one), else 0 |
| `openBrowser` | `true` | `gemini-web` only | Whether one-click setup opens Gemini in the default browser; `false` only shows the address in the instructions, for copying from a private window |
| `baseURL` | `http://127.0.0.1:8083/v1` | `gemini-web` only | Default Gemini Web backend URL |
| `allowInsecureBaseURL` | `false` | Shared (override via `studio.allowInsecureBaseURL`) | Allow `http://` to a non-local host, such as a LAN NAS or a custom domain. Loopback and container host aliases (`host.docker.internal`, etc.) are already allowed by default; HTTPS needs no flag |
| `contextLimit` / `outputLimit` | `1000000` / `65536` | `gemini-web` only | Context and output limits reported to clients (model metadata only; replies are not truncated) |
| `studio.proxy` | none | `ai-studio` only | Proxy for reaching Google (`http` / `https` / `socks5`), or set `AI_STUDIO_PROXY` env var; when set, it takes precedence over the proxy saved in the admin page. An empty value counts as unset |
| `studio.accountOrder` | none | `ai-studio` only | Account priority order (comma-separated string or string array, e.g. `["b@gmail.com","a@gmail.com"]`); seeds `ACCOUNT_ORDER` in `.env` when unset, while preserving any non-empty value saved in the admin page |
| `studio.modelAccounts` | none | `ai-studio` only | Per-model account bindings (`"model:acc1|acc2"` string or `{ "gemini-3.1-pro-preview": ["acc1", "acc2"] }` object); seeds `MODEL_ACCOUNTS` in `.env` when unset, while preserving any non-empty value saved in the admin page |
| `studio.baseURL` | `http://127.0.0.1:2048/v1` | `ai-studio` only | Default URL when connecting an existing AIStudio2API instance |
| `studio.contextLimit` / `studio.outputLimit` | Model catalog defaults | `ai-studio` only | Limits reported to clients (can only lower the catalog defaults) |
| `studio.imageModels` | `true` | `ai-studio` only | List the Nano Banana image models, for Magpie's image generation; `false` lists text models only |

**Using a proxy to reach Google:**
- **AI Studio:** Preferably set it in the local admin page. Choose 「添加账号并连接（推荐）」 in Magpie, select the new-account option, and open the authenticated account management page from the connection page. Save the proxy, then restart the service from the admin page. The plugin keeps the saved value when it restarts the backend. Usage cards show the management address without administrator details, credential file locations or executable paths.
  - Alternatively, `studio.proxy` or `AI_STUDIO_PROXY` take precedence over the saved proxy. A change applies after the local service restarts (`npm run studio:stop`; the next request starts it again).
  - With none set, the backend goes out directly, or through the system proxy on macOS and Windows.
  - **The backend uses neither Magpie's proxies (including the provider proxy set for `ai-studio`) nor `HTTPS_PROXY` and similar variables**: it keeps running after Magpie quits, when a proxy borrowed from Magpie may be gone. Use one of the options above. A backend started by a plugin version from before this fix may still be using a proxy from the environment it was started in (Magpie's, for example); the "代理出口" line marks it and says what a restart changes.
  - The usage card's "代理出口" (proxy) line, the Google sign-in instructions and failure messages, and `npm run studio:status` show the proxy the backend actually uses, where it comes from, and whether a new setting still needs a restart.
  - The listen address, API key and admin credentials are managed by the plugin; changing them in the admin page has no effect.
- **Gemini Web:** The backend ignores system proxies and `HTTP_PROXY`. Enter your proxy URL when prompted at the start of "One-click local setup", set the `proxy` plugin option or `GEMINI_WEB_PROXY` environment variable, or add it to the proxy pool in the local admin panel at `http://127.0.0.1:8083/admin` (password is `adminToken` in `secrets.json` inside the data directory).
  - *Note:* When using a proxy pool, send one request with a newly added account so the backend binds it to a proxy, then re-add it via "Add an existing Google account from the local backend" to load its email and usage (SOCKS proxies are not supported for usage reads).
  - When every proxy is in circuit-breaker cooldown (120 minutes by default), chat and model tests reset that breaker once and retry. A proxy that is still dead is reported as a connection failure, and the plugin does not reset again on every request. Disabled proxies stay disabled, and `fallback_direct` is not turned on.

**Connecting a self-hosted backend:**
If you already run `gemini-web2api-go` or `AIStudio2API` yourself, select **Connect an existing backend / AIStudio2API** during sign-in and provide its `/v1` URL and API key. Inside a container, use `http://host.docker.internal:<port>/v1` to reach the host; a LAN address or custom domain that only serves HTTP needs `allowInsecureBaseURL: true` (HTTPS is recommended).

**Refreshing the model list:**
After upgrading the plugin, run `magpie provider models gemini-web` to refresh available models.

</details>

<details>
<summary><b>🛠️ AI Studio CLI Commands</b> (service status, browser preparation, version management)</summary>

<br>

**When the local service starts and stops:**
- It starts in the background when the plugin loads (when Magpie opens, for example); after that, a request or a usage card refresh starts it again if it isn't running.
- It is a process of its own: **quitting Magpie doesn't stop it**, and Magpie picks it up again the next time it opens.
- To stop it, use `studio:stop` below (or the full command an error gives). A stop lasts until the next request, which starts it again.

When a plugin error asks you to run a command, it includes the full ready-to-copy path. From the plugin directory, you can also run:

| Command | Description |
| :--- | :--- |
| `npm run studio:status` | Show local service and account status |
| `npm run studio:start` / `studio:stop` | Start / stop the local service |
| `npm run studio:clean` | Clean downloaded programs in the default directory, keeping accounts/config; skipped for custom paths |
| `npm run studio:use -- <executable>` | Select an official or custom executable; stop the current service before switching |
| `npm run studio:use-default` | Return to the default directory; reuse its executable or install the official CLI if absent |
| `npm run studio:login` | Add a Google account |
| `npm run studio:prepare-browser` | Prepare the login browser before signing in; closing the command leaves the backend download running |
| `npm run studio:relogin -- [<account>]` | Re-authenticate an expired account (argument optional if only one) |
| `npm run studio:install -- [--version v0.3.7]` | Install the latest or specified official release after stopping; keep accounts and settings |
| `npm run studio:install -- --version v0.3.7 --archive <file>` | Install a local official archive; still fetch its checksum from GitHub |
| `npm run studio:official:smoke` | Check installation, account paths, connection and live file replacement in disposable data, without real Google credentials |
| `npm run studio:updates -- auto` / `manual` | Enable or disable automatic updates for the default backend; omit the argument to show the policy |
| `npm run studio:auto-update:smoke` | Verify background upgrades, retained data and executable rollback in a disposable directory |
| `npm run studio:update:smoke -- v0.3.6` | Explicitly update an isolated older official backend to the latest release and verify restart |
| `node scripts/studio.mjs import <dir>` | Import existing accounts while the service is stopped |
| `node scripts/studio.mjs import-cookie [<file\|->]` | Headlessly import Google AI Studio cookies (ideal for Docker / remote hosts); supports `--authuser` and `--proxy` |
| `npm run studio:smoke` | Run a live acceptance check (consumes account quota) |

</details>

<details>
<summary><b>🔒 Security, Data Directories & Backend Version Management</b> (logs, rollback)</summary>

<br>

**Security & data directories:**
- Both backends listen on `127.0.0.1` only. Cookies and sessions remain on your machine; Magpie stores only a locally generated API key.
- **Gemini Web data directory:** `~/.local/share/magpie-gemini-web` (override with `GEMINI_WEB_DATA_DIR`), logs at `backend.log`. Supports macOS, Linux, and Windows (x64 / arm64).
- **AI Studio data directory:** `~/.local/share/magpie-ai-studio` (override with `AI_STUDIO_DATA_DIR`), logs at `backend.log` (rotated on next start after exceeding 10 MB). Uses port 2048 by default (or picks a free port and saves it in `config.json`). Supports macOS, Linux (x64 / arm64), and Windows x64.
- **Uninstalling & cleaning downloaded assets:** Removing the plugin in Magpie (or running `npm run studio:clean` / `npm run backend:clean`) stops plugin-managed services and removes their downloaded binaries and archives. **User-managed AIStudio2API processes, executables and data directories are preserved**, for the user to stop and clean.
  - `auth/`, `gemini.db`, `config.json`, `.env`, and `secrets.json` are kept so reinstalling the plugin or sending a new request restores the backend on demand without signing in or importing cookies again; to prevent automatic reinstallation permanently, remove the sign-in in Magpie or delete `config.json` / `secrets.json`.
  - Default data directories are shared per OS user; set separate `AI_STUDIO_DATA_DIR` and `GEMINI_WEB_DATA_DIR` when running multiple isolated Magpie config directories so removing the plugin in one does not clean another's shared binaries.
- Gemini Web takes at most 2 requests at once per sign-in (AI Studio 1), adjustable in Magpie's provider settings. Google account rate-limiting or flagging cannot be completely ruled out—use at your own risk.

**AI Studio upgrades and model selection:**
- Installation and automatic updates use the latest stable official release for macOS / Linux x64 or arm64, or Windows x64. Release metadata must identify the correct platform archive and SHA-256. Publishing the plugin does not require a custom backend build or pinned Studio artifacts.
- With 0.3.7+, `MAX_ACCOUNT_SWITCHES`, `DISCOVER_HIDDEN_MODELS`, account order, model bindings and all other valid `.env` keys are preserved. Explicit saved values remain in effect; omitted values use upstream defaults. The plugin no longer seeds fixed worker, hedge-request or generation-backend settings.
- The default executable is `package/aistudio2api` in the data directory, or `aistudio2api.exe` at its root on Windows. Older managed builds retain their accounts and data and can be automatically replaced with official packages. Historical builds and the 0.3.7 candidate patches remain documented in [docs/studio-release.md](docs/studio-release.md); they do not select the default install or update version.
- Stop discovers replacement PIDs and checks executable identity. Custom paths also check the account-directory argument to distinguish instances sharing a program. Unverified processes are never signaled; a live process with HTTP down blocks installation and duplicate startup.
- A missing default executable is installed automatically; an existing one is updated in the background when idle. A missing custom path produces an error. Executable rollback does not undo the backend's own data migrations. Back up the entire data directory, including `auth/` and `runtime/requests.db`, before a manual downgrade.
- The plugin's default response/stream-idle timeout is 30 minutes, adjustable with `studio.requestTimeoutMs`. Backend deadlines and concurrency follow its defaults or admin settings. Shorter limits can interrupt long replies; the selected backend controls automatic continuation deadlines.
- Source review of the locally installed Magpie `v0.1.1285` (`d783df46`) found no shorter fixed total timeout on this plugin's generation path: `Provider.Do → plugin.Fetch → loader.fetch` bypasses the ordinary HTTP transport's 10-minute response-header timeout. The gateway's 5-minute `IdleTimeout` applies between requests. Clients or reverse proxies can impose shorter limits; this was not a 30-minute end-to-end waiting test.
- `gemini-4-hydrogen` and `gemini-4-carbon` are supported through official v0.3.5–v0.3.8+ catalogs: `gemini-4-hydrogen`'s `extra_high` thinking level maps to Magpie's `xhigh` variant, while `gemini-4-carbon` appears when at least one signed-in account has an eligible tier (such as Google AI Ultra) and is omitted otherwise to avoid 403 errors (enable `DISCOVER_HIDDEN_MODELS` in the admin page to probe frontend-configured models not yet listed publicly).
- Deep Research models (`deep-research-preview-04-2026`, `deep-research-max-preview-04-2026`) are supported: listed when signed in with a Google AI Pro / Ultra account; the backend adapts asynchronous Interactions tasks onto `/v1/chat/completions` streaming (including reasoning and built-in server-side search), without client `tool_call` (Function Calling) or `temperature`.
- Models with `-build` or `assistant_route` are filtered out: they inject the Build coding assistant's own system prompt and are not offered as ordinary Agent models. Refresh with `magpie provider models ai-studio` after upgrading.

**Gemini Web optimized backend upgrades & rollback:**
- The missing multi-account index in [#53](https://github.com/BUKOWSKIREAL/magpie-gemini-web/issues/53) is fixed. Reimport affected cookies or correct the index in backend account management. Upstream v4.30.0 lists dedicated `gemini-4-hydrogen` / `gemini-4-hydrogen-thinking` and `gemini-4-carbon` IDs, with compatibility for the old Flash and Argon display names. An explicit Hydrogen request still rejects silent downgrades to older Flash or other models. Carbon and Neon thinking requests may currently answer at the normal tier upstream: the parameter that keeps those paid models from hanging also turns off the High tier.
- One-click setup pins [4.37.0-magpie.1](https://github.com/BUKOWSKIREAL/magpie-gemini-web/releases/tag/backend-v4.37.0-magpie.1) (upstream v4.37.0, including the Neon and Hydrogen catalog, a 1,200-second `request_timeout_sec` ceiling, XSRF caching, cancellation, early tool completion, Argon/Carbon checks, and cite-marker stripping before tool-call parsing). One-click setup writes `strict_model: true` (the cooldown stays the backend's 300 minutes). A silent downgrade, such as Neon or Carbon answering as 4 Hydrogen, is rejected before the first token, that account is cooled, and when every account for the model is cooled the backend returns HTTP 429 `insufficient_quota` (`code: model_downgraded`), which Magpie fails over on. A `strict_model` value already in `config.json`, or a boolean already saved in the admin runtime config, is left as saved. With `strict_model` off, an Argon/Carbon identity mismatch or missing identity does not increment proxy `fail_count` and is not retried on the same account; connection failures still trip the breaker. The tag's binaries are not published yet, so installing after the old backend stops returns HTTP 404 until a later official backend release. The SHA-256 of `patches/argon.patch` is `1efdfe9423ebc737db2e7afd006770d793498473bb760db158857f70dc0e17da`. While an XSRF token that upstream has not rejected is still cached, an `/app` sign-in redirect or a background refresh network error keeps that token for chat, so scheduled `__Secure-1PSIDTS` rotation can continue. A sign-in redirect with no token left to use counts toward disabling the account. Since upstream v4.31.1, gemini.google.com sends every signed-in account to the Google sign-in page when `OSID` is missing ([#83](https://github.com/BUKOWSKIREAL/magpie-gemini-web/issues/83) shows up as repeated sign-in prompts and an empty-looking cookie pool); one-click sign-in rejects a paste that lacks `OSID`. v4.33.0 also adds a browser extension that pushes cookies to `POST /admin/api/cookies/sync`. Upstream v4.33.1 sends the Carbon anti-hang parameter on signed-in Neon requests and on multi-turn continuations, so a paid account's Neon request returns instead of hanging; `gemini-4-neon-thinking` currently answers at the normal tier. When that parameter disables temporary chat, the backend deletes the conversation if `temporary_chat` or `auto_delete_conversation` is on. Upstream v4.34.0 sends the same `inner[49]=40` parameter on paid accounts' normal-tier Hydrogen (mode 1) and Auto (mode 6); thinking tiers and free accounts are left unchanged. v4.34.1 strips `[cite: n]` markers outside code fences, renders `<Steps>` like numbered steps, and sends the previous reply id on signed-in multi-turn continuations. Anonymous `gemini-3.6-flash` uses the web app's Auto mode, and anonymous `gemini-3.5-flash-lite` stays 3.5 Flash-Lite. Chat requests are timed by silence: while Google queues a request it sends a heartbeat every 60 s, and the backend waits through it for the first words. By default, a try is given up after Google has sent nothing for `request_timeout_sec` (180 s); retries still follow `retry_on_timeout` and the existing rule against replaying already-emitted content. A long reply that keeps coming is not cut off by this watcher. Upstream's optional `stream_idle_timeout_sec` (default 0) adds a separate streaming idle timeout. Upstream v4.35.0 resumes a rewritten stream from the alignment point instead of dropping the rest of the reply; Workspace accounts (a tier lookup of 1007) send `inner[49]=0` on Neon and Carbon, and a 1061 response fails immediately instead of being retried as an empty body; `<Timeline>` renders as a Markdown list; a successful multi-turn continuation resets the account `fail_count`; and the tool prompt says there is no tool-call budget. The optimized patch still locks StreamGenerate, still strips cite markers before tool-call parsing, and follows upstream by resuming from the alignment point when a frame is no longer a prefix. `fallback_direct` stays off. Upstream v4.36.0 maps `reasoning_effort`, `thinkingLevel`, and `thinkingBudget` onto thinking model ids (medium follows the requested id; low, minimal, and none stay on the base id; high and xhigh use `-thinking`), retries one unparseable tool call on the same conversation, skips a SIDCC keepalive when 1PSIDTS was just proven, does not count a sign-in redirect while that proof is fresh, and renders image tags before cite stripping. Upstream v4.37.0 records an `/app` network failure against proxy health, opens the circuit breaker on a dead proxy, and on a strict-binding account switch uses that account's own proxy. A long prompt follows the account tier and the embedded o200k tokenizer: free and anonymous requests stay inline and return 400 `prompt is too long` past about 90,000 tokens, while a paid account attaches history up to about 900,000 tokens. The picked account is named when no egress is available, and a multi-turn conversation that will not be continued is deleted on gemini.google.com when `auto_delete_conversation` is on. Argon/Carbon identity errors still stay out of proxy `fail_count`, and a successful `/app` check still binds the cookie to the proxy that was actually used.
- **Upgrading:** Running backends are not interrupted automatically. Stop the existing process (PID in `backend.pid` inside the data directory); the next Magpie launch or request will upgrade the binary while preserving config and cookies.
- **Rollback to upstream / restore optimized build** (run in the plugin directory after stopping the backend):
  ```bash
  npm run backend:install:upstream  # Roll back and pin to official v4.37.0
  npm run backend:install           # Restore default optimized build
  ```
- For reproducible builds and release procedures, see [docs/backend-release.md](docs/backend-release.md).

</details>

---

## Docker & Remote Server Deployment

When running Magpie inside a Docker container or on a headless remote server:

1. **Why can't I open the `127.0.0.1` connection/admin page?**
   For security, both the plugin's connection page and the local `AIStudio2API` / `gemini-web2api-go` backends bind strictly to `127.0.0.1` inside the container. Opening `127.0.0.1` in your desktop browser reaches your own machine rather than the container unless you forward ports over SSH or Docker port mapping.

2. **Use headless cookie paste sign-in instead:**
   - **Google AI Studio (`ai-studio`)**: When running inside a container, the plugin automatically promotes **「粘贴 Cookie 无头登录（Docker / 远程服务器推荐）」** to the top of the sign-in list. Open <https://aistudio.google.com/prompts/new_chat> in your local browser, copy the full `cookie` request header from DevTools Network (or a Cookie-Editor JSON / Netscape `cookies.txt` export), and paste it directly into Magpie—**no `127.0.0.1` browser UI and no 1.3 GB Camoufox download needed**.
   - **Gemini Web (`gemini-web`)**: Already signs in via pasted cookies without needing any `127.0.0.1` UI.
   - **CLI import (optional)**: You can also import cookies inside the container via `printf '%s' "$COOKIE" | node scripts/studio.mjs import-cookie - --proxy http://host.docker.internal:7890`.

3. **Proxy addresses inside Docker:**
   Inside a bridge-network container, `127.0.0.1` points to the container itself, not the host machine's proxy:
   - Docker Desktop (macOS / Windows): use `http://host.docker.internal:<port>` (or `socks5://host.docker.internal:<port>`).
   - Linux Docker: use `http://host.docker.internal:<port>` with `--add-host=host.docker.internal:host-gateway` (`extra_hosts: ["host.docker.internal:host-gateway"]` in Compose), your host's LAN IP, or `--network host`.

4. **Persistent volumes & zombie reaping:**
   - Mount persistent storage for `AI_STUDIO_DATA_DIR` and `GEMINI_WEB_DATA_DIR` so accounts and `.env` settings survive container recreations.
   - Run Docker with `--init` (`init: true` in Compose) and update to plugin `0.14.1`+ so exited child processes inside PID 1 containers never remain as zombie processes blocking health checks.

---

## License

MIT. The upstream `gemini-web2api-go` project is also MIT (see `LICENSE-UPSTREAM`).

---

## Star History

<p align="center">
  <a href="https://www.star-history.com/#BUKOWSKIREAL/magpie-gemini-web&amp;Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=BUKOWSKIREAL/magpie-gemini-web&amp;type=Date&amp;theme=dark" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=BUKOWSKIREAL/magpie-gemini-web&amp;type=Date" />
      <img alt="GitHub star history for magpie-gemini-web" src="https://api.star-history.com/svg?repos=BUKOWSKIREAL/magpie-gemini-web&amp;type=Date" width="800" />
    </picture>
  </a>
</p>
