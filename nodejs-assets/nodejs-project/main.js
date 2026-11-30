const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { MobileStore } = require('./store');
const { processMobileMessage } = require('./flow-engine');
const { appendRowLite } = require('./sheets-lite');
const { MobileLicenseGuard } = require('./license-guard');

const DATA_DIR = process.env.WABOT_DATA_DIR || path.join(__dirname, 'data');
const ADMIN_URL = process.env.SUPER_ADMIN_URL || 'http://127.0.0.1:4000';
const DEVICE_ID = process.env.MOBILE_DEVICE_ID || 'android-device-001';

const store = new MobileStore(DATA_DIR);
let sock = null;
let waStatus = 'disconnected';
let qrCodeDataUrl = null;
let connectedWaNumber = null;
let lockReason = null;

const guard = new MobileLicenseGuard({
  adminUrl: ADMIN_URL,
  publicKeyPem: store.state.license.publicKey,
  deviceId: DEVICE_ID,
  onSuspend: async (reason) => {
    lockReason = reason;
    store.state.license.token = null;
    store.save();
    await stopWhatsApp();
  },
  onCommand: async (cmd) => {
    if (cmd === 'restart_engine') {
      await stopWhatsApp();
      await startWhatsApp();
    } else if (cmd === 'clear_wa_session') {
      await stopWhatsApp();
      fs.rmSync(path.join(DATA_DIR, 'auth_baileys'), { recursive: true, force: true });
    }
  }
});

if (store.state.license.token) {
  guard.setCredentials(store.state.license.token, store.state.license.publicKey);
}

async function syncSubmissionToSheet(submission) {
  const { credentials, spreadsheetId, sheetName, columnMapping } = store.state.sheets;
  if (!credentials || !spreadsheetId) return;
  try {
    const rowValues = (columnMapping || []).map((field) => {
      if (field === 'auto:timestamp') return submission.completedAt;
      if (field === 'auto:wa_number') return submission.phoneNumber;
      return submission.collected[field] ?? '';
    });
    await appendRowLite({ credentials, spreadsheetId, sheetName, rowValues });
    submission.sheetSynced = true;
    store.save();
  } catch (err) {
    store.logError('sheets', err.message);
  }
}

async function startWhatsApp() {
  const check = guard.verifyOffline();
  if (!check.valid) {
    lockReason = check.reason;
    return { ok: false, error: check.reason };
  }
  lockReason = null;
  if (waStatus === 'connected' || waStatus === 'connecting') return { ok: true, waStatus };

  waStatus = 'connecting';
  const QRCode = require('qrcode');
  const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');

  const authDir = path.join(DATA_DIR, 'auth_baileys');
  fs.mkdirSync(authDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(authDir);

  // Ultra-lightweight Baileys configuration for mobile RAM (~30-40 MB)
  sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    shouldSyncHistoryMessage: () => false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      waStatus = 'qr';
      qrCodeDataUrl = await QRCode.toDataURL(qr);
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      waStatus = 'disconnected';
      qrCodeDataUrl = null;
      if (code !== DisconnectReason.loggedOut && guard.verifyOffline().valid) {
        setTimeout(() => startWhatsApp(), 3000);
      }
    } else if (connection === 'open') {
      connectedWaNumber = sock.user?.id?.split(':')[0] || null;
      const numCheck = guard.verifyOffline(connectedWaNumber);
      if (!numCheck.valid) {
        lockReason = numCheck.reason;
        store.logError('license', numCheck.reason);
        await stopWhatsApp();
        return;
      }
      waStatus = 'connected';
      qrCodeDataUrl = null;
    }
  });

  sock.ev.on('messages.upsert', async (m) => {
    const msg = m.messages?.[0];
    if (!msg || !msg.message || msg.key.fromMe) return;
    if (!guard.verifyOffline(connectedWaNumber).valid) return;

    const jid = msg.key.remoteJid || '';
    if (jid.endsWith('@g.us') || jid === 'status@broadcast') return;

    const text =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      '';
    if (!text) return;

    const phone = jid.replace('@s.whatsapp.net', '');
    const result = await processMobileMessage(store, phone, text, syncSubmissionToSheet);

    for (const reply of result.replies) {
      await new Promise((r) => setTimeout(r, Number(store.state.settings.replyDelayMs || 800)));
      await sock.sendMessage(jid, { text: reply });
    }
  });

  return { ok: true, waStatus };
}

async function stopWhatsApp() {
  if (sock) {
    try { sock.end(); } catch {}
    sock = null;
  }
  waStatus = 'disconnected';
  qrCodeDataUrl = null;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// Lightweight local HTTP bridge (zero Express overhead)
const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  const body = req.method === 'POST' || req.method === 'PUT' ? await readJsonBody(req) : {};

  if (url === '/status') {
    const lic = guard.verifyOffline();
    return sendJson(res, 200, {
      waStatus,
      qrCodeDataUrl,
      connectedWaNumber,
      licenseValid: lic.valid,
      lockReason: lic.valid ? null : (lockReason || lic.reason),
      customer: store.state.license.customer,
      submissionsCount: store.state.submissions.length,
      activeSessions: Object.keys(store.state.sessions).length
    });
  }

  if (url === '/activate' && req.method === 'POST') {
    try {
      const data = await guard.register(body);
      store.state.license = { token: data.token, publicKey: data.publicKey, customer: data.customer };
      store.save();
      lockReason = null;
      return sendJson(res, 200, { ok: true, customer: data.customer });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (url === '/whatsapp/start' && req.method === 'POST') {
    return sendJson(res, 200, await startWhatsApp());
  }

  if (url === '/whatsapp/stop' && req.method === 'POST') {
    await stopWhatsApp();
    return sendJson(res, 200, { ok: true });
  }

  if (url === '/flow' && req.method === 'GET') {
    return sendJson(res, 200, store.state.flow);
  }

  if (url === '/flow' && req.method === 'PUT') {
    store.state.flow = { ...store.state.flow, ...body };
    store.save();
    return sendJson(res, 200, store.state.flow);
  }

  if (url === '/sheets' && req.method === 'PUT') {
    store.state.sheets = { ...store.state.sheets, ...body };
    store.save();
    return sendJson(res, 200, { ok: true });
  }

  if (url === '/submissions' && req.method === 'GET') {
    return sendJson(res, 200, store.state.submissions.slice().reverse());
  }

  sendJson(res, 404, { error: 'Not found' });
});

if (require.main === module) {
  const PORT = Number(process.env.MOBILE_ENGINE_PORT || 4567);
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`WABot Mobile Engine running on http://127.0.0.1:${PORT}`);
    guard.startHeartbeat(() => ({
      whatsappStatus: waStatus,
      leadsToday: store.state.submissions.length,
      activeSessions: Object.keys(store.state.sessions).length,
      recentErrors: store.state.errors
    }));
  });
}

module.exports = { store, guard, server, syncSubmissionToSheet };
