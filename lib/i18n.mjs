// Plugin UI language.
//
// Magpie does not pass a locale into plugin hooks. Its window language
// (settings.json `lang`: system | en | zh | zh-TW | ja | de, else the OS)
// only selects among fields the host already understands:
//   label/message/hint/description/confirm/importFrom  — plain string, English
//   labels/messages/hints/descriptions/confirms/importFroms — { zh, zh-TW, ja, de }
// zh-TW falls back to zh, then to the plain string. ja and de fall back to
// the plain string. Older Magpie and OpenCode read only the plain string.
//
// Anything the host shows verbatim (instructions, errors, usage name/display,
// and HTML this plugin serves) is chosen here. Chinese (zh and zh-TW) keeps
// the existing Simplified Chinese copy. Every other language, including ja
// and de, uses English, matching that fallback.
//
// `npm test` / `bun test` always resolve verbatim copy to Chinese unless
// withLocale() says otherwise, so the suite does not follow the machine's
// LANG or ~/.config/magpie/settings.json. MAGPIE_PLUGIN_LOCALE overrides
// detection outside the test runner (portable Magpie keeps settings beside
// the executable, which this cannot see).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

const KNOWN = new Set(['en', 'zh', 'zh-TW', 'ja', 'de']);
const localeStore = new AsyncLocalStorage();

// sysLocale matches Magpie's GUI: Traditional Chinese tags become zh-TW,
// other Chinese tags become zh, Japanese and German stay themselves, and
// everything else is English.
export function sysLocale(tag) {
  const sys = String(tag || '').trim().toLowerCase().replace(/_/g, '-');
  if (/^zh-(tw|hk|mo|hant)\b/.test(sys)) return 'zh-TW';
  if (sys.startsWith('zh')) return 'zh';
  if (sys.startsWith('ja')) return 'ja';
  if (sys.startsWith('de')) return 'de';
  return 'en';
}

// normalizeLang accepts the values Magpie writes. Empty and "system" mean
// "follow the OS". Anything else is ignored by the caller.
export function normalizeLang(lang) {
  const value = String(lang ?? '').trim();
  if (!value || value.toLowerCase() === 'system') return '';
  const folded = value === 'zh-tw' || value === 'zh_TW' || value === 'zh-TW' ? 'zh-TW' : value;
  return KNOWN.has(folded) ? folded : '';
}

export function isChinese(locale = currentLocale()) {
  return locale === 'zh' || locale === 'zh-TW';
}

// Magpie's config dir: an absolute XDG_CONFIG_HOME/magpie, otherwise
// ~/.config/magpie on every OS. A portable Magpie (settings beside the
// executable) is not visible from the plugin.
export function magpieSettingsPath(env = process.env, home = os.homedir()) {
  const xdg = env.XDG_CONFIG_HOME;
  const root = xdg && path.isAbsolute(xdg) ? path.join(xdg, 'magpie') : path.join(home, '.config', 'magpie');
  return path.join(root, 'settings.json');
}

function readSavedLang(env) {
  try {
    const lang = JSON.parse(fs.readFileSync(magpieSettingsPath(env), 'utf8'))?.lang;
    return normalizeLang(lang);
  } catch {
    return '';
  }
}

// The first environment variable Magpie's uilang.Env reads that names a
// language: LC_ALL, LC_MESSAGES, LANG, then LANGUAGE. C, POSIX, and C.* are
// skipped, not treated as English, so a later variable still counts. When
// none is set, Intl is the stand-in for the GUI's navigator.language.
export function osLanguageTag(env = process.env) {
  for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG', 'LANGUAGE']) {
    const value = String(env[key] || '').trim();
    if (value && value !== 'C' && value !== 'POSIX' && !value.startsWith('C.')) return value;
  }
  try {
    const intl = Intl.DateTimeFormat().resolvedOptions().locale;
    if (intl && intl !== 'und') return intl;
  } catch {
    // Intl can fail in odd embeds; English is the same fallback Magpie uses.
  }
  return 'en';
}

let detected = { at: 0, locale: '' };

// detectLocale is settings `lang` when it is one Magpie knows, otherwise the OS.
export function detectLocale(env = process.env) {
  const now = Date.now();
  if (env === process.env && detected.locale && now - detected.at < 2000) return detected.locale;
  const saved = readSavedLang(env);
  const locale = saved || sysLocale(osLanguageTag(env));
  if (env === process.env) detected = { at: now, locale };
  return locale;
}

function launchedAsTest() {
  if (process.env.NODE_TEST_CONTEXT) return true;
  // `bun test` puts the test file in argv[1] and does not set NODE_TEST_CONTEXT.
  // Magpie's host argv is not a *.test.mjs file.
  return /\.test\.m?js$/i.test(process.argv[1] || '');
}

export function currentLocale() {
  const forced = localeStore.getStore();
  if (forced) return forced;
  if (launchedAsTest()) return 'zh';
  const override = process.env.MAGPIE_PLUGIN_LOCALE;
  if (override && String(override).trim()) return normalizeLang(override) || sysLocale(override);
  return detectLocale();
}

// withLocale runs fn with a concrete language. It wins over the test-runner
// pin, MAGPIE_PLUGIN_LOCALE, settings, and the OS. Async work started inside
// fn keeps the language; a later HTTP callback does not, so capture textFor()
// when a page or sign-in is created.
export function withLocale(locale, fn) {
  const normalized = normalizeLang(locale) || sysLocale(locale);
  return localeStore.run(normalized, fn);
}

export function textFor(locale) {
  const chinese = locale === 'zh' || locale === 'zh-TW';
  return (en, zh) => (chinese ? zh : en);
}

export function t(en, zh) {
  return textFor(currentLocale())(en, zh);
}

// Host maps. The plain field is always English. Chinese is only under `zh`
// (zh-TW reads that key). Do not put t() in the plain field: an English
// Magpie would then show Chinese whenever detection disagreed with the window.
export function labelFields(en, zh) {
  return { label: en, labels: { zh } };
}

export function messageFields(en, zh) {
  return { message: en, messages: { zh } };
}

export function hintFields(en, zh) {
  return { hint: en, hints: { zh } };
}

// JSON embedded in a <script>. Escapes characters that would end the script
// or the HTML parser's raw text.
export function embedJson(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, ch =>
    '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}
