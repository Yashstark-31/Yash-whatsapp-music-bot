'use strict';

// ════════════════════════════════════════════════════════════
//  CONFIG
// ════════════════════════════════════════════════════════════
const TELEGRAM_TOKEN = '8609490606:AAHea2xHVtpS5kG8qeHVNm9Sns0eWgPpDag';
const BOT_NAME       = 'MusicBot';
const PREFIX         = '.';
const AI_API         = 'https://rumix-ai.vercel.app/api/chat/chatgpt?p=';
// ════════════════════════════════════════════════════════════

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  getContentType,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');

const TelegramBot = require('node-telegram-bot-api');
const ytSearch    = require('yt-search');
const QRCode      = require('qrcode');
const pino        = require('pino');
const fs          = require('fs');
const path        = require('path');
const https       = require('https');
const http        = require('http');
const { execSync, spawn } = require('child_process');

// ─── Dirs ──────────────────────────────────────────────────────────────────────
const ROOT     = __dirname;
const SESS_DIR = path.join(ROOT, 'sessions');
const TMP_DIR  = path.join(ROOT, 'tmp');
const BIN_DIR  = path.join(ROOT, 'bin');
const COOKIES  = path.join(ROOT, 'cookies.txt');
[SESS_DIR, TMP_DIR, BIN_DIR].forEach(function(d) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// ─── Logger ────────────────────────────────────────────────────────────────────
const log = {
  info  : (...a) => console.log ('[INFO]',  ...a),
  warn  : (...a) => console.warn ('[WARN]',  ...a),
  error : (...a) => console.error('[ERROR]', ...a),
  ok    : (...a) => console.log ('[OK]',    ...a),
};

// ════════════════════════════════════════════════════════════
//  AI API — rumix-ai.vercel.app
//  No timeout — jitna time lage lagna do (AI ka apna time)
// ════════════════════════════════════════════════════════════
function askAI(question) {
  return new Promise((resolve, reject) => {
    const encoded = encodeURIComponent(question);
    const fullUrl = AI_API + encoded;
    const mod     = fullUrl.startsWith('https') ? https : http;

    const req = mod.get(fullUrl, {
      headers: {
        'User-Agent': 'WhatsApp-MusicBot/1.0',
        'Accept'    : 'application/json, text/plain, */*',
      },
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          // Try JSON parse first
          const json = JSON.parse(data);
          // Common response fields
          const answer =
            json.response   ||
            json.answer     ||
            json.result     ||
            json.text       ||
            json.content    ||
            json.reply      ||
            json.message    ||
            json.output     ||
            (typeof json === 'string' ? json : null) ||
            JSON.stringify(json);
          resolve(String(answer).trim());
        } catch (_) {
          // Plain text response
          resolve(data.trim() || 'No response from AI.');
        }
      });
    });

    req.on('error', (e) => reject(new Error('AI API error: ' + e.message)));
    // No timeout — AI takes as long as it needs
  });
}

// ════════════════════════════════════════════════════════════
//  YT-DLP BINARY SETUP
// ════════════════════════════════════════════════════════════
function findYtDlp() {
  try {
    const p = execSync('which yt-dlp 2>/dev/null', { encoding: 'utf8' }).trim();
    if (p) return p;
  } catch (_) {}
  const local = path.join(BIN_DIR, 'yt-dlp');
  if (fs.existsSync(local)) return local;
  return null;
}

async function ensureYtDlp() {
  const existing = findYtDlp();
  if (existing) { log.ok('yt-dlp:', existing); return existing; }

  const dest = path.join(BIN_DIR, 'yt-dlp');
  log.warn('yt-dlp not found — trying to install...');

  for (const cmd of [
    'pip3 install -U "yt-dlp[default]" --break-system-packages',
    'pip install -U "yt-dlp[default]" --break-system-packages',
  ]) {
    try { execSync(cmd, { stdio: 'inherit' }); } catch (_) { continue; }
    const p = findYtDlp();
    if (p) { log.ok('yt-dlp installed:', p); return p; }
  }

  for (const cmd of [
    `curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o "${dest}" && chmod +x "${dest}"`,
    `wget -q https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -O "${dest}" && chmod +x "${dest}"`,
  ]) {
    try { execSync(cmd, { stdio: 'inherit' }); } catch (_) { continue; }
    if (fs.existsSync(dest)) { log.ok('yt-dlp binary:', dest); return dest; }
  }

  throw new Error('Cannot find or install yt-dlp.');
}

let YTDLP_BIN = null;
let NODE_BIN  = 'node';

function findNodeBin() {
  try { return execSync('which node 2>/dev/null', { encoding: 'utf8' }).trim() || 'node'; }
  catch (_) { return 'node'; }
}

// ════════════════════════════════════════════════════════════
//  RUN YT-DLP — raw spawn, no timeout ⚡
// ════════════════════════════════════════════════════════════
function _spawnYtDlp(args) {
  return new Promise((resolve, reject) => {
    let out = '', err = '';
    const proc = spawn(YTDLP_BIN, args, { env: process.env });
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { err += d; });
    proc.on('close', code => {
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.trim() || `yt-dlp exit ${code}`));
    });
    proc.on('error', e => reject(e));
  });
}

// ════════════════════════════════════════════════════════════
//  runYtDlp — auto-retry with different player clients
//  if "Failed to extract any player response" hits
// ════════════════════════════════════════════════════════════
const PLAYER_CLIENTS = [
  'web',
  'web_embedded',
  'android_vr',
  'ios',
  'mweb',
];

async function runYtDlp(args) {
  // First attempt with whatever extractor-args are already in args
  try {
    return await _spawnYtDlp(args);
  } catch (firstErr) {
    const msg = firstErr.message || '';
    // Only retry player-extraction failures
    if (!msg.includes('Failed to extract any player response') &&
        !msg.includes('Sign in to confirm') &&
        !msg.includes('This video is unavailable') &&
        !msg.includes('HTTP Error 403')) {
      throw firstErr;
    }
    log.warn('Player extraction failed — trying alternate clients...');

    // Strip any existing --extractor-args and --user-agent from args
    const stripped = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--extractor-args' || args[i] === '--user-agent') { i++; continue; }
      stripped.push(args[i]);
    }

    let lastErr = firstErr;
    for (const client of PLAYER_CLIENTS) {
      try {
        log.info(`Trying player_client=${client}...`);
        const retryArgs = [
          '--extractor-args', `youtube:player_client=${client}`,
          ...stripped,
        ];
        return await _spawnYtDlp(retryArgs);
      } catch (e) {
        lastErr = e;
        log.warn(`client=${client} failed: ${(e.message || '').slice(0, 80)}`);
      }
    }
    throw lastErr;
  }
}

// ════════════════════════════════════════════════════════════
//  BASE ARGS — MAX SPEED CONFIG ⚡
//  16 parallel fragments, big chunks, multi-client bypass
// ════════════════════════════════════════════════════════════
function baseArgs() {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-check-certificates',
    '--ignore-errors',
    // ── MAX SPEED ──────────────────────────────────────────
    '--concurrent-fragments', '16',
    '--buffer-size', '16K',
    '--http-chunk-size', '10M',
    // ── Retry config ───────────────────────────────────────
    '--socket-timeout', '15',
    '--retries', '5',
    '--fragment-retries', '5',
    // ── Multi-client bypass — try web first (most compatible)
    '--extractor-args', 'youtube:player_client=web,android',
    // ── No overhead ────────────────────────────────────────
    '--no-part',
    '--no-mtime',
    '--no-write-playlist-metafiles',
  ];
  if (fs.existsSync(COOKIES)) args.push('--cookies', COOKIES);
  return args;
}

// ════════════════════════════════════════════════════════════
//  SEARCH YOUTUBE
// ════════════════════════════════════════════════════════════
async function searchYT(query) {
  const res = await ytSearch(query);
  const vid = res && res.videos && res.videos[0];
  if (!vid) throw new Error('No YouTube results found for: ' + query);
  return {
    url       : vid.url,
    title     : vid.title,
    duration  : vid.seconds,
    timestamp : vid.timestamp,
    author    : (vid.author && vid.author.name) || 'Unknown',
  };
}

// ════════════════════════════════════════════════════════════
//  DOWNLOAD AUDIO — MAX SPEED + best quality MP3 ⚡
// ════════════════════════════════════════════════════════════
async function downloadAudio(query) {
  const meta    = await searchYT(query);
  const outFile = path.join(TMP_DIR, `audio_${Date.now()}.mp3`);

  try {
    await runYtDlp([
      meta.url,
      '-f', 'bestaudio/best',
      '--merge-output-format', 'mp4',
      '-x', '--audio-format', 'mp3', '--audio-quality', '0',
      '--embed-thumbnail', '--add-metadata',
      '-o', outFile,
      ...baseArgs(),
    ]);
    if (fs.existsSync(outFile)) return { file: outFile, meta };
    throw new Error('Output file not found after download');
  } catch (e) {
    cleanFile(outFile);
    throw e;
  }
}

// ════════════════════════════════════════════════════════════
//  DOWNLOAD VIDEO — MAX SPEED + ABSOLUTE BEST quality MP4 ⚡
//  No height cap — 16 parallel fragments — search by name
// ════════════════════════════════════════════════════════════
async function downloadVideo(query) {
  const meta    = await searchYT(query);
  const outFile = path.join(TMP_DIR, `video_${Date.now()}.mp4`);

  try {
    await runYtDlp([
      meta.url,
      '-f', 'bestvideo+bestaudio/best',
      '--merge-output-format', 'mp4',
      '--embed-thumbnail', '--add-metadata',
      '-o', outFile,
      ...baseArgs(),
    ]);
    if (fs.existsSync(outFile)) return { file: outFile, meta };
    throw new Error('Output file not found after download');
  } catch (e) {
    cleanFile(outFile);
    throw e;
  }
}

// ════════════════════════════════════════════════════════════
//  DOWNLOAD MOVIE — MAX SPEED + HIGHEST QUALITY MP4 ⚡
//  Direct YouTube link — 4K/1080p — no size/height limit
//  No timeout — jitna time lage lagna do
// ════════════════════════════════════════════════════════════
async function downloadMovie(youtubeUrl) {
  if (!/youtube\.com|youtu\.be/i.test(youtubeUrl))
    throw new Error('Only YouTube links are supported for .movie');

  // Fetch info
  let info = {};
  try {
    const raw = await runYtDlp([youtubeUrl, '--dump-json', '--no-playlist', ...baseArgs()]);
    info = JSON.parse(raw);
  } catch (_) {}

  const title     = info.title           || 'video';
  const duration  = info.duration        || 0;
  const uploader  = info.uploader        || info.channel || 'Unknown';
  const timestamp = info.duration_string || `${Math.floor(duration/60)}:${String(duration%60).padStart(2,'0')}`;
  const meta      = { url: youtubeUrl, title, duration, timestamp, author: uploader };

  const outFile = path.join(TMP_DIR, `movie_${Date.now()}.mp4`);

  try {
    await runYtDlp([
      youtubeUrl,
      '-f', 'bestvideo+bestaudio/best',
      '--merge-output-format', 'mp4',
      '--embed-thumbnail', '--add-metadata',
      '-o', outFile,
      ...baseArgs(),
    ]);
    if (fs.existsSync(outFile)) return { file: outFile, meta };
    throw new Error('Output file not found after download');
  } catch (e) {
    cleanFile(outFile);
    throw e;
  }
}

// ════════════════════════════════════════════════════════════
//  DOWNLOAD MUSIC — MAX SPEED + best MP3 from direct YT link ⚡
//  No size/MB limit — no timeout
// ════════════════════════════════════════════════════════════
async function downloadMusic(youtubeUrl) {
  if (!/youtube\.com|youtu\.be/i.test(youtubeUrl))
    throw new Error('Only YouTube links are supported for .music');

  let info = {};
  try {
    const raw = await runYtDlp([youtubeUrl, '--dump-json', '--no-playlist', ...baseArgs()]);
    info = JSON.parse(raw);
  } catch (_) {}

  const title     = info.title           || 'audio';
  const duration  = info.duration        || 0;
  const uploader  = info.uploader        || info.channel || 'Unknown';
  const timestamp = info.duration_string || `${Math.floor(duration/60)}:${String(duration%60).padStart(2,'0')}`;
  const meta      = { url: youtubeUrl, title, duration, timestamp, author: uploader };

  const outFile = path.join(TMP_DIR, `music_${Date.now()}.mp3`);

  try {
    await runYtDlp([
      youtubeUrl,
      '-f', 'bestaudio/best',
      '--merge-output-format', 'mp4',
      '-x', '--audio-format', 'mp3', '--audio-quality', '0',
      '--embed-thumbnail', '--add-metadata',
      '-o', outFile,
      ...baseArgs(),
    ]);
    if (fs.existsSync(outFile)) return { file: outFile, meta };
    throw new Error('Output file not found after download');
  } catch (e) {
    cleanFile(outFile);
    throw e;
  }
}

// ─── Helpers ───────────────────────────────────────────────────────────────────
function cleanFile(fp) {
  try { if (fp && fs.existsSync(fp)) fs.unlinkSync(fp); } catch (_) {}
}
function sanitize(n) {
  return (n || '').replace(/[^\w\s\-]/g, '').trim().slice(0, 80) || 'file';
}

// ════════════════════════════════════════════════════════════
//  TELEGRAM BOT
// ════════════════════════════════════════════════════════════
const tg = new TelegramBot(TELEGRAM_TOKEN, {
  polling: { interval: 1000, autoStart: true, params: { timeout: 10 } },
});

tg.on('polling_error', err => {
  const code = (err && err.response && err.response.statusCode) || err.code;
  if (code === 401 || code === 409) { log.error('TG poll error:', err.message); return; }
  log.warn('TG poll warn:', err.message);
});

async function tgSend(chatId, text, opts) {
  try {
    return await tg.sendMessage(String(chatId), text,
      Object.assign({ parse_mode: 'Markdown' }, opts || {}));
  } catch (e) { log.error('tgSend:', e.message); }
}

async function tgPhoto(chatId, fp, caption) {
  try {
    await tg.sendPhoto(String(chatId), fs.createReadStream(fp),
      { caption: caption || '', parse_mode: 'Markdown' });
    return true;
  } catch (e) { log.error('tgPhoto:', e.message); return false; }
}

// ════════════════════════════════════════════════════════════
//  SESSION STATE
// ════════════════════════════════════════════════════════════
const sessions    = new Map();  // sessionId -> { sock, retries, chatId }
const pairPending = new Map();  // chatId -> true
const qrActive    = new Set();  // sessionId — QR being shown
const autoQrMode  = new Set();  // chatId — keep looping QR until scan

// ════════════════════════════════════════════════════════════
//  CLOSE SESSION CLEANLY
// ════════════════════════════════════════════════════════════
async function closeSession(sessionId) {
  const entry = sessions.get(sessionId);
  if (entry && entry.sock) {
    try { entry.sock.ev.removeAllListeners(); } catch (_) {}
    try { await entry.sock.logout(); }          catch (_) {}
    try { entry.sock.end(undefined); }          catch (_) {}
  }
  sessions.delete(sessionId);
  qrActive.delete(sessionId);
}

// ════════════════════════════════════════════════════════════
//  START SESSION
//  WhatsApp itself emits a new QR every ~20s until scan.
//  We just forward each QR to Telegram. That's the auto-loop.
// ════════════════════════════════════════════════════════════
async function startSession(sessionId, chatId, opts) {
  opts = opts || {};
  const pairing   = opts.pairing   || false;
  const phone     = opts.phone     || null;
  const isRestore = opts.isRestore || false;

  if (isRestore && sessions.has(sessionId)) {
    const ex = sessions.get(sessionId);
    if (ex && ex.sock && ex.sock.user) {
      log.info(`[${sessionId}] Already active, skipping restore.`);
      return;
    }
  }

  if (sessions.has(sessionId)) {
    log.info(`[${sessionId}] Closing stale socket...`);
    await closeSession(sessionId);
  }

  const sessPath = path.join(SESS_DIR, sessionId);
  if (!fs.existsSync(sessPath)) fs.mkdirSync(sessPath, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(sessPath);
  const { version }          = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: {
      creds : state.creds,
      keys  : makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
    },
    logger              : pino({ level: 'silent' }),
    printQRInTerminal   : true,
    browser             : [BOT_NAME, 'Chrome', '3.0'],
    syncFullHistory     : false,
    connectTimeoutMs    : 60000,
    keepAliveIntervalMs : 30000,
    retryRequestDelayMs : 2000,
    maxMsgRetryCount    : 3,
  });

  const entry = { sock, retries: 0, chatId };
  sessions.set(sessionId, entry);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {

    // ── New QR → send to Telegram immediately ──────────────────
    if (qr) {
      qrActive.add(sessionId);
      const qrFile = path.join(TMP_DIR, `qr_${sessionId}_${Date.now()}.png`);
      try {
        await QRCode.toFile(qrFile, qr, { scale: 12, margin: 2 });
        const ok = await tgPhoto(chatId, qrFile,
          '📱 *Scan QR to Connect WhatsApp*\n' +
          '🗂 Session: `' + sessionId + '`\n\n' +
          '⏳ Expires in ~20 sec\n' +
          '🔄 *New QR auto-appears when expired*\n' +
          '✅ Just scan whenever ready!\n\n' +
          '━━━━━━━━━━━━━━━━━━━━━━\n' +
          '👑 *Powered by Yash* ⚡🔥\n' +
          '🛠️ Built with ❤️ by Yash\n' +
          '━━━━━━━━━━━━━━━━━━━━━━'
        );
        if (!ok) await tgSend(chatId, '⚠️ Could not send QR. Scan from terminal.\n\n👑 *Powered by Yash* ⚡🔥');
      } catch (e) {
        await tgSend(chatId, '⚠️ QR generation failed.\n\n👑 *Powered by Yash* ⚡🔥');
      } finally { cleanFile(qrFile); }
    }

    // ── Connected ──────────────────────────────────────────────
    if (connection === 'open') {
      qrActive.delete(sessionId);
      autoQrMode.delete(chatId);
      entry.retries = 0;
      const waId = (sock.user && sock.user.id) ? sock.user.id.split(':')[0] : 'Unknown';
      log.ok(`[${sessionId}] Connected! WA: +${waId}`);
      await tgSend(chatId,
        '🎉 *WhatsApp Connected Successfully!*\n\n' +
        '👤 *Number:* `+' + waId + '`\n' +
        '🗂 *Session:* `' + sessionId + '`\n\n' +
        '📲 *WhatsApp Commands:*\n' +
        '🤖 `' + PREFIX + 'ai <question>`  — Ask AI anything\n' +
        '🎵 `' + PREFIX + 'song <name>`    — Best MP3\n' +
        '🎶 `' + PREFIX + 'music <link>`   — MP3 from YT Link\n' +
        '🎬 `' + PREFIX + 'video <name>`   — Best MP4 (Max Res)\n' +
        '🎥 `' + PREFIX + 'movie <link>`   — Full Movie (4K/1080p)\n' +
        '📋 `' + PREFIX + 'menu`\n\n' +
        '📊 /status — All users\n' +
        '🗑️ /remove — Disconnect\n\n' +
        '━━━━━━━━━━━━━━━━━━━━━━\n' +
        '👑 *Powered by Yash* ⚡🔥\n' +
        '🛠️ Built with ❤️ by Yash\n' +
        '━━━━━━━━━━━━━━━━━━━━━━'
      );
    }

    // ── Disconnected ───────────────────────────────────────────
    if (connection === 'close') {
      qrActive.delete(sessionId);
      const errCode   = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode : null;
      const loggedOut = errCode === DisconnectReason.loggedOut;
      sessions.delete(sessionId);

      if (loggedOut) {
        autoQrMode.delete(chatId);
        try { fs.rmSync(sessPath, { recursive: true, force: true }); } catch (_) {}
        await tgSend(chatId, '❌ *Logged out.*\n\nSend /start to reconnect.\n\n👑 *Powered by Yash* ⚡🔥');
        return;
      }

      entry.retries = (entry.retries || 0) + 1;
      if (entry.retries > 8) {
        await tgSend(chatId, '⚠️ Session failed 8 times.\n\nSend /start to reconnect.\n\n👑 *Powered by Yash* ⚡🔥');
        return;
      }
      const delay = Math.min(5000 * entry.retries, 60000);
      if (entry.retries === 1) await tgSend(chatId, '🔄 Connection lost. Reconnecting...\n\n👑 *Powered by Yash* ⚡🔥');
      setTimeout(() => startSession(sessionId, chatId, { autoQr: autoQrMode.has(chatId) }), delay);
    }
  });

  // ── Pairing code ────────────────────────────────────────────
  if (pairing && phone && !state.creds.registered) {
    await new Promise(r => setTimeout(r, 3000));
    try {
      const code   = await sock.requestPairingCode(phone.replace(/\D/g, ''));
      const chunks = (code || '').match(/.{1,4}/g);
      const fmt    = chunks ? chunks.join('-') : (code || '');
      await tgSend(chatId,
        '🔑 *Pairing Code*\n\n`' + fmt + '`\n\n' +
        'WhatsApp → *Linked Devices* → *Link with Phone Number* → enter code.\n\n' +
        '👑 *Powered by Yash* ⚡🔥'
      );
    } catch (e) {
      await tgSend(chatId, '❌ Pairing failed: ' + e.message + '\nTry /start.\n\n👑 *Powered by Yash* ⚡🔥');
    }
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;
      try { await handleWA(sock, msg); } catch (e) { log.error('handleWA:', e.message); }
    }
  });
}

// ════════════════════════════════════════════════════════════
//  WHATSAPP COMMANDS
// ════════════════════════════════════════════════════════════
async function handleWA(sock, msg) {
  const jid  = msg.key.remoteJid;
  const type = getContentType(msg.message);

  let body = '';
  if (type === 'conversation')             body = msg.message.conversation || '';
  else if (type === 'extendedTextMessage') body = (msg.message.extendedTextMessage && msg.message.extendedTextMessage.text) || '';
  if (!body || !body.startsWith(PREFIX)) return;

  const parts = body.slice(PREFIX.length).trim().split(/\s+/);
  const cmd   = parts[0].toLowerCase();
  const text  = parts.slice(1).join(' ').trim();
  const reply = t => sock.sendMessage(jid, { text: t }, { quoted: msg });

  // ════════════════════════════════════════════════════════
  //  .menu
  // ════════════════════════════════════════════════════════
  if (cmd === 'menu') {
    return reply(
      '╔══════════════════════╗\n' +
      '║  🎵 *' + BOT_NAME + ' Menu*  ║\n' +
      '╚══════════════════════╝\n\n' +
      '🤖 *AI Command:*\n\n' +
      '🤖 *' + PREFIX + 'ai* _question_\n' +
      '   → Ask AI anything!\n\n' +
      '📥 *Download Commands:*\n\n' +
      '🎵 *' + PREFIX + 'song* _name_\n' +
      '   → Best Quality MP3\n\n' +
      '🎶 *' + PREFIX + 'music* _yt-link_\n' +
      '   → MP3 from YouTube Link\n\n' +
      '🎬 *' + PREFIX + 'video* _name_\n' +
      '   → Best Quality MP4 (Max Res)\n\n' +
      '🎥 *' + PREFIX + 'movie* _yt-link_\n' +
      '   → Full Movie MP4 (4K/1080p)\n\n' +
      '📋 *' + PREFIX + 'menu*\n' +
      '   → Show this menu\n\n' +
      '━━━━━━━━━━━━━━━━━━━━━━\n' +
      '👑 *Powered by Yash* ⚡🔥\n' +
      '🛠️ Built with ❤️ by Yash\n' +
      '━━━━━━━━━━━━━━━━━━━━━━'
    );
  }

  // ════════════════════════════════════════════════════════
  //  .ai <question> — Ask AI, no timeout
  // ════════════════════════════════════════════════════════
  if (cmd === 'ai') {
    if (!text) return reply(
      '❌ Usage: *' + PREFIX + 'ai* <question>\n\n' +
      'Example: `' + PREFIX + 'ai What is the capital of India?`\n\n' +
      '👑 *Powered by Yash* ⚡🔥'
    );

    await reply('🤖 *AI is thinking...*\n\n👑 *Powered by Yash* ⚡🔥');

    let answer;
    try {
      answer = await askAI(text);
    } catch (e) {
      log.error('.ai:', e.message);
      return reply('❌ AI error: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥');
    }

    // Split long replies (WA max ~65000 chars, safe at 4000)
    const MAX_LEN = 3800;
    if (answer.length <= MAX_LEN) {
      return reply(
        '🤖 *AI Response:*\n\n' +
        answer + '\n\n' +
        '━━━━━━━━━━━━━━━━━━━━━━\n' +
        '👑 *Powered by Yash* ⚡🔥'
      );
    }

    // Long answer — send in chunks
    const chunks = [];
    for (let i = 0; i < answer.length; i += MAX_LEN) {
      chunks.push(answer.slice(i, i + MAX_LEN));
    }
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      await reply(
        (i === 0 ? '🤖 *AI Response:*\n\n' : '') +
        chunks[i] +
        (isLast ? '\n\n━━━━━━━━━━━━━━━━━━━━━━\n👑 *Powered by Yash* ⚡🔥' : '')
      );
    }
    return;
  }

  // ════════════════════════════════════════════════════════
  //  .song <name> — search + best MP3
  // ════════════════════════════════════════════════════════
  if (cmd === 'song') {
    if (!text) return reply('❌ Usage: *' + PREFIX + 'song* <song name>\n\n👑 *Powered by Yash* ⚡🔥');
    await reply('🔍 Searching: *' + text + '*...\n\n👑 *Powered by Yash* ⚡🔥');

    let result;
    try { result = await downloadAudio(text); }
    catch (e) {
      log.error('.song:', e.message);
      return reply('❌ Download failed: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥');
    }

    await reply(
      '🎵 *' + result.meta.title + '*\n' +
      '👤 ' + result.meta.author + '\n' +
      '⏱️ ' + result.meta.timestamp + '\n' +
      '📤 Sending highest quality MP3...\n\n' +
      '👑 *Powered by Yash* ⚡🔥'
    );

    try {
      await sock.sendMessage(jid, {
        audio    : { url: result.file },
        mimetype : 'audio/mpeg',
        ptt      : false,
        fileName : sanitize(result.meta.title) + '.mp3',
      }, { quoted: msg });
    } catch (e) {
      log.error('.song send:', e.message);
      await reply('❌ Failed to send audio.\n\n👑 *Powered by Yash* ⚡🔥');
    } finally { cleanFile(result.file); }
    return;
  }

  // ════════════════════════════════════════════════════════
  //  .video <name> — search + MAX quality MP4
  // ════════════════════════════════════════════════════════
  if (cmd === 'video') {
    if (!text) return reply('❌ Usage: *' + PREFIX + 'video* <video name>\n\n👑 *Powered by Yash* ⚡🔥');
    await reply('🔍 Searching: *' + text + '*...\n\n👑 *Powered by Yash* ⚡🔥');

    let result;
    try { result = await downloadVideo(text); }
    catch (e) {
      log.error('.video:', e.message);
      return reply('❌ Download failed: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥');
    }

    await reply(
      '🎬 *' + result.meta.title + '*\n' +
      '👤 ' + result.meta.author + '\n' +
      '⏱️ ' + result.meta.timestamp + '\n' +
      '📤 Sending MAX quality MP4...\n\n' +
      '👑 *Powered by Yash* ⚡🔥'
    );

    try {
      await sock.sendMessage(jid, {
        video    : { url: result.file },
        mimetype : 'video/mp4',
        fileName : sanitize(result.meta.title) + '.mp4',
        caption  : '🎬 *' + result.meta.title + '*\n\n👑 *Powered by Yash* ⚡🔥',
      }, { quoted: msg });
    } catch (e) {
      log.error('.video send:', e.message);
      await reply('❌ Failed to send video.\n\n👑 *Powered by Yash* ⚡🔥');
    } finally { cleanFile(result.file); }
    return;
  }

  // ════════════════════════════════════════════════════════
  //  .movie <youtube-link> — HIGHEST quality MP4 (4K/1080p)
  //  No timeout, no size limit
  // ════════════════════════════════════════════════════════
  if (cmd === 'movie') {
    if (!text) return reply(
      '❌ Usage: *' + PREFIX + 'movie* <YouTube link>\n\n' +
      'Example:\n`' + PREFIX + 'movie https://youtube.com/watch?v=xxxxx`\n\n' +
      '👑 *Powered by Yash* ⚡🔥'
    );

    const urlMatch = text.match(/(https?:\/\/[^\s]+)/);
    if (!urlMatch) return reply(
      '❌ Invalid YouTube link.\n\n' +
      'Example:\n`' + PREFIX + 'movie https://youtube.com/watch?v=xxxxx`\n\n' +
      '👑 *Powered by Yash* ⚡🔥'
    );

    const ytUrl = urlMatch[1];
    await reply(
      '🎥 Fetching movie info...\n🔗 ' + ytUrl + '\n\n' +
      '⏳ Downloading highest quality (4K/1080p)...\n' +
      '⚡ 16 parallel streams — max speed!\n\n' +
      '👑 *Powered by Yash* ⚡🔥'
    );

    let result;
    try { result = await downloadMovie(ytUrl); }
    catch (e) {
      log.error('.movie:', e.message);
      return reply('❌ Download failed: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥');
    }

    let fileSizeMB = '?';
    try { fileSizeMB = (fs.statSync(result.file).size / 1024 / 1024).toFixed(1); } catch (_) {}

    await reply(
      '🎥 *' + result.meta.title + '*\n' +
      '👤 ' + result.meta.author + '\n' +
      '⏱️ ' + result.meta.timestamp + '\n' +
      '📦 Size: ' + fileSizeMB + ' MB\n' +
      '📤 Sending highest quality MP4...\n\n' +
      '👑 *Powered by Yash* ⚡🔥'
    );

    try {
      await sock.sendMessage(jid, {
        video    : { url: result.file },
        mimetype : 'video/mp4',
        fileName : sanitize(result.meta.title) + '.mp4',
        caption  : '🎥 *' + result.meta.title + '*\n👤 ' + result.meta.author + '\n\n👑 *Powered by Yash* ⚡🔥',
      }, { quoted: msg });
    } catch (e) {
      log.error('.movie send:', e.message);
      await reply('❌ Send failed: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥');
    } finally { cleanFile(result.file); }
    return;
  }

  // ════════════════════════════════════════════════════════
  //  .music <youtube-link> — MP3 from direct link, no MB limit
  // ════════════════════════════════════════════════════════
  if (cmd === 'music') {
    if (!text) return reply(
      '❌ Usage: *' + PREFIX + 'music* <YouTube link>\n\n' +
      'Example:\n`' + PREFIX + 'music https://youtube.com/watch?v=xxxxx`\n\n' +
      '👑 *Powered by Yash* ⚡🔥'
    );

    const musicUrl = (text.match(/(https?:\/\/[^\s]+)/) || [])[1];
    if (!musicUrl) return reply(
      '❌ Invalid YouTube link.\n\n' +
      'Example:\n`' + PREFIX + 'music https://youtube.com/watch?v=xxxxx`\n\n' +
      '👑 *Powered by Yash* ⚡🔥'
    );

    await reply('🎶 Fetching music info...\n🔗 ' + musicUrl + '\n\n👑 *Powered by Yash* ⚡🔥');

    let musicResult;
    try { musicResult = await downloadMusic(musicUrl); }
    catch (e) {
      log.error('.music:', e.message);
      return reply('❌ Download failed: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥');
    }

    let musicSizeMB = '?';
    try { musicSizeMB = (fs.statSync(musicResult.file).size / 1024 / 1024).toFixed(1); } catch (_) {}

    await reply(
      '🎶 *' + musicResult.meta.title + '*\n' +
      '👤 ' + musicResult.meta.author + '\n' +
      '⏱️ ' + musicResult.meta.timestamp + '\n' +
      '📦 Size: ' + musicSizeMB + ' MB\n' +
      '📤 Sending highest quality MP3...\n\n' +
      '👑 *Powered by Yash* ⚡🔥'
    );

    try {
      await sock.sendMessage(jid, {
        audio    : { url: musicResult.file },
        mimetype : 'audio/mpeg',
        ptt      : false,
        fileName : sanitize(musicResult.meta.title) + '.mp3',
      }, { quoted: msg });
    } catch (e) {
      log.error('.music send:', e.message);
      await reply('❌ Failed to send audio: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥');
    } finally { cleanFile(musicResult.file); }
    return;
  }
}

// ════════════════════════════════════════════════════════════
//  /status — Live dashboard
// ════════════════════════════════════════════════════════════
function buildStatusMessage() {
  let allFolders = [];
  if (fs.existsSync(SESS_DIR)) {
    allFolders = fs.readdirSync(SESS_DIR).filter(d => {
      try { return fs.statSync(path.join(SESS_DIR, d)).isDirectory(); } catch (_) { return false; }
    });
  }

  const total     = allFolders.length;
  const connected = [], pending = [], offline = [];

  allFolders.forEach(sid => {
    const cid   = sid.replace(/^wa_/, '');
    const entry = sessions.get(sid);
    const waNum = (entry && entry.sock && entry.sock.user) ? entry.sock.user.id.split(':')[0] : null;
    if (waNum)              connected.push({ sid, cid, waNum });
    else if (qrActive.has(sid)) pending.push({ sid, cid });
    else                    offline.push({ sid, cid });
  });

  let msg =
    '📊 *' + BOT_NAME + ' — Live Status Dashboard*\n' +
    '━━━━━━━━━━━━━━━━━━━━━━\n\n' +
    '👥 *Total Sessions:*  ' + total + '\n' +
    '✅ *Connected:*       ' + connected.length + '\n' +
    '⏳ *Scanning QR:*     ' + pending.length + '\n' +
    '❌ *Offline:*         ' + offline.length + '\n\n';

  if (connected.length > 0) {
    msg += '✅ *Connected Numbers:*\n';
    connected.forEach((u, i) => {
      msg += (i + 1) + '. 📱 `+' + u.waNum + '`  (TG: `' + u.cid + '`)\n';
    });
    msg += '\n';
  }
  if (pending.length > 0) {
    msg += '⏳ *Scanning QR Right Now:*\n';
    pending.forEach((u, i) => { msg += (i + 1) + '. TG: `' + u.cid + '`\n'; });
    msg += '\n';
  }
  if (offline.length > 0) {
    msg += '❌ *Offline / Disconnected:*\n';
    offline.forEach((u, i) => { msg += (i + 1) + '. `' + u.sid + '`  (TG: `' + u.cid + '`)\n'; });
    msg += '\n';
  }
  if (total === 0) msg += '🤷 No sessions yet. Users need to send /start.\n\n';

  msg +=
    '━━━━━━━━━━━━━━━━━━━━━━\n' +
    '👑 *Powered by Yash* ⚡🔥\n' +
    '🛠️ Built with ❤️ by Yash\n' +
    '━━━━━━━━━━━━━━━━━━━━━━';
  return msg;
}

// ════════════════════════════════════════════════════════════
//  TELEGRAM COMMANDS
// ════════════════════════════════════════════════════════════

// /start — auto QR loop until scan
tg.onText(/\/start/, async msg => {
  const chatId    = msg.chat.id;
  const sessionId = `wa_${chatId}`;

  const entry = sessions.get(sessionId);
  if (entry && entry.sock && entry.sock.user) {
    const waNum = entry.sock.user.id.split(':')[0];
    return tgSend(chatId,
      '✅ *Already Connected!*\n\n' +
      '👤 *Number:* `+' + waNum + '`\n' +
      '🗂 *Session:* `' + sessionId + '`\n\n' +
      '📲 *WhatsApp Commands:*\n' +
      '🤖 `' + PREFIX + 'ai <question>` — Ask AI\n' +
      '🎵 `' + PREFIX + 'song <name>`   — Best MP3\n' +
      '🎶 `' + PREFIX + 'music <link>`  — MP3 from YT\n' +
      '🎬 `' + PREFIX + 'video <name>`  — Best MP4 (Max Res)\n' +
      '🎥 `' + PREFIX + 'movie <link>`  — Full Movie (4K/1080p)\n' +
      '📋 `' + PREFIX + 'menu`\n\n' +
      '📊 /status — All users\n' +
      '🗑️ /remove — Disconnect\n\n' +
      '━━━━━━━━━━━━━━━━━━━━━━\n' +
      '👑 *Powered by Yash* ⚡🔥\n' +
      '🛠️ Built with ❤️ by Yash\n' +
      '━━━━━━━━━━━━━━━━━━━━━━'
    );
  }

  autoQrMode.add(chatId);
  await tgSend(chatId,
    '🚀 *Starting WhatsApp Connection...*\n\n' +
    '📱 First QR coming right now!\n\n' +
    '🔄 *Auto QR Mode: ON*\n' +
    '   New QR sent every ~20 sec automatically\n' +
    '✅ Just scan whenever you\'re ready!\n' +
    '⛔ Send /remove to cancel.\n\n' +
    '━━━━━━━━━━━━━━━━━━━━━━\n' +
    '👑 *Powered by Yash* ⚡🔥\n' +
    '🛠️ Built with ❤️ by Yash\n' +
    '━━━━━━━━━━━━━━━━━━━━━━'
  );

  try { await startSession(sessionId, chatId, { autoQr: true }); }
  catch (e) { await tgSend(chatId, '❌ Error: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥'); }
});

// /add — same as /start
tg.onText(/\/add/, async msg => {
  const chatId    = msg.chat.id;
  const sessionId = `wa_${chatId}`;
  autoQrMode.add(chatId);
  await tgSend(chatId, '⏳ Starting WhatsApp...\n🔄 Auto QR ON — scan anytime!\n\n👑 *Powered by Yash* ⚡🔥');
  try { await startSession(sessionId, chatId, { autoQr: true }); }
  catch (e) { await tgSend(chatId, '❌ Error: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥'); }
});

// /remove — remove only this user's session
tg.onText(/\/remove/, async msg => {
  const chatId    = msg.chat.id;
  const sessionId = `wa_${chatId}`;
  const sessPath  = path.join(SESS_DIR, sessionId);

  autoQrMode.delete(chatId);
  qrActive.delete(sessionId);
  if (sessions.has(sessionId)) await closeSession(sessionId);

  if (fs.existsSync(sessPath)) {
    try {
      fs.rmSync(sessPath, { recursive: true, force: true });
      await tgSend(chatId,
        '✅ *Session Removed!*\n\n' +
        '🗂 `' + sessionId + '` disconnected & deleted.\n\n' +
        '📱 Send /start to connect a new number.\n\n' +
        '━━━━━━━━━━━━━━━━━━━━━━\n' +
        '👑 *Powered by Yash* ⚡🔥\n' +
        '🛠️ Built with ❤️ by Yash\n' +
        '━━━━━━━━━━━━━━━━━━━━━━'
      );
    } catch (e) {
      await tgSend(chatId, '⚠️ Disconnect ok but folder removal failed: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥');
    }
  } else {
    await tgSend(chatId, 'ℹ️ *No active session found.*\n\nSend /start to connect.\n\n👑 *Powered by Yash* ⚡🔥');
  }
});

// /status — live dashboard
tg.onText(/\/status/, async msg => {
  try { await tgSend(msg.chat.id, buildStatusMessage()); }
  catch (e) { await tgSend(msg.chat.id, '❌ Status error: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥'); }
});

// /pair — pairing code login
tg.onText(/\/pair/, async msg => {
  const chatId    = msg.chat.id;
  const sessionId = `wa_${chatId}`;
  const ex        = sessions.get(sessionId);
  if (ex && ex.sock && ex.sock.user)
    return tgSend(chatId, '✅ Already connected.\n\n👑 *Powered by Yash* ⚡🔥');
  pairPending.set(chatId, true);
  await tgSend(chatId,
    '📱 *Pairing Code Login*\n\n' +
    'Send your number with country code:\n`+919876543210`\n\n' +
    '👑 *Powered by Yash* ⚡🔥'
  );
});

// Handle phone number for /pair
tg.on('message', async msg => {
  const chatId = msg.chat.id;
  if (!pairPending.get(chatId)) return;
  const text = (msg.text || '').trim();
  if (text.startsWith('/')) return;
  const phone = text.replace(/[\s\-()/]/g, '');
  if (!/^\+?[0-9]{7,15}$/.test(phone))
    return tgSend(chatId, '❌ Invalid number. Example: `+919876543210`\n\n👑 *Powered by Yash* ⚡🔥');
  pairPending.delete(chatId);
  await tgSend(chatId, '⏳ Requesting pairing code for *' + phone + '*...\n\n👑 *Powered by Yash* ⚡🔥');
  try { await startSession(`wa_${chatId}`, chatId, { pairing: true, phone }); }
  catch (e) { await tgSend(chatId, '❌ Error: ' + e.message + '\n\n👑 *Powered by Yash* ⚡🔥'); }
});

// ════════════════════════════════════════════════════════════
//  BOOT
// ════════════════════════════════════════════════════════════
(async () => {
  log.info('👑 Powered by Yash ⚡🔥 — Bot booting...');

  NODE_BIN  = findNodeBin();
  log.ok('Node:', NODE_BIN);

  YTDLP_BIN = await ensureYtDlp();
  log.ok('yt-dlp:', YTDLP_BIN);

  log.ok(fs.existsSync(COOKIES) ? 'cookies.txt found' : 'WARNING: cookies.txt not found');

  // Force yt-dlp update BEFORE any downloads — stale yt-dlp = broken downloads
  log.info('Updating yt-dlp to latest...');
  try {
    execSync(`${YTDLP_BIN} -U --no-warnings`, { stdio: 'inherit', timeout: 60000 });
    log.ok('yt-dlp is up to date.');
  } catch (_) {
    log.warn('yt-dlp auto-update failed — continuing with existing version.');
  }

  // Restore all saved sessions on VPS restart
  const saved = fs.existsSync(SESS_DIR)
    ? fs.readdirSync(SESS_DIR).filter(d => fs.existsSync(path.join(SESS_DIR, d, 'creds.json')))
    : [];

  for (const sid of saved) {
    const cid = sid.replace(/^wa_/, '');
    if (!cid || isNaN(Number(cid))) continue;
    log.info(`[BOOT] Restoring ${sid}`);
    try { await startSession(sid, Number(cid), { isRestore: true }); }
    catch (e) { log.error(`[BOOT] ${sid}:`, e.message); }
    await new Promise(r => setTimeout(r, 3000));
  }

  log.ok(`Ready — ${saved.length} session(s) restored.`);
  log.ok('Telegram polling active.');
  log.ok('👑 Powered by Yash ⚡🔥 | Built with ❤️ by Yash');
})();

// ════════════════════════════════════════════════════════════
//  PROCESS GUARDS
// ════════════════════════════════════════════════════════════
process.on('uncaughtException',  e => log.error('Uncaught:', e.message));
process.on('unhandledRejection', e => log.error('Rejected:', (e && e.message) || e));
process.on('SIGINT',  () => { log.info('SIGINT — bye. 👑 Powered by Yash'); process.exit(0); });
process.on('SIGTERM', () => { log.info('SIGTERM — bye. 👑 Powered by Yash'); process.exit(0); });
