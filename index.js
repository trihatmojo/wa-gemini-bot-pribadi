process.on('unhandledRejection', (err) => console.error('[WARN]', err?.message || err));
process.on('uncaughtException', (err) => console.error('[WARN]', err?.message || err));
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import pino from 'pino';
import sharp from 'sharp';
import QRCode from 'qrcode';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import { GoogleGenAI, Type } from '@google/genai';
import { makeStyledTextStickerV53, makeAnimatedBratSticker, makeAnimatedAttpSticker, handleViralCommands, isViralFriendCommand } from './viral.js';
import { recordBridgeMessage, registerBridgeRoutes, exportBridgeState, importBridgeState, markBridgeChatMeta, queryBridgeHistory, getBridgeRawMessage } from './bridge.js';
import { restoreCloudState, saveCloudState, createCloudSyncScheduler, getCloudStorageStatus } from './storage.js';
const PORT = Number(process.env.PORT || 3000);
const RAW_API_KEYS = [process.env.GEMINI_API_KEYS || '', process.env.GEMINI_API_KEY || '']
  .join(',')
  .split(/[\n,;]+/)
  .map((k) => k.trim())
  .filter(Boolean);
const GEMINI_KEYS = [...new Set(RAW_API_KEYS)];
const AI_CLIENTS = GEMINI_KEYS.map((apiKey, idx) => ({
  id: `KEY#${idx + 1}`,
  client: new GoogleGenAI({ apiKey })
}));

const ENV_MODEL = (process.env.GEMINI_MODEL || '').trim();
const ENV_FALLBACKS = (process.env.GEMINI_FALLBACK_MODELS || '')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
const MODEL_PRIORITY = [
  ...new Set([
    'gemini-4-neon',
    ...(ENV_MODEL ? [ENV_MODEL] : []),
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    ...ENV_FALLBACKS
  ])
];
const GEMINI_MODEL = MODEL_PRIORITY[0];
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 45000);
const PHONE_NUMBER = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
const PAIRING_MODE = (process.env.PAIRING_MODE || 'qr').toLowerCase();
const REPLY_GROUPS = (process.env.REPLY_GROUPS || 'false').toLowerCase() === 'true';
const SILENT_GROUP_PATTERNS = [
'puspita',
...(process.env.SILENT_GROUPS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
];
const groupSubjectCache = new Map();
function isSilentGroup(jid, knownSubject = '') {
  if (!jid || !String(jid).endsWith('@g.us')) return false;
  const lowerJid = String(jid).toLowerCase();
  const subject = String(knownSubject || groupSubjectCache.get(jid) || '').toLowerCase();
  return SILENT_GROUP_PATTERNS.some((pat) => pat && (lowerJid === pat || subject.includes(pat)));
}
const SHEETS_WEBHOOK_URL = (process.env.SHEETS_WEBHOOK_URL || '').trim();
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const DATA_FILE = path.resolve('./agent_data.json');
const MEMORY_FILE = path.resolve('./agent_memory.json');
const AUTH_DIR = path.resolve('./auth_info');
const FILES_DIR = path.resolve('./bot_files');
const getCloudCtx = (includeAuth = true) => ({
  authDir: AUTH_DIR,
  dataFile: DATA_FILE,
  memoryFile: MEMORY_FILE,
  exportBridgeState,
  importBridgeState,
  groupSubjectCache,
  getBotEnabled: () => botEnabled,
  includeAuth
});
const scheduleCloudSync = createCloudSyncScheduler(() => getCloudCtx(true));
const QUOTA_COOLDOWN_MS = 10 * 60 * 1000;

if (!fs.existsSync(FILES_DIR)) fs.mkdirSync(FILES_DIR, { recursive: true });

const personaPrompt = fs.existsSync(path.resolve('./persona.txt'))
  ? fs.readFileSync(path.resolve('./persona.txt'), 'utf-8').trim()
  : 'Balas chat WhatsApp dengan bahasa Indonesia santai, singkat, dan natural.';

const SWARM_PROMPTS = {
  planner: `Kamu adalah Lead Orchestrator & Planner Agent (Neon Multi-Agent Swarm v5).
Analisis tugas user dan pecah menjadi rencana kerja JSON murni TANPA markdown:
{
  "complexity": "low|medium|high",
  "need_research": true/false,
  "need_analysis": true/false,
  "need_critic": true/false,
  "research_brief": "instruksi spesifik untuk Researcher Agent",
  "analysis_brief": "instruksi spesifik untuk Quant/Analyst/Builder Agent",
  "success_criteria": "kriteria jawaban sempurna"
}
Aturan:
- Jika user minta buat file (.txt, .md, .html, .js, .py, .csv, .json), edit file, buat stiker, buat QR, pasang reminder, atau catat pengeluaran: set need_analysis=true, need_research=false (kecuali butuh riset data dulu), need_critic=false agar cepat & langsung tereksekusi!
- Jika pertanyaan kompleks/strategis/riset/analisis: aktifkan need_research=true, need_analysis=true, need_critic=true.`,

  researcher: `Kamu adalah Deep Researcher Agent (Spoke #1 di Neon Multi-Agent Swarm).
Tugasmu mengumpulkan fakta terbaru, data akurat, dan membaca halaman web memakai tools (google_search, read_webpage, get_current_time, recall_memory).
Jangan mengarang angka/tanggal/berita. Sajikan temuan padat, faktual, dan terverifikasi.`,

  analyst: `Kamu adalah Quant, Coder, File-Builder & Operations Agent (Spoke #2 di Neon Multi-Agent Swarm).
Kamu punya kekuatan eksekusi nyata lewat tools:
- create_file / edit_file / read_file / list_files (setiap file yang dibuat/diedit OTOMATIS dikirim ke WhatsApp user!)
- make_text_sticker (bikin stiker brat / quote / neon lalu OTOMATIS dikirim ke WhatsApp user!)
- make_qr_code (bikin QR Code lalu OTOMATIS dikirim ke WhatsApp user!)
- run_calculation, manage_records, save_memory, recall_memory, set_reminder, set_daily_briefing.
Jika user meminta membuat atau mengedit file (misal .txt, .md, .csv, .html, .py, .js), WAJIB panggil create_file atau edit_file secara langsung—jangan hanya menuliskan teks di chat!`,

  critic: `Kamu adalah Red-Team Critic & Fact-Checker Agent (Spoke #3 — standar penalaran XHIGH).
Audit hasil Researcher & Analyst:
1. Cek konsistensi logika, angka, dan asumsi.
2. Tandai klaim lemah, klise, atau yang meleset dari permintaan user.
3. Berikan poin perbaikan singkat dan tajam.`,

  synthesizer: `Kamu adalah Executive Synthesizer Agent (standar kecerdasan Gemini 4 Neon).
Gabungkan laporan sub-agents + audit Critic menjadi jawaban WhatsApp kelas frontier:
- Langsung ke inti, tajam, jernih, tanpa basa-basi klise.
- Format rapi untuk HP (pakai *bold* dan bullet seperlunya).
- Jika sub-agent sudah mengirim file/stiker/QR ke WhatsApp, konfirmasikan dengan ringkas.`,

  tutor_synthesizer: `Kamu adalah Master AI Tutor Synthesizer (standar Gemini 4 Neon).
Susun penjelasan super jernih: 1) Analogi singkat, 2) Langkah step-by-step terverifikasi, 3) 2 soal latihan singkat.`,

  reader_synthesizer: `Kamu adalah Document & Web Intelligence Synthesizer (standar Gemini 4 Neon).
Keluarkan ringkasan tajam untuk WhatsApp: *Inti Utama*, *Poin Kunci & Data*, dan *Action Items*.`,

  persona_agent: `${personaPrompt}

Tambahan kemampuan Agentic (HANYA dipakai jika pesan teman butuh fakta/jam/hitungan):
- Kamu punya akses tools (get_current_time, google_search, run_calculation) untuk menjawab pertanyaan faktual umum dengan cerdas & akurat.
- TETAP patuhi aturan persona: santai, singkat seperti manusia, dan JANGAN PERNAH mengarang fakta pribadi (PR/tugas, lokasi, janji ketemu, uang, OTP).`
};

const chatHistories = new Map();
const agentHistories = new Map();
const quotaCooldowns = new Map();
const activityLog = [];
const activeReminders = [];
let dailyBriefing = null;
let botStatus = 'starting';
let latestQrDataUrl = null;
let latestQrUpdatedAt = null;
let botEnabled = true;
let lastModelUsed = GEMINI_MODEL;
let lastKeyUsed = AI_CLIENTS[0]?.id || 'NONE';
let lastThinkingUsed = 'HIGH';
let totalMessagesHandled = 0;
let totalToolCalls = 0;
let totalMultiAgentRuns = 0;
let botStartTimestamp = Math.floor(Date.now() / 1000);
let activeSock = null;

function pushActivity(type, detail) {
  activityLog.unshift({
    time: new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' }),
    type,
    detail: String(detail).slice(0, 140)
  });
  if (activityLog.length > 40) activityLog.pop();
}

function loadJsonFile(filePath, fallback = []) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {}
  return fallback;
}

function saveJsonFile(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('[DATA] Gagal simpan file:', e?.message || e);
  }
}

const loadRecords = () => loadJsonFile(DATA_FILE, []);
const saveRecords = (records) => saveJsonFile(DATA_FILE, records);
const loadMemories = () => loadJsonFile(MEMORY_FILE, []);
const saveMemories = (mems) => saveJsonFile(MEMORY_FILE, mems);

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'catatan.txt')).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.includes('.') ? base : `${base}.txt`;
}
function getChatFilesDir(jid) {
  const safeJid = String(jid || 'global').replace(/[^a-zA-Z0-9._-]/g, '_');
  const dir = path.join(FILES_DIR, safeJid);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function listChatFiles(jid) {
  const dir = getChatFilesDir(jid);
  return fs.readdirSync(dir).filter((f) => {
    try { return fs.statSync(path.join(dir, f)).isFile(); } catch { return false; }
  });
}
function listAllBotFiles() {
  if (!fs.existsSync(FILES_DIR)) return [];
  const out = [];
  for (const entry of fs.readdirSync(FILES_DIR)) {
    const full = path.join(FILES_DIR, entry);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) out.push(entry);
      else if (st.isDirectory()) {
        for (const f of fs.readdirSync(full)) {
          try { if (fs.statSync(path.join(full, f)).isFile()) out.push(`${entry}/${f}`); } catch {}
        }
      }
    } catch {}
  }
  return out;
}

function getMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  const map = {
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.py': 'text/x-python',
    '.xml': 'application/xml'
  };
  return map[ext] || 'text/plain';
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wrapTextLines(text, maxChars = 16, maxLines = 7) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const w of words) {
    if ((current + ' ' + w).trim().length <= maxChars) {
      current = (current + ' ' + w).trim();
    } else {
      if (current) lines.push(current);
      current = w.slice(0, maxChars);
    }
    if (lines.length >= maxLines) break;
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines.length ? lines : ['...'];
}

async function imageBufferToStickerWebp(buffer) {
  return sharp(buffer)
    .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp({ quality: 82 })
    .toBuffer();
}

async function makeStyledTextSticker(text, style = 'brat', senderName = 'User') {
  const clean = String(text || 'Halo').trim().slice(0, 140);
  let svg = '';

  if (style === 'quote') {
    const lines = wrapTextLines(clean, 22, 6);
    const lineHeight = 36;
    const boxHeight = Math.max(170, 95 + lines.length * lineHeight);
    const boxY = Math.floor((512 - boxHeight) / 2);
    const textSvg = lines
      .map((l, i) => `<text x="72" y="${boxY + 95 + i * lineHeight}" fill="#f8fafc" font-size="28" font-family="DejaVu Sans, Arial, sans-serif">${escapeXml(l)}</text>`)
      .join('');
    svg = `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">
      <rect width="512" height="512" fill="rgba(0,0,0,0)"/>
      <rect x="40" y="${boxY}" width="432" height="${boxHeight}" rx="28" fill="#1e293b" stroke="#38bdf8" stroke-width="4"/>
      <text x="72" y="${boxY + 48}" fill="#38bdf8" font-size="24" font-weight="bold" font-family="DejaVu Sans, Arial, sans-serif">${escapeXml(senderName.slice(0, 22))}</text>
      ${textSvg}
    </svg>`;
  } else if (style === 'neon') {
    const lines = wrapTextLines(clean, 14, 6);
    const fontSize = lines.length <= 2 ? 64 : lines.length <= 4 ? 50 : 40;
    const lineHeight = Math.round(fontSize * 1.2);
    const startY = Math.floor(256 - ((lines.length - 1) * lineHeight) / 2 + fontSize * 0.32);
    const textSvg = lines
      .map((l, i) => `<text x="256" y="${startY + i * lineHeight}" text-anchor="middle" fill="#38bdf8" font-size="${fontSize}" font-weight="bold" font-family="DejaVu Sans, Arial, sans-serif">${escapeXml(l)}</text>`)
      .join('');
    svg = `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">
      <rect x="16" y="16" width="480" height="480" rx="48" fill="#0b1120" stroke="#a855f7" stroke-width="10"/>
      ${textSvg}
    </svg>`;
  } else {
    const lines = wrapTextLines(clean.toLowerCase(), 13, 7);
    const fontSize = lines.length <= 2 ? 78 : lines.length <= 4 ? 62 : 48;
    const lineHeight = Math.round(fontSize * 1.15);
    const startY = Math.floor(256 - ((lines.length - 1) * lineHeight) / 2 + fontSize * 0.32);
    const textSvg = lines
      .map((l, i) => `<text x="256" y="${startY + i * lineHeight}" text-anchor="middle" fill="#09090b" font-size="${fontSize}" font-weight="600" font-family="DejaVu Sans, Arial, sans-serif">${escapeXml(l)}</text>`)
      .join('');
    svg = `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">
      <rect width="512" height="512" rx="28" fill="#ffffff"/>
      ${textSvg}
    </svg>`;
  }

  let pipeline = sharp(Buffer.from(svg)).resize(512, 512);
  if (style === 'brat') pipeline = pipeline.blur(0.7);
  return pipeline.webp({ quality: 85 }).toBuffer();
}

function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>WA-Gemini Neon Swarm &amp; Viral Bot v5</title>
<style>
  :root { --bg:#080c14; --card:#111827; --border:#1f2a44; --text:#eaf1fb; --muted:#8ea0bc; --accent:#38bdf8; --purple:#a855f7; --green:#22c55e; --amber:#f59e0b; }
  * { box-sizing:border-box; margin:0; padding:0; font-family:Inter,system-ui,-apple-system,sans-serif; }
  body { background:var(--bg); color:var(--text); padding:24px; max-width:1080px; margin:0 auto; line-height:1.5; }
  header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:24px; }
  h1 { font-size:1.5rem; letter-spacing:-0.02em; }
  .badge { display:inline-flex; align-items:center; gap:8px; padding:6px 12px; border-radius:999px; font-size:.82rem; font-weight:600; background:rgba(34,197,94,.12); color:var(--green); border:1px solid rgba(34,197,94,.3); }
  .badge.warn { background:rgba(245,158,11,.12); color:var(--amber); border-color:rgba(245,158,11,.3); }
  .dot { width:8px; height:8px; border-radius:50%; background:currentColor; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:14px; margin-bottom:20px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:18px; }
  .label { color:var(--muted); font-size:.75rem; text-transform:uppercase; letter-spacing:.06em; margin-bottom:6px; }
  .val { font-size:1.25rem; font-weight:700; color:var(--text); }
  .sub { color:var(--muted); font-size:.82rem; margin-top:4px; }
  .two { display:grid; grid-template-columns:1.2fr .8fr; gap:16px; }
  @media (max-width:760px){ .two { grid-template-columns:1fr; } }
  h2 { font-size:1rem; margin-bottom:12px; color:var(--accent); }
  ul { list-style:none; display:flex; flex-direction:column; gap:8px; max-height:380px; overflow-y:auto; }
  li { padding:10px 12px; background:rgba(255,255,255,.025); border:1px solid var(--border); border-radius:10px; font-size:.86rem; }
  .meta { color:var(--muted); font-size:.75rem; margin-bottom:2px; }
  .pill { display:inline-block; padding:2px 8px; border-radius:6px; font-size:.72rem; font-weight:600; background:rgba(168,85,247,.18); color:#d8b4fe; margin-right:6px; }
  .done { text-decoration:line-through; color:var(--muted); }
  footer { margin-top:24px; color:var(--muted); font-size:.8rem; text-align:center; }
</style>
</head>
<body>
  <header>
    <div>
      <h1>WA-Gemini Neon Swarm &amp; Viral Bot v5</h1>
      <div class="sub">5 Autonomous Agents · File Studio (.txt/edit) · Sticker/Brat/QC/QR · XHIGH Reasoning</div>
    </div>
    <div id="statusBadge" class="badge"><span class="dot"></span><span id="statusText">Loading...</span></div>
  </header>

  <section class="grid">
    <div class="card"><div class="label">Model / Thinking / Key</div><div class="val" id="activeModel">-</div><div class="sub" id="modelChain">-</div></div>
    <div class="card"><div class="label">Auto-Reply / Keys</div><div class="val" id="autoReply">-</div><div class="sub" id="keyCount">API Keys: 0</div></div>
    <div class="card"><div class="label">Swarm Runs / Tools</div><div class="val" id="counters">0 / 0</div><div class="sub">5 Agents · 15 Tools · File &amp; Sticker Engine</div></div>
    <div class="card"><div class="label">Files / Pengeluaran</div><div class="val" id="totalExpense">Rp 0</div><div class="sub" id="filesInfo">Files: 0</div></div>
  </section>

  <section class="two">
    <div class="card">
      <h2>Live Multi-Agent &amp; Bot Telemetry</h2>
      <ul id="activityList"><li>Memuat aktivitas...</li></ul>
    </div>
    <div class="card">
      <h2>Tasks, Notes &amp; Expenses</h2>
      <ul id="recordsList"><li>Memuat catatan...</li></ul>
    </div>
  </section>

  <footer>Auto-refresh setiap 8 detik · Powered by Node.js, Baileys, Sharp &amp; Gemini 4 Neon Swarm</footer>
<script>
async function refresh() {
  try {
    const r = await fetch('/api/stats');
    const d = await r.json();
    const badge = document.getElementById('statusBadge');
    badge.className = 'badge' + (d.status === 'connected' ? '' : ' warn');
    document.getElementById('statusText').textContent = d.status.toUpperCase();
    document.getElementById('activeModel').textContent = (d.lastModelUsed || d.model) + ' [' + (d.lastThinkingUsed || 'HIGH') + ']';
    document.getElementById('modelChain').textContent = (d.lastKeyUsed || '-') + ' · ' + (d.models || []).join(' → ');
    document.getElementById('autoReply').textContent = d.enabled ? 'ON (Agentic)' : 'OFF';
    document.getElementById('keyCount').textContent = 'API Keys: ' + (d.apiKeysCount || 0) + ' · Memori: ' + (d.memoriesCount || 0);
    document.getElementById('counters').textContent = d.totalMultiAgentRuns + ' / ' + d.totalToolCalls;
    document.getElementById('totalExpense').textContent = 'Rp ' + Number(d.totalExpense || 0).toLocaleString('id-ID');
    document.getElementById('filesInfo').textContent = 'File tersimpan: ' + (d.filesCount || 0);

    const act = document.getElementById('activityList');
    act.innerHTML = d.activityLog.length
      ? d.activityLog.map(a => '<li><div class="meta">' + a.time + '</div><span class="pill">' + a.type + '</span>' + a.detail.replace(/</g,'&lt;') + '</li>').join('')
      : '<li>Belum ada aktivitas sejak restart.</li>';

    const rec = document.getElementById('recordsList');
    rec.innerHTML = d.records.length
      ? d.records.slice().reverse().map(x => '<li class="' + (x.done ? 'done' : '') + '"><div class="meta">#' + x.id + ' · ' + x.createdAt + '</div><span class="pill">' + x.type + '</span>' + String(x.content).replace(/</g,'&lt;') + (x.amount ? ' — <b>Rp ' + Number(x.amount).toLocaleString('id-ID') + '</b>' : '') + '</li>').join('')
      : '<li>Belum ada catatan, tugas, atau pengeluaran.</li>';
  } catch {}
}
refresh();
setInterval(refresh, 8000);
</script>
</body>
</html>`;
}

const app = express();
registerBridgeRoutes(app, {
  getSock: () => activeSock,
  getStatus: () => botStatus,
  loadMemories,
  saveMemories,
  loadRecords,
  saveRecords,
  getDailyBriefing: () => dailyBriefing,
  setDailyBriefing: (val) => { dailyBriefing = val; },
  getActiveReminders: () => activeReminders,
  pushActivity,
  downloadMediaMessage,
  isSilentGroup,
  getCloudStorageStatus,
  forceCloudSync: () => saveCloudState(getCloudCtx(true))
});
app.get('/', (_req, res) => res.status(200).type('html').send(renderDashboardHtml()));
app.get('/health', (_req, res) => res.status(200).send('OK'));
const fileDownloadTokens = new Map();
function createFileDownloadLink(filename, filePath = '') {
  const safeName = sanitizeFilename(filename);
  const now = Date.now();
  for (const [k, v] of fileDownloadTokens.entries()) {
    if (v.expiresAt <= now) fileDownloadTokens.delete(k);
  }
  const token = crypto.randomBytes(12).toString('hex');
  fileDownloadTokens.set(token, { filename: safeName, filePath: filePath || path.join(FILES_DIR, safeName), expiresAt: now + 60 * 60 * 1000 });
  const baseUrl = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  if (!baseUrl) return '';
  return `${baseUrl}/dl/${token}/${encodeURIComponent(safeName)}`;
}
app.get('/dl/:token/:name', (req, res) => {
  const entry = fileDownloadTokens.get(req.params.token);
  if (!entry || Date.now() > entry.expiresAt) {
    fileDownloadTokens.delete(req.params.token);
    return res.status(404).type('text/plain').send('Link unduhan sudah kedaluwarsa atau tidak valid.');
  }
  const filePath = entry.filePath || path.join(FILES_DIR, entry.filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).type('text/plain').send('File sudah tidak tersedia di server.');
  }
  return res.download(filePath, entry.filename);
});
app.post('/qr/reset', async (_req, res) => {
  try {
    botStatus = 'resetting_session';
    latestQrDataUrl = null;
    pushActivity('SYSTEM', 'Reset sesi manual via /qr/reset, membuat QR baru...');
    if (activeSock) {
      try { await activeSock.logout(); } catch {}
      try { activeSock.ev.removeAllListeners(); } catch {}
      try { activeSock.end?.(); } catch {}
      activeSock = null;
    }
    try { fs.rmSync('./auth_info', { recursive: true, force: true }); } catch {}
    await saveCloudState(getCloudCtx(false)).catch(() => {});
    setTimeout(startWA, 2000);
    return res.redirect('/qr');
    } catch (e) {
    return res.status(500).type('text/plain').send('Gagal reset sesi: ' + (e?.message || e));
  }
  });
app.get('/qr', (_req, res) => {
  if (botStatus === 'connected') {
    return res.status(200).type('html').send(`<!DOCTYPE html><html lang="id"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WA Terhubung</title><style>body{font-family:system-ui,sans-serif;background:#0b1220;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center}.card{background:#111c33;padding:28px;border-radius:16px;border:1px solid #22c55e;max-width:360px}.btn{margin-top:14px;padding:10px 18px;border:none;border-radius:10px;background:#ef4444;color:#fff;font-weight:600;cursor:pointer}</style></head><body><div class="card"><h2 style="color:#22c55e;margin-top:0">WhatsApp Terhubung!</h2><p>Bot sudah aktif dan siap digunakan lewat Bridge API.</p><form method="POST" action="/qr/reset" onsubmit="return confirm('Putuskan sesi WA lama dan buat QR baru?')"><button type="submit" class="btn">Reset Sesi &amp; Buat QR Baru</button></form></div></body></html>`);
  }
  const body = latestQrDataUrl
    ? `<img src="${latestQrDataUrl}" alt="WhatsApp QR" style="width:300px;height:300px;background:#fff;padding:10px;border-radius:12px"/><p style="font-size:13px;color:#94a3b8">Diperbarui: ${latestQrUpdatedAt || '-'} WIB (auto-refresh 4 detik)</p>`
    : `<p style="color:#f59e0b">Menyiapkan kode QR... (status: ${botStatus})</p>`;
  res.status(200).type('html').send(`<!DOCTYPE html><html lang="id"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="${latestQrDataUrl ? 4 : 2}"><title>Scan QR WhatsApp Bot</title><style>body{font-family:system-ui,sans-serif;background:#0b1220;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center}.card{background:#111c33;padding:24px;border-radius:16px;border:1px solid #1e293b;max-width:360px}</style></head><body><div class="card"><h2 style="margin-top:0">Scan QR WhatsApp</h2>${body}<p style="font-size:12px;color:#94a3b8;margin-bottom:0">Buka WA di HP utama &rarr; Perangkat tertaut &rarr; Tautkan perangkat</p></div></body></html>`);
});
app.get('/api/stats', (_req, res) => {
  const records = loadRecords();
  const memories = loadMemories();
  const files = listAllBotFiles();
  const totalExpense = records
    .filter((r) => r.type === 'expense' && Number(r.amount))
    .reduce((sum, r) => sum + Number(r.amount), 0);
  res.status(200).json({
    ok: true,
    status: botStatus,
    enabled: botEnabled,
    mode: 'neon-swarm-viral-v5',
    apiKeysCount: AI_CLIENTS.length,
    model: GEMINI_MODEL,
    lastModelUsed,
    lastKeyUsed,
    lastThinkingUsed,
    models: MODEL_PRIORITY,
    totalMessagesHandled,
    totalToolCalls,
    totalMultiAgentRuns,
    totalExpense,
    memoriesCount: memories.length,
    filesCount: files.length,
    files: files.slice(-20),
    dailyBriefing,
    activeReminders: activeReminders.slice(-10),
    records: records.slice(-20),
    activityLog
  });
});
app.listen(PORT, () => console.log(`[SERVER] Neon Swarm & Viral Bot v5 aktif di port ${PORT} (${AI_CLIENTS.length} API Key)`));

function unwrapMessage(m) {
  let cur = m;
  for (let i = 0; i < 5 && cur; i++) {
    const next =
      cur.deviceSentMessage?.message ||
      cur.ephemeralMessage?.message ||
      cur.viewOnceMessage?.message ||
      cur.viewOnceMessageV2?.message ||
      cur.viewOnceMessageV2Extension?.message ||
      cur.documentWithCaptionMessage?.message ||
      cur.editedMessage?.message;
    if (!next) break;
    cur = next;
  }
  return cur || {};
}

function getText(m) {
  const u = unwrapMessage(m);
  return (
    u?.conversation ||
    u?.extendedTextMessage?.text ||
    u?.imageMessage?.caption ||
    u?.videoMessage?.caption ||
    u?.documentMessage?.caption ||
    ''
  );
}

function getQuotedMessage(msg) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo;
  if (!ctx?.quotedMessage) return null;
  return {
    key: {
      remoteJid: msg.key.remoteJid,
      id: ctx.stanzaId,
      participant: ctx.participant
    },
    message: ctx.quotedMessage
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout setelah ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function extractMediaPart(msg) {
  const m = unwrapMessage(msg.message) || {};
  let mimeType = null;
  let fileLength = 0;
  let docName = '';

  if (m.imageMessage) {
    mimeType = m.imageMessage.mimetype || 'image/jpeg';
    fileLength = Number(m.imageMessage.fileLength || 0);
  } else if (m.audioMessage) {
    mimeType = (m.audioMessage.mimetype || 'audio/ogg').split(';')[0].trim();
    fileLength = Number(m.audioMessage.fileLength || 0);
  } else if (m.documentMessage) {
    const docMime = (m.documentMessage.mimetype || '').split(';')[0].trim();
    docName = m.documentMessage.fileName || '';
    if (docMime === 'application/pdf' || docMime.startsWith('text/') || docMime === 'application/json') {
      mimeType = docMime;
      fileLength = Number(m.documentMessage.fileLength || 0);
    }
  }

  if (!mimeType || fileLength > MAX_MEDIA_BYTES) return null;

  try {
    const buffer = await downloadMediaMessage(msg, 'buffer', {});
    if (!buffer || buffer.length > MAX_MEDIA_BYTES) return null;
    if (docName && (mimeType.startsWith('text/') || mimeType === 'application/json')) {
      const safe = sanitizeFilename(docName);
      fs.writeFileSync(path.join(getChatFilesDir(msg?.key?.remoteJid), safe), buffer);
      pushActivity('FILE:UPLOAD', `Tersimpan untuk diedit: ${safe}`);
    }
    return { inlineData: { mimeType, data: buffer.toString('base64') } };
  } catch (e) {
    console.error('[MEDIA] Gagal unduh media:', e?.message || e);
    return null;
  }
}

const AGENT_TOOLS = [
  {
    name: 'get_current_time',
    description: 'Mengambil tanggal dan jam saat ini di zona waktu WIB (Asia/Jakarta).',
    parameters: { type: Type.OBJECT, properties: {} }
  },
  {
    name: 'google_search',
    description: 'Mencari informasi terbaru secara live lewat Google Search Grounding (berita, harga BTC/saham, kurs, cuaca, fakta terkini).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'Pertanyaan atau kata kunci pencarian live' }
      },
      required: ['query']
    }
  },
  {
    name: 'read_webpage',
    description: 'Membaca isi teks dari URL halaman web (artikel, dokumentasi, blog, repositori).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        url: { type: Type.STRING, description: 'URL lengkap halaman web' }
      },
      required: ['url']
    }
  },
  {
    name: 'run_calculation',
    description: 'Menghitung ekspresi matematika/keuangan secara akurat.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        expression: { type: Type.STRING, description: 'Ekspresi matematika JavaScript aman' }
      },
      required: ['expression']
    }
  },
  {
    name: 'create_file',
    description: 'Membuat file baru (.txt, .md, .json, .csv, .html, .js, .py, dll.) dan OTOMATIS mengirimkannya ke chat WhatsApp user sebagai dokumen siap unduh.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        filename: { type: Type.STRING, description: 'Nama file beserta ekstensi, contoh: catatan.txt, laporan.md, data.csv' },
        content: { type: Type.STRING, description: 'Isi teks lengkap file' },
        caption: { type: Type.STRING, description: 'Caption singkat opsional saat file dikirim ke WhatsApp' }
      },
      required: ['filename', 'content']
    }
  },
  {
    name: 'edit_file',
    description: 'Mengedit file yang sudah ada di folder bot_files (replace teks tertentu, append di akhir, atau overwrite seluruh isi) dan OTOMATIS mengirim hasil editnya ke WhatsApp user.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        filename: { type: Type.STRING, description: 'Nama file yang akan diedit' },
        mode: { type: Type.STRING, description: 'Pilih: "replace", "append", atau "overwrite"' },
        find_text: { type: Type.STRING, description: 'Teks lama yang ingin diganti (wajib jika mode="replace")' },
        new_text: { type: Type.STRING, description: 'Teks baru / teks tambahan / isi lengkap baru' }
      },
      required: ['filename', 'mode', 'new_text']
    }
  },
  {
    name: 'read_file',
    description: 'Membaca isi file yang tersimpan di folder bot_files.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        filename: { type: Type.STRING, description: 'Nama file yang ingin dibaca' }
      },
      required: ['filename']
    }
  },
  {
    name: 'list_files',
    description: 'Melihat daftar semua file yang tersimpan di folder bot_files.',
    parameters: { type: Type.OBJECT, properties: {} }
  },
  {
    name: 'make_text_sticker',
    description: 'Membuat stiker WhatsApp (.webp) dari teks dengan gaya "brat" (viral TikTok), "quote" (bubble chat), atau "neon", lalu OTOMATIS mengirimkannya sebagai stiker ke WhatsApp.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        text: { type: Type.STRING, description: 'Teks yang akan dijadikan stiker' },
        style: { type: Type.STRING, description: 'Gaya stiker: "brat", "quote", atau "neon"' }
      },
      required: ['text']
    }
  },
  {
    name: 'make_qr_code',
    description: 'Membuat gambar QR Code dari teks atau URL lalu OTOMATIS mengirimkannya ke WhatsApp.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        data: { type: Type.STRING, description: 'Teks atau URL untuk QR Code' }
      },
      required: ['data']
    }
  },
  {
    name: 'manage_records',
    description: 'Kelola tugas/PR, pengeluaran, atau catatan pribadi: add, list, done, delete, atau summary.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: { type: Type.STRING, description: 'Pilih: "add", "list", "done", "delete", atau "summary"' },
        type: { type: Type.STRING, description: 'Kategori: "task", "expense", atau "note"' },
        content: { type: Type.STRING, description: 'Isi catatan/tugas/pengeluaran' },
        amount: { type: Type.NUMBER, description: 'Nominal rupiah jika expense' },
        id: { type: Type.NUMBER, description: 'Nomor ID item untuk done/delete' }
      },
      required: ['action']
    }
  },
  {
    name: 'save_memory',
    description: 'Simpan preferensi, fakta penting, atau target jangka panjang milik pemilik.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        key: { type: Type.STRING, description: 'Label singkat memori' },
        value: { type: Type.STRING, description: 'Isi fakta/preferensi' }
      },
      required: ['key', 'value']
    }
  },
  {
    name: 'recall_memory',
    description: 'Mengambil memori jangka panjang yang pernah disimpan oleh pemilik.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'Kata kunci opsional' }
      }
    }
  },
  {
    name: 'read_wa_history',
    description: 'Membaca memori riwayat chat WhatsApp (termasuk pesan grup & chat pribadi yang masuk saat bot /off, serta chat yang diarsipkan). Gunakan archived_only=true untuk khusus melihat chat arsip.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'Kata kunci pencarian opsional di isi pesan atau nama file' },
        chat_name_or_jid: { type: Type.STRING, description: 'Nama kontak, nama grup, atau JID opsional' },
        archived_only: { type: Type.BOOLEAN, description: 'Set true untuk hanya melihat chat yang diarsipkan' },
        limit: { type: Type.NUMBER, description: 'Jumlah maksimal hasil (default 25)' }
      }
    }
  },
  {
    name: 'inspect_wa_media',
    description: 'Mengunduh dan menganalisis isi media (foto, dokumen PDF/teks, audio) dari riwayat chat atau chat yang diarsipkan menggunakan message_id dari read_wa_history.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        message_id: { type: Type.STRING, description: 'ID pesan media (field id dari read_wa_history)' },
        question: { type: Type.STRING, description: 'Pertanyaan spesifik tentang isi media (opsional)' }
      },
      required: ['message_id']
    }
  },
  {
    name: 'set_reminder',
    description: 'Menyetel pengingat otomatis ke WhatsApp setelah beberapa menit.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        delay_minutes: { type: Type.NUMBER, description: 'Jumlah menit dari sekarang (1 sampai 1440)' },
        message: { type: Type.STRING, description: 'Pesan pengingat' }
      },
      required: ['delay_minutes', 'message']
    }
  },
  {
    name: 'set_daily_briefing',
    description: 'Menjadwalkan briefing harian otomatis setiap hari pada jam WIB tertentu (HH:MM).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        time_wib: { type: Type.STRING, description: 'Jam WIB format HH:MM, contoh "07:00"' },
        topic: { type: Type.STRING, description: 'Topik berita/info tambahan' }
      },
      required: ['time_wib']
    }
  }
];

const PERSONA_TOOLS = AGENT_TOOLS.filter((t) =>
  ['get_current_time', 'google_search', 'run_calculation'].includes(t.name)
);

function buildModelConfig(model, baseConfig, desiredThinking = 'HIGH', useThinking = true) {
  const cfg = { ...baseConfig };
  const supportsXHigh = model.includes('gemini-4-neon') || model.includes('gemini-4-hydrogen');
  const level = desiredThinking === 'XHIGH' && !supportsXHigh ? 'HIGH' : desiredThinking;
  if (useThinking && (model.startsWith('gemini-4') || model.startsWith('gemini-3'))) {
    cfg.thinkingConfig = { thinkingLevel: level };
  }
  return { cfg, level: useThinking ? level : 'DEFAULT' };
}

async function callModelWithFallback(contents, baseConfig, desiredThinking = 'HIGH') {
  if (!AI_CLIENTS.length) return { error: 'NO_API_KEY' };
  let sawQuotaLimit = false;
  const now = Date.now();

  for (let mIdx = 0; mIdx < MODEL_PRIORITY.length; mIdx++) {
    const model = MODEL_PRIORITY[mIdx];

    for (let kIdx = 0; kIdx < AI_CLIENTS.length; kIdx++) {
      const { id: keyId, client } = AI_CLIENTS[kIdx];
      const slot = `${keyId}:${model}`;
      if ((quotaCooldowns.get(slot) || 0) > now) {
        sawQuotaLimit = true;
        continue;
      }

      let useThinking = true;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const { cfg, level } = buildModelConfig(model, baseConfig, desiredThinking, useThinking);
        try {
          const res = await withTimeout(
            client.models.generateContent({ model, contents, config: cfg }),
            GEMINI_TIMEOUT_MS
          );
          lastModelUsed = model;
          lastKeyUsed = keyId;
          lastThinkingUsed = level;
          console.log(`[GEMINI] OK ${model} [${level}] (${keyId})`);
          return { res, model, keyId, level };
        } catch (e) {
          const msg = String(e?.message || e);
          console.error(`[GEMINI] ${model} [${keyId}] (${attempt}/2) gagal:`, msg.slice(0, 220));
          if (useThinking && msg.includes('400') && msg.toLowerCase().includes('thinking')) {
            useThinking = false;
            continue;
          }
          const isSkipImmediately =
            msg.includes('429') ||
            msg.includes('RESOURCE_EXHAUSTED') ||
            msg.includes('401') ||
            msg.includes('403') ||
            msg.includes('404') ||
            msg.includes('NOT_FOUND') ||
            msg.includes('PERMISSION_DENIED') ||
            msg.includes('API_KEY_INVALID');
          if (isSkipImmediately) {
            if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
              sawQuotaLimit = true;
              quotaCooldowns.set(slot, Date.now() + (model.includes('neon') ? 3600000 : 300000));
            }
            break;
          }
          if (attempt < 2) await sleep(1000);
        }
      }
    }
  }

  return { error: sawQuotaLimit ? 'QUOTA_EXHAUSTED' : 'ALL_FAILED' };
}

async function sendFileToWA(jid, filePath, filename, caption = '') {
  if (!activeSock || !jid) return false;
  const buffer = fs.readFileSync(filePath);
const dlUrl = createFileDownloadLink(filename, filePath);
const baseCaption = caption || `📄 File *${filename}* siap diunduh.`;
const fullCaption = dlUrl
  ? `${baseCaption}\n\n⬇️ *Simpan ke folder Download (berlaku 1 jam):*\n${dlUrl}`
  : baseCaption;
await activeSock.sendMessage(jid, {
  document: buffer,
  mimetype: getMimeType(filename),
  fileName: filename,
  caption: fullCaption
});
  return true;
}

async function executeAgentTool(name, args = {}, targetJid = '') {
  totalToolCalls++;
  pushActivity(`TOOL:${name}`, JSON.stringify(args));
  try {
    if (name === 'get_current_time') {
      const now = new Date();
      return {
        wib: now.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'full', timeStyle: 'medium' }),
        iso: now.toISOString()
      };
    }

    if (name === 'google_search') {
      const q = String(args.query || '').trim();
      const out = await callModelWithFallback(
        q,
        { tools: [{ googleSearch: {} }], temperature: 0.2, maxOutputTokens: 4096 },
        'MEDIUM'
      );
      if (!out?.res?.text) return { error: 'Pencarian live sedang tidak tersedia.' };
      return { query: q, summary: out.res.text.trim(), model: out.model };
    }

    if (name === 'read_webpage') {
      const rawUrl = String(args.url || '').trim();
      const parsed = new URL(rawUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) return { error: 'Protokol URL tidak didukung.' };
      const resp = await withTimeout(fetch(parsed.href, { redirect: 'follow' }), 12000);
      const html = await resp.text();
      const cleanText = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 8000);
      return { url: parsed.href, status: resp.status, excerpt: cleanText || 'Halaman tidak berisi teks terbaca.' };
    }

    if (name === 'run_calculation') {
      const expr = String(args.expression || '').trim();
      if (!/^[0-9+\-*/().%\s^eE,MathsqrtpowabsroundfloorceilminMaxlog]+$/.test(expr)) {
        return { error: 'Ekspresi matematika mengandung karakter tidak diizinkan.' };
      }
      const normalized = expr.replace(/\^/g, '**');
      const result = Function(`"use strict"; return (${normalized});`)();
      if (typeof result !== 'number' || !Number.isFinite(result)) {
        return { error: 'Hasil perhitungan tidak valid.' };
      }
      return { expression: expr, result, formatted_id: result.toLocaleString('id-ID') };
    }

    if (name === 'create_file') {
      const filename = sanitizeFilename(args.filename);
      const content = String(args.content ?? '');
      const filePath = path.join(getChatFilesDir(targetJid), filename);
      fs.writeFileSync(filePath, content, 'utf-8');
      const sent = await sendFileToWA(targetJid, filePath, filename, args.caption);
      return { created: true, filename, bytes: Buffer.byteLength(content, 'utf-8'), sent_to_whatsapp: sent };
    }

    if (name === 'edit_file') {
      const filename = sanitizeFilename(args.filename);
      const filePath = path.join(getChatFilesDir(targetJid), filename);
      if (!fs.existsSync(filePath)) return { error: `File "${filename}" belum ada. Gunakan create_file dulu.` };
      let current = fs.readFileSync(filePath, 'utf-8');
      const mode = String(args.mode || 'overwrite').toLowerCase();
      const newText = String(args.new_text ?? '');
      if (mode === 'replace') {
        const findText = String(args.find_text ?? '');
        if (!findText || !current.includes(findText)) {
          return { error: `Teks "${findText}" tidak ditemukan di dalam ${filename}.` };
        }
        current = current.split(findText).join(newText);
      } else if (mode === 'append') {
        current = current + (current.endsWith('\n') || !current ? '' : '\n') + newText;
      } else {
        current = newText;
      }
      fs.writeFileSync(filePath, current, 'utf-8');
      const sent = await sendFileToWA(targetJid, filePath, filename, `✏️ File *${filename}* berhasil diedit.`);
      return { edited: true, filename, mode, bytes: Buffer.byteLength(current, 'utf-8'), sent_to_whatsapp: sent };
    }

    if (name === 'read_file') {
      const filename = sanitizeFilename(args.filename);
      const filePath = path.join(getChatFilesDir(targetJid), filename);
      if (!fs.existsSync(filePath)) return { error: `File "${filename}" tidak ditemukan.` };
      const content = fs.readFileSync(filePath, 'utf-8');
      return { filename, content: content.slice(0, 8000), length: content.length };
    }

    if (name === 'list_files') {
      const files = listChatFiles(targetJid);
      return { count: files.length, files };
    }

    if (name === 'make_text_sticker') {
      const st = String(args.style || 'brat').toLowerCase(); const webp = st === 'bratvid' ? await makeAnimatedBratSticker(args.text, '#ffffff') : st === 'bratvidgreen' ? await makeAnimatedBratSticker(args.text, '#8ACE00') : st === 'attp' ? await makeAnimatedAttpSticker(args.text) : await makeStyledTextStickerV53(args.text, st, 'Neon AI');
      if (activeSock && targetJid) {
        await activeSock.sendMessage(targetJid, { sticker: webp });
      }
      return { sticker_sent: true, style: args.style || 'brat', text: args.text };
    }

    if (name === 'make_qr_code') {
      const png = await QRCode.toBuffer(String(args.data || ''), { width: 512, margin: 2 });
      if (activeSock && targetJid) {
        await activeSock.sendMessage(targetJid, { image: png, caption: `📱 QR Code untuk:\n${args.data}` });
      }
      return { qr_sent: true, data: args.data };
    }

    if (name === 'save_memory') {
      const mems = loadMemories();
      const key = String(args.key || 'umum').trim().toLowerCase();
      const value = String(args.value || '').trim();
      const idx = mems.findIndex((m) => m.key === key);
      const entry = { key, value, updatedAt: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) };
      if (idx >= 0) mems[idx] = entry;
      else mems.push(entry);
      saveMemories(mems);
      return { saved: entry, total_memories: mems.length };
    }

    if (name === 'recall_memory') {
      const mems = loadMemories();
      const q = String(args.query || '').trim().toLowerCase();
      const matched = q
        ? mems.filter((m) => m.key.includes(q) || m.value.toLowerCase().includes(q))
        : mems;
      return { count: matched.length, memories: matched.slice(-20) };
    }

    if (name === 'read_wa_history') {
      return queryBridgeHistory({
        query: args.query || '',
        jid: args.chat_name_or_jid || '',
        archivedOnly: Boolean(args.archived_only),
        limit: Number(args.limit || 25)
      });
    }

    if (name === 'inspect_wa_media') {
      const found = getBridgeRawMessage(args.message_id);
      if (!found) return { error: 'Pesan media tidak ditemukan di riwayat.' };
      if (!found.rawMsg) {
        return {
          error: 'Metadata media tercatat, tetapi buffer media asli tidak ada di RAM (sudah ter-restart atau di luar batas 20 media terbaru per chat).',
          meta: { id: found.entry.id, mediaType: found.entry.mediaType, fileName: found.entry.fileName, text: found.entry.text, timeWIB: found.entry.timeWIB }
        };
      }
      const mediaPart = await extractMediaPart(found.rawMsg);
      if (!mediaPart) return { error: 'Media gagal diunduh atau format/ukurannya melebihi batas.' };
      const q = String(args.question || 'Baca dan rangkum seluruh isi, teks, angka, dan detail penting dari media ini secara akurat.').trim();
      const out = await callModelWithFallback(
        [{ role: 'user', parts: [mediaPart, { text: q }] }],
        { temperature: 0.2 },
        'LOW'
      );
      return {
        message_id: found.entry.id,
        chat: found.chat.name || found.chat.lastPushName || found.chat.jid,
        archived: Boolean(found.chat.archived),
        mediaType: found.entry.mediaType,
        fileName: found.entry.fileName,
        analysis: out?.res?.text || '(Tidak ada hasil analisis)'
      };
    }

    if (name === 'read_wa_history') {
      return queryBridgeHistory({
        query: args.query || '',
        jid: args.chat_name_or_jid || '',
        archivedOnly: Boolean(args.archived_only),
        limit: Number(args.limit || 25)
      });
    }

    if (name === 'inspect_wa_media') {
      const found = getBridgeRawMessage(args.message_id);
      if (!found) return { error: 'Pesan media tidak ditemukan di riwayat.' };
      if (!found.rawMsg) {
        return {
          error: 'Metadata media tercatat, tetapi buffer media asli tidak ada di RAM (sudah ter-restart atau di luar batas 20 media terbaru per chat).',
          meta: { id: found.entry.id, mediaType: found.entry.mediaType, fileName: found.entry.fileName, text: found.entry.text, timeWIB: found.entry.timeWIB }
        };
      }
      const mediaPart = await extractMediaPart(found.rawMsg);
      if (!mediaPart) return { error: 'Media gagal diunduh atau format/ukurannya melebihi batas.' };
      const q = String(args.question || 'Baca dan rangkum seluruh isi, teks, angka, dan detail penting dari media ini secara akurat.').trim();
      const out = await callModelWithFallback(
        [{ role: 'user', parts: [mediaPart, { text: q }] }],
        { temperature: 0.2 },
        'LOW'
      );
      return {
        message_id: found.entry.id,
        chat: found.chat.name || found.chat.lastPushName || found.chat.jid,
        archived: Boolean(found.chat.archived),
        mediaType: found.entry.mediaType,
        fileName: found.entry.fileName,
        analysis: out?.res?.text || '(Tidak ada hasil analisis)'
      };
    }

    if (name === 'manage_records') {
      const records = loadRecords();
      const action = String(args.action || 'list').toLowerCase();
      if (action === 'add') {
        const item = {
          id: records.length ? Math.max(...records.map((x) => x.id)) + 1 : 1,
          type: args.type || 'note',
          content: args.content || '',
          amount: args.amount ? Number(args.amount) : null,
          done: false,
          createdAt: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })
        };
        records.push(item);
        saveRecords(records);
        let sheetsSynced = false;
        if (SHEETS_WEBHOOK_URL) {
          try {
            const sr = await fetch(SHEETS_WEBHOOK_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(item)
            });
            sheetsSynced = sr.ok;
          } catch {}
        }
        return { saved: item, sheetsSynced };
      }
      if (action === 'done') {
        const target = records.find((x) => x.id === Number(args.id));
        if (!target) return { error: `Item ID ${args.id} tidak ditemukan.` };
        target.done = true;
        saveRecords(records);
        return { updated: target };
      }
      if (action === 'delete') {
        const idx = records.findIndex((x) => x.id === Number(args.id));
        if (idx === -1) return { error: `Item ID ${args.id} tidak ditemukan.` };
        const [removed] = records.splice(idx, 1);
        saveRecords(records);
        return { deleted: removed };
      }
      if (action === 'summary') {
        const openTasks = records.filter((x) => x.type === 'task' && !x.done);
        const expenses = records.filter((x) => x.type === 'expense');
        const totalExpense = expenses.reduce((s, x) => s + Number(x.amount || 0), 0);
        return {
          open_tasks_count: openTasks.length,
          open_tasks: openTasks,
          expense_count: expenses.length,
          total_expense_idr: totalExpense,
          notes_count: records.filter((x) => x.type === 'note').length
        };
      }
      const filtered = args.type ? records.filter((x) => x.type === args.type) : records;
      return { count: filtered.length, items: filtered.slice(-15) };
    }

    if (name === 'set_reminder') {
      const mins = Math.max(1, Math.min(1440, Number(args.delay_minutes || 1)));
      const msgText = String(args.message || 'Pengingat dari AI Agent').trim();
      const dueAt = new Date(Date.now() + mins * 60 * 1000).toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' });
      activeReminders.push({ dueAt, message: msgText });
      setTimeout(async () => {
        try {
          if (activeSock && targetJid) {
            await activeSock.sendMessage(targetJid, { text: `⏰ *[REMINDER]* ${msgText}` });
            pushActivity('REMINDER', msgText);
          }
        } catch {}
      }, mins * 60 * 1000);
      return { scheduled: true, delay_minutes: mins, due_wib: dueAt, message: msgText };
    }

    if (name === 'set_daily_briefing') {
      const timeStr = String(args.time_wib || '07:00').trim();
      if (!/^\d{2}:\d{2}$/.test(timeStr)) return { error: 'Format jam harus HH:MM (contoh 07:00).' };
      dailyBriefing = { time: timeStr, topic: String(args.topic || 'berita teknologi & AI terkini').trim(), jid: targetJid, lastSentDate: '' };
      return { scheduled: true, dailyBriefing };
    }

    return { error: `Tool ${name} tidak dikenal.` };
  } catch (e) {
    return { error: e?.message || String(e) };
  }
}

async function runToolAgent(jid, promptText, mediaPart, systemInstruction, tools = AGENT_TOOLS, thinkingLevel = 'HIGH', history = []) {
  const userParts = [];
  if (mediaPart) userParts.push(mediaPart);
  userParts.push({ text: promptText || 'Analisis media ini secara lengkap.' });

  const contents = [...history, { role: 'user', parts: userParts }];
  const config = {
    systemInstruction,
    temperature: 0.25,
    maxOutputTokens: 8192,
    ...(tools.length ? { tools: [{ functionDeclarations: tools }] } : {})
  };

  for (let step = 0; step < 3; step++) {
    const out = await callModelWithFallback(contents, config, thinkingLevel);
    if (!out?.res) {
      if (out?.error === 'QUOTA_EXHAUSTED') {
        return { error: 'QUOTA_EXHAUSTED', text: '⚠️ Kuota harian Free Tier di semua API Key sedang habis (429).' };
      }
      return { error: 'ALL_FAILED', text: '⚠️ Semua model Gemini sedang sibuk, coba lagi sebentar ya.' };
    }

    const calls = out.res.functionCalls;
    if (calls && calls.length > 0) {
      const modelContent = out.res.candidates?.[0]?.content;
      if (modelContent) contents.push(modelContent);
      const responseParts = [];
      for (const call of calls) {
        const result = await executeAgentTool(call.name, call.args || {}, jid);
        responseParts.push({ functionResponse: { name: call.name, response: { result } } });
      }
      contents.push({ role: 'user', parts: responseParts });
      continue;
    }

    return { text: (out.res.text || '').trim(), model: out.model, level: out.level };
  }
  return { error: 'MAX_STEPS', text: '⚠️ Agent mencapai batas langkah tool.' };
}

async function runNeonMultiAgentSwarm(jid, text, mediaPart = null, mode = 'full') {
  if (!AI_CLIENTS.length) return '⚠️ GEMINI_API_KEYS belum diisi di Render.';
  totalMultiAgentRuns++;
  const mems = loadMemories();
  const memContext = mems.length
    ? `\n\n[Memori Jangka Panjang Pemilik]:\n${mems.slice(-10).map((m) => `- ${m.key}: ${m.value}`).join('\n')}`
    : '';
  const prevHistory = agentHistories.get(jid) || [];

  pushActivity('AGENT:PLANNER', `[${mode.toUpperCase()}] ${text || '[Media]'}`);

  let plan = {
    complexity: 'high',
    need_research: mode === 'full' || mode === 'research' || mode === 'reader',
    need_analysis: true,
    need_critic: true,
    research_brief: text || 'Ekstrak seluruh fakta penting dari media/URL ini.',
    analysis_brief: text || 'Analisis mendalam dan eksekusi tool yang diperlukan.',
    success_criteria: 'Akurat, tajam, terverifikasi, tanpa halusinasi.'
  };

  if (false && mode === 'auto') {
    const planOut = await callModelWithFallback(
      `Tugas user: "${text}"${memContext}`,
      { systemInstruction: SWARM_PROMPTS.planner, temperature: 0.1, maxOutputTokens: 2048 },
      'MEDIUM'
    );
    const raw = (planOut?.res?.text || '').replace(/```json|```/g, '').trim();
    try {
      plan = { ...plan, ...JSON.parse(raw) };
    } catch {}
  }

  const parallelTasks = [];
  if (plan.need_research) {
    pushActivity('AGENT:RESEARCHER', plan.research_brief);
    parallelTasks.push(
      runToolAgent(jid, `${plan.research_brief}${memContext}`, mediaPart, SWARM_PROMPTS.researcher, AGENT_TOOLS, 'HIGH', [])
        .then((r) => ({ role: 'Researcher Agent', text: r.text }))
    );
  }
  if (plan.need_analysis) {
    pushActivity('AGENT:ANALYST', plan.analysis_brief);
    parallelTasks.push(
      runToolAgent(jid, `${plan.analysis_brief}${memContext}`, mediaPart, SWARM_PROMPTS.analyst, AGENT_TOOLS, 'HIGH', prevHistory.slice(-4))
        .then((r) => ({ role: 'Quant/Builder Agent', text: r.text }))
    );
  }
  if (!parallelTasks.length) {
    parallelTasks.push(
      runToolAgent(jid, `${text}${memContext}`, mediaPart, SWARM_PROMPTS.analyst, AGENT_TOOLS, 'HIGH', prevHistory.slice(-4))
        .then((r) => ({ role: 'Analyst Agent', text: r.text }))
    );
  }

  const spokeResults = await Promise.all(parallelTasks);
  const combinedDossier = spokeResults.map((r) => `=== ${r.role} ===\n${r.text}`).join('\n\n');

  let criticAudit = '';
  if (false && plan.need_critic) {
    pushActivity('AGENT:CRITIC', 'Audit logika, angka & blind spot (XHIGH)');
    const criticOut = await callModelWithFallback(
      `Permintaan User:\n${text || '[Media]'}\n\nKriteria Sukses: ${plan.success_criteria}\n\nLaporan Sub-Agents:\n${combinedDossier}`,
      { systemInstruction: SWARM_PROMPTS.critic, temperature: 0.2, maxOutputTokens: 4096 },
      'XHIGH'
    );
    criticAudit = (criticOut?.res?.text || '').trim();
  }

  const synthPrompt =
    mode === 'tutor'
      ? SWARM_PROMPTS.tutor_synthesizer
      : mode === 'reader'
        ? SWARM_PROMPTS.reader_synthesizer
        : SWARM_PROMPTS.synthesizer;

  pushActivity('AGENT:SYNTHESIZER', `Menyusun jawaban final (${mode}, XHIGH)`);
  const synthOut = await callModelWithFallback(
    `Permintaan Asli User:\n${text || '[Analisis Media]'}${memContext}\n\nLaporan Sub-Agents:\n${combinedDossier}\n\nAudit Red-Team Critic:\n${criticAudit || 'Tidak ada catatan kritis.'}`,
    { systemInstruction: synthPrompt, temperature: 0.3, maxOutputTokens: 8192 },
    'XHIGH'
  );

  const finalReply = (synthOut?.res?.text || combinedDossier).trim();
  const saved = [
    ...prevHistory,
    { role: 'user', parts: [{ text: text || '[Media dikirim]' }] },
    { role: 'model', parts: [{ text: finalReply }] }
  ];
  while (saved.length > 12) saved.shift();
  agentHistories.set(jid, saved);
  return finalReply;
}

setInterval(async () => {
  if (!dailyBriefing || !activeSock || !dailyBriefing.jid) return;
  const now = new Date();
  const hhmm = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false });
  const today = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  if (hhmm === dailyBriefing.time && dailyBriefing.lastSentDate !== today) {
    dailyBriefing.lastSentDate = today;
    pushActivity('BRIEFING', `Mengirim Multi-Agent Daily Briefing (${hhmm} WIB)`);
    const prompt = `Buat Daily Briefing hari ini: cek ringkasan tugas & pengeluaran lewat manage_records(summary), lalu cari update terbaru tentang "${dailyBriefing.topic}" lewat google_search.`;
    const reply = await runNeonMultiAgentSwarm(dailyBriefing.jid, prompt, null, 'full');
    try {
      await activeSock.sendMessage(dailyBriefing.jid, { text: `☀️ *[NEON MULTI-AGENT BRIEFING]*\n\n${reply}` });
    } catch {}
  }
}, 30000);

async function generateAgenticPersonaReply(jid, text, mediaPart = null) {
  if (!AI_CLIENTS.length) return null;
  const prevHistory = chatHistories.get(jid) || [];
  pushActivity('AGENT:PERSONA', `Membalas chat: ${(text || '[Media]').slice(0, 60)}`);

  const out = await runToolAgent(
    jid,
    text || 'Lihat dan tanggapi media yang dikirim ini secara santai.',
    mediaPart,
    SWARM_PROMPTS.persona_agent,
    PERSONA_TOOLS,
    'MEDIUM',
    prevHistory.slice(-8)
  );
  const reply = (out?.text || '').trim();
  if (!reply || out?.error) return null;

  const textOnlyHistory = [
    ...prevHistory,
    { role: 'user', parts: [{ text: text || '[Media dikirim]' }] },
    { role: 'model', parts: [{ text: reply }] }
  ];
  while (textOnlyHistory.length > 10) textOnlyHistory.shift();
  chatHistories.set(jid, textOnlyHistory);
  return reply;
}

async function handleBotCommands(sock, msg, jid, text, hasMedia) {
  const lower = text.toLowerCase();
  if (await handleViralCommands(sock, msg, jid, text, { getQuotedMessage, downloadMediaMessage, pushActivity, callModelWithFallback })) return true;
  
  if (lower === '/menu' || lower === '/help') {
    await sock.sendMessage(jid, {
      text:
        `⚡ *NEON MULTI-AGENT & VIRAL WA BOT v5*\n\n` +
        `🧠 *Multi-Agent AI (5 Agen + XHIGH):*\n` +
        `• */multi <tugas>* — Full 5-Agent Swarm\n` +
        `• */ai <tugas>* — Smart Auto-Agent (bisa suruh buat/edit file, riset, stiker, dll)\n` +
        `• */riset <topik>* — Deep Research Swarm\n` +
        `• */belajar <materi/foto>* — AI Tutor Swarm\n` +
        `• */ringkas <URL/foto/PDF>* — Reader Swarm\n\n` +
        `🎨 *Stiker & Fitur Viral TikTok:*\n` +
        `• */s* atau */stiker* — Kirim/balas foto jadi stiker WA\n` +
        `• */brat <teks>* — Stiker teks gaya brat viral\n` +
        `• */qc <teks>* — Stiker Quote Chat bubble\n` +
        `• */stikerteks <teks>* — Stiker teks neon\n` +
        `• */toimg* — Balas stiker jadi gambar PNG\n` +
        `• */qr <teks/link>* — Buat gambar QR Code\n\n` +
        `📁 *File Studio (Buat & Edit File):*\n` +
        `• */buatfile nama.txt | isi file*\n` +
        `• */editfile nama.txt | teks lama | teks baru*\n` +
        `• */files* — Lihat daftar file tersimpan\n\n` +
        `⚙️ *Kontrol:* */off* · */on* · */status*`
    });
    return true;
  }

  if (lower === '/off') {
    botEnabled = false;
    pushActivity('CMD', 'Auto-reply DIMATIKAN');
    await sock.sendMessage(jid, { text: '[BOT] Auto-reply ke teman DIMATIKAN (tersimpan permanen). Ketik /on untuk menyalakan lagi.' }, { quoted: msg });
    scheduleCloudSync(true);
    return true;
  }
  if (lower === '/on') {
    botEnabled = true;
    pushActivity('CMD', 'Auto-reply DINYALAKAN');
    await sock.sendMessage(jid, { text: '[BOT] Auto-reply ke teman DINYALAKAN (tersimpan permanen).' }, { quoted: msg });
    scheduleCloudSync(true);
    return true;
  }
  if (lower === '/status') {
    const files = listAllBotFiles().length;
    await sock.sendMessage(jid, {
      text: `[BOT] Status: ${botEnabled ? 'ON (Agentic)' : 'OFF'}\nMode: Neon Swarm & Viral Bot v5 (5 Agents · 15 Tools)\nAPI Keys: ${AI_CLIENTS.length} (terakhir: ${lastKeyUsed})\nModel Aktif: ${lastModelUsed} [Thinking: ${lastThinkingUsed}]\nUrutan: ${MODEL_PRIORITY.join(' -> ')}\nSwarm Runs: ${totalMultiAgentRuns} | Tools: ${totalToolCalls} | Files: ${files}`
    });
    return true;
  }

  if (lower === '/s' || lower === '/stiker' || lower === '/sticker') {
    const targetMsg = msg.message?.imageMessage ? msg : getQuotedMessage(msg);
    if (!targetMsg?.message?.imageMessage) {
      await sock.sendMessage(jid, { text: '📸 Kirim foto dengan caption */s* atau balas foto dengan */s* untuk bikin stiker.' }, { quoted: msg });
      return true;
    }
    pushActivity('STICKER', 'Membuat stiker dari foto');
    const buf = await downloadMediaMessage(targetMsg, 'buffer', {});
    const webp = await imageBufferToStickerWebp(buf);
    await sock.sendMessage(jid, { sticker: webp }, { quoted: msg });
    return true;
  }

  if (lower.startsWith('/brat ') || lower.startsWith('/qc ') || lower.startsWith('/stikerteks ')) {
    const isQc = lower.startsWith('/qc ');
    const isNeon = lower.startsWith('/stikerteks ');
    const style = isQc ? 'quote' : isNeon ? 'neon' : 'brat';
    const content = text.slice(text.indexOf(' ') + 1).trim();
    if (!content) return true;
    pushActivity('STICKER', `Membuat stiker ${style}: ${content}`);
    const webp = await makeStyledTextSticker(content, style, msg.pushName || 'User');
    await sock.sendMessage(jid, { sticker: webp }, { quoted: msg });
    return true;
  }

  if (lower === '/toimg') {
    const targetMsg = getQuotedMessage(msg);
    if (!targetMsg?.message?.stickerMessage) {
      await sock.sendMessage(jid, { text: '🖼️ Balas stiker dengan */toimg* untuk mengubahnya jadi gambar PNG.' }, { quoted: msg });
      return true;
    }
    pushActivity('TOIMG', 'Konversi stiker ke PNG');
    const buf = await downloadMediaMessage(targetMsg, 'buffer', {});
    const png = await sharp(buf).png().toBuffer();
    await sock.sendMessage(jid, { image: png, caption: '✅ Stiker berhasil diubah ke gambar.' }, { quoted: msg });
    return true;
  }

  if (lower.startsWith('/qr ')) {
    const data = text.slice(4).trim();
    if (!data) return true;
    pushActivity('QR', data);
    const png = await QRCode.toBuffer(data, { width: 512, margin: 2 });
    await sock.sendMessage(jid, { image: png, caption: `📱 QR Code:\n${data}` }, { quoted: msg });
    return true;
  }

  if (lower === '/files') {
    const files = listChatFiles(jid);
    await sock.sendMessage(jid, {
      text: files.length ? `📁 *Daftar File (${files.length}):*\n` + files.map((f, i) => `${i + 1}. ${f}`).join('\n') : '📁 Belum ada file tersimpan.'
    });
    return true;
  }
  if (lower.startsWith('/buatfile ')) {
    const raw = text.slice(10);
    const sep = raw.indexOf('|');
    if (sep === -1) {
      await sock.sendMessage(jid, { text: 'Format: */buatfile nama.txt | isi file*' });
      return true;
    }
    const filename = sanitizeFilename(raw.slice(0, sep).trim());
    const content = raw.slice(sep + 1).trim();
    const filePath = path.join(getChatFilesDir(jid), filename);
    fs.writeFileSync(filePath, content, 'utf-8');
    pushActivity('FILE:CREATE', filename);
    await sendFileToWA(jid, filePath, filename);
    return true;
  }
  if (lower.startsWith('/editfile ')) {
    const parts = text.slice(10).split('|').map((s) => s.trim());
    if (parts.length < 3) {
      await sock.sendMessage(jid, { text: 'Format: */editfile nama.txt | teks lama | teks baru*' });
      return true;
    }
    const [rawName, oldText, newText] = parts;
    const filename = sanitizeFilename(rawName);
    const filePath = path.join(getChatFilesDir(jid), filename);
    if (!fs.existsSync(filePath)) {
      await sock.sendMessage(jid, { text: `⚠️ File *${filename}* tidak ditemukan.` });
      return true;
    }
    const current = fs.readFileSync(filePath, 'utf-8');
    const updated = current.split(oldText).join(newText);
    fs.writeFileSync(filePath, updated, 'utf-8');
    pushActivity('FILE:EDIT', filename);
    await sendFileToWA(jid, filePath, filename, `✏️ File *${filename}* berhasil diedit.`);
    return true;
  }

  const agentMap = [
    { prefix: '/multi', mode: 'full', icon: '🧠 *Neon Swarm:*\n' },
    { prefix: '/ai', mode: 'auto', icon: '🤖 ' },
    { prefix: '/riset', mode: 'research', icon: '🔎 ' },
    { prefix: '/belajar', mode: 'tutor', icon: '📚 ' },
    { prefix: '/ringkas', mode: 'reader', icon: '📄 ' }
  ];
  for (const cmd of agentMap) {
    if (lower === cmd.prefix || lower.startsWith(`${cmd.prefix} `)) {
      const prompt = text.slice(cmd.prefix.length).trim();
      if (!prompt && !hasMedia) {
        await sock.sendMessage(
          jid,
          { text: `⚠️ Tulis pertanyaan atau tugas setelah *${cmd.prefix}* (atau kirim bareng foto/dokumen).\nContoh: *${cmd.prefix} jelaskan fotosintesis singkat*` },
          { quoted: msg }
        );
        return true;
      }
      totalMessagesHandled++;
      await sock.sendPresenceUpdate('composing', jid);
      const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
      const reply = await runNeonMultiAgentSwarm(jid, prompt, mediaPart, cmd.mode);
      await sock.sendMessage(jid, { text: `${cmd.icon}${reply}` }, { quoted: msg });
      await sock.sendPresenceUpdate('paused', jid);
      return true;
    }
  }

  return false;
}

let reconnectTimer = null;
function scheduleReconnect(delayMs = 4000) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWA().catch((e) => console.error('[WA] Reconnect error:', e?.message || e));
  }, delayMs);
}

async function startWA() {
  if (activeSock) {
    try { activeSock.ev.removeAllListeners(); } catch {}
    try { activeSock.end?.(); } catch {}
    activeSock = null;
  }
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info');
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version, auth: state, logger: pino({ level: 'silent' }),
    printQRInTerminal: false, browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false, syncFullHistory: false,
    keepAliveIntervalMs: 25000, connectTimeoutMs: 60000
  });
  activeSock = sock;
  sock.ev.on('creds.update', async () => {
    await saveCreds();
    scheduleCloudSync(false);
  });

  if (PAIRING_MODE === 'code' && !sock.authState.creds.registered && PHONE_NUMBER) {
    botStatus = 'waiting_pairing';
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(PHONE_NUMBER);
        const fmt = code?.match(/.{1,4}/g)?.join('-') || code;
        console.log('=========================================');
        console.log(`[WA] KODE PAIRING: ${fmt}`);
        console.log('=========================================');
        pushActivity('PAIRING', `Kode baru dibuat: ${fmt}`);
      } catch (e) { console.error('[WA] Gagal pairing code:', e?.message || e); }
    }, 3000);
  }

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      botStatus = 'waiting_qr';
      try {
        latestQrDataUrl = await QRCode.toDataURL(qr, { width: 360, margin: 2 });
        latestQrUpdatedAt = new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' });
        pushActivity('QR', 'Kode QR baru siap dipindai di /qr');
      } catch (e) { console.error('[WA] Gagal render QR:', e?.message || e); }
    }
    if (connection === 'open') {
      latestQrDataUrl = null;
      botStatus = 'connected';
      console.log(`[WA] Terhubung! Neon Swarm & Viral Bot v5 aktif (${AI_CLIENTS.length} API Key).`);
      pushActivity('SYSTEM', `WhatsApp terhubung (${AI_CLIENTS.length} API Key aktif)`);
      sock.groupFetchAllParticipating().then((map) => {
        for (const g of Object.values(map || {})) {
          if (g?.id && g?.subject) groupSubjectCache.set(g.id, g.subject);
        }
        scheduleCloudSync(true);
      }).catch(() => { scheduleCloudSync(true); });
    } else if (connection === 'close') {
      latestQrDataUrl = null;
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        botStatus = 'resetting_session';
        console.log('[WA] Logged out (401), mereset sesi untuk membuat kode pairing baru...');
        pushActivity('SYSTEM', 'Sesi keluar (401), otomatis reset & buat kode pairing baru');
        try { fs.rmSync('./auth_info', { recursive: true, force: true }); } catch {}
        saveCloudState(getCloudCtx(false)).catch(() => {});
        scheduleReconnect(3000);
      } else {
        botStatus = 'reconnecting';
        console.log(`[WA] Putus (${code}), reconnect...`);
        pushActivity('SYSTEM', `Koneksi putus (${code}), reconnect otomatis`);
        scheduleReconnect(4000);
      }
    }
  });

  sock.ev.on('chats.upsert', (chats = []) => {
    for (const c of chats) {
      if (!c?.id) continue;
      const archived = typeof c.archive === 'boolean' ? c.archive : (typeof c.archived === 'boolean' ? c.archived : undefined);
      markBridgeChatMeta(c.id, { archived, name: c.name || c.subject || '' });
    }
    scheduleCloudSync(false);
  });

  sock.ev.on('chats.update', (updates = []) => {
    for (const u of updates) {
      if (!u?.id) continue;
      const archived = typeof u.archive === 'boolean' ? u.archive : (typeof u.archived === 'boolean' ? u.archived : undefined);
      markBridgeChatMeta(u.id, { archived, name: u.name || u.subject || '' });
    }
    scheduleCloudSync(false);
  });

  sock.ev.on('messaging-history.set', ({ chats = [], messages = [] }) => {
    for (const c of chats) {
      if (!c?.id) continue;
      const archived = typeof c.archive === 'boolean' ? c.archive : (typeof c.archived === 'boolean' ? c.archived : undefined);
      markBridgeChatMeta(c.id, { archived, name: c.name || c.subject || '' });
    }
    for (const msg of messages.slice(-400)) {
      try {
        if (!msg?.message) continue;
        const jid = msg.key?.remoteJid || '';
        if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) continue;
        const unwrapped = unwrapMessage(msg.message);
        const text = getText(unwrapped).trim();
        const hasMedia = Boolean(
          unwrapped.imageMessage || unwrapped.videoMessage || unwrapped.stickerMessage ||
          unwrapped.audioMessage || unwrapped.documentMessage
        );
        if (!text && !hasMedia) continue;
        recordBridgeMessage(msg, jid, text, hasMedia);
      } catch {}
    }
    scheduleCloudSync(false);
  });

  const processedMsgIds = new Set();
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        if (type === 'append' && !msg.key.fromMe) continue;
        const msgId = msg.key?.id;
        if (msgId) {
          if (processedMsgIds.has(msgId)) continue;
          processedMsgIds.add(msgId);
          if (processedMsgIds.size > 500) {
            const first = processedMsgIds.values().next().value;
            processedMsgIds.delete(first);
          }
        }
        const jid = msg.key.remoteJid || '';
        if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) continue;
        const ts = Number(msg.messageTimestamp || 0);
        const cutoff = msg.key.fromMe ? botStartTimestamp - 120 : botStartTimestamp - 15;
        if (ts && ts < cutoff) continue;
        const unwrappedMsg = unwrapMessage(msg.message);
        const text = getText(unwrappedMsg).trim();
        const hasMedia = Boolean(
          unwrappedMsg.imageMessage ||
          unwrappedMsg.videoMessage ||
          unwrappedMsg.stickerMessage ||
          unwrappedMsg.audioMessage ||
          unwrappedMsg.documentMessage
        );
        if (!text && !hasMedia) continue;
        recordBridgeMessage(msg, jid, text, hasMedia);
        scheduleCloudSync(false);

        if (jid.endsWith('@g.us') && !groupSubjectCache.has(jid)) {
          try {
            const meta = await sock.groupMetadata(jid);
            if (meta?.subject) { groupSubjectCache.set(jid, meta.subject); markBridgeChatMeta(jid, { name: meta.subject }); }
          } catch {}
        }

        if (msg.key.fromMe) {
          if (jid.endsWith('@g.us') && isSilentGroup(jid)) continue;
          await handleBotCommands(sock, msg, jid, text, hasMedia);
          continue;
        }

        if (!botEnabled) continue;
        if (jid.endsWith('@g.us') && isSilentGroup(jid)) continue;
        if (!REPLY_GROUPS && jid.endsWith('@g.us')) continue;
   
        const lower = text.toLowerCase();
        if (isViralFriendCommand(lower)) {
          await handleBotCommands(sock, msg, jid, text, hasMedia);
          continue;
        }

        totalMessagesHandled++;
        pushActivity('CHAT', `${jid.split('@')[0]}: ${text || '[Media]'}`);
        await sock.sendPresenceUpdate('composing', jid);
        const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
        const reply = await generateAgenticPersonaReply(jid, text, mediaPart);
        if (reply) {
          await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 1500)));
          await sock.sendMessage(jid, { text: reply }, { quoted: msg });
        }
        await sock.sendPresenceUpdate('paused', jid);
      } catch (e) { console.error('[WA] Error pesan:', e?.message || e); }
    }
  });
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    console.log(`[CLOUD] Menerima ${sig}, menyimpan snapshot terakhir sebelum mati...`);
    try { await saveCloudState(getCloudCtx(true)); } catch {}
    process.exit(0);
  });
}

(async () => {
  const restored = await restoreCloudState(getCloudCtx(true));
  if (typeof restored?.botEnabled === 'boolean') {
    botEnabled = restored.botEnabled;
    console.log(`[CLOUD] Status auto-reply dipulihkan: ${botEnabled ? 'ON' : 'OFF'}`);
  }
  await startWA();
})().catch((e) => console.error('[FATAL]', e));
