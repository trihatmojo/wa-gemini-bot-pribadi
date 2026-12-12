import crypto from 'node:crypto';
import express from 'express';

const MAX_CHATS = 60;
const MAX_MSGS_PER_CHAT = 40;
const bridgeChats = new Map();

function formatWibTime(tsSec) {
  const date = tsSec ? new Date(tsSec * 1000) : new Date();
  return date.toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function safeTokenMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function normalizeTargetJid(jid, phone) {
  if (jid && String(jid).includes('@')) return String(jid).trim();
  const digits = String(phone || jid || '').replace(/\D/g, '');
  if (!digits) return '';
  const normalized = digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
  return `${normalized}@s.whatsapp.net`;
}

export function recordBridgeMessage(msg, jid, text, hasMedia = false) {
  if (!jid) return;
  const ts = Number(msg?.messageTimestamp || Math.floor(Date.now() / 1000));
  const entry = {
    id: msg?.key?.id || `local_${Date.now()}`,
    fromMe: Boolean(msg?.key?.fromMe),
    sender: msg?.key?.participant || jid,
    pushName: msg?.pushName || (msg?.key?.fromMe ? 'Saya' : ''),
    text: String(text || '').slice(0, 2000),
    hasMedia: Boolean(hasMedia),
    timestamp: ts,
    timeWIB: formatWibTime(ts),
    _rawKey: msg?.key || null
  };

  let chat = bridgeChats.get(jid);
  if (!chat) {
    chat = {
      jid,
      isGroup: jid.endsWith('@g.us'),
      lastPushName: entry.pushName || jid.split('@')[0],
      lastText: entry.text || (hasMedia ? '[Media]' : ''),
      lastTimestamp: ts,
      lastTimeWIB: entry.timeWIB,
      messages: []
    };
    bridgeChats.set(jid, chat);
  }

  chat.lastTimestamp = Math.max(chat.lastTimestamp, ts);
  chat.lastTimeWIB = entry.timeWIB;
  if (entry.pushName && !entry.fromMe) chat.lastPushName = entry.pushName;
  chat.lastText = entry.text || (hasMedia ? '[Media]' : '');
  chat.messages.push(entry);
  if (chat.messages.length > MAX_MSGS_PER_CHAT) {
    chat.messages.splice(0, chat.messages.length - MAX_MSGS_PER_CHAT);
  }

  if (bridgeChats.size > MAX_CHATS) {
    const oldestKey = [...bridgeChats.entries()]
      .sort((a, b) => a[1].lastTimestamp - b[1].lastTimestamp)[0]?.[0];
    if (oldestKey) bridgeChats.delete(oldestKey);
  }
}

function serializeMsg(m) {
  return {
    id: m.id,
    fromMe: m.fromMe,
    sender: m.sender,
    pushName: m.pushName,
    text: m.text,
    hasMedia: m.hasMedia,
    timestamp: m.timestamp,
    timeWIB: m.timeWIB
  };
}

export function registerBridgeRoutes(app, deps) {
  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));

  router.use((req, res, next) => {
    const secret = (process.env.BRIDGE_SECRET || '').trim();
    if (!secret) {
      return res.status(503).json({
        ok: false,
        error: 'BRIDGE_SECRET belum disetel di Environment Variables Render.'
      });
    }
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerKey = String(req.headers['x-bridge-key'] || '').trim();
    const provided = bearer || headerKey;
    if (!safeTokenMatch(provided, secret)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized: token bridge tidak cocok.' });
    }
    next();
  });

  router.get('/status', (_req, res) => {
    const sock = deps.getSock();
    const status = deps.getStatus();
    res.json({
      ok: true,
      bridgeVersion: '1.0',
      status,
      connected: status === 'connected' && Boolean(sock),
      user: sock?.user ? { id: sock.user.id, name: sock.user.name || '' } : null,
      cachedChats: bridgeChats.size,
      memoriesCount: deps.loadMemories().length,
      recordsCount: deps.loadRecords().length
    });
  });

  router.get('/groups', async (_req, res) => {
    const sock = deps.getSock();
    if (deps.getStatus() !== 'connected' || !sock) {
      return res.status(503).json({ ok: false, error: 'WhatsApp bot belum terhubung (status: ' + deps.getStatus() + ').' });
    }
    try {
      const map = await sock.groupFetchAllParticipating();
      const groups = Object.values(map || {})
        .map((g) => ({
          jid: g.id,
          subject: g.subject || '',
          participantsCount: Array.isArray(g.participants) ? g.participants.length : 0,
          announce: Boolean(g.announce)
        }))
        .sort((a, b) => a.subject.localeCompare(b.subject));
      res.json({ ok: true, count: groups.length, groups });
    } catch (e) {
      res.status(500).json({ ok: false, error: e?.message || 'Gagal mengambil daftar grup.' });
    }
  });

  router.get('/chats', (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit || 30), 1), MAX_CHATS);
    const chats = [...bridgeChats.values()]
      .sort((a, b) => b.lastTimestamp - a.lastTimestamp)
      .slice(0, limit)
      .map((c) => ({
        jid: c.jid,
        isGroup: c.isGroup,
        lastPushName: c.lastPushName,
        lastText: c.lastText,
        lastTimestamp: c.lastTimestamp,
        lastTimeWIB: c.lastTimeWIB,
        messageCount: c.messages.length
      }));
    res.json({ ok: true, count: chats.length, chats });
  });

  router.get('/messages', (req, res) => {
    const rawJid = String(req.query.jid || '').trim();
    const limit = Math.min(Math.max(Number(req.query.limit || 25), 1), 100);

    if (rawJid) {
      let chat = bridgeChats.get(rawJid);
      if (!chat) {
        const lower = rawJid.toLowerCase();
        chat = [...bridgeChats.values()].find(
          (c) => c.jid.toLowerCase().includes(lower) || c.lastPushName.toLowerCase().includes(lower)
        );
      }
      if (!chat) {
        return res.json({ ok: true, jid: rawJid, count: 0, messages: [] });
      }
      const msgs = chat.messages.slice(-limit).map(serializeMsg);
      return res.json({ ok: true, jid: chat.jid, isGroup: chat.isGroup, count: msgs.length, messages: msgs });
    }

    const all = [];
    for (const chat of bridgeChats.values()) {
      for (const m of chat.messages) {
        all.push({ jid: chat.jid, isGroup: chat.isGroup, ...serializeMsg(m) });
      }
    }
    all.sort((a, b) => b.timestamp - a.timestamp);
    const sliced = all.slice(0, limit);
    res.json({ ok: true, count: sliced.length, messages: sliced });
  });

  router.post('/send', async (req, res) => {
    const sock = deps.getSock();
    if (deps.getStatus() !== 'connected' || !sock) {
      return res.status(503).json({ ok: false, error: 'WhatsApp bot belum terhubung (status: ' + deps.getStatus() + ').' });
    }
    const targetJid = normalizeTargetJid(req.body?.jid, req.body?.phone);
    const text = String(req.body?.text || '').trim();
    const quotedId = String(req.body?.quotedId || '').trim();

    if (!targetJid) {
      return res.status(400).json({ ok: false, error: 'Parameter jid atau phone wajib diisi.' });
    }
    if (!text || text.length > 4000) {
      return res.status(400).json({ ok: false, error: 'Parameter text wajib diisi (maks 4000 karakter).' });
    }

    let sendOptions;
    if (quotedId) {
      const chat = bridgeChats.get(targetJid);
      const found = chat?.messages?.find((m) => m.id === quotedId);
      if (found?._rawKey) {
        sendOptions = { quoted: { key: found._rawKey, message: { conversation: found.text || '' } } };
      }
    }

    try {
      const sent = await sock.sendMessage(targetJid, { text }, sendOptions);
      recordBridgeMessage(
        {
          key: sent?.key || { id: `bridge_${Date.now()}`, fromMe: true, remoteJid: targetJid },
          pushName: 'Bridge',
          messageTimestamp: Math.floor(Date.now() / 1000)
        },
        targetJid,
        text,
        false
      );
      deps.pushActivity('BRIDGE', `Kirim ke ${targetJid.split('@')[0]}: ${text.slice(0, 60)}`);
      res.json({ ok: true, jid: targetJid, messageId: sent?.key?.id || null });
    } catch (e) {
      res.status(500).json({ ok: false, error: e?.message || 'Gagal mengirim pesan WhatsApp.' });
    }
  });
  router.post('/delete', async (req, res) => {
    const sock = deps.getSock();
    if (deps.getStatus() !== 'connected' || !sock) {
      return res.status(503).json({ ok: false, error: 'WhatsApp bot belum terhubung (status: ' + deps.getStatus() + ').' });
    }
    const targetJid = normalizeTargetJid(req.body?.jid, req.body?.phone);
    const messageId = String(req.body?.messageId || '').trim();
    if (!targetJid || !messageId) {
      return res.status(400).json({ ok: false, error: 'Parameter jid dan messageId wajib diisi.' });
    }
    const chat = bridgeChats.get(targetJid);
    const found = chat?.messages?.find((m) => m.id === messageId);
    const deleteKey = found?._rawKey || { remoteJid: targetJid, fromMe: true, id: messageId };
    try {
      await sock.sendMessage(targetJid, { delete: deleteKey });
      if (chat) {
        chat.messages = chat.messages.filter((m) => m.id !== messageId);
      }
      deps.pushActivity('BRIDGE', `Hapus pesan ${messageId.slice(0, 12)} di ${targetJid.split('@')[0]}`);
      res.json({ ok: true, jid: targetJid, deletedId: messageId });
    } catch (e) {
      res.status(500).json({ ok: false, error: e?.message || 'Gagal menghapus pesan WhatsApp.' });
    }
  });

  router.get('/data', (_req, res) => {
    res.json({
      ok: true,
      memories: deps.loadMemories(),
      records: deps.loadRecords(),
      dailyBriefing: deps.getDailyBriefing(),
      activeReminders: deps.getActiveReminders()
    });
  });

  router.post('/data', (req, res) => {
    const action = String(req.body?.action || '').trim();
    if (action === 'save_memory') {
      const fact = String(req.body?.fact || '').trim();
      const category = String(req.body?.category || 'bridge').trim();
      if (!fact) return res.status(400).json({ ok: false, error: 'Parameter fact wajib diisi.' });
      const mems = deps.loadMemories();
      const item = { id: Date.now(), category, fact, createdAt: new Date().toISOString() };
      mems.push(item);
      deps.saveMemories(mems);
      deps.pushActivity('BRIDGE', `Simpan memori: ${fact.slice(0, 50)}`);
      return res.json({ ok: true, action, saved: item });
    }
    if (action === 'add_record') {
      const type = String(req.body?.type || 'note').trim();
      const title = String(req.body?.title || '').trim();
      if (!title) return res.status(400).json({ ok: false, error: 'Parameter title wajib diisi.' });
      const records = deps.loadRecords();
      const item = {
        id: Date.now(),
        type,
        title,
        detail: String(req.body?.detail || '').trim(),
        amount: Number(req.body?.amount || 0),
        createdAt: new Date().toISOString()
      };
      records.push(item);
      deps.saveRecords(records);
      deps.pushActivity('BRIDGE', `Tambah record (${type}): ${title.slice(0, 50)}`);
      return res.json({ ok: true, action, saved: item });
    }
    if (action === 'set_briefing') {
      const text = String(req.body?.text || '').trim();
      if (!text) return res.status(400).json({ ok: false, error: 'Parameter text wajib diisi.' });
      deps.setDailyBriefing({ text, updatedAt: new Date().toISOString(), source: 'bridge' });
      deps.pushActivity('BRIDGE', 'Update daily briefing dari bridge');
      return res.json({ ok: true, action, saved: deps.getDailyBriefing() });
    }
    return res.status(400).json({
      ok: false,
      error: 'Action tidak dikenal. Gunakan: save_memory, add_record, atau set_briefing.'
    });
  });

  app.use('/api/bridge', router);
}
