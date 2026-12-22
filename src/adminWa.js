const fs = require('fs');
const path = require('path');
const pino = require('pino');
const QRCode = require('qrcode');
const config = require('./config');

const ADMIN_AUTH_DIR = path.join(config.AUTH_DIR, 'admin_owner');
let baileysModule = null;

const state = {
  sock: null,
  status: 'disconnected',
  qrDataUrl: null,
  waNumber: null,
  lastError: null,
  manualStop: false,
  updatedAt: null,
};

async function getBaileys() {
  if (!baileysModule) {
    baileysModule = await import('@whiskeysockets/baileys');
  }
  return baileysModule;
}

function getAdminWaStatus() {
  return {
    status: state.status,
    qrDataUrl: state.qrDataUrl || null,
    waNumber: state.waNumber || null,
    lastError: state.lastError || null,
    updatedAt: state.updatedAt || null,
  };
}

function formatWaJid(phone) {
  const digits = String(phone || '').replace(/[^\d]/g, '');
  if (!digits || digits.length < 8) return null;
  const intl = digits.startsWith('0') ? '62' + digits.slice(1) : digits;
  return `${intl}@s.whatsapp.net`;
}

async function startAdminWaSession() {
  if (state.status === 'connected' || state.status === 'connecting' || state.status === 'qr_ready') {
    return getAdminWaStatus();
  }

  const baileys = await getBaileys();
  const makeWASocket = baileys.default || baileys.makeWASocket;
  const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = baileys;

  fs.mkdirSync(ADMIN_AUTH_DIR, { recursive: true });
  const { state: authState, saveCreds } = await useMultiFileAuthState(ADMIN_AUTH_DIR);

  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
  } catch {
    version = undefined;
  }

  state.manualStop = false;
  state.status = 'connecting';
  state.qrDataUrl = null;
  state.lastError = null;
  state.updatedAt = new Date().toISOString();

  const logger = pino({ level: 'silent' });
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: authState,
    logger,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    printQRInTerminal: false,
    browser: ['Biject WA Owner', 'Chrome', '1.0.0'],
  });
  state.sock = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    state.updatedAt = new Date().toISOString();

    if (qr) {
      try {
        state.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 1 });
        state.status = 'qr_ready';
        state.lastError = null;
      } catch (err) {
        state.lastError = 'Gagal merender QR: ' + err.message;
      }
    }

    if (connection === 'open') {
      const rawId = sock.user?.id || '';
      state.waNumber = rawId.split(':')[0].split('@')[0] || null;
      state.status = 'connected';
      state.qrDataUrl = null;
      state.lastError = null;
      console.log(`[ADMIN WA] Terhubung sebagai pemilik platform: ${state.waNumber}`);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = !state.manualStop && statusCode !== DisconnectReason.loggedOut;
      state.qrDataUrl = null;
      state.sock = null;

      if (statusCode === DisconnectReason.loggedOut) {
        state.status = 'disconnected';
        state.waNumber = null;
        state.lastError = 'Sesi WhatsApp pemilik logout dari perangkat.';
        try { fs.rmSync(ADMIN_AUTH_DIR, { recursive: true, force: true }); } catch {}
        return;
      }

      state.status = 'disconnected';
      if (shouldReconnect) {
        state.lastError = 'Koneksi terputus, mencoba sambung ulang...';
        setTimeout(() => {
          startAdminWaSession().catch((err) => {
            console.warn('[ADMIN WA] Gagal reconnect:', err.message);
          });
        }, 4000);
      }
    }
  });

  return getAdminWaStatus();
}

async function stopAdminWaSession(logout = false) {
  state.manualStop = true;
  if (state.sock) {
    try {
      if (logout) await state.sock.logout();
      else state.sock.end(new Error('Manual disconnect'));
    } catch {
      // ignore
    }
    state.sock = null;
  }
  state.status = 'disconnected';
  state.qrDataUrl = null;
  state.updatedAt = new Date().toISOString();

  if (logout) {
    state.waNumber = null;
    try { fs.rmSync(ADMIN_AUTH_DIR, { recursive: true, force: true }); } catch {}
  }
  return getAdminWaStatus();
}

async function sendAdminWaMessage(phone, text) {
  if (!state.sock || state.status !== 'connected') {
    throw new Error('WhatsApp pemilik belum terhubung.');
  }
  const jid = formatWaJid(phone);
  if (!jid) {
    throw new Error('Nomor WhatsApp tujuan tidak valid.');
  }
  await state.sock.sendMessage(jid, { text: String(text) });
  return true;
}

async function restoreAdminWaSession() {
  const credsFile = path.join(ADMIN_AUTH_DIR, 'creds.json');
  if (fs.existsSync(credsFile)) {
    try {
      await startAdminWaSession();
    } catch (err) {
      console.warn('[ADMIN WA] Gagal memulihkan sesi pemilik:', err.message);
    }
  }
}

module.exports = {
  getAdminWaStatus,
  startAdminWaSession,
  stopAdminWaSession,
  sendAdminWaMessage,
  restoreAdminWaSession,
};
