const crypto = require('node:crypto');

class MobileLicenseGuard {
  constructor({ adminUrl, publicKeyPem, deviceId, appVersion = '2.0.0', engineVersion = '2.0.0', onSuspend, onCommand }) {
    this.adminUrl = adminUrl.replace(/\/$/, '');
    this.publicKeyPem = publicKeyPem;
    this.deviceId = deviceId;
    this.appVersion = appVersion;
    this.engineVersion = engineVersion;
    this.onSuspend = onSuspend || (() => {});
    this.onCommand = onCommand || (() => {});
    this.token = null;
    this.timer = null;
  }

  setAdminUrl(adminUrl) {
    if (adminUrl) {
      this.adminUrl = String(adminUrl).trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\/+$/, '');
      if (this.adminUrl && !/^https?:\/\//i.test(this.adminUrl)) {
        this.adminUrl = `https://${this.adminUrl}`;
      }
    }
  }

  setCredentials(token, publicKeyPem) {
    this.token = token;
    if (publicKeyPem) this.publicKeyPem = publicKeyPem;
  }

  verifyOffline(connectedWhatsAppNumber = null) {
    if (!this.token || !this.publicKeyPem) {
      return { valid: false, reason: 'App not activated. Enter Customer ID, License Key & WhatsApp Number.' };
    }
    const parts = this.token.split('.');
    if (parts.length !== 3) return { valid: false, reason: 'Invalid license token.' };

    try {
      const [h, p, s] = parts;
      const ok = crypto.verify(null, Buffer.from(`${h}.${p}`), this.publicKeyPem, Buffer.from(s, 'base64url'));
      if (!ok) return { valid: false, reason: 'Invalid license signature.' };

      const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
      const nowSec = Math.floor(Date.now() / 1000);

      if (payload.status !== 'active') return { valid: false, reason: payload.suspendReason || 'Suspended by Admin.' };
      if (payload.exp && nowSec > payload.exp) return { valid: false, reason: 'Offline license expired. Connect to internet.' };
      if (payload.planExpiresAt && Date.now() > Date.parse(payload.planExpiresAt)) {
        return { valid: false, reason: 'Subscription expired. Please renew payment.' };
      }
      if (payload.deviceId && payload.deviceId !== this.deviceId) {
        return { valid: false, reason: 'License bound to a different phone.' };
      }
      if (connectedWhatsAppNumber) {
        const clean = String(connectedWhatsAppNumber).replace(/\D/g, '');
        if (clean !== payload.whatsappNumber) {
          return { valid: false, reason: `WhatsApp mismatch. License bound to +${payload.whatsappNumber}.` };
        }
      }
      return { valid: true, payload };
    } catch (err) {
      return { valid: false, reason: err.message };
    }
  }

  async register({ customerId, licenseKey, whatsappNumber }) {
    const res = await fetch(`${this.adminUrl}/api/device/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerId,
        licenseKey,
        whatsappNumber,
        deviceId: this.deviceId,
        appVersion: this.appVersion,
        engineVersion: this.engineVersion
      })
    });
    const raw = await res.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error(`Server returned non-JSON (${res.status}). Check your Super Admin URL.`);
    }
    if (!res.ok) throw new Error(data.error || 'Activation failed');
    this.setCredentials(data.token, data.publicKey);
    return data;
  }

  async sendHeartbeat(statsProvider) {
    const check = this.verifyOffline();
    if (!check.valid || !check.payload?.customerId) return;
    try {
      const res = await fetch(`${this.adminUrl}/api/device/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerId: check.payload.customerId,
          deviceId: this.deviceId,
          appVersion: this.appVersion,
          engineVersion: this.engineVersion,
          ...(statsProvider ? statsProvider() : {})
        })
      });
      const data = await res.json();
      if (data.status && data.status !== 'active') {
        this.token = null;
        this.onSuspend(data.reason || 'Suspended by Admin.');
        return;
      }
      if (data.token) this.token = data.token;
      if (data.pendingCommand) await this.onCommand(data.pendingCommand);
    } catch {
      // Offline — continue running on cached 7-day JWT
    }
  }

  startHeartbeat(statsProvider, intervalMs = 6 * 60 * 60 * 1000) {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.sendHeartbeat(statsProvider), intervalMs);
  }
}

module.exports = { MobileLicenseGuard };
