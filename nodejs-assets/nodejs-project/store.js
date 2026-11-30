const fs = require('node:fs');
const path = require('node:path');

/**
 * Ultra-lightweight JSON-backed local store for Android nodejs-mobile.
 * Zero native C++ NDK compilation required; auto-prunes logs to keep footprint < 2 MB.
 */
class MobileStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.filePath = path.join(this.dataDir, 'wabot-mobile-state.json');
    this.state = this._load();
  }

  _load() {
    if (fs.existsSync(this.filePath)) {
      try {
        return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      } catch {
        // Corrupted file fallback
      }
    }
    return {
      license: { token: null, publicKey: null, customer: null },
      settings: {
        businessName: 'My Business',
        fallbackMessage: 'Thanks for messaging! Send "hi" to start.',
        replyDelayMs: 1000
      },
      flow: {
        id: 'mobile-lead-v1',
        name: 'Lead Capture',
        triggerKeywords: ['hi', 'hello', 'hey', 'start'],
        steps: [
          { id: 's1', type: 'message', text: '👋 Hello! Welcome to {{businessName}}.' },
          { id: 's2', type: 'question', text: 'What is your full name?', saveAs: 'customer_name', validation: 'text' },
          { id: 's3', type: 'question', text: 'What is your email address?', saveAs: 'customer_email', validation: 'email' },
          { id: 's4', type: 'question', text: 'And your phone number?', saveAs: 'customer_phone', validation: 'phone' },
          { id: 's5', type: 'message', text: '✅ Thank you, {{customer_name}}! We have saved your details.' }
        ]
      },
      sheets: {
        spreadsheetId: '',
        sheetName: 'Sheet1',
        credentials: null,
        columnMapping: ['customer_name', 'customer_email', 'customer_phone', 'auto:timestamp']
      },
      sessions: {},
      submissions: [],
      errors: []
    };
  }

  save() {
    // Auto-prune submissions & errors to keep mobile storage tiny
    if (this.state.submissions.length > 500) {
      this.state.submissions = this.state.submissions.slice(-500);
    }
    if (this.state.errors.length > 50) {
      this.state.errors = this.state.errors.slice(-50);
    }
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2));
  }

  logError(moduleName, msg) {
    this.state.errors.push({ time: new Date().toISOString(), module: moduleName, msg });
    this.save();
  }
}

module.exports = { MobileStore };
