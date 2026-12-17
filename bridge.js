import crypto from 'node:crypto';
import express from 'express';

const MAX_CHATS = 120;
const MAX_MSGS_PER_CHAT = 60;
const MAX_RAW_MEDIA_PER_CHAT = 20;
const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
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

function unwrapMessageContent(message) {
  if (!message) return null;
  if (message.viewOnceMessage?.message) return message.viewOnceMessage.message;
  if (message.viewOnceMessageV2?.message) return message.viewOnceMessageV2.message;
  if (message.viewOnceMessageV2Extension?.message) return message.viewOnceMessageV2Extension.message;
  if (message.ephemeralMessage?.message) return message.ephemeralMessage.message;
  return message;
}

function extractMediaMeta(msg) {
  const m = unwrapMessageContent(msg?.message);
  if (!m) return { mediaType: null, mimeType: null, fileName: null };
  if (m.imageMessage) {
    return { mediaType: 'image', mimeType: m.imageMessage.mimetype || 'image/jpeg', fileName: null };
  }
  if (m.videoMessage) {
    return { mediaType: 'video', mimeType: m.videoMessage.mimetype || 'video/mp4', fileName: null };
  }
  if (m.stickerMessage) {
    return { mediaType: 'sticker', mimeType: m.stickerMessage.mimetype || 'image/webp', fileName: null };
  }
  if (m.audioMessage) {
    return { mediaType: 'audio', mimeType: m.audioMessage.mimetype || 'audio/ogg', fileName: null };
  }
  if (m.documentMessage) {
    return {
      mediaType: 'document',
      mimeType: m.documentMessage.mimetype || 'application/octet-stream',
      fileName: m.documentMessage.fileName || 'document'
    };
  }
  return { mediaType: null, mimeType: null, fileName: null };
}

export function recordBridgeMessage(msg, jid, text, hasMedia = false) {
  if (!jid) return;
  const ts = Number(msg?.messageTimestamp || Math.floor(Date.now() / 1000));
  const mediaMeta = extractMediaMeta(msg);
  const actualHasMedia = Boolean(hasMedia || mediaMeta.mediaType);

  const entry = {
    id: msg?.key?.id || `local_${Date.now()}`,
    fromMe: Boolean(msg?.key?.fromMe),
    sender: msg?.key?.participant || jid,
    pushName: msg?.pushName || (msg?.key?.fromMe ? 'Saya' : ''),
    text: String(text || '').slice(0, 2000),
    hasMedia: actualHasMedia,
    mediaType: mediaMeta.mediaType,
    mimeType: mediaMeta.mimeType,
    fileName: mediaMeta.fileName,
    timestamp: ts,
    timeWIB: formatWibTime(ts),
    _rawKey: msg?.key || null,
    _rawMsg: actualHasMedia && msg?.message ? msg : null
  };

  let chat = bridgeChats.get(jid);
  if (!chat) {
    chat = {
      jid,
      isGroup: jid.endsWith('@g.us'),
      archived: false,
      name: '',
      lastPushName: entry.pushName || jid.split('@')[0],
      lastText: entry.text || (actualHasMedia ? `[${mediaMeta.mediaType || 'Media'}]` : ''),
      lastTimestamp: ts,
      lastTimeWIB: entry.timeWIB,
      messages: []
    };
    bridgeChats.set(jid, chat);
  }

  const existingIdx = chat.messages.findIndex((m) => m.id === entry.id);
  if (existingIdx >= 0) {
    if (entry._rawMsg && !chat.messages[existingIdx]._rawMsg) {
      chat.messages[existingIdx]._rawMsg = entry._rawMsg;
    }
    return;
  }

  if (ts >= chat.lastTimestamp) {
    chat.lastTimestamp = ts;
    chat.lastTimeWIB = entry.timeWIB;
    chat.lastText = entry.text || (actualHasMedia ? `[${mediaMeta.mediaType || 'Media'}]` : '');
  }
  if (entry.pushName && !entry.fromMe) chat.lastPushName = entry.pushName;
  chat.messages.push(entry);
  chat.messages.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  if (chat.messages.length > MAX_MSGS_PER_CHAT) {
    chat.messages.splice(0, chat.messages.length - MAX_MSGS_PER_CHAT);
  }

  let rawCount = 0;
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    if (chat.messages[i]._rawMsg) {
      rawCount++;
      if (rawCount > MAX_RAW_MEDIA_PER_CHAT) {
        chat.messages[i]._rawMsg = null;
      }
    }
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
    mediaType: m.mediaType || null,
    mimeType: m.mimeType || null,
    fileName: m.fileName || null,
    mediaAvailable: Boolean(m._rawMsg),
    timestamp: m.timestamp,
    timeWIB: m.timeWIB
  };
}

export function markBridgeChatMeta(jid, meta = {}) {
  if (!jid) return;
  let chat = bridgeChats.get(jid);
  if (!chat) {
    chat = {
      jid,
      isGroup: jid.endsWith('@g.us'),
      archived: false,
      name: '',
      lastPushName: meta.name || jid.split('@')[0],
      lastText: '',
      lastTimestamp: 0,
      lastTimeWIB: '',
      messages: []
    };
    bridgeChats.set(jid, chat);
  }
  if (typeof meta.archived === 'boolean') chat.archived = meta.archived;
  if (meta.name && String(meta.name).trim()) {
    chat.name = String(meta.name).trim();
    if (!chat.lastPushName || chat.lastPushName === jid.split('@')[0]) {
      chat.lastPushName = chat.name;
    }
  }
}

export function queryBridgeHistory({ query = '', jid = '', archivedOnly = false, limit = 25 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit || 25), 1), 60);
  const q = String(query || '').trim().toLowerCase();
  const target = String(jid || '').trim().toLowerCase();
  let chats = [...bridgeChats.values()].sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0));
  if (archivedOnly) chats = chats.filter((c) => Boolean(c.archived));

  if (target) {
    const matched = chats.filter(
      (c) =>
        c.jid.toLowerCase().includes(target) ||
        String(c.name || '').toLowerCase().includes(target) ||
        String(c.lastPushName || '').toLowerCase().includes(target)
    );
    return {
      mode: 'chat_messages',
      archivedOnly: Boolean(archivedOnly),
      matchedChats: matched.slice(0, 5).map((c) => ({
        jid: c.jid,
        name: c.name || c.lastPushName,
        isGroup: c.isGroup,
        archived: Boolean(c.archived),
        messages: c.messages
          .filter((m) => !q || String(m.text || '').toLowerCase().includes(q) || String(m.fileName || '').toLowerCase().includes(q))
          .slice(-safeLimit)
          .map(serializeMsg)
      }))
    };
  }

  if (q) {
    const hits = [];
    for (const c of chats) {
      const chatName = c.name || c.lastPushName || c.jid;
      const nameHit = chatName.toLowerCase().includes(q);
      for (const m of c.messages) {
        const textHit =
          String(m.text || '').toLowerCase().includes(q) ||
          String(m.fileName || '').toLowerCase().includes(q) ||
          String(m.pushName || '').toLowerCase().includes(q);
        if (nameHit || textHit) {
          hits.push({ jid: c.jid, chatName, isGroup: c.isGroup, archived: Boolean(c.archived), ...serializeMsg(m) });
        }
      }
    }
    hits.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    return { mode: 'search', query, archivedOnly: Boolean(archivedOnly), count: hits.length, messages: hits.slice(0, safeLimit) };
  }

  return {
    mode: 'chat_list',
    archivedOnly: Boolean(archivedOnly),
    totalChats: chats.length,
    archivedCount: [...bridgeChats.values()].filter((c) => c.archived).length,
    chats: chats.slice(0, safeLimit).map((c) => ({
      jid: c.jid,
      name: c.name || c.lastPushName,
      isGroup: c.isGroup,
      archived: Boolean(c.archived),
      lastText: c.lastText,
      lastTimeWIB: c.lastTimeWIB,
      messageCount: c.messages.length,
      mediaCount: c.messages.filter((m) => m.hasMedia).length,
      recentMessages: c.messages.slice(-5).map(serializeMsg)
    }))
  };
}

export function getBridgeRawMessage(messageId) {
  const id = String(messageId || '').trim();
  if (!id) return null;
  for (const chat of bridgeChats.values()) {
    const found = chat.messages.find((m) => m.id === id);
    if (found) return { chat, entry: found, rawMsg: found._rawMsg || null };
  }
  return null;
}

export function exportBridgeState() {
  return [...bridgeChats.values()].map((c) => ({
    jid: c.jid,
    isGroup: Boolean(c.isGroup),
    archived: Boolean(c.archived),
    name: c.name || '',
    lastPushName: c.lastPushName || '',
    lastText: c.lastText || '',
    lastTimestamp: Number(c.lastTimestamp || 0),
    lastTimeWIB: c.lastTimeWIB || '',
    messages: (c.messages || []).slice(-MAX_MSGS_PER_CHAT).map((m) => ({
      id: m.id,
      fromMe: Boolean(m.fromMe),
      sender: m.sender,
      pushName: m.pushName || '',
      text: String(m.text || '').slice(0, 2000),
      hasMedia: Boolean(m.hasMedia),
      mediaType: m.mediaType || null,
      mimeType: m.mimeType || null,
      fileName: m.fileName || null,
      timestamp: Number(m.timestamp || 0),
      timeWIB: m.timeWIB || ''
    }))
  }));
}

export function importBridgeState(list) {
  if (!Array.isArray(list)) return 0;
  let loaded = 0;
  for (const c of list.slice(-MAX_CHATS)) {
    if (!c?.jid) continue;
    bridgeChats.set(c.jid, {
      jid: c.jid,
      isGroup: Boolean(c.isGroup || String(c.jid).endsWith('@g.us')),
      archived: Boolean(c.archived),
      name: c.name || '',
      lastPushName: c.lastPushName || c.jid.split('@')[0],
      lastText: c.lastText || '',
      lastTimestamp: Number(c.lastTimestamp || 0),
      lastTimeWIB: c.lastTimeWIB || formatWibTime(c.lastTimestamp),
      messages: Array.isArray(c.messages)
        ? c.messages.slice(-MAX_MSGS_PER_CHAT).map((m) => ({
            ...m,
            _rawKey: null,
            _rawMsg: null
          }))
        : []
    });
    loaded++;
  }
  return loaded;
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
      bridgeVersion: '1.3',
      mediaSupport: Boolean(deps.downloadMediaMessage),
      cloudStorage: deps.getCloudStorageStatus ? deps.getCloudStorageStatus() : { enabled: false },
      status,
      connected: status === 'connected' && Boolean(sock),
      user: sock?.user ? { id: sock.user.id, name: sock.user.name || '' } : null,
      cachedChats: bridgeChats.size,
      memoriesCount: deps.loadMemories().length,
      recordsCount: deps.loadRecords().length
    });
  });

  router.post('/sync', async (_req, res) => {
    if (typeof deps.forceCloudSync !== 'function') {
      return res.status(501).json({ ok: false, error: 'Cloud sync tidak tersedia.' });
    }
    const ok = await deps.forceCloudSync();
    res.json({ ok, cloudStorage: deps.getCloudStorageStatus ? deps.getCloudStorageStatus() : null });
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
          announce: Boolean(g.announce),
          silent: Boolean(deps.isSilentGroup?.(g.id, g.subject || ''))
        }))
        .sort((a, b) => a.subject.localeCompare(b.subject));
      res.json({ ok: true, count: groups.length, groups });
    } catch (e) {
      res.status(500).json({ ok: false, error: e?.message || 'Gagal mengambil daftar grup.' });
    }
  });

  router.get('/chats', (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit || 30), 1), MAX_CHATS);
    const archivedOnly = req.query.archivedOnly === 'true' || req.query.archivedOnly === '1';
    let list = [...bridgeChats.values()].sort((a, b) => b.lastTimestamp - a.lastTimestamp);
    if (archivedOnly) list = list.filter((c) => Boolean(c.archived));
    const chats = list
      .slice(0, limit)
      .map((c) => ({
        jid: c.jid,
        name: c.name || c.lastPushName,
        isGroup: c.isGroup,
        archived: Boolean(c.archived),
        silent: c.isGroup ? Boolean(deps.isSilentGroup?.(c.jid)) : false,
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
      return res.json({
        ok: true,
        jid: chat.jid,
        isGroup: chat.isGroup,
        silent: chat.isGroup ? Boolean(deps.isSilentGroup?.(chat.jid)) : false,
        count: msgs.length,
        messages: msgs
      });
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

  router.get('/media/:messageId', async (req, res) => {
    if (!deps.downloadMediaMessage) {
      return res.status(501).json({ ok: false, error: 'downloadMediaMessage belum terhubung ke bridge.' });
    }
    const messageId = String(req.params.messageId || '').trim();
    const jidFilter = String(req.query.jid || '').trim();
    const format = String(req.query.format || 'raw').toLowerCase();

    let found = null;
    if (jidFilter && bridgeChats.has(jidFilter)) {
      found = bridgeChats.get(jidFilter).messages.find((m) => m.id === messageId) || null;
    }
    if (!found) {
      for (const chat of bridgeChats.values()) {
        const m = chat.messages.find((x) => x.id === messageId);
        if (m) {
          found = m;
          break;
        }
      }
    }
    if (!found) {
      return res.status(404).json({ ok: false, error: 'Pesan tidak ditemukan di cache bridge.' });
    }
    if (!found._rawMsg) {
      return res.status(404).json({ ok: false, error: 'Media tidak tersedia atau sudah kedaluwarsa dari cache.' });
    }

    try {
      const sock = deps.getSock();
      const buffer = await deps.downloadMediaMessage(
        found._rawMsg,
        'buffer',
        {},
        sock ? { reuploadRequest: sock.updateMediaMessage } : undefined
      );
      if (!buffer || !buffer.length) {
        return res.status(502).json({ ok: false, error: 'Buffer media kosong.' });
      }
      if (buffer.length > MAX_MEDIA_BYTES) {
        return res.status(413).json({
          ok: false,
          error: `Ukuran media (${Math.round(buffer.length / 1024 / 1024)} MB) melebihi batas 12 MB.`
        });
      }
      const mime = found.mimeType || 'application/octet-stream';
      if (format === 'base64') {
        return res.json({
          ok: true,
          id: found.id,
          mediaType: found.mediaType,
          mimeType: mime,
          fileName: found.fileName || null,
          sizeBytes: buffer.length,
          base64: buffer.toString('base64')
        });
      }
      res.setHeader('Content-Type', mime);
      if (found.fileName) {
        res.setHeader('Content-Disposition', `inline; filename="${found.fileName.replace(/"/g, '')}"`);
      }
      return res.status(200).send(buffer);
    } catch (e) {
      return res.status(500).json({ ok: false, error: e?.message || 'Gagal mengunduh media WhatsApp.' });
    }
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
    if (targetJid.endsWith('@g.us') && deps.isSilentGroup?.(targetJid) && req.body?.allowSilent !== true) {
      return res.status(403).json({
        ok: false,
        error: 'Grup ini masuk mode Silent/Read-Only (tidak boleh dibalas oleh bot atau bridge).'
      });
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
