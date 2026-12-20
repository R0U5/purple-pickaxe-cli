#!/usr/bin/env node
// Purple Pickaxe CLI - Twitch/Kick Drop Miner (API-only, no browser)
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
let WebSocket; try { WebSocket = require('ws'); } catch { WebSocket = null; }

const VERSION = '1.12.0';
const TWITCH_GQL = 'https://gql.twitch.tv/gql';
const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const CLAIM_DROP_HASH = 'a455deea71bdc9015b78eb49f4acfbce8baa7ccbedd28e549bb025bd0f751930';
const INVENTORY_HASH = 'd86775d0ef16a63a33ad52e80eaff963b2d5b72fada7c991504a57496e1d8e4b';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TWITCH_ORIGIN = 'https://www.twitch.tv';
const BROWSER_HEADERS = {
  'User-Agent': USER_AGENT,
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Origin': TWITCH_ORIGIN,
  'Referer': TWITCH_ORIGIN + '/',
};

// ---------------------------------------------------------------------------
// Kick constants (one place so protocol drift is a one-line fix)
// ---------------------------------------------------------------------------
const KICK = {
  CLIENT_TOKEN: 'e1393935a959b4020a4491574f6490129f678acdaa92760471263db43487f823',
  SITE: 'https://kick.com',
  WEB: 'https://web.kick.com/api/v1',
  API_V1: 'https://kick.com/api/v1',
  API_V2: 'https://kick.com/api/v2',
  WS_VIEWER: 'https://websockets.kick.com/viewer/v1',
  WS_WSS: 'wss://websockets.kick.com/viewer/v1/connect',
  // TV_LINK/TV_AUTH removed — Kick deprecated /tv/login device flow.
  // Login now uses cookie scrape (like Twitch --login).
  LOGIN_URL: 'https://kick.com/login',
  SETTINGS: 'https://kick.com/api/internal/settings/global',
  UA: USER_AGENT,
  // watch protocol
  HANDSHAKE_MS: 15000,
  PING_MS: 30000,
  WATCH_EVENT_DEFAULT_MS: 120000,
  WATCH_EVENT_MIN_MS: 30000,
  WATCH_EVENT_MAX_MS: 300000,
  SETTINGS_CACHE_MS: 10 * 60000,
  TARGET_REFRESH_MS: 60000,
  PROGRESS_POLL_MS: 60000,
  CLAIM_COOLDOWN_MS: 10 * 60000,
  RECONNECT_MIN_MS: 5000,
  RECONNECT_MAX_MS: 120000,
  RECONNECT_STABLE_MS: 60000,
  TOKEN_FILE: null, // set after DATA_DIR
};

function kickBaseHeaders() {
  return {
    'User-Agent': KICK.UA,
    'Accept': 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': KICK.SITE + '/',
    'Origin': KICK.SITE,
  };
}

// Bearer-eligible by parsed host+path (never substring). See research §4.
function kickBearerEligible(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'wss:') return false;
  const host = u.hostname.toLowerCase();
  const p = u.pathname;
  if (host === 'web.kick.com' || host === 'websockets.kick.com') return true;
  if (host === 'kick.com' && (p === '/api/v1/user' || p === '/api/v1/user/livestreams')) return true;
  return false;
}

function kickHeaders(urlStr, { auth = false, clientToken = true } = {}) {
  const h = kickBaseHeaders();
  if (clientToken) h['X-Client-Token'] = KICK.CLIENT_TOKEN;
  if (auth && kickToken && kickBearerEligible(urlStr)) {
    // The session_token copied from DevTools cookies is URL-encoded (e.g. %3D).
    // Kick expects the DECODED value in the Bearer header — raw returns 200 {}
    // on /api/v1/user (no identity) even though it's the same token.
    let tok = String(kickToken).trim();
    try { tok = decodeURIComponent(tok); } catch {}
    h['Authorization'] = `Bearer ${tok}`;
  }
  return h;
}

// Back-compat aliases for untouched code paths (kept minimal)
const KICK_WEB = KICK.WEB;
const KICK_SITE = KICK.SITE;
const KICK_HEADERS = kickBaseHeaders();
// Twitch only credits ONE drop session at a time, so watching more than one
// channel cannot speed anything up (verified: a second channel's campaign did
// not advance while the first was earning).
const MAX_WATCH_SLOTS = 1;
const POLL_MS = 20000;
const CLAIM_RETRY_MS = 90000;
const REPROMPT_MS = 15 * 60000;
const BATCH_SIZE = 15; // Twitch GQL caps root field aliases at 15 per request
const MAX_CANDIDATES = 90;
const PLAYBACK_HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
const CURRENT_DROP_HASH = '4d06b702d25d652afb9ef835d2a550031f1cf762b193523a92166f40ea3d142b';
const WATCH_INTERVAL_MS = 20000;

const DATA_DIR = process.env.PURPLE_PICKAXE_DATA_DIR
  ? path.resolve(process.env.PURPLE_PICKAXE_DATA_DIR)
  : path.join(__dirname, '.purple-pickaxe');
const TOKEN_FILE = path.join(DATA_DIR, 'token'); // Twitch
const KICK_TOKEN_FILE = path.join(DATA_DIR, 'token-kick');
const PID_FILE = path.join(DATA_DIR, 'cli.pid');
const DEVICE_FILE = path.join(DATA_DIR, 'device-id');
const BROWSER_PORT_FILE = path.join(DATA_DIR, 'browser-port');
const BROWSER_PORT = 9845;
const CHROME_PROFILE = path.join(DATA_DIR, 'browser-profile');
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  path.join(process.env.LOCALAPPDATA || '', 'agent-browser', 'browsers'),
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const CLAIM_LOG = path.join(DATA_DIR, 'claims.log');
const clientId_fp = { deviceId: null, sessionId: null, clientVersion: null };

const args = process.argv.slice(2);
const argValue = (n) => {
  const eq = args.find(a => a.startsWith(n + '='));
  if (eq) return eq.slice(n.length + 1);
  const i = args.indexOf(n);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
};
const hasFlag = (n) => args.includes(n);

const debug = hasFlag('--debug') || hasFlag('--verbose');
const oneshot = hasFlag('--oneshot');
const viewOnly = hasFlag('--view-only');
const quiet = hasFlag('--quiet');
const jsonOut = hasFlag('--json');
const showVersion = hasFlag('--version') || hasFlag('-v');
const showHelp = hasFlag('--help') || hasFlag('-h');
const autoMode = hasFlag('--auto');
const kickLoginMode = hasFlag('--kick-login');
const catalogMode = hasFlag('--catalog');
const gameArg = argValue('--game') || argValue('-g') || null;
const gameMode = !!gameArg;
let channelList = argValue('--channels') || argValue('--channel') || argValue('-c') || null;
if (gameMode) channelList = null;

const wantTwitch = hasFlag('--twitch');
const wantKick = hasFlag('--kick') || hasFlag('--kick-login');
const serviceFlagsExplicit = wantTwitch || wantKick;
const services = (wantTwitch || wantKick)
  ? [...(wantTwitch ? ['twitch'] : []), ...(wantKick ? ['kick'] : [])]
  : ['twitch']; // backward compat default
const dualMode = services.length > 1;

if (showVersion) { console.log(`purple-pickaxe-cli ${VERSION}`); process.exit(0); }
if ((hasFlag('--game') || hasFlag('-g')) && !gameArg) {
  console.error('--game needs a game name (example: --game rust)');
  process.exit(1);
}

const isTTY = !!process.stdout.isTTY;
const noColor = !!process.env.NO_COLOR;
const useColor = isTTY && !noColor;

if (process.platform === 'win32' && process.stdout.isTTY) {
  try { require('node:child_process').execSync('chcp 65001', { stdio: 'ignore' }); } catch {}
}

if (showHelp) {
  console.log(`purple-pickaxe ${VERSION}

USAGE
  node index.js [options]

  node index.js --login               one-time Twitch browser login
  node index.js                       auto-discover and watch (default: Twitch)
  node index.js --twitch -c oilrats   specific Twitch channel
  node index.js --game rust           collect every drop for a game (Twitch)
  node index.js --kick --game rust    collect drops for a game on Kick
  node index.js --kick --kick-login   link Kick account (cookie scrape, headless)
  node index.js --twitch --kick --game rust   mine both services
  node index.js --oneshot --json      one pass, machine-readable

SERVICE FLAGS
  --twitch            mine Twitch (default when no service flag is given)
  --kick              mine Kick
  --twitch --kick     mine both services concurrently (split dashboard)

OPTIONS
  --game, -g <name>   mine a whole game: index campaigns, watch the best
                      eligible live channel, switch as drops/streams change.
  -c, --channel <n>   specific channel/login (Twitch). Comma-separated ok.
  --oneshot           run a single scan/pick/claim pass and print the dashboard.
  --catalog           print the collected-vs-missing reward catalog and exit (Twitch).
  --json              machine-readable output (includes per-item "service").
  --token <t>         save a Twitch auth-token cookie value.
  --kick-login        Kick cookie-scrape login (opens Chrome) and save token.
  --kick-token <t>    save a Kick session token (Bearer) for progress/claim.
  --login             one-time Twitch browser login.
  --debug             verbose internals.`);
  process.exit(0);
}

const paint = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : `${s}`);
const makeTheme = (accentCode) => ({
  accent: (s) => paint(accentCode, s),
  bold: (s) => paint('1', s),
  dim: (s) => paint('90', s),
  green: (s) => paint('32', s),
  yellow: (s) => paint('33', s),
  red: (s) => paint('31', s),
});
const TWITCH_THEME = makeTheme('95'); // purple/magenta
const KICK_THEME = makeTheme('92');   // slime green (bright green)
// C = neutral palette. Service accents live ONLY on the service badges and
// their progress bars (Twitch purple via TWITCH_THEME.accent, Kick green via
// KICK_THEME.accent) — everything else stays normal (default / dim / bold).
const C = {
  bold: (s) => paint('1', s),
  dim: (s) => paint('90', s),
  green: (s) => paint('32', s),
  yellow: (s) => paint('33', s),
  red: (s) => paint('31', s),
  accent: (s) => paint('0', s),   // neutral (was Twitch purple)
  cyan: (s) => paint('0', s),     // neutral
  magenta: (s) => paint('0', s),  // neutral
};
const THEME = { twitch: TWITCH_THEME, kick: KICK_THEME };
const SERVICE_LABEL = { twitch: 'TWITCH', kick: 'KICK' };
const themeFor = (svc) => THEME[svc] || TWITCH_THEME;

const GLYPH = { check: '✔', cross: '✖', arrow: '→', dot: '•', ready: '◆', live: '●', offline: '○', spin: ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'] };

let token = null;
let userId = null;
let accountLogin = null;
const eventsLog = [];
let inventory = new Map();
const watch = new Map();
const gains = new Map();
const claimBackoff = new Map();
const claimPrompted = new Map();
let pendingClaim = false;
let spinIdx = 0;
let statusLine = 'starting…';
let campaignError = null;
let wantsReselect = false;
const startedAt = Date.now();

// --- Kick state (separate, so both services can run concurrently) ---
let kickToken = null;
let kickAccount = null;
const kickEventsLog = [];
let kickCampaigns = new Map(); // id -> normalized campaign
const kickWatch = new Map();   // login -> {login, live, gameName, channelId, ...}
const kickGains = new Map();   // rewardId -> minutes gained this session
let kickStatusLine = 'starting...';
let kickCampaignError = null;
let kickLastPick = null;
let kickSettingsCache = { intervalMs: KICK.WATCH_EVENT_DEFAULT_MS, at: 0 };
let kickLastProgressAt = 0;

function kickLogEvent(msg) {
  kickEventsLog.push({ ts: Date.now(), msg });
  if (kickEventsLog.length > 60) kickEventsLog.shift();
  if (jsonOut) console.error('[kick] ' + new Date().toLocaleTimeString() + '  ' + msg.replace(/\x1b\[[0-9;]*m/g, ''));
  else if (quiet) console.log('[kick] ' + new Date().toLocaleTimeString() + '  ' + msg.replace(/\x1b\[[0-9;]*m/g, ''));
}

function kickDebug(label, data) {
  if (!debug) return;
  try {
    const body = typeof data === 'string' ? data : JSON.stringify(data);
    console.error(C.dim('[kick][debug] ' + label + ': ' + String(body).slice(0, 1200)));
  } catch {}
}
function kickSleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function kickErrMsg(r) {
  if (!r) return 'no response';
  if (r.__network_error) return r.__network_error;
  if (r.__unauthorized) return 'auth ' + (r.status || 401);
  if (r.__rate_limited) return 'rate limited (429)';
  if (r.__bad) return ('bad response ' + (r.status || '')).trim();
  return 'unknown error';
}

async function kickApi(url, { auth = false, timeout = 20000, method = 'GET', body = null, clientToken = true, noStore = false } = {}) {
  const headers = kickHeaders(url, { auth, clientToken });
  const opts = { method, headers, signal: AbortSignal.timeout(timeout) };
  if (noStore) opts.cache = 'no-store';
  if (body != null) {
    opts.body = typeof body === 'string' ? body : JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  let res;
  try { res = await fetch(url, opts); }
  catch (e) { return { __network_error: String(e.message || e) }; }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (res.status === 401 || res.status === 403) return { __unauthorized: true, status: res.status, body: json || text.slice(0, 300) };
  if (res.status === 404) return { __notfound: true, status: res.status, body: json || text.slice(0, 300) };
  if (res.status === 429) return { __rate_limited: true, status: 429, body: json || text.slice(0, 300) };
  if (!res.ok) return { __bad: true, status: res.status, body: json || text.slice(0, 500) };
  if (json != null) { kickDebug(method + ' ' + url, json); return json; }
  return { __bad: true, status: res.status, text: text.slice(0, 400) };
}

// --- auth / login ----------------------------------------------------------
function saveKickToken(t) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(KICK_TOKEN_FILE, String(t).trim(), 'utf8'); }
const loadKickToken = () => { try { return fs.readFileSync(KICK_TOKEN_FILE, 'utf8').trim() || null; } catch { return null; } };

async function kickVerifyAuth(tok) {
  const prev = kickToken;
  if (tok) kickToken = tok;
  const r = await kickApi(KICK.API_V1 + '/user', { auth: true, timeout: 15000, clientToken: true });
  if (r?.__unauthorized) { if (tok) kickToken = prev; return { ok: false, error: 'unauthorized (' + (r.status || 401) + ')' }; }
  if (r?.__network_error || r?.__bad || r?.__rate_limited) { if (tok) kickToken = prev; return { ok: false, error: kickErrMsg(r) }; }
  const id = r?.id ?? r?.user?.id ?? r?.data?.id;
  const username = r?.username ?? r?.user?.username ?? r?.slug ?? r?.user?.slug ?? r?.data?.username;
  if (!id && !username) { if (tok) kickToken = prev; return { ok: false, error: 'token not accepted (user endpoint returned no identity)' }; }
  kickAccount = { id: id != null ? String(id) : null, username: username ? String(username) : null };
  return { ok: true, account: kickAccount };
}

async function kickLoginCookie() {
  // Kick login helper: opens Chrome with a Kick profile, user logs in manually.
  // After closing Chrome, user copies session_token from DevTools and runs
  //   node index.js --kick --kick-token "<value>"
  // (Full cookie-scrape requires `better-sqlite3` dep; skipped to keep deps minimal.)
  const { spawn } = require('child_process');
  const bin = chromeBinary();
  if (!bin) throw new Error('Chrome not found. Install Chrome or use --kick-token <value> manually.');
  console.log('');
  console.log(KICK_THEME.accent(KICK_THEME.bold('Kick login helper')));
  console.log('');
  console.log('  Opening Chrome at ' + C.bold(KICK.LOGIN_URL) + '...');
  console.log('  1. Log into Kick in the opened window.');
  console.log('  2. Close the window when done.');
  console.log('  3. Copy session_token from DevTools (F12 -> Application -> Cookies -> kick.com -> session_token).');
  console.log('  4. Run: node index.js --kick --kick-token "<value>"');
  console.log('');
  const loginProfile = path.join(DATA_DIR, 'kick-login-profile');
  const url = KICK.LOGIN_URL + '?redirect=' + encodeURIComponent(KICK.SITE + '/');
  const proc = spawn(bin, [`--user-data-dir=${loginProfile}`, '--start-maximized', '--no-first-run', url], { stdio: 'ignore' });
  await new Promise(resolve => proc.on('exit', resolve));
  console.log('');
  console.log(KICK_THEME.yellow('Login window closed.'));
  console.log('Now copy session_token from DevTools and run:');
  console.log('  ' + C.bold('node index.js --kick --kick-token "<your-session-token>"'));
  console.log('');
  return null;
}


// --- Kick viewer WebSocket (tabless watch accrual) -------------------------
// Protocol per research §3: viewer token -> wss connect -> handshake 15s,
// ping 30s, tracking.user.watch.livestream watch event at global interval.
const kickWs = {
  ws: null,
  token: null,
  connectedAt: 0,
  lastEventAt: 0,
  lastPongAt: 0,
  target: null, // {login, channelId, livestreamId, vodId}
  timers: { handshake: null, ping: null, watch: null, reconnect: null, refresh: null },
  backoffMs: KICK.RECONNECT_MIN_MS,
  shouldRun: false,
  connecting: false,
};

function kickWsClearTimers() {
  for (const k of Object.keys(kickWs.timers)) {
    if (kickWs.timers[k]) { try { clearTimeout(kickWs.timers[k]); clearInterval(kickWs.timers[k]); } catch {} }
    kickWs.timers[k] = null;
  }
}

function kickWsSend(obj) {
  try {
    if (!kickWs.ws || kickWs.ws.readyState !== 1) return false;
    kickWs.ws.send(JSON.stringify(obj));
    return true;
  } catch (e) {
    if (debug) console.error(C.dim('[kick][ws] send error: ' + e.message));
    return false;
  }
}

function kickIdNum(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && String(n) === String(v).trim() ? n : v;
}

function kickBuildWatchEvent(target) {
  const msg = {
    name: 'tracking.user.watch.livestream',
    channel_id: kickIdNum(target.channelId),
    livestream_id: kickIdNum(target.livestreamId),
  };
  if (target.vodId) msg.vod_id = String(target.vodId);
  return { type: 'user_event', data: { message: msg } };
}

async function kickGetViewerToken() {
  const r = await kickApi(KICK.WS_VIEWER + '/token', { auth: true, clientToken: true, timeout: 15000 });
  if (r && !r.__bad && !r.__network_error && !r.__unauthorized && !r.__rate_limited) {
    const tok = r.token || r.data?.token || r.viewerToken || null;
    if (tok) return String(tok);
  }
  throw new Error('Kick viewer token failed: ' + kickErrMsg(r));
}

function kickWsSendWatchEvent(reason) {
  const t = kickWs.target;
  if (!t || !t.channelId || !t.livestreamId) return false;
  const ok = kickWsSend(kickBuildWatchEvent(t));
  if (ok) {
    kickWs.lastEventAt = Date.now();
    if (debug) console.error(C.dim('[kick][ws] watch event sent (' + reason + ') ch=' + t.channelId + ' ls=' + t.livestreamId));
  }
  return ok;
}

function kickWsScheduleReconnect(reason) {
  if (!kickWs.shouldRun) return;
  if (kickWs.timers.reconnect) return;
  const delay = kickWs.backoffMs;
  kickWs.backoffMs = Math.min(KICK.RECONNECT_MAX_MS, Math.round(kickWs.backoffMs * 1.7));
  if (debug) console.error(C.dim('[kick][ws] reconnect in ' + delay + 'ms (' + reason + ')'));
  kickWs.timers.reconnect = setTimeout(() => {
    kickWs.timers.reconnect = null;
    kickWsConnect().catch(e => { if (debug) console.error(C.dim('[kick][ws] reconnect failed: ' + e.message)); kickWsScheduleReconnect('connect-error'); });
  }, delay);
}

async function kickWsConnect() {
  if (!kickWs.shouldRun || kickWs.connecting) return;
  if (!WebSocket) throw new Error('ws module not available');
  if (!kickWs.target || !kickWs.target.channelId) return;
  kickWs.connecting = true;
  try {
    kickWsClearTimers();
    try { if (kickWs.ws) kickWs.ws.close(); } catch {}
    kickWs.ws = null;

    const token = await kickGetViewerToken();
    kickWs.token = token;
    const url = KICK.WS_WSS + '?token=' + encodeURIComponent(token);
    const headers = { 'User-Agent': KICK.UA, 'Origin': KICK.SITE, 'Accept': '*/*' };
    const ws = new WebSocket(url, { headers, handshakeTimeout: 15000 });
    kickWs.ws = ws;

    ws.on('open', async () => {
      kickWs.connectedAt = Date.now();
      kickWs.lastPongAt = Date.now();
      kickWs.connecting = false;
      kickStatusLine = 'watching ' + (kickWs.target?.login || 'kick');
      // Send watch event immediately on connect (per brief/research).
      kickWsSendWatchEvent('connect');
      // handshake every 15s
      kickWs.timers.handshake = setInterval(() => {
        const t = kickWs.target; if (!t || !t.channelId) return;
        kickWsSend({ type: 'channel_handshake', data: { message: { channelId: kickIdNum(t.channelId) } } });
      }, KICK.HANDSHAKE_MS);
      // ping every 30s
      kickWs.timers.ping = setInterval(() => { kickWsSend({ type: 'ping' }); }, KICK.PING_MS);
      // watch event at settings interval
      const intervalMs = await kickGetWatchIntervalMs();
      kickWs.timers.watch = setInterval(() => { kickWsSendWatchEvent('interval'); }, intervalMs);
      // reset backoff after stable connection
      kickWs.timers.reconnect = null;
      setTimeout(() => { if (kickWs.ws === ws && ws.readyState === 1) kickWs.backoffMs = KICK.RECONNECT_MIN_MS; }, KICK.RECONNECT_STABLE_MS);
      kickLogEvent('watch WS connected for ' + (kickWs.target?.login || '?'));
    });

    ws.on('message', (data) => {
      let msg = null;
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pong') { kickWs.lastPongAt = Date.now(); return; }
      // server may ack/error; log only in debug
      if (debug && msg.type && msg.type !== 'pong') console.error(C.dim('[kick][ws] <- ' + JSON.stringify(msg).slice(0, 300)));
    });

    ws.on('close', () => {
      if (kickWs.ws === ws) kickWs.ws = null;
      kickWs.connecting = false;
      kickWsClearTimers();
      if (kickWs.shouldRun) kickWsScheduleReconnect('close');
    });
    ws.on('error', (e) => {
      if (debug) console.error(C.dim('[kick][ws] error: ' + e.message));
      // close handler will schedule reconnect
    });
  } catch (e) {
    kickWs.connecting = false;
    if (debug) console.error(C.dim('[kick][ws] connect failed: ' + e.message));
    kickWsScheduleReconnect('exception');
  }
}

async function kickWsEnsureTarget(target) {
  // target: {login, channelId, livestreamId, vodId, gameSlug}
  if (!target || !target.channelId || !target.livestreamId) {
    kickStatusLine = 'waiting for eligible live channel...';
    return false;
  }
  const prev = kickWs.target;
  const changed = !prev || String(prev.channelId) !== String(target.channelId) || String(prev.livestreamId) !== String(target.livestreamId);
  kickWs.target = { ...target };
  kickWs.shouldRun = true;

  const st = kickWatch.get(target.login) || { login: target.login, watchedThisSession: 0 };
  Object.assign(st, { live: true, channelId: target.channelId, livestreamId: target.livestreamId, vodId: target.vodId || null, gameName: target.gameName || st.gameName, gameSlug: target.gameSlug || st.gameSlug });
  kickWatch.set(target.login, st);

  if (!kickWs.ws || kickWs.ws.readyState !== 1) {
    await kickWsConnect();
    return true;
  }
  if (changed) {
    kickLogEvent('switched watch target to ' + target.login + ' (livestream ' + target.livestreamId + ')');
    kickWsSendWatchEvent('target-change');
  }
  return true;
}


// Optional debug probe (not used for accrual). Accrual uses viewer WS.
async function kickWatchPass(login) {
  const info = await kickChannelInfo(login);
  if (!info || !info.live) throw new Error('stream offline');
  if (!info.playbackUrl) return { chunks: 0, ok: 0, channel: info, note: 'no playback url' };
  const master = await fetch(info.playbackUrl, { headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*' }, signal: AbortSignal.timeout(20000) });
  const masterText = await master.text();
  if (master.status >= 400) throw new Error('playlist HTTP ' + master.status);
  const lines = masterText.split('\n').map(s => s.trim()).filter(Boolean);
  let mediaUrl = lines.filter(l => /^https?:/i.test(l)).pop();
  if (!mediaUrl) { const rel = lines.filter(l => l && !l.startsWith('#')).pop(); if (rel) { try { mediaUrl = new URL(rel, info.playbackUrl).toString(); } catch {} } }
  if (!mediaUrl) throw new Error('no media playlist');
  const media = await fetch(mediaUrl, { headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*', 'Connection': 'close' }, signal: AbortSignal.timeout(20000) });
  if (media.status >= 400) throw new Error('media playlist HTTP ' + media.status);
  const body = await media.text();
  const segs = body.split('\n').map(s => s.trim()).filter(l => l && !l.startsWith('#'));
  let ok = 0; for (const seg of segs.slice(-6)) { const u = /^https?:/i.test(seg) ? seg : new URL(seg, mediaUrl).toString(); try { const res = await fetch(u, { method: 'HEAD', headers: { 'User-Agent': USER_AGENT, 'Connection': 'close' }, signal: AbortSignal.timeout(12000) }); if (res.ok) ok++; } catch {} }
  if (!ok) throw new Error('stream chunks unreachable');
  return { chunks: segs.length, ok, channel: info };
}

function kickWsStop() {
  kickWs.shouldRun = false;
  kickWsClearTimers();
  try { if (kickWs.ws) kickWs.ws.close(); } catch {}
  kickWs.ws = null;
  kickWs.target = null;
}
function claimLog(msg) {
  try { fs.appendFileSync(CLAIM_LOG, new Date().toISOString() + ' ' + msg.replace(/\x1b\[[0-9;]*m/g, '') + '\n'); } catch {}
}
function logEvent(msg, svc = 'twitch') {
  const line = svc === 'kick' ? `[kick] ${msg}` : msg;
  eventsLog.push({ ts: Date.now(), msg: line, service: svc });
  if (eventsLog.length > 60) eventsLog.shift();
  if (jsonOut) console.error(`${new Date().toLocaleTimeString()}  ${String(line).replace(/\x1b\[[0-9;]*m/g, '')}`);
  else if (quiet) console.log(`${new Date().toLocaleTimeString()}  ${String(line).replace(/\x1b\[[0-9;]*m/g, '')}`);
}
const shortId = (id) => (id || '?').slice(0, 8);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// token / pid
const loadToken = () => { try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim() || null; } catch { return null; } };
function saveToken(t) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(TOKEN_FILE, t.trim(), 'utf8'); }
function saveKickToken(t) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(KICK_TOKEN_FILE, t.trim(), 'utf8'); }
function acquirePidLock() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(PID_FILE)) {
    const old = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
    if (old && old !== process.pid) {
      // PIDs get reused: only treat the lock as live if that PID is still a
      // node process running this CLI (a stale lock whose PID was reused by,
      // e.g. firefox, must not block forever).
      let alive = false;
      try { process.kill(old, 0); alive = true; } catch (e) { alive = false; }
      if (alive && !pidIsThisMiner(old)) alive = false; // reused PID -> stale
      if (alive) return false;
    }
  }
  fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  return true;
}
// True when `pid` is a node process whose command line mentions this CLI
// (index.js / purple-pickaxe). Used to distinguish a real live miner from a
// stale lock whose PID got reused by an unrelated process.
function pidIsThisMiner(pid) {
  try {
    const cp = require('node:child_process');
    const isMinerCmd = (out) => /index\.js/i.test(out) && !/openclaw/i.test(out);
    if (process.platform === 'win32') {
      // wmic is gone on Win11; use PowerShell's CIM query instead.
      const out = cp.execSync(`powershell -NoProfile -NonInteractive -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine"`, { encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'] });
      return isMinerCmd(out);
    }
    const out = cp.execSync(`ps -p ${pid} -o args=`, { encoding: 'utf8', timeout: 4000 });
    return isMinerCmd(out);
  } catch { return false; }
}
function releasePidLock() {
  try { if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_FILE); } catch {}
}

// fingerprint
function initFingerprint() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try { clientId_fp.deviceId = fs.readFileSync(DEVICE_FILE, 'utf8').trim() || null; } catch {}
  if (!clientId_fp.deviceId) {
    clientId_fp.deviceId = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
    fs.writeFileSync(DEVICE_FILE, clientId_fp.deviceId, 'utf8');
  }
  clientId_fp.sessionId = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}
async function refreshClientVersion() {
  try {
    const html = await (await fetch('https://www.twitch.tv', { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(15000) })).text();
    const m = html.match(/window\.__twilightBuildID\s*=\s*"([0-9a-f-]{36})"/);
    if (m) clientId_fp.clientVersion = m[1];
  } catch {}
  if (!clientId_fp.clientVersion) clientId_fp.clientVersion = 'ef928475-9403-42f2-8a34-55784bd08e16';
}

// GQL
function authFail(where) {
  errorPanel('Twitch rejected the auth token (401)', `Token expired or rotated. Failed at: ${where}`, 'Copy the auth-token cookie from logged-in twitch.tv, then:\n  node index.js --token "TOKEN"');
  browserShutdown();
  releasePidLock();
  process.exit(1);
}
// TV/smartbox client: NOT subject to the web Kasada integrity gate.
const TV_CLIENT_ID = 'ue6666qo983tsx6so1t0vnawi233wa';
const TV_UA = 'Dalvik/2.1.0 (Linux; U; Android 16; SM-S911B Build/TP1A.220624.014) tv.twitch.android.app/31.8.0/3108006';
const TV_TOKEN_FILE = path.join(DATA_DIR, 'token-tv');
const loadTvToken = () => { try { return fs.readFileSync(TV_TOKEN_FILE, 'utf8').trim() || null; } catch { return null; } };

const integrity = { token: null, expiresAt: 0 };
async function ensureIntegrity() {
  if (integrity.token && Date.now() < integrity.expiresAt) return integrity.token;
  try {
    const res = await fetch('https://gql.twitch.tv/integrity', {
      method: 'POST',
      headers: { ...BROWSER_HEADERS, 'Client-Id': CLIENT_ID, 'Authorization': `OAuth ${token}`, 'X-Device-Id': clientId_fp.deviceId },
      body: '{}', signal: AbortSignal.timeout(15000),
    });
    const j = await res.json();
    if (!j?.token) throw new Error('no token');
    integrity.token = j.token;
    integrity.expiresAt = j.expiration ? Math.min(j.expiration, Date.now() + 25 * 60000) : Date.now() + 25 * 60000;
    return integrity.token;
  } catch (e) { return null; }
}

async function gql(payload, extraHeaders) {
  const headers = { ...BROWSER_HEADERS, 'Client-Id': CLIENT_ID, 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `OAuth ${token}`;
  if (clientId_fp.deviceId) headers['X-Device-Id'] = clientId_fp.deviceId;
  if (clientId_fp.sessionId) headers['Client-Session-Id'] = clientId_fp.sessionId;
  if (clientId_fp.clientVersion) headers['Client-Version'] = clientId_fp.clientVersion;
  if (extraHeaders) Object.assign(headers, extraHeaders);
  try {
    const res = await fetch(TWITCH_GQL, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
    if (res.status === 401 || res.status === 403) return { __unauthorized: true };
    if (res.status === 429) return { __rate_limited: true, retryAfterMs: (parseInt(res.headers.get('retry-after') || '0', 10) || 30) * 1000 };
    const j = await res.json();
    if (debug && j?.errors) console.error(C.dim('[gql] ' + JSON.stringify(j.errors).slice(0, 250)));
    return j;
  } catch (e) { return { __network_error: String(e.message || e) }; }
}
const gqlQuery = (query, variables, extraHeaders) => gql({ query, variables }, extraHeaders);
const gqlPersisted = (hash, operationName, variables, extraHeaders) => gql({ operationName, variables, extensions: { persistedQuery: { version: 1, sha256Hash: hash } } }, extraHeaders);

// inventory
// We ask for the campaign allowlist + game id here (not just progress) so the UI
// can tell which in-progress campaigns are actually collectable on a given
// channel. viewerDropCampaigns alone is NOT enough: Twitch omits campaigns that
// are already in the user's inventory, which is exactly why a channel's active
// team drop (e.g. Team hJune Turret on blooprint) never showed as active.
const INVENTORY_CAMPAIGN_FIELDS = `id name status endAt game { id displayName }
  allow { isEnabled channels { id name } }
  timeBasedDrops { id name requiredMinutesWatched requiredSubs endAt
    self { currentMinutesWatched isClaimed dropInstanceID }
    benefitEdges { benefit { name } } }`;

function normalizeCampaign(c, fromPersisted) {
  const allowChannels = (c.allow?.channels || []).filter(ch => ch && ch.name);
  const drops = (c.timeBasedDrops || []).slice()
    .sort((a, b) => (a.requiredMinutesWatched || 0) - (b.requiredMinutesWatched || 0))
    .map(d => ({
      id: d.id, name: d.name || null,
      reward: d.benefitEdges?.[0]?.benefit?.name || d.name || null,
      required: d.requiredMinutesWatched || 0,
      requiredSubs: d.requiredSubs || 0,
      current: d.self?.currentMinutesWatched || 0,
      claimed: !!d.self?.isClaimed,
      instanceId: d.self?.dropInstanceID || null,
    }));
  return {
    id: c.id, name: c.name || null, status: c.status || null,
    game: c.game?.displayName || c.game?.name || null,
    gameId: c.game?.id || null, endsAt: c.endAt || null,
    allowEnabled: !!c.allow?.isEnabled,
    allowChannels: allowChannels.map(ch => ch.name),
    allowChannelIds: allowChannels.map(ch => ch.id).filter(Boolean),
    fromPersisted: !!fromPersisted,
    drops,
  };
}

// earned rewards (the authoritative "what have I collected" catalog)
// ---------------------------------------------------------------------------
// self.isClaimed on a channel campaign is NOT reliable: Twitch keeps returning
// isClaimed:false for drops that were genuinely claimed (verified against
// earnedDropRewards). So settlement decisions are made here, from the account's
// own reward ledger:
//   currentUser.inventory.earnedDropRewards — item name + campaign id + status
//   currentUser.inventory.gameEventDrops    — flat historical ledger of names
// Both list every reward ever earned, independent of channel/dashboard queries
// that hide or misreport them. A drop is COLLECTED when its reward name (or its
// item id) appears here; a campaign is fully collected when every one of its
// drops is.
const EARNED_REWARDS_QUERY = `query {
  currentUser { inventory {
    earnedDropRewards(first: 500) {
      edges { node { id status earnedAt
        item { id name }
        campaign { id name status game { id displayName } } } }
      pageInfo { hasNextPage endCursor }
    }
  } }
}`;
let earnedItems = new Set();      // lowercased reward/item names already collected
let earnedItemIds = new Set();    // raw item ids (CUSTOM_ID_* etc.)
let earnedCampaignIds = new Set();// campaign ids with at least one collected reward
let earnedCampaignNames = new Map(); // campaignId -> name
let earnedLoaded = false;
// Raw ledger of every earned reward id+name, used for team-drop gap detection.
let earnedLedger = new Map(); // itemId -> name

function normalizeEarnedName(s) { return String(s || '').trim().toLowerCase(); }

async function fetchEarnedRewards() {
  const r = await gqlQuery(EARNED_REWARDS_QUERY);
  if (r?.__unauthorized) authFail('earned rewards');
  if (r?.__rate_limited) return false;
  let edges = r?.data?.currentUser?.inventory?.earnedDropRewards?.edges || null;
  if (!edges) {
    // The named/raw query can be schema-gated; the persisted Inventory op is a
    // stable fallback that still carries the ledger.
    const p = await gqlPersisted(INVENTORY_HASH, 'Inventory', { fetchRewardCampaigns: true });
    if (p?.__unauthorized) authFail('earned rewards');
    edges = p?.data?.currentUser?.inventory?.earnedDropRewards?.edges || null;
  }
  if (!edges) return false;
  const items = new Set(), itemIds = new Set(), campIds = new Set(), campNames = new Map();
  for (const e of edges) {
    const n = e?.node; if (!n) continue;
    if (n.item?.name) items.add(normalizeEarnedName(n.item.name));
    if (n.item?.id) itemIds.add(String(n.item.id));
    if (n.campaign?.id) {
      campIds.add(String(n.campaign.id));
      if (n.campaign.name) campNames.set(String(n.campaign.id), n.campaign.name);
    }
  }
  earnedItems = items; earnedItemIds = itemIds; earnedCampaignIds = campIds; earnedCampaignNames = campNames;
  const ledger = new Map();
  for (const e of edges) {
    const n = e?.node; if (!n) continue;
    if (n.item?.id) ledger.set(String(n.item.id), n.item.name || null);
  }
  earnedLedger = ledger;
  earnedLoaded = true;
  return true;
}

// Names that came from the gameEventDrops ledger augment the set (older ledger
// entries occasionally predate earnedDropRewards rows).
async function fetchEarnedLedger() {
  const r = await gqlQuery(`query { currentUser { inventory { gameEventDrops { id name totalCount } } } }`);
  if (r?.__unauthorized) authFail('earned ledger');
  if (r?.__rate_limited) return false;
  const arr = r?.data?.currentUser?.inventory?.gameEventDrops || null;
  if (!arr) return false;
  const items = new Set(earnedItems), itemIds = new Set(earnedItemIds);
  const ledger = new Map(earnedLedger);
  for (const g of arr) {
    if (g?.name) items.add(normalizeEarnedName(g.name));
    if (g?.id) { itemIds.add(String(g.id)); if (!ledger.has(String(g.id))) ledger.set(String(g.id), g.name || null); }
  }
  earnedItems = items; earnedItemIds = itemIds; earnedLedger = ledger;
  return true;
}

// Team/streamer drops share one benefit "parent" id and are numbered with a
// custom suffix (…_CUSTOM_ID_<n>), one per streamer. Twitch never exposes these
// campaigns on any channel when they are uncollected, so a missing campaign left
// the CLI blind (e.g. Team Picco "LEDOO Avatar"). The account ledger lets us
// infer the missing ones: inside a parent whose slots are mostly claimed, any
// gap in the numeric range is an uncollected reward we do not own yet.
const TEAM_NAME_RE = /^team\s+/i;
function missingTeamDrops() {
  const parents = new Map(); // parentId -> Map(n -> name)
  for (const [id, name] of earnedLedger) {
    const m = String(id).match(/^(.*)_CUSTOM_ID_(\d+)$/);
    if (!m) continue;
    if (!TEAM_NAME_RE.test(String(name || ''))) continue;
    if (!parents.has(m[1])) parents.set(m[1], new Map());
    parents.get(m[1]).set(Number(m[2]), { name: name || `slot ${m[2]}`, customId: id });
  }
  const out = [];
  for (const [parentId, entries] of parents) {
    if (entries.size < 3) continue; // too few to infer a contiguous team block
    const nums = [...entries.keys()].sort((a, b) => a - b);
    const present = new Set(nums);
    for (let n = nums[0]; n <= nums[nums.length - 1]; n++) {
      if (present.has(n)) continue;
      out.push({ parentId, customId: `${parentId}_CUSTOM_ID_${n}`, name: null, slot: n, guessed: true });
    }
  }
  return out;
}

// Was a drop's reward already earned by this account?
function dropEarned(d) {
  if (!d) return false;
  if (d.claimed) return true;
  if (d.instanceId) return true; // a persisted instance id means it was granted
  if (!earnedLoaded) return false;
  const candidates = [d.reward, d.name].filter(Boolean).map(normalizeEarnedName);
  for (const c of candidates) if (c && earnedItems.has(c)) return true;
  // Team drops carry CUSTOM_ID_* item ids whose name mirrors the drop name.
  for (const id of earnedItemIds) {
    if (d.id && String(id).includes(String(d.id))) return true;
  }
  return false;
}
function campaignCollected(c) {
  if (!c) return false;
  if (c.drops?.length && c.drops.every(dropEarned)) return true;
  return earnedCampaignIds.has(String(c.id)) && c.drops?.length && c.drops.every(dropEarned);
}
// A drop still needs work only when it is neither claimed nor already earned.
const dropOpen = (d) => !!d && !dropEarned(d);

async function fetchInventory() {
  let camps = null, fromPersisted = false;
  const r = await gqlQuery(`query { currentUser { inventory { dropCampaignsInProgress { ${INVENTORY_CAMPAIGN_FIELDS} } } } }`);
  if (r?.__unauthorized) authFail('inventory');
  if (r?.__rate_limited) return false;
  camps = r?.data?.currentUser?.inventory?.dropCampaignsInProgress || null;
  if (!camps) {
    // Schema fallback: the rich query can fail if Twitch changes a field. Fall
    // back to the persisted op so progress never blanks out entirely.
    const p = await gqlPersisted(INVENTORY_HASH, 'Inventory', { fetchRewardCampaigns: true });
    if (p?.__unauthorized) authFail('inventory');
    camps = p?.data?.currentUser?.inventory?.dropCampaignsInProgress || null;
    fromPersisted = true;
  }
  if (!camps) { if (r?.errors) console.error(C.dim('[inventory] ' + JSON.stringify(r.errors).slice(0, 200))); return false; }
  const next = new Map();
  for (const c of camps) next.set(c.id, normalizeCampaign(c, fromPersisted));
  for (const [cid, camp] of next) {
    const prev = inventory.get(cid);
    if (!prev) continue;
    for (const d of camp.drops) {
      const p = prev.drops.find(x => x.id === d.id);
      if (!p) continue;
      if (d.current > p.current) {
        gains.set(d.id, (gains.get(d.id) || 0) + (d.current - p.current));
        logEvent(`+${d.current - p.current}m  ${d.name || shortId(d.id)}  ${p.current}m → ${d.current}m`);
      }
      if (!d.claimed && !p.claimed && d.required > 0 && d.current >= d.required && p.current < d.required) pendingClaim = true;
      if (d.claimed && !p.claimed) logEvent(`${GLYPH.check} confirmed claimed  ${d.name || shortId(d.id)}`);
    }
  }
  inventory = next;
  return true;
}

// live check + slots
// "Has work" = anything unclaimed that could still be progressed or claimed.
function campaignHasWork(c) { return c.drops.some(d => dropOpen(d) && (d.required <= 0 || d.current < d.required)); }
// "Needs watch" = there is real watch time left to earn. Pure sub-gates
// (requiredSubs > 0 with no minutes) do NOT need a watch slot; spending one on
// them was stealing a slot from a campaign that actually earns minutes.
// Drops whose reward is already earned (per earnedDropRewards) are excluded, so
// the scheduler never re-mines a reward the account already owns.
function campaignNeedsWatch(c) {
  return c.drops.some(d => dropOpen(d) && d.required > 0 && d.current < d.required);
}
// A campaign is collectable on a live channel when its game matches the
// channel's live category and the channel is in the allowlist (or the campaign
// has no allowlist at all → sitewide).
function campaignGameMatches(c, chInfo) {
  if (!chInfo) return true;
  if (c.gameId && chInfo.gameId) return String(c.gameId) === String(chInfo.gameId);
  if (c.game && chInfo.gameName) return c.game.toLowerCase() === chInfo.gameName.toLowerCase();
  return true; // unknown → don't exclude
}
function campaignMatchesChannel(c, chInfo) {
  if (!chInfo || !chInfo.live) return false;
  if (campaignEnded(c)) return false;
  if (!campaignHasWork(c)) return false;
  if (!campaignGameMatches(c, chInfo)) return false;
  if (c.allowEnabled && c.allowChannelIds && c.allowChannelIds.length) {
    return c.allowChannelIds.map(String).includes(String(chInfo.id));
  }
  return true;
}
// Offline/manual channels: we can still know a campaign applies by allowlist
// even when the channel isn't live (no live game to compare against).
function campaignAllowlistIncludes(c, channelId) {
  if (!c || !channelId) return false;
  if (campaignEnded(c) || !campaignHasWork(c)) return false;
  if (c.allowEnabled && c.allowChannelIds && c.allowChannelIds.length) {
    return c.allowChannelIds.map(String).includes(String(channelId));
  }
  return false;
}

// Per-channel drop availability. A channel can carry a campaign while only
// crediting some of its drops (team/streamer drops are the common case). When
// the index knows who hosts a drop, require the channel to be one of them;
// when it does not, answer true so the scheduler keeps its old behaviour.
function channelHostsDrop(chInfo, drop, dropChannels, camp) {
  if (!chInfo?.id || !drop?.id) return true;
  // Explicit allowlist membership is authoritative: the channel hosts the
  // campaign even if the live drop map has not seen it yet (e.g. a failover
  // channel added between scans).
  if (camp?.allowEnabled && (camp.allowChannelIds || []).map(String).includes(String(chInfo.id))) return true;
  if (!dropChannels || !dropChannels.size) return true;
  const hosts = dropChannels.get(String(drop.id));
  if (!hosts || !hosts.size) return true;
  return hosts.has(String(chInfo.id));
}

async function checkLive(logins) {
  const valid = logins.filter(l => /^[a-zA-Z0-9_]{3,25}$/.test(l));
  const out = new Map();
  for (let i = 0; i < valid.length; i += BATCH_SIZE) {
    const chunk = valid.slice(i, i + BATCH_SIZE);
    const q = `query { ${chunk.map((l, j) => `u${j}: user(login: "${l}") { id login stream { id game { id displayName } } }`).join(' ')} }`;
    const r = await gqlQuery(q);
    if (r?.__unauthorized) authFail('live check');
    if (r?.__rate_limited) break;
    chunk.forEach((l, j) => {
      const u = r?.data?.[`u${j}`];
      if (!u) { out.set(l, null); return; }
      out.set(l, { id: u.id, live: !!u.stream, streamId: u.stream?.id || null, gameId: u.stream?.game?.id || null, gameName: u.stream?.game?.displayName || null });
    });
  }
  return out;
}

// Find live channels for a game. Used for sitewide campaigns (no allowlist).
// The old follows query is dead on current Twitch GQL ("service error"), so we
// discover channels from the game's live streams instead.
async function liveLoginsForGame(gameId, gameName, limit = 20) {
  const queries = [];
  if (gameId) queries.push(`query { game(id: "${String(gameId).replace(/"/g, '')}") { streams(first: ${limit}) { edges { node { broadcaster { login } } } } } }`);
  if (gameName) queries.push(`query { game(name: ${JSON.stringify(gameName)}) { streams(first: ${limit}) { edges { node { broadcaster { login } } } } } }`);
  for (const q of queries) {
    const r = await gqlQuery(q);
    const edges = r?.data?.game?.streams?.edges || [];
    if (edges.length) return edges.map(e => e?.node?.broadcaster?.login).filter(Boolean);
  }
  return [];
}

// ---------------------------------------------------------------------------
// Game mode (--game <name>)
//
// Instead of pinning a channel, we index every drop campaign for a game and
// who can earn it. Campaigns come from two places:
//   1. currentUser.inventory.dropCampaignsInProgress — campaigns already started
//   2. channel.viewerDropCampaigns — newly available campaigns, discovered by
//      scanning the game's live directory
// Each campaign carries its allowlist, so the union gives us the actionable
// drop index plus the streamers that can earn it. We then keep exactly one
// channel mined at a time and re-pick whenever a drop completes or the channel
// goes offline.
// ---------------------------------------------------------------------------
const GAME_DISCOVERY_SIZE = 100;      // live channels scanned for channel-specific campaigns
const GAME_DISCOVERY_CONCURRENCY = 5; // channel campaign queries in flight
const GAME_DIRECTORY_SIZE = 100;      // live directory depth used for the index
const GAME_SCAN_MS = 5 * 60000;       // full reindex cadence
const GAME_PICK_MS = 30000;           // re-evaluate target/channel cadence

const gameState = {
  input: null, id: null, name: null,
  campaigns: new Map(),   // campaignId -> normalized campaign
  channels: new Map(),    // channelId -> { id, login, live, gameId, gameName, viewers }
  // Channel-specific availability: not every channel hosting a campaign can
  // earn every one of its drops. dropId -> Set(channelId) and the inverse let
  // the scheduler pick a channel that hosts the next uncollected drop instead
  // of one that merely shares the campaign. Empty means "unknown", which is
  // treated as available so we never over-restrict.
  dropChannels: new Map(),
  channelDrops: new Map(),
  lastScan: 0, current: null, liveDropId: null, pick: null, error: null,
};
const userByIdCache = new Map();

function campaignInGame(c) {
  if (!gameState.id) return false;
  if (c.gameId) return String(c.gameId) === String(gameState.id);
  if (c.game && gameState.name) return String(c.game).toLowerCase() === String(gameState.name).toLowerCase();
  return false;
}
function campaignReadyToClaim(c) {
  return c.drops.some(d => dropOpen(d) && d.required > 0 && d.current >= d.required);
}
function remainingWatchMins(c) {
  return c.drops.reduce((m, d) => m + (dropOpen(d) && d.required > 0 && d.current < d.required ? d.required - d.current : 0), 0);
}
// The next drop that still needs work: earliest uncollected tier, else any
// uncollected drop. Rewards already earned are skipped entirely.
function nextDrop(camp) {
  const un = camp.drops.filter(d => dropOpen(d) && d.required > 0 && d.current < d.required)
    .sort((a, b) => a.required - b.required);
  return un[0] || camp.drops.find(d => dropOpen(d)) || null;
}
// Ending soonest first; then the campaign with less work left.
function campaignUrgency(a, b) {
  const ea = a.endsAt ? Date.parse(a.endsAt) : Infinity;
  const eb = b.endsAt ? Date.parse(b.endsAt) : Infinity;
  const va = Number.isNaN(ea) ? Infinity : ea, vb = Number.isNaN(eb) ? Infinity : eb;
  if (va !== vb) return va - vb;
  const ra = remainingWatchMins(a), rb = remainingWatchMins(b);
  if (ra !== rb) return ra - rb;
  return String(a.name || a.id).localeCompare(String(b.name || b.id));
}

async function resolveGame(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  // Numeric input is treated as a game id first, then as a name.
  if (/^\d+$/.test(raw)) {
    const r = await gqlQuery(`query { game(id: ${JSON.stringify(raw)}) { id displayName slug } }`);
    if (r?.__unauthorized) authFail('game lookup');
    const g = r?.data?.game;
    if (g?.id) return g;
  }
  const names = [...new Set([
    raw,
    raw.replace(/[-_]+/g, ' '),
    raw.replace(/\b[a-z]/g, ch => ch.toUpperCase()),
  ])];
  for (const name of names) {
    const r = await gqlQuery(`query { game(name: ${JSON.stringify(name)}) { id displayName slug } }`);
    if (r?.__unauthorized) authFail('game lookup');
    const g = r?.data?.game;
    if (g?.id) return g;
  }
  return null;
}

async function gameStreams(gameId, limit = GAME_DIRECTORY_SIZE) {
  const r = await gqlQuery(`query { game(id: ${JSON.stringify(String(gameId))}) {
    id displayName
    streams(first: ${limit}) { edges { node { id viewersCount broadcaster { id login displayName } } } }
  } }`);
  if (r?.__unauthorized) authFail('game directory');
  const edges = r?.data?.game?.streams?.edges || [];
  return edges.map(e => e?.node).filter(n => n?.broadcaster?.login).map(n => ({
    id: String(n.broadcaster.id),
    login: n.broadcaster.login,
    displayName: n.broadcaster.displayName || n.broadcaster.login,
    viewers: n.viewersCount || 0,
    live: true,
    gameId: String(gameId),
    gameName: gameState.name || null,
  }));
}

// Resolve allowlist channel IDs (Twitch only exposes id + display name there)
// into logins plus live state. Batched, and cached for the scan interval.
async function checkUsersByIds(ids, maxAgeMs = GAME_SCAN_MS) {
  const wanted = [...new Set((ids || []).map(String).filter(Boolean))];
  const stale = wanted.filter(id => {
    const c = userByIdCache.get(id);
    return !c || Date.now() - c.checkedAt > maxAgeMs;
  });
  for (let i = 0; i < stale.length; i += BATCH_SIZE) {
    const chunk = stale.slice(i, i + BATCH_SIZE);
    const q = `query { ${chunk.map((id, j) => `u${j}: user(id: ${JSON.stringify(id)}) { id login displayName stream { id game { id displayName } } }`).join(' ')} }`;
    const r = await gqlQuery(q);
    if (r?.__unauthorized) authFail('allowlist channels');
    if (r?.__rate_limited) break;
    chunk.forEach((id, j) => {
      const u = r?.data?.[`u${j}`];
      if (!u?.login) { userByIdCache.set(id, { id, login: null, live: false, checkedAt: Date.now() }); return; }
      userByIdCache.set(id, {
        id: String(u.id), login: u.login, displayName: u.displayName,
        live: !!u.stream,
        gameId: u.stream?.game?.id ? String(u.stream.game.id) : null,
        gameName: u.stream?.game?.displayName || null,
        checkedAt: Date.now(),
      });
    });
  }
  const out = new Map();
  for (const id of wanted) { const u = userByIdCache.get(id); if (u) out.set(id, u); }
  return out;
}

// Merge a campaign from another source (inventory / channel) without losing
// progress, claim instance IDs or allowlist entries.
function mergeCampaignMap(map, camp) {
  const prev = map.get(camp.id);
  if (!prev) { map.set(camp.id, camp); return camp; }
  const merged = { ...prev, ...camp };
  merged.allowEnabled = !!(prev.allowEnabled || camp.allowEnabled);
  merged.allowChannelIds = [...new Set([...(prev.allowChannelIds || []), ...(camp.allowChannelIds || [])].map(String))];
  merged.allowChannels = [...new Set([...(prev.allowChannels || []), ...(camp.allowChannels || [])])];
  merged.endsAt = prev.endsAt || camp.endsAt;
  merged.gameId = prev.gameId || camp.gameId;
  merged.game = prev.game || camp.game;
  merged.drops = (camp.drops && camp.drops.length ? camp.drops : (prev.drops || [])).map(d => {
    const p = (prev.drops || []).find(x => x.id === d.id);
    if (!p) return d;
    return {
      ...p, ...d,
      name: d.name || p.name,
      reward: d.reward || p.reward,
      current: Math.max(p.current || 0, d.current || 0),
      claimed: !!(p.claimed || d.claimed),
      instanceId: p.instanceId || d.instanceId,
    };
  });
  map.set(camp.id, merged);
  return merged;
}

// Drop campaigns Twitch has already settled. A fully claimed campaign leaves
// inventory.dropCampaignsInProgress, but the in-memory game index used to keep
// its last snapshot forever. That stale copy still looked "ready to claim", so
// the scheduler answered "waiting to claim" on every tick and never advanced to
// the next campaign. Inventory is authoritative for claims: once a campaign is
// gone from it and no watchable reward remains, it is done.
function pruneSettledGameCampaigns() {
  for (const [id, c] of gameState.campaigns) {
    if (inventory.has(id)) continue;
    if (campaignNeedsWatch(c)) continue; // channel-only campaign still earning
    if (c.drops.some(d => !dropEarned(d) && isSubOnly(d))) continue; // keep sub-locked rows visible
    gameState.campaigns.delete(id);
    if (debug) console.error(C.dim(`[game] settled ${c.name || shortId(id)} — left inventory`));
  }
  if (gameState.liveDropId && ![...gameState.campaigns.values()].some(c => c.drops.some(d => d.id === gameState.liveDropId))) {
    gameState.liveDropId = null;
  }
}

function syncGameCampaigns() {
  for (const c of inventory.values()) if (campaignInGame(c)) mergeCampaignMap(gameState.campaigns, c);
  pruneSettledGameCampaigns();
}

// Record that a live channel can earn this campaign's drops. Only allowlisted
// (channel-specific) campaigns need an entry: sitewide campaigns are earnable
// on every eligible stream, so leaving them unmapped is both smaller and
// correct.
function rememberCampaignAvailability(camp, chInfo) {
  if (!camp || !chInfo?.id) return;
  if (!camp.allowEnabled || !(camp.allowChannelIds || []).length) return;
  for (const d of camp.drops || []) {
    if (d.claimed) continue;
    if (dropEarned(d)) continue; // reward already in the account's ledger
    let hosts = gameState.dropChannels.get(String(d.id));
    if (!hosts) gameState.dropChannels.set(String(d.id), hosts = new Set());
    hosts.add(String(chInfo.id));
    let drops = gameState.channelDrops.get(String(chInfo.id));
    if (!drops) gameState.channelDrops.set(String(chInfo.id), drops = new Set());
    drops.add(String(d.id));
  }
}

// Rebuild drop -> live channels from the campaigns' own allowlists. This runs
// after every scan so a channel that just went live (or a campaign that just
// appeared) is immediately part of the index.
function rebuildDropChannelIndex() {
  gameState.dropChannels.clear();
  gameState.channelDrops.clear();
  for (const camp of gameState.campaigns.values()) {
    if (campaignEnded(camp)) continue;
    if (!camp.allowEnabled || !(camp.allowChannelIds || []).length) continue;
    const allow = new Set((camp.allowChannelIds || []).map(String));
    for (const ch of gameState.channels.values()) {
      if (!ch.live || !allow.has(String(ch.id))) continue;
      rememberCampaignAvailability(camp, ch);
    }
  }
}

function campaignsForChannel(info) {
  if (!info || !info.live) return [];
  return [...gameState.campaigns.values()]
    .filter(c => !campaignEnded(c) && (campaignNeedsWatch(c) || campaignReadyToClaim(c)) &&
      campaignMatchesChannel(c, info) &&
      channelHostsDrop(info, nextDrop(c), gameState.dropChannels, c))
    .sort((a, b) => {
      const active = (c) => (gameState.liveDropId && c.drops.some(d => d.id === gameState.liveDropId) ? 1 : 0);
      return active(b) - active(a) || campaignUrgency(a, b);
    });
}

function liveChannelsFor(camp, dropChannels = gameState.dropChannels) {
  const want = nextDrop(camp);
  return [...gameState.channels.values()]
    .filter(ch => ch.live && campaignMatchesChannel(camp, ch) && channelHostsDrop(ch, want, dropChannels, camp))
    .sort((a, b) => (b.viewers || 0) - (a.viewers || 0) || String(a.login).localeCompare(String(b.login)));
}

function orderedGameCampaigns({ includeSubs = false } = {}) {
  return [...gameState.campaigns.values()]
    .filter(c => !campaignEnded(c))
    .filter(c => (includeSubs ? campaignHasWork(c) : (campaignNeedsWatch(c) || campaignReadyToClaim(c))))
    .sort(campaignUrgency);
}

// Pure selection logic (exported for tests): given campaigns + live channels,
// decide which campaign/channel to mine next.
function chooseGameChannel(campaigns, channels, currentLogin, liveDropId = null, suspectLogins = new Set(), dropChannels = null) {
  const active = campaigns.filter(c => !campaignEnded(c));
  const pending = active.filter(campaignNeedsWatch).sort(campaignUrgency);
  const claimable = active.filter(c => !campaignNeedsWatch(c) && campaignReadyToClaim(c)).sort(campaignUrgency);
  if (!pending.length) {
    if (claimable.length) {
      return { campaign: claimable[0], drop: nextDrop(claimable[0]), reason: 'waiting to claim', channels: [] };
    }
    const subOnly = active.filter(c => c.drops.some(d => dropOpen(d) && isSubOnly(d)));
    if (subOnly.length) {
      const names = subOnly.map(c => c.name || shortId(c.id)).filter(Boolean);
      const label = names.length > 2 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', ');
      return { reason: `only sub-only rewards remain${label ? ' · ' + label : ''}`, channels: [] };
    }
    return { reason: active.length ? 'all drops for this game are claimed' : 'no drops found for this game' };
  }
  const live = channels.filter(c => c.live && !suspectLogins.has(c.login));
  // A channel only earns a campaign when it hosts that campaign's next
  // uncollected drop, not merely when it shares the campaign.
  const canEarn = (camp, ch) => campaignMatchesChannel(camp, ch) &&
    channelHostsDrop(ch, nextDrop(camp), dropChannels, camp);

  // Stay put while the current channel can still earn something. This is what
  // keeps a multi-drop campaign on one stream instead of hopping every minute.
  if (currentLogin) {
    const cur = live.find(ch => ch.login === currentLogin);
    if (cur) {
      const earns = pending.filter(c => canEarn(c, cur));
      if (earns.length) {
        const liveCamp = liveDropId ? earns.find(c => c.drops.some(d => d.id === liveDropId)) : null;
        const camp = liveCamp || earns[0];
        return { campaign: camp, drop: nextDrop(camp), channel: cur, channels: [cur], stay: true };
      }
    }
  }

  // Otherwise take the most urgent campaign that has a live eligible channel.
  for (const camp of pending) {
    const eligible = live.filter(ch => canEarn(camp, ch));
    if (!eligible.length) continue;
    const scored = eligible.map(ch => ({
      ch,
      coverage: pending.reduce((n, c) => n + (canEarn(c, ch) ? 1 : 0), 0),
    })).sort((a, b) =>
      b.coverage - a.coverage ||
      (b.ch.viewers || 0) - (a.ch.viewers || 0) ||
      String(a.ch.login).localeCompare(String(b.ch.login)));
    return { campaign: camp, drop: nextDrop(camp), channel: scored[0].ch, channels: eligible, coverage: scored[0].coverage };
  }

  // No watchable drop has a live channel right now; report claimable work if
  // there is any so the next poll can finish it.
  if (claimable.length) {
    return { campaign: claimable[0], drop: nextDrop(claimable[0]), reason: 'waiting to claim', channels: [] };
  }
  return { reason: 'no eligible channel is live for the remaining drops' };
}

function pickGameTarget() {
  // Streams that just failed to serve chunks are treated as offline for a
  // short cooldown, so a stalled-but-"live" stream cannot pin the miner.
  const suspect = new Set([...watch.values()]
    .filter(s => (s.watchFailures || 0) >= 2 && Date.now() - (s.failedAt || 0) < 120000)
    .map(s => s.login));
  const pick = chooseGameChannel([...gameState.campaigns.values()], [...gameState.channels.values()], gameState.current, gameState.liveDropId, suspect, gameState.dropChannels);
  gameState.pick = pick;
  return pick;
}

async function scanGame() {
  gameState.error = null;
  if (!gameState.id) {
    const g = await resolveGame(gameArg);
    if (!g) {
      gameState.error = `game "${gameArg}" not found on Twitch`;
      gameState.lastScan = Date.now() - (GAME_SCAN_MS - 60000);
      return false;
    }
    gameState.id = String(g.id);
    gameState.name = g.displayName || String(gameArg);
    gameState.input = gameArg;
  }
  await refreshEarned(true);
  await fetchInventory();
  syncGameCampaigns();

  const dir = await gameStreams(gameState.id, GAME_DISCOVERY_SIZE);
  const channels = new Map();
  for (const ch of dir) channels.set(String(ch.id), ch);

  const allowIds = new Set();
  for (const c of gameState.campaigns.values()) for (const id of c.allowChannelIds || []) allowIds.add(String(id));
  const resolved = await checkUsersByIds([...allowIds]);
  for (const u of resolved.values()) {
    if (!u?.login || !u.live) continue;
    if (u.gameId && String(u.gameId) !== String(gameState.id)) continue;
    channels.set(String(u.id), { ...u, live: true });
  }

  // Query campaigns on every live channel for this game, not just the top few.
  // A team/streamer drop can be hosted by one channel deep in the directory,
  // so limiting the scan to the top 12 silently missed it.
  const toQuery = [];
  for (const ch of dir) toQuery.push(ch);
  for (const u of resolved.values()) if (u?.login && u.live) toQuery.push(u);
  const seen = new Set();
  const queued = [];
  for (const ch of toQuery) {
    if (!ch?.login || seen.has(String(ch.id))) continue;
    seen.add(String(ch.id));
    queued.push(ch);
  }
  for (let i = 0; i < queued.length; i += GAME_DISCOVERY_CONCURRENCY) {
    const batch = queued.slice(i, i + GAME_DISCOVERY_CONCURRENCY);
    await Promise.all(batch.map(async (ch) => {
      try {
        const camps = await fetchChannelDrops(ch.login, { id: String(ch.id), live: true, gameId: gameState.id, gameName: gameState.name });
        for (const c of camps || []) if (campaignInGame(c)) mergeCampaignMap(gameState.campaigns, c);
      } catch {}
    }));
  }

  // One expansion round: newly discovered allowlists can add live team channels.
  const extraIds = [];
  for (const c of gameState.campaigns.values()) {
    for (const id of c.allowChannelIds || []) if (!channels.has(String(id)) && !seen.has(String(id))) extraIds.push(String(id));
  }
  if (extraIds.length) {
    const extra = await checkUsersByIds(extraIds);
    for (const u of extra.values()) {
      if (!u?.login || !u.live) continue;
      if (u.gameId && String(u.gameId) !== String(gameState.id)) continue;
      if (seen.has(String(u.id))) continue;
      seen.add(String(u.id));
      channels.set(String(u.id), { ...u, live: true });
      try {
        const camps = await fetchChannelDrops(u.login, { id: String(u.id), live: true, gameId: gameState.id, gameName: gameState.name });
        for (const c of camps || []) if (campaignInGame(c)) mergeCampaignMap(gameState.campaigns, c);
      } catch {}
    }
  }

  // Rebuild the live-channel index for this game.
  const next = new Map();
  for (const u of userByIdCache.values()) {
    if (!u?.login || !u.live) continue;
    if (u.gameId && String(u.gameId) !== String(gameState.id)) continue;
    next.set(String(u.id), { ...u, live: true, gameId: gameState.id, gameName: gameState.name });
  }
  for (const ch of channels.values()) {
    if (!ch?.login || !ch.live) continue;
    if (ch.gameId && String(ch.gameId) !== String(gameState.id)) continue;
    next.set(String(ch.id), { ...ch, live: true, gameId: gameState.id, gameName: gameState.name });
  }
  gameState.channels = next;
  rebuildDropChannelIndex();
  for (const [id, c] of gameState.campaigns) if (campaignEnded(c)) gameState.campaigns.delete(id);
  gameState.lastScan = Date.now();

  if (debug) {
    const live = [...gameState.channels.values()].filter(c => c.live);
    console.error(C.dim(`[game] ${gameState.name} · ${gameState.campaigns.size} campaigns · ${live.length} live channels`));
    for (const c of orderedGameCampaigns({ includeSubs: true })) {
      const names = liveChannelsFor(c).slice(0, 6).map(x => x.login).join(', ') || 'none live';
      const shown = campaignNeedsWatch(c) ? '▶' : '·';
      console.error(C.dim(`[game]   ${shown} ${c.name || shortId(c.id)} [${c.game}/${c.gameId}] — ${names}`));
    }
  }
  return true;
}

async function applyGameSlot(pick) {
  const login = pick.channel.login;
  const info = { id: String(pick.channel.id), live: true, gameId: gameState.id, gameName: gameState.name };
  for (const key of [...watch.keys()]) if (key !== login) watch.delete(key);
  const st = watch.get(login) || { login, watchedThisSession: 0 };
  if (st.channelId && String(st.channelId) !== info.id) { st.mining = false; st.chunks = 0; }
  st.live = true;
  st.channelId = info.id;
  st.gameId = info.gameId;
  st.gameName = info.gameName;
  st.channelCampaigns = campaignsForChannel(info);
  watch.set(login, st);
  if (gameState.current !== login) {
    logEvent(`${GLYPH.arrow} ${login}${pick.campaign ? C.dim('  ·  ' + (pick.campaign.name || shortId(pick.campaign.id))) : ''}`);
  }
  gameState.current = login;
  statusLine = `mining ${login}`;
}

// One game-mode evaluation: keep the index fresh, validate the current stream,
// then pick the next campaign/channel when needed.
async function gameTick() {
  try {
    if (Date.now() - gameState.lastScan >= GAME_SCAN_MS) {
      const ok = await scanGame();
      if (!ok) { statusLine = gameState.error || 'index unavailable'; return; }
    } else {
      syncGameCampaigns();
    }

    const cur = [...watch.values()][0];
    if (cur) {
      const lives = await checkLive([cur.login]);
      const info = lives.get(cur.login);
      const stillLive = !!(info && info.live);
      const stillGame = stillLive && (!info.gameId || String(info.gameId) === String(gameState.id));
      cur.live = stillLive;
      if (info) { cur.channelId = info.id; cur.gameId = info.gameId; cur.gameName = info.gameName; }
      if (!stillLive || !stillGame) {
        logEvent(`${GLYPH.arrow} ${cur.login} ${stillLive ? 'left ' + gameState.name : 'went offline'} — re-picking`);
        // Drop the stale index entry too, otherwise the very next pick can
        // choose the same channel again from the 5-minute-old scan snapshot.
        if (cur.channelId) {
          const key = String(cur.channelId);
          const ch = gameState.channels.get(key);
          if (ch) gameState.channels.set(key, { ...ch, live: false });
        }
        for (const key of [...watch.keys()]) watch.delete(key);
        gameState.current = null;
      } else {
        const chInfo = {
          id: String(cur.channelId), login: cur.login, live: true,
          gameId: gameState.id, gameName: gameState.name,
          viewers: gameState.channels.get(String(cur.channelId))?.viewers || 0,
        };
        gameState.channels.set(String(cur.channelId), chInfo);
        for (const c of gameState.campaigns.values()) {
          if (campaignMatchesChannel(c, chInfo)) rememberCampaignAvailability(c, chInfo);
        }
      }
    }

    const pick = pickGameTarget();
    if (!pick.channel) {
      statusLine = pick.reason || 'waiting';
      if (pick.reason !== 'waiting to claim') {
        for (const key of [...watch.keys()]) watch.delete(key);
        gameState.current = null;
      }
    } else {
      await applyGameSlot(pick);
    }
    if (debug) {
      const where = pick.channel ? `${pick.channel.login} ← ${pick.campaign?.name || '?'}${pick.coverage ? ` (covers ${pick.coverage})` : ''}` : pick.reason;
      console.error(C.dim(`[game] pick: ${where}`));
    }
  } catch (e) {
    gameState.error = e.message;
    // Retry a failed scan in a minute, not on every tick.
    gameState.lastScan = Date.now() - (GAME_SCAN_MS - 60000);
    statusLine = 'game index error';
    if (debug) console.error(C.red('[game] ' + e.message));
  }
}

async function pickWatchSlots() {
  const working = [...inventory.values()].filter(campaignNeedsWatch);
  if (!working.length) return { slots: [], reason: 'no campaign has watch time left' };
  // Collect campaign targets: for allowlisted campaigns use the allowlist
  // channels; for sitewide campaigns find live channels playing that game.
  let candidateSet = new Set();
  for (const c of working) {
    if (c.allowChannels.length > 0) {
      for (const l of c.allowChannels) candidateSet.add(l);
    }
  }
  if (channelList) {
    // MANUAL mode: watch ONLY the specified channels. Allow-lists must not
    // leak extra channels in here.
    candidateSet = new Set(channelList.split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  } else {
    // Sitewide campaigns: discover live channels for each game.
    for (const c of working) {
      if (c.allowChannels && c.allowChannels.length) continue;
      const logins = await liveLoginsForGame(c.gameId, c.game);
      for (const l of logins) candidateSet.add(l);
    }
  }
  const candidates = [...candidateSet].slice(0, MAX_CANDIDATES);
  if (!candidates.length) return { slots: [], reason: 'campaigns have no allowed channels and no live channels found' };
  const live = await checkLive(candidates);
  const manualMode = !!channelList;
  const remainingWatch = (c) => c.drops.reduce((mm, d) => mm + (dropOpen(d) && d.required > 0 ? Math.max(0, d.required - d.current) : 0), 0);
  const eligible = [];
  for (const [login, info] of live) {
    if (!info || !info.live) continue;
    const matching = working.filter(c => campaignMatchesChannel(c, info));
    if (!manualMode && !matching.length) continue; // auto: only channels that earn something
    const remaining = matching.reduce((m, c) => m + remainingWatch(c), 0);
    eligible.push({ login, info, remaining, matching });
  }
  eligible.sort((a, b) => a.remaining - b.remaining);

  // Pick slots so each campaign is covered by at most one channel first, then
  // fill any leftover slots. Without this, two channels for the SAME campaign
  // (e.g. hjune + jdxl) both consume slots while another campaign gets none.
  const selected = [];
  const covered = new Set();
  for (const e of eligible) {
    if (selected.length >= MAX_WATCH_SLOTS) break;
    const addsNew = e.matching.some(c => !covered.has(c.id));
    if (!addsNew) continue;
    selected.push(e);
    for (const c of e.matching) covered.add(c.id);
  }
  if (selected.length < MAX_WATCH_SLOTS) {
    for (const e of eligible) {
      if (selected.length >= MAX_WATCH_SLOTS) break;
      if (!selected.includes(e)) selected.push(e);
    }
  }
  return { slots: selected, reason: selected.length ? null : 'no live channel matches' };
}

// browser engine
const browserMgr = { chrome: null, ownsChrome: false, ws: null, port: BROWSER_PORT, reqId: 0, pending: new Map(), tabs: new Map(), ready: false };

function chromeBinary() {
  for (const p of CHROME_CANDIDATES) { try { if (fs.existsSync(p)) return p; } catch {} }
  return null;
}

function onBrowserExit() {
  browserMgr.ready = false;
  browserMgr.tabs.clear();
  if (browserMgr.ownsChrome) { try { fs.unlinkSync(BROWSER_PORT_FILE); } catch {} }
}

async function connectBrowserWs(ver) {
  browserMgr.ws = new WebSocket(ver.webSocketDebuggerUrl, { maxPayload: 512 * 1024 * 1024 });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('ws connect timeout')), 15000);
    browserMgr.ws.on('open', () => { clearTimeout(t); res(); });
    browserMgr.ws.on('error', (e) => { clearTimeout(t); rej(e); });
  });
  browserMgr.ws.on('message', (d) => {
    const msg = JSON.parse(d);
    if (msg.id && browserMgr.pending.has(msg.id)) { browserMgr.pending.get(msg.id)(msg); browserMgr.pending.delete(msg.id); }
  });
  browserMgr.ws.on('error', (e) => { console.error(C.dim('[browser] ws error: ' + e.message)); });
  browserMgr.ws.on('close', () => {
    if (browserMgr.ownsChrome) {
      onBrowserExit();
      console.log('\n' + C.yellow('browser window closed - exiting'));
      releasePidLock();
      process.exit(0);
    }
    browserMgr.ready = false;
  });
  browserMgr.ready = true;
}

function browserSend(method, params, sessionId) {
  return new Promise((resolve, reject) => {
    if (!browserMgr.ws || browserMgr.ws.readyState !== 1) { reject(new Error('browser ws not connected')); return; }
    const id = ++browserMgr.reqId;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    const timer = setTimeout(() => { browserMgr.pending.delete(id); reject(new Error('cdp timeout: ' + method)); }, 15000);
    browserMgr.pending.set(id, (msg) => { clearTimeout(timer); msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result); });
    try { browserMgr.ws.send(JSON.stringify(payload)); } catch (e) { clearTimeout(timer); browserMgr.pending.delete(id); reject(e); }
  });
}

async function browserStart() {
  if (browserMgr.ready) return true;
  if (!WebSocket) { console.error(C.red('[browser] ws missing')); return false; }
  const bin = chromeBinary();
  if (!bin) { console.error(C.red('[browser] no Chrome')); return false; }
  try {
    const savedPort = parseInt(fs.readFileSync(BROWSER_PORT_FILE, 'utf8').trim(), 10);
    if (savedPort) {
      const ver = await (await fetch(`http://127.0.0.1:${savedPort}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
      browserMgr.port = savedPort;
      browserMgr.ownsChrome = false;
      await connectBrowserWs(ver);
      return true;
    }
  } catch {}
  browserMgr.chrome = spawn(bin, [
    `--remote-debugging-port=${BROWSER_PORT}`,
    `--user-data-dir=${CHROME_PROFILE}`,
    '--window-position=-32000,-32000',
    '--window-size=1280,900',
    '--no-first-run', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required', '--mute-audio',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=CalculateNativeWinOcclusion',
    'about:blank',
  ], { stdio: 'ignore' });
  browserMgr.ownsChrome = true;
  browserMgr.chrome.on('exit', onBrowserExit);
  let ver = null;
  for (let i = 0; i < 15 && !ver; i++) {
    await sleep(1000);
    try { ver = await (await fetch(`http://127.0.0.1:${BROWSER_PORT}/json/version`, { signal: AbortSignal.timeout(3000) })).json(); } catch {}
  }
  if (!ver) { console.error(C.red('[browser] Chrome CDP never came up')); return false; }
  fs.writeFileSync(BROWSER_PORT_FILE, String(BROWSER_PORT), 'utf8');
  await connectBrowserWs(ver);
  return true;
}

async function browserWatch(login) {
  if (browserMgr.tabs.has(login)) return true;
  try {
    const res = await browserSend('Target.createTarget', { url: `${TWITCH_ORIGIN}/${login}` });
    const targetId = res?.targetId;
    if (!targetId) throw new Error('no targetId');
    browserMgr.tabs.set(login, targetId);
    return true;
  } catch (e) { console.error(C.red(`[browser] watch ${login}: ${e.message}`)); return false; }
}

async function browserUnwatch(login) {
  const targetId = browserMgr.tabs.get(login);
  if (!targetId) return;
  browserMgr.tabs.delete(login);
  try { await browserSend('Target.closeTarget', { targetId }); } catch {}
}

// ---------------------------------------------------------------------------
// API-only watching
//
// Twitch credits drop minutes from the player's playlist traffic. We reproduce
// that without a browser: fetch the playback token, read the HLS master and
// media playlists, then HEAD every chunk. The media server counts the requests
// as viewing. This is the same approach proven by TwitchDropsMiner.
// ---------------------------------------------------------------------------
async function playbackToken(login) {
  const r = await gqlPersisted(PLAYBACK_HASH, 'PlaybackAccessToken', {
    isLive: true, isVod: false, login, platform: 'web', playerType: 'site', vodID: '',
  });
  if (r?.__unauthorized) authFail('playback token');
  const t = r?.data?.streamPlaybackAccessToken;
  if (!t?.value || !t?.signature) throw new Error('stream offline or playback token unavailable');
  return t;
}

async function watchPass(login) {
  const tok = await playbackToken(login);
  const usher = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(login)}.m3u8`
    + `?sig=${encodeURIComponent(tok.signature)}&token=${encodeURIComponent(tok.value)}`;
  const master = await fetch(usher, {
    headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*' },
    signal: AbortSignal.timeout(20000),
  });
  const masterText = await master.text();
  if (master.status >= 400) throw new Error(`playlist HTTP ${master.status}`);
  const mediaUrl = masterText.split('\n').map(s => s.trim()).filter(l => l.startsWith('http')).pop();
  if (!mediaUrl) throw new Error('stream offline or no playlist');

  const media = await fetch(mediaUrl, {
    headers: { 'User-Agent': USER_AGENT, 'Connection': 'close' },
    signal: AbortSignal.timeout(20000),
  });
  if (media.status >= 400) throw new Error(`media playlist HTTP ${media.status}`);
  const chunks = (await media.text()).split('\n').map(s => s.trim()).filter(l => l.startsWith('http'));
  if (!chunks.length) throw new Error('no chunks in playlist');

  let ok = 0;
  for (const url of chunks) {
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        headers: { 'User-Agent': USER_AGENT, 'Connection': 'close' },
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) ok++;
    } catch {}
  }
  if (!ok) throw new Error('stream chunks unreachable');
  return { chunks: chunks.length, ok };
}

// Pull the exact live drop progress for whatever the account is currently
// earning. This keeps the bar honest between slower inventory polls.
async function refreshDropProgress() {
  for (const st of watch.values()) {
    if (!st.live || !st.channelId) continue;
    let r;
    try {
      r = await gqlPersisted(CURRENT_DROP_HASH, 'DropCurrentSessionContext', {
        channelID: String(st.channelId), channelLogin: '',
      });
    } catch { continue; }
    const d = r?.data?.currentUser?.dropCurrentSession;
    if (!d?.dropID || typeof d.currentMinutesWatched !== 'number') continue;
    if (gameMode) gameState.liveDropId = d.dropID;
    for (const camp of inventory.values()) {
      const drop = camp.drops.find(x => x.id === d.dropID);
      if (!drop) continue;
      if (d.currentMinutesWatched > (drop.current || 0)) {
        const delta = d.currentMinutesWatched - (drop.current || 0);
        gains.set(drop.id, (gains.get(drop.id) || 0) + delta);
        logEvent(`+${delta}m  ${drop.name || shortId(drop.id)}  ${drop.current}m → ${d.currentMinutesWatched}m`);
        drop.current = d.currentMinutesWatched;
      }
      if (d.requiredMinutesWatched) drop.required = d.requiredMinutesWatched;
    }
    for (const c of (st.channelCampaigns || [])) {
      const drop = c.drops.find(x => x.id === d.dropID);
      if (!drop) continue;
      drop.current = Math.max(drop.current || 0, d.currentMinutesWatched);
      if (d.requiredMinutesWatched) drop.required = d.requiredMinutesWatched;
    }
  }
}

// Update the watch map from the chosen slots. No browser is launched.
async function applyWatchSlots(slots) {
  const desired = new Set(slots.map(s => s.login));
  for (const login of [...watch.keys()]) {
    if (!desired.has(login) && !channelList) watch.delete(login);
  }
  for (const s of slots) {
    const st = watch.get(s.login) || { login: s.login, watchedThisSession: 0 };
    st.live = true;
    st.gameName = s.info.gameName;
    st.gameId = s.info.gameId;
    st.channelId = s.info.id;
    if (!st.channelCampaigns) {
      try { st.channelCampaigns = await fetchChannelDrops(s.login, s.info); }
      catch { st.channelCampaigns = null; }
    }
    watch.set(s.login, st);
  }
}

function browserShutdown() {
  try { if (browserMgr.chrome) browserMgr.chrome.kill(); } catch {}
}

// claims
function openInventoryWindow() {
  try {
    const { exec } = require('node:child_process');
    exec('explorer.exe "https://www.twitch.tv/drops/inventory"', { stdio: 'ignore' });
  } catch {}
}

async function isDropStillUnclaimed(dropInstanceId) {
  const r = await gqlPersisted(INVENTORY_HASH, 'Inventory', { fetchRewardCampaigns: true });
  const camps = r?.data?.currentUser?.inventory?.dropCampaignsInProgress || [];
  for (const c of camps) for (const d of c.timeBasedDrops || []) {
    if (d.self?.dropInstanceID === dropInstanceId) return !d.self?.isClaimed;
  }
  return false;
}

async function claimDrop(dropInstanceId) {
  const variables = { input: { dropInstanceID: dropInstanceId } };
  // TV client first: bypasses the Kasada integrity gate entirely
  const tvToken = loadTvToken();
  if (tvToken) {
    const tvHeaders = {
      'Client-Id': TV_CLIENT_ID,
      'Authorization': `OAuth ${tvToken}`,
      'X-Device-Id': clientId_fp.deviceId,
      'User-Agent': TV_UA,
    };
    const ptv = await gqlPersisted(CLAIM_DROP_HASH, 'DropsPage_ClaimDropRewards', variables, tvHeaders);
    if (ptv?.data?.claimDropRewards) return { ok: true, via: 'tv-client', status: ptv.data.claimDropRewards.status };
    const tvErr = ptv?.errors ? ptv.errors.map(e => e.message).join('; ') : null;
    if (!tvErr || !/integrity|unauthorized/i.test(tvErr)) {
      return { ok: false, error: tvErr || 'tv claim failed' };
    }
    // integrity/auth error on tv path -> fall through to legacy
  }
  const integrityToken = await ensureIntegrity();
  const claimHeaders = { 'X-Device-Id': clientId_fp.deviceId };
  if (integrityToken) claimHeaders['Client-Integrity'] = integrityToken;
  const pr = await gqlPersisted(CLAIM_DROP_HASH, 'DropsPage_ClaimDropRewards', variables, claimHeaders);
  if (pr?.data?.claimDropRewards) return { ok: true, via: 'persisted+integrity', status: pr.data.claimDropRewards.status };
  const ah = await gqlQuery('mutation($input: ClaimDropRewardsInput!) { claimDropRewards(input: $input) { status } }', variables, claimHeaders);
  if (ah?.data?.claimDropRewards) return { ok: true, via: 'ad-hoc+integrity', status: ah.data.claimDropRewards.status };
  const err = pr?.errors ? pr.errors.map(e => e.message).join('; ') : 'claim failed';
  return { ok: false, error: err };
}

async function tryClaim(campId, drop, phase) {
  if (drop.claimed) return false;
  const backoffUntil = claimBackoff.get(drop.id) || 0;
  if (backoffUntil > Date.now()) return false;
  let instanceId = drop.instanceId;
  if (!instanceId && drop.current >= drop.required) {
    await fetchInventory();
    instanceId = inventory.get(campId)?.drops.find(x => x.id === drop.id)?.instanceId || null;
  }
  if (!instanceId) return false;
  claimLog('attempt ' + drop.name + ' via ' + phase);
  const res = await claimDrop(instanceId);
  if (res.ok) {
    drop.claimed = true;
    // Mirror the claim into the game index immediately. Without this the
    // scheduler kept seeing the completed drop and pinned the finished stream
    // until the next inventory sync (or forever, before pruning existed).
    const gc = gameState.campaigns.get(campId);
    if (gc) {
      for (const d of gc.drops) if (d.id === drop.id) d.claimed = true;
      if (gc.drops.every(d => d.claimed)) gameState.campaigns.delete(campId);
    }
    claimLog('CLAIMED ' + drop.name);
    logEvent(`${GLYPH.check} CLAIMED  ${drop.name || shortId(drop.id)}  ${C.dim(`(${drop.reward || campId})`)}`);
    await fetchInventory();
    return true;
  }
  claimBackoff.set(drop.id, Date.now() + CLAIM_RETRY_MS);
  claimLog('FAILED ' + drop.name + ': ' + res.error);
  logEvent(`${GLYPH.cross} claim failed  ${drop.name || shortId(drop.id)}  ${C.dim(res.error)}`);
  const ready = drop.required <= 0 || drop.current >= drop.required;
  if (ready && !isSubOnly(drop)) {
    const last = claimPrompted.get(drop.id) || 0;
    if (Date.now() - last > REPROMPT_MS) {
      claimPrompted.set(drop.id, Date.now());
      openInventoryWindow();
      logEvent(`${C.cyan('→')} opened inventory - click Claim for ${drop.name || shortId(drop.id)}`);
    }
  }
  return false;
}

async function claimPass() {
  let claimed = 0;
  // Inventory is authoritative, but a reward revealed on a channel (for example
  // a subscriber-gated 0-minute drop the account just unlocked) can carry a real
  // dropInstanceID without ever showing up in dropCampaignsInProgress. Walk the
  // game index for anything inventory doesn't already cover.
  const sources = [...inventory.values()];
  if (gameMode) for (const c of gameState.campaigns.values()) if (!inventory.has(c.id)) sources.push(c);
  for (const camp of sources) {
    for (const drop of camp.drops) {
      if (drop.claimed) continue;
      if (drop.required <= 0 || drop.current >= drop.required) {
        if (await tryClaim(camp.id, drop, 'tier-walk')) { claimed++; break; }
      }
    }
  }
  return claimed;
}

// dashboard
function truncate(s, n) {
  const plain = s.replace(/\x1b\[[0-9;]*m/g, '');
  if (plain.length <= n) return s;
  return s.slice(0, s.length - (plain.length - n) + 1) + '…';
}
const w = () => (process.stdout.columns || 80);

function termWidth() {
  const envCols = parseInt(process.env.COLUMNS || '', 10);
  const raw = process.stdout.columns || (Number.isFinite(envCols) ? envCols : 80);
  return Math.max(56, Math.min(raw, dualMode ? 200 : 96));
}
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

// Truncate to a visible character count while keeping ANSI color sequences.
function truncateAnsi(s, max) {
  let vis = 0, out = '';
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '\x1b') {
      const m = str.slice(i).match(/^\x1b\[[0-9;]*m/);
      if (m) { out += m[0]; i += m[0].length - 1; continue; }
    }
    if (vis >= max) break;
    out += str[i]; vis++;
  }
  return out;
}

// Left/right aligned line that never exceeds the terminal width.
function lineLR(left, right) {
  const gap = Math.max(2, termWidth() - 2 - stripAnsi(left).length - stripAnsi(right).length);
  return left + ' '.repeat(gap) + right;
}

function rule(label) {
  const width = termWidth();
  const head = label ? `  ${label} ` : '  ';
  // Neutral section rules — Twitch purple / Kick green are reserved for the
  // service badges and their own progress bars, not for every section header.
  return C.dim(head + '─'.repeat(Math.max(0, width - stripAnsi(head).length)));
}

function humanMins(m) {
  m = Math.max(0, Math.round(m));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h}h ${r}m` : `${h}h`;
}

function progressBar(cur, req, width) {
  const pct = req > 0 ? Math.max(0, Math.min(100, Math.round((cur / req) * 100))) : (cur > 0 ? 100 : 0);
  const filled = req > 0 ? Math.max(0, Math.min(width, Math.round((width * pct) / 100))) : 0;
  // Twitch's own progress bars stay purple (service accent); everything else neutral.
  return { pct, bar: TWITCH_THEME.accent('█'.repeat(filled)) + C.dim('░'.repeat(width - filled)) };
}

function activeDrop(camp) {
  return camp.drops.find(d => dropOpen(d) && d.required > 0)
    || camp.drops.find(d => dropOpen(d))
    || null;
}

const isSubOnly = (d) => d && d.required <= 0 && d.requiredSubs > 0;

// Human reason a campaign isn't being collected.
function campaignIdleReason(camp, watchRows) {
  const allowed = camp.allowChannelIds || [];
  if (camp.allowEnabled && allowed.length) return 'allowlisted channels only';
  const games = new Set(watchRows.filter(s => s.live && s.gameName).map(s => s.gameName.toLowerCase()));
  if (camp.game && !games.has(camp.game.toLowerCase())) {
    const g = camp.game.length > 18 ? camp.game.slice(0, 17) + '…' : camp.game;
    return `not watching ${g}`;
  }
  return 'not active on this stream';
}

// A campaign inside the MINING block: name + minutes, then a prominent bar.
function renderMiningCampaign(camp, indent, barW) {
  const lines = [];
  const d = activeDrop(camp);
  if (!d) return lines;
  const name = indent + C.bold(truncate(String(camp.name || shortId(camp.id)), 34));

  if (isSubOnly(d)) {
    lines.push(lineLR(name, C.yellow('sub-only reward')));
    return lines;
  }

  lines.push(lineLR(name, C.dim(`${d.current} / ${d.required} min`)));
  const { pct, bar } = progressBar(d.current, d.required, barW);
  const rem = Math.max(0, d.required - d.current);
  const eta = rem > 0 ? C.dim(`≈${humanMins(rem)} left`) : C.yellow('ready to claim');
  const gain = gains.get(d.id) || 0;
  lines.push(`${indent}${bar} ${C.bold(String(pct).padStart(3) + '%')}  ${eta}${gain > 0 ? C.green(`  +${gain}m`) : ''}`);

  if (camp.drops.length > 1) {
    const tier = camp.drops.indexOf(d) + 1;
    lines.push(indent + C.dim(`tier ${tier} of ${camp.drops.length}`));
  }
  if (d.reward && d.reward !== d.name) lines.push(indent + C.dim('reward · ') + truncate(d.reward, 40));
  return lines;
}

// Game-mode dashboard: the goal is the game, not the channel. Everything the
// game offers is listed as a roadmap; the top block is the stream we're on now.
function renderGameDashboard(opts = {}) {
  const out = [];
  const mins = Math.floor((Date.now() - startedAt) / 60000);
  const earned = [...gains.values()].reduce((a, b) => a + b, 0);
  const meta = [
    accountLogin && C.dim(accountLogin),
    earned > 0 && C.green(`+${earned}m`),
    C.dim(`v${VERSION}`),
    C.dim(`up ${humanMins(mins)}`),
  ].filter(Boolean).join(C.dim('  ·  '));
  if (!opts.suppressHeader) {
    out.push('');
    out.push(lineLR(`  ${C.magenta(C.bold('⛏  PURPLE PICKAXE'))}`, meta));
    out.push(rule());
  }

  const camps = orderedGameCampaigns({ includeSubs: true });
  const watchable = camps.filter(campaignNeedsWatch);
  const claimable = camps.filter(c => !campaignNeedsWatch(c) && campaignReadyToClaim(c));
  const dropsLeft = watchable.reduce((n, c) =>
    n + c.drops.filter(d => dropOpen(d) && d.required > 0 && d.current < d.required).length, 0);
  const remMins = watchable.reduce((n, c) => n + remainingWatchMins(c), 0);
  const soonEnd = camps.map(c => (c.endsAt ? Date.parse(c.endsAt) : NaN))
    .filter(t => !Number.isNaN(t) && t > Date.now())
    .sort((a, b) => a - b)[0];
  const subLeft = camps.filter(c => c.drops.some(d => dropOpen(d) && isSubOnly(d)));
  const goal = gameState.name || gameArg || 'game';
  const summary = !camps.length
    ? 'no active campaigns'
    : [
        `${camps.length} campaign${camps.length === 1 ? '' : 's'}`,
        dropsLeft ? `${dropsLeft} drop${dropsLeft === 1 ? '' : 's'} · ≈${humanMins(remMins)}`
          : (subLeft.length ? `sub-only left · ${truncate(String(subLeft[0].name || shortId(subLeft[0].id)), 22)}` : 'all drops claimed'),
        claimable.length ? `${claimable.length} ready to claim` : null,
        soonEnd ? `ends in ${humanMins((soonEnd - Date.now()) / 60000)}` : null,
      ].filter(Boolean).join(C.dim('  ·  '));
  out.push('');
  out.push(rule('GOAL'));
  out.push(lineLR(`  ${C.bold(goal)}`, C.dim(summary)));

  // --- the stream we are on right now -------------------------------------
  out.push('');
  out.push(rule('MINING'));
  const cur = [...watch.values()].find(s => s.live) || null;
  if (!cur) {
    out.push(`  ${C.dim(gameState.pick?.reason || statusLine || 'finding a live channel…')}`);
  } else {
    const sessionMins = (cur.channelCampaigns || [])
      .reduce((sum, c) => sum + c.drops.reduce((x, d) => x + (gains.get(d.id) || 0), 0), 0);
    const right = viewOnly ? C.dim('view only')
      : cur.mining ? C.green('mining') + C.dim(sessionMins ? `  ·  +${sessionMins}m` : '')
      : C.dim('standing by');
    out.push(lineLR(`  ${C.green('●')}  ${C.bold(cur.login)}  ${C.dim('·  ' + (gameState.name || ''))}`, right));
    const mining = cur.channelCampaigns || [];
    if (!mining.length) out.push(`     ${C.dim('no collectable drop from this game on this stream')}`);
    for (const c of mining) for (const line of renderMiningCampaign(c, '     ', 26)) out.push(line);

    // Where we move next, once this stream has nothing left to earn. Only shown
    // when some reward for this game actually requires a different channel.
    const curInfo = { id: String(cur.channelId), login: cur.login, live: true, gameId: gameState.id, gameName: gameState.name };
    const elsewhere = watchable.filter(c => !campaignMatchesChannel(c, curInfo));
    if (elsewhere.length) {
      const next = chooseGameChannel(elsewhere, [...gameState.channels.values()], null, gameState.liveDropId, new Set(), gameState.dropChannels);
      if (next.channel) {
        out.push(`     ${C.dim('then  →  ' + next.channel.login + (next.campaign ? '  ·  ' + (next.campaign.name || '') : ''))}`);
      } else if (next.reason) {
        out.push(`     ${C.dim('then  ·  ' + (elsewhere[0]?.name ? elsewhere[0].name + ' — ' : '') + next.reason)}`);
      }
    }
  }
  if (campaignError) out.push(`  ${C.yellow('⚠')} ${campaignError}`);

  // --- every campaign/drop this game currently offers ----------------------
  const chW = Math.max(8, termWidth() - 53);
  out.push('');
  out.push(rule(`DROPS  ·  ${goal}`));
  if (!camps.length) {
    out.push(`  ${C.dim('no campaigns found — try again when the game has an active drop event')}`);
  }
  const curInfo = cur ? { id: String(cur.channelId), login: cur.login, live: true, gameId: gameState.id, gameName: gameState.name } : null;
  for (const camp of camps) {
    const d = activeDrop(camp);
    const namePlain = truncate(String(camp.name || shortId(camp.id)), 26);
    let marker, statusPlain;
    if (!d) {
      const anyEarned = camp.drops.some(dropEarned);
      marker = C.green('✔'); statusPlain = anyEarned ? 'collected' : 'claimed';
    } else if (isSubOnly(d)) { marker = C.yellow('※'); statusPlain = 'sub only'; }
    else if (campaignReadyToClaim(camp)) { marker = C.green('◆'); statusPlain = 'ready to claim'; }
    else {
      const pct = Math.round(100 * Math.min(1, d.current / Math.max(1, d.required)));
      marker = curInfo && campaignMatchesChannel(camp, curInfo) ? TWITCH_THEME.accent('▶') : C.dim('·');
      statusPlain = `${String(pct).padStart(3)}%  ≈${humanMins(Math.max(0, d.required - d.current))} left`;
    }
    const liveNames = liveChannelsFor(camp).map(ch => ch.login);
    const chPlain = liveNames.length ? liveNames.slice(0, 5).join(', ') : 'no eligible channel live';
    out.push(`  ${marker}  ${namePlain.padEnd(27)}${C.dim(statusPlain.padEnd(20))}${C.dim(truncate(chPlain, chW))}`);
  }

  // --- collected vs missing rewards (the account ledger) --------------------
  // earnedDropRewards tells us exactly what the account owns; the ledger gap
  // detector surfaces team/streamer rewards (e.g. Team Picco "LEDOO Avatar")
  // that no channel query exposes while uncollected.
  if (gameMode && earnedLoaded) {
    const gameNameLc = String(gameState.name || '').toLowerCase();
    const gameEarned = gameNameLc ? [...earnedLedger.values()].filter(n => n && String(n).toLowerCase().includes(gameNameLc)) : [];
    const missing = missingTeamDrops().filter(m => !earnedLedger.has(m.customId));
    out.push('');
    out.push(rule(`CATALOG  ·  collected / missing`));
    out.push(`  ${C.green('✔')} ${earnedLedger.size} rewards owned${gameEarned.length ? C.dim(`  ·  ${gameEarned.length} look like ${gameState.name}`) : ''}`);
    if (missing.length) {
      for (const m of missing) {
        out.push(`  ${C.yellow('✖')}  ${C.bold('missing team drop')}${C.dim('  slot ' + m.slot + '  ·  ' + m.customId.slice(-28))}`);
      }
      out.push(`  ${C.dim('these never appear on a live channel — mine them by asking the CLI to target the team parent campaign once its id is known')}`);
    } else {
      out.push(`  ${C.dim('no uncollected team rewards detected')}`);
    }
  }

  // --- deliberately not collected -----------------------------------------
  const others = [...inventory.values()]
    .filter(c => !campaignInGame(c) && !campaignEnded(c) && c.drops.some(d => dropOpen(d)));
  if (others.length) {
    const byGame = new Map();
    for (const c of others) byGame.set(c.game || 'unknown', (byGame.get(c.game || 'unknown') || 0) + 1);
    const list = [...byGame.entries()].map(([g, n]) => `${g} (${n})`).join('  ·  ');
    out.push('');
    out.push(`  ${C.dim('not collecting')}  ${C.dim(truncate(list, termWidth() - 19))}`);
  }

  if (eventsLog.length) {
    out.push('');
    out.push(rule('RECENT'));
    for (const e of eventsLog.slice(-3)) {
      out.push(`  ${C.dim('↳')}  ${truncateAnsi(e.msg.trim(), termWidth() - 6)}`);
    }
  }
  return out.join('\n');
}

function renderDashboard(opts = {}) {
  if (gameMode) return renderGameDashboard(opts);
  const out = [];
  const mins = Math.floor((Date.now() - startedAt) / 60000);
  const earned = [...gains.values()].reduce((a, b) => a + b, 0);
  const meta = [
    accountLogin && C.dim(accountLogin),
    earned > 0 && C.green(`+${earned}m`),
    C.dim(`v${VERSION}`),
    C.dim(`up ${humanMins(mins)}`),
  ].filter(Boolean).join(C.dim('  ·  '));
  if (!opts.suppressHeader) {
    out.push('');
    out.push(lineLR(`  ${C.magenta(C.bold('⛏  PURPLE PICKAXE'))}`, meta));
    out.push(rule());
  }

  const watchRows = [...watch.values()];
  const activeIds = new Set();
  for (const st of watchRows) if (st.live) for (const c of (st.channelCampaigns || [])) activeIds.add(c.id);
  const campList = [...inventory.values()];
  const idle = campList
    .filter(c => !activeIds.has(c.id) && c.drops.some(d => dropOpen(d)))
    .sort((a, b) => (a.name ? 0 : 1) - (b.name ? 0 : 1));
  const allDone = campList.filter(c => c.drops.length && !c.drops.some(d => dropOpen(d)));

  // --- what we're actively earning ---------------------------------------
  out.push('');
  out.push(rule(watchRows.some(s => s.mining) ? 'MINING' : 'WATCHING'));
  if (!watchRows.length) {
    out.push(`  ${C.dim('looking for a channel to watch…')}`);
  }
  for (const st of watchRows) {
    const live = !!st.live;
    const icon = live ? C.green('●') : C.dim('○');
    const left = `  ${icon}  ${C.bold(st.login)}${st.gameName ? C.dim('  ·  ' + st.gameName) : ''}`;
    const sessionMins = (st.channelCampaigns || [])
      .reduce((sum, c) => sum + c.drops.reduce((x, d) => x + (gains.get(d.id) || 0), 0), 0);
    let right;
    if (viewOnly) right = C.dim('view only');
    else if (!live) right = C.dim('offline — paused');
    else if (st.mining) right = C.green('mining') + C.dim(sessionMins ? `  ·  +${sessionMins}m` : '');
    else right = C.dim('standing by');
    out.push(lineLR(left, right));

    if (st.channelCampaigns === null) {
      out.push(`     ${C.dim(live ? 'checking for drops…' : 'offline — progress shown when the channel is live')}`);
    } else if (!st.channelCampaigns.length) {
      out.push(`     ${C.dim(live ? 'no drops available on this channel' : 'offline — no active drops')}`);
    } else {
      for (const c of st.channelCampaigns) {
        for (const line of renderMiningCampaign(c, '     ', 26)) out.push(line);
      }
    }
  }
  if (campaignError) out.push(`  ${C.yellow('⚠')} ${campaignError}`);

  // --- everything else ----------------------------------------------------
  if (idle.length) {
    out.push('');
    out.push(rule(`PAUSED  ·  ${idle.length}`));
    idle.sort((a, b) => {
      const pa = activeDrop(a), pb = activeDrop(b);
      const pct = (d) => (d && d.required > 0 ? d.current / d.required : 0);
      return pct(pb) - pct(pa);
    });
    for (const camp of idle) {
      const d = activeDrop(camp);
      const name = truncate(String(camp.name || shortId(camp.id)), 27);
      let statusPlain = '   —  ';
      if (isSubOnly(d)) statusPlain = 'sub only';
      else if (d && d.required > 0) {
        const pct = Math.round(100 * Math.min(1, d.current / d.required));
        statusPlain = `${String(pct).padStart(3)}%  ${humanMins(Math.max(0, d.required - d.current))} left`;
      } else if (d) statusPlain = 'ready';
      const reason = truncate(campaignIdleReason(camp, watchRows), Math.max(12, termWidth() - 53));
      out.push(`  ${C.dim('○')}  ${name.padEnd(28)}${C.dim(statusPlain.padEnd(19))}${C.dim(reason)}`);
    }
  }

  if (allDone.length) {
    out.push('');
    out.push(`  ${C.green('✔')} ${allDone.length} campaign${allDone.length > 1 ? 's' : ''} fully claimed`);
  }

  if (eventsLog.length) {
    out.push('');
    out.push(rule('RECENT'));
    for (const e of eventsLog.slice(-3)) {
      out.push(`  ${C.dim('↳')}  ${truncateAnsi(e.msg.trim(), termWidth() - 6)}`);
    }
  }
  return out.join('\n');
}

// Compact single-line status + key hints under the dashboard.
function renderFooter() {
  spinIdx = (spinIdx + 1) % GLYPH.spin.length;
  const rows = [...watch.values()];
  const active = rows.find(s => s.mining && s.live);
  let text;
  if (active) {
    const camp = (active.channelCampaigns || []).find(c => campaignNeedsWatch(c));
    const d = camp && activeDrop(camp);
    text = `mining ${active.login}` + (d && d.required > 0 ? `  ·  ${d.current}/${d.required} min` : '');
  } else if (rows.some(s => s.live)) {
    text = `watching ${rows.find(s => s.live).login}  ·  waiting for credit`;
  } else if (rows.length) {
    text = `waiting for ${[...watch.keys()].join(', ')} to go live`;
  } else {
    text = statusLine;
  }
  const hints = gameMode ? 'ctrl+c ×2  quit' : (termWidth() >= 74 ? 'ctrl+c  reselect  ·  twice  quit' : 'ctrl+c ×2  quit');
  return lineLR(`  ${C.cyan(GLYPH.spin[spinIdx])}  ${C.dim(text)}`, C.dim(hints));
}

function kickJsonItems() {
  return [...kickCampaigns.values()].map(c => ({
    service: 'kick',
    campaignId: c.id, name: c.name, game: c.game, gameSlug: c.gameSlug,
    status: c.status, startsAt: c.startsAt, endsAt: c.endsAt,
    active: kickCampaignActive(c),
    connectUrl: c.connectUrl || null,
    drops: c.drops.map(d => ({
      service: 'kick', id: d.id, name: d.name, reward: d.reward,
      required: d.required, current: d.current || 0, claimed: !!d.claimed,
      collected: !!d.claimed, progress: d.progress || 0,
      claimSuppressed: !!d.claimSuppressed, connectUrl: d.connectUrl || null,
      image: d.image || null,
    })),
  }));
}

function renderJson() {
  const activeIds = new Set();
  for (const st of watch.values()) if (st.live) for (const c of (st.channelCampaigns || [])) activeIds.add(c.id);
  const twitchGame = gameMode ? {
    service: 'twitch',
    input: gameArg, id: gameState.id, name: gameState.name,
    currentChannel: gameState.current,
    campaigns: orderedGameCampaigns({ includeSubs: true }).map(c => ({
      service: 'twitch',
      campaignId: c.id, name: c.name, endsAt: c.endsAt,
      collected: campaignCollected(c),
      nextDrop: (() => { const d = nextDrop(c); return d ? { id: d.id, name: d.name, required: d.required, current: d.current } : null; })(),
      liveChannels: liveChannelsFor(c).map(ch => ch.login),
      drops: c.drops.map(d => ({ service: 'twitch', id: d.id, name: d.name, required: d.required, current: d.current, claimed: d.claimed, collected: dropEarned(d), earnedThisSession: gains.get(d.id) || 0 })),
    })),
    catalog: { collected: [...earnedItems].sort(), missing: missingTeamDrops().map(x => ({ item: x.name, parent: x.parentId, customId: x.customId })) },
  } : null;
  const kickGame = services.includes('kick') ? {
    service: 'kick',
    input: gameArg,
    name: gameArg,
    campaigns: kickJsonItems(),
    currentChannel: [...kickWatch.values()].find(s => s.live)?.login || null,
    status: kickCampaignError || kickStatusLine,
  } : null;
  return JSON.stringify({
    ts: new Date().toISOString(),
    services,
    service: services.length === 1 ? services[0] : 'both',
    mode: gameMode ? 'game' : (channelList ? 'manual' : 'auto'),
    game: gameMode ? twitchGame : null,
    kick: services.includes('kick') ? kickGame : null,
    watching: [
      ...[...watch.values()].map(st => ({
        service: 'twitch',
        login: st.login, live: !!st.live, mining: !!st.mining, game: st.gameName || null,
        sessionMinutes: (st.channelCampaigns || [])
          .reduce((sum, c) => sum + c.drops.reduce((x, d) => x + (gains.get(d.id) || 0), 0), 0),
        activeCampaigns: (st.channelCampaigns || []).map(c => c.id),
      })),
      ...[...kickWatch.values()].map(st => ({
        service: 'kick',
        login: st.login, live: !!st.live, mining: !!st.mining, game: st.gameName || null,
        sessionMinutes: kickGains.get(st.login) || 0,
        activeCampaigns: [],
      })),
    ],
    inventory: [
      ...[...inventory.values()].map(c => ({
        service: 'twitch',
        campaignId: c.id, name: c.name, game: c.game,
        collected: campaignCollected(c),
        collectingNow: activeIds.has(c.id) && campaignNeedsWatch(c),
        drops: c.drops.map(d => ({ service: 'twitch', id: d.id, name: d.name, required: d.required, current: d.current, claimed: d.claimed, collected: dropEarned(d), earnedThisSession: gains.get(d.id) || 0 })),
      })),
      ...kickJsonItems(),
    ],
  });
}

// --- Kick scan + dashboard -------------------------------------------------
function kickNormalizeReward(r) {
  const required = Math.max(0, Math.round(Number(r.required_units || 0)));
  const img = r.image_url ? (String(r.image_url).startsWith('http') ? r.image_url : 'https://ext.cdn.kick.com/' + String(r.image_url).replace(/^\/+/, '')) : null;
  return {
    id: r.id, name: r.name || null, reward: r.name || null,
    required, requiredSubs: 0, current: 0, claimed: false, progress: 0,
    instanceId: null, image: img, externalId: r.external_id || null,
    connectUrl: null, claimSuppressed: false, lastClaimAttempt: 0,
  };
}
function kickNormalizeCampaign(c) {
  const cat = c.category || {};
  const drops = (c.rewards || []).map(kickNormalizeReward).sort((a,b)=>a.required-b.required);
  return {
    id: c.id, name: c.name || null, status: c.status || null,
    game: cat.name || null, gameSlug: cat.slug || null, gameId: cat.id != null ? String(cat.id) : null,
    startsAt: c.starts_at || null, endsAt: c.ends_at || null,
    connectUrl: c.connect_url || c.url || null, ruleId: c.rule_id || null,
    allowChannels: (c.channels || []).map(ch => String(ch.slug || ch.username || ch.name || '').toLowerCase()).filter(Boolean),
    allowChannelIds: (c.channels || []).map(ch => ch.id).filter(Boolean).map(String),
    drops, service: 'kick',
  };
}
function kickCampaignActive(c) {
  if (!c) return false;
  const now = Date.now();
  const s = c.startsAt ? Date.parse(c.startsAt) : NaN;
  const e = c.endsAt ? Date.parse(c.endsAt) : NaN;
  if (!Number.isNaN(s) && now < s) return false;
  if (!Number.isNaN(e) && now > e) return false;
  if (String(c.status || '').toLowerCase() === 'expired') return false;
  return true;
}
function kickCampaignHasWork(c) {
  return kickCampaignActive(c) && c.drops.some(d => !d.claimed && !d.claimSuppressed && d.current < d.required);
}
function kickCampaignMatchesGame(c, gameName) {
  if (!gameName) return true;
  const needle = String(gameName).toLowerCase().replace(/[^a-z0-9]+/g,'');
  const hayA = String(c.game || '').toLowerCase().replace(/[^a-z0-9]+/g,'');
  const hayB = String(c.gameSlug || '').toLowerCase().replace(/[^a-z0-9]+/g,'');
  return hayA === needle || hayB === needle || hayA.includes(needle) || hayB.includes(needle) || needle.includes(hayA);
}

async function kickFetchCampaigns() {
  const r = await kickApi(KICK.WEB + '/drops/campaigns', { auth: false, clientToken: true, timeout: 20000 });
  if (r?.__network_error) throw new Error('Kick campaigns: ' + r.__network_error);
  if (r?.__bad || r?.__unauthorized || r?.__rate_limited) throw new Error('Kick campaigns: ' + kickErrMsg(r));
  const list = Array.isArray(r?.data) ? r.data : (Array.isArray(r) ? r : null);
  if (!list) throw new Error('Kick campaigns: unexpected response');
  const map = new Map();
  for (const c of list) {
    const n = kickNormalizeCampaign(c);
    const prev = kickCampaigns.get(n.id);
    if (prev) {
      for (const d of n.drops) {
        const pd = prev.drops.find(x => String(x.id) === String(d.id));
        if (!pd) continue;
        d.current = Math.max(d.current, pd.current || 0);
        d.claimed = !!(d.claimed || pd.claimed);
        d.progress = Math.max(d.progress || 0, pd.progress || 0);
        d.claimSuppressed = !!pd.claimSuppressed;
        d.connectUrl = pd.connectUrl || d.connectUrl;
        d.lastClaimAttempt = pd.lastClaimAttempt || 0;
      }
    }
    map.set(n.id, n);
  }
  kickCampaigns = map;
  return map;
}

async function kickResolveCategory(gameName) {
  const slug = String(gameName || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!slug) return null;
  const r = await kickApi(KICK.API_V1 + '/subcategories/' + encodeURIComponent(slug), { auth: false, clientToken: true, timeout: 15000 });
  if (r && !r.__bad && !r.__network_error && !r.__notfound && !r.__unauthorized) {
    const id = r.id ?? r?.data?.id;
    const name = r.name ?? r?.data?.name ?? gameName;
    const realSlug = r.slug ?? r?.data?.slug ?? slug;
    if (id != null) return { id: Number(id), slug: String(realSlug), name: String(name) };
  }
  const sr = await kickApi(KICK.SITE + '/api/v1/subcategories?search=' + encodeURIComponent(gameName), { auth: false, clientToken: true, timeout: 15000 });
  const list = Array.isArray(sr?.data) ? sr.data : (Array.isArray(sr) ? sr : []);
  const needle = String(gameName).toLowerCase().replace(/[^a-z0-9]+/g,'');
  for (const item of list) {
    const s = String(item.slug || '').toLowerCase();
    const n = String(item.name || '').toLowerCase().replace(/[^a-z0-9]+/g,'');
    if (s === slug || n === needle) return { id: Number(item.id), slug: item.slug, name: item.name };
  }
  return { id: null, slug, name: gameName };
}

// Campaign-specific eligible livestreams: GET /drops/campaigns/{id}/livestreams?lang_code=en
// Returns the channels actually participating in this campaign (the main campaigns
// payload's `channels` array is empty for Kick). Verified 2026-12-18: Rustmas 2026 -> 60.
async function kickCampaignLivestreams(campaignId, langCode = 'en') {
  if (!campaignId) return [];
  const url = KICK.WEB + '/drops/campaigns/' + encodeURIComponent(String(campaignId)) + '/livestreams?lang_code=' + encodeURIComponent(langCode);
  const r = await kickApi(url, { auth: false, clientToken: true, timeout: 20000 });
  if (!r || r.__bad || r.__network_error || r.__unauthorized || r.__rate_limited || r.__notfound) return [];
  const items = Array.isArray(r?.data) ? r.data : (Array.isArray(r) ? r : []);
  return items.map(x => {
    const ch = x.channel || {};
    return {
      login: String(ch.slug || ch.username || '').toLowerCase(),
      id: ch.id != null ? String(ch.id) : '',
      username: ch.username || null,
      profilePic: ch.profile_pic || null,
      livestreamId: x.id ? String(x.id) : null,
      gameName: x.category?.name || null,
      gameSlug: x.category?.slug || null,
      viewers: x.viewer_count || 0,
      title: x.title || null,
      live: true,
    };
  }).filter(x => x.login);
}

// Per-campaign eligible-channel cache (campaignId -> {at, list})
const kickCampaignLiveCache = new Map();
async function kickCampaignLivestreamsCached(campaignId, ttlMs = 60000) {
  const now = Date.now();
  const hit = kickCampaignLiveCache.get(String(campaignId));
  if (hit && now - hit.at < ttlMs) return hit.list;
  const list = await kickCampaignLivestreams(campaignId);
  kickCampaignLiveCache.set(String(campaignId), { at: now, list });
  return list;
}

async function kickLiveChannelsForCategory(category, limit = 24) {
  const catId = category?.id != null ? category.id : null;
  let items = [];
  if (catId != null) {
    const r = await kickApi(KICK.WEB + '/livestreams?limit=' + limit + '&sort=viewer_count_desc&category_id=' + encodeURIComponent(String(catId)), { auth: false, clientToken: true, timeout: 20000 });
    items = Array.isArray(r?.data) ? r.data : (Array.isArray(r?.livestreams) ? r.livestreams : []);
  }
  if (!items.length && category?.slug) {
    const r = await kickApi(KICK.SITE + '/stream/livestreams/en?limit=' + limit + '&subcategory=' + encodeURIComponent(category.slug), { auth: false, clientToken: true, timeout: 20000 });
    items = Array.isArray(r?.data) ? r.data : [];
  }
  return items.filter(x => x && x.is_live !== false).map(x => {
    const ch = x.channel || {};
    const slug = String(ch.slug || ch.username || x.slug || '').toLowerCase();
    return {
      id: String(ch.id || x.channel_id || ''),
      login: slug,
      live: true,
      viewers: x.viewer_count || 0,
      gameSlug: category?.slug || null,
      gameName: x.categories?.[0]?.name || x.subcategory?.name || category?.name || null,
      livestreamId: x.id ? String(x.id) : null,
    };
  }).filter(x => x.login);
}

async function kickChannelInfo(login) {
  const r = await kickApi(KICK.API_V2 + '/channels/' + encodeURIComponent(login), { auth: false, clientToken: true, timeout: 15000 });
  if (!r || r.__notfound || r.__network_error || r.__bad) return null;
  const ls = r.livestream || null;
  const info = {
    id: r.id != null ? String(r.id) : '',
    login: String(r.slug || login).toLowerCase(),
    live: !!(ls && ls.is_live),
    viewers: ls?.viewer_count || 0,
    gameName: ls?.categories?.[0]?.name || ls?.subcategory?.name || null,
    gameSlug: ls?.categories?.[0]?.slug || ls?.subcategory?.slug || null,
    playbackUrl: r.playback_url || null,
    livestreamId: ls?.id != null ? String(ls.id) : null,
  };
  // Enrich with /api/v2/channels/{slug}/info (no-store per brief).
  try {
    const u = KICK.API_V2 + '/channels/' + encodeURIComponent(login) + '/info';
    const r2 = await fetch(u, { headers: kickHeaders(u, { auth: false, clientToken: true }), cache: 'no-store', signal: AbortSignal.timeout(15000) });
    const j = await r2.json().catch(() => null);
    if (j && typeof j === 'object') {
      if (j.id != null) info.id = String(j.id);
      if (j.livestream && typeof j.livestream === 'object') {
        if (j.livestream.id != null) info.livestreamId = String(j.livestream.id);
        if (j.livestream.viewer_count != null) info.viewers = j.livestream.viewer_count;
      }
      if (j.category && j.category.slug) { info.gameSlug = info.gameSlug || j.category.slug; info.gameName = info.gameName || j.category.name; }
      if (typeof j.is_live === 'boolean' && !j.is_live) { info.live = false; info.livestreamId = null; }
    }
  } catch {}
  return info;
}

async function kickGetWatchIntervalMs() {
  const now = Date.now();
  if (now - kickSettingsCache.at < KICK.SETTINGS_CACHE_MS) return kickSettingsCache.intervalMs;
  const r = await kickApi(KICK.SETTINGS, { auth: false, clientToken: true, timeout: 15000 });
  let sec = KICK.WATCH_EVENT_DEFAULT_MS / 1000;
  const v = r?.events?.['tracking.user.watch.livestream']?.interval
    ?? r?.data?.events?.['tracking.user.watch.livestream']?.interval;
  if (Number.isFinite(Number(v)) && Number(v) > 0) sec = Number(v);
  const ms = Math.max(KICK.WATCH_EVENT_MIN_MS, Math.min(KICK.WATCH_EVENT_MAX_MS, Math.round(sec * 1000)));
  kickSettingsCache = { intervalMs: ms, at: now };
  return ms;
}

async function kickFetchProgress() {
  if (!kickToken) return { ok: false, reason: 'no-token' };
  const r = await kickApi(KICK.WEB + '/drops/progress', { auth: true, clientToken: true, timeout: 20000 });
  if (r?.__unauthorized) return { ok: false, reason: 'unauthorized', detail: r.body };
  if (r?.__rate_limited) return { ok: false, reason: 'rate-limited' };
  if (r?.__network_error || r?.__bad) return { ok: false, reason: kickErrMsg(r), detail: r.body || r.text };
  const list = Array.isArray(r?.data) ? r.data : (Array.isArray(r) ? r : []);
  const byReward = new Map();
  for (const camp of list) {
    for (const rw of (camp.rewards || [])) {
      if (rw && rw.id != null) byReward.set(String(rw.id), { ...rw, campaignId: camp.id, campaignName: camp.name });
    }
  }
  let changed = false;
  for (const c of kickCampaigns.values()) {
    for (const d of c.drops) {
      const p = byReward.get(String(d.id));
      if (!p) continue;
      const required = Math.max(1, Number(d.required || p.required_units || 0));
      const progress = Math.max(0, Math.min(1, Number(p.progress || 0)));
      const mins = Math.round(progress * required);
      if (mins > d.current) { d.current = mins; changed = true; }
      d.progress = progress;
      if (p.claimed === true && !d.claimed) { d.claimed = true; changed = true; }
      if (p.connect_url) d.connectUrl = p.connect_url;
      if (p.required_units) d.required = Math.max(d.required, Math.round(Number(p.required_units)));
      // Keep claim_id if API ever returns it (only send if present).
      if (p.claim_id) d.claimId = String(p.claim_id);
    }
  }
  return { ok: true, changed, count: byReward.size };
}

async function kickClaimReward(camp, drop) {
  if (!kickToken) return { ok: false, error: 'auth required', manual: true };
  if (drop.claimed || drop.claimSuppressed) return { ok: false, error: 'not-claimable' };
  const now = Date.now();
  if (now - (drop.lastClaimAttempt || 0) < KICK.CLAIM_COOLDOWN_MS) return { ok: false, error: 'cooldown' };
  drop.lastClaimAttempt = now;
  const body = { campaign_id: String(camp.id), reward_id: String(drop.id) };
  if (drop.claimId) body.claim_id = String(drop.claimId); // only if Kick returned one
  const r = await kickApi(KICK.WEB + '/drops/claim', { auth: true, clientToken: true, timeout: 20000, method: 'POST', body });
  if (r && !r.__bad && !r.__unauthorized && !r.__network_error && !r.__rate_limited && !r.__notfound) {
    // success payloads vary; treat any 2xx JSON as success unless explicitly rejected
    if (r.success === false || r.error) {
      // fall through to error handling
    } else {
      drop.claimed = true;
      return { ok: true };
    }
  }
  const bodyObj = r?.body && typeof r.body === 'object' ? r.body : (r && typeof r === 'object' && !r.__bad ? r : null);
  const connectUrl = bodyObj?.connect_url || bodyObj?.data?.connect_url || null;
  const code = bodyObj?.code || bodyObj?.error?.code || bodyObj?.error || null;
  if (connectUrl || code === 'INVALID_CLAIM' || (r?.__bad && r.status >= 400 && r.status < 500)) {
    if (connectUrl) {
      drop.claimSuppressed = true;
      drop.connectUrl = connectUrl;
      return { ok: false, error: 'connect_required', connectUrl, suppressed: true };
    }
    return { ok: false, error: (typeof code === 'string' ? code : ('http ' + (r?.status || '4xx'))), detail: bodyObj || r?.body };
  }
  return { ok: false, error: kickErrMsg(r), detail: r?.body };
}

async function kickClaimPass() {
  if (!kickToken) return { claimed: 0, suppressed: 0 };
  let claimed = 0, suppressed = 0;
  for (const c of kickCampaigns.values()) {
    if (!kickCampaignActive(c)) continue;
    for (const d of c.drops) {
      if (d.claimed || d.claimSuppressed) continue;
      if (d.required > 0 && d.current < d.required) continue;
      const res = await kickClaimReward(c, d);
      if (res.ok) { claimed++; kickLogEvent(GLYPH.check + ' claimed ' + (d.reward || d.name) + ' (' + c.name + ')'); }
      else if (res.suppressed) { suppressed++; kickLogEvent('! ' + (d.reward || d.name) + ': link account to claim -> ' + res.connectUrl); }
      else if (res.error && res.error !== 'cooldown' && res.error !== 'not-claimable' && debug) {
        kickLogEvent('claim ' + (d.reward || d.name) + ': ' + res.error);
      }
    }
  }
  return { claimed, suppressed };
}

async function kickPickChannelForGame(game) {
  const all = [...kickCampaigns.values()].filter(c => kickCampaignMatchesGame(c, game));
  const active = all.filter(kickCampaignActive);
  const workable = active.filter(kickCampaignHasWork);
  if (!active.length) return { channel: null, campaign: null, reason: 'no active Kick drops for this game', active: [], workable: [] };
  const category = await kickResolveCategory(game || active[0].gameSlug || active[0].game);
  // Kick drops are per-campaign: eligible channels come from the campaign's own
  // livestreams endpoint (the campaigns payload's channels[] is empty). Fall back
  // to the category feed only if the campaign has no eligible livestreams.
  const pickCampaign = workable[0] || active[0];
  let eligible = [];
  if (pickCampaign && pickCampaign.id) {
    eligible = await kickCampaignLivestreamsCached(pickCampaign.id, 60000);
  }
  let live = eligible.length ? eligible : (category ? await kickLiveChannelsForCategory(category, 24) : []);
  // Preferred: a live channel from the eligible list (campaign allowlist if present).
  const allow = new Set();
  for (const c of workable.length ? workable : active) for (const s of (c.allowChannels || [])) allow.add(String(s).toLowerCase());
  let picked = null;
  if (allow.size) picked = live.find(ch => allow.has(ch.login)) || null;
  if (!picked) picked = live.slice().sort((a,b)=>(b.viewers||0)-(a.viewers||0))[0] || null;
  // Enrich with channel info for livestreamId (needed by WS watch protocol).
  let info = null;
  if (picked) {
    info = await kickChannelInfo(picked.login);
    if (info) picked = { ...picked, ...info, login: info.login || picked.login };
    // Normalize: the WS watch loop checks pick.channel.channelId + livestreamId.
    // kickCampaignLivestreams gives `id` (channel id) and kickChannelInfo gives `id`,
    // so expose them as channelId too (otherwise the loop thinks no channel is eligible).
    if (picked) {
      picked.channelId = String(picked.channelId || picked.id || info?.id || '');
      if (picked.livestreamId) picked.livestreamId = String(picked.livestreamId);
    }
  }
  // Eligibility: if category known, ensure live channel is in same category when info says so.
  if (picked && category?.slug && picked.gameSlug && String(picked.gameSlug).toLowerCase() !== String(category.slug).toLowerCase()) {
    // stream switched category; treat as not eligible
    picked = null; info = null;
  }
  const reason = picked ? null : (eligible.length ? 'no eligible campaign channel is live right now' : (workable.length ? 'no eligible live Kick channel right now' : 'all active Kick drops for this game are claimed/suppressed'));
  return { channel: picked, campaign: pickCampaign, reason, active, workable, category, liveCount: live.length, eligibleCount: eligible.length };
}

async function kickScanGame(game) {
  kickStatusLine = 'scanning Kick for ' + (game || 'all games') + '...';
  kickCampaignError = null;
  try {
    kickToken = kickToken || loadKickToken();
    await kickFetchCampaigns();
    const pick = await kickPickChannelForGame(game);
    kickLastPick = pick;
    // update watch map
    const seen = new Set();
    if (pick.channel) {
      const ch = pick.channel;
      seen.add(ch.login);
      const st = kickWatch.get(ch.login) || { login: ch.login, watchedThisSession: 0, mining: false };
      Object.assign(st, {
        live: !!ch.live,
        viewers: ch.viewers || 0,
        gameName: ch.gameName || game || null,
        gameSlug: ch.gameSlug || pick.category?.slug || null,
        channelId: ch.id ? String(ch.id) : null,
        livestreamId: ch.livestreamId ? String(ch.livestreamId) : null,
        lastSeenAt: Date.now(),
      });
      kickWatch.set(ch.login, st);
    }
    for (const [k, st] of [...kickWatch.entries()]) {
      if (!seen.has(k)) {
        // mark missing as offline (failover will pick another)
        st.live = false;
        // keep entry for UI but stop mining
        st.mining = false;
        kickWatch.delete(k);
      }
    }
    if (!pick.active.length) kickCampaignError = 'no active Kick drops for ' + (game || 'this game');
    else if (!kickToken) kickStatusLine = pick.channel ? ('ready: ' + pick.channel.login + ' (auth needed for progress/claim)') : pick.reason;
    else kickStatusLine = pick.channel ? ('watching ' + pick.channel.login) : pick.reason;
    if (!kickToken) kickLogEvent('Kick progress/claim needs auth: --kick-login opens the login page, then --kick-token <session_token>');
    return true;
  } catch (e) {
    kickCampaignError = e.message;
    kickStatusLine = 'Kick scan failed';
    if (debug) console.error(C.dim('[kick] scan error: ' + (e.stack || e.message)));
    return false;
  }
}

async function kickRefreshProgressAndClaim() {
  if (!kickToken) return;
  const prog = await kickFetchProgress();
  if (!prog.ok) {
    if (prog.reason === 'unauthorized') {
      kickCampaignError = 'Kick auth rejected (token expired/invalid). Re-run --kick-login then --kick-token.';
      kickStatusLine = 'auth required';
    } else if (debug) {
      kickLogEvent('progress unavailable: ' + prog.reason);
    }
    return;
  }
  if (prog.changed) kickLogEvent('progress updated (' + prog.count + ' rewards tracked)');
  await kickClaimPass();
}

function renderKickSection(serviceBadge = true) {
  const T = KICK_THEME;
  const out = [];
  if (serviceBadge) out.push(RULEWithTheme(T, `KICK${gameArg ? '  ·  ' + gameArg : ''}`));
  const camps = [...kickCampaigns.values()].filter(c => kickCampaignMatchesGame(c, gameArg));
  const active = camps.filter(kickCampaignActive);
  const picked = kickLastPick;
  const ch = picked?.channel;
  if (ch) {
    const st = kickWatch.get(ch.login);
    const liveMark = st?.mining ? T.green(GLYPH.live) : T.accent(GLYPH.live);
    const viewers = ch.viewers ? T.dim('  ·  ' + ch.viewers.toLocaleString() + ' viewers') : '';
    out.push(`  ${liveMark}  ${T.bold(ch.login)}${viewers}  ${ch.live ? T.green('live') : T.dim('offline')}`);
    if (picked.campaign) out.push(`     ${T.dim('campaign')}  ${truncate(String(picked.campaign.name || shortId(picked.campaign.id)), 44)}`);
    if (kickAccount?.username) out.push(`     ${T.dim('account')}   ${truncate(kickAccount.username, 40)}`);
    if (st?.watchError) out.push(`     ${T.yellow('watch')}     ${truncate(String(st.watchError), 60)}`);
  } else {
    out.push(`  ${T.yellow(GLYPH.dot)}  ${T.dim(kickCampaignError || kickStatusLine || 'no active drops')}`);
  }
  if (!active.length) {
    out.push(`  ${T.dim('no active Kick drops for this game right now')}`);
    return out;
  }
  // Only render the campaign that was picked (avoid duplicating the same campaign
  // twice — one for the picked block and one for the campaign list).
  const toShow = (picked?.campaign && active.some(c => String(c.id) === String(picked.campaign.id)))
    ? [picked.campaign] : active.slice(0, 3);
  for (const c of toShow) {
    if (!picked?.campaign || String(c.id) !== String(picked?.campaign?.id)) {
      out.push(`  ${T.dim('campaign')}  ${T.bold(truncate(String(c.name || shortId(c.id)), 46))}`);
    }
    for (const d of c.drops) {
      const pct = d.required > 0 ? Math.round(100 * Math.min(1, (d.current || 0) / d.required)) : 0;
      const barW = 18;
      const filled = Math.round((barW * pct) / 100);
      const bar = T.accent('█'.repeat(filled)) + T.dim('░'.repeat(barW - filled));
      const state = d.claimed ? T.green('  claimed') : (d.claimSuppressed ? T.yellow('  link required') : '');
      out.push(`  ${bar} ${String(pct).padStart(3)}%  ${truncate(String(d.reward || d.name || shortId(d.id)), 30).padEnd(31)}${T.dim(String(d.current || 0) + '/' + d.required + 'm')}${state}`);
      if (d.claimSuppressed && d.connectUrl) out.push(`     ${T.yellow('→ link account:')} ${T.dim(String(d.connectUrl))}`);
    }
  }
  if (!kickToken) out.push(`  ${T.dim('auth needed for progress/claim →')} ${T.accent('node index.js --kick --kick-login')} ${T.dim('then --kick-token <session_token>')}`);
  const recent = kickEventsLog.slice(-3);
  if (recent.length) {
    out.push('');
    out.push(`  ${T.dim('RECENT')}`);
    for (const e of recent) out.push(`  ${T.dim('·')}  ${truncateAnsi(e.msg, termWidth() - 6)}`);
  }
  return out;
}

// Draw a boxed, full-width panel for one service.
//   ╭─ TWITCH ─────────────...─────────╮
//   │ body line ...                     │
//   ╰───────────────────────────────────╯
// body lines are already ANSI-coloured strings of visible width <= innerW.
function boxPanel(title, accentFn, bodyLines, outerW, maxBodyLines = 0) {
  const out = [];
  const headTxt = ` ${title} `;
  const left = `  ╭─`;
  const fill = Math.max(0, outerW - stripAnsi(left).length - 1 - stripAnsi(headTxt).length - 1);
  out.push(C.dim(left) + accentFn(C.bold(headTxt)) + C.dim('─'.repeat(fill) + '╮'));
  const innerW = outerW - 6; // '  │ ' + content + ' │'
  // Fit-to-terminal: trim trailing (least important) lines if the panel would
  // be taller than the screen budget (keeps the top: GOAL, MINING, DROPS).
  let body = bodyLines;
  if (maxBodyLines > 0 && bodyLines.length > maxBodyLines) {
    body = bodyLines.slice(0, maxBodyLines);
    if (body.length >= 1) body = body.slice(0, -1).concat([C.dim('… (more below — enlarge the terminal to see the rest)')]);
  }
  for (const raw of body) {
    const line = truncateAnsi(String(raw), innerW);
    const pad = Math.max(0, innerW - stripAnsi(line).length);
    out.push(C.dim('  │ ') + line + ' '.repeat(pad) + C.dim(' │'));
  }
  out.push(C.dim('  ╰' + '─'.repeat(Math.max(0, outerW - 4)) + '╯'));
  return out;
}

function renderAllServicesDashboard() {
  const hasKick = services.includes('kick');
  const hasTwitch = services.includes('twitch');
  const outerW = termWidth();
  const innerW = outerW - 6;
  // Render a body at the inner width so its own rules/columns fit the box.
  const renderAtWidth = (w, fn) => {
    const saved = process.env.COLUMNS;
    process.env.COLUMNS = String(w);
    let res;
    try { res = fn(); } finally {
      if (saved === undefined) delete process.env.COLUMNS; else process.env.COLUMNS = saved;
    }
    return Array.isArray(res) ? res : String(res).split('\n');
  };
  const meta = [
    accountLogin && C.dim(accountLogin),
    C.dim(`v${VERSION}`),
    C.dim(`up ${humanMins(Math.floor((Date.now() - startedAt) / 60000))}`),
  ].filter(Boolean).join(C.dim('  ·  '));
  const out = [''];
  const rowsMax = (process.stdout.rows && process.stdout.rows > 0 ? process.stdout.rows : 40);
  if (!dualMode) {
    // Single service: same boxed window, one panel.
    const maxBody = Math.max(6, rowsMax - 3 /*banner*/ - 2 /*box borders*/);
    if (hasKick && !hasTwitch) {
      out.push(lineLR(`  ${C.bold('⛏  PURPLE PICKAXE')}  ${KICK_THEME.accent('KICK')}`, meta));
      out.push(...boxPanel('KICK', KICK_THEME.accent, renderAtWidth(innerW, () => renderKickSection(false)), outerW, maxBody));
      return out.join('\n');
    }
    out.push(lineLR(`  ${C.bold('⛏  PURPLE PICKAXE')}  ${TWITCH_THEME.accent('TWITCH')}`, meta));
    out.push(...boxPanel('TWITCH', TWITCH_THEME.accent, renderAtWidth(innerW, () => renderDashboard({ suppressHeader: true })), outerW, maxBody));
    return out.join('\n');
  }
  // Dual mode: two clearly separated windows.
  out.push(lineLR(`  ${C.bold('⛏  PURPLE PICKAXE')}  ${TWITCH_THEME.accent('TWITCH')} ${C.dim('+')} ${KICK_THEME.accent('KICK')}`, meta));
  const wide = outerW >= 140;
  // Height budget: keep the whole frame inside the terminal so the live redraw
  // never has to scroll (alt-screen: content beyond rows scrolls the view).
  const footerLines = 2; // blank + status line
  if (wide) {
    const colW = Math.floor((outerW - 1) / 2);
    const colInner = colW - 6;
    const maxBody = Math.max(6, rowsMax - 3 /*banner*/ - footerLines - 2 /*box borders*/);
    const tw = hasTwitch ? renderAtWidth(colInner, () => renderDashboard({ suppressHeader: true })) : [];
    const ks = hasKick ? renderAtWidth(colInner, () => renderKickSection(false)) : [];
    const twBox = boxPanel('TWITCH', TWITCH_THEME.accent, tw, colW, maxBody);
    const ksBox = boxPanel('KICK', KICK_THEME.accent, ks, colW, maxBody);
    const n = Math.max(twBox.length, ksBox.length);
    for (let i = 0; i < n; i++) {
      const a = truncateAnsi(twBox[i] || '', colW);
      const b = truncateAnsi(ksBox[i] || '', colW);
      out.push(a + ' '.repeat(Math.max(0, colW - stripAnsi(a).length)) + ' ' + b);
    }
  } else {
    const nPanels = (hasTwitch ? 1 : 0) + (hasKick ? 1 : 0);
    const maxBody = Math.max(6, Math.floor((rowsMax - 3 - footerLines) / Math.max(1, nPanels)) - 2);
    if (hasTwitch) out.push(...boxPanel('TWITCH', TWITCH_THEME.accent, renderAtWidth(innerW, () => renderDashboard({ suppressHeader: true })), outerW, maxBody));
    if (hasKick) out.push(...boxPanel('KICK', KICK_THEME.accent, renderAtWidth(innerW, () => renderKickSection(false)), outerW, maxBody));
  }
  out.push('');
  out.push(lineLR(
    `  ${TWITCH_THEME.accent('Twitch')} ${C.dim('·')} ${C.dim(statusLine)}`,
    `${KICK_THEME.accent('Kick')} ${C.dim('·')} ${C.dim(kickStatusLine)}`
  ));
  return out.join('\n');
}

function RULEWithTheme(T, label) {
  const width = termWidth();
  const head = `  [${stripAnsi(T.accent(label))}]  `;
  return T.accent(head + '─'.repeat(Math.max(0, width - stripAnsi(head).length)));
}

function errorPanel(what, why, fix) {
  const lines = [C.red(C.bold('✖ ' + what)), ''];
  for (const [label, text] of [['why', why], ['fix', fix]]) {
    let cur = '';
    const words = String(text).split('\n').join(' \n ').split(' ');
    const wrapped = [];
    for (const word of words) {
      if ((cur + ' ' + word).trim().length > 72) { wrapped.push(cur.trim()); cur = word; }
      else cur += (cur ? ' ' : '') + word;
    }
    wrapped.push(cur.trim());
    wrapped.forEach((l, i) => lines.push((i === 0 ? C.yellow(label + '   ') : '      ') + l));
  }
  const width = Math.max(...lines.map(l => l.replace(/\x1b\[[0-9;]*m/g, '').length)) + 2;
  console.error(C.red('╭' + '─'.repeat(width) + '╮'));
  lines.forEach(l => console.error(C.red('│ ' + l + ' '.repeat(Math.max(0, width - 1 - l.replace(/\x1b\[[0-9;]*m/g, '').length)) + '│')));
  console.error(C.red('╰' + '─'.repeat(width) + '╯'));
}

// picker
async function interactivePicker() {
  let follows = [];
  const r = await gqlPersisted('eecf815273d3d949e5cf0085cc5084cd8a1b5b7b6f7990cf43cb0beadf546907', 'ChannelFollows', { limit: 100, order: 'ASC' });
  for (const e of r?.data?.user?.follows?.edges || []) if (e?.node?.login) follows.push(e.node.login);
  if (!follows.length) {
    if (!isTTY) return { list: [], manual: false };
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise(res => rl.question('Channel(s) to mine: ', res)).finally(() => rl.close());
    return { list: answer.split(',').map(s => s.trim().toLowerCase()).filter(Boolean), manual: true };
  }
  if (!isTTY || jsonOut) { console.log('Followed: ' + follows.join(', ')); process.exit(0); }
  const selected = new Set();
  let cursor = 0, scroll = 0;
  const VIEW = 15;
  console.log(C.bold('\n  Pick channels') + C.dim('  (↑/↓ move · space select · a all · enter start · esc auto)'));
  const draw = () => {
    process.stdout.write('\x1b[J');
    follows.slice(scroll, scroll + VIEW).forEach((f, i) => {
      const idx = scroll + i;
      const sel = selected.has(f);
      process.stdout.write('\n  ' + (idx === cursor ? C.cyan('❯ ') : '  ') + (sel ? C.green('[×]') : C.dim('[ ]')) + ' ' + (sel ? C.bold(f) : f));
    });
    if (follows.length > VIEW) process.stdout.write(C.dim(`\n  ${cursor + 1}/${follows.length}`));
  };
  draw();
  return await new Promise((resolve) => {
    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    const done = (list, manual) => {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.stdin.removeListener('keypress', onKey);
      console.log('');
      resolve({ list, manual });
    };
    const onKey = (str, key) => {
      if (key.name === 'up') { cursor = Math.max(0, cursor - 1); scroll = Math.min(scroll, cursor); draw(); }
      else if (key.name === 'down') { cursor = Math.min(follows.length - 1, cursor + 1); scroll = Math.max(scroll, cursor - VIEW + 1); draw(); }
      else if (key.name === 'space') { const f = follows[cursor]; selected.has(f) ? selected.delete(f) : selected.add(f); draw(); }
      else if (key.name === 'a') { follows.forEach(f => selected.add(f)); draw(); }
      else if (key.name === 'escape') { done([], false); }
      else if (key.name === 'return' || key.name === 'enter') { done([...selected], true); }
      else if (key.ctrl && key.name === 'c') { done(null, false); }
    };
    process.stdin.on('keypress', onKey);
  });
}

// main
async function verifyToken() {
  const r = await gqlQuery('query { currentUser { id login } }');
  if (r?.__unauthorized) authFail('login check');
  if (r?.__network_error) { errorPanel('Cannot reach Twitch', `Network error: ${r.__network_error}`, 'Check your internet connection.'); browserShutdown(); releasePidLock(); process.exit(1); }
  if (r?.errors || !r?.data?.currentUser) { errorPanel('Login check failed', JSON.stringify(r?.errors || r).slice(0, 160), 'Re-copy the auth-token cookie.'); browserShutdown(); releasePidLock(); process.exit(1); }
  userId = r.data.currentUser.id;
  accountLogin = r.data.currentUser.login;
  return r.data.currentUser.login;
}

// Build the channel drops query with/without extended fields so a Twitch
// schema change to any one field can't blank out drop tracking entirely.
function buildChannelDropsQuery(withExtended) {
  return `query($channelID: ID!) {
  channel(id: $channelID) {
    id
    viewerDropCampaigns {
      id
      name
      status
      endAt${withExtended ? '\n      allow { isEnabled channels { id } }' : ''}
      game { id displayName }
      timeBasedDrops {
        id
        name
        requiredMinutesWatched${withExtended ? '\n        requiredSubs' : ''}
        endAt
        self { currentMinutesWatched isClaimed dropInstanceID }
        benefitEdges { benefit { name } }
      }
    }
  }
}`;
}
let extChannelDropsSupported = true;
const dropTierSort = (a, b) => {
  const ar = a?.requiredMinutesWatched || 0, br = b?.requiredMinutesWatched || 0;
  return ar !== br ? ar - br : String(a?.id || '').localeCompare(String(b?.id || ''));
};
function campaignEnded(c) {
  if (!c) return true;
  const s = typeof c.status === 'string' ? c.status.toUpperCase() : '';
  if (s === 'EXPIRED' || s === 'DELETED') return true;
  const end = c.endAt || c.endsAt;
  if (end) { const e = Date.parse(end); if (!isNaN(e) && e <= Date.now()) return true; }
  return false;
}

// Fetch the campaigns that can actually be collected on a specific channel.
//
// Two sources are merged:
//   1. inventory.dropCampaignsInProgress — campaigns already being farmed.
//      Twitch's viewerDropCampaigns OMITS these, so relying on it alone hid
//      team drops like "Team hJune Turret" that were active on blooprint.
//   2. channel.viewerDropCampaigns — newly available / sitewide campaigns.
// A campaign qualifies when the channel is live, the live game matches, and
// the channel passes the campaign allowlist (when one is set).
async function fetchChannelDrops(login, chInfo) {
  let info = chInfo;
  if (!info) {
    const live = await checkLive([login]);
    info = live.get(login) || null;
  }
  let cid = info?.id;
  if (!cid) {
    const chanRes = await gqlQuery(`{ user(login: "${login}") { id } }`);
    cid = chanRes?.data?.user?.id;
  }
  if (!cid) return null;
  if (!info) info = { id: cid, live: false, gameId: null, gameName: null };

  const out = new Map();

  // 1) in-progress campaigns (inventory) that are collectable on this channel.
  // For an offline channel we can't compare the live game, but an allowlist
  // that includes the channel is enough to show its progress (earning paused).
  for (const camp of inventory.values()) {
    const here = info.live
      ? campaignMatchesChannel(camp, info)
      : campaignAllowlistIncludes(camp, cid);
    if (!here) continue;
    out.set(camp.id, { ...camp, allowedOnChannel: true, activeHere: info.live, source: 'inventory' });
  }

  // 2) campaigns Twitch advertises for this channel (sitewide / newly started)
  const useExtended = extChannelDropsSupported;
  let res = await gqlQuery(useExtended ? buildChannelDropsQuery(true) : buildChannelDropsQuery(false), { channelID: cid });
  if (useExtended && res?.errors && !res?.data?.channel?.viewerDropCampaigns) {
    extChannelDropsSupported = false;
    res = await gqlQuery(buildChannelDropsQuery(false), { channelID: cid });
  }
  // The web client's viewer feed can be empty while the TV client still sees
  // the campaign (notably new/sitewide drops). Try TV before giving up.
  if (!(res?.data?.channel?.viewerDropCampaigns || []).length) {
    const tvToken = loadTvToken();
    if (tvToken) {
      const tvHeaders = {
        'Client-Id': TV_CLIENT_ID,
        'Authorization': `OAuth ${tvToken}`,
        'X-Device-Id': clientId_fp.deviceId,
        'User-Agent': TV_UA,
      };
      const tvRes = await gqlQuery(extChannelDropsSupported ? buildChannelDropsQuery(true) : buildChannelDropsQuery(false), { channelID: cid }, tvHeaders);
      if ((tvRes?.data?.channel?.viewerDropCampaigns || []).length) res = tvRes;
    }
  }
  const campaigns = res?.data?.channel?.viewerDropCampaigns || [];
  for (const c of campaigns) {
    if (!c.timeBasedDrops?.length || campaignEnded(c)) continue;
    const liveDrops = c.timeBasedDrops.filter(d => !(d.endAt && !isNaN(Date.parse(d.endAt)) && Date.parse(d.endAt) <= Date.now()));
    if (!liveDrops.length) continue;
    if (out.has(c.id)) continue; // inventory version already has fresher progress
    const norm = normalizeCampaign({ ...c, timeBasedDrops: liveDrops }, false);
    if (!info.live) continue;
    if (!campaignGameMatches(norm, info)) continue;
    if (norm.allowEnabled && norm.allowChannelIds.length && !norm.allowChannelIds.map(String).includes(String(cid))) continue;
    norm.allowedOnChannel = true;
    norm.activeHere = true;
    norm.source = 'channel';
    out.set(c.id, norm);
  }

  return [...out.values()];
}

let earnedLedgerAt = 0;
// Refresh the earned-reward catalog. Cheap enough to run each cycle, but gated
// to at most once per 90s in long-running modes so it never spams the API.
async function refreshEarned(force = false) {
  if (!force && earnedLoaded && Date.now() - earnedLedgerAt < 90000) return earnedLoaded;
  const ok = await fetchEarnedRewards();
  if (ok) earnedLedgerAt = Date.now();
  else if (!earnedLoaded) await fetchEarnedLedger();
  if (earnedLoaded && !earnedLedgerAt) earnedLedgerAt = Date.now();
  return earnedLoaded;
}

async function pollCycle() {
  await refreshEarned();
  const ok = await fetchInventory();
  campaignError = ok ? null : 'inventory poll failed';
  // Game mode keeps its own per-channel view (only this game's campaigns).
  // Refreshing it here would pull in unrelated games from the channel.
  if (gameMode) { syncGameCampaigns(); return ok; }
  // Populate per-channel active drops for watched channels. Offline channels
  // still get their allowlisted campaigns so a manual target keeps showing
  // progress (paused) instead of vanishing.
  for (const [login, st] of watch) {
    if (!st.live) st.mining = false;
    const info = st.live
      ? { id: st.channelId, live: true, gameId: st.gameId, gameName: st.gameName }
      : (st.channelId ? { id: st.channelId, live: false, gameId: null, gameName: null } : null);
    try { st.channelCampaigns = info ? await fetchChannelDrops(login, info) : null; }
    catch { st.channelCampaigns = null; }
  }
  return ok;
}

// Manual mode should show the requested channel(s) even when offline, with the
// campaigns they're allowlisted for. Auto mode only shows live channels.
async function syncManualChannels() {
  if (!channelList) return;
  const logins = channelList.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const lives = await checkLive(logins);
  for (const login of logins) {
    const info = lives.get(login) || null;
    const st = watch.get(login) || { login, watchedThisSession: 0 };
    if (info) {
      st.channelId = info.id;
      st.live = info.live;
      st.gameId = info.gameId;
      st.gameName = info.gameName;
      if (!info.live) { st.mining = false; st.gameName = null; st.gameId = null; }
    }
    try { st.channelCampaigns = await fetchChannelDrops(login, info); }
    catch { st.channelCampaigns = null; }
    watch.set(login, st);
  }
}

async function main() {
  if (args.length === 0) {
    console.log(TWITCH_THEME.accent(TWITCH_THEME.bold('? purple-pickaxe')) + C.dim(`  v${VERSION}`));
    console.log('');
    console.log(`  ${C.cyan('?')} node index.js                  ${C.dim('auto: watch allowed live channels (Twitch default)')}`);
    console.log(`  ${C.cyan('?')} node index.js --game rust      ${C.dim('collect every drop for a game (Twitch)')}`);
    console.log(`  ${C.cyan('?')} node index.js --kick --game rust ${C.dim('mine Kick drops for a game')}`);
    console.log(`  ${C.cyan('?')} node index.js --twitch --kick --game rust ${C.dim('mine both')}`);
    console.log(`  ${C.cyan('?')} node index.js --login           ${C.dim('one-time browser login')}`);
    console.log(`  ${C.cyan('?')} node index.js --help            ${C.dim('all options')}`);
    process.exit(0);
  }
  const kickTokenArg = argValue('--kick-token');
  if (kickTokenArg) { saveKickToken(kickTokenArg); kickToken = kickTokenArg; if (!quiet && !jsonOut) console.log(KICK_THEME.green('[ok]') + ' Kick token saved'); }
  else kickToken = loadKickToken();

  if (kickLoginMode) {
    await kickLoginCookie();
    // if only logging in, exit; if also mining, continue
    if (!services.includes('kick') || (!gameArg && !oneshot && !wantTwitch)) process.exit(0);
  }

  // Kick-only mode never requires Twitch auth.
  const needsTwitch = services.includes('twitch');
  if (hasFlag('--login') && needsTwitch) {
    const bin = chromeBinary();
    if (!bin) { console.error('No Chrome found'); process.exit(1); }
    console.log(C.cyan('Opening Twitch login - log in and close the window'));
    const profile = CHROME_PROFILE;
    const loginProc = spawn(bin, [`--user-data-dir=${profile}`, '--start-maximized', '--no-first-run', 'https://www.twitch.tv/login'], { stdio: 'ignore' });
    loginProc.on('exit', () => { console.log(C.green('?') + ' session saved'); process.exit(0); });
    return;
  }
  const tokenArg = argValue('--token');
  if (tokenArg) { saveToken(tokenArg); token = tokenArg; if (!quiet && !jsonOut) console.log(C.green('?') + ' token saved'); }
  else if (needsTwitch) token = loadToken();
  if (needsTwitch && !token) {
    errorPanel('No Twitch auth token found', 'Twitch needs the auth-token cookie.', 'twitch.tv ? F12 ? Application ? Cookies ? copy "auth-token", then:\n  node index.js --twitch --token "TOKEN"');
    process.exit(1);
  }
  if (!serviceFlagsExplicit && !quiet && !jsonOut) console.log(C.dim('note: no service flag given - defaulting to Twitch (use --kick or --twitch --kick to change)'));
  if (needsTwitch) {
    initFingerprint();
    await refreshClientVersion();
    const login = await verifyToken();
    if (!quiet && !jsonOut) console.log(C.green('?') + ` logged in as ${C.bold(login)}`);
  }
  if (catalogMode) {
    if (!needsTwitch) { console.error('--catalog is currently Twitch-only; use --twitch --catalog'); process.exit(1); }
    await refreshEarned(true);
    if (!earnedLoaded) { errorPanel('Could not load reward catalog', 'earnedDropRewards returned nothing.', 'Re-run, or check the auth token.'); process.exit(1); }
    const missing = missingTeamDrops().filter(m => !earnedLedger.has(m.customId));
    if (jsonOut) {
      console.log(JSON.stringify({ services, collected: [...earnedLedger.entries()].map(([id, name]) => ({ id, name })), missingTeamDrops: missing }, null, 2));
    } else {
      const out = [];
      out.push('');
      out.push(TWITCH_THEME.accent(TWITCH_THEME.bold('⛏  PURPLE PICKAXE')) + C.dim(`  ·  catalog  ·  ${accountLogin || ''}`));
      out.push(rule(`COLLECTED  ·  ${earnedLedger.size} rewards`));
      for (const [id, name] of [...earnedLedger.entries()].sort((a, b) => String(a[1] || '').localeCompare(String(b[1] || '')))) {
        out.push(`  ${C.green('?')}  ${truncate(String(name || id), 34).padEnd(35)}${C.dim(id.slice(0, 40))}`);
      }
      out.push('');
      out.push(rule('MISSING  ·  inferred'));
      if (missing.length) for (const m of missing) out.push(`  ${C.yellow('?')}  ${C.bold('team slot ' + m.slot)}  ${C.dim(m.customId)}`);
      else out.push(`  ${C.dim('nothing missing in a known team block')}`);
      console.log(out.join('\n'));
    }
    process.exit(0);
  }

  // Kick discovery can run with no auth (public web endpoint).
  if (services.includes('kick')) {
    if (kickToken) {
      const v = await kickVerifyAuth(kickToken);
      if (v.ok) {
        if (!quiet && !jsonOut) console.log(KICK_THEME.green('[ok]') + ' kick authed as ' + C.bold(v.account.username || v.account.id || 'user'));
      } else {
        kickLogEvent('Kick token present but not accepted: ' + v.error + ' (continuing with discovery only)');
      }
    }
    await kickScanGame(gameArg);
    if (kickToken) await kickRefreshProgressAndClaim();
  }

  // Start Kick watch WS for continuous mode (oneshot just reports state).
  if (services.includes('kick') && !oneshot && kickLastPick?.channel?.channelId && kickLastPick?.channel?.livestreamId) {
    await kickWsEnsureTarget({
      login: kickLastPick.channel.login,
      channelId: kickLastPick.channel.channelId,
      livestreamId: kickLastPick.channel.livestreamId,
      vodId: kickLastPick.channel.vodId || null,
      gameName: kickLastPick.channel.gameName,
      gameSlug: kickLastPick.channel.gameSlug,
    });
    const st = kickWatch.get(kickLastPick.channel.login);
    if (st) { st.mining = true; st.watchError = null; }
  }


  if (oneshot) {
    if (needsTwitch) {
      await pollCycle();
      let picked = [];
      let pickReason = null;
      if (channelList) {
        const logins = channelList.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        const lives = await checkLive(logins);
        for (const login of logins) {
          const info = lives.get(login) || null;
          const st = {
            login, live: !!(info && info.live),
            gameId: info?.gameId || null, gameName: info?.gameName || null,
            channelId: info?.id || null, watchedThisSession: 0,
          };
          if (info) { try { st.channelCampaigns = await fetchChannelDrops(login, info); } catch { st.channelCampaigns = null; } }
          else st.channelCampaigns = null;
          watch.set(login, st);
        }
      } else if (autoMode) {
        const res = await pickWatchSlots();
        picked = res.slots;
        pickReason = res.reason;
        if (debug) console.error(C.dim(`[slots] ${picked.map(s => `${s.login}(${s.remaining}m)`).join(', ') || 'none'}${pickReason ? ' ? ' + pickReason : ''}`));
        for (const s of picked) {
          const st = { login: s.login, live: true, gameId: s.info.gameId, gameName: s.info.gameName, channelId: s.info.id, watchedThisSession: 0 };
          try { st.channelCampaigns = await fetchChannelDrops(s.login, s.info); } catch { st.channelCampaigns = null; }
          watch.set(s.login, st);
        }
      } else if (gameMode) {
        const ok = await scanGame();
        if (!ok) campaignError = gameState.error;
        else {
          const pick = pickGameTarget();
          if (pick.channel) await applyGameSlot(pick);
          else campaignError = pick.reason;
        }
      }
      if ((autoMode || gameMode) && !picked.length && pickReason) campaignError = pickReason;
      try { await refreshDropProgress(); } catch {}
      await claimPass();
    }
    if (jsonOut) console.log(renderJson());
    else if (!quiet) console.log(renderAllServicesDashboard());
    browserShutdown();
    releasePidLock();
    process.exit(0);
  }

  if (!acquirePidLock()) {
    errorPanel('Another miner is running', 'A live instance holds the lock file.', 'Stop the other instance first.');
    process.exit(1);
  }
  let wantsReselect = false;
  process.on('SIGINT', () => { try { /* allow ctrl+c logic below */ } catch {}
    if (wantsReselect) { browserShutdown(); releasePidLock(); process.exit(0); }
    wantsReselect = true;
    console.log('\n' + C.dim(gameMode ? 'ctrl+c twice  quit' : 'ctrl+c  reselect channels  ·  twice  quit'));
  });
  process.on('SIGTERM', () => { try { kickWsStop(); } catch {} browserShutdown(); releasePidLock(); process.exit(0); });
  process.on('exit', () => { try { kickWsStop(); } catch {} browserShutdown(); releasePidLock(); });
  process.on('unhandledRejection', (e) => { logEvent(`? unhandled: ${e?.message || e}`); });

  if (needsTwitch) {
    statusLine = gameMode ? `indexing ${gameArg}…` : 'loading inventory…';
    try { await pollCycle(); } catch (e) { campaignError = 'initial poll failed: ' + e.message; }
    if (gameMode) {
      try { await gameTick(); } catch (e) { campaignError = e.message; }
      if (!gameState.id) {
        errorPanel('Game not found', gameState.error || `No game named "${gameArg}"`, 'Use the exact name shown on Twitch, e.g. --game rust');
        browserShutdown(); releasePidLock(); process.exit(1);
      }
    }
    if (channelList) { try { await syncManualChannels(); } catch {} }
  }

  let lastEvent = 0, lastClaim = Date.now(), lastDash = 0, lastWatch = 0, lastKick = 0;
  while (true) {
    const now = Date.now();
    try {
      if (services.includes('kick') && now - lastKick >= KICK.TARGET_REFRESH_MS) {
        lastKick = now;
        await kickScanGame(gameArg);
        const pick = kickLastPick;
        if (pick?.channel && pick.channel.live && pick.channel.channelId && pick.channel.livestreamId) {
          await kickWsEnsureTarget({
            login: pick.channel.login,
            channelId: pick.channel.channelId,
            livestreamId: pick.channel.livestreamId,
            vodId: pick.channel.vodId || null,
            gameName: pick.channel.gameName,
            gameSlug: pick.channel.gameSlug,
          });
          const st = kickWatch.get(pick.channel.login);
          if (st) { st.mining = true; st.watchError = null; }
        } else {
          if (kickWs.ws) kickLogEvent('no eligible live channel - pausing watch');
          kickWsStop();
          for (const st of kickWatch.values()) st.mining = false;
          kickStatusLine = pick?.reason || 'no eligible live channel';
        }
        if (kickToken && (now - kickLastProgressAt >= KICK.PROGRESS_POLL_MS)) {
          kickLastProgressAt = now;
          await kickRefreshProgressAndClaim();
        }
      }
      if (needsTwitch) {
        if (wantsReselect && isTTY && !gameMode) {
          wantsReselect = false;
          const picked = await interactivePicker();
          if (picked.list === null) { browserShutdown(); releasePidLock(); process.exit(0); }
          channelList = picked.list.length ? picked.list.join(',') : null;
          watch.clear();
          if (channelList) { try { await syncManualChannels(); } catch {} }
          console.log(C.green('?') + ' now mining: ' + (channelList || 'auto mode'));
        }
        if (now - lastEvent >= (gameMode ? GAME_PICK_MS : 60000)) {
          lastEvent = now + Math.floor(Math.random() * 6000);
          if (gameMode) await gameTick();
          else {
            if (channelList) { try { await syncManualChannels(); } catch {} }
            const { slots, reason } = await pickWatchSlots();
            if (debug) console.error(C.dim(`[slots] ${slots.map(s => `${s.login}(${s.remaining}m)`).join(', ') || 'none'}${reason ? ' ? ' + reason : ''}`));
            if (viewOnly) { /* preview only */ }
            else if (channelList) {
              const liveNames = [...watch.values()].filter(s => s.live).map(s => s.login);
              statusLine = liveNames.length ? `mining ${liveNames.join(' + ')}` : 'manual channel(s) offline';
            } else if (slots.length) {
              await applyWatchSlots(slots);
              statusLine = `mining ${slots.map(s => s.login).join(' + ')}`;
            } else {
              statusLine = reason || 'nothing to earn';
              await applyWatchSlots([]);
            }
          }
        }
        if (!viewOnly && now - lastWatch >= WATCH_INTERVAL_MS) {
          lastWatch = now;
          const targets = [...watch.values()].filter(s => s.live);
          if (targets.length) {
            const results = await Promise.allSettled(targets.map(s => watchPass(s.login)));
            results.forEach((res, i) => {
              const st = targets[i];
              if (res.status === 'fulfilled') {
                st.mining = true; st.watchError = null; st.chunks = res.value.ok; st.watchFailures = 0;
              } else {
                st.mining = false;
                st.watchError = String(res.reason?.message || res.reason).slice(0, 120);
                st.watchFailures = (st.watchFailures || 0) + 1;
                st.failedAt = Date.now();
                if (debug) console.error(C.dim(`[watch] ${st.login}: ${st.watchError}`));
              }
            });
            try { await refreshDropProgress(); } catch {}
            if (jsonOut) console.log(renderJson());
            if (gameMode && results.some(r => r.status === 'rejected')) lastEvent = 0;
          }
        }
        if (now - lastClaim >= POLL_MS || pendingClaim) {
          lastClaim = now + Math.floor(Math.random() * 8000);
          pendingClaim = false;
          statusLine = 'polling drops…';
          await pollCycle();
          const claimedNow = await claimPass();
          if (claimedNow) lastEvent = 0;
          if (jsonOut) console.log(renderJson());
        }
      }
      // Kick accrual uses the viewer WebSocket (no HLS probe). Progress/claim polled on scan tick.
      if (!jsonOut && !quiet && isTTY && now - lastDash >= 1000) {
        lastDash = now;
        drawDashboardInPlace();
      }
    } catch (e) { console.error(C.red('? ' + e.message)); }
    await sleep(1000);
  }
}

// Live dashboard uses the terminal's ALTERNATE SCREEN BUFFER (like top/less):
// the dashboard owns a dedicated full-screen surface, every redraw is a simple
// home+clear inside that buffer, and nothing is pushed into the normal
// scrollback. On exit we restore the original screen and cursor.
let altScreenActive = false;
function enterAltScreen() {
  if (altScreenActive || !isTTY) return;
  altScreenActive = true;
  process.stdout.write('\x1b[?1049h\x1b[?25l'); // alt screen + hide cursor
}
function leaveAltScreen() {
  if (!altScreenActive) return;
  altScreenActive = false;
  try { process.stdout.write('\x1b[?25h\x1b[?1049l'); } catch {} // show cursor + restore screen
}
process.on('exit', () => { try { leaveAltScreen(); } catch {} });
process.on('SIGINT', () => { try { leaveAltScreen(); } catch {} });

function drawDashboardInPlace() {
  enterAltScreen();
  const footer = (services.includes('kick') && services.includes('twitch')) ? '' : (renderFooter() || '');
  const frame = renderAllServicesDashboard() + (footer ? '\n' + footer : '');
  // Home the cursor, clear to end of screen, repaint. No scrollback is touched.
  process.stdout.write('\x1b[H\x1b[2J' + frame + '\n');
}



main().catch(e => { errorPanel('Fatal error', String(e.message || e), 'Run with --debug for details.'); browserShutdown(); releasePidLock(); process.exit(1); });
