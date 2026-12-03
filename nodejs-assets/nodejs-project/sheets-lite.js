const crypto = require('node:crypto');
const https = require('node:https');

function extractSpreadsheetId(input) {
  const str = String(input || '').trim();
  const match = str.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : str;
}

function httpsJsonRequest(urlString, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlString);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method,
        headers: {
          ...headers,
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {})
        },
        timeout: 20000
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let parsed = {};
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { raw };
          }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: parsed });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Google Sheets request timed out'));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getServiceAccountAccessToken(credentials) {
  if (!credentials?.client_email || !credentials?.private_key) {
    throw new Error('Missing client_email or private_key in Service Account JSON.');
  }
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claim = Buffer.from(
    JSON.stringify({
      iss: credentials.client_email,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600
    })
  ).toString('base64url');

  const signingInput = `${header}.${claim}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput), credentials.private_key).toString('base64url');

  const formBody = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: `${signingInput}.${sig}`
  }).toString();

  const res = await httpsJsonRequest('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody
  });
  if (!res.ok) throw new Error(res.data?.error_description || res.data?.error || 'Google token error');
  return res.data.access_token;
}

async function appendRowLite({ credentials, spreadsheetId, sheetName = 'Sheet1', rowValues = [] }) {
  const cleanId = extractSpreadsheetId(spreadsheetId);
  if (!cleanId) throw new Error('Spreadsheet ID is empty.');

  const accessToken = await getServiceAccountAccessToken(credentials);
  const range = encodeURIComponent(`${sheetName}!A:Z`);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${cleanId}/values/${range}:append?valueInputOption=USER_ENTERED`;

  const res = await httpsJsonRequest(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ values: [rowValues] })
  });

  if (!res.ok) {
    throw new Error(res.data?.error?.message || `Sheets API error ${res.status}`);
  }
  return res.data;
}

module.exports = { appendRowLite, extractSpreadsheetId };
