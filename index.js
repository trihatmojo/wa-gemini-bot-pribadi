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
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-4-hydrogen').trim();
const GEMINI_FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.8-flash,gemini-3.6-flash')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
const MODEL_PRIORITY = [...new Set([GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS])];
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 20000);
const PHONE_NUMBER = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
const REPLY_GROUPS = (process.env.REPLY_GROUPS || 'false').toLowerCase() === 'true';
const SHEETS_WEBHOOK_URL = (process.env.SHEETS_WEBHOOK_URL || '').trim();
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const DATA_FILE = path.resolve('./agent_data.json');

const personaPrompt = fs.existsSync(path.resolve('./persona.txt'))
  ? fs.readFileSync(path.resolve('./persona.txt'), 'utf-8').trim()
  : 'Balas chat WhatsApp dengan bahasa Indonesia santai, singkat, dan natural.';

const agentSystemPrompt = `Kamu adalah AI Agent pribadi milik pemilik nomor WhatsApp ini.
- Jawab dengan bahasa Indonesia yang jelas, ringkas, santai tapi cerdas.
- Kamu punya akses ke tools: get_current_time, google_search, manage_records, dan set_reminder.
- Gunakan tool secara aktif jika user meminta info terkini (berita, harga, cuaca, kurs, fakta terbaru), mencatat tugas/pengeluaran/catatan, atau menyetel pengingat.
- Jika user mengirim foto, dokumen PDF, atau voice note, analisis isinya dengan teliti lalu rangkum atau jawab pertanyaannya secara langsung.`;

const ai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;
const chatHistories = new Map();
const agentHistories = new Map();
let botStatus = 'starting';
let botEnabled = true;
let botStartTimestamp = Math.floor(Date.now() / 1000);
let activeSock = null;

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

const app = express();
app.get('/', (_req, res) =>
  res.status(200).json({
    ok: true,
    status: botStatus,
    enabled: botEnabled,
    mode: 'ai-agent-multimodal',
    model: GEMINI_MODEL,
    models: MODEL_PRIORITY
  })
);
app.get('/health', (_req, res) => res.status(200).send('OK'));
app.listen(PORT, () => console.log(`[SERVER] Keep-alive aktif di port ${PORT}`));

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
    name: 'manage_records',
    description: 'Mencatat, melihat, atau menandai selesai tugas/PR, pengeluaran, atau catatan pribadi (otomatis sinkron ke Google Sheets jika SHEETS_WEBHOOK_URL disetel).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: { type: Type.STRING, description: 'Pilih: "add", "list", atau "done"' },
        type: { type: Type.STRING, description: 'Kategori: "task", "expense", atau "note"' },
        content: { type: Type.STRING, description: 'Isi catatan/tugas/pengeluaran (wajib untuk action "add")' },
        amount: { type: Type.NUMBER, description: 'Nominal rupiah jika type "expense" (opsional)' },
        id: { type: Type.NUMBER, description: 'Nomor ID item untuk ditandai selesai (untuk action "done")' }
      },
      required: ['action']
    }
  },
  {
    name: 'set_reminder',
    description: 'Menyetel pengingat yang akan mengirim pesan WhatsApp otomatis ke pemilik setelah beberapa menit.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        delay_minutes: { type: Type.NUMBER, description: 'Jumlah menit dari sekarang (1 sampai 1440)' },
        message: { type: Type.STRING, description: 'Pesan pengingat yang akan dikirim' }
      },
      required: ['delay_minutes', 'message']
    }
  }
];

async function callModelWithFallback(contents, config) {
  for (let i = 0; i < MODEL_PRIORITY.length; i++) {
    const model = MODEL_PRIORITY[i];
    const maxAttempts = i === 0 ? 2 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await withTimeout(
          ai.models.generateContent({ model, contents, config }),
          GEMINI_TIMEOUT_MS
        );
        console.log(`[GEMINI] Berhasil dengan model: ${model}`);
        return { res, model };
      } catch (e) {
        console.error(`[GEMINI] ${model} (percobaan ${attempt}/${maxAttempts}) gagal:`, e?.message || e);
        if (attempt < maxAttempts) await sleep(1000);
      }
    }
    if (i < MODEL_PRIORITY.length - 1) {
      console.warn(`[GEMINI] Pindah sementara ke model cadangan: ${MODEL_PRIORITY[i + 1]}`);
    }
  }
  return null;
}

async function executeAgentTool(name, args = {}, targetJid = '') {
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
        maxOutputTokens: 512
      });
      if (!out?.res?.text) return { error: 'Pencarian live tidak tersedia saat ini.' };
      return { query: q, summary: out.res.text.trim(), model: out.model };
    }

    if (name === 'manage_records') {
      const records = loadRecords();
      const action = String(args.action || 'list').toLowerCase();
      if (action === 'add') {
        const item = {
          id: records.length ? Math.max(...records.map((x) => x.id)) + 1 : 1,
          type: args.type || 'note',
          content: args.content || '',
          amount: args.amount || null,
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
      const filtered = args.type ? records.filter((x) => x.type === args.type) : records;
      return { count: filtered.length, items: filtered.slice(-15) };
    }

    if (name === 'set_reminder') {
      const mins = Math.max(1, Math.min(1440, Number(args.delay_minutes || 1)));
      const msgText = String(args.message || 'Pengingat dari AI Agent').trim();
      setTimeout(async () => {
        try {
          if (activeSock && targetJid) {
            await activeSock.sendMessage(targetJid, { text: `⏰ *[REMINDER]* ${msgText}` });
            console.log(`[REMINDER] Terkirim ke ${targetJid}: ${msgText}`);
          }
        } catch (e) {
          console.error('[REMINDER] Gagal kirim:', e?.message || e);
        }
      }, mins * 60 * 1000);
      return { scheduled: true, delay_minutes: mins, message: msgText };
    }

    return { error: `Tool ${name} tidak dikenal.` };
  } catch (e) {
    return { error: e?.message || String(e) };
  }
}

async function generatePersonaReply(jid, text, mediaPart = null) {
  if (!ai) { console.error('[GEMINI] GEMINI_API_KEY belum diisi'); return null; }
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

async function runAgentLoop(jid, text, mediaPart = null) {
  if (!ai) return '⚠️ GEMINI_API_KEY belum diisi di Render.';
  const prevHistory = agentHistories.get(jid) || [];
  const userParts = [];
  if (mediaPart) userParts.push(mediaPart);
  userParts.push({ text: text || 'Analisis dan rangkum media ini.' });

  const contents = [...prevHistory, { role: 'user', parts: userParts }];
  const config = {
    systemInstruction: agentSystemPrompt,
    temperature: 0.5,
    maxOutputTokens: 1024,
    tools: [{ functionDeclarations: AGENT_TOOLS }]
  };

  for (let step = 0; step < 4; step++) {
    const out = await callModelWithFallback(contents, config);
    if (!out?.res) return '⚠️ Semua model Gemini sedang sibuk, coba lagi sebentar ya.';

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
      } catch (e) { console.error('[WA] Gagal pairing code:', e?.message || e); }
    }, 3000);
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      botStatus = 'connected';
      botStartTimestamp = Math.floor(Date.now() / 1000);
      console.log('[WA] Terhubung! AI Agent siap bekerja.');
    } else if (connection === 'close') {
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const reconnect = code !== DisconnectReason.loggedOut;
      botStatus = reconnect ? 'reconnecting' : 'logged_out';
      console.log(`[WA] Putus (${code}), reconnect: ${reconnect}`);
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
            console.log('[BOT] Auto-reply DIMATIKAN oleh pemilik.');
            await sock.sendMessage(jid, { text: '[BOT] Auto-reply DIMATIKAN. Ketik /on untuk menyalakan lagi.' });
          } else if (lower === '/on') {
            botEnabled = true;
            console.log('[BOT] Auto-reply DINYALAKAN oleh pemilik.');
            await sock.sendMessage(jid, { text: '[BOT] Auto-reply DINYALAKAN.' });
          } else if (lower === '/status') {
            await sock.sendMessage(jid, {
              text: `[BOT] Status: ${botEnabled ? 'ON (aktif)' : 'OFF (mati)'}\nMode: AI Agent + Multimodal\nModel: ${MODEL_PRIORITY.join(' -> ')}`
            });
          } else if (lower === '/help') {
            await sock.sendMessage(jid, {
              text: `[BOT] Perintah Pemilik:\n• /ai <pertanyaan> (bisa + foto/PDF/voice note)\n• /off — matikan auto-reply ke teman\n• /on — nyalakan auto-reply ke teman\n• /status — cek status & model`
            });
          } else if (lower === '/ai' || lower.startsWith('/ai ')) {
            const prompt = text.slice(3).trim();
            console.log(`[AGENT] ${jid}: ${prompt || '[Media]'}`);
            await sock.sendPresenceUpdate('composing', jid);
            const mediaPart = hasMedia ? await extractMediaPart(msg) : null;
            const reply = await runAgentLoop(jid, prompt, mediaPart);
            await sock.sendMessage(jid, { text: `🤖 ${reply}` }, { quoted: msg });
            await sock.sendPresenceUpdate('paused', jid);
          }
          continue;
        }

        if (!botEnabled) continue;
        if (!REPLY_GROUPS && jid.endsWith('@g.us')) continue;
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
