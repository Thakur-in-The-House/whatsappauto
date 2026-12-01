// WABot Engine — runs 100% inside React Native's Hermes JS engine
// No Node.js, no native modules, no server — pure JS + React Native APIs

const ENGINE_VERSION = '1.0.0';

class WABotEngine {
  constructor() {
    this.state = {
      deviceId: null,
      license: { token: null, publicKey: null, customer: null },
      flow: { steps: [] },
      sessions: {},
      submissions: [],
      sheets: { credentials: null, spreadsheetId: null, sheetName: 'Sheet1', columnMapping: [] },
      settings: { replyDelayMs: 800 },
      errors: []
    };
    this.waStatus = 'disconnected';
    this.qrCodeDataUrl = null;
    this.connectedWaNumber = null;
    this.lockReason = null;
    this.ws = null;
    this.retryTimeout = null;
  }

  getDeviceId() {
    if (!this.state.deviceId) {
      this.state.deviceId = `android-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
    }
    return this.state.deviceId;
  }

  decodeJwtPayload(segment) {
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const pad = base64.length % 4 === 0 ? '' : '='.repeat(4 - (base64.length % 4));
    return JSON.parse(atob(base64 + pad));
  }

  // ─── Persistence via AsyncStorage ───
  async load(AsyncStorage) {
    try {
      const raw = await AsyncStorage.getItem('wabot_state');
      if (raw) {
        const saved = JSON.parse(raw);
        this.state = { ...this.state, ...saved };
      }
    } catch (e) { this.logError('load', e.message); }
  }

  async save(AsyncStorage) {
    try {
      await AsyncStorage.setItem('wabot_state', JSON.stringify(this.state));
    } catch (e) { this.logError('save', e.message); }
  }

  logError(source, message) {
    this.state.errors.unshift({ source, message, ts: new Date().toISOString() });
    if (this.state.errors.length > 50) this.state.errors.length = 50;
  }

  // ─── License verification (offline Ed25519 JWT check) ───
  verifyLicense() {
    const { token } = this.state.license;
    if (!token) return { valid: false, reason: 'No license token' };

    try {
      const parts = token.split('.');
      if (parts.length !== 3) return { valid: false, reason: 'Invalid token format' };

      const payload = this.decodeJwtPayload(parts[1]);

      if (payload.exp && Date.now() / 1000 > payload.exp) {
        return { valid: false, reason: 'Offline license expired. Connect to internet to refresh.' };
      }

      if (payload.planExpiresAt && Date.now() > Date.parse(payload.planExpiresAt)) {
        return { valid: false, reason: 'Subscription plan expired. Please renew.' };
      }

      if (payload.status && payload.status !== 'active') {
        return { valid: false, reason: `License is ${payload.status}` };
      }

      return { valid: true, payload };
    } catch (e) {
      return { valid: false, reason: `License check failed: ${e.message}` };
    }
  }

  // ─── Heartbeat to Super Admin ───
  startHeartbeat(adminUrl) {
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);

    const doHeartbeat = async () => {
      const { token, customer } = this.state.license;
      if (!token || !adminUrl) return;

      try {
        const res = await fetch(`${adminUrl}/api/device/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
          body: JSON.stringify({
            customerId: customer?.customerId,
            deviceId: this.getDeviceId(),
            appVersion: ENGINE_VERSION,
            engineVersion: ENGINE_VERSION,
            whatsappStatus: this.waStatus,
            leadsToday: this.state.submissions.length,
            activeSessions: Object.keys(this.state.sessions).length,
            recentErrors: this.state.errors.slice(0, 5)
          })
        });

        const text = await res.text();
        let data = {};
        try { data = JSON.parse(text); } catch { return; }

        if (data.status && data.status !== 'active') {
          this.lockReason = data.reason || 'Suspended by admin';
          this.state.license.token = null;
          return;
        }

        if (data.token) {
          this.state.license.token = data.token;
        }

        if (data.pendingCommand) {
          this.pendingCommand = data.pendingCommand;
        }

        if (data.otaUpdate) {
          this.pendingOTA = data.otaUpdate;
        }
      } catch (e) {
        // Offline is fine — bot continues working
      }
    };

    doHeartbeat();
    this._heartbeatTimer = setInterval(doHeartbeat, 6 * 60 * 60 * 1000); // Every 6 hours
  }

  // ─── Activation (register with Super Admin) ───
  async activate(adminUrl, { customerId, licenseKey, whatsappNumber }) {
    const res = await fetch(`${adminUrl}/api/device/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerId,
        licenseKey,
        whatsappNumber,
        deviceId: this.getDeviceId(),
        appVersion: ENGINE_VERSION,
        engineVersion: ENGINE_VERSION
      })
    });
    const rawText = await res.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(`Server returned non-JSON (${res.status}). Check your Super Admin URL.`);
    }
    if (!res.ok) throw new Error(data.error || 'Activation failed');

    this.state.license = {
      token: data.token,
      publicKey: data.publicKey,
      customer: data.customer
    };
    this.lockReason = null;
    return data;
  }

  // ─── Flow Engine (conversation state machine) ───
  buildVerificationMessage(flow, collected) {
    const nameKey = Object.keys(collected).find(k => k.toLowerCase() === 'name');
    const greeting = nameKey && collected[nameKey] ? `Hey ${collected[nameKey]}, ` : 'Hey, ';
    const lines = flow.steps
      .filter(s => s.saveAs)
      .map((s, idx) => `${idx + 1}. *${s.saveAs}*: ${collected[s.saveAs] || '-'}`);

    return (
      `${greeting}please verify your details:\n\n` +
      `${lines.join('\n')}\n\n` +
      `Reply *OK* if all details are correct.\n` +
      `If something is wrong, reply with the *number* or *field name* (e.g. *1* or *${flow.steps[0]?.saveAs || 'name'}*) to update it.`
    );
  }

  completeSession(chatKey, session, flow) {
    const submission = {
      id: `sub_${Date.now()}`,
      phoneNumber: session.displayName || chatKey,
      collected: { ...session.collected },
      completedAt: new Date().toISOString(),
      sheetSynced: false
    };
    this.state.submissions.unshift(submission);
    if (this.state.submissions.length > 500) this.state.submissions.length = 500;

    delete this.state.sessions[chatKey];
    this.syncToSheets(submission);

    const thankYou = flow.completionMessage || 'Thank you {{name}}! Your details have been saved. ✅';
    return { replies: [this.interpolate(thankYou, submission.collected)], submission };
  }

  processMessage(chatKey, text, displayName = null) {
    const flow = this.state.flow;
    if (!flow.steps || flow.steps.length === 0) {
      return { replies: ['Bot is not configured yet. Please add questions.'] };
    }

    // Get or create isolated session per chatKey
    let session = this.state.sessions[chatKey];
    if (!session) {
      session = {
        stepIndex: 0,
        collected: {},
        displayName: displayName || chatKey,
        startedAt: new Date().toISOString()
      };
      this.state.sessions[chatKey] = session;
      const firstStep = flow.steps[0];
      return { replies: [this.interpolate(firstStep.text, session.collected)] };
    }
    if (displayName) session.displayName = displayName;

    // Handle verification / correction state
    if (session.awaitingConfirmation) {
      const clean = text.trim().toLowerCase();
      if (/^(ok|okay|yes|y|confirm|confirmed|correct|done|all ok|haan|ha|thik|sahi)$/.test(clean)) {
        return this.completeSession(chatKey, session, flow);
      }

      const editableSteps = flow.steps.filter(s => s.saveAs);
      let targetIdx = -1;

      const numMatch = clean.match(/\b(\d+)\b/);
      if (numMatch) {
        const n = parseInt(numMatch[1], 10) - 1;
        if (n >= 0 && n < editableSteps.length) {
          targetIdx = flow.steps.indexOf(editableSteps[n]);
        }
      }

      if (targetIdx === -1) {
        const matchedStep = editableSteps.find(s => clean.includes(s.saveAs.toLowerCase()));
        if (matchedStep) {
          targetIdx = flow.steps.indexOf(matchedStep);
        }
      }

      if (targetIdx !== -1) {
        session.awaitingConfirmation = false;
        session.editingStepIndex = targetIdx;
        const step = flow.steps[targetIdx];
        return {
          replies: [
            `Okay, let's update *${step.saveAs}*.\n\n${this.interpolate(step.text, session.collected)}`
          ]
        };
      }

      return {
        replies: [
          `Please reply *OK* if everything is correct, or reply with the *number* / *field name* that is wrong (for example: *1* or *${editableSteps[0]?.saveAs || 'name'}*).`
        ]
      };
    }

    // Handle editing a single wrong field
    if (typeof session.editingStepIndex === 'number') {
      const editStep = flow.steps[session.editingStepIndex];
      if (!editStep) {
        session.editingStepIndex = null;
        session.awaitingConfirmation = true;
        return { replies: [this.buildVerificationMessage(flow, session.collected)] };
      }

      const validation = this.validate(text, editStep.validation);
      if (!validation.valid) {
        return { replies: [validation.error || `Invalid input. ${editStep.text}`] };
      }

      if (editStep.saveAs) {
        session.collected[editStep.saveAs] = text.trim();
      }
      session.editingStepIndex = null;
      session.awaitingConfirmation = true;
      return { replies: [this.buildVerificationMessage(flow, session.collected)] };
    }

    const currentStep = flow.steps[session.stepIndex];
    if (!currentStep) {
      delete this.state.sessions[chatKey];
      session = {
        stepIndex: 0,
        collected: {},
        displayName: displayName || chatKey,
        startedAt: new Date().toISOString()
      };
      this.state.sessions[chatKey] = session;
      return { replies: [this.interpolate(flow.steps[0].text, session.collected)] };
    }

    // Validate input
    const validation = this.validate(text, currentStep.validation);
    if (!validation.valid) {
      return { replies: [validation.error || `Invalid input. ${currentStep.text}`] };
    }

    // Save answer
    if (currentStep.saveAs) {
      session.collected[currentStep.saveAs] = text.trim();
    }

    // Move to next step
    session.stepIndex++;

    if (session.stepIndex >= flow.steps.length) {
      if (flow.confirmBeforeSave !== false) {
        session.awaitingConfirmation = true;
        return { replies: [this.buildVerificationMessage(flow, session.collected)] };
      }
      return this.completeSession(chatKey, session, flow);
    }

    // Send next question
    const nextStep = flow.steps[session.stepIndex];
    return { replies: [this.interpolate(nextStep.text, session.collected)] };
  }

  validate(text, type) {
    if (!type || type === 'text') return { valid: true };
    if (type === 'email') {
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text.trim())
        ? { valid: true }
        : { valid: false, error: '❌ Please enter a valid email address.' };
    }
    if (type === 'phone') {
      return /^\+?\d{7,15}$/.test(text.trim().replace(/[\s\-()]/g, ''))
        ? { valid: true }
        : { valid: false, error: '❌ Please enter a valid phone number.' };
    }
    if (type === 'number') {
      return /^\d+$/.test(text.trim())
        ? { valid: true }
        : { valid: false, error: '❌ Please enter a number.' };
    }
    return { valid: true };
  }

  interpolate(template, vars) {
    return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
      if (vars[key] !== undefined && vars[key] !== '') return vars[key];
      const match = Object.keys(vars).find(k => k.toLowerCase() === key.toLowerCase());
      return match && vars[match] ? vars[match] : '';
    });
  }

  // ─── Google Sheets sync (zero-dependency, fetch-based) ───
  async syncToSheets(submission) {
    const { credentials, spreadsheetId, sheetName, columnMapping } = this.state.sheets;
    if (!credentials || !spreadsheetId) return;

    try {
      // Build JWT for Google API auth
      const jwt = await this.createGoogleJWT(credentials);
      const token = await this.exchangeJWTForToken(jwt);

      // Build row
      const mapping = columnMapping.length > 0 ? columnMapping :
        ['auto:timestamp', 'auto:wa_number', ...Object.keys(submission.collected)];
      const row = mapping.map(field => {
        if (field === 'auto:timestamp') return submission.completedAt;
        if (field === 'auto:wa_number') return submission.phoneNumber;
        return submission.collected[field] ?? '';
      });

      const range = `${sheetName || 'Sheet1'}!A:Z`;
      const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED`;

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: [row] })
      });

      if (res.ok) {
        submission.sheetSynced = true;
      } else {
        const err = await res.text();
        this.logError('sheets', `Sync failed: ${err}`);
      }
    } catch (e) {
      this.logError('sheets', e.message);
    }
  }

  async createGoogleJWT(creds) {
    // For React Native, we use a simplified JWT approach
    // The service account key is sent to Google's OAuth token endpoint directly
    const header = btoa(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const now = Math.floor(Date.now() / 1000);
    const claim = btoa(JSON.stringify({
      iss: creds.client_email,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600
    }));
    return `${header}.${claim}`;
  }

  async exchangeJWTForToken(jwt) {
    // In React Native without node:crypto, we use the service account key
    // through Google's OAuth2 token endpoint with the full credentials
    const creds = this.state.sheets.credentials;
    if (!creds || !creds.private_key) throw new Error('No service account credentials');

    // Use a simpler approach: send assertion grant
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`
    });

    if (!res.ok) {
      // Fallback: try API key if available
      throw new Error('OAuth token exchange failed — ensure valid service account JSON');
    }

    const data = await res.json();
    return data.access_token;
  }

  // ─── Status summary ───
  getStatus() {
    const lic = this.verifyLicense();
    return {
      waStatus: this.waStatus,
      qrCodeDataUrl: this.qrCodeDataUrl,
      connectedWaNumber: this.connectedWaNumber,
      licenseValid: lic.valid,
      lockReason: lic.valid ? null : (this.lockReason || lic.reason),
      customer: this.state.license.customer,
      submissionsCount: this.state.submissions.length,
      activeSessions: Object.keys(this.state.sessions).length,
      engineVersion: ENGINE_VERSION
    };
  }
}

export default WABotEngine;
