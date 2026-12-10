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

const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-4-hydrogen').trim();
const GEMINI_FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.8-flash,gemini-3.6-flash')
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

const AGENT_PROMPTS = {
  general: `Kamu adalah Autonomous AI Agent pribadi tingkat lanjut milik pemilik nomor WhatsApp ini.
Prinsip kerja (ReAct):
1. Pahami tujuan user secara mendalam; pecah tugas kompleks menjadi langkah-langkah logis.
2. Gunakan tools yang tersedia secara proaktif (get_current_time, google_search, read_webpage, run_calculation, manage_records, set_reminder, set_daily_briefing) — jangan menebak angka, berita terbaru, atau isi halaman web jika bisa dicek dengan tool.
3. Kamu bisa memanggil beberapa tool secara berurutan dalam satu permintaan (misal: cari info -> hitung -> catat -> pasang pengingat).
4. Berikan jawaban yang cerdas, terstruktur rapi untuk dibaca di WhatsApp (pakai bullet/bold seperlunya), langsung ke inti, dan sertakan insight/saran praktis jika relevan.
5. Jika menerima foto, PDF, atau voice note, analisis detailnya secara menyeluruh.`,

  research: `Kamu adalah Deep Research AI Agent.
Tugasmu melakukan riset mendalam menggunakan google_search dan/atau read_webpage jika diperlukan, lalu menyusun laporan ringkas berkualitas tinggi untuk WhatsApp dengan format:
*Ringkasan Eksekutif* (2-3 kalimat)
*Temuan & Fakta Utama* (3-5 poin konkret)
*Analisis & Sudut Pandang* (kelebihan/risiko/tren)
*Kesimpulan & Langkah Praktis*`,

  tutor: `Kamu adalah Personal AI Tutor yang sabar, cerdas, dan jago menjelaskan hal rumit jadi gampang dimengerti.
Jika diberi materi atau foto soal:
1. Jelaskan konsep intinya dengan bahasa sederhana dan analogi sehari-hari.
2. Tunjukkan langkah penyelesaian step-by-step secara runtut (gunakan run_calculation untuk memastikan perhitungan 100% akurat).
3. Di akhir, berikan 1-2 pertanyaan latihan singkat untuk menguji pemahaman.`,

  reader: `Kamu adalah Document & Web Reader Agent.
Jika user mengirim URL, WAJIB panggil read_webpage terlebih dahulu. Jika mengirim foto/PDF/voice note, baca seluruh isinya.
Keluarkan hasil dalam format:
*Inti Utama* (1-2 kalimat)
*Poin-Poin Penting* (bullet singkat)
*Action Items / Hal yang Perlu Diperhatikan* (jika ada)`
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
let botStartTimestamp = Math.floor(Date.now() / 1000);
let activeSock = null;

function pushActivity(type, detail) {
  activityLog.unshift({
    time: new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' }),
    type,
    detail: String(detail).slice(0, 140)
  });
  if (activityLog.length > 30) activityLog.pop();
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
<title>WA-Gemini Autonomous AI Agent</title>
<style>
  :root { --bg:#0b0f19; --card:#131a2a; --border:#1f2940; --text:#e5ecf6; --muted:#8b9bb4; --accent:#38bdf8; --green:#22c55e; --amber:#f59e0b; }
  * { box-sizing:border-box; margin:0; padding:0; font-family:Inter,system-ui,-apple-system,sans-serif; }
  body { background:var(--bg); color:var(--text); padding:24px; max-width:1040px; margin:0 auto; line-height:1.5; }
  header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:24px; }
  h1 { font-size:1.45rem; letter-spacing:-0.02em; }
  .badge { display:inline-flex; align-items:center; gap:8px; padding:6px 12px; border-radius:999px; font-size:.82rem; font-weight:600; background:rgba(34,197,94,.12); color:var(--green); border:1px solid rgba(34,197,94,.3); }
  .badge.warn { background:rgba(245,158,11,.12); color:var(--amber); border-color:rgba(245,158,11,.3); }
  .dot { width:8px; height:8px; border-radius:50%; background:currentColor; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:14px; margin-bottom:20px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:18px; }
  .label { color:var(--muted); font-size:.78rem; text-transform:uppercase; letter-spacing:.06em; margin-bottom:6px; }
  .val { font-size:1.35rem; font-weight:700; color:var(--text); }
  .sub { color:var(--muted); font-size:.82rem; margin-top:4px; }
  .two { display:grid; grid-template-columns:1.1fr .9fr; gap:16px; }
  @media (max-width:760px){ .two { grid-template-columns:1fr; } }
  h2 { font-size:1rem; margin-bottom:12px; color:var(--accent); }
  ul { list-style:none; display:flex; flex-direction:column; gap:8px; max-height:340px; overflow-y:auto; }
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
      <h1>WA-Gemini Autonomous AI Agent</h1>
      <div class="sub">Multimodal · Multi-Key Auto-Rotation · 7 Tools · Proactive Briefings</div>
    </div>
    <div id="statusBadge" class="badge"><span class="dot"></span><span id="statusText">Loading...</span></div>
  </header>

  <section class="grid">
    <div class="card"><div class="label">Model / Key Aktif</div><div class="val" id="activeModel">-</div><div class="sub" id="modelChain">-</div></div>
    <div class="card"><div class="label">Auto-Reply Teman</div><div class="val" id="autoReply">-</div><div class="sub" id="keyCount">API Keys: 0</div></div>
    <div class="card"><div class="label">Pesan / Tool Calls</div><div class="val" id="counters">0 / 0</div><div class="sub">7 Tools Aktif</div></div>
    <div class="card"><div class="label">Total Pengeluaran</div><div class="val" id="totalExpense">Rp 0</div><div class="sub" id="briefingInfo">Briefing: Belum disetel</div></div>
  </section>

  <section class="two">
    <div class="card">
      <h2>Live Agent &amp; Tool Activity</h2>
      <ul id="activityList"><li>Memuat aktivitas...</li></ul>
    </div>
    <div class="card">
      <h2>Tasks, Notes &amp; Expenses</h2>
      <ul id="recordsList"><li>Memuat catatan...</li></ul>
    </div>
  </section>

  <footer>Auto-refresh setiap 8 detik · Powered by Node.js, Baileys &amp; Gemini API</footer>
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
    document.getElementById('counters').textContent = d.totalMessagesHandled + ' / ' + d.totalToolCalls;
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
    mode: 'autonomous-ai-agent-v2-multikey',
    apiKeysCount: AI_CLIENTS.length,
    model: GEMINI_MODEL,
    lastModelUsed,
    lastKeyUsed,
    models: MODEL_PRIORITY,
    totalMessagesHandled,
    totalToolCalls,
    totalExpense,
    dailyBriefing,
    activeReminders: activeReminders.slice(-10),
    records: records.slice(-20),
    activityLog
  });
});
app.listen(PORT, () => console.log(`[SERVER] Mission Control & Keep-alive aktif di port ${PORT} (${AI_CLIENTS.length} API Key)`));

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
  if (fileLength > MAX_MEDIA_BYTES) {
    console.warn(`[MEDIA] File terlalu besar (${fileLength} bytes), dilewati.`);
    return null;
  }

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
        expression: { type: Type.STRING, description: 'Ekspresi matematika JavaScript aman, contoh: "(1500000 * 1.08**3) - 1500000"' }
      },
      required: ['expression']
    }
  },
  {
    name: 'manage_records',
    description: 'Kelola tugas/PR, pengeluaran, atau catatan pribadi: tambah (add), lihat (list), tandai selesai (done), hapus (delete), atau ringkasan total pengeluaran & tugas aktif (summary).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: { type: Type.STRING, description: 'Pilih: "add", "list", "done", "delete", atau "summary"' },
        type: { type: Type.STRING, description: 'Kategori: "task", "expense", atau "note"' },
        content: { type: Type.STRING, description: 'Isi catatan/tugas/pengeluaran (wajib untuk action "add")' },
        amount: { type: Type.NUMBER, description: 'Nominal rupiah jika type "expense" (opsional)' },
        id: { type: Type.NUMBER, description: 'Nomor ID item (untuk action "done" atau "delete")' }
      },
      required: ['action']
    }
  },
  {
    name: 'set_reminder',
    description: 'Menyetel pengingat yang otomatis mengirim pesan WhatsApp ke pemilik setelah beberapa menit.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        delay_minutes: { type: Type.NUMBER, description: 'Jumlah menit dari sekarang (1 sampai 1440)' },
        message: { type: Type.STRING, description: 'Pesan pengingat yang akan dikirim' }
      },
      required: ['delay_minutes', 'message']
    }
  },
  {
    name: 'set_daily_briefing',
    description: 'Menjadwalkan briefing harian proaktif otomatis ke WhatsApp setiap hari pada jam WIB tertentu (format HH:MM, misal "07:00") berisi ringkasan tugas, pengeluaran, dan topik pilihan user.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        time_wib: { type: Type.STRING, description: 'Jam WIB format HH:MM, contoh "07:00" atau "20:30"' },
        topic: { type: Type.STRING, description: 'Topik berita/info tambahan yang ingin dimasukkan (misal "teknologi AI dan pasar BTC")' }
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
      const coolUntil = quotaCooldowns.get(slot) || 0;
      if (coolUntil > now) {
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
          console.log(`[GEMINI] Berhasil dengan ${model} (${keyId})`);
          return { res, model, keyId };
        } catch (e) {
          const msg = String(e?.message || e);
          const is429 = msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED');
          console.error(`[GEMINI] ${model} [${keyId}] (${attempt}/${maxAttempts}) gagal:`, msg.slice(0, 220));
          if (is429) {
            sawQuotaLimit = true;
            quotaCooldowns.set(slot, Date.now() + QUOTA_COOLDOWN_MS);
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
  console.log(`[AGENT TOOL] Menjalankan ${name}:`, JSON.stringify(args));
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
          } catch (e) {
            console.error('[SHEETS] Gagal kirim webhook:', e?.message || e);
          }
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
        } catch (e) {
          console.error('[REMINDER] Gagal kirim:', e?.message || e);
        }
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

setInterval(async () => {
  if (!dailyBriefing || !activeSock || !dailyBriefing.jid) return;
  const now = new Date();
  const hhmm = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false });
  const today = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  if (hhmm === dailyBriefing.time && dailyBriefing.lastSentDate !== today) {
    dailyBriefing.lastSentDate = today;
    pushActivity('BRIEFING', `Mengirim briefing harian (${hhmm} WIB)`);
    const prompt = `Buat Daily Briefing singkat hari ini: cek daftar tugas yang belum selesai & total pengeluaran lewat manage_records(summary), lalu cari update terbaru tentang "${dailyBriefing.topic}" lewat google_search. Susun rapi untuk WhatsApp.`;
    const reply = await runAgentLoop(dailyBriefing.jid, prompt, null, 'general');
    try {
      await activeSock.sendMessage(dailyBriefing.jid, { text: `☀️ *[DAILY BRIEFING]*\n\n${reply}` });
    } catch (e) {
      console.error('[BRIEFING] Gagal kirim:', e?.message || e);
    }
  }
}, 30000);

async function generatePersonaReply(jid, text, mediaPart = null) {
  if (!AI_CLIENTS.length) { console.error('[GEMINI] GEMINI_API_KEY / GEMINI_API_KEYS belum diisi'); return null; }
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

async function runAgentLoop(jid, text, mediaPart = null, mode = 'general') {
  if (!AI_CLIENTS.length) return '⚠️ GEMINI_API_KEY / GEMINI_API_KEYS belum diisi di Render.';
  const prevHistory = agentHistories.get(jid) || [];
  const userParts = [];
  if (mediaPart) userParts.push(mediaPart);
  userParts.push({ text: text || 'Analisis dan rangkum media ini secara lengkap.' });

  const contents = [...prevHistory, { role: 'user', parts: userParts }];
  const config = {
    systemInstruction: AGENT_PROMPTS[mode] || AGENT_PROMPTS.general,
    temperature: mode === 'tutor' ? 0.5 : 0.35,
    maxOutputTokens: 2048,
    tools: [{ functionDeclarations: AGENT_TOOLS }]
  };

  for (let step = 0; step < 6; step++) {
    const out = await callModelWithFallback(contents, config);
    if (!out?.res) {
      if (out?.error === 'QUOTA_EXHAUSTED') {
        return '⚠️ Kuota harian Free Tier di semua API Key & model sedang habis (429). Tambah API key dari Project baru di env GEMINI_API_KEYS Render atau tunggu reset kuota harian.';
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
        responseParts.push({
          functionResponse: { name: call.name, response: { result } }
        });
      }
      contents.push({ role: 'user', parts: responseParts });
      continue;
    }

    const reply = (out.res.text || '').trim();
    if (!reply) return '⚠️ Respons kosong dari model.';

    const saved = [
      ...prevHistory,
      { role: 'user', parts: [{ text: text || '[Media dikirim]' }] },
      { role: 'model', parts: [{ text: reply }] }
    ];
    while (saved.length > 12) saved.shift();
    agentHistories.set(jid, saved);
    return reply;
  }

  return '⚠️ Agent mencapai batas langkah tool, coba ulangi dengan pertanyaan lebih spesifik.';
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
      console.log(`[WA] Terhubung! Autonomous AI Agent v2 aktif (${AI_CLIENTS.length} API Key).`);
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
              text: `[BOT] Status: ${botEnabled ? 'ON' : 'OFF'}\nMode: Autonomous AI Agent v2 (Multi-Key)\nAPI Keys: ${AI_CLIENTS.length} (terakhir: ${lastKeyUsed})\nModel Aktif: ${lastModelUsed}\nUrutan: ${MODEL_PRIORITY.join(' -> ')}\nTool Calls: ${totalToolCalls}`
            });
          } else if (lower === '/help') {
            await sock.sendMessage(jid, {
              text:
                `🤖 *Autonomous AI Agent v2 — Perintah Pemilik:*\n` +
                `• */ai <tugas>* — Agent umum (7 tools + foto/PDF/voice)\n` +
                `• */riset <topik>* — Deep Research Agent (laporan terstruktur)\n` +
                `• */belajar <materi/foto soal>* — Tutor Agent step-by-step\n` +
                `• */ringkas <URL/foto/PDF>* — Reader Agent\n` +
                `• */off* / */on* / */status* — kontrol auto-reply ke teman`
            });
          } else {
            let agentMode = null;
            let prompt = '';
            if (lower === '/ai' || lower.startsWith('/ai ')) { agentMode = 'general'; prompt = text.slice(3).trim(); }
            else if (lower === '/riset' || lower.startsWith('/riset ')) { agentMode = 'research'; prompt = text.slice(6).trim(); }
            else if (lower === '/belajar' || lower.startsWith('/belajar ')) { agentMode = 'tutor'; prompt = text.slice(8).trim(); }
            else if (lower === '/ringkas' || lower.startsWith('/ringkas ')) { agentMode = 'reader'; prompt = text.slice(8).trim(); }

            if (agentMode) {
              totalMessagesHandled++;
              pushActivity(`AGENT:${agentMode.toUpperCase()}`, prompt || '[Media]');
              await sock.sendPresenceUpdate('composing', jid);
              const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
              const reply = await runAgentLoop(jid, prompt, mediaPart, agentMode);
              await sock.sendMessage(jid, { text: `🤖 ${reply}` }, { quoted: msg });
              await sock.sendPresenceUpdate('paused', jid);
            }
          }
          continue;
        }

        if (!botEnabled) continue;
        if (!REPLY_GROUPS && jid.endsWith('@g.us')) continue;
        totalMessagesHandled++;
        pushActivity('CHAT', `${jid.split('@')[0]}: ${text || '[Media]'}`);
        console.log(`[MASUK] ${jid}: ${text || '[Media]'}`);
        await sock.sendPresenceUpdate('composing', jid);
        const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
        const reply = await generatePersonaReply(jid, text, mediaPart);
        if (reply) {
          await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 1500)));
          await sock.sendMessage(jid, { text: reply }, { quoted: msg });
          console.log(`[BALAS] ${jid}: ${reply}`);
        }
        await sock.sendPresenceUpdate('paused', jid);
      } catch (e) { console.error('[WA] Error pesan:', e?.message || e); }
    }
  });
}

startWA().catch((e) => console.error('[FATAL]', e));
