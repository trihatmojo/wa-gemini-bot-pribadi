process.on('unhandledRejection', (err) => console.error('[WARN]', err?.message || err));
process.on('uncaughtException', (err) => console.error('[WARN]', err?.message || err));
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import pino from 'pino';
import { Boom } from '@hapi/boom';
import makeWASocket, { Browsers, DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from '@whiskeysockets/baileys';
import { GoogleGenAI } from '@google/genai';

const PORT = Number(process.env.PORT || 3000);
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-4-hydrogen').trim();
const GEMINI_FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.8-flash,gemini-3.6-flash')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
const MODEL_PRIORITY = [...new Set([GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS])];
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 12000);
const PHONE_NUMBER = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
const REPLY_GROUPS = (process.env.REPLY_GROUPS || 'false').toLowerCase() === 'true';

const personaPrompt = fs.existsSync(path.resolve('./persona.txt'))
  ? fs.readFileSync(path.resolve('./persona.txt'), 'utf-8').trim()
  : 'Balas chat WhatsApp dengan bahasa Indonesia santai, singkat, dan natural.';

const ai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;
const chatHistories = new Map();
let botStatus = 'starting';
let botEnabled = true;
let botStartTimestamp = Math.floor(Date.now() / 1000);

const app = express();
app.get('/', (_req, res) => res.status(200).json({ ok: true, status: botStatus, enabled: botEnabled, model: GEMINI_MODEL, models: MODEL_PRIORITY }));
app.get('/health', (_req, res) => res.status(200).send('OK'));
app.listen(PORT, () => console.log(`[SERVER] Keep-alive aktif di port ${PORT}`));

function getText(m) {
  return m?.conversation || m?.extendedTextMessage?.text || m?.imageMessage?.caption || m?.videoMessage?.caption || '';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout setelah ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function generateReply(jid, text) {
  if (!ai) { console.error('[GEMINI] GEMINI_API_KEY belum diisi'); return null; }
  const prevHistory = chatHistories.get(jid) || [];
  const nextHistory = [...prevHistory, { role: 'user', parts: [{ text }] }];
  while (nextHistory.length > 10) nextHistory.shift();

  for (let i = 0; i < MODEL_PRIORITY.length; i++) {
    const model = MODEL_PRIORITY[i];
    const maxAttempts = i === 0 ? 2 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await withTimeout(
          ai.models.generateContent({
            model,
            contents: nextHistory,
            config: { systemInstruction: personaPrompt, temperature: 0.75, maxOutputTokens: 512 }
          }),
          GEMINI_TIMEOUT_MS
        );
        const reply = (res.text || '').trim();
        if (!reply) throw new Error('Respons kosong dari model');
        nextHistory.push({ role: 'model', parts: [{ text: reply }] });
        while (nextHistory.length > 10) nextHistory.shift();
        chatHistories.set(jid, nextHistory);
        console.log(`[GEMINI] Berhasil dengan model: ${model}`);
        return reply;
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

async function startWA() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info');
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version, auth: state, logger: pino({ level: 'silent' }),
    printQRInTerminal: false, browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false, syncFullHistory: false
  });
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
      console.log('[WA] Terhubung! Bot siap membalas pesan.');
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
        if (!text) continue;

        if (msg.key.fromMe) {
          const cmd = text.toLowerCase();
          if (cmd === '/off') {
            botEnabled = false;
            console.log('[BOT] Auto-reply DIMATIKAN oleh pemilik.');
            await sock.sendMessage(jid, { text: '[BOT] Auto-reply DIMATIKAN. Ketik /on untuk menyalakan lagi.' });
          } else if (cmd === '/on') {
            botEnabled = true;
            console.log('[BOT] Auto-reply DINYALAKAN oleh pemilik.');
            await sock.sendMessage(jid, { text: '[BOT] Auto-reply DINYALAKAN.' });
          } else if (cmd === '/status') {
            await sock.sendMessage(jid, { text: `[BOT] Status: ${botEnabled ? 'ON (aktif)' : 'OFF (mati)'} | Model: ${MODEL_PRIORITY.join(' -> ')}` });
          }
          continue;
        }

        if (!botEnabled) continue;
        if (!REPLY_GROUPS && jid.endsWith('@g.us')) continue;
        console.log(`[MASUK] ${jid}: ${text}`);
        await sock.sendPresenceUpdate('composing', jid);
        const reply = await generateReply(jid, text);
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
