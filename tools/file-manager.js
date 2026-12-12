/**
 * file-manager.js — v1.0.0
 * Simple Node.js File Manager, zero dependencies — serves a browsable
 * "Index of" directory listing with navigation, sorting, search, file
 * download, and inline preview for markdown, code (syntax highlighted),
 * images, audio, and video. Plus a persistent go-to-path bar (cd).
 *
 * Source: ~/workspace/tools/fm.js (sha256 c06301ed99478a1d8a11129602be3afd7cc4194ef94634f690d0559eb23bd107,
 * unversioned gist copy) + the go-to-path feature from the File Manager
 * Space (~/workspace/ts-spaces/file-manager, ported from fm.js).
 * Canonical home: ~/xib247/toolskit/tools/file-manager.js — versioned in
 * git from here on; bump FM_VERSION on every change.
 *
 * Usage:
 *   node file-manager.js [directory] [port]
 *   PORT=8080 ROOT_DIR=./shared node file-manager.js
 *   FILE_UPLOAD_LIMIT=104857600 AUTH_PWD=hunter2 node file-manager.js
 *
 * Env:
 *   FILE_UPLOAD_LIMIT  max upload size in bytes; 0 or unset = no limit
 *   AUTH_PWD           when set, a password is required before the UI is served
 *
 * Machine API (all behind the same AUTH_PWD gate; use a Bearer header):
 *   GET  <file>?download=1   download (?dl=1 is a deprecated alias)
 *   GET  <file>?sha256=1     {"name","size","sha256"} (streaming hash)
 *   GET  <dir>/?resolve=1&path=<raw>  {"kind":"dir"|"file","path","name","size"}
 *   GET  <dir>/?archive=1    archive the directory
 *   POST <dir>/?upload=1     multipart upload (streaming to disk)
 *   POST <dir>/?delete=1  POST <dir>/?rename=1  POST <file>?save=1
 */

const FM_VERSION = '1.0.3';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || process.env.ROOT_DIR || '.');

// Bookmarks: one-click jumps rendered under the header on every page.
// Add entries here to add more: { label: 'name', href: '/path' }.
// '.' is the served root (ROOT defaults to '.' — the directory fm.js started in).
const BOOKMARKS = [
  { label: '.', href: '/' },
];
const PORT = parseInt(process.argv[3] || process.env.PORT || '8080', 10);

// AUTH_PWD: when set, every request needs the password cookie before it is served.
const AUTH_PWD = process.env.AUTH_PWD || '';
// Cookie value handed out after a correct password: derived from it, never
// the password itself. scrypt (slow KDF), not a fast hash, so a leaked cookie
// does not enable fast offline password cracking. The fixed app salt keeps
// the token deterministic across restarts, so sessions survive a restart;
// changing this derivation invalidates existing cookies (one re-login).
const AUTH_TOKEN = AUTH_PWD
  ? crypto.scryptSync(AUTH_PWD, 'simple-file-manager', 32, { N: 16384, r: 8, p: 1 }).toString('hex')
  : '';
const AUTH_COOKIE = 'fm_auth';
const AUTH_MAX_AGE = 60 * 60 * 24 * 30;

// ---------- lookup tables ----------

const MIME = {
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
  '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.json': 'application/json', '.xml': 'application/xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/plain',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.zip': 'application/zip', '.csv': 'text/csv',
};

// Extension -> highlight.js language name, for source-code preview.
const CODE_LANG = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript',
  '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust', '.java': 'java',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.hpp': 'cpp',
  '.cs': 'csharp', '.php': 'php', '.swift': 'swift', '.kt': 'kotlin', '.kts': 'kotlin',
  '.scala': 'scala', '.lua': 'lua', '.pl': 'perl', '.r': 'r', '.dart': 'dart',
  '.html': 'xml', '.htm': 'xml', '.xml': 'xml', '.vue': 'xml',
  '.css': 'css', '.scss': 'scss', '.less': 'less',
  '.json': 'json', '.jsonc': 'json', '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'ini',
  '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash', '.shell': 'bash', '.bats': 'bash', '.command': 'bash', '.ps1': 'powershell',
  '.sql': 'sql', '.graphql': 'graphql', '.gql': 'graphql',
  '.ini': 'ini', '.conf': 'ini', '.env': 'bash', '.dockerfile': 'dockerfile',
  '.txt': 'plaintext', '.log': 'plaintext', '.csv': 'plaintext',
};

const CODE_FILENAMES = new Map([
  ['dockerfile', 'dockerfile'],
  ['makefile', 'makefile'],
  ['brewfile', 'ruby'],
  ['.bashrc', 'bash'],
  ['.bash_profile', 'bash'],
  ['.zshrc', 'bash'],
  ['.env', 'bash'],
  ['gradlew', 'bash'],
  ['gradlew.bat', 'plaintext'],
]);

// `.env.*` variants (.env.local, .env.production, .env.example, ...):
// path.extname() returns '.local' etc. for them, so match the basename prefix.
function isEnvFile(filePath) {
  const base = path.basename(filePath).toLowerCase();
  return base === '.env' || base.startsWith('.env.');
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.svg']);
const VIDEO_EXT = new Set(['.mp4', '.webm', '.ogv', '.mov']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac']);
const ARCHIVE_EXT = new Set(['.zip', '.tar', '.gz', '.tgz', '.rar', '.7z', '.bz2']);

function mimeType(p) {
  return MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
}

function fileCategory(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (IMAGE_EXT.has(ext) || ext === '.svg') return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (Object.prototype.hasOwnProperty.call(CODE_LANG, ext) || CODE_FILENAMES.has(path.basename(filePath).toLowerCase()) || isEnvFile(filePath)) return 'code';
  return 'other';
}

function codeLanguage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return CODE_LANG[ext] || CODE_FILENAMES.get(path.basename(filePath).toLowerCase()) || (isEnvFile(filePath) ? 'bash' : 'plaintext');
}

// ---------- small helpers ----------

function humanSize(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const val = bytes / Math.pow(1024, i);
  return `${i === 0 ? val : val.toFixed(1)} ${units[i]}`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// Resolve a request path safely inside ROOT (blocks ../ traversal)
function safeResolve(reqPath) {
  const decoded = decodeURIComponent(reqPath);
  const resolved = path.normalize(path.join(ROOT, decoded));
  const rel = path.relative(ROOT, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}

// Symlink-aware safety check: a path reached through a symlink may resolve
// outside ROOT even when the lexical path looks contained. Compare real paths.
const ROOT_REAL = (() => {
  try { return fs.realpathSync(ROOT); } catch { return ROOT; }
})();

function isWithinRoot(resolved) {
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    // Doesn't exist yet; rely on safeResolve's lexical check (handled by caller).
    return true;
  }
  const rel = path.relative(ROOT_REAL, real);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sendError(res, code, message) {
  const titles = { 403: 'Forbidden', 404: 'Not found', 500: 'Server error' };
  const title = titles[code] || 'Error';
  const body = `
    <div class="error-card">
      <div class="error-code">${code}</div>
      <div class="error-title">${escapeHtml(title)}</div>
      <p class="error-message">${escapeHtml(message)}</p>
      <a class="btn" href="/">Back to root</a>
    </div>`;
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(pageShell({ title: `${code} ${title}`, breadcrumbPath: '/', bodyHtml: body }));
}

// ---------- password gate (AUTH_PWD) ----------

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return '';
}

// Constant-time secret comparison via a keyed MAC (random per-process key):
// equal-length digests for timingSafeEqual, without fast-hashing the password.
const SAME_SECRET_KEY = crypto.randomBytes(32);
function sameSecret(a, b) {
  const mac = (s) => crypto.createHmac('sha256', SAME_SECRET_KEY).update(String(s)).digest();
  return crypto.timingSafeEqual(mac(a), mac(b));
}

function isAuthed(req) {
  if (!AUTH_TOKEN) return true;
  // Machine clients: Authorization: Bearer <AUTH_PWD> (the raw password).
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ') && sameSecret(auth.slice(7), AUTH_PWD)) return true;
  const got = Buffer.from(cookieValue(req, AUTH_COOKIE));
  const want = Buffer.from(AUTH_TOKEN);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const LOGIN_CSS = `
.login-card { max-width: 22rem; margin: 15vh auto; padding: 1.5rem; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); box-shadow: 0 1px 3px var(--shadow); }
.login-title { margin: 0 0 1rem; font-size: .95rem; font-weight: 600; }
.login-form { display: grid; gap: .5rem; }
.login-form label { font-size: .78rem; color: var(--text-dim); }
.login-form input[type="password"] { font: inherit; font-size: .85rem; padding: .45rem .55rem; border: 1px solid var(--border); border-radius: 7px; background: var(--bg); color: var(--text); }
.login-form input[type="password"]:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.login-submit { justify-content: center; }
.login-error { margin: .25rem 0 0; font-size: .78rem; color: var(--accent); }
`;

function loginPage(message = '') {
  const body = `
    <div class="login-card">
      <p class="login-title">Enter the password to open the file manager</p>
      <form class="login-form" action="/__login" method="post">
        <label for="pwd">Password</label>
        <input id="pwd" name="password" type="password" autocomplete="current-password" autofocus required>
        <button class="btn login-submit" type="submit">Open</button>
        ${message ? `<p class="login-error" role="alert">${escapeHtml(message)}</p>` : ''}
      </form>
    </div>`;
  return pageShell({ title: 'Password required', breadcrumbPath: '/', bodyHtml: body, extraHead: `<style>${LOGIN_CSS}</style>`, showLogout: false });
}

function handleLogin(req, res) {
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > 4096) return req.destroy();
    chunks.push(chunk);
  });
  req.on('error', () => { if (!res.headersSent) res.writeHead(400); res.end(); });
  req.on('end', () => {
    let password = '';
    try { password = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('password') || ''; } catch {}
    if (!password || !sameSecret(password, AUTH_PWD)) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(loginPage('Wrong password.'));
    }
    res.writeHead(303, {
      'Set-Cookie': `${AUTH_COOKIE}=${AUTH_TOKEN}; Path=/; Max-Age=${AUTH_MAX_AGE}; HttpOnly; SameSite=Lax`,
      Location: '/',
    });
    res.end();
  });
}

// ---------- icons (inline SVG, currentColor so they follow theme) ----------

function svg(inner, extra = '') {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" ${extra}>${inner}</svg>`;
}

const ICONS = {
  folder: svg('<path d="M3 6.75A1.75 1.75 0 0 1 4.75 5h4.19c.4 0 .78.16 1.06.44l1.3 1.3c.28.28.66.44 1.06.44H19.25A1.75 1.75 0 0 1 21 8.93v8.32A1.75 1.75 0 0 1 19.25 19H4.75A1.75 1.75 0 0 1 3 17.25V6.75Z"/>'),
  docBase: '<path d="M6.75 2.75h6.4c.3 0 .58.12.79.33l4.46 4.46c.21.21.33.5.33.79v12.17a.75.75 0 0 1-.75.75H6.75a.75.75 0 0 1-.75-.75V3.5c0-.41.34-.75.75-.75Z"/><path d="M13.5 2.9V7a1 1 0 0 0 1 1h4.1"/>',
  code: svg('<path d="M6.75 2.75h6.4c.3 0 .58.12.79.33l4.46 4.46c.21.21.33.5.33.79v12.17a.75.75 0 0 1-.75.75H6.75a.75.75 0 0 1-.75-.75V3.5c0-.41.34-.75.75-.75Z"/><path d="M13.5 2.9V7a1 1 0 0 0 1 1h4.1"/><path d="M9.8 12.2 8 14l1.8 1.8M14.2 12.2 16 14l-1.8 1.8"/>'),
  image: svg('<path d="M6.75 2.75h6.4c.3 0 .58.12.79.33l4.46 4.46c.21.21.33.5.33.79v12.17a.75.75 0 0 1-.75.75H6.75a.75.75 0 0 1-.75-.75V3.5c0-.41.34-.75.75-.75Z"/><path d="M13.5 2.9V7a1 1 0 0 0 1 1h4.1"/><circle cx="10" cy="13.3" r=".9"/><path d="M8.3 17.5 11 14.8l1.6 1.6 2.2-2.2 1.9 1.9"/>'),
  video: svg('<path d="M6.75 2.75h6.4c.3 0 .58.12.79.33l4.46 4.46c.21.21.33.5.33.79v12.17a.75.75 0 0 1-.75.75H6.75a.75.75 0 0 1-.75-.75V3.5c0-.41.34-.75.75-.75Z"/><path d="M13.5 2.9V7a1 1 0 0 0 1 1h4.1"/><path d="M9.6 12.6v4.1l3.6-2.05-3.6-2.05Z"/>'),
  audio: svg('<path d="M6.75 2.75h6.4c.3 0 .58.12.79.33l4.46 4.46c.21.21.33.5.33.79v12.17a.75.75 0 0 1-.75.75H6.75a.75.75 0 0 1-.75-.75V3.5c0-.41.34-.75.75-.75Z"/><path d="M13.5 2.9V7a1 1 0 0 0 1 1h4.1"/><path d="M9.3 16.6V11.8l4.2-1v4.6"/><circle cx="9.3" cy="16.9" r="1.1"/><circle cx="13.5" cy="15.7" r="1.1"/>'),
  archive: svg('<path d="M6.75 2.75h6.4c.3 0 .58.12.79.33l4.46 4.46c.21.21.33.5.33.79v12.17a.75.75 0 0 1-.75.75H6.75a.75.75 0 0 1-.75-.75V3.5c0-.41.34-.75.75-.75Z"/><path d="M13.5 2.9V7a1 1 0 0 0 1 1h4.1"/><path d="M9.5 11.5h4M9.5 13.3h4M9.5 15.1h2.3"/>'),
  doc: svg('<path d="M6.75 2.75h6.4c.3 0 .58.12.79.33l4.46 4.46c.21.21.33.5.33.79v12.17a.75.75 0 0 1-.75.75H6.75a.75.75 0 0 1-.75-.75V3.5c0-.41.34-.75.75-.75Z"/><path d="M13.5 2.9V7a1 1 0 0 0 1 1h4.1"/><path d="M9 12.6h6M9 15h6M9 17.4h3.6"/>'),
  file: svg('<path d="M6.75 2.75h6.4c.3 0 .58.12.79.33l4.46 4.46c.21.21.33.5.33.79v12.17a.75.75 0 0 1-.75.75H6.75a.75.75 0 0 1-.75-.75V3.5c0-.41.34-.75.75-.75Z"/><path d="M13.5 2.9V7a1 1 0 0 0 1 1h4.1"/>'),
  sun: '<svg class="icon icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.8v2.1M12 19.1v2.1M4.9 4.9l1.5 1.5M17.6 17.6l1.5 1.5M2.8 12h2.1M19.1 12h2.1M4.9 19.1l1.5-1.5M17.6 6.4l1.5-1.5"/></svg>',
  moon: '<svg class="icon icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20.2 14.6A8.6 8.6 0 1 1 9.4 3.8a7 7 0 0 0 10.8 10.8Z"/></svg>',
  search: svg('<circle cx="10.8" cy="10.8" r="6.3"/><path d="m20 20-4.35-4.35"/>'),
  copy: svg('<rect x="8.5" y="8.5" width="11" height="11" rx="1.5"/><path d="M5.5 15.5h-1a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 4.5 3.5h9A1.5 1.5 0 0 1 15 5v1"/>'),
  check: svg('<path d="M5 12.5 9.5 17 19 7"/>'),
  download: svg('<path d="M12 3.5v11.2M8 11l4 4 4-4"/><path d="M4.5 16.5v2.25c0 .97.78 1.75 1.75 1.75h11.5a1.75 1.75 0 0 0 1.75-1.75V16.5"/>'),
  trash: svg('<path d="M4.5 6h15M9.5 6V4.75A1.75 1.75 0 0 1 11.25 3h1.5A1.75 1.75 0 0 1 14.5 4.75V6M6.5 6l.8 12.1A1.75 1.75 0 0 0 9.05 19.75h5.9a1.75 1.75 0 0 0 1.75-1.65L17.5 6M10 10.5v5M14 10.5v5"/>'),
  edit: svg('<path d="M16.9 4.1a1.9 1.9 0 0 1 2.7 0l.3.3a1.9 1.9 0 0 1 0 2.7L8.2 18.8l-4.2 1.1 1.1-4.2L16.9 4.1Z"/><path d="M14.5 6.5l2.9 2.9"/>'),
  settings: svg('<path d="M12 8.4a3.6 3.6 0 1 0 0 7.2 3.6 3.6 0 0 0 0-7.2Z"/><path d="m19.4 13.5 1.35 1.05-1.5 2.6-1.6-.65a7.3 7.3 0 0 1-1.65.96L15.8 19h-3l-.2-1.54a7.3 7.3 0 0 1-1.65-.96l-1.6.65-1.5-2.6 1.35-1.05a7.1 7.1 0 0 1 0-1.9L7.85 10.55l1.5-2.6 1.6.65A7.3 7.3 0 0 1 12.6 7.64L12.8 6h3l.2 1.64a7.3 7.3 0 0 1 1.65.96l1.6-.65 1.5 2.6-1.35 1.05a7.1 7.1 0 0 1 0 1.9Z"/>'),
  logout: svg('<path d="M14.5 4.5H6.75A1.75 1.75 0 0 0 5 6.25v11.5a1.75 1.75 0 0 0 1.75 1.75H14.5"/><path d="M11.5 12h8.5M17 8.5l3.5 3.5L17 15.5"/>'),
};

function fileIcon(name, isDir) {
  if (isDir) return ICONS.folder;
  const ext = path.extname(name).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return ICONS.doc;
  if (ext === '.pdf') return ICONS.doc;
  if (IMAGE_EXT.has(ext)) return ICONS.image;
  if (VIDEO_EXT.has(ext)) return ICONS.video;
  if (AUDIO_EXT.has(ext)) return ICONS.audio;
  if (ARCHIVE_EXT.has(ext)) return ICONS.archive;
  if (Object.prototype.hasOwnProperty.call(CODE_LANG, ext) || CODE_FILENAMES.has(path.basename(name).toLowerCase())) return ICONS.code;
  return ICONS.file;
}

// ---------- shared page shell (theme, layout, breadcrumb "prompt") ----------

const THEME_INIT = `(function(){
  try {
    var stored = localStorage.getItem('fm-theme');
    var theme = stored || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', theme);
    if (!stored) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function(e){
        document.documentElement.setAttribute('data-theme', e.matches ? 'dark' : 'light');
      });
    }
  } catch (e) {}
})();`;

const THEME_TOGGLE_SCRIPT = `function toggleTheme(){
  var cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  var next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('fm-theme', next); } catch(e) {}
}`;

const PREFS_INIT = `(function(){
  try {
    var p = JSON.parse(localStorage.getItem('fm-prefs') || '{}');
    document.documentElement.style.setProperty('--code-size', (p.fontSize || 14) + 'px');
    document.documentElement.dataset.wrap = p.wrap === false ? 'off' : 'on';
    document.documentElement.style.setProperty('--code-leading', p.spacing || '1.25');
  } catch(e) {}
})();`;

const PREFS_SCRIPT = `var fmPrefs = (function(){
  var defaults = { fontSize: 14, wrap: true, spacing: '1.25' };
  var state = defaults;
  try { state = Object.assign({}, defaults, JSON.parse(localStorage.getItem('fm-prefs') || '{}')); } catch(e) {}
  function save(){
    try { localStorage.setItem('fm-prefs', JSON.stringify(state)); } catch(e) {}
    document.documentElement.style.setProperty('--code-size', state.fontSize + 'px');
    document.documentElement.dataset.wrap = state.wrap ? 'on' : 'off';
    document.documentElement.style.setProperty('--code-leading', state.spacing);
  }
  function set(key, value){ state[key] = value; save(); }
  function open(){
    var panel = document.getElementById('prefs-panel');
    if (!panel) return;
    var isOpen = panel.classList.toggle('is-open');
    var button = document.getElementById('prefs-button');
    if (button) button.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (isOpen) {
      panel.classList.remove('is-up');
      requestAnimationFrame(function(){
        var rect = panel.getBoundingClientRect();
        if (rect.bottom > window.innerHeight - 12) panel.classList.add('is-up');
      });
    }
  }
  function toggleHidden(){
    var url = new URL(window.location.href);
    var next = url.searchParams.get('hidden') === '1' ? '0' : '1';
    url.searchParams.set('hidden', next);
    window.location.href = url.toString();
  }
  function sync(){
    var fontSize = document.getElementById('pref-font-size');
    var fontSizeValue = document.getElementById('pref-font-size-value');
    var wrap = document.getElementById('pref-wrap');
    var spacing = document.getElementById('pref-spacing');
    if (fontSize) fontSize.value = state.fontSize;
    if (fontSizeValue) fontSizeValue.textContent = state.fontSize + 'px';
    if (wrap) wrap.checked = state.wrap;
    if (spacing) spacing.value = state.spacing;
    var hidden = document.getElementById('pref-hidden');
    if (hidden) hidden.checked = document.body.dataset.hidden === 'true';
  }
  document.addEventListener('click', function(e){
    var panel = document.getElementById('prefs-panel');
    var button = document.getElementById('prefs-button');
    if (panel && panel.classList.contains('is-open') && !panel.contains(e.target) && (!button || !button.contains(e.target))) {
      panel.classList.remove('is-open');
      if (button) button.setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('keydown', function(e){
    if (e.key === 'Escape') {
      var panel = document.getElementById('prefs-panel');
      if (panel) panel.classList.remove('is-open');
      closeMenus();
    }
  });
  return { open: open, set: set, sync: sync, toggleHidden: toggleHidden };
})();

function closeMenus(){
  document.querySelectorAll('.row-menu.is-open').forEach(function(menu){
    menu.classList.remove('is-open');
    menu.style.left = '';
    menu.style.top = '';
  });
  document.querySelectorAll('.menu-button[aria-expanded="true"]').forEach(function(button){ button.setAttribute('aria-expanded', 'false'); });
}
function positionRowMenu(menu, button){
  var buttonRect = button.getBoundingClientRect();
  var menuRect = menu.getBoundingClientRect();
  var gap = 6;
  var left = Math.min(buttonRect.right - menuRect.width, window.innerWidth - menuRect.width - 8);
  left = Math.max(8, left);
  var top = buttonRect.bottom + gap;
  if (top + menuRect.height > window.innerHeight - 8) top = buttonRect.top - menuRect.height - gap;
  menu.style.left = left + 'px';
  menu.style.top = Math.max(8, top) + 'px';
}
function toggleRowMenu(event, button){
  event.preventDefault();
  event.stopPropagation();
  var menu = button.nextElementSibling;
  var wasOpen = menu.classList.contains('is-open');
  closeMenus();
  if (!wasOpen) {
    menu.classList.add('is-open');
    button.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(function(){ positionRowMenu(menu, button); });
  }
}
function legacyCopy(text){
  return new Promise(function(resolve, reject){
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try { ta.setSelectionRange(0, ta.value.length); } catch(e) {}
    var ok = false;
    try { ok = document.execCommand('copy'); } catch(e) {}
    document.body.removeChild(ta);
    if (ok) resolve(); else reject(new Error('copy command rejected'));
  });
}
function writeClipboard(text){
  // navigator.clipboard exists only in secure contexts (https or localhost);
  // over plain http it is undefined or its promise rejects. Fall back to the
  // execCommand path, then to showing the text for a manual copy.
  var attempt = (navigator.clipboard && window.isSecureContext)
    ? navigator.clipboard.writeText(text).catch(function(){ return legacyCopy(text); })
    : legacyCopy(text);
  return attempt.catch(function(){
    window.prompt('Copy this text:', text);
  });
}
function copyRowValue(event, button, mode){
  event.preventDefault();
  event.stopPropagation();
  var row = button.closest('tr');
  var value = mode === 'path' ? row.dataset.abs : null;
  var label = mode === 'path' ? 'Copy path' : 'Copy content';
  var done = function(){ button.classList.add('copied'); button.textContent = 'Copied'; setTimeout(function(){ button.textContent = label; button.classList.remove('copied'); }, 1200); };
  var failed = function(){ button.textContent = 'Copy failed'; setTimeout(function(){ button.textContent = label; }, 1200); };
  if (value !== null) { writeClipboard(value).then(done).catch(failed); return; }
  fetch(row.dataset.raw).then(function(response){ if (!response.ok) throw new Error('Unable to read file'); return response.text(); }).then(function(text){ return writeClipboard(text); }).then(done).catch(failed);
}
function renameRow(event, button){
  event.preventDefault();
  event.stopPropagation();
  var row = button.closest('tr');
  var rowPath = row ? row.dataset.path : '';
  var cut = rowPath.lastIndexOf('/');
  var parent = rowPath.slice(0, cut + 1);
  var name = rowPath.slice(cut + 1);
  closeMenus();
  var next = window.prompt('Rename or move ' + name + ' — new name, or a path relative to this folder (sub/name, ../name):', name);
  if (!next || next === name) return;
  fetch(encodeURI(parent) + '?rename=1', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ name: name, newPath: next }) })
    .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, j: j }; }); })
    .then(function(x){ if (x.ok) window.location.reload(); else window.alert(x.j.message || 'Rename failed.'); })
    .catch(function(){ window.alert('Rename failed. Check the connection and try again.'); });
}
function syncGutter(){
  var area = document.getElementById('editor-area');
  var gutter = document.getElementById('editor-gutter');
  if (!area || !gutter) return;
  var count = area.value.split('\\n').length;
  var text = '';
  for (var i = 1; i <= count; i++) text += i + '\\n';
  gutter.textContent = text;
  gutter.scrollTop = area.scrollTop;
}
function startEdit(){
  var view = document.getElementById('content-view');
  var wrap = document.getElementById('editor-wrap');
  var area = document.getElementById('editor-area');
  if (!view || !wrap || !area) return;
  area.value = window.__FM_RAW__ || '';
  if (!area.dataset.gutterBound) {
    area.dataset.gutterBound = '1';
    area.addEventListener('input', syncGutter);
    area.addEventListener('scroll', function(){
      var gutter = document.getElementById('editor-gutter');
      if (gutter) gutter.scrollTop = area.scrollTop;
    });
  }
  view.hidden = true;
  wrap.hidden = false;
  syncGutter();
  area.focus();
}
function cancelEdit(){
  var view = document.getElementById('content-view');
  var wrap = document.getElementById('editor-wrap');
  if (view) view.hidden = false;
  if (wrap) wrap.hidden = true;
}
function saveEdit(btn){
  var area = document.getElementById('editor-area');
  var status = document.getElementById('editor-status');
  if (!area) return;
  if (status) status.textContent = 'Saving…';
  fetch(window.location.pathname + '?save=1', { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: area.value })
    .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, j: j }; }); })
    .then(function(x){
      if (x.ok) { window.location.reload(); }
      else if (status) { status.textContent = x.j.message || 'Save failed.'; }
    })
    .catch(function(){ if (status) status.textContent = 'Save failed. Check the connection and try again.'; });
}
function deleteRow(event, button){
  event.preventDefault();
  event.stopPropagation();
  var row = button.closest('tr');
  var rowPath = row ? row.dataset.path : '';
  var isDir = button.dataset.isdir === '1';
  var cut = rowPath.lastIndexOf('/');
  var parent = rowPath.slice(0, cut + 1);
  var name = rowPath.slice(cut + 1);
  closeMenus();
  var msg = 'Delete ' + name + '?' + (isDir ? ' This folder and everything inside it will be removed.' : '') + ' This cannot be undone.';
  if (!window.confirm(msg)) return;
  fetch(encodeURI(parent) + '?delete=1' + (isDir ? '&recursive=1' : ''), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ name: name }) })
    .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, j: j }; }); })
    .then(function(x){ if (x.ok) window.location.reload(); else window.alert(x.j.message || 'Delete failed.'); })
    .catch(function(){ window.alert('Delete failed. Check the connection and try again.'); });
}
function copyText(event, button, text){
  event.preventDefault();
  event.stopPropagation();
  closeMenus();
  var label = button.querySelector('.lbl');
  var original = label ? label.textContent : button.textContent;
  var set = function(v){ if (label) label.textContent = v; else button.textContent = v; };
  var done = function(){ button.classList.add('copied'); set('Copied'); setTimeout(function(){ set(original); button.classList.remove('copied'); }, 1200); };
  writeClipboard(text).then(done).catch(function(){ set('Copy failed'); });
}
function openPreview(event, link){
  event.preventDefault();
  event.stopPropagation();
  var modal = document.getElementById('preview-modal');
  var frame = document.getElementById('preview-frame');
  if (!modal || !frame) return;
  var url = new URL(link.href, window.location.href);
  url.searchParams.set('embed', '1');
  frame.src = url.toString();
  modal.classList.add('is-open');
  document.body.classList.add('modal-open');
  modal.querySelector('.preview-close').focus();
}
function closePreview(){
  var modal = document.getElementById('preview-modal');
  var frame = document.getElementById('preview-frame');
  if (modal) modal.classList.remove('is-open');
  if (frame) frame.src = 'about:blank';
  document.body.classList.remove('modal-open');
}
function submitUpload(event){
  event.preventDefault();
  sendUpload(event.target, false);
}
function sendUpload(form, overwrite){
  var input = form.querySelector('input[type="file"]');
  var status = document.getElementById('upload-status');
  if (!input || !input.files.length) { if (status) status.textContent = 'Choose a file first.'; return; }
  var progress = document.getElementById('upload-progress');
  var xhr = new XMLHttpRequest();
  if (status) status.textContent = 'Uploading 0%…';
  if (progress) { progress.hidden = false; progress.value = 0; }
  var url = form.action + (overwrite ? (form.action.indexOf('?') >= 0 ? '&' : '?') + 'overwrite=1' : '');
  xhr.open('POST', url, true);
  xhr.upload.addEventListener('progress', function(e){
    if (!e.lengthComputable) { if (status) status.textContent = 'Uploading…'; return; }
    var percent = Math.round((e.loaded / e.total) * 100);
    if (progress) progress.value = percent;
    if (status) status.textContent = 'Uploading ' + percent + '%…';
  });
  xhr.onload = function(){
    var result = {};
    try { result = JSON.parse(xhr.responseText); } catch(e) {}
    if (xhr.status === 409 && result.exists) {
      if (window.confirm((result.message || 'That file already exists.') + ' Overwrite it?')) {
        sendUpload(form, true);
      } else {
        if (status) status.textContent = 'Upload cancelled — the file already exists.';
        if (progress) progress.hidden = true;
      }
      return;
    }
    if (xhr.status >= 200 && xhr.status < 300) {
      if (progress) progress.value = 100;
      if (status) status.textContent = result.message || 'Upload complete.';
      input.value = '';
      setTimeout(function(){ window.location.reload(); }, 900);
    } else {
      if (status) status.textContent = result.message || 'Upload failed.';
    }
  };
  xhr.onerror = function(){ if (status) status.textContent = 'Upload failed. Check the connection and try again.'; };
  xhr.send(new FormData(form));
}
document.addEventListener('click', function(e){
  if (!e.target.closest('.row-actions')) closeMenus();
  if (e.target.classList.contains('preview-backdrop')) closePreview();
});
document.addEventListener('click', function(e){
  if (e.target.closest('.row-menu')) closeMenus();
});
document.addEventListener('keydown', function(e){ if (e.key === 'Escape') closePreview(); });
window.addEventListener('resize', function(){
  var button = document.querySelector('.menu-button[aria-expanded="true"]');
  var menu = button && button.nextElementSibling;
  if (button && menu) positionRowMenu(menu, button);
});
window.addEventListener('scroll', function(){
  var button = document.querySelector('.menu-button[aria-expanded="true"]');
  var menu = button && button.nextElementSibling;
  if (button && menu) positionRowMenu(menu, button);
}, true);
if (window.fmPrefs) {
  window.fmPrefs.sync();
  if (new URLSearchParams(window.location.search).has('upload')) window.fmPrefs.open();
}`;

const BOOKMARKS_SCRIPT = `var fmBookmarks = (function(){
  var KEY = 'fm-bookmarks';
  function load(){
    try { var v = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(v) ? v : []; } catch(e) { return []; }
  }
  function save(list){
    try { localStorage.setItem(KEY, JSON.stringify(list)); } catch(e) {}
  }
  function render(){
    var nav = document.getElementById('bookmarks-nav');
    if (!nav) return;
    nav.querySelectorAll('.bookmark-item').forEach(function(el){ el.remove(); });
    load().forEach(function(b){
      var item = document.createElement('span');
      item.className = 'bookmark-item';
      var a = document.createElement('a');
      a.className = 'bookmark'; a.href = b.href; a.textContent = b.label;
      var x = document.createElement('button');
      x.className = 'bookmark-remove'; x.type = 'button'; x.textContent = '×';
      x.title = 'Remove bookmark'; x.setAttribute('aria-label', 'Remove bookmark ' + b.label);
      x.addEventListener('click', function(){ remove(b.href); });
      item.appendChild(a); item.appendChild(x); nav.appendChild(item);
    });
  }
  function addCurrent(){
    var href = window.location.pathname + window.location.search;
    if (href === '/' || href === '/?hidden=1') return;
    var list = load();
    if (list.some(function(b){ return b.href === href; })) return;
    var parts = window.location.pathname.split('/').filter(Boolean);
    var label = parts.length ? parts[parts.length - 1] : '.';
    list.push({ label: label, href: href });
    save(list); render();
  }
  function remove(href){
    save(load().filter(function(b){ return b.href !== href; }));
    render();
  }
  render();
  return { addCurrent: addCurrent, remove: remove, render: render };
})();`;

const BASE_CSS = `
:root {
  --bg: #f5f4ef; --surface: #ffffff; --surface-2: #ecebe2; --border: #e0ddd0;
  --text: #211f1a; --text-dim: #74705f; --accent: #a8560f; --accent-soft: #f1e2d1;
  --code-bg: #fbfaf6; --shadow: rgba(30,25,15,.06); --code-leading: 1.55;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #17181b; --surface: #1e2024; --surface-2: #26282d; --border: #33353b;
    --text: #eae8e1; --text-dim: #97948a; --accent: #e2892f; --accent-soft: #3a2c1a;
    --code-bg: #1a1b1f; --shadow: rgba(0,0,0,.35);
  }
}
[data-theme="dark"] {
  --bg: #17181b; --surface: #1e2024; --surface-2: #26282d; --border: #33353b;
  --text: #eae8e1; --text-dim: #97948a; --accent: #e2892f; --accent-soft: #3a2c1a;
  --code-bg: #1a1b1f; --shadow: rgba(0,0,0,.35);
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--bg); color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.mono { font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.icon { width: 17px; height: 17px; display: block; flex-shrink: 0; }
.topbar {
  display: flex; align-items: center; justify-content: space-between; gap: 1rem;
  padding: 1rem 1.5rem; border-bottom: 1px solid var(--border); background: var(--surface);
  position: sticky; top: 0; z-index: 5;
}
.prompt {
  font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace;
  font-size: .88rem; color: var(--text-dim); overflow-x: auto; white-space: nowrap;
  flex: 1 1 auto; min-width: 0;
}
.prompt .user { color: var(--accent); }
.prompt a { color: var(--text-dim); }
.prompt a:hover { color: var(--accent); }
.prompt .sep { color: var(--border); margin: 0 .15rem; }
.prompt .cursor {
  display: inline-block; width: .55em; height: 1.05em; background: var(--accent);
  vertical-align: text-bottom; margin-left: .3em; opacity: .85;
}
@media (prefers-reduced-motion: no-preference) {
  .prompt .cursor { animation: blink 1.1s steps(1) infinite; }
}
@keyframes blink { 50% { opacity: 0; } }
.bookmarks { display: flex; gap: .4rem; align-items: center; padding: .6rem 1.5rem; border-bottom: 1px solid var(--border); background: var(--surface); }
.bookmark { font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace; font-size: .78rem; color: var(--text-dim); border: 1px solid var(--border); border-radius: 6px; padding: .15rem .55rem; background: var(--surface-2); }
.bookmark:hover { color: var(--accent); border-color: var(--accent); text-decoration: none; }
.bookmark-item { display: inline-flex; gap: .1rem; align-items: center; }
.bookmark-remove { border: none; background: none; color: var(--text-dim); cursor: pointer; font-size: .85rem; line-height: 1; padding: 0 .25rem; }
.bookmark-remove:hover { color: var(--accent); }
.theme-toggle {
  border: 1px solid var(--border); background: var(--surface-2); color: var(--text);
  width: 2.1rem; height: 2.1rem; border-radius: 8px; display: flex; align-items: center;
  justify-content: center; cursor: pointer; flex-shrink: 0;
}
.theme-toggle:hover { border-color: var(--accent); color: var(--accent); }
.topbar-actions { display: flex; align-items: center; gap: .45rem; flex-shrink: 0; }
[data-font="mono"] body, [data-font="mono"] .name-link { font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace; }
[data-font="serif"] body { font-family: Georgia, "Times New Roman", serif; }
[data-font="serif"] .mono, [data-font="serif"] .code-block { font-family: Georgia, "Times New Roman", serif; }
.prefs-wrap { position: relative; }
.prefs-button { gap: .35rem; width: auto; padding: 0 .7rem; font-size: .78rem; }
.prefs-panel {
  display: none; position: absolute; right: 0; top: calc(100% + .55rem); width: 270px;
  padding: .8rem; border: 1px solid var(--border); border-radius: 10px;
  background: var(--surface); box-shadow: 0 10px 28px rgba(0,0,0,.14); z-index: 20;
  max-height: min(70vh, 460px); overflow-y: auto; overscroll-behavior: contain;
}
.prefs-panel.is-open { display: block; }
.prefs-panel.is-up { top: auto; bottom: calc(100% + .55rem); }
.prefs-title { margin: 0 0 .7rem; font-size: .72rem; font-weight: 700; color: var(--text-dim); text-transform: uppercase; letter-spacing: .06em; }
.pref-row { display: flex; align-items: center; justify-content: space-between; gap: .75rem; min-height: 2rem; font-size: .82rem; }
.pref-row + .pref-row { border-top: 1px solid var(--border); }
.pref-row select { max-width: 125px; border: 1px solid var(--border); border-radius: 6px; padding: .28rem .4rem; background: var(--surface-2); color: var(--text); font: inherit; }
.pref-row input[type="checkbox"] { accent-color: var(--accent); width: 1rem; height: 1rem; }
.pref-note { margin: .65rem 0 0; color: var(--text-dim); font-size: .7rem; line-height: 1.4; }
.upload-section { margin-top: .7rem; padding-top: .7rem; border-top: 1px solid var(--border); }
.upload-section input[type="file"] { width: 100%; font: inherit; font-size: .72rem; color: var(--text-dim); }
.upload-destination { margin: .15rem 0 .45rem; color: var(--accent); font-size: .7rem; overflow-wrap: anywhere; }
.upload-submit { margin-top: .5rem; width: 100%; justify-content: center; }
.upload-progress { display: block; width: 100%; height: .35rem; margin-top: .55rem; accent-color: var(--accent); }
.upload-status { min-height: 1.1rem; margin: .45rem 0 0; color: var(--text-dim); font-size: .7rem; }
body.modal-open { overflow: hidden; }
.preview-modal { display: none; position: fixed; inset: 0; z-index: 50; padding: clamp(.75rem, 4vw, 3rem); }
.preview-modal.is-open { display: flex; align-items: center; justify-content: center; }
.preview-backdrop { position: absolute; inset: 0; background: rgba(12, 13, 15, .58); backdrop-filter: blur(2px); }
.preview-dialog { position: relative; display: flex; flex-direction: column; width: min(1100px, 100%); height: min(86vh, 820px); overflow: hidden; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); box-shadow: 0 24px 70px rgba(0,0,0,.3); }
.preview-dialog-head { display: flex; justify-content: flex-end; padding: .5rem; border-bottom: 1px solid var(--border); background: var(--surface-2); }
.preview-close { border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); width: 2rem; height: 2rem; cursor: pointer; font-size: 1.2rem; line-height: 1; }
.preview-close:hover { color: var(--accent); border-color: var(--accent); }
.preview-frame { width: 100%; height: 100%; border: 0; background: var(--bg); }
.embedded { background: var(--bg); }
.embedded .topbar, .embedded .site-footer, .embedded .preview-modal { display: none; }
.embedded main { max-width: none; padding: 0; }
.icon-moon { display: none; }
[data-theme="dark"] .icon-sun { display: none; }
[data-theme="dark"] .icon-moon { display: block; }
main { max-width: 1000px; margin: 0 auto; padding: 1.5rem; }
.site-footer {
  max-width: 1000px; margin: 0 auto; padding: 1rem 1.5rem 2.5rem; color: var(--text-dim);
  font-size: .78rem;
}
.toolbar { display: flex; gap: .75rem; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; }
.search-box {
  flex: 1; min-width: 180px; display: flex; align-items: center; gap: .5rem;
  border: 1px solid var(--border); background: var(--surface); border-radius: 8px;
  padding: .5rem .75rem; color: var(--text-dim);
}
.search-box input {
  border: none; outline: none; background: transparent; color: var(--text);
  font-size: .88rem; width: 100%; font-family: inherit;
}
.stats { color: var(--text-dim); font-size: .8rem; white-space: nowrap; }
.goto-wrap { margin-bottom: 1rem; }
.goto-form { display: flex; gap: .45rem; align-items: center; }
.goto-input { flex: 1; font: inherit; font-size: .85rem; padding: .45rem .55rem; border: 1px solid var(--border); border-radius: 7px; background: var(--surface); color: var(--text); min-width: 0; }
.goto-input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.goto-error { margin: .35rem 0 0; font-size: .78rem; color: var(--accent); }
table { border-collapse: collapse; width: 100%; background: var(--surface);
        border: 1px solid var(--border); border-radius: 10px; overflow: hidden;
        box-shadow: 0 1px 3px var(--shadow); }
th, td { text-align: left; padding: .55rem .8rem; border-bottom: 1px solid var(--border); font-size: .87rem; }
tbody tr:last-child td { border-bottom: none; }
th { color: var(--text-dim); font-weight: 600; font-size: .72rem; text-transform: uppercase;
     letter-spacing: .03em; background: var(--surface-2); }
th a { color: inherit; display: inline-flex; align-items: center; gap: .25rem; }
th a:hover { color: var(--accent); text-decoration: none; }
.col-icon { width: 1.6rem; }
.col-size, .col-modified { color: var(--text-dim); font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace; font-size: .8rem; white-space: nowrap; }
.col-dl { width: 2.5rem; text-align: center; }
tr:hover td { background: var(--surface-2); }
.row-actions { position: relative; width: 2.2rem; text-align: center; }
.menu-button { border: 0; background: transparent; color: var(--text-dim); border-radius: 6px; width: 2rem; height: 2rem; cursor: pointer; font-size: 1.15rem; line-height: 1; letter-spacing: .08em; }
.menu-button:hover, .menu-button[aria-expanded="true"] { color: var(--accent); background: var(--accent-soft); }
.row-menu { display: none; position: fixed; min-width: 155px; padding: .3rem; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); box-shadow: 0 8px 22px rgba(0,0,0,.16); z-index: 30; }
.row-menu.is-open { display: grid; }
.row-menu a, .row-menu button { border: 0; background: transparent; color: var(--text); padding: .48rem .55rem; border-radius: 5px; text-align: left; font: inherit; font-size: .78rem; cursor: pointer; white-space: nowrap; }
.row-menu a:hover, .row-menu button:hover { background: var(--surface-2); color: var(--accent); text-decoration: none; }
.row-menu button.danger { color: var(--red); }
.editor-wrap textarea { flex: 1; min-width: 0; min-height: 55vh; box-sizing: border-box; background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 0 8px 8px 0; padding: .75rem; font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace; font-size: .85rem; line-height: 1.5; resize: vertical; }
.editor-main { display: flex; align-items: stretch; }
.editor-gutter { margin: 0; padding: .75rem .55rem .75rem .8rem; min-width: 2.6rem; box-sizing: border-box; text-align: right; color: var(--text-dim); background: var(--surface-2); border: 1px solid var(--border); border-right: 0; border-radius: 8px 0 0 8px; font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace; font-size: .85rem; line-height: 1.5; overflow: hidden; user-select: none; }
.editor-actions { display: flex; gap: .5rem; align-items: center; margin-top: .5rem; }
.editor-actions button { border: 1px solid var(--border); background: var(--surface-2); color: var(--text); border-radius: 6px; padding: .45rem .9rem; cursor: pointer; font: inherit; font-size: .85rem; }
.editor-actions button.editor-save { background: var(--accent); border-color: transparent; color: #fff; }
#editor-status { color: var(--text-dim); font-size: .8rem; }
.row-menu button.copied { color: var(--accent); }
.name-link { display: flex; align-items: center; gap: .55rem; color: var(--text); font-weight: 500; }
.name-link:hover { color: var(--accent); text-decoration: none; }
.name-link.dir { font-weight: 600; }
.dl-btn { color: var(--text-dim); display: inline-flex; }
.dl-btn:hover { color: var(--accent); }
.dl-btn .icon { width: 15px; height: 15px; }
.preview-toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 1rem;
  margin-bottom: .9rem; flex-wrap: wrap;
}
.file-meta { display: flex; align-items: center; gap: .55rem; font-weight: 600; }
.file-meta .dim { font-weight: 400; color: var(--text-dim); font-size: .8rem; }
.preview-actions { display: flex; gap: .5rem; }
.btn {
  border: 1px solid var(--border); background: var(--surface); color: var(--text);
  padding: .4rem .75rem; border-radius: 7px; font-size: .82rem; cursor: pointer;
  display: inline-flex; align-items: center; gap: .4rem; font-family: inherit;
}
.btn:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
.btn .icon { width: 14px; height: 14px; }
.code-block {
  background: var(--code-bg); border: 1px solid var(--border); border-radius: 10px;
  padding: 1rem 0; overflow-x: auto; font-size: var(--code-size, .84rem); line-height: var(--code-leading);
  font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace;
}
.code-viewer { overflow: hidden; border-radius: 10px; box-shadow: 0 1px 3px var(--shadow); }
[data-wrap="on"] .code-block .line { white-space: pre-wrap; overflow-wrap: anywhere; }
[data-wrap="off"] .code-block .line { white-space: pre; }
[data-wrap="on"] .editor-wrap textarea { white-space: pre-wrap; overflow-wrap: anywhere; }
[data-wrap="off"] .editor-wrap textarea { white-space: pre; }
.code-block code { counter-reset: line; display: block; }
.code-block .line {
  display: block; counter-increment: line; padding: 0 1.2rem 0 3.6rem; position: relative;
  white-space: pre;
}
.code-block .line::before {
  content: counter(line); position: absolute; left: 0; width: 2.8rem; text-align: right;
  color: var(--text-dim); opacity: .55; user-select: none;
}
.code-block .line:hover { background: var(--surface-2); }
.media-frame {
  display: flex; align-items: center; justify-content: center; background: var(--surface);
  border: 1px solid var(--border); border-radius: 10px; padding: 2rem; min-height: 260px;
}
.media-frame img { max-width: 100%; max-height: 70vh; border-radius: 4px; }
.media-frame video { max-width: 100%; max-height: 70vh; border-radius: 4px; }
.media-frame audio { width: 100%; }
.media-caption { text-align: center; color: var(--text-dim); font-size: .8rem; margin-top: .75rem; }
.markdown-wrap {
  background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
  padding: 2rem; line-height: var(--code-leading);
}
.error-card { text-align: center; padding: 4rem 1rem; }
.error-code { font-size: 3.5rem; font-weight: 700; color: var(--accent); font-family: ui-monospace, monospace; }
.error-title { font-size: 1.1rem; font-weight: 600; margin-top: .25rem; }
.error-message { color: var(--text-dim); margin: .75rem 0 1.5rem; }
@media (max-width: 640px) {
  .col-modified { display: none; }
  .col-size { display: none; }
  .topbar { gap: .5rem; }
  .topbar-actions { gap: .25rem; }
  .prefs-button span:last-child { display: none; }
  main { padding: 1rem; }
  .topbar { padding: .85rem 1rem; }
}
`;

function bookmarksBar() {
  if (!BOOKMARKS.length) return '';
  const links = BOOKMARKS.map((b) => `<a class="bookmark" href="${escapeHtml(b.href)}">${escapeHtml(b.label)}</a>`).join('');
  return `<nav class="bookmarks" id="bookmarks-nav" aria-label="Bookmarks">${links}</nav>`;
}

function breadcrumb(reqPath, showHidden = false) {
  const parts = reqPath.split('/').filter(Boolean);
  const hiddenSuffix = showHidden ? '?hidden=1' : '';
  let acc = '';
  const links = [`<a href="/${hiddenSuffix}">~</a>`];
  for (const part of parts) {
    acc += '/' + encodeURIComponent(part);
    links.push(`<a href="${acc}/${hiddenSuffix}">${escapeHtml(part)}</a>`);
  }
  return `<span class="user">guest@files</span><span class="sep">:</span>${links.join('<span class="sep">/</span>')}<span class="sep">$</span><span class="cursor"></span>`;
}

function pageShell({ title, breadcrumbPath, bodyHtml, extraHead = '', extraScripts = '', isDirectory = false, showHidden = false, embedded = false, showLogout = true }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<script>${THEME_INIT}<\/script>
<script>${PREFS_INIT}<\/script>
<style>${BASE_CSS}</style>
${extraHead}
</head>
<body class="${embedded ? 'embedded' : ''}" data-hidden="${showHidden ? 'true' : 'false'}">
<header class="topbar">
  <div class="prompt">${breadcrumb(breadcrumbPath, showHidden)}</div>
  <div class="topbar-actions">
    <div class="prefs-wrap">
      <button class="theme-toggle prefs-button" id="prefs-button" onclick="fmPrefs.open()" title="Open tools" aria-label="Open tools" aria-expanded="false">
        <span class="more-dots" aria-hidden="true">•••</span><span>Tools</span>
      </button>
      <div class="prefs-panel" id="prefs-panel" role="dialog" aria-label="View preferences">
        <p class="prefs-title">View preferences</p>
        <label class="pref-row pref-range-row" for="pref-font-size"><span>Font Size</span><output id="pref-font-size-value">14px</output></label>
        <input class="pref-range" id="pref-font-size" type="range" min="8" max="16" step="1" value="14" oninput="fmPrefs.set('fontSize', Number(this.value)); document.getElementById('pref-font-size-value').textContent = this.value + 'px'">
        <label class="pref-row" for="pref-spacing"><span>Line Spacing</span><select id="pref-spacing" onchange="fmPrefs.set('spacing', this.value)"><option value="1">Compact — 1.0× (~0 No Spacing)</option><option value="1.25" selected>Comfortable — 1.25× (~5)</option><option value="1.5">Relaxed — 1.5× (~10)</option><option value="1.75">Loose — 1.75× (~15)</option></select></label>
        <label class="pref-row" for="pref-wrap"><span>Word wrap</span><input id="pref-wrap" type="checkbox" onchange="fmPrefs.set('wrap', this.checked)"></label>
        ${isDirectory ? `<label class="pref-row" for="pref-hidden"><span>Show hidden</span><input id="pref-hidden" type="checkbox" onchange="fmPrefs.toggleHidden()"></label>` : ''}
        ${isDirectory ? `<div class="upload-section">
          <div class="pref-row"><strong>Upload to this directory</strong></div>
          <div class="upload-destination mono">${escapeHtml(breadcrumbPath)}</div>
          <form class="upload-form" action="?upload=1" method="post" enctype="multipart/form-data" onsubmit="submitUpload(event)">
            <input type="file" name="file" required>
            <button class="btn upload-submit" type="submit">${ICONS.download} Upload</button>
            <progress class="upload-progress" id="upload-progress" max="100" value="0" hidden></progress>
            <p class="upload-status" id="upload-status" role="status"></p>
          </form>
        </div>` : ''}
        <p class="pref-note">Preferences are saved for this browser.</p>
      </div>
    </div>
    <button class="theme-toggle" id="bookmark-add-button" onclick="fmBookmarks.addCurrent()" title="Bookmark this folder" aria-label="Bookmark this folder">☆</button>
    ${AUTH_TOKEN && showLogout ? `<a class="theme-toggle theme-icon-button" href="/__logout" title="Log out" aria-label="Log out">${ICONS.logout}</a>` : ''}
    <button class="theme-toggle theme-icon-button" onclick="toggleTheme()" title="Toggle theme" aria-label="Toggle color theme">${ICONS.sun}${ICONS.moon}</button>
  </div>
</header>
${bookmarksBar()}
<main>
${bodyHtml}
</main>
<footer class="site-footer">file-manager v${FM_VERSION} - serving <span class="mono">${escapeHtml(ROOT)}</span></footer>
<div class="preview-modal" id="preview-modal" role="dialog" aria-modal="true" aria-label="File preview">
  <div class="preview-backdrop"></div>
  <div class="preview-dialog">
    <div class="preview-dialog-head"><button class="preview-close" onclick="closePreview()" aria-label="Close preview">&times;</button></div>
    <iframe class="preview-frame" id="preview-frame" title="File preview"></iframe>
  </div>
</div>
<script>${THEME_TOGGLE_SCRIPT}<\/script>
<script>${PREFS_SCRIPT}<\/script>
<script>${BOOKMARKS_SCRIPT}<\/script>
${extraScripts}
</body>
</html>`;
}

// ---------- directory listing ----------

function renderDirectory(dirPath, reqPath, query, res) {
  fs.readdir(dirPath, { withFileTypes: true }, (err, entries) => {
    if (err) return sendError(res, 500, 'Error reading directory: ' + err.message);

    const sortField = ['name', 'size', 'modified'].includes(query.get('sort')) ? query.get('sort') : 'name';
    const order = query.get('order') === 'desc' ? 'desc' : 'asc';
    const dir = order === 'desc' ? -1 : 1;

    const items = entries.map((entry) => {
      let stat;
      try {
        stat = fs.statSync(path.join(dirPath, entry.name));
      } catch {
        return null;
      }
      return { entry, stat, isDir: entry.isDirectory() };
    }).filter(Boolean);

    items.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      if (sortField === 'size') return dir * (a.stat.size - b.stat.size);
      if (sortField === 'modified') return dir * (a.stat.mtimeMs - b.stat.mtimeMs);
      return dir * a.entry.name.localeCompare(b.entry.name);
    });

    const showHidden = query.get('hidden') === '1';
    const hiddenSuffix = showHidden ? '?hidden=1' : '';
    const hiddenQuery = showHidden ? '&hidden=1' : '';
    const visibleItems = showHidden
      ? items
      : items.filter((it) => !it.entry.name.startsWith('.'));

    let fileCount = 0, dirCount = 0, totalSize = 0;
    const rows = visibleItems.map(({ entry, stat, isDir }) => {
      if (isDir) dirCount++; else { fileCount++; totalSize += stat.size; }
      const displayName = entry.name + (isDir ? '/' : '');
      const href = encodeURIComponent(entry.name) + (isDir ? '/' : '');
      const linkHref = isDir ? href + hiddenSuffix : href;
      const size = isDir ? '&mdash;' : humanSize(stat.size);
      const mtime = stat.mtime.toISOString().slice(0, 16).replace('T', ' ');
      const rowPath = reqPath + entry.name;
      const category = isDir ? null : fileCategory(path.join(dirPath, entry.name));
      const copyContentBtn = (category === 'code' || category === 'markdown')
        ? `<button onclick="copyRowValue(event, this, 'content')">${ICONS.copy} Copy content</button>`
        : '';
      const menu = `<div class="row-actions">
        <button class="menu-button" onclick="toggleRowMenu(event, this)" aria-label="More actions for ${escapeHtml(entry.name)}" aria-expanded="false">•••</button>
        <div class="row-menu">
          ${isDir
            ? `<a href="${href}?upload=1${hiddenQuery}">Upload</a>
               <a href="${href}?archive=1">Archive</a>
               <a href="${linkHref}">Open</a>
               <button data-isdir="1" onclick="renameRow(event, this)">${ICONS.edit} Rename / Move</button>
               <button class="danger" data-isdir="1" onclick="deleteRow(event, this)">${ICONS.trash} Delete</button>`
            : `${copyContentBtn}
               <button onclick="copyRowValue(event, this, 'path')">${ICONS.copy} Copy path</button>
               <a href="${href}?download=1">${ICONS.download} Download</a>
               <a href="${href}?raw=1" target="_blank" rel="noopener">Raw</a>
               <a href="${href}?preview=1" onclick="openPreview(event, this)">Preview</a>
               <button data-isdir="0" onclick="renameRow(event, this)">${ICONS.edit} Rename / Move</button>
               <button class="danger" data-isdir="0" onclick="deleteRow(event, this)">${ICONS.trash} Delete</button>`}
        </div>
      </div>`;
      return `<tr data-name="${escapeHtml(entry.name.toLowerCase())}" data-path="${escapeHtml(rowPath)}" data-abs="${escapeHtml(path.join(ROOT, rowPath))}" data-raw="${href}?raw=1">` +
             `<td class="col-icon">${fileIcon(entry.name, isDir)}</td>` +
             `<td><a class="name-link${isDir ? ' dir' : ''}" href="${linkHref}"><span>${escapeHtml(displayName)}</span></a></td>` +
             `<td class="col-size">${size}</td><td class="col-modified">${mtime}</td><td class="col-dl">${menu}</td></tr>`;
    }).join('\n');

    const parentRow = reqPath !== '/'
      ? `<tr class="no-filter"><td class="col-icon">${ICONS.folder}</td><td><a class="name-link dir" href="../${hiddenSuffix}"><span>..</span></a></td><td class="col-size">&mdash;</td><td class="col-modified"></td><td class="col-dl"></td></tr>`
      : '';

    function sortLink(field, label) {
      const nextOrder = sortField === field && order === 'asc' ? 'desc' : 'asc';
      const arrow = sortField === field ? (order === 'asc' ? ' ▲' : ' ▼') : '';
      return `<a href="?sort=${field}&order=${nextOrder}&hidden=${showHidden ? '1' : '0'}">${label}${arrow}</a>`;
    }

    const stats = `${dirCount} folder${dirCount === 1 ? '' : 's'} · ${fileCount} file${fileCount === 1 ? '' : 's'}${fileCount ? ' · ' + humanSize(totalSize) : ''}`;

    const body = `
<div class="toolbar">
  <div class="search-box">${ICONS.search}<input type="search" id="filter" placeholder="Filter this folder…" oninput="filterRows()"></div>
  <div class="stats">${stats}</div>
</div>
<div class="goto-wrap">
  <form class="goto-form" onsubmit="submitGoto(event)">
    <input type="text" id="goto-input" class="goto-input" placeholder="/abs/path/file" autocomplete="off" spellcheck="false" aria-label="Go to path">
    <button class="btn" type="submit">Go</button>
  </form>
  <p class="goto-error" id="goto-error" role="alert" hidden></p>
</div>
<table>
<thead><tr><th></th><th>${sortLink('name', 'Name')}</th><th>${sortLink('size', 'Size')}</th><th class="col-modified">${sortLink('modified', 'Modified')}</th><th></th></tr></thead>
<tbody id="rows">
${parentRow}
${rows}
</tbody>
</table>`;

    const extraScripts = `<script>
function filterRows(){
  var q = document.getElementById('filter').value.trim().toLowerCase();
  var rows = document.querySelectorAll('#rows tr:not(.no-filter)');
  rows.forEach(function(r){
    r.style.display = !q || r.getAttribute('data-name').indexOf(q) !== -1 ? '' : 'none';
  });
}
function submitGoto(event){
  event.preventDefault();
  var input = document.getElementById('goto-input');
  var err = document.getElementById('goto-error');
  var v = input.value.trim();
  if (!v) {
    err.textContent = 'Paste an absolute path first, e.g. /home/hatch/workspace';
    err.hidden = false;
    input.focus();
    return;
  }
  err.hidden = true;
  fetch(window.location.pathname + '?resolve=1&path=' + encodeURIComponent(v))
    .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, j: j }; }); })
    .then(function(x){
      if (!x.ok || !x.j || x.j.error) {
        err.textContent = (x.j && x.j.error) || 'Could not open that path.';
        err.hidden = false;
        input.focus();
        return;
      }
      window.location.href = x.j.path;
    })
    .catch(function(){
      err.textContent = 'Could not open that path.';
      err.hidden = false;
    });
}
document.addEventListener('keydown', function(e){
  var t = e.target;
  var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
  if ((e.key === '/' && !typing) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) {
    e.preventDefault();
    var input = document.getElementById('goto-input');
    if (input) { input.focus(); input.select(); }
  }
});
<\/script>`;

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageShell({ title: `Index of ${reqPath}`, breadcrumbPath: reqPath, bodyHtml: body, extraScripts, isDirectory: true, showHidden }));
  });
}

// ---------- markdown preview ----------

function renderMarkdown(filePath, reqPath, res, embedded = false, showHidden = false) {
  fs.readFile(filePath, 'utf8', (err, data) => {
    if (err) return sendError(res, 500, 'Error reading file: ' + err.message);

    const fileName = path.basename(reqPath);
    const rawHref = encodeURIComponent(fileName) + '?raw=1';
    const dlHref = encodeURIComponent(fileName) + '?download=1';
    const standaloneHref = encodeURIComponent(fileName) + '?preview=1';

    const body = `
<div class="preview-toolbar">
  <div class="file-meta">${ICONS.doc}${escapeHtml(fileName)}</div>
  <div class="row-actions preview-menu">
    <button class="menu-button" onclick="toggleRowMenu(event, this)" aria-label="More actions for ${escapeHtml(fileName)}" aria-expanded="false">•••</button>
    <div class="row-menu" data-abs="${escapeHtml(filePath)}">
      <button onclick="copyText(event, this, window.__FM_RAW__ || '')">${ICONS.copy}<span class="lbl">Copy content</span></button>
      <button onclick="copyText(event, this, this.closest('.row-menu').dataset.abs)">${ICONS.copy}<span class="lbl">Copy path</span></button>
      <button onclick="startEdit()">${ICONS.edit}<span class="lbl">Edit</span></button>
      <a href="${rawHref}" target="_blank" rel="noopener">${ICONS.code} Source</a>
      <a href="${dlHref}">${ICONS.download} Download</a>
      <a href="${standaloneHref}" target="_blank" rel="noopener">${ICONS.file} Open standalone</a>
    </div>
  </div>
</div>
<div class="markdown-wrap" id="content-view"><article id="content">Loading&hellip;</article></div>
<div class="editor-wrap" id="editor-wrap" hidden>
  <div class="editor-main">
    <pre class="editor-gutter" id="editor-gutter" aria-hidden="true">1</pre>
    <textarea id="editor-area" spellcheck="false" aria-label="File editor"></textarea>
  </div>
  <div class="editor-actions">
    <button class="editor-save" onclick="saveEdit(this)">Save</button>
    <button onclick="cancelEdit()">Cancel</button>
    <span id="editor-status" role="status"></span>
  </div>
</div>
<script>window.__FM_RAW__ = ${JSON.stringify(data).replace(/</g, '\\u003c')};<\/script>`;

    const extraHead = `<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/github-markdown-css/5.5.1/github-markdown-light.min.css" media="(prefers-color-scheme: light)">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/github-markdown-css/5.5.1/github-markdown-dark.min.css" media="(prefers-color-scheme: dark)">
<style>.markdown-wrap { background: var(--surface); } #content { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif; }</style>`;

    const extraScripts = `<script src="https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.2/marked.min.js"><\/script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.1.5/purify.min.js"><\/script>
<script>
  document.getElementById('content').classList.add('markdown-body');
  function applyMdTheme(){
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    document.getElementById('content').style.colorScheme = dark ? 'dark' : 'light';
  }
  applyMdTheme();
  var origToggle = toggleTheme;
  toggleTheme = function(){ origToggle(); applyMdTheme(); };
  var raw = window.__FM_RAW__ || '';
  var dirty = marked.parse(raw, { gfm: true, breaks: false });
  document.getElementById('content').innerHTML = DOMPurify.sanitize(dirty);
<\/script>`;

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageShell({ title: fileName, breadcrumbPath: reqPath, bodyHtml: body, extraHead, extraScripts, embedded, showHidden }));
  });
}

// ---------- code preview (syntax highlighted, line numbers, copy) ----------

function renderCode(filePath, reqPath, res, langOverride, embedded = false, showHidden = false) {
  fs.readFile(filePath, 'utf8', (err, data) => {
    if (err) return sendError(res, 500, 'Error reading file: ' + err.message);

    const ext = path.extname(filePath).toLowerCase();
    const lang = langOverride || codeLanguage(filePath);
    const fileName = path.basename(reqPath);
    const rawLines = data.split('\n');
    if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop();
    const lineCount = rawLines.length;
    const rawHref = encodeURIComponent(fileName) + '?raw=1';
    const dlHref = encodeURIComponent(fileName) + '?download=1';
    const standaloneHref = encodeURIComponent(fileName) + '?preview=1';

    const body = `
<div class="preview-toolbar">
  <div class="file-meta">${ICONS.code}${escapeHtml(fileName)}<span class="dim">${lineCount} line${lineCount === 1 ? '' : 's'} · ${lang}</span></div>
  <div class="row-actions preview-menu">
    <button class="menu-button" onclick="toggleRowMenu(event, this)" aria-label="More actions for ${escapeHtml(fileName)}" aria-expanded="false">•••</button>
    <div class="row-menu" data-abs="${escapeHtml(filePath)}">
      <button onclick="copyText(event, this, window.__FM_RAW__ || '')">${ICONS.copy}<span class="lbl">Copy content</span></button>
      <button onclick="copyText(event, this, this.closest('.row-menu').dataset.abs)">${ICONS.copy}<span class="lbl">Copy path</span></button>
      <button onclick="startEdit()">${ICONS.edit}<span class="lbl">Edit</span></button>
      <a href="${rawHref}" target="_blank" rel="noopener">${ICONS.code} Raw</a>
      <a href="${dlHref}">${ICONS.download} Download</a>
      <a href="${standaloneHref}" target="_blank" rel="noopener">${ICONS.file} Open standalone</a>
    </div>
  </div>
</div>
    <div class="code-viewer" id="content-view"><pre class="code-block"><code id="code-content" data-lang="${escapeHtml(lang)}"></code></pre></div>
<div class="editor-wrap" id="editor-wrap" hidden>
  <div class="editor-main">
    <pre class="editor-gutter" id="editor-gutter" aria-hidden="true">1</pre>
    <textarea id="editor-area" spellcheck="false" aria-label="File editor"></textarea>
  </div>
  <div class="editor-actions">
    <button class="editor-save" onclick="saveEdit(this)">Save</button>
    <button onclick="cancelEdit()">Cancel</button>
    <span id="editor-status" role="status"></span>
  </div>
</div>
<script>window.__FM_RAW__ = ${JSON.stringify(data).replace(/</g, '\\u003c')};<\/script>`;

    const extraHead = `<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github.min.css" media="(prefers-color-scheme: light)">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css" media="(prefers-color-scheme: dark)">
<style>.hljs { background: transparent !important; padding: 0 !important; }</style>`;

    const extraScripts = `<script src="https://cdn.jsdelivr.net/gh/highlightjs/cdn-release@11.9.0/build/highlight.min.js"><\/script>
<script>
  var raw = window.__FM_RAW__ || '';
  var codeEl = document.getElementById('code-content');
  var lang = codeEl.getAttribute('data-lang');
  function esc(s){ return s.replace(/[&<>]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;'}[c]; }); }
  var highlighted;
  try {
    highlighted = (lang && hljs.getLanguage(lang)) ? hljs.highlight(raw, { language: lang }).value : hljs.highlightAuto(raw).value;
  } catch (e) { highlighted = esc(raw); }
  var lines = highlighted.split('\\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  var html = lines.map(function(line){
    return '<span class="line">' + (line.length ? line : ' ') + '</span>';
  }).join('\\n');
  codeEl.innerHTML = html;
<\/script>`;

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageShell({ title: fileName, breadcrumbPath: reqPath, bodyHtml: body, extraHead, extraScripts, embedded, showHidden }));
  });
}

// ---------- image / audio / video preview ----------

function renderMedia(filePath, reqPath, res, kind, embedded = false, showHidden = false) {
  fs.stat(filePath, (err, stat) => {
    if (err) return sendError(res, 500, 'Error reading file: ' + err.message);

    const fileName = path.basename(reqPath);
    const src = encodeURIComponent(fileName) + '?raw=1';
    const dlHref = encodeURIComponent(fileName) + '?download=1';
    const standaloneHref = encodeURIComponent(fileName) + '?preview=1';
    const icon = kind === 'image' ? ICONS.image : kind === 'video' ? ICONS.video : ICONS.audio;

    let mediaTag;
    if (kind === 'image') mediaTag = `<img id="media" src="${src}" alt="${escapeHtml(fileName)}">`;
    else if (kind === 'video') mediaTag = `<video id="media" src="${src}" controls preload="metadata"></video>`;
    else mediaTag = `<audio id="media" src="${src}" controls preload="metadata"></audio>`;

    const body = `
<div class="preview-toolbar">
  <div class="file-meta">${icon}${escapeHtml(fileName)}<span class="dim">${humanSize(stat.size)}</span></div>
    <div class="row-actions preview-menu">
    <button class="menu-button" onclick="toggleRowMenu(event, this)" aria-label="More actions for ${escapeHtml(fileName)}" aria-expanded="false">•••</button>
    <div class="row-menu" data-abs="${escapeHtml(filePath)}">
      <button onclick="copyText(event, this, this.closest('.row-menu').dataset.abs)">${ICONS.copy}<span class="lbl">Copy path</span></button>
      <a href="${dlHref}">${ICONS.download} Download</a>
      <a href="${standaloneHref}" target="_blank" rel="noopener">${ICONS.file} Open standalone</a>
    </div>
  </div>
</div>
<div class="media-frame">${mediaTag}</div>
<div class="media-caption" id="caption"></div>`;

    const extraScripts = kind === 'image' ? `<script>
  var img = document.getElementById('media');
  img.addEventListener('load', function(){
    document.getElementById('caption').textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' px';
  });
<\/script>` : '';

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageShell({ title: fileName, breadcrumbPath: reqPath, bodyHtml: body, extraScripts, embedded, showHidden }));
  });
}

// ---------- file serving (with Range, caching, conditional requests) ----------

// Streaming SHA-256 of a file, for verifying a transfer before import.
function handleSha256(resolved, res, stat) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(resolved);
  stream.on('error', (err) => sendError(res, 500, 'Error reading file: ' + err.message));
  stream.on('data', (chunk) => hash.update(chunk));
  stream.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ name: path.basename(resolved), size: stat.size, sha256: hash.digest('hex') }));
  });
}

// Go-to-path resolve: takes what the user pasted (absolute, quoted,
// file:// URL, ~, or relative to the current folder) and reports
// whether it is a folder to open or a file to preview. Server-side,
// so the browser client stays dumb and curl can use it too.
function handleResolve(req, res, rawPath, currentDirFs) {
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  let v = String(rawPath || '').trim();
  if (!v) return send(400, { error: 'Paste a path first.' });
  if (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'")) ||
      (v.startsWith('`') && v.endsWith('`')))
  ) {
    v = v.slice(1, -1).trim();
  }
  v = v.replace(/^file:\/\/(localhost)?/i, '');
  if (v === '~') v = os.homedir();
  else if (v.startsWith('~/')) v = os.homedir() + v.slice(1);
  else if (!v.startsWith('/')) v = path.join(currentDirFs, v);
  // Absolute filesystem path -> root-relative for safeResolve.
  // ROOT itself is the prefix when it already ends in '/' (ROOT='/' ->
  // prefix '/', not '//', which no real path starts with).
  const rootPrefix = ROOT.endsWith('/') ? ROOT : ROOT + '/';
  const realPrefix = ROOT_REAL.endsWith('/') ? ROOT_REAL : ROOT_REAL + '/';
  let rel;
  if (v.startsWith('/')) {
    if (v === ROOT || v === ROOT_REAL) rel = '/';
    else if (v.startsWith(rootPrefix)) rel = v.slice(ROOT.length);
    else if (v.startsWith(realPrefix)) rel = v.slice(ROOT_REAL.length);
    else return send(403, { error: 'That path is outside the served directory.' });
  } else {
    rel = v;
  }
  const resolved = safeResolve(rel);
  if (!resolved || !isWithinRoot(resolved)) return send(403, { error: 'That path is outside the served directory.' });
  fs.stat(resolved, (err, stat) => {
    if (err) return send(404, { error: 'No file or folder found at ' + v });
    let urlPath = resolved.slice(ROOT.length) || '/';
    if (!urlPath.startsWith('/')) urlPath = '/' + urlPath;
    if (stat.isDirectory()) {
      return send(200, { kind: 'dir', path: urlPath.endsWith('/') ? urlPath : urlPath + '/', name: path.basename(resolved) || '/', size: stat.size });
    }
    return send(200, { kind: 'file', path: urlPath, name: path.basename(resolved), size: stat.size });
  });
}

function serveFile(resolved, req, res, stat, opts) {
  opts = opts || {};
  const fileName = path.basename(resolved);
  const category = fileCategory(resolved);
  const rawText = opts.forceRaw && (category === 'code' || category === 'markdown');
  const lastModified = stat.mtime.toUTCString();
  const etag = `"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`;

  const headers = {
    'Last-Modified': lastModified,
    'ETag': etag,
    'Accept-Ranges': 'bytes',
  };
  if (opts.forceDownload) {
    headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Disposition'] = `attachment; filename="${fileName}"`;
  } else if (rawText) {
    // Raw is an in-browser text view, never a download and never a renderer.
    headers['Content-Type'] = 'text/plain; charset=utf-8';
    headers['Content-Disposition'] = 'inline';
  } else {
    headers['Content-Type'] = mimeType(resolved);
  }

  // Conditional requests: honor If-None-Match / If-Modified-Since with 304.
  const ifNoneMatch = req.headers['if-none-match'];
  const ifModifiedSince = req.headers['if-modified-since'];
  const notModified = (ifNoneMatch && ifNoneMatch === etag) ||
    (!ifNoneMatch && ifModifiedSince && new Date(ifModifiedSince) >= stat.mtime);
  if (notModified) {
    res.writeHead(304, headers);
    return res.end();
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
    if (m && (m[1] || m[2])) {
      let start, end;
      if (m[1]) {
        start = parseInt(m[1], 10);
        end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
      } else {
        // Suffix range (bytes=-N): the last N bytes of the file.
        start = Math.max(0, stat.size - parseInt(m[2], 10));
        end = stat.size - 1;
      }
      if (!isNaN(start) && !isNaN(end) && start <= end && start < stat.size) {
        headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
        headers['Content-Length'] = end - start + 1;
        res.writeHead(206, headers);
        const stream = fs.createReadStream(resolved, { start, end });
        stream.on('error', () => res.end());
        stream.pipe(res);
        return;
      }
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
  }

  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  const stream = fs.createReadStream(resolved);
  stream.on('error', () => res.end());
  stream.pipe(res);
}

// Upload cap in bytes. FILE_UPLOAD_LIMIT unset, blank, or 0 = no limit.
const MAX_UPLOAD_BYTES = (() => {
  const raw = Number(process.env.FILE_UPLOAD_LIMIT);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
})();

function uploadRejected(res, code, message) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  return res.end(JSON.stringify({ message }));
}

// Streams the file part straight to a temp file, then renames it into place, so
// an unlimited upload never has to fit in memory.
function handleUpload(req, res, directoryPath, reqPath, overwrite = false) {
  const contentLength = Number(req.headers['content-length'] || 0);
  const tooLarge = () => uploadRejected(res, 413, `File is too large (maximum ${humanSize(MAX_UPLOAD_BYTES)}).`);
  if (MAX_UPLOAD_BYTES && contentLength > MAX_UPLOAD_BYTES) return tooLarge();

  const boundaryMatch = /boundary="?([^";]+)"?/i.exec(req.headers['content-type'] || '');
  if (!boundaryMatch) return uploadRejected(res, 400, 'Choose a valid file to upload.');
  const terminator = Buffer.from(`\r\n--${boundaryMatch[1]}`);
  const partStartMark = Buffer.from(`--${boundaryMatch[1]}`);

  let held = Buffer.alloc(0);      // bytes not yet written out (may still hold the terminator)
  let searching = true;            // still looking for the file part's headers
  let out = null, tempPath = null, target = null, fileName = null;
  let received = 0, settled = false;

  const fail = (code, message) => {
    if (settled) return;
    settled = true;
    if (out) out.destroy();
    if (tempPath) fs.unlink(tempPath, () => {});
    // Answer first, then drop the rest of the body — destroying straight away
    // would reset the connection before the client could read the message.
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
    res.end(JSON.stringify({ message }), () => req.destroy());
  };

  const finish = () => {
    if (settled) return;
    settled = true;
    out.end(() => {
      fs.rename(tempPath, target, (err) => {
        if (err) {
          fs.unlink(tempPath, () => {});
          return uploadRejected(res, 500, `Upload failed: ${err.message}`);
        }
        // Hardening (2026-12-08): a rename can leave a stale negative
        // dentry for the target name, so the file exists on disk but
        // its name briefly does not resolve (readdir shows it, lookup
        // returns ENOENT — observed on xbotz 2026-12-08). Verify the
        // name resolves before answering 200, so a phantom upload is
        // never reported as success; retry briefly, then fail loudly
        // instead of confusing the client.
        let attempts = 0;
        const confirm = () => {
          fs.stat(target, (statErr) => {
            if (!statErr) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              return res.end(JSON.stringify({ message: `Uploaded ${fileName} to ${reqPath}` }));
            }
            if (++attempts < 3) return setTimeout(confirm, 100);
            return uploadRejected(res, 500, `Uploaded ${fileName} but its name is not yet visible (transient filesystem delay) — please retry in a minute.`);
          });
        };
        confirm();
      });
    });
  };

  req.on('error', () => fail(400, 'Upload failed.'));
  req.on('aborted', () => fail(400, 'Upload failed.'));
  req.on('end', () => fail(400, 'Upload ended before the file was complete.'));

  req.on('data', (chunk) => {
    if (settled) return;
    received += chunk.length;
    if (MAX_UPLOAD_BYTES && received > MAX_UPLOAD_BYTES) return fail(413, `File is too large (maximum ${humanSize(MAX_UPLOAD_BYTES)}).`);

    let buf = held.length ? Buffer.concat([held, chunk]) : chunk;
    held = Buffer.alloc(0);

    if (searching) {
      const partStart = buf.indexOf(partStartMark);
      if (partStart < 0) return;
      const headerEnd = buf.indexOf(Buffer.from('\r\n\r\n'), partStart);
      if (headerEnd < 0) { held = buf; return; }
      const headers = buf.slice(partStart, headerEnd).toString('utf8');
      const disposition = /content-disposition:[^\r\n]*filename="([^"]*)"/i.exec(headers);
      fileName = disposition && path.basename(disposition[1]);
      if (!fileName || fileName === '.' || fileName === '..') return fail(400, 'Choose a valid file to upload.');
      target = path.join(directoryPath, fileName);
      if (!isWithinRoot(target)) return fail(403, 'That upload path is not allowed.');
      if (!overwrite && fs.existsSync(target)) {
        // Nothing written yet: let the client ask the user, then resend
        // with ?overwrite=1 if they confirm.
        settled = true;
        res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
        return res.end(JSON.stringify({ message: `${fileName} already exists in ${reqPath}`, exists: true }), () => req.destroy());
      }
      tempPath = path.join(directoryPath, `.${fileName}.${process.pid}.part`);
      out = fs.createWriteStream(tempPath);
      out.on('error', (err) => fail(500, `Upload failed: ${err.message}`));
      searching = false;
      buf = buf.slice(headerEnd + 4);
    }

    const end = buf.indexOf(terminator);
    if (end >= 0) {
      if (end > 0) out.write(buf.slice(0, end));
      return finish();
    }

    const keep = terminator.length + 2;
    if (buf.length <= keep) {
      held = buf;
      return;
    }
    if (!out.write(buf.slice(0, buf.length - keep))) {
      req.pause();
      out.once('drain', () => req.resume());
    }
    held = buf.slice(buf.length - keep);
  });
}

function handleDelete(req, res, directoryPath, reqPath, recursive) {
  const fail = (code, message) => {
    if (res.writableEnded) return;
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ message }));
  };
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > 64 * 1024) { fail(413, 'Request too large.'); req.destroy(); return; }
    chunks.push(chunk);
  });
  req.on('error', () => fail(400, 'Delete failed.'));
  req.on('end', () => {
    let name = '';
    try { name = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('name') || ''; } catch {}
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
      return fail(400, 'That name is not allowed.');
    }
    const target = path.join(directoryPath, name);
    if (!isWithinRoot(target)) return fail(403, 'That path is not allowed.');
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch {
      return fail(404, 'That file or folder no longer exists.');
    }
    try {
      if (stat.isDirectory()) {
        if (recursive) {
          fs.rmSync(target, { recursive: true });
        } else {
          try {
            fs.rmdirSync(target);
          } catch {
            return fail(400, 'Folder is not empty. Confirm a recursive delete to remove it with its contents.');
          }
        }
      } else {
        // Files and symlinks — unlink removes the link itself, never its target.
        fs.unlinkSync(target);
      }
    } catch {
      return fail(500, 'Delete failed on the server.');
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ message: `Deleted ${name} from ${reqPath}` }));
  });
}

function readFormBody(req, res, done) {
  const fail = (code, message) => {
    if (res.writableEnded) return;
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ message }));
  };
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > 64 * 1024) { fail(413, 'Request too large.'); req.destroy(); return; }
    chunks.push(chunk);
  });
  req.on('error', () => fail(400, 'Request failed.'));
  req.on('end', () => {
    let params;
    try {
      params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return fail(400, 'Request failed.');
    }
    done(params, fail);
  });
}

function handleRename(req, res, directoryPath, reqPath) {
  readFormBody(req, res, (params, fail) => {
    const name = params.get('name') || '';
    const newPath = (params.get('newPath') || '').trim();
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
      return fail(400, 'That name is not allowed.');
    }
    if (!newPath || newPath.includes('\0')) return fail(400, 'That destination is not allowed.');
    if (path.isAbsolute(newPath)) return fail(400, 'Use a path relative to this folder, not an absolute path.');
    const source = path.join(directoryPath, name);
    const target = path.resolve(directoryPath, newPath);
    if (target === source) return fail(400, 'That is the same name and location.');
    // Lexical containment first: isWithinRoot() passes non-existent paths,
    // and a rename destination usually does not exist yet.
    const relTarget = path.relative(ROOT, target);
    if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) return fail(403, 'That destination is outside the served directory.');
    if (!isWithinRoot(target)) return fail(403, 'That destination is outside the served directory.');
    try {
      fs.lstatSync(source);
    } catch {
      return fail(404, 'That file or folder no longer exists.');
    }
    let parentStat;
    try {
      parentStat = fs.statSync(path.dirname(target));
    } catch {
      return fail(400, 'The destination folder does not exist.');
    }
    if (!parentStat.isDirectory()) return fail(400, 'The destination folder does not exist.');
    if (fs.existsSync(target)) return fail(400, 'A file or folder already exists at the destination.');
    try {
      fs.renameSync(source, target);
    } catch (err) {
      if (err && err.code === 'EXDEV') return fail(400, 'Cannot move across filesystems.');
      return fail(500, 'Rename failed on the server.');
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ message: `Moved ${name} to ${newPath}` }));
  });
}

function handleSave(req, res, filePath) {
  const fail = (code, message) => {
    if (res.writableEnded) return;
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ message }));
  };
  const category = fileCategory(filePath);
  if (category !== 'code' && category !== 'markdown') {
    return fail(400, 'Only text files can be edited here.');
  }
  const limit = MAX_UPLOAD_BYTES > 0 ? MAX_UPLOAD_BYTES : 25 * 1024 * 1024;
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > limit) { fail(413, 'That file is too large to edit here.'); req.destroy(); return; }
    chunks.push(chunk);
  });
  req.on('error', () => fail(400, 'Save failed.'));
  req.on('end', () => {
    let mode = 0o644;
    try { mode = fs.statSync(filePath).mode; } catch {}
    const tmp = filePath + '.fm-tmp-' + process.pid;
    try {
      fs.writeFileSync(tmp, Buffer.concat(chunks));
      fs.chmodSync(tmp, mode);
      fs.renameSync(tmp, filePath);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      return fail(500, 'Save failed on the server.');
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ message: `Saved ${path.basename(filePath)}` }));
  });
}

function archiveDirectory(directoryPath, res) {
  const archiveName = `${path.basename(directoryPath) || 'files'}.tar.gz`;
  const parent = path.dirname(directoryPath);
  const child = spawn('tar', ['-czf', '-', '-C', parent, path.basename(directoryPath)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  res.writeHead(200, {
    'Content-Type': 'application/gzip',
    'Content-Disposition': `attachment; filename="${archiveName.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
  });
  child.stdout.pipe(res);
  child.stderr.on('data', () => {});
  child.on('error', () => {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end();
  });
  child.on('close', (code) => {
    if (code !== 0 && !res.writableEnded) res.end();
  });
}

// ---------- server ----------

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://localhost:${PORT}`);
  const reqPath = decodeURIComponent(reqUrl.pathname);

  if (AUTH_TOKEN) {
    if (req.method === 'POST' && reqPath === '/__login') return handleLogin(req, res);
    if (reqPath === '/__logout') {
      res.writeHead(302, {
        'Set-Cookie': `${AUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`,
        Location: '/__login',
      });
      return res.end();
    }
    if (!isAuthed(req)) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(loginPage());
    }
  }
  // ?download=1 is canonical; ?dl=1 stays as a deprecated alias.
  const forceDownload = reqUrl.searchParams.has('download') || reqUrl.searchParams.has('dl');
  const forceRaw = reqUrl.searchParams.has('raw');
  const forcePreview = reqUrl.searchParams.has('preview');
  const embedded = reqUrl.searchParams.has('embed');
  const showHidden = reqUrl.searchParams.get('hidden') === '1';

  const resolved = safeResolve(reqPath);
  if (!resolved) return sendError(res, 403, 'That path is outside the served directory.');

  fs.stat(resolved, (err, stat) => {
    if (err) return sendError(res, 404, `No file or folder found at ${reqPath}`);
    if (!isWithinRoot(resolved)) return sendError(res, 403, 'That path is outside the served directory.');

    if (stat.isDirectory()) {
      if (!reqPath.endsWith('/')) {
        res.writeHead(302, { Location: reqPath + '/' + reqUrl.search });
        res.end();
        return;
      }
      if (req.method === 'GET' && reqUrl.searchParams.has('resolve')) {
        return handleResolve(req, res, reqUrl.searchParams.get('path'), resolved);
      }
      if (req.method === 'POST' && reqUrl.searchParams.has('upload')) {
        return handleUpload(req, res, resolved, reqPath, reqUrl.searchParams.has('overwrite'));
      }
      if (req.method === 'POST' && reqUrl.searchParams.has('delete')) {
        return handleDelete(req, res, resolved, reqPath, reqUrl.searchParams.has('recursive'));
      }
      if (req.method === 'POST' && reqUrl.searchParams.has('rename')) {
        return handleRename(req, res, resolved, reqPath);
      }
      if (req.method === 'GET' && reqUrl.searchParams.has('archive')) {
        return archiveDirectory(resolved, res);
      }
      renderDirectory(resolved, reqPath, reqUrl.searchParams, res);
      return;
    }

    if (req.method === 'GET' && reqUrl.searchParams.has('sha256')) {
      return handleSha256(resolved, res, stat);
    }

    if (req.method === 'POST' && reqUrl.searchParams.has('save')) {
      return handleSave(req, res, resolved);
    }

    if (forcePreview && !forceDownload) {
      const category = fileCategory(resolved);
      if (category === 'markdown') return renderMarkdown(resolved, reqPath, res, embedded, showHidden);
      return renderCode(resolved, reqPath, res, category === 'code' ? undefined : 'plaintext', embedded, showHidden);
    }

    if (!forceDownload && !forceRaw) {
      const category = fileCategory(resolved);
      if (category === 'markdown') return renderMarkdown(resolved, reqPath, res, embedded, showHidden);
      if (category === 'code') return renderCode(resolved, reqPath, res, undefined, embedded, showHidden);
      if (category === 'image') return renderMedia(resolved, reqPath, res, 'image', embedded, showHidden);
      if (category === 'video') return renderMedia(resolved, reqPath, res, 'video', embedded, showHidden);
      if (category === 'audio') return renderMedia(resolved, reqPath, res, 'audio', embedded, showHidden);
    }

    return serveFile(resolved, req, res, stat, { forceDownload, forceRaw });
  });
});

server.listen(PORT, () => {
  console.log(`file-manager ${FM_VERSION}`);
  console.log(`Serving  ${ROOT}`);
  console.log(`URL      http://localhost:${PORT}`);
  console.log(`Uploads  ${MAX_UPLOAD_BYTES ? `max ${humanSize(MAX_UPLOAD_BYTES)} (FILE_UPLOAD_LIMIT=${MAX_UPLOAD_BYTES})` : 'no limit (FILE_UPLOAD_LIMIT=0)'}`);
  console.log(`Auth     ${AUTH_TOKEN ? 'password required (AUTH_PWD set)' : 'open (AUTH_PWD unset)'}`);
});
