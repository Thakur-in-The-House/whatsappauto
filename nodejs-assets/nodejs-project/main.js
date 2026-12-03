try {
  require('node:dns').setDefaultResultOrder('ipv4first');
} catch {}
try {
  if (!globalThis.crypto) {
    globalThis.crypto = require('node:crypto').webcrypto;
  }
} catch {}
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { MobileStore } = require('./store');
const { processMobileMessage } = require('./flow-engine');
const { appendRowLite } = require('./sheets-lite');
const { MobileLicenseGuard } = require('./license-guard');

let defaultDataDir = path.join(__dirname, 'data');
let rnBridge = null;
try {
  rnBridge = require('rn-bridge');
  if (rnBridge && rnBridge.app && typeof rnBridge.app.datadir === 'function') {
    defaultDataDir = path.join(rnBridge.app.datadir(), 'wabot-data');
  }
} catch {
  // Running outside nodejs-mobile (e.g. local Node test)
}

process.on('uncaughtException', (err) => {
  try {
    rnBridge?.channel?.send(JSON.stringify({ type: 'error', error: err.message }));
  } catch {}
});

const DATA_DIR = process.env.WABOT_DATA_DIR || defaultDataDir;
const store = new MobileStore(DATA_DIR);

if (!store.state.deviceId) {
  store.state.deviceId = `android-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
  store.save();
}

const ADMIN_URL = process.env.SUPER_ADMIN_URL || store.state.settings?.adminUrl || '';
const DEVICE_ID = process.env.MOBILE_DEVICE_ID || store.state.deviceId;

let sock = null;
let waStatus = 'disconnected';
let qrCodeDataUrl = null;
let pairingCode = null;
let connectedWaNumber = null;
let lockReason = null;
let lastWaError = null;
const jidQueues = new Map();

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
    const keys = columnMapping && columnMapping.length > 0
      ? columnMapping
      : ['auto:timestamp', 'auto:wa_number', ...Object.keys(submission.collected || {})];
    const rowValues = keys.map((field) => {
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

async function startWhatsApp({ pairingPhone = null, force = false } = {}) {
  const check = guard.verifyOffline();
  if (!check.valid) {
    lockReason = check.reason;
    return { ok: false, error: check.reason };
  }
  lockReason = null;

  if (waStatus === 'connected' && !force) {
    return { ok: true, waStatus, connectedWaNumber };
  }

  // Always reset a stuck/previous connecting or QR attempt when user clicks Connect
  if (sock) {
    await stopWhatsApp();
  }

  waStatus = 'connecting';
  pairingCode = null;
  qrCodeDataUrl = null;
  lastWaError = null;

  try {
    const QRCode = require('qrcode');
    const baileys = await import('@whiskeysockets/baileys');
    const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
    const {
      useMultiFileAuthState,
      DisconnectReason,
      Browsers,
      fetchLatestBaileysVersion
    } = baileys;

    const authDir = path.join(DATA_DIR, 'auth_baileys');
    fs.mkdirSync(authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(authDir);

    let version;
    try {
      const vRes = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('version timeout')), 5000))
      ]);
      version = vRes?.version;
    } catch {}

    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      shouldSyncHistoryMessage: () => false
    });

    sock.ev.on('creds.update', saveCreds);

    let pairingRequested = false;
    let wasConnectedBefore = Boolean(state.creds?.registered);

    sock.ev.on('connection.update', async (update) => {
      try {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          if (pairingPhone && !state.creds.registered && !pairingRequested) {
            pairingRequested = true;
            try {
              const clean = String(pairingPhone).replace(/\D/g, '');
              const code = await sock.requestPairingCode(clean);
              pairingCode = code;
              waStatus = 'pairing';
            } catch (err) {
              lastWaError = err?.message || 'Failed to get pairing code';
              store.logError('pairing', lastWaError);
            }
          } else if (!pairingPhone) {
            waStatus = 'qr';
            qrCodeDataUrl = await QRCode.toDataURL(qr);
          }
        }

        if (connection === 'close') {
          const code = lastDisconnect?.error?.output?.statusCode;
          const errMsg = lastDisconnect?.error?.message || `Disconnected (code ${code || 'unknown'})`;
          waStatus = 'disconnected';
          qrCodeDataUrl = null;

          if (code === DisconnectReason.restartRequired || (wasConnectedBefore && code !== DisconnectReason.loggedOut)) {
            if (guard.verifyOffline().valid) {
              setTimeout(() => startWhatsApp(), 2500);
            }
          } else if (code !== DisconnectReason.loggedOut) {
            lastWaError = errMsg;
            store.logError('wa_close', errMsg);
          }
        } else if (connection === 'open') {
          wasConnectedBefore = true;
          connectedWaNumber = sock.user?.id?.split(':')[0] || null;
          const numCheck = guard.verifyOffline(connectedWaNumber);
          if (!numCheck.valid) {
            lockReason = numCheck.reason;
            store.logError('license', numCheck.reason);
            await stopWhatsApp();
            return;
          }
          waStatus = 'connected';
          lastWaError = null;
          qrCodeDataUrl = null;
          pairingCode = null;
        }
      } catch (err) {
        lastWaError = err?.message || 'Connection update error';
        store.logError('wa_update', lastWaError);
      }
    });

    sock.ev.on('messages.upsert', async (m) => {
      const messages = m.messages || [];
      for (const msg of messages) {
        if (!msg || !msg.message || msg.key.fromMe) continue;
        if (!guard.verifyOffline(connectedWaNumber).valid) continue;

        const jid = msg.key.remoteJid || '';
        if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') continue;

        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.buttonsResponseMessage?.selectedDisplayText ||
          msg.message.listResponseMessage?.title ||
          '';
        if (!text) continue;

        const phone = jid.replace('@s.whatsapp.net', '').replace('@lid', '');
        const prev = jidQueues.get(jid) || Promise.resolve();
        const next = prev
          .then(async () => {
            const result = await processMobileMessage(store, phone, text, syncSubmissionToSheet);
            for (const reply of result.replies || []) {
              await new Promise((r) => setTimeout(r, Number(store.state.settings.replyDelayMs || 800)));
              if (sock) await sock.sendMessage(jid, { text: reply });
            }
          })
          .catch((err) => store.logError('message', err.message));
        jidQueues.set(jid, next);
      }
    });

    // Wait briefly (up to 8s) so QR / Pairing Code / error is ready for the UI immediately
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (qrCodeDataUrl || pairingCode || lastWaError || waStatus === 'connected') break;
      await new Promise((r) => setTimeout(r, 300));
    }

    if (lastWaError && !qrCodeDataUrl && !pairingCode && waStatus !== 'connected') {
      return { ok: false, error: lastWaError, waStatus };
    }
    return { ok: true, waStatus, qrCodeDataUrl, pairingCode };
  } catch (err) {
    waStatus = 'disconnected';
    lastWaError = err?.message || 'Failed to start WhatsApp engine';
    store.logError('wa_start', lastWaError);
    return { ok: false, error: lastWaError };
  }
}

async function stopWhatsApp() {
  if (sock) {
    try { sock.end(); } catch {}
    sock = null;
  }
  waStatus = 'disconnected';
  qrCodeDataUrl = null;
  pairingCode = null;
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

const server = http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];
    const body = req.method === 'POST' || req.method === 'PUT' ? await readJsonBody(req) : {};

  if (url === '/status') {
    const lic = guard.verifyOffline();
    const savedUrl = store.state.settings?.adminUrl;
    const exposedAdminUrl =
      savedUrl && savedUrl !== 'https://admin.yourdomain.com' ? savedUrl : '';
    return sendJson(res, 200, {
      deviceId: DEVICE_ID,
      waStatus,
      qrCodeDataUrl,
      pairingCode,
      connectedWaNumber,
      lastWaError,
      licenseValid: lic.valid,
      lockReason: lic.valid ? null : (lockReason || lic.reason),
      customer: store.state.license.customer,
      adminUrl: exposedAdminUrl,
      submissionsCount: store.state.submissions.length,
      activeSessions: Object.keys(store.state.sessions).length
    });
  }

  if (url === '/activate-token' && req.method === 'POST') {
    if (body.adminUrl) {
      guard.setAdminUrl(body.adminUrl);
      store.state.settings = { ...store.state.settings, adminUrl: guard.adminUrl };
    }
    guard.setCredentials(body.token, body.publicKey);
    store.state.license = {
      token: body.token,
      publicKey: body.publicKey,
      customer: body.customer
    };
    store.save();
    lockReason = null;
    return sendJson(res, 200, { ok: true, customer: body.customer });
  }

  if (url === '/activate' && req.method === 'POST') {
    try {
      if (body.adminUrl) {
        guard.setAdminUrl(body.adminUrl);
        store.state.settings = { ...store.state.settings, adminUrl: guard.adminUrl };
      }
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

  if (url === '/whatsapp/pairing-code' && req.method === 'POST') {
    return sendJson(res, 200, await startWhatsApp({ pairingPhone: body.phoneNumber }));
  }

  if (url === '/whatsapp/stop' && req.method === 'POST') {
    await stopWhatsApp();
    return sendJson(res, 200, { ok: true });
  }

  if (url === '/whatsapp/logout' && req.method === 'POST') {
    await stopWhatsApp();
    fs.rmSync(path.join(DATA_DIR, 'auth_baileys'), { recursive: true, force: true });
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

  if (url === '/test' && req.method === 'POST') {
    const phone = body.phoneNumber || 'test-user';
    const result = await processMobileMessage(store, phone, body.text || '', syncSubmissionToSheet);
    return sendJson(res, 200, result);
  }

  if (url === '/test/reset' && req.method === 'POST') {
    store.state.sessions = {};
    store.save();
    return sendJson(res, 200, { ok: true });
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
  } catch (err) {
    lastWaError = err?.message || 'Internal engine error';
    store.logError('http', lastWaError);
    sendJson(res, 500, { ok: false, error: lastWaError });
  }
});

if (require.main === module) {
  const PORT = Number(process.env.MOBILE_ENGINE_PORT || 4567);
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`WABot Mobile Engine running on http://127.0.0.1:${PORT}`);
    try {
      rnBridge?.channel?.send(JSON.stringify({ type: 'ready', port: PORT }));
    } catch {}
    guard.startHeartbeat(() => ({
      whatsappStatus: waStatus,
      leadsToday: store.state.submissions.length,
      activeSessions: Object.keys(store.state.sessions).length,
      recentErrors: store.state.errors
    }));
  });
}

module.exports = { store, guard, server, syncSubmissionToSheet };
