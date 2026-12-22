const fs = require('fs');
const path = require('path');
const pino = require('pino');
const QRCode = require('qrcode');
const config = require('./config');
const { getPool, getTenantWithPlan, isTenantActive, logMessage, getSystemSettings, upsertCustomer } = require('./db');
const { handleIncomingMessage, handlePaymentProof } = require('./aiEngine');
const { saveImageBuffer } = require('./uploads');

const sessions = new Map(); // Map<tenantId, sessionState>
let baileysModule = null;
let watchdogTimer = null;

async function getBaileys() {
  if (!baileysModule) {
    baileysModule = await import('@whiskeysockets/baileys');
  }
  return baileysModule;
}

function normalizeAdminJid(phone) {
  const digits = String(phone || '').replace(/[^\d]/g, '');
  if (!digits || digits.length < 8) return null;
  let intl = digits;
  if (intl.startsWith('0')) intl = '62' + intl.slice(1);
  return `${intl}@s.whatsapp.net`;
}

async function notifyAdminOnWa(sock, tenantId, notifyText, imageBuffer = null) {
  if (!sock || !notifyText) return;
  try {
    const latestTenant = await getTenantWithPlan(tenantId);
    const adminJid = normalizeAdminJid(latestTenant?.store_phone || latestTenant?.wa_number);
    if (!adminJid) return;
    if (imageBuffer) {
      await sock.sendMessage(adminJid, { image: imageBuffer, caption: notifyText });
    } else {
      await sock.sendMessage(adminJid, { text: notifyText });
    }
  } catch (err) {
    console.warn(`[WA] Gagal kirim notifikasi admin tenant #${tenantId}:`, err.message);
  }
}

function getTenantAuthDir(tenantId) {
  return path.join(config.AUTH_DIR, `tenant_${tenantId}`);
}

async function updateTenantWaDb(tenantId, status, waNumber = undefined) {
  const db = getPool();
  if (waNumber !== undefined) {
    await db.query('UPDATE tenants SET wa_status = ?, wa_number = ? WHERE id = ?', [
      status,
      waNumber,
      tenantId,
    ]);
  } else {
    await db.query('UPDATE tenants SET wa_status = ? WHERE id = ?', [status, tenantId]);
  }
}

function getSessionStatus(tenantId) {
  const s = sessions.get(Number(tenantId));
  if (!s) {
    return {
      status: 'disconnected',
      qrDataUrl: null,
      waNumber: null,
      lastError: null,
      updatedAt: null,
    };
  }
  return {
    status: s.status,
    qrDataUrl: s.qrDataUrl || null,
    waNumber: s.waNumber || null,
    lastError: s.lastError || null,
    updatedAt: s.updatedAt || null,
  };
}

function getActiveSessionCount() {
  let count = 0;
  for (const s of sessions.values()) {
    if (s.status === 'connected' || s.status === 'qr_ready' || s.status === 'connecting') {
      count += 1;
    }
  }
  return count;
}

function extractTextFromMessage(msg) {
  const m = msg?.message;
  if (!m) return '';
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return m.imageMessage.caption;
  if (m.videoMessage?.caption) return m.videoMessage.caption;
  if (m.buttonsResponseMessage?.selectedDisplayText) return m.buttonsResponseMessage.selectedDisplayText;
  if (m.listResponseMessage?.title) return m.listResponseMessage.title;
  return '';
}

async function startTenantSession(tenantId) {
  const id = Number(tenantId);
  const tenant = await getTenantWithPlan(id);
  if (!tenant) {
    throw new Error('Tenant tidak ditemukan.');
  }
  if (!isTenantActive(tenant)) {
    throw new Error('Masa aktif tenant sudah habis atau sedang dinonaktifkan.');
  }

  const existing = sessions.get(id);
  if (existing && (existing.status === 'connected' || existing.status === 'connecting' || existing.status === 'qr_ready')) {
    return getSessionStatus(id);
  }

  const sys = await getSystemSettings();
  if (getActiveSessionCount() >= sys.max_active_tenants) {
    throw new Error(`Batas sesi WA aktif (${sys.max_active_tenants}) tercapai. Hubungi Super Admin.`);
  }

  const baileys = await getBaileys();
  const makeWASocket = baileys.default || baileys.makeWASocket;
  const {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadMediaMessage,
  } = baileys;

  const authDir = getTenantAuthDir(id);
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
  } catch {
    version = undefined;
  }

  const sessionState = {
    tenantId: id,
    sock: null,
    status: 'connecting',
    qrDataUrl: null,
    waNumber: tenant.wa_number || null,
    lastError: null,
    manualStop: false,
    updatedAt: new Date().toISOString(),
  };
  sessions.set(id, sessionState);
  await updateTenantWaDb(id, 'connecting');

  const logger = pino({ level: 'silent' });
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger,
    syncFullHistory: false, // Hemat RAM di cPanel
    markOnlineOnConnect: false,
    printQRInTerminal: false,
    browser: ['Biject WA', 'Chrome', '1.0.0'],
  });

  sessionState.sock = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    sessionState.updatedAt = new Date().toISOString();

    if (qr) {
      try {
        sessionState.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 1 });
        sessionState.status = 'qr_ready';
        sessionState.lastError = null;
        await updateTenantWaDb(id, 'qr_ready');
      } catch (err) {
        sessionState.lastError = 'Gagal merender QR: ' + err.message;
      }
    }

    if (connection === 'open') {
      const rawId = sock.user?.id || '';
      const waNumber = rawId.split(':')[0].split('@')[0] || null;
      sessionState.status = 'connected';
      sessionState.qrDataUrl = null;
      sessionState.waNumber = waNumber;
      sessionState.lastError = null;
      await updateTenantWaDb(id, 'connected', waNumber);
      console.log(`[WA] Tenant #${id} (${tenant.name}) terhubung: ${waNumber}`);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect =
        !sessionState.manualStop && statusCode !== DisconnectReason.loggedOut;

      sessionState.qrDataUrl = null;

      if (statusCode === DisconnectReason.loggedOut) {
        sessionState.status = 'disconnected';
        sessionState.waNumber = null;
        sessionState.lastError = 'Sesi WhatsApp logout dari perangkat.';
        sessions.delete(id);
        await updateTenantWaDb(id, 'disconnected', null);
        try {
          fs.rmSync(authDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
        console.log(`[WA] Tenant #${id} logout, auth session dibersihkan.`);
        return;
      }

      if (shouldReconnect) {
        sessionState.status = 'disconnected';
        sessionState.lastError = 'Koneksi terputus, mencoba sambung ulang...';
        sessions.delete(id);
        await updateTenantWaDb(id, 'disconnected');
        setTimeout(async () => {
          try {
            const latestTenant = await getTenantWithPlan(id);
            if (isTenantActive(latestTenant)) {
              await startTenantSession(id);
            }
          } catch (err) {
            console.warn(`[WA] Gagal reconnect tenant #${id}:`, err.message);
          }
        }, 4000);
      } else {
        sessionState.status = 'disconnected';
        sessions.delete(id);
        await updateTenantWaDb(id, 'disconnected');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;

    for (const msg of messages) {
      try {
        if (!msg.message || msg.key.fromMe) continue;
        const jid = msg.key.remoteJid || '';
        if (!jid || jid === 'status@broadcast' || jid.endsWith('@g.us')) continue;

        const customerName = msg.pushName || null;
        await upsertCustomer(id, jid, customerName, 'chat');
        const hasImage = Boolean(msg.message.imageMessage);
        const text = extractTextFromMessage(msg);

        if (hasImage) {
          const mime = msg.message.imageMessage.mimetype || 'image/jpeg';
          const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger });
          const proofPath = saveImageBuffer(buffer, 'proofs', mime, `t${id}`);
          await logMessage(
            id,
            jid,
            customerName,
            'in',
            text ? `[Bukti/Gambar] ${text}` : '[Bukti Pembayaran / Gambar]',
            'image'
          );

          const result = await handlePaymentProof(id, jid, proofPath);
          if (result.replyText) {
            await sock.sendMessage(jid, { text: result.replyText });
            await logMessage(id, jid, customerName, 'out', result.replyText, 'text');
          }
          if (result.adminNotifyText) {
            await notifyAdminOnWa(sock, id, result.adminNotifyText, buffer);
          }
          continue;
        }

        if (!text) continue;
        await logMessage(id, jid, customerName, 'in', text, 'text');

        const result = await handleIncomingMessage({
          tenantId: id,
          customerJid: jid,
          customerName,
          messageText: text,
        });

        if (result.replyText) {
          await sock.sendMessage(jid, { text: result.replyText });
          await logMessage(id, jid, customerName, 'out', result.replyText, 'text');
        }

        if (result.sendQris && result.qrisFile) {
          const qrisFullPath = path.join(config.UPLOADS_DIR, result.qrisFile);
          if (fs.existsSync(qrisFullPath)) {
            await sock.sendMessage(jid, {
              image: fs.readFileSync(qrisFullPath),
              caption: `QRIS Pembayaran untuk Order ${result.orderCode || ''}`.trim(),
            });
            await logMessage(id, jid, customerName, 'out', '[Gambar QRIS Pembayaran]', 'image');
          }
        }

        if (result.adminNotifyText) {
          await notifyAdminOnWa(sock, id, result.adminNotifyText);
        }
      } catch (err) {
        console.error(`[WA] Error memproses pesan tenant #${id}:`, err.message);
      }
    }
  });

  return getSessionStatus(id);
}

async function stopTenantSession(tenantId, logout = false) {
  const id = Number(tenantId);
  const s = sessions.get(id);
  const authDir = getTenantAuthDir(id);

  if (s) {
    s.manualStop = true;
    try {
      if (logout && s.sock) {
        await s.sock.logout();
      } else if (s.sock) {
        s.sock.end(new Error('Manual disconnect'));
      }
    } catch {
      // ignore close errors
    }
    sessions.delete(id);
  }

  if (logout) {
    try {
      fs.rmSync(authDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    await updateTenantWaDb(id, 'disconnected', null);
  } else {
    await updateTenantWaDb(id, 'disconnected');
  }

  return getSessionStatus(id);
}

async function sendManualMessage(tenantId, customerJid, text) {
  const id = Number(tenantId);
  const s = sessions.get(id);
  if (!s || s.status !== 'connected' || !s.sock) {
    throw new Error('WhatsApp toko belum terhubung.');
  }
  await s.sock.sendMessage(customerJid, { text: String(text) });
  await logMessage(id, customerJid, null, 'out', String(text), 'manual');
  return true;
}

async function pruneInactiveTenants() {
  for (const tenantId of [...sessions.keys()]) {
    try {
      const tenant = await getTenantWithPlan(tenantId);
      if (!isTenantActive(tenant)) {
        console.log(`[WA] Mematikan sesi tenant #${tenantId} karena nonaktif/kedaluwarsa.`);
        await stopTenantSession(tenantId, false);
      }
    } catch (err) {
      console.warn(`[WA] Watchdog gagal memeriksa tenant #${tenantId}:`, err.message);
    }
  }
}

async function restoreExistingSessions() {
  if (!fs.existsSync(config.AUTH_DIR)) return;
  const entries = fs.readdirSync(config.AUTH_DIR, { withFileTypes: true });
  let started = 0;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const m = entry.name.match(/^tenant_(\d+)$/);
    if (!m) continue;
    const tenantId = Number(m[1]);
    if (started >= config.MAX_ACTIVE_TENANTS) break;

    const credsFile = path.join(config.AUTH_DIR, entry.name, 'creds.json');
    if (!fs.existsSync(credsFile)) continue;

    try {
      const tenant = await getTenantWithPlan(tenantId);
      if (isTenantActive(tenant)) {
        await startTenantSession(tenantId);
        started += 1;
      } else {
        await updateTenantWaDb(tenantId, 'disconnected');
      }
    } catch (err) {
      console.warn(`[WA] Gagal memulihkan sesi tenant #${tenantId}:`, err.message);
    }
  }

  if (watchdogTimer) clearInterval(watchdogTimer);
  watchdogTimer = setInterval(pruneInactiveTenants, 5 * 60 * 1000);
}

async function shutdownAllSessions() {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
  const ids = [...sessions.keys()];
  for (const id of ids) {
    await stopTenantSession(id, false);
  }
}

module.exports = {
  startTenantSession,
  stopTenantSession,
  getSessionStatus,
  getActiveSessionCount,
  sendManualMessage,
  pruneInactiveTenants,
  restoreExistingSessions,
  shutdownAllSessions,
};
