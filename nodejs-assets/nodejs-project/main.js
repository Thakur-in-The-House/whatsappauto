try {
  const dns = require('node:dns');
  dns.setDefaultResultOrder('ipv4first');
  const currentServers = dns.getServers ? dns.getServers() : [];
  if (!currentServers.length || currentServers.every((s) => s.startsWith('127.') || s === '::1')) {
    dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);
  }
  const origLookup = dns.lookup.bind(dns);
  dns.lookup = (hostname, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    origLookup(hostname, opts, (err, address, family) => {
      if (!err) return cb(null, address, family);
      dns.resolve4(hostname, (rErr, addresses) => {
        if (rErr || !addresses || !addresses.length) return cb(err);
        if (opts && opts.all) {
          return cb(null, addresses.map((a) => ({ address: a, family: 4 })));
        }
        return cb(null, addresses[0], 4);
      });
    });
  };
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
const { appendRowLite, extractSpreadsheetId } = require('./sheets-lite');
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
const MEDIA_DIR = path.join(DATA_DIR, 'media');
fs.mkdirSync(MEDIA_DIR, { recursive: true });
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
let lastSheetError = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let userLoggedOut = false;
let connectingStartedAt = 0;
const jidQueues = new Map();

function hasRegisteredSession() {
  const credsPath = path.join(DATA_DIR, 'auth_baileys', 'creds.json');
  if (!fs.existsSync(credsPath)) return false;
  try {
    const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    return Boolean(creds?.registered);
  } catch {
    return false;
  }
}

function scheduleReconnect() {
  if (reconnectTimer || userLoggedOut) return;
  if (!guard.verifyOffline().valid || !hasRegisteredSession()) return;
  const delay = Math.min(3000 * Math.pow(2, reconnectAttempt), 30000);
  reconnectAttempt = Math.min(reconnectAttempt + 1, 4);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!userLoggedOut && waStatus === 'disconnected') {
      startWhatsApp({ isReconnect: true });
    }
  }, delay);
}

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
      userLoggedOut = true;
      await stopWhatsApp();
      fs.rmSync(path.join(DATA_DIR, 'auth_baileys'), { recursive: true, force: true });
    }
  }
});

if (store.state.license.token) {
  guard.setCredentials(store.state.license.token, store.state.license.publicKey);
}

async function syncSubmissionToSheet(submission) {
  const { credentials, spreadsheetId, sheetName, columnMapping } = store.state.sheets || {};
  const cleanId = extractSpreadsheetId(spreadsheetId);
  if (!credentials || !cleanId) {
    lastSheetError = 'Google Sheets not configured (missing Spreadsheet ID or Service Account JSON).';
    submission.sheetError = lastSheetError;
    store.save();
    return false;
  }
  try {
    const collectedKeys = Object.keys(submission.collected || {});
    const keys =
      columnMapping && columnMapping.length > 0 && collectedKeys.every((k) => columnMapping.includes(k))
        ? columnMapping
        : ['auto:timestamp', 'auto:wa_number', ...collectedKeys];
    const rowValues = keys.map((field) => {
      if (field === 'auto:timestamp') return submission.completedAt;
      if (field === 'auto:wa_number') return submission.phoneNumber;
      return submission.collected[field] ?? '';
    });
    await appendRowLite({ credentials, spreadsheetId: cleanId, sheetName: sheetName || 'Sheet1', rowValues });
    submission.sheetSynced = true;
    submission.sheetError = null;
    lastSheetError = null;
    store.save();
    return true;
  } catch (err) {
    lastSheetError = err.message;
    submission.sheetError = err.message;
    store.logError('sheets', err.message);
    store.save();
    return false;
  }
}

async function syncPendingSubmissions() {
  const pending = (store.state.submissions || []).filter((s) => !s.sheetSynced);
  let synced = 0;
  for (const sub of pending) {
    if (await syncSubmissionToSheet(sub)) synced++;
  }
  return { totalPending: pending.length, synced, lastSheetError };
}

async function extractInboundInput(msg, baileys) {
  const m = msg.message?.ephemeralMessage?.message || msg.message?.viewOnceMessage?.message || msg.message;
  if (!m) return null;

  const loc = m.locationMessage || m.liveLocationMessage;
  if (loc && typeof loc.degreesLatitude === 'number' && typeof loc.degreesLongitude === 'number') {
    return {
      type: 'location',
      latitude: loc.degreesLatitude,
      longitude: loc.degreesLongitude,
      text: `${loc.degreesLatitude}, ${loc.degreesLongitude}`
    };
  }

  const doc = m.documentWithCaptionMessage?.message?.documentMessage || m.documentMessage;
  const img = m.imageMessage;
  const vid = m.videoMessage;
  const mediaObj = doc || img || vid;

  if (mediaObj) {
    const mediaType = doc ? (doc.mimetype?.includes('pdf') ? 'pdf' : 'file') : img ? 'image' : 'video';
    const ext = doc?.fileName
      ? path.extname(doc.fileName)
      : img
      ? '.jpg'
      : vid
      ? '.mp4'
      : '.bin';
    const safeName = `${Date.now()}_${mediaType}${ext || ''}`;
    const filePath = path.join(MEDIA_DIR, safeName);
    try {
      const buf = await baileys.downloadMediaMessage(msg, 'buffer', {});
      fs.writeFileSync(filePath, buf);
    } catch (err) {
      store.logError('media_download', err.message);
    }
    return {
      type: 'media',
      mediaType,
      fileName: doc?.fileName || safeName,
      filePath,
      text: mediaObj.caption || ''
    };
  }

  const text =
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    '';
  return text ? text : null;
}

async function sendBotReply(jid, reply) {
  if (!sock) return;
  if (typeof reply === 'string') {
    if (reply.trim()) await sock.sendMessage(jid, { text: reply });
    return;
  }
  if (!reply || typeof reply !== 'object') return;

  const caption = reply.text || '';
  if (reply.mediaType === 'location' && reply.latitude && reply.longitude) {
    await sock.sendMessage(jid, {
      location: {
        degreesLatitude: Number(reply.latitude),
        degreesLongitude: Number(reply.longitude),
        name: reply.locationName || 'Location',
        address: caption
      }
    });
    if (caption) await sock.sendMessage(jid, { text: caption });
    return;
  }
  if (reply.mediaType === 'image' && reply.mediaUrl) {
    await sock.sendMessage(jid, { image: { url: reply.mediaUrl }, caption });
    return;
  }
  if (reply.mediaType === 'video' && reply.mediaUrl) {
    await sock.sendMessage(jid, { video: { url: reply.mediaUrl }, caption });
    return;
  }
  if (reply.mediaType === 'pdf' && reply.mediaUrl) {
    await sock.sendMessage(jid, {
      document: { url: reply.mediaUrl },
      mimetype: 'application/pdf',
      fileName: 'document.pdf',
      caption
    });
    return;
  }
  if (caption) await sock.sendMessage(jid, { text: caption });
}

async function startWhatsApp({ pairingPhone = null, force = false, isReconnect = false } = {}) {
  const check = guard.verifyOffline();
  if (!check.valid) {
    lockReason = check.reason;
    return { ok: false, error: check.reason };
  }
  lockReason = null;
  userLoggedOut = false;

  if (waStatus === 'connected' && !force) {
    return { ok: true, waStatus, connectedWaNumber };
  }
  if (isReconnect && waStatus === 'connecting' && Date.now() - connectingStartedAt < 25000) {
    return { ok: true, waStatus };
  }

  if (sock) {
    await stopWhatsApp();
  }

  waStatus = 'connecting';
  connectingStartedAt = Date.now();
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
      keepAliveIntervalMs: 25000,
      connectTimeoutMs: 60000,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      shouldSyncHistoryMessage: () => false
    });

    sock.ev.on('creds.update', saveCreds);

    let pairingRequested = false;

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
          sock = null;

          if (code === DisconnectReason.loggedOut) {
            userLoggedOut = true;
            lastWaError = 'WhatsApp logged out. Please link again.';
          } else if (code === DisconnectReason.restartRequired || hasRegisteredSession()) {
            lastWaError = `Reconnecting... (${errMsg})`;
            scheduleReconnect();
          } else {
            lastWaError = errMsg;
            store.logError('wa_close', errMsg);
          }
        } else if (connection === 'open') {
          reconnectAttempt = 0;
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
          syncPendingSubmissions();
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

        const input = await extractInboundInput(msg, baileys);
        if (!input) continue;

        const phone = jid.replace('@s.whatsapp.net', '').replace('@lid', '');
        const prev = jidQueues.get(jid) || Promise.resolve();
        const next = prev
          .then(async () => {
            const result = await processMobileMessage(store, phone, input, syncSubmissionToSheet);
            for (const reply of result.replies || []) {
              await new Promise((r) => setTimeout(r, Number(store.state.settings.replyDelayMs || 800)));
              await sendBotReply(jid, reply);
            }
          })
          .catch((err) => store.logError('message', err.message));
        jidQueues.set(jid, next);
      }
    });

    if (!isReconnect) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (qrCodeDataUrl || pairingCode || lastWaError || waStatus === 'connected') break;
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    if (lastWaError && !qrCodeDataUrl && !pairingCode && waStatus !== 'connected') {
      return { ok: false, error: lastWaError, waStatus };
    }
    return { ok: true, waStatus, qrCodeDataUrl, pairingCode };
  } catch (err) {
    waStatus = 'disconnected';
    lastWaError = err?.message || 'Failed to start WhatsApp engine';
    store.logError('wa_start', lastWaError);
    if (hasRegisteredSession() && !userLoggedOut) scheduleReconnect();
    return { ok: false, error: lastWaError };
  }
}

async function stopWhatsApp() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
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
        lastSheetError,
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

    if (url === '/whatsapp/reconnect' && req.method === 'POST') {
      if (userLoggedOut || !hasRegisteredSession()) {
        return sendJson(res, 200, { ok: false, waStatus });
      }
      const wsClosed = sock && sock.ws && sock.ws.isOpen === false;
      if (waStatus !== 'connected' || wsClosed) {
        reconnectAttempt = 0;
        return sendJson(res, 200, await startWhatsApp({ force: true, isReconnect: true }));
      }
      return sendJson(res, 200, { ok: true, waStatus });
    }

    if (url === '/whatsapp/pairing-code' && req.method === 'POST') {
      return sendJson(res, 200, await startWhatsApp({ pairingPhone: body.phoneNumber }));
    }

    if (url === '/whatsapp/stop' && req.method === 'POST') {
      userLoggedOut = true;
      await stopWhatsApp();
      return sendJson(res, 200, { ok: true });
    }

    if (url === '/whatsapp/logout' && req.method === 'POST') {
      userLoggedOut = true;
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

    if (url === '/sheets' && req.method === 'GET') {
      const sh = store.state.sheets || {};
      return sendJson(res, 200, {
        spreadsheetId: sh.spreadsheetId || '',
        sheetName: sh.sheetName || 'Sheet1',
        hasCredentials: Boolean(sh.credentials?.client_email),
        clientEmail: sh.credentials?.client_email || '',
        lastSheetError
      });
    }

    if (url === '/cloud' && req.method === 'GET') {
      const c = store.state.cloud || {};
      return sendJson(res, 200, {
        enabled: Boolean(c.enabled),
        relayUrl: c.relayUrl || 'https://wabot-cloud-relay.pstech.workers.dev',
        phoneNumberId: c.phoneNumberId || '',
        hasAccessToken: Boolean(c.accessToken)
      });
    }

    if (url === '/cloud' && req.method === 'PUT') {
      const prev = store.state.cloud || {};
      store.state.cloud = {
        ...prev,
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : prev.enabled,
        relayUrl: body.relayUrl || prev.relayUrl || 'https://wabot-cloud-relay.pstech.workers.dev',
        phoneNumberId: body.phoneNumberId !== undefined ? String(body.phoneNumberId).trim() : prev.phoneNumberId,
        accessToken: body.accessToken ? String(body.accessToken).trim() : prev.accessToken
      };
      store.save();
      return sendJson(res, 200, { ok: true, phoneNumberId: store.state.cloud.phoneNumberId });
    }

    if (url === '/cloud/sync-payload' && req.method === 'GET') {
      return sendJson(res, 200, {
        customerId: store.state.license?.customer?.customerId || '',
        flow: store.state.flow,
        sheets: store.state.sheets,
        settings: store.state.settings,
        cloud: store.state.cloud || {}
      });
    }

    if (url === '/sheets' && req.method === 'PUT') {
      const cleanId = extractSpreadsheetId(body.spreadsheetId);
      store.state.sheets = {
        ...store.state.sheets,
        ...body,
        spreadsheetId: cleanId
      };
      lastSheetError = null;
      store.save();
      return sendJson(res, 200, { ok: true, spreadsheetId: cleanId });
    }

    if (url === '/sheets/sync' && req.method === 'POST') {
      return sendJson(res, 200, await syncPendingSubmissions());
    }

    if (url === '/sheets/test' && req.method === 'POST') {
      const { credentials, spreadsheetId, sheetName } = store.state.sheets || {};
      const cleanId = extractSpreadsheetId(spreadsheetId);
      if (!credentials || !cleanId) {
        return sendJson(res, 400, { ok: false, error: 'Save Spreadsheet ID & Service Account JSON first.' });
      }
      try {
        await appendRowLite({
          credentials,
          spreadsheetId: cleanId,
          sheetName: sheetName || 'Sheet1',
          rowValues: [new Date().toISOString(), 'TEST', 'WABot Pro Sheets Connection OK']
        });
        lastSheetError = null;
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        lastSheetError = err.message;
        return sendJson(res, 400, { ok: false, error: err.message });
      }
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
      cloudPhoneNumberId: store.state.cloud?.phoneNumberId || null,
      leadsToday: store.state.submissions.length,
      activeSessions: Object.keys(store.state.sessions).length,
      recentErrors: store.state.errors
    }));
    // Auto-connect WhatsApp on startup if already linked
    if (guard.verifyOffline().valid && hasRegisteredSession()) {
      startWhatsApp({ isReconnect: true });
    }
    // 15-second watchdog: recover from disconnected OR stuck-connecting states
    setInterval(() => {
      if (userLoggedOut || !guard.verifyOffline().valid || !hasRegisteredSession()) return;
      const stuckConnecting = waStatus === 'connecting' && Date.now() - connectingStartedAt > 25000;
      const wsClosed = waStatus === 'connected' && sock?.ws && sock.ws.isOpen === false;
      if (waStatus === 'disconnected' || stuckConnecting || wsClosed) {
        startWhatsApp({ force: stuckConnecting || wsClosed, isReconnect: true });
      }
    }, 15000);
  });
}

module.exports = { store, guard, server, syncSubmissionToSheet };
