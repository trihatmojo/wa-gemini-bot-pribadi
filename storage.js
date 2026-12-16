import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CF_ACCOUNT_ID = (process.env.CF_ACCOUNT_ID || '').trim();
const CF_KV_NAMESPACE_ID = (process.env.CF_KV_NAMESPACE_ID || '').trim();
const CF_API_TOKEN = (process.env.CF_API_TOKEN || '').trim();
const CF_KV_KEY = (process.env.CF_KV_KEY || 'wa_bot_state_v1').trim();

let lastCloudSyncAt = null;
let lastCloudError = null;
let syncInFlight = false;
let dirty = false;
let syncTimer = null;
let lastSyncMs = 0;

export function isCloudStorageEnabled() {
  return Boolean(CF_ACCOUNT_ID && CF_KV_NAMESPACE_ID && CF_API_TOKEN);
}

export function getCloudStorageStatus() {
  return {
    enabled: isCloudStorageEnabled(),
    provider: isCloudStorageEnabled() ? 'cloudflare-kv' : 'ephemeral-local',
    lastSyncAt: lastCloudSyncAt,
    lastError: lastCloudError
  };
}

function getKvUrl() {
  const host = 'api.cloudflare.com';
  return ['https:/', host, 'client/v4/accounts', encodeURIComponent(CF_ACCOUNT_ID), 'storage/kv/namespaces', encodeURIComponent(CF_KV_NAMESPACE_ID), 'values', encodeURIComponent(CF_KV_KEY)].join('/');
}

export async function restoreCloudState({ authDir, dataFile, memoryFile, importBridgeState, groupSubjectCache }) {
  if (!isCloudStorageEnabled()) {
    console.log('[CLOUD] Cloudflare KV belum dikonfigurasi, pakai penyimpanan lokal sementara.');
    return { restored: false, reason: 'disabled' };
  }
  try {
    const res = await fetch(getKvUrl(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${CF_API_TOKEN}` }
    });
    if (res.status === 404) {
      console.log('[CLOUD] Belum ada snapshot tersimpan di Cloudflare KV (fresh start).');
      return { restored: false, reason: 'empty' };
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      lastCloudError = `HTTP ${res.status}: ${errText.slice(0, 120)}`;
      console.error('[CLOUD] Gagal restore:', lastCloudError);
      return { restored: false, reason: lastCloudError };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const jsonStr = zlib.gunzipSync(buf).toString('utf-8');
    const snap = JSON.parse(jsonStr);

    let authCount = 0;
    if (snap.authFiles && typeof snap.authFiles === 'object') {
      fs.mkdirSync(authDir, { recursive: true });
      for (const [name, b64] of Object.entries(snap.authFiles)) {
        const safe = path.basename(name);
        if (!safe || safe.includes('..')) continue;
        if (safe.startsWith('session-') || safe.startsWith('sender-key-')) continue;
        fs.writeFileSync(path.join(authDir, safe), Buffer.from(String(b64), 'base64'));
        authCount++;
      }
    }
    if (typeof snap.dataJson === 'string') {
      fs.writeFileSync(dataFile, snap.dataJson, 'utf-8');
    }
    if (typeof snap.memoryJson === 'string') {
      fs.writeFileSync(memoryFile, snap.memoryJson, 'utf-8');
    }
    let groupCount = 0;
    if (snap.groupSubjects && typeof snap.groupSubjects === 'object' && groupSubjectCache) {
      for (const [jid, subj] of Object.entries(snap.groupSubjects)) {
        if (jid && subj) {
          groupSubjectCache.set(jid, String(subj));
          groupCount++;
        }
      }
    }
    let chatCount = 0;
    if (Array.isArray(snap.bridgeChats) && typeof importBridgeState === 'function') {
      chatCount = importBridgeState(snap.bridgeChats);
    }
    lastCloudError = null;
    console.log(`[CLOUD] Restore sukses: ${authCount} file auth, ${chatCount} chat, ${groupCount} grup (savedAt: ${snap.savedAt || '-'}).`);
    return { restored: true, authCount, chatCount, groupCount,botEnabled: typeof snap.botEnabled === 'boolean' ? snap.botEnabled : null,  savedAt: snap.savedAt || null };
  } catch (e) {
    lastCloudError = String(e?.message || e);
    console.error('[CLOUD] Error restore:', lastCloudError);
    return { restored: false, reason: lastCloudError };
  }
}

export async function saveCloudState({ authDir, dataFile, memoryFile, exportBridgeState, groupSubjectCache, getBotEnabled, includeAuth = true }) {
  if (!isCloudStorageEnabled()) return false;
  if (syncInFlight) {
    dirty = true;
    return false;
  }
  syncInFlight = true;
  dirty = false;
  try {
    const authFiles = {};
    if (includeAuth && fs.existsSync(authDir)) {
      for (const name of fs.readdirSync(authDir)) {
        if (name.startsWith('session-') || name.startsWith('sender-key-')) continue;
        const full = path.join(authDir, name);
        try {
          if (fs.statSync(full).isFile()) {
            authFiles[name] = fs.readFileSync(full).toString('base64');
          }
        } catch {}
      }
    }
    const dataJson = fs.existsSync(dataFile) ? fs.readFileSync(dataFile, 'utf-8') : null;
    const memoryJson = fs.existsSync(memoryFile) ? fs.readFileSync(memoryFile, 'utf-8') : null;
    const groupSubjects = groupSubjectCache ? Object.fromEntries(groupSubjectCache.entries()) : {};
    const bridgeChats = typeof exportBridgeState === 'function' ? exportBridgeState() : [];

    const payload = {
      version: 1,
      savedAt: new Date().toISOString(),
      botEnabled: typeof getBotEnabled === 'function' ? Boolean(getBotEnabled()) : true,
      authFiles,
      dataJson,
      memoryJson,
      groupSubjects,
      bridgeChats
    };
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf-8'));
    const res = await fetch(getKvUrl(), {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${CF_API_TOKEN}`,
        'Content-Type': 'application/octet-stream'
      },
      body: gz
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      lastCloudError = `HTTP ${res.status}: ${errText.slice(0, 120)}`;
      console.error('[CLOUD] Gagal simpan snapshot:', lastCloudError);
      return false;
    }
    lastSyncMs = Date.now();
    lastCloudSyncAt = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
    lastCloudError = null;
    console.log(`[CLOUD] Snapshot tersimpan (${(gz.length / 1024).toFixed(1)} KB, ${Object.keys(authFiles).length} auth, ${bridgeChats.length} chat).`);
    return true;
  } catch (e) {
    lastCloudError = String(e?.message || e);
    console.error('[CLOUD] Error simpan snapshot:', lastCloudError);
    return false;
  } finally {
    syncInFlight = false;
  }
}

export function createCloudSyncScheduler(getContext, minIntervalMs = 60_000, debounceMs = 15_000) {
  return function scheduleSync(immediate = false) {
    if (!isCloudStorageEnabled()) return;
    if (immediate) {
      if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
      saveCloudState(getContext()).catch(() => {});
      return;
    }
    dirty = true;
    if (syncTimer) return;
    const elapsed = Date.now() - lastSyncMs;
    const wait = Math.max(debounceMs, elapsed < minIntervalMs ? minIntervalMs - elapsed : debounceMs);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (dirty) saveCloudState(getContext()).catch(() => {});
    }, wait);
  };
}
