// Chat and social apps' own browsers, where passkeys do not
// work. Pure functions; ui.js uses them before any screen renders.
//
// Best effort: no web API says "this is an in-app browser" or opens the
// phone's browser. The first sign is the one that matters: a phone browser
// with no WebAuthn at all (Telegram's iOS browser has no PublicKeyCredential).
// Then Telegram's injected proxy, and user-agent tokens. Leaving uses
// Safari's `x-safari-https:` scheme on iOS (iOS 17 and later) and an Android
// `intent:` link with no package (the default browser), each tried once at
// load. An app may refuse either; the page then shows how to leave by hand.

/** User-agent markers of chat and social apps' own browsers, with the app's name ('' when unnamed). */
const APPS = [
  [/Telegram/i, 'Telegram'],
  [/\bFBA[NV]\/|\bFB_IAB\b|\bFBIOS\b/, 'Facebook'],
  [/\bInstagram\b/, 'Instagram'],
  [/\bLine\//, 'LINE'],
  [/MicroMessenger\//, 'WeChat'],
  [/Snapchat/, 'Snapchat'],
  [/LinkedInApp/, 'LinkedIn'],
  [/\bTwitter(?:Android)?\b/, 'X'],
  [/\bDiscord\b/, 'Discord'],
  // Android's WebView (`; wv)`); Chrome Custom Tabs carry Chrome's own user agent and are not flagged.
  [/; wv\)/, ''],
];

/** 'ios', 'android' or 'other', from the user agent (an iPad says "Macintosh" but has touch points). */
export function phoneOs(ua = '', touchPoints = 0) {
  return /\b(iPhone|iPad|iPod)\b/.test(ua) || (/\bMacintosh\b/.test(ua) && touchPoints > 1) ? 'ios' : /\bAndroid\b/.test(ua) ? 'android' : 'other';
}

/**
 * The in-app browser this page runs in, or null in an ordinary browser.
 * `webauthn` says whether the window has `PublicKeyCredential`: a phone
 * browser without it is taken for an app's own browser, whatever it is.
 * `telegram` says whether the window has Telegram's injected proxy
 * (`TelegramWebviewProxy` or `TelegramWebview`), which names the app when
 * its user agent does not. `touchPoints` tells an iPad (which says
 * "Macintosh") from a Mac. Safari's own view controller and
 * Chrome Custom Tabs look like the browser they are, and support passkeys.
 * @returns {{ app: string, os: 'ios' | 'android' | 'other' } | null}
 */
export function inAppBrowser(ua = '', { webauthn = true, telegram = false, touchPoints = 0 } = {}) {
  const os = phoneOs(ua, touchPoints);
  const named = telegram ? 'Telegram' : APPS.find(([re]) => re.test(ua))?.[1];
  if (named !== undefined) return { app: named, os };
  return !webauthn && os !== 'other' ? { app: '', os } : null;
}

/**
 * The link that asks the phone's browser to open this same page, built only
 * from the page's own location (scheme, host, path, query and the whole
 * fragment, unchanged); null where there is no such link.
 * - iOS: `x-safari-` and the page's address (`x-safari-https:` then `//host/path?query#fragment`).
 * - Android: `intent://host/path?query#fragment#Intent;scheme=https;S.browser_fallback_url=<the page's address>;end`.
 *   Android reads the intent's own part after the last `#`, so the page's
 *   fragment stays in the address; the fallback URL carries it too. No
 *   package: the default browser takes it.
 */
export function browserLink(loc, os) {
  const scheme = loc.protocol === 'http:' ? 'http' : 'https';
  const rest = `${loc.host}${loc.pathname}${loc.search}${loc.hash}`;
  if (os === 'ios') return `x-safari-${scheme}://${rest}`;
  if (os === 'android') return `intent://${rest}#Intent;scheme=${scheme};S.browser_fallback_url=${encodeURIComponent(`${scheme}://${rest}`)};end`;
  return null;
}

// iOS browsers other than Safari, Chrome and Edge, by their user-agent tokens (Brave says it is Safari
// and cannot be told). An app's own view without a Safari token counts as other.
const OTHER_IOS = /\b(FxiOS|OPiOS|OPT|GSA|YaBrowser|DuckDuckGo|Ddg|Focus)\//;

/** On iOS, which browser this page runs in: 'safari', 'chrome', 'edge' or 'other'; null off iOS. */
export function iosBrowser(ua = '', touchPoints = 0) {
  if (phoneOs(ua, touchPoints) !== 'ios') return null;
  if (/\bCriOS\//.test(ua)) return 'chrome';
  if (/\bEdgiOS\//.test(ua)) return 'edge';
  return OTHER_IOS.test(ua) || !/\bSafari\//.test(ua) ? 'other' : 'safari';
}

/**
 * On iOS, the other browser this same page (built from `location` only, the
 * whole fragment kept) could be opened in, for a key kept in another
 * browser's storage: Safari from any other browser (the usual one, as a chat
 * app's link is sent there), else Chrome from Safari. Null off iOS.
 * @returns {{ name: 'Safari' | 'Chrome', href: string, primary: boolean } | null}
 */
export function otherBrowser(loc, ua = '', touchPoints = 0) {
  const browser = iosBrowser(ua, touchPoints);
  if (!browser) return null;
  if (browser !== 'safari') return { name: 'Safari', href: browserLink(loc, 'ios'), primary: true };
  const scheme = loc.protocol === 'http:' ? 'googlechrome' : 'googlechromes';
  return { name: 'Chrome', href: `${scheme}://${loc.host}${loc.pathname}${loc.search}${loc.hash}`, primary: false };
}

/** The words of the "Open in your browser" screen. */
export function inAppText({ app, os }) {
  // Off a phone (a computer browser without WebAuthn) there is no app and no phone browser to name.
  if (os === 'other' && !app) {
    return { why: "Passkeys don't work in this browser.", go: null, hint: 'Copy the link and open it in a browser that has passkeys.', note: '' };
  }
  const where = app ? `${app}'s` : "this app's";
  const browser = os === 'ios' ? 'Safari' : 'browser';
  const dots = os === 'android' ? '⋮' : '⋯';
  const menu = app === 'Telegram' ? `Or tap ${dots} and choose Open in ${browser}.` : `Or open this app's menu (${dots}) and choose Open in ${browser}.`;
  // Telegram on iOS can open every link in Safari from now on. An unnamed iOS app browser is most
  // likely Telegram's (its user agent says only Safari), so it gets the same path, said as an "if".
  const path = 'Telegram → Settings → Data and Storage → Open Links In → Safari.';
  const setting = app === 'Telegram' ? `To open links in Safari from now on: ${path}` : app ? '' : `In Telegram, to open links in Safari from now on: ${path}`;
  // On Android the automatic attempt can leave an error page in the app's browser; Back returns here.
  const note = os === 'ios' ? setting : os === 'android' ? 'If you see an error page, go back and tap Open in browser.' : '';
  return {
    why: `Passkeys don't work inside ${where} browser.`,
    go: os === 'ios' ? 'Open in Safari' : os === 'android' ? 'Open in browser' : null,
    hint: menu,
    note,
  };
}

/** A passkey call that failed because this browser cannot make or use passkeys here (not a cancel). */
export function passkeyBlocked(e, { inApp, webauthn }) {
  if (!webauthn) return true;
  return Boolean(inApp) && ['NotAllowedError', 'SecurityError', 'NotSupportedError'].includes(e?.name);
}
