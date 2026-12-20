// Hosts the pinned passkey pages on the owner's own computer, for reaching
// them over a private network (see ../HOSTING-LOCAL.md, which has the
// limits). No dependencies, no shelling out, Node >= 20.11, macOS or Linux.
//
//   sudo node tools/host-local.mjs install [--dest DIR]
//       Run by the owner, as root, from a pinned checkout. Checks site/ and
//       setup/ against site.PAGE_HASHES and setup.PAGE_HASHES, copies them,
//       the two hash lists and this script into DIR as root-owned files, and
//       checks the copy. Refuses placeholders, symlinks, extra files, and a
//       DIR that anyone but root could change.
//   sudo -u nobody node DIR/host-local.mjs serve --port N [--dest DIR]
//       Serves DIR on http://127.0.0.1:N only (site at /, setup at /setup/),
//       from memory, after the same checks. Refuses to run as root or as an
//       account with a login shell.
//   node tools/host-local.mjs verify [--dest DIR] [--origin URL] [--hashes DIR]
//       Checks the installed DIR, and with --origin fetches every file from
//       URL and compares it with the hash lists in --hashes.
//   node tools/host-local.mjs print --name <machine>.<tailnet>.ts.net --port N [--https-port 443]
//       Prints, and never runs, the commands that publish the port inside
//       the private network, and the page origin that results.
//
// Unaudited prototype. The owner should read this file before running it
// with sudo; everything it does is below.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DEST = '/usr/local/agent-vault-pages';
export const PAGES = ['site', 'setup'];
const SELF = 'host-local.mjs';
const hashName = (page) => `${page}.PAGE_HASHES`;
/** The only names install leaves in the destination. */
const MANAGED = [...PAGES, ...PAGES.map(hashName), SELF];
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};
const MAX_FILE = 4 * 1024 * 1024;

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const grouped = (hex) => hex.match(/.{8}/g).join(' ');
const fail = (what, problems) => {
  throw new Error(`${what}:\n${problems.map((p) => `  ${p}`).join('\n')}`);
};

/** Reads a plain file without following a symlink at its last step. */
function readPlain(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('not a plain file');
    if (st.size > MAX_FILE) throw new Error('too large');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Parses a hash list as scripts/page.mjs writes it: per file, the SHA-256 in
 * hex in eight groups of eight, two spaces, the path. Stricter than page.mjs
 * about paths: plain names only, a known file type, no repeats.
 */
export function parseHashList(text, name) {
  const want = new Map();
  if (!text.endsWith('\n')) throw new Error(`${name} does not end with a newline`);
  for (const l of text.slice(0, -1).split('\n')) {
    const m = /^((?:[0-9a-f]{8} ){7}[0-9a-f]{8}) {2}(.+)$/.exec(l);
    if (!m) throw new Error(`malformed line in ${name}: ${l.slice(0, 80)}`);
    const f = m[2];
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/.test(f)) throw new Error(`unexpected path in ${name}: ${f.slice(0, 80)}`);
    if (!Object.hasOwn(TYPES, path.posix.extname(f))) throw new Error(`unknown file type in ${name}: ${f}`);
    if (want.has(f)) throw new Error(`repeated path in ${name}: ${f}`);
    want.set(f, m[1].replaceAll(' ', ''));
  }
  if (!want.has('index.html')) throw new Error(`${name} lists no index.html`);
  return want;
}

/** Whether mode bits and owner let only `uid` change this entry. */
function ownProblems(st, shown, uid) {
  const out = [];
  if (st.uid !== uid) out.push(`owned by user ${st.uid}, not ${uid}: ${shown}`);
  if (st.mode & 0o022) out.push(`writable by its group or by everyone: ${shown}`);
  return out;
}

/**
 * Problems with an absolute path and every directory above it (up to and
 * including `stopAt`): each must be a real directory or file, not a symlink,
 * owned by `uid`, and not writable by group or others. Mode bits only: an
 * access-control list is not seen (HOSTING-LOCAL.md says how to look).
 */
export function pathProblems(p, { uid = 0, stopAt = path.parse(p).root } = {}) {
  if (!path.isAbsolute(p) || path.normalize(p) !== p || (p.length > 1 && p.endsWith(path.sep))) return [`not a plain absolute path: ${p}`];
  const out = [];
  for (let cur = p; ; cur = path.dirname(cur)) {
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return [`missing: ${cur}`];
    }
    if (st.isSymbolicLink()) out.push(`a symlink: ${cur}`);
    else if (cur !== p && !st.isDirectory()) out.push(`not a directory: ${cur}`);
    else out.push(...ownProblems(st, cur, uid));
    if (cur === stopAt || cur === path.dirname(cur)) return out;
  }
}

/**
 * Reads one page directory and compares it with its hash list. Returns the
 * bytes read (each file is read once, so what is checked is what is used)
 * and the problems: missing, different, extra, or not a plain file. With
 * `uid`, also every entry's owner and mode.
 */
export function checkTree(dir, want, uid) {
  const files = new Map();
  const problems = [];
  const walk = (rel) => {
    const full = path.join(dir, rel);
    const shown = rel || path.basename(dir);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      return problems.push(`missing: ${shown}`);
    }
    if (uid !== undefined) problems.push(...ownProblems(st, shown, uid));
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(full).sort()) walk(rel ? `${rel}/${name}` : name);
    } else if (!st.isFile() || !rel) {
      problems.push(`not a plain file: ${shown}`);
    } else if (!want.has(rel)) {
      problems.push(`extra: ${rel}`);
    } else {
      try {
        files.set(rel, readPlain(full));
      } catch (e) {
        problems.push(`cannot read ${rel}: ${e.message}`);
      }
    }
  };
  walk('');
  for (const [f, h] of want) {
    if (!files.has(f)) {
      if (!problems.some((p) => p.endsWith(`: ${f}`))) problems.push(`missing: ${f}`);
    } else if (sha256(files.get(f)) !== h) problems.push(`different: ${f}`);
  }
  return { files, problems };
}

/** Problems if config.js still carries the repository's placeholder pin. */
export function pinProblems(config) {
  const out = [];
  for (const name of ['PROGRAM_ID', 'PINNED_GENESIS']) {
    const m = new RegExp(`^export const ${name} = '([^']*)';$`, 'm').exec(config);
    if (!m) out.push(`config.js has no ${name} line`);
    else if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m[1])) out.push(`config.js ${name} is not a base58 address`);
    else if (/1{16}$/.test(m[1])) out.push(`config.js ${name} is still a placeholder: pin the pages first (tools/pin.mjs)`);
  }
  return out;
}

/**
 * Loads both pages from `base` (base/site, base/setup and the two hash lists
 * beside them) and returns them with every problem found.
 */
export function loadPages(base, { uid } = {}) {
  const pages = {};
  const problems = [];
  const fingerprint = {};
  for (const page of PAGES) {
    let text;
    try {
      text = readPlain(path.join(base, hashName(page))).toString('utf8');
      pages[page] = { want: parseHashList(text, hashName(page)) };
    } catch (e) {
      problems.push(`${hashName(page)}: ${e.message}`);
      continue;
    }
    fingerprint[page] = grouped(sha256(text));
    const got = checkTree(path.join(base, page), pages[page].want, uid);
    pages[page].files = got.files;
    pages[page].text = text;
    problems.push(...got.problems.map((p) => `${page}: ${p}`));
  }
  if (problems.length) return { pages, problems, fingerprint };
  if ([...pages.site.want.keys()].some((f) => f === 'setup' || f.startsWith('setup/'))) problems.push('site: a path under setup/ would hide the setup page');
  for (const page of PAGES) {
    if (!pages[page].files.has('config.js')) problems.push(`${page}: no config.js`);
    else problems.push(...pinProblems(pages[page].files.get('config.js').toString('utf8')).map((p) => `${page}: ${p}`));
  }
  if (pages.site.want.get('config.js') !== pages.setup.want.get('config.js')) problems.push('site and setup carry different config.js files');
  return { pages, problems, fingerprint };
}

/** The exact request paths served, each with its page and file. */
export function routeList(pages) {
  const routes = new Map();
  for (const [page, prefix] of [['site', '/'], ['setup', '/setup/']]) {
    for (const f of pages[page].want.keys()) routes.set(prefix + f, { page, file: f });
    routes.set(prefix, { page, file: 'index.html' });
  }
  return routes;
}

const COMMON_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  // Adds to the policy each index.html declares itself; a second policy can only narrow the first.
  'Content-Security-Policy': "frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

/** The whole request handling: a method and a raw request target in, a response out. Nothing is decoded or normalised. */
export function respond(routes, method, url) {
  const plain = (status, extra = {}) => ({ status, headers: { ...COMMON_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', ...extra }, body: Buffer.from(`${status}\n`) });
  if (method !== 'GET' && method !== 'HEAD') return plain(405, { Allow: 'GET, HEAD' });
  const target = String(url).split('?')[0];
  if (target === '/setup') return plain(308, { Location: '/setup/' });
  const hit = routes.get(target);
  if (!hit) return plain(404);
  return { status: 200, headers: { ...COMMON_HEADERS, 'Content-Type': hit.type }, body: hit.body };
}

const accountShell = () => {
  try {
    return os.userInfo().shell;
  } catch {
    return null;
  }
};

/**
 * Checks the installed tree, loads it into memory and serves it on
 * 127.0.0.1 only. `owner` is the one user allowed to own the files (root).
 * Resolves with the listening server.
 */
export async function serve({ dest = DEFAULT_DEST, port, owner = 0, stopAt, runUid = process.getuid(), shell = accountShell(), allowLoginAccount = false, selfPaths = [process.execPath, import.meta.filename] }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('pass --port <number>');
  if (runUid === 0) throw new Error('refusing to serve as root: run it as an account that cannot change the files, for example: sudo -u nobody node host-local.mjs serve --port <port>');
  if (!allowLoginAccount && !/(^|\/)(false|nologin)$/.test(shell ?? '')) {
    throw new Error('refusing to serve as an account that can log in: use sudo -u nobody, or a no-login account (--allow-login-account skips this check and gives up the boundary)');
  }
  const loaded = verifyInstalled({ dest, uid: owner, stopAt });
  const problems = [...selfPaths.flatMap((p) => pathProblems(p, { uid: owner, stopAt })), ...loaded.problems];
  if (problems.length) fail('refusing to serve', problems);
  const routes = routeList(loaded.pages);
  for (const hit of routes.values()) {
    hit.type = TYPES[path.posix.extname(hit.file)];
    hit.body = loaded.pages[hit.page].files.get(hit.file);
  }
  const server = http.createServer({ maxHeaderSize: 16384, requestTimeout: 10000, headersTimeout: 10000, keepAliveTimeout: 2000 }, (req, res) => {
    req.resume();
    const r = respond(routes, req.method, req.url);
    res.writeHead(r.status, { ...r.headers, 'Content-Length': r.body.length });
    res.end(req.method === 'HEAD' ? undefined : r.body);
  });
  server.on('clientError', (_e, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
  });
  return server;
}

/** Copies the checked pages, their hash lists and this script into `dest`, as the user running it (root). */
export function install({ src, dest = DEFAULT_DEST, uid = 0, stopAt, self = import.meta.filename }) {
  if (process.getuid() !== uid) throw new Error('install must run as root: sudo node tools/host-local.mjs install');
  const from = loadPages(src);
  if (from.problems.length) fail('refusing to install: the checkout does not match its hash lists', from.problems);
  const problems = pathProblems(path.dirname(dest), { uid, stopAt });
  if (!problems.length && fs.existsSync(dest)) {
    problems.push(...pathProblems(dest, { uid, stopAt }));
    if (!problems.length) for (const name of fs.readdirSync(dest)) if (!MANAGED.includes(name)) problems.push(`the destination holds something else: ${name}`);
  }
  if (problems.length) fail('refusing to install: a user other than root could change the destination, or it is not ours', problems);
  const put = (rel, bytes) => {
    for (let d = path.dirname(rel); d !== '.'; d = path.dirname(d)) {
      const full = path.join(dest, d);
      if (!fs.existsSync(full)) {
        fs.mkdirSync(full, { recursive: true });
      }
      fs.chmodSync(full, 0o755);
    }
    fs.writeFileSync(path.join(dest, rel), bytes, { flag: 'wx', mode: 0o644 });
    fs.chmodSync(path.join(dest, rel), 0o644);
  };
  const selfBytes = readPlain(self);
  if (!fs.existsSync(dest)) fs.mkdirSync(dest);
  fs.chmodSync(dest, 0o755);
  for (const name of MANAGED) fs.rmSync(path.join(dest, name), { recursive: true, force: true });
  for (const page of PAGES) {
    fs.mkdirSync(path.join(dest, page));
    fs.chmodSync(path.join(dest, page), 0o755);
    for (const [f, bytes] of from.pages[page].files) put(`${page}/${f}`, bytes);
    put(hashName(page), from.pages[page].text);
  }
  put(SELF, selfBytes);
  const after = verifyInstalled({ dest, uid, stopAt });
  if (after.problems.length) fail('the installed copy did not pass its check; do not serve it', after.problems);
  return after;
}

/** Re-checks an installed tree: owners, modes, no symlinks, nothing extra, and every file against the installed hash lists. */
export function verifyInstalled({ dest = DEFAULT_DEST, uid = 0, stopAt }) {
  const problems = new Set(pathProblems(dest, { uid, stopAt }));
  for (const name of [...PAGES.map(hashName), SELF]) for (const p of pathProblems(path.join(dest, name), { uid, stopAt: dest })) problems.add(p);
  const loaded = loadPages(dest, { uid });
  for (const p of loaded.problems) problems.add(p);
  if (fs.existsSync(dest)) for (const name of fs.readdirSync(dest)) if (!MANAGED.includes(name)) problems.add(`extra: ${name}`);
  return { problems: [...problems], fingerprint: loaded.fingerprint, pages: loaded.pages };
}

/** A canonical page origin, or an error. */
export function checkOrigin(origin) {
  let u;
  try {
    u = new URL(origin);
  } catch {
    throw new Error(`not a URL: ${origin}`);
  }
  if (u.origin !== origin || !['https:', 'http:'].includes(u.protocol)) throw new Error(`pass the bare origin, lower case, with no path and no default port, like ${u.origin === 'null' ? 'https://<machine>.<tailnet>.ts.net' : u.origin}`);
  return origin;
}

/**
 * Fetches every served path from `origin` and compares it with the hash
 * lists in `hashes` (a directory). Returns problems and notes.
 */
export async function verifyOrigin({ origin, hashes, fetch = globalThis.fetch }) {
  checkOrigin(origin);
  const pages = {};
  for (const page of PAGES) pages[page] = { want: parseHashList(readPlain(path.join(hashes, hashName(page))).toString('utf8'), hashName(page)) };
  const problems = [];
  const notes = [];
  for (const [route, { page, file }] of routeList(pages)) {
    try {
      const res = await fetch(origin + route, { redirect: 'follow', cache: 'no-store' });
      if (new URL(res.url).origin !== origin) problems.push(`${route}: redirected to another origin`);
      else if (res.status !== 200) problems.push(`${route}: HTTP ${res.status}`);
      else if (sha256(Buffer.from(await res.arrayBuffer())) !== pages[page].want.get(file)) problems.push(`different: ${route}`);
      if (route === '/') {
        for (const h of ['cache-control', 'content-security-policy', 'x-content-type-options', 'cross-origin-opener-policy']) notes.push(`${h}: ${res.headers.get(h) ?? '(not sent)'}`);
      }
    } catch (e) {
      problems.push(`${route}: ${e.message}`);
    }
  }
  return { problems, notes, count: routeList(pages).size };
}

/** The text of the print step. It runs nothing. */
export function printPlan({ name, port, httpsPort = 443 }) {
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name ?? '')) throw new Error('pass --name <machine>.<tailnet>.ts.net (the full lower-case name, as "tailscale status" shows it)');
  for (const p of [port, httpsPort]) if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('pass --port <the local port of the serve step> (and optionally --https-port)');
  const origin = httpsPort === 443 ? `https://${name}` : `https://${name}:${httpsPort}`;
  return `Nothing was run. As the account that controls Tailscale on this computer:

  tailscale serve --bg --https=${httpsPort} http://127.0.0.1:${port}
  tailscale serve status
  tailscale funnel status

"serve status" must show ${origin} with "/ proxy http://127.0.0.1:${port}" and nothing else.
Funnel must stay off: nothing may say Funnel is on.

To stop publishing (or "tailscale serve reset", which clears every serve setting):

  tailscale serve --https=${httpsPort} http://127.0.0.1:${port} off

The page origin, permanent for every passkey made on it:

  ${origin}

Approval page: ${origin}/    Setup page: ${origin}/setup/
A different machine name, tailnet name or port is a different origin: passkeys made
here stop working there, and the vault must be closed and a new one opened.
`;
}

function options(argv, flags = []) {
  const opts = {};
  for (const a = [...argv]; a.length;) {
    const k = a.shift();
    if (!k.startsWith('--')) throw new Error(`unexpected argument: ${k}`);
    if (flags.includes(k.slice(2))) opts[k.slice(2)] = true;
    else if (!a.length) throw new Error(`${k} needs a value`);
    else opts[k.slice(2)] = a.shift();
  }
  return opts;
}
const absolute = (p, fallback) => (p === undefined ? fallback : path.resolve(p));
const showFingerprint = (f) => PAGES.map((page) => `  ${hashName(page)}  ${f[page] ?? '(unreadable)'}`).join('\n');

async function main([cmd, ...rest]) {
  const here = import.meta.dirname;
  /** The pinned checkout when run from tools/, or the installed tree when run from it. */
  const app = fs.existsSync(path.join(here, hashName('site'))) ? here : path.resolve(here, '..');
  if (cmd === 'install') {
    const o = options(rest);
    const dest = absolute(o.dest, DEFAULT_DEST);
    const done = install({ src: absolute(o.src, app), dest });
    console.log(`installed and checked in ${dest}\nSHA-256 of the hash lists (compare with a pinned checkout on a second device):\n${showFingerprint(done.fingerprint)}`);
    console.log(`next: sudo -u nobody ${process.execPath} ${path.join(dest, SELF)} serve --port <port>`);
  } else if (cmd === 'serve') {
    const o = options(rest, ['allow-login-account']);
    const dest = absolute(o.dest, DEFAULT_DEST);
    const server = await serve({ dest, port: Number(o.port), allowLoginAccount: o['allow-login-account'] === true });
    console.log(`serving ${dest} on http://127.0.0.1:${server.address().port} (this computer only), as user ${process.getuid()}`);
  } else if (cmd === 'verify') {
    const o = options(rest);
    const problems = [];
    if (o.dest !== undefined || o.origin === undefined) {
      const dest = absolute(o.dest, DEFAULT_DEST);
      const local = verifyInstalled({ dest });
      problems.push(...local.problems);
      console.log(`${dest}: ${local.problems.length ? 'PROBLEMS' : 'every file matches, owned by root, not writable by others'}\n${showFingerprint(local.fingerprint)}`);
    }
    if (o.origin !== undefined) {
      const hashes = absolute(o.hashes, app);
      const remote = await verifyOrigin({ origin: o.origin, hashes });
      problems.push(...remote.problems);
      for (const n of remote.notes) console.log(`  ${n}`);
      console.log(`${o.origin}: ${remote.problems.length ? 'DIFFERENT from' : `all ${remote.count} paths match`} the hash lists in ${hashes}`);
    }
    for (const p of problems) console.error(p);
    process.exitCode = problems.length ? 1 : 0;
  } else if (cmd === 'print') {
    const o = options(rest);
    process.stdout.write(printPlan({ name: o.name, port: Number(o.port), httpsPort: o['https-port'] === undefined ? 443 : Number(o['https-port']) }));
  } else {
    console.error('usage: node host-local.mjs install|serve|verify|print (see the comment at the top of the file)');
    process.exitCode = 2;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
