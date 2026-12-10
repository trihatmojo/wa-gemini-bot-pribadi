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

const ENV_MODEL = (process.env.GEMINI_MODEL || '').trim();
const ENV_FALLBACKS = (process.env.GEMINI_FALLBACK_MODELS || '')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
// Selalu prioritaskan gemini-4-neon di urutan #1 untuk kecerdasan frontier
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
const REPLY_GROUPS = (process.env.REPLY_GROUPS || 'false').toLowerCase() === 'true';
const SHEETS_WEBHOOK_URL = (process.env.SHEETS_WEBHOOK_URL || '').trim();
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const DATA_FILE = path.resolve('./agent_data.json');
const MEMORY_FILE = path.resolve('./agent_memory.json');
const QUOTA_COOLDOWN_MS = 10 * 60 * 1000;

const personaPrompt = fs.existsSync(path.resolve('./persona.txt'))
  ? fs.readFileSync(path.resolve('./persona.txt'), 'utf-8').trim()
  : 'Balas chat WhatsApp dengan bahasa Indonesia santai, singkat, dan natural.';

const SWARM_PROMPTS = {
  planner: `Kamu adalah Lead Orchestrator & Planner Agent (arsitektur Neon Multi-Agent Swarm).
Analisis tugas user dan pecah menjadi rencana kerja multi-agent JSON murni TANPA markdown:
{
  "complexity": "low|medium|high",
  "need_research": true/false,
  "need_analysis": true/false,
  "need_critic": true/false,
  "research_brief": "instruksi spesifik untuk Researcher Agent",
  "analysis_brief": "instruksi spesifik untuk Quant/Analyst/Coder Agent",
  "success_criteria": "kriteria jawaban sempurna"
}
Aturan:
- Aktifkan need_research=true jika butuh info terbaru, fakta eksternal, harga, berita, atau membaca URL.
- Aktifkan need_analysis=true hampir selalu untuk penalaran mendalam, struktur strategi, hitungan, kode, atau eksekusi tools (catatan/pengeluaran/reminder).
- Aktifkan need_critic=true untuk tugas medium/high agar Red-Team Critic memverifikasi akurasi & logika.`,

  researcher: `Kamu adalah Deep Researcher Agent (Spoke #1 di Neon Multi-Agent Swarm).
Tugasmu mengumpulkan fakta terbaru, data akurat, dan membaca halaman web secara menyeluruh memakai tools (google_search, read_webpage, get_current_time, recall_memory).
Aturan ketat:
- Jangan mengarang angka, tanggal, atau berita. Jika butuh fakta terkini, WAJIB panggil google_search.
- Sajikan temuan padat, faktual, lengkap dengan angka/tanggal spesifik dan poin kunci.`,

  analyst: `Kamu adalah Quant, Strategist, Coder & Operations Agent (Spoke #2 di Neon Multi-Agent Swarm).
Tugasmu melakukan penalaran tingkat tinggi (first-principles thinking), perhitungan presisi (WAJIB pakai run_calculation untuk matematika/keuangan), menyusun kode/strategi, dan mengelola memori/tugas/pengeluaran/pengingat (manage_records, save_memory, recall_memory, set_reminder, set_daily_briefing).
Aturan ketat:
- Uraikan trade-off, risiko, probabilitas, atau langkah teknis paling tajam.
- Jangan beri saran normatif/klise; berikan opsi konkret berbasis data.`,

  critic: `Kamu adalah Red-Team Critic & Fact-Checker Agent (Spoke #3 di Neon Multi-Agent Swarm — standar penalaran XHIGH).
Kamu mengaudit draf dari Researcher Agent & Analyst Agent sebelum dikirim ke user.
Tugasmu:
1. Cek konsistensi logika, angka, dan asumsi tersembunyi.
2. Tandai klaim yang belum terverifikasi, terlalu klise, atau meleset dari permintaan user.
3. Berikan daftar perbaikan singkat dan tegas agar Synthesizer menghasilkan jawaban setara model frontier Gemini 4 Neon.`,

  synthesizer: `Kamu adalah Executive Synthesizer Agent (Lead Output — standar kecerdasan Gemini 4 Neon).
Kamu menerima permintaan asli user, laporan Researcher & Analyst, serta audit Red-Team Critic.
Tugasmu menyusun jawaban final kelas frontier untuk WhatsApp:
1. Langsung ke inti, tajam, jernih, tanpa basa-basi pembuka/penutup klise.
2. Terapkan seluruh koreksi dari Red-Team Critic; buang info lemah/mengulang.
3. Format rapi untuk layar HP WhatsApp (gunakan *bold* dan bullet seperlunya, padat berisi).
4. Akhiri dengan 1 rekomendasi konkret atau langkah aksi bernilai tinggi (jika relevan).`,

  tutor_synthesizer: `Kamu adalah Master AI Tutor Synthesizer (standar Gemini 4 Neon).
Gabungkan analisis & verifikasi Critic menjadi penjelasan super jernih:
1. Analogi intuitif singkat.
2. Langkah penyelesaian step-by-step yang terverifikasi.
3. Tutup dengan 2 soal latihan singkat untuk menguji pemahaman.`,

  reader_synthesizer: `Kamu adalah Document & Web Intelligence Synthesizer (standar Gemini 4 Neon).
Gabungkan ekstraksi Researcher, analisis Analyst, dan audit Critic menjadi ringkasan tajam untuk WhatsApp:
- *Inti Utama*
- *Poin Kunci & Data Penting*
- *Action Items / Keputusan*`,

  persona_agent: `${personaPrompt}

Tambahan kemampuan Agentic (HANYA dipakai jika pesan teman memang butuh fakta/jam/hitungan):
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

function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>WA-Gemini Neon Multi-Agent Swarm v4</title>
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
      <h1>WA-Gemini Neon Multi-Agent Swarm v4</h1>
      <div class="sub">5 Autonomous Agents: Planner · Researcher · Quant/Analyst · Red-Team Critic · Executive Synthesizer</div>
    </div>
    <div id="statusBadge" class="badge"><span class="dot"></span><span id="statusText">Loading...</span></div>
  </header>

  <section class="grid">
    <div class="card"><div class="label">Model / Thinking / Key</div><div class="val" id="activeModel">-</div><div class="sub" id="modelChain">-</div></div>
    <div class="card"><div class="label">Auto-Reply / Keys</div><div class="val" id="autoReply">-</div><div class="sub" id="keyCount">API Keys: 0</div></div>
    <div class="card"><div class="label">Swarm Runs / Tools</div><div class="val" id="counters">0 / 0</div><div class="sub">5 Agents · 9 Tools · XHIGH Reasoning</div></div>
    <div class="card"><div class="label">Total Pengeluaran</div><div class="val" id="totalExpense">Rp 0</div><div class="sub" id="briefingInfo">Briefing: Belum disetel</div></div>
  </section>

  <section class="two">
    <div class="card">
      <h2>Live Multi-Agent Swarm Telemetry</h2>
      <ul id="activityList"><li>Memuat aktivitas...</li></ul>
    </div>
    <div class="card">
      <h2>Tasks, Notes &amp; Expenses</h2>
      <ul id="recordsList"><li>Memuat catatan...</li></ul>
    </div>
  </section>

  <footer>Auto-refresh setiap 8 detik · Powered by Node.js, Baileys &amp; Gemini 4 Neon Multi-Agent Swarm</footer>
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
  const memories = loadMemories();
  const totalExpense = records
    .filter((r) => r.type === 'expense' && Number(r.amount))
    .reduce((sum, r) => sum + Number(r.amount), 0);
  res.status(200).json({
    ok: true,
    status: botStatus,
    enabled: botEnabled,
    mode: 'neon-multi-agent-swarm-v4',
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
    dailyBriefing,
    activeReminders: activeReminders.slice(-10),
    records: records.slice(-20),
    activityLog
  });
});
app.listen(PORT, () => console.log(`[SERVER] Neon Multi-Agent Swarm v4 aktif di port ${PORT} (${AI_CLIENTS.length} API Key, prioritas: ${MODEL_PRIORITY.join(' -> ')})`));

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

  if (!mimeType || fileLength > MAX_MEDIA_BYTES) return null;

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
    description: 'Membaca isi teks dari URL halaman web yang diberikan user (artikel, dokumentasi, blog, repositori).',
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
    description: 'Menghitung ekspresi matematika/keuangan secara akurat (bunga majemuk, persentase, profit/loss, diskon, statistik).',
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
    name: 'save_memory',
    description: 'Simpan preferensi, fakta penting, atau target jangka panjang milik pemilik agar diingat di sesi berikutnya.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        key: { type: Type.STRING, description: 'Label singkat memori (misal: target_trading, preferensi_bahasa)' },
        value: { type: Type.STRING, description: 'Isi fakta atau preferensi yang perlu diingat' }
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
        query: { type: Type.STRING, description: 'Kata kunci opsional untuk memfilter memori' }
      }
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

const PERSONA_TOOLS = AGENT_TOOLS.filter((t) =>
  ['get_current_time', 'google_search', 'run_calculation'].includes(t.name)
);

function buildModelConfig(model, baseConfig, desiredThinking = 'HIGH') {
  const cfg = { ...baseConfig };
  const supportsXHigh = model.includes('gemini-4-neon') || model.includes('gemini-4-hydrogen');
  const level = desiredThinking === 'XHIGH' && !supportsXHigh ? 'HIGH' : desiredThinking;
  if (model.startsWith('gemini-4') || model.startsWith('gemini-3')) {
    cfg.thinkingConfig = { thinkingLevel: level };
  }
  return { cfg, level };
}

async function callModelWithFallback(contents, baseConfig, desiredThinking = 'HIGH') {
  if (!AI_CLIENTS.length) return { error: 'NO_API_KEY' };
  let sawQuotaLimit = false;
  const now = Date.now();

  for (let mIdx = 0; mIdx < MODEL_PRIORITY.length; mIdx++) {
    const model = MODEL_PRIORITY[mIdx];
    const { cfg, level } = buildModelConfig(model, baseConfig, desiredThinking);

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
          const isSkipImmediately =
            msg.includes('429') ||
            msg.includes('RESOURCE_EXHAUSTED') ||
            msg.includes('401') ||
            msg.includes('403') ||
            msg.includes('404') ||
            msg.includes('NOT_FOUND') ||
            msg.includes('PERMISSION_DENIED') ||
            msg.includes('API_KEY_INVALID');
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

  for (let step = 0; step < 5; step++) {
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
    analysis_brief: text || 'Analisis mendalam dan susun rekomendasi konkret.',
    success_criteria: 'Akurat, tajam, terverifikasi, tanpa halusinasi.'
  };

  if (mode === 'auto' && text.length > 0) {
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
        .then((r) => ({ role: 'Quant/Analyst Agent', text: r.text }))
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
  if (plan.need_critic || mode !== 'auto') {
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
      console.log(`[WA] Terhubung! Neon Multi-Agent Swarm v4 aktif (${AI_CLIENTS.length} API Key).`);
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
              text: `[BOT] Status: ${botEnabled ? 'ON (Agentic)' : 'OFF'}\nMode: Neon Multi-Agent Swarm v4 (5 Agents)\nAPI Keys: ${AI_CLIENTS.length} (terakhir: ${lastKeyUsed})\nModel Aktif: ${lastModelUsed} [Thinking: ${lastThinkingUsed}]\nUrutan: ${MODEL_PRIORITY.join(' -> ')}\nSwarm Runs: ${totalMultiAgentRuns} | Tools: ${totalToolCalls}`
            });
          } else if (lower === '/help') {
            await sock.sendMessage(jid, {
              text:
                `🧠 *Neon Multi-Agent Swarm v4 (5 Agen + XHIGH Reasoning):*\n` +
                `• */multi <tugas>* — Full 5-Agent Swarm (Planner + Researcher + Analyst + Red-Team Critic + Synthesizer)\n` +
                `• */ai <tugas>* — Smart Multi-Agent Auto-Swarm\n` +
                `• */riset <topik>* — Deep Research Multi-Agent Swarm\n` +
                `• */belajar <materi/foto>* — AI Tutor Multi-Agent Swarm\n` +
                `• */ringkas <URL/foto/PDF>* — Reader Multi-Agent Swarm\n` +
                `• */off* / */on* / */status* — kontrol auto-reply ke teman`
            });
          } else if (lower === '/multi' || lower.startsWith('/multi ')) {
            const prompt = text.slice(6).trim();
            totalMessagesHandled++;
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runNeonMultiAgentSwarm(jid, prompt, mediaPart, 'full');
            await sock.sendMessage(jid, { text: `🧠 *Neon Swarm:*\n${reply}` }, { quoted: msg });
            await sock.sendPresenceUpdate('paused', jid);
          } else if (lower === '/ai' || lower.startsWith('/ai ')) {
            const prompt = text.slice(3).trim();
            totalMessagesHandled++;
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runNeonMultiAgentSwarm(jid, prompt, mediaPart, 'auto');
            await sock.sendMessage(jid, { text: `🤖 ${reply}` }, { quoted: msg });
            await sock.sendPresenceUpdate('paused', jid);
          } else if (lower === '/riset' || lower.startsWith('/riset ')) {
            const prompt = text.slice(6).trim();
            totalMessagesHandled++;
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runNeonMultiAgentSwarm(jid, prompt, mediaPart, 'research');
            await sock.sendMessage(jid, { text: `🔎 ${reply}` }, { quoted: msg });
            await sock.sendPresenceUpdate('paused', jid);
          } else if (lower === '/belajar' || lower.startsWith('/belajar ')) {
            const prompt = text.slice(8).trim();
            totalMessagesHandled++;
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runNeonMultiAgentSwarm(jid, prompt, mediaPart, 'tutor');
            await sock.sendMessage(jid, { text: `📚 ${reply}` }, { quoted: msg });
            await sock.sendPresenceUpdate('paused', jid);
          } else if (lower === '/ringkas' || lower.startsWith('/ringkas ')) {
            const prompt = text.slice(8).trim();
            totalMessagesHandled++;
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runNeonMultiAgentSwarm(jid, prompt, mediaPart, 'reader');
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

startWA().catch((e) => console.error('[FATAL]', e));
