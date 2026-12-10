process.on('unhandledRejection', (err) => console.error('[WARN]', err?.message || err));
process.on('uncaughtException', (err) => console.error('[WARN]', err?.message || err));
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import pino from 'pino';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import { GoogleGenAI, Type } from '@google/genai';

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

const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-4-neon').trim();
const GEMINI_FALLBACK_MODELS = (
  process.env.GEMINI_FALLBACK_MODELS || 'gemini-4-hydrogen,gemini-3.8-flash,gemini-3.6-flash'
)
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
const MODEL_PRIORITY = [...new Set([GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS])];
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 25000);
const PHONE_NUMBER = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
const REPLY_GROUPS = (process.env.REPLY_GROUPS || 'false').toLowerCase() === 'true';
const SHEETS_WEBHOOK_URL = (process.env.SHEETS_WEBHOOK_URL || '').trim();
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const DATA_FILE = path.resolve('./agent_data.json');
const QUOTA_COOLDOWN_MS = 10 * 60 * 1000;

const personaPrompt = fs.existsSync(path.resolve('./persona.txt'))
  ? fs.readFileSync(path.resolve('./persona.txt'), 'utf-8').trim()
  : 'Balas chat WhatsApp dengan bahasa Indonesia santai, singkat, dan natural.';

const MULTI_AGENT_PROMPTS = {
  orchestrator: `Kamu adalah Lead Orchestrator Agent (tingkat penalaran frontier).
Analisis tugas user dan pecah menjadi rencana singkat JSON murni tanpa markdown:
{"use_multi_agent": true/false, "need_research": true/false, "need_analysis": true/false, "research_task": "...", "analysis_task": "...", "direct_mode": "general|research|tutor|reader"}
Aturan:
- Set use_multi_agent=true jika pertanyaan kompleks, strategis, butuh riset + hitungan/analisis mendalam, perbandingan, atau perencanaan.
- Set use_multi_agent=false jika pertanyaan sederhana/singkat (misal cek jam, catat 1 hal, pasang reminder, sapaan).`,

  researcher: `Kamu adalah Specialist Researcher Agent.
Tugasmu mencari fakta terkini, data akurat, dan membaca halaman web menggunakan tools (google_search, read_webpage, get_current_time).
Keluarkan temuan riset yang padat, faktual, dan terverifikasi dalam poin-poin singkat.`,

  analyst: `Kamu adalah Specialist Quant, Coder & Operations Agent.
Tugasmu melakukan analisis mendalam, perhitungan presisi (gunakan run_calculation), menyusun kode/strategi, serta mengelola tugas/pengeluaran/pengingat (manage_records, set_reminder, set_daily_briefing).
Keluarkan analisis tajam, angka akurat, dan opsi paling optimal.`,

  synthesizer: `Kamu adalah Lead Critic & Synthesizer Agent (standar kecerdasan Gemini 4 Neon).
Kamu menerima hasil dari sub-agent (Researcher & Analyst). Tugasmu:
1. Verifikasi logika, hilangkan hal klise/bertele-tele, dan gabungkan insight terbaik.
2. Susun jawaban final yang sangat cerdas, tajam, terstruktur rapi untuk dibaca di WhatsApp (pakai *bold* dan bullet seperlunya).
3. Selalu akhiri dengan rekomendasi konkret atau langkah aksi paling bernilai.`,

  general: `Kamu adalah Autonomous Multi-Agent Copilot tingkat lanjut milik pemilik nomor WhatsApp ini.
Berpikirlah tajam dan terstruktur. Gunakan tools secara proaktif (get_current_time, google_search, read_webpage, run_calculation, manage_records, set_reminder, set_daily_briefing). Jawab dengan bahasa Indonesia yang cerdas, langsung ke inti, dan praktis.`,

  research: `Kamu adalah Deep Research Specialist Agent. Gunakan google_search dan/atau read_webpage, lalu susun laporan WhatsApp yang tajam: *Ringkasan Eksekutif*, *Fakta Utama*, *Analisis Risiko & Peluang*, dan *Rekomendasi Konkret*.`,

  tutor: `Kamu adalah Personal AI Tutor kelas atas. Jelaskan konsep dengan analogi jernih, uraikan langkah step-by-step (pakai run_calculation untuk hitungan pasti), lalu tutup dengan 2 soal latihan singkat.`,

  reader: `Kamu adalah Document & Web Reader Specialist Agent. Jika ada URL panggil read_webpage; jika ada foto/PDF/voice note analisis tuntas. Keluarkan: *Inti Utama*, *Poin Kunci*, dan *Action Items*.`
};

const chatHistories = new Map();
const agentHistories = new Map();
const quotaCooldowns = new Map();
const activityLog = [];
const activeReminders = [];
let dailyBriefing = null;
let botStatus = 'starting';
let botEnabled = true;
let lastModelUsed = GEMINI_MODEL;
let lastKeyUsed = AI_CLIENTS[0]?.id || 'NONE';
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
  if (activityLog.length > 35) activityLog.pop();
}

function loadRecords() {
  try {
    if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
  } catch {}
  return [];
}

function saveRecords(records) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(records, null, 2));
  } catch (e) {
    console.error('[DATA] Gagal simpan data:', e?.message || e);
  }
}

function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>WA-Gemini Multi-Agent System</title>
<style>
  :root { --bg:#0b0f19; --card:#131a2a; --border:#1f2940; --text:#e5ecf6; --muted:#8b9bb4; --accent:#38bdf8; --green:#22c55e; --amber:#f59e0b; }
  * { box-sizing:border-box; margin:0; padding:0; font-family:Inter,system-ui,-apple-system,sans-serif; }
  body { background:var(--bg); color:var(--text); padding:24px; max-width:1060px; margin:0 auto; line-height:1.5; }
  header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:24px; }
  h1 { font-size:1.45rem; letter-spacing:-0.02em; }
  .badge { display:inline-flex; align-items:center; gap:8px; padding:6px 12px; border-radius:999px; font-size:.82rem; font-weight:600; background:rgba(34,197,94,.12); color:var(--green); border:1px solid rgba(34,197,94,.3); }
  .badge.warn { background:rgba(245,158,11,.12); color:var(--amber); border-color:rgba(245,158,11,.3); }
  .dot { width:8px; height:8px; border-radius:50%; background:currentColor; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:14px; margin-bottom:20px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:18px; }
  .label { color:var(--muted); font-size:.76rem; text-transform:uppercase; letter-spacing:.06em; margin-bottom:6px; }
  .val { font-size:1.3rem; font-weight:700; color:var(--text); }
  .sub { color:var(--muted); font-size:.82rem; margin-top:4px; }
  .two { display:grid; grid-template-columns:1.15fr .85fr; gap:16px; }
  @media (max-width:760px){ .two { grid-template-columns:1fr; } }
  h2 { font-size:1rem; margin-bottom:12px; color:var(--accent); }
  ul { list-style:none; display:flex; flex-direction:column; gap:8px; max-height:360px; overflow-y:auto; }
  li { padding:10px 12px; background:rgba(255,255,255,.025); border:1px solid var(--border); border-radius:10px; font-size:.86rem; }
  .meta { color:var(--muted); font-size:.75rem; margin-bottom:2px; }
  .pill { display:inline-block; padding:2px 8px; border-radius:6px; font-size:.72rem; font-weight:600; background:rgba(56,189,248,.15); color:var(--accent); margin-right:6px; }
  .done { text-decoration:line-through; color:var(--muted); }
  footer { margin-top:24px; color:var(--muted); font-size:.8rem; text-align:center; }
</style>
</head>
<body>
  <header>
    <div>
      <h1>WA-Gemini Multi-Agent Orchestrator</h1>
      <div class="sub">Orchestrator · Researcher · Analyst · Synthesizer · Multi-Key Auto-Rotation</div>
    </div>
    <div id="statusBadge" class="badge"><span class="dot"></span><span id="statusText">Loading...</span></div>
  </header>

  <section class="grid">
    <div class="card"><div class="label">Model / Key Aktif</div><div class="val" id="activeModel">-</div><div class="sub" id="modelChain">-</div></div>
    <div class="card"><div class="label">Auto-Reply / Keys</div><div class="val" id="autoReply">-</div><div class="sub" id="keyCount">API Keys: 0</div></div>
    <div class="card"><div class="label">Multi-Agent / Tools</div><div class="val" id="counters">0 / 0</div><div class="sub">4 Agents · 7 Tools</div></div>
    <div class="card"><div class="label">Total Pengeluaran</div><div class="val" id="totalExpense">Rp 0</div><div class="sub" id="briefingInfo">Briefing: Belum disetel</div></div>
  </section>

  <section class="two">
    <div class="card">
      <h2>Live Multi-Agent &amp; Tool Telemetry</h2>
      <ul id="activityList"><li>Memuat aktivitas...</li></ul>
    </div>
    <div class="card">
      <h2>Tasks, Notes &amp; Expenses</h2>
      <ul id="recordsList"><li>Memuat catatan...</li></ul>
    </div>
  </section>

  <footer>Auto-refresh setiap 8 detik · Powered by Node.js, Baileys &amp; Gemini 4 Multi-Agent Architecture</footer>
<script>
async function refresh() {
  try {
    const r = await fetch('/api/stats');
    const d = await r.json();
    const badge = document.getElementById('statusBadge');
    badge.className = 'badge' + (d.status === 'connected' ? '' : ' warn');
    document.getElementById('statusText').textContent = d.status.toUpperCase();
    document.getElementById('activeModel').textContent = (d.lastModelUsed || d.model) + ' (' + (d.lastKeyUsed || '-') + ')';
    document.getElementById('modelChain').textContent = (d.models || []).join(' → ');
    document.getElementById('autoReply').textContent = d.enabled ? 'ON' : 'OFF';
    document.getElementById('keyCount').textContent = 'API Keys: ' + (d.apiKeysCount || 0) + ' · Grup: OFF';
    document.getElementById('counters').textContent = d.totalMultiAgentRuns + ' / ' + d.totalToolCalls;
    document.getElementById('totalExpense').textContent = 'Rp ' + Number(d.totalExpense || 0).toLocaleString('id-ID');
    document.getElementById('briefingInfo').textContent = d.dailyBriefing ? ('Briefing: ' + d.dailyBriefing.time + ' WIB') : 'Briefing: Belum disetel';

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
app.get('/', (_req, res) => res.status(200).type('html').send(renderDashboardHtml()));
app.get('/health', (_req, res) => res.status(200).send('OK'));
app.get('/api/stats', (_req, res) => {
  const records = loadRecords();
  const totalExpense = records
    .filter((r) => r.type === 'expense' && Number(r.amount))
    .reduce((sum, r) => sum + Number(r.amount), 0);
  res.status(200).json({
    ok: true,
    status: botStatus,
    enabled: botEnabled,
    mode: 'multi-agent-orchestrator-v3',
    apiKeysCount: AI_CLIENTS.length,
    model: GEMINI_MODEL,
    lastModelUsed,
    lastKeyUsed,
    models: MODEL_PRIORITY,
    totalMessagesHandled,
    totalToolCalls,
    totalMultiAgentRuns,
    totalExpense,
    dailyBriefing,
    activeReminders: activeReminders.slice(-10),
    records: records.slice(-20),
    activityLog
  });
});
app.listen(PORT, () => console.log(`[SERVER] Multi-Agent Mission Control aktif di port ${PORT} (${AI_CLIENTS.length} API Key)`));

function getText(m) {
  return (
    m?.conversation ||
    m?.extendedTextMessage?.text ||
    m?.imageMessage?.caption ||
    m?.videoMessage?.caption ||
    m?.documentMessage?.caption ||
    ''
  );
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
  const m = msg.message || {};
  let mimeType = null;
  let fileLength = 0;

  if (m.imageMessage) {
    mimeType = m.imageMessage.mimetype || 'image/jpeg';
    fileLength = Number(m.imageMessage.fileLength || 0);
  } else if (m.audioMessage) {
    mimeType = (m.audioMessage.mimetype || 'audio/ogg').split(';')[0].trim();
    fileLength = Number(m.audioMessage.fileLength || 0);
  } else if (m.documentMessage) {
    const docMime = (m.documentMessage.mimetype || '').split(';')[0].trim();
    if (docMime === 'application/pdf' || docMime.startsWith('text/')) {
      mimeType = docMime;
      fileLength = Number(m.documentMessage.fileLength || 0);
    }
  }

  if (!mimeType) return null;
  if (fileLength > MAX_MEDIA_BYTES) return null;

  try {
    const buffer = await downloadMediaMessage(msg, 'buffer', {});
    if (!buffer || buffer.length > MAX_MEDIA_BYTES) return null;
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
    description: 'Membaca isi teks dari URL halaman web yang diberikan user (artikel, dokumentasi, blog, repositori) untuk dirangkum atau dianalisis.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        url: { type: Type.STRING, description: 'URL lengkap halaman web yang ingin dibaca' }
      },
      required: ['url']
    }
  },
  {
    name: 'run_calculation',
    description: 'Menghitung ekspresi matematika/keuangan secara akurat (misal bunga majemuk, persentase, profit/loss, diskon, statistik).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        expression: { type: Type.STRING, description: 'Ekspresi matematika JavaScript aman' }
      },
      required: ['expression']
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
    name: 'set_reminder',
    description: 'Menyetel pengingat yang otomatis mengirim pesan WhatsApp setelah beberapa menit.',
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
    description: 'Menjadwalkan briefing harian proaktif otomatis ke WhatsApp setiap hari pada jam WIB tertentu (HH:MM).',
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

async function callModelWithFallback(contents, config) {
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

      const maxAttempts = mIdx === 0 ? 2 : 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const res = await withTimeout(
            client.models.generateContent({ model, contents, config }),
            GEMINI_TIMEOUT_MS
          );
          lastModelUsed = model;
          lastKeyUsed = keyId;
          console.log(`[GEMINI] OK ${model} (${keyId})`);
          return { res, model, keyId };
        } catch (e) {
          const msg = String(e?.message || e);
          const isSkipImmediately =
            msg.includes('429') ||
            msg.includes('RESOURCE_EXHAUSTED') ||
            msg.includes('403') ||
            msg.includes('404') ||
            msg.includes('NOT_FOUND') ||
            msg.includes('PERMISSION_DENIED');
          console.error(`[GEMINI] ${model} [${keyId}] (${attempt}/${maxAttempts}) gagal:`, msg.slice(0, 220));
          if (isSkipImmediately) {
            if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
              sawQuotaLimit = true;
              quotaCooldowns.set(slot, Date.now() + QUOTA_COOLDOWN_MS);
            }
            break;
          }
          if (attempt < maxAttempts) await sleep(1000);
        }
      }
    }
  }

  return { error: sawQuotaLimit ? 'QUOTA_EXHAUSTED' : 'ALL_FAILED' };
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
      const out = await callModelWithFallback(q, {
        tools: [{ googleSearch: {} }],
        temperature: 0.2,
        maxOutputTokens: 700
      });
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
        .slice(0, 6000);
      return { url: parsed.href, status: resp.status, excerpt: cleanText || 'Halaman tidak berisi teks terbaca.' };
    }

    if (name === 'run_calculation') {
      const expr = String(args.expression || '').trim();
      if (!/^[0-9+\-*/().%\s^eE,MathsqrtpowabsroundfloorceilminMax]+$/.test(expr)) {
        return { error: 'Ekspresi matematika mengandung karakter tidak diizinkan.' };
      }
      const normalized = expr.replace(/\^/g, '**');
      const result = Function(`"use strict"; return (${normalized});`)();
      if (typeof result !== 'number' || !Number.isFinite(result)) {
        return { error: 'Hasil perhitungan tidak valid.' };
      }
      return { expression: expr, result, formatted_id: result.toLocaleString('id-ID') };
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

async function runSingleSpecialist(jid, text, mediaPart = null, role = 'general', useHistory = true) {
  if (!AI_CLIENTS.length) return '⚠️ GEMINI_API_KEYS belum diisi di Render.';
  const prevHistory = useHistory ? agentHistories.get(jid) || [] : [];
  const userParts = [];
  if (mediaPart) userParts.push(mediaPart);
  userParts.push({ text: text || 'Analisis media ini secara lengkap.' });

  const contents = [...prevHistory, { role: 'user', parts: userParts }];
  const config = {
    systemInstruction: MULTI_AGENT_PROMPTS[role] || MULTI_AGENT_PROMPTS.general,
    temperature: role === 'tutor' ? 0.5 : 0.3,
    maxOutputTokens: 2048,
    tools: [{ functionDeclarations: AGENT_TOOLS }]
  };

  for (let step = 0; step < 5; step++) {
    const out = await callModelWithFallback(contents, config);
    if (!out?.res) {
      if (out?.error === 'QUOTA_EXHAUSTED') {
        return '⚠️ Kuota harian Free Tier di semua API Key sedang habis (429).';
      }
      return '⚠️ Semua model Gemini sedang sibuk, coba lagi sebentar ya.';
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

    const reply = (out.res.text || '').trim();
    if (!reply) return '⚠️ Respons kosong dari model.';
    if (useHistory) {
      const saved = [
        ...prevHistory,
        { role: 'user', parts: [{ text: text || '[Media dikirim]' }] },
        { role: 'model', parts: [{ text: reply }] }
      ];
      while (saved.length > 12) saved.shift();
      agentHistories.set(jid, saved);
    }
    return reply;
  }
  return '⚠️ Agent mencapai batas langkah tool.';
}

async function runMultiAgentCrew(jid, text, mediaPart = null, forceCrew = false) {
  if (!AI_CLIENTS.length) return '⚠️ GEMINI_API_KEYS belum diisi di Render.';
  totalMultiAgentRuns++;
  pushActivity('ORCHESTRATOR', `Memetakan tugas: ${text || '[Media]'}`);

  let plan = {
    use_multi_agent: forceCrew,
    need_research: true,
    need_analysis: true,
    research_task: text,
    analysis_task: text,
    direct_mode: 'general'
  };

  if (!forceCrew && text.length > 35) {
    const routeOut = await callModelWithFallback(
      `Tugas user: "${text}"`,
      { systemInstruction: MULTI_AGENT_PROMPTS.orchestrator, temperature: 0.1, maxOutputTokens: 300 }
    );
    const raw = (routeOut?.res?.text || '').replace(/```json|```/g, '').trim();
    try {
      const parsed = JSON.parse(raw);
      plan = { ...plan, ...parsed };
    } catch {}
  }

  if (!plan.use_multi_agent) {
    pushActivity('ROUTE', `Single Specialist (${plan.direct_mode})`);
    return runSingleSpecialist(jid, text, mediaPart, plan.direct_mode || 'general', true);
  }

  const tasks = [];
  if (plan.need_research) {
    pushActivity('SUB-AGENT:RESEARCHER', plan.research_task || text);
    tasks.push(
      runSingleSpecialist(jid, plan.research_task || text, mediaPart, 'researcher', false)
        .then((res) => ({ role: 'Researcher Agent', res }))
    );
  }
  if (plan.need_analysis) {
    pushActivity('SUB-AGENT:ANALYST', plan.analysis_task || text);
    tasks.push(
      runSingleSpecialist(jid, plan.analysis_task || text, mediaPart, 'analyst', false)
        .then((res) => ({ role: 'Analyst Agent', res }))
    );
  }

  const subResults = await Promise.all(tasks);
  const combinedBrief = subResults
    .map((r) => `=== ${r.role} ===\n${r.res}`)
    .join('\n\n');

  pushActivity('SUB-AGENT:SYNTHESIZER', 'Menyusun & mengkritisi jawaban final');
  const synthOut = await callModelWithFallback(
    `Permintaan asli user:\n${text || '[Analisis Media]'}\n\nLaporan dari Sub-Agents:\n${combinedBrief}`,
    { systemInstruction: MULTI_AGENT_PROMPTS.synthesizer, temperature: 0.35, maxOutputTokens: 2048 }
  );

  const finalReply = (synthOut?.res?.text || combinedBrief).trim();
  const prevHistory = agentHistories.get(jid) || [];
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
    pushActivity('BRIEFING', `Mengirim briefing harian (${hhmm} WIB)`);
    const prompt = `Buat Daily Briefing hari ini: cek ringkasan tugas & pengeluaran lewat manage_records(summary), lalu cari update terbaru tentang "${dailyBriefing.topic}" lewat google_search.`;
    const reply = await runMultiAgentCrew(dailyBriefing.jid, prompt, null, true);
    try {
      await activeSock.sendMessage(dailyBriefing.jid, { text: `☀️ *[MULTI-AGENT DAILY BRIEFING]*\n\n${reply}` });
    } catch {}
  }
}, 30000);

async function generatePersonaReply(jid, text, mediaPart = null) {
  if (!AI_CLIENTS.length) return null;
  const prevHistory = chatHistories.get(jid) || [];
  const userParts = [];
  if (mediaPart) userParts.push(mediaPart);
  userParts.push({ text: text || 'Lihat dan tanggapi media yang dikirim ini secara santai.' });

  const nextHistory = [...prevHistory, { role: 'user', parts: userParts }];
  while (nextHistory.length > 10) nextHistory.shift();

  const out = await callModelWithFallback(nextHistory, {
    systemInstruction: personaPrompt,
    temperature: 0.75,
    maxOutputTokens: 512
  });
  const reply = (out?.res?.text || '').trim();
  if (!reply) return null;

  const textOnlyHistory = [
    ...prevHistory,
    { role: 'user', parts: [{ text: text || '[Media dikirim]' }] },
    { role: 'model', parts: [{ text: reply }] }
  ];
  while (textOnlyHistory.length > 10) textOnlyHistory.shift();
  chatHistories.set(jid, textOnlyHistory);
  return reply;
}

async function startWA() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info');
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version, auth: state, logger: pino({ level: 'silent' }),
    printQRInTerminal: false, browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false, syncFullHistory: false
  });
  activeSock = sock;
  sock.ev.on('creds.update', saveCreds);

  if (!sock.authState.creds.registered && PHONE_NUMBER) {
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

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      botStatus = 'connected';
      botStartTimestamp = Math.floor(Date.now() / 1000);
      console.log(`[WA] Terhubung! Multi-Agent System aktif (${AI_CLIENTS.length} API Key).`);
      pushActivity('SYSTEM', `WhatsApp terhubung (${AI_CLIENTS.length} API Key aktif)`);
    } else if (connection === 'close') {
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const reconnect = code !== DisconnectReason.loggedOut;
      botStatus = reconnect ? 'reconnecting' : 'logged_out';
      console.log(`[WA] Putus (${code}), reconnect: ${reconnect}`);
      pushActivity('SYSTEM', `Koneksi putus (${code}), reconnect=${reconnect}`);
      if (reconnect) setTimeout(startWA, 4000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        const jid = msg.key.remoteJid || '';
        if (!jid || jid === 'status@broadcast') continue;
        const ts = Number(msg.messageTimestamp || 0);
        if (ts && ts < botStartTimestamp - 15) continue;
        const text = getText(msg.message).trim();
        const hasMedia = Boolean(
          msg.message.imageMessage || msg.message.audioMessage || msg.message.documentMessage
        );
        if (!text && !hasMedia) continue;

        if (msg.key.fromMe) {
          const lower = text.toLowerCase();
          if (lower === '/off') {
            botEnabled = false;
            pushActivity('CMD', 'Auto-reply DIMATIKAN');
            await sock.sendMessage(jid, { text: '[BOT] Auto-reply ke teman DIMATIKAN. Ketik /on untuk menyalakan lagi.' });
          } else if (lower === '/on') {
            botEnabled = true;
            pushActivity('CMD', 'Auto-reply DINYALAKAN');
            await sock.sendMessage(jid, { text: '[BOT] Auto-reply ke teman DINYALAKAN.' });
          } else if (lower === '/status') {
            await sock.sendMessage(jid, {
              text: `[BOT] Status: ${botEnabled ? 'ON' : 'OFF'}\nMode: Multi-Agent Orchestrator v3\nAPI Keys: ${AI_CLIENTS.length} (terakhir: ${lastKeyUsed})\nModel Aktif: ${lastModelUsed}\nUrutan: ${MODEL_PRIORITY.join(' -> ')}\nMulti-Agent Runs: ${totalMultiAgentRuns} | Tools: ${totalToolCalls}`
            });
          } else if (lower === '/help') {
            await sock.sendMessage(jid, {
              text:
                `🤖 *Multi-Agent System v3 — Perintah Pemilik:*\n` +
                `• */multi <tugas>* — Jalankan 4 Agen paralel (Orchestrator + Researcher + Analyst + Synthesizer)\n` +
                `• */ai <tugas>* — Auto-router cerdas (1 agen atau multi-agen otomatis)\n` +
                `• */riset <topik>* — Deep Research Agent\n` +
                `• */belajar <materi/foto soal>* — AI Tutor Agent\n` +
                `• */ringkas <URL/foto/PDF>* — Reader Agent\n` +
                `• */off* / */on* / */status* — kontrol auto-reply ke teman`
            });
          } else if (lower === '/multi' || lower.startsWith('/multi ')) {
            const prompt = text.slice(6).trim();
            totalMessagesHandled++;
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runMultiAgentCrew(jid, prompt, mediaPart, true);
            await sock.sendMessage(jid, { text: `🧠 *Multi-Agent:*\n${reply}` }, { quoted: msg });
            await sock.sendPresenceUpdate('paused', jid);
          } else if (lower === '/ai' || lower.startsWith('/ai ')) {
            const prompt = text.slice(3).trim();
            totalMessagesHandled++;
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runMultiAgentCrew(jid, prompt, mediaPart, false);
            await sock.sendMessage(jid, { text: `🤖 ${reply}` }, { quoted: msg });
            await sock.sendPresenceUpdate('paused', jid);
          } else if (lower === '/riset' || lower.startsWith('/riset ')) {
            const prompt = text.slice(6).trim();
            totalMessagesHandled++;
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runSingleSpecialist(jid, prompt, mediaPart, 'research', true);
            await sock.sendMessage(jid, { text: `🔎 ${reply}` }, { quoted: msg });
            await sock.sendPresenceUpdate('paused', jid);
          } else if (lower === '/belajar' || lower.startsWith('/belajar ')) {
            const prompt = text.slice(8).trim();
            totalMessagesHandled++;
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runSingleSpecialist(jid, prompt, mediaPart, 'tutor', true);
            await sock.sendMessage(jid, { text: `📚 ${reply}` }, { quoted: msg });
            await sock.sendPresenceUpdate('paused', jid);
          } else if (lower === '/ringkas' || lower.startsWith('/ringkas ')) {
            const prompt = text.slice(8).trim();
            totalMessagesHandled++;
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runSingleSpecialist(jid, prompt, mediaPart, 'reader', true);
            await sock.sendMessage(jid, { text: `📄 ${reply}` }, { quoted: msg });
            await sock.sendPresenceUpdate('paused', jid);
          }
          continue;
        }

        if (!botEnabled) continue;
        if (!REPLY_GROUPS && jid.endsWith('@g.us')) continue;
        totalMessagesHandled++;
        pushActivity('CHAT', `${jid.split('@')[0]}: ${text || '[Media]'}`);
        await sock.sendPresenceUpdate('composing', jid);
        const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
        const reply = await generatePersonaReply(jid, text, mediaPart);
        if (reply) {
          await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 1500)));
          await sock.sendMessage(jid, { text: reply }, { quoted: msg });
        }
        await sock.sendPresenceUpdate('paused', jid);
      } catch (e) { console.error('[WA] Error pesan:', e?.message || e); }
    }
  });
}

startWA().catch((e) => console.error('[FATAL]', e));
