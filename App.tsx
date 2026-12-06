import React, { useEffect, useRef, useState } from 'react';
import {
  SafeAreaView,
  ScrollView,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  Image,
  NativeModules,
  StyleSheet,
  Alert,
  Platform,
  StatusBar,
  ActivityIndicator,
  DeviceEventEmitter
} from 'react-native';
import nodejs from 'nodejs-mobile-react-native';

const { WABotService } = NativeModules;
const ENGINE_URL = 'http://127.0.0.1:4567';

interface EngineStatus {
  deviceId?: string;
  licenseValid: boolean;
  waStatus: string;
  submissionsCount: number;
  activeSessions: number;
  lockReason?: string | null;
  connectedWaNumber?: string | null;
  lastWaError?: string | null;
  pairingCode?: string | null;
  qrCodeDataUrl?: string | null;
  adminUrl?: string;
}

interface FlowStep {
  id: string;
  type: string;
  text: string;
  saveAs?: string;
  validation?: string;
  mediaType?: string;
  mediaUrl?: string;
  latitude?: string;
  longitude?: string;
  locationName?: string;
}

interface ChatBubble {
  from: 'user' | 'bot';
  text: string;
}

interface Submission {
  id: string | number;
  phoneNumber: string;
  sheetSynced?: boolean;
  sheetError?: string | null;
  collected?: Record<string, string>;
}

export default function App() {
  const [tab, setTab] = useState('home');
  const [engineReady, setEngineReady] = useState(false);
  const adminUrlInitialized = useRef(false);
  const [status, setStatus] = useState<EngineStatus>({
    licenseValid: false,
    waStatus: 'disconnected',
    submissionsCount: 0,
    activeSessions: 0
  });

  // Activation
  const [adminUrl, setAdminUrl] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [licenseKey, setLicenseKey] = useState('');
  const [whatsappNumber, setWhatsappNumber] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // WhatsApp Pairing
  const [pairingPhone, setPairingPhone] = useState('');
  const [waConnecting, setWaConnecting] = useState(false);

  // Questions
  const [flow, setFlow] = useState<{ steps: FlowStep[] }>({ steps: [] });
  const [newStepType, setNewStepType] = useState<'question' | 'message'>('question');
  const [newQuestionText, setNewQuestionText] = useState('');
  const [newFieldName, setNewFieldName] = useState('');
  const [newValidation, setNewValidation] = useState('text');
  const [newMediaType, setNewMediaType] = useState<'none' | 'image' | 'video' | 'pdf' | 'location'>('none');
  const [newMediaUrl, setNewMediaUrl] = useState('');
  const [newLat, setNewLat] = useState('');
  const [newLng, setNewLng] = useState('');
  const [newLocName, setNewLocName] = useState('');

  // Test Chat
  const [testMsg, setTestMsg] = useState('');
  const [testReplies, setTestReplies] = useState<ChatBubble[]>([]);

  // Leads & Sheets
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [sheetId, setSheetId] = useState('');
  const [sheetName, setSheetName] = useState('Sheet1');
  const [saJson, setSaJson] = useState('');
  const [sheetInfo, setSheetInfo] = useState<{ hasCredentials?: boolean; clientEmail?: string; lastSheetError?: string | null }>({});
  const [bootError, setBootError] = useState('');

  // Official Meta Cloud API (Edge Relay)
  const [cloudRelayUrl, setCloudRelayUrl] = useState('https://wabot-cloud-relay.pstech.workers.dev');
  const [cloudPhoneNumberId, setCloudPhoneNumberId] = useState('');
  const [cloudAccessToken, setCloudAccessToken] = useState('');
  const [cloudSavedToken, setCloudSavedToken] = useState(false);
  const [cloudStatusMsg, setCloudStatusMsg] = useState('');

  useEffect(() => {
    const sub = nodejs.channel.addListener('message', (msg: unknown) => {
      try {
        const parsed = typeof msg === 'string' ? JSON.parse(msg) : (msg as Record<string, any>);
        if (parsed?.type === 'error') setBootError(String(parsed.error));
        if (parsed?.type === 'ready') refreshStatus();
      } catch {}
    });
    nodejs.start('main.js');
    if (Platform.OS === 'android') {
      WABotService?.startAlwaysOnService();
    }

    const netSub = DeviceEventEmitter.addListener('onNetworkRestored', () => {
      fetch(`${ENGINE_URL}/whatsapp/reconnect`, { method: 'POST' })
        .then(() => refreshStatus())
        .catch(() => {});
    });

    refreshStatus();
    loadCloudConfig();
    const timer = setInterval(refreshStatus, 2500);
    return () => {
      clearInterval(timer);
      (sub as any)?.remove?.();
      (netSub as any)?.remove?.();
    };
  }, []);

  async function refreshStatus() {
    try {
      const res = await fetch(`${ENGINE_URL}/status`);
      const data = await res.json();
      setEngineReady(true);
      setBootError('');
      setStatus(data);
      if (!adminUrlInitialized.current) {
        adminUrlInitialized.current = true;
        if (data.adminUrl) {
          setAdminUrl(data.adminUrl);
        }
      }
    } catch (err: any) {
      setBootError(err?.message || 'Waiting for local engine...');
    }
  }

  async function loadFlow() {
    try {
      const res = await fetch(`${ENGINE_URL}/flow`);
      setFlow(await res.json());
    } catch {}
  }

  async function loadSubmissions() {
    try {
      const res = await fetch(`${ENGINE_URL}/submissions`);
      setSubmissions(await res.json());
    } catch {}
  }

  async function loadSheets() {
    try {
      const res = await fetch(`${ENGINE_URL}/sheets`);
      const data = await res.json();
      if (data.spreadsheetId) setSheetId(data.spreadsheetId);
      if (data.sheetName) setSheetName(data.sheetName);
      setSheetInfo({
        hasCredentials: data.hasCredentials,
        clientEmail: data.clientEmail,
        lastSheetError: data.lastSheetError
      });
    } catch {}
  }

  async function loadCloudConfig() {
    try {
      const res = await fetch(`${ENGINE_URL}/cloud`);
      const data = await res.json();
      if (data.relayUrl) setCloudRelayUrl(data.relayUrl);
      if (data.phoneNumberId) setCloudPhoneNumberId(data.phoneNumberId);
      setCloudSavedToken(Boolean(data.hasAccessToken));
    } catch {}
  }

  async function syncToCloudRelay(showAlert = true) {
    setCloudStatusMsg('');
    const targetRelay = cloudRelayUrl.trim().replace(/\/+$/, '');
    const pid = cloudPhoneNumberId.trim();
    if (!targetRelay || !pid) {
      if (showAlert) Alert.alert('Missing Info', 'Enter Cloud Relay URL and Meta Phone Number ID.');
      return;
    }
    try {
      await fetch(`${ENGINE_URL}/cloud`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          relayUrl: targetRelay,
          phoneNumberId: pid,
          ...(cloudAccessToken.trim() ? { accessToken: cloudAccessToken.trim() } : {})
        })
      });
      const payloadRes = await fetch(`${ENGINE_URL}/cloud/sync-payload`);
      const payload = await payloadRes.json();
      const res = await fetch(`${targetRelay}/api/tenant/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phoneNumberId: pid,
          accessToken: cloudAccessToken.trim() || payload.cloud?.accessToken,
          customerId: payload.customerId,
          flow: payload.flow,
          sheets: payload.sheets,
          settings: payload.settings
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Cloud sync failed');
      setCloudAccessToken('');
      setCloudSavedToken(true);
      setCloudStatusMsg(`✅ Synced to Cloud Edge (${data.status || 'active'})`);
      if (showAlert) Alert.alert('☁️ Synced!', 'Flow, Google Sheets & Meta Cloud API synced to Cloudflare Edge.');
    } catch (err: any) {
      setCloudStatusMsg(`❌ ${err?.message || 'Cloud sync failed'}`);
      if (showAlert) Alert.alert('Cloud Sync Error', err?.message || 'Failed to sync');
    }
  }

  async function fetchCloudLeads() {
    const targetRelay = cloudRelayUrl.trim().replace(/\/+$/, '');
    const pid = cloudPhoneNumberId.trim();
    if (!targetRelay || !pid) {
      Alert.alert('Not Linked', 'Set your Meta Phone Number ID on Home tab first.');
      return;
    }
    try {
      const res = await fetch(`${targetRelay}/api/tenant/leads?phoneNumberId=${encodeURIComponent(pid)}`);
      const cloudLeads = await res.json();
      if (!Array.isArray(cloudLeads)) throw new Error('Invalid cloud leads response');
      setSubmissions((prev) => {
        const seen = new Set(prev.map((x) => String(x.id)));
        const merged = [...cloudLeads.filter((c) => !seen.has(String(c.id))), ...prev];
        return merged;
      });
      Alert.alert('☁️ Cloud Leads', `Loaded ${cloudLeads.length} leads from Cloudflare Edge.`);
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Failed to load cloud leads');
    }
  }

  async function handleActivate() {
    setErrorMsg('');
    let targetUrl = adminUrl.trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\/+$/, '');
    if (!targetUrl) {
      setErrorMsg('Please enter your Super Admin URL (e.g. https://xxxx.trycloudflare.com)');
      return;
    }
    if (!/^https?:\/\//i.test(targetUrl)) {
      targetUrl = `https://${targetUrl}`;
    }
    setAdminUrl(targetUrl);

    try {
      // Perform HTTPS request using React Native's native Android OkHttp stack
      const res = await fetch(`${targetUrl}/api/device/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerId: customerId.trim(),
          licenseKey: licenseKey.trim(),
          whatsappNumber: whatsappNumber.trim(),
          deviceId: status.deviceId || `android-${Date.now()}`,
          appVersion: '2.0.0',
          engineVersion: '2.0.0'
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

      await fetch(`${ENGINE_URL}/activate-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          adminUrl: targetUrl,
          token: data.token,
          publicKey: data.publicKey,
          customer: data.customer
        })
      });
      await refreshStatus();
      Alert.alert('✅ Activated!', `Welcome, ${data.customer?.businessName || 'Customer'}!`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Activation failed');
    }
  }

  async function connectWithQR() {
    setWaConnecting(true);
    try {
      const res = await fetch(`${ENGINE_URL}/whatsapp/start`, { method: 'POST' });
      const data = await res.json();
      if (!data.ok) Alert.alert('WhatsApp Error', data.error || 'Failed to start QR');
      await refreshStatus();
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Failed to start QR');
    } finally {
      setWaConnecting(false);
    }
  }

  async function connectWithPairingCode() {
    const clean = pairingPhone.trim().replace(/\D/g, '');
    if (clean.length < 10) {
      Alert.alert('Enter Phone Number', 'Include country code, e.g. 919876543210');
      return;
    }
    setWaConnecting(true);
    try {
      const res = await fetch(`${ENGINE_URL}/whatsapp/pairing-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: clean })
      });
      const data = await res.json();
      if (!data.ok) Alert.alert('WhatsApp Error', data.error || 'Failed to request pairing code');
      await refreshStatus();
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Failed to request pairing code');
    } finally {
      setWaConnecting(false);
    }
  }

  async function addQuestion() {
    if (!newQuestionText.trim() && newMediaType === 'none') return;
    const step: FlowStep = {
      id: `q_${Date.now()}`,
      type: newStepType,
      text: newQuestionText.trim(),
      ...(newStepType === 'question'
        ? {
            saveAs: newFieldName.trim() || `field_${(flow.steps?.length || 0) + 1}`,
            validation: newValidation
          }
        : {}),
      ...(newMediaType !== 'none'
        ? {
            mediaType: newMediaType,
            mediaUrl: newMediaUrl.trim(),
            latitude: newLat.trim(),
            longitude: newLng.trim(),
            locationName: newLocName.trim()
          }
        : {})
    };
    const updated = { ...flow, steps: [...(flow.steps || []), step] };
    setFlow(updated);
    setNewQuestionText('');
    setNewFieldName('');
    setNewMediaType('none');
    setNewMediaUrl('');
    setNewLat('');
    setNewLng('');
    setNewLocName('');
    await fetch(`${ENGINE_URL}/flow`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updated)
    });
  }

  async function removeQuestion(id: string) {
    const updated = { ...flow, steps: (flow.steps || []).filter((s) => s.id !== id) };
    setFlow(updated);
    await fetch(`${ENGINE_URL}/flow`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updated)
    });
  }

  async function handleTestMessage() {
    if (!testMsg.trim()) return;
    const msg = testMsg.trim();
    setTestMsg('');
    const res = await fetch(`${ENGINE_URL}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: 'test-user', text: msg })
    });
    const result = await res.json();
    setTestReplies((prev) => [
      ...prev,
      { from: 'user', text: msg },
      ...(result.replies || []).map((r: any) => {
        if (typeof r === 'string') return { from: 'bot' as const, text: r };
        const tag = r.mediaType ? `[${String(r.mediaType).toUpperCase()}] ` : '';
        return { from: 'bot' as const, text: `${tag}${r.text || r.locationName || r.mediaUrl || ''}` };
      })
    ]);
  }

  async function saveSheets() {
    setErrorMsg('');
    try {
      const payload: Record<string, any> = {
        spreadsheetId: sheetId.trim(),
        sheetName: sheetName.trim() || 'Sheet1'
      };
      if (saJson.trim()) {
        payload.credentials = JSON.parse(saJson);
      } else if (!sheetInfo.hasCredentials) {
        setErrorMsg('Please paste your Service Account JSON.');
        return;
      }
      const res = await fetch(`${ENGINE_URL}/sheets`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.spreadsheetId) setSheetId(data.spreadsheetId);
      setSaJson('');
      await loadSheets();
      Alert.alert('✅ Saved', 'Google Sheets config saved!');
    } catch (err: any) {
      setErrorMsg(`Invalid JSON: ${err?.message || 'Invalid JSON'}`);
    }
  }

  async function testSheetsConnection() {
    setErrorMsg('');
    try {
      const res = await fetch(`${ENGINE_URL}/sheets/test`, { method: 'POST' });
      const data = await res.json();
      await loadSheets();
      if (!data.ok) {
        setErrorMsg(data.error || 'Sheets test failed');
      } else {
        Alert.alert('✅ Connected!', 'Test row added to your Google Sheet!');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Sheets test failed');
    }
  }

  async function syncPendingNow() {
    try {
      const res = await fetch(`${ENGINE_URL}/sheets/sync`, { method: 'POST' });
      const data = await res.json();
      await loadSubmissions();
      await loadSheets();
      Alert.alert(
        'Google Sheets Sync',
        `Synced ${data.synced} of ${data.totalPending} pending leads.${data.lastSheetError ? `\n\nError: ${data.lastSheetError}` : ''}`
      );
    } catch (err: any) {
      Alert.alert('Sync Error', err?.message || 'Sync failed');
    }
  }

  if (!engineReady) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.loadingBox}>
          <ActivityIndicator size="large" color="#128C7E" />
          <Text style={styles.loadingText}>Starting WABot Node.js Engine...</Text>
          {bootError ? <Text style={[styles.subtitle, { marginTop: 10, textAlign: 'center', paddingHorizontal: 24 }]}>{bootError}</Text> : null}
        </View>
      </SafeAreaView>
    );
  }

  if (!status.licenseValid) {
    return (
      <SafeAreaView style={styles.container}>
        <StatusBar backgroundColor="#0f172a" barStyle="light-content" />
        <ScrollView contentContainerStyle={styles.body}>
          <View style={styles.card}>
            <Text style={styles.logoText}>📱 WABot Pro</Text>
            <Text style={styles.title}>Activate Your Bot</Text>
            <Text style={styles.subtitle}>
              {status.lockReason || 'Enter your Super Admin URL, Customer ID, License Key & WhatsApp Number.'}
            </Text>
            {errorMsg ? <Text style={styles.error}>{errorMsg}</Text> : null}
            <TextInput
              style={styles.input}
              placeholder="Super Admin URL (https://...)"
              placeholderTextColor="#94a3b8"
              autoCapitalize="none"
              value={adminUrl}
              onChangeText={setAdminUrl}
            />
            <TextInput
              style={styles.input}
              placeholder="Customer ID (e.g. 7384)"
              placeholderTextColor="#94a3b8"
              value={customerId}
              onChangeText={setCustomerId}
            />
            <TextInput
              style={styles.input}
              placeholder="License Key (WA-XXXX-XXXX-XXXX-XXXX)"
              placeholderTextColor="#94a3b8"
              value={licenseKey}
              onChangeText={setLicenseKey}
            />
            <TextInput
              style={styles.input}
              placeholder="WhatsApp Number (e.g. 919876543210)"
              placeholderTextColor="#94a3b8"
              keyboardType="phone-pad"
              value={whatsappNumber}
              onChangeText={setWhatsappNumber}
            />
            <TouchableOpacity style={styles.btnPrimary} onPress={handleActivate}>
              <Text style={styles.btnText}>🚀 Activate Always-On Bot</Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar backgroundColor="#0f172a" barStyle="light-content" />
      <View style={styles.nav}>
        {[
          ['home', '🏠 Home'],
          ['questions', '❓ Flow'],
          ['test', '💬 Test'],
          ['data', '📊 Leads'],
          ['sheets', '📋 Sheets']
        ].map(([key, label]) => (
          <TouchableOpacity
            key={key}
            style={[styles.navItem, tab === key && styles.navActive]}
            onPress={() => {
              setTab(key);
              if (key === 'questions') loadFlow();
              if (key === 'data') loadSubmissions();
              if (key === 'sheets') loadSheets();
            }}
          >
            <Text style={styles.navText}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {tab === 'home' && (
          <View style={styles.card}>
            <Text style={styles.logoText}>📱 WABot Pro (Baileys)</Text>
            <View style={styles.statsRow}>
              <View style={styles.statBox}>
                <Text style={styles.statNum}>{status.submissionsCount || 0}</Text>
                <Text style={styles.statLabel}>Leads</Text>
              </View>
              <View style={styles.statBox}>
                <Text style={styles.statNum}>{status.activeSessions || 0}</Text>
                <Text style={styles.statLabel}>Active Chats</Text>
              </View>
              <View style={styles.statBox}>
                <Text style={[styles.statNum, { color: status.waStatus === 'connected' ? '#22c55e' : '#f59e0b' }]}>
                  {status.waStatus === 'connected' ? 'ON' : status.waStatus?.toUpperCase()}
                </Text>
                <Text style={styles.statLabel}>WhatsApp</Text>
              </View>
            </View>

            {status.connectedWaNumber ? (
              <Text style={styles.subtitle}>Connected: +{status.connectedWaNumber}</Text>
            ) : null}

            {status.lastWaError ? (
              <Text style={styles.error}>WhatsApp Error: {status.lastWaError}</Text>
            ) : null}

            {status.pairingCode ? (
              <View style={styles.pairingBox}>
                <Text style={styles.stepType}>8-DIGIT PAIRING CODE</Text>
                <Text style={styles.pairingCode}>{status.pairingCode}</Text>
                <Text style={styles.subtitle}>
                  Open WhatsApp → Linked Devices → Link a Device → Link with phone number instead → Enter this code.
                </Text>
              </View>
            ) : null}

            {status.qrCodeDataUrl ? (
              <Image source={{ uri: status.qrCodeDataUrl }} style={styles.qr} />
            ) : null}

            {status.waStatus !== 'connected' && (
              <>
                <TextInput
                  style={styles.input}
                  placeholder="Phone with country code (e.g. 919876543210)"
                  placeholderTextColor="#94a3b8"
                  keyboardType="phone-pad"
                  value={pairingPhone}
                  onChangeText={setPairingPhone}
                />
                <TouchableOpacity style={styles.btnPrimary} onPress={connectWithPairingCode} disabled={waConnecting}>
                  <Text style={styles.btnText}>
                    {waConnecting ? '⏳ Connecting to WhatsApp...' : '🔢 Link with 8-Digit Pairing Code'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.btnSecondary} onPress={connectWithQR} disabled={waConnecting}>
                  <Text style={styles.btnSecText}>
                    {waConnecting ? '⏳ Generating QR...' : '📷 Link with QR Code'}
                  </Text>
                </TouchableOpacity>
              </>
            )}

            {status.waStatus === 'connected' && (
              <TouchableOpacity
                style={styles.btnSecondary}
                onPress={() => fetch(`${ENGINE_URL}/whatsapp/logout`, { method: 'POST' }).then(refreshStatus)}
              >
                <Text style={styles.btnSecText}>🔌 Disconnect WhatsApp</Text>
              </TouchableOpacity>
            )}

            {Platform.OS === 'android' && (
              <TouchableOpacity
                style={styles.btnSecondary}
                onPress={() => WABotService?.requestBatteryOptimizationExemption()}
              >
                <Text style={styles.btnSecText}>🔋 Enable Unrestricted Battery (24/7)</Text>
              </TouchableOpacity>
            )}

            <View style={styles.divider} />
            <Text style={styles.title}>☁️ Official Meta Cloud API (Ban-Free 24/7)</Text>
            <Text style={styles.subtitle}>
              Runs on Cloudflare Edge even when your phone is off or locked.
            </Text>
            {cloudStatusMsg ? <Text style={styles.subtitle}>{cloudStatusMsg}</Text> : null}
            <TextInput
              style={styles.input}
              placeholder="Cloud Relay URL (https://wabot-cloud-relay...workers.dev)"
              placeholderTextColor="#94a3b8"
              autoCapitalize="none"
              value={cloudRelayUrl}
              onChangeText={setCloudRelayUrl}
            />
            <TextInput
              style={styles.input}
              placeholder="Meta Phone Number ID (e.g. 100200300400)"
              placeholderTextColor="#94a3b8"
              keyboardType="numeric"
              value={cloudPhoneNumberId}
              onChangeText={setCloudPhoneNumberId}
            />
            <TextInput
              style={styles.input}
              placeholder={cloudSavedToken ? 'Token saved (paste new to update)' : 'Meta Permanent Access Token (EAAG...)'}
              placeholderTextColor="#94a3b8"
              autoCapitalize="none"
              value={cloudAccessToken}
              onChangeText={setCloudAccessToken}
            />
            <TouchableOpacity style={styles.btnPrimary} onPress={() => syncToCloudRelay(true)}>
              <Text style={styles.btnText}>☁️ Save & Sync Flow + Sheets to Cloud</Text>
            </TouchableOpacity>
          </View>
        )}

        {tab === 'questions' && (
          <View style={styles.card}>
            <Text style={styles.title}>Bot Flow ({flow.steps?.length || 0} steps)</Text>
            <Text style={styles.subtitle}>
              Tip: Use {'{{name}}'} in later questions to greet by name. At the end, the bot automatically shows all details for the customer to reply OK or fix any field.
            </Text>
            {(flow.steps || []).map((s, idx) => (
              <View key={s.id} style={styles.stepBox}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <Text style={styles.stepType}>
                    #{idx + 1} • {s.type?.toUpperCase()} {(s.validation || 'any').toUpperCase()}
                    {s.saveAs ? ` → ${s.saveAs}` : ''}
                    {s.mediaType && s.mediaType !== 'none' ? ` • [${s.mediaType.toUpperCase()}]` : ''}
                  </Text>
                  <TouchableOpacity onPress={() => removeQuestion(s.id)}>
                    <Text style={{ color: '#f87171', fontWeight: '700' }}>✕</Text>
                  </TouchableOpacity>
                </View>
                <Text style={styles.stepText}>{s.text}</Text>
              </View>
            ))}
            <View style={styles.divider} />
            <Text style={styles.subtitle}>Step Type:</Text>
            <View style={styles.validationRow}>
              {(['question', 'message'] as const).map((t) => (
                <TouchableOpacity
                  key={t}
                  style={[styles.validChip, newStepType === t && styles.validChipActive]}
                  onPress={() => setNewStepType(t)}
                >
                  <Text style={[styles.validChipText, newStepType === t && { color: '#fff' }]}>
                    {t === 'question' ? 'Ask & Save Reply' : 'Send Info / Media'}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <TextInput
              style={styles.input}
              placeholder={newStepType === 'question' ? 'Question text (e.g. Share your location)' : 'Message / Caption text'}
              placeholderTextColor="#94a3b8"
              value={newQuestionText}
              onChangeText={setNewQuestionText}
            />
            {newStepType === 'question' && (
              <>
                <TextInput
                  style={styles.input}
                  placeholder="Save as field name (e.g. name, location, document)"
                  placeholderTextColor="#94a3b8"
                  value={newFieldName}
                  onChangeText={setNewFieldName}
                />
                <Text style={styles.subtitle}>Expected Customer Input:</Text>
                <View style={styles.validationRow}>
                  {['text', 'email', 'phone', 'number', 'location', 'file'].map((v) => (
                    <TouchableOpacity
                      key={v}
                      style={[styles.validChip, newValidation === v && styles.validChipActive]}
                      onPress={() => setNewValidation(v)}
                    >
                      <Text style={[styles.validChipText, newValidation === v && { color: '#fff' }]}>{v}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </>
            )}
            <Text style={styles.subtitle}>Attach Media / Saved Location to Send:</Text>
            <View style={styles.validationRow}>
              {(['none', 'image', 'video', 'pdf', 'location'] as const).map((m) => (
                <TouchableOpacity
                  key={m}
                  style={[styles.validChip, newMediaType === m && styles.validChipActive]}
                  onPress={() => setNewMediaType(m)}
                >
                  <Text style={[styles.validChipText, newMediaType === m && { color: '#fff' }]}>{m}</Text>
                </TouchableOpacity>
              ))}
            </View>
            {(newMediaType === 'image' || newMediaType === 'video' || newMediaType === 'pdf') && (
              <TextInput
                style={styles.input}
                placeholder={`Paste ${newMediaType.toUpperCase()} URL (https://...)`}
                placeholderTextColor="#94a3b8"
                autoCapitalize="none"
                value={newMediaUrl}
                onChangeText={setNewMediaUrl}
              />
            )}
            {newMediaType === 'location' && (
              <>
                <TextInput
                  style={styles.input}
                  placeholder="Location Name (e.g. Our Main Office)"
                  placeholderTextColor="#94a3b8"
                  value={newLocName}
                  onChangeText={setNewLocName}
                />
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <TextInput
                    style={[styles.input, { flex: 1 }]}
                    placeholder="Latitude (e.g. 28.6139)"
                    placeholderTextColor="#94a3b8"
                    keyboardType="numeric"
                    value={newLat}
                    onChangeText={setNewLat}
                  />
                  <TextInput
                    style={[styles.input, { flex: 1 }]}
                    placeholder="Longitude (e.g. 77.2090)"
                    placeholderTextColor="#94a3b8"
                    keyboardType="numeric"
                    value={newLng}
                    onChangeText={setNewLng}
                  />
                </View>
              </>
            )}
            <TouchableOpacity style={styles.btnPrimary} onPress={addQuestion}>
              <Text style={styles.btnText}>+ Add Step to Flow</Text>
            </TouchableOpacity>
          </View>
        )}

        {tab === 'test' && (
          <View style={styles.card}>
            <Text style={styles.title}>💬 Test Bot Conversation</Text>
            <ScrollView style={styles.chatBox}>
              {testReplies.map((r, i) => (
                <View key={i} style={[styles.msgBubble, r.from === 'user' ? styles.userMsg : styles.botMsg]}>
                  <Text style={styles.msgText}>{r.text}</Text>
                </View>
              ))}
            </ScrollView>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TextInput
                style={[styles.input, { flex: 1 }]}
                placeholder="Type a message..."
                placeholderTextColor="#94a3b8"
                value={testMsg}
                onChangeText={setTestMsg}
                onSubmitEditing={handleTestMessage}
              />
              <TouchableOpacity style={[styles.btnPrimary, { paddingHorizontal: 20 }]} onPress={handleTestMessage}>
                <Text style={styles.btnText}>Send</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity
              style={styles.btnSecondary}
              onPress={() => {
                setTestReplies([]);
                fetch(`${ENGINE_URL}/test/reset`, { method: 'POST' });
              }}
            >
              <Text style={styles.btnSecText}>🗑️ Clear Chat & Reset</Text>
            </TouchableOpacity>
          </View>
        )}

        {tab === 'data' && (
          <View style={styles.card}>
            <Text style={styles.title}>📊 Collected Leads ({submissions.length})</Text>
            <TouchableOpacity style={styles.btnPrimary} onPress={syncPendingNow}>
              <Text style={styles.btnText}>🔄 Sync Pending Leads to Google Sheets</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btnSecondary} onPress={fetchCloudLeads}>
              <Text style={styles.btnSecText}>📥 Fetch Cloud Edge Leads</Text>
            </TouchableOpacity>
            {submissions.length === 0 && <Text style={styles.subtitle}>No leads yet.</Text>}
            {submissions.slice(0, 50).map((sub) => (
              <View key={sub.id} style={styles.stepBox}>
                <Text style={styles.stepType}>
                  📱 +{sub.phoneNumber} • {sub.sheetSynced ? '✅ Synced' : '⏳ Pending'}
                </Text>
                <Text style={styles.stepText}>
                  {Object.entries(sub.collected || {}).map(([k, v]) => `${k}: ${v}`).join(' • ')}
                </Text>
                {!sub.sheetSynced && sub.sheetError ? (
                  <Text style={[styles.error, { fontSize: 11, marginTop: 4 }]}>Sheet Error: {sub.sheetError}</Text>
                ) : null}
              </View>
            ))}
          </View>
        )}

        {tab === 'sheets' && (
          <View style={styles.card}>
            <Text style={styles.title}>📋 Google Sheets Sync</Text>
            {sheetInfo.hasCredentials ? (
              <Text style={[styles.subtitle, { color: '#22c55e' }]}>
                ✅ Service Account Saved ({sheetInfo.clientEmail})
              </Text>
            ) : (
              <Text style={styles.subtitle}>
                Paste your Google Sheet URL/ID and Service Account JSON. Remember to share your Google Sheet with the Service Account email as Editor!
              </Text>
            )}
            {sheetInfo.lastSheetError ? (
              <Text style={styles.error}>Last Error: {sheetInfo.lastSheetError}</Text>
            ) : null}
            {errorMsg ? <Text style={styles.error}>{errorMsg}</Text> : null}
            <TextInput
              style={styles.input}
              placeholder="Google Sheet URL or Spreadsheet ID"
              placeholderTextColor="#94a3b8"
              autoCapitalize="none"
              value={sheetId}
              onChangeText={setSheetId}
            />
            <TextInput
              style={styles.input}
              placeholder="Sheet Tab Name (default: Sheet1)"
              placeholderTextColor="#94a3b8"
              value={sheetName}
              onChangeText={setSheetName}
            />
            <TextInput
              style={[styles.input, { height: 110, textAlignVertical: 'top' }]}
              multiline
              placeholder={sheetInfo.hasCredentials ? 'Leave blank to keep saved JSON, or paste new JSON...' : 'Paste Service Account JSON...'}
              placeholderTextColor="#94a3b8"
              value={saJson}
              onChangeText={setSaJson}
            />
            <TouchableOpacity style={styles.btnPrimary} onPress={saveSheets}>
              <Text style={styles.btnText}>💾 Save Sheets Config</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btnSecondary} onPress={testSheetsConnection}>
              <Text style={styles.btnSecText}>🧪 Test Sheet Connection</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btnSecondary} onPress={syncPendingNow}>
              <Text style={styles.btnSecText}>🔄 Sync Pending Leads Now</Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  loadingBox: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  loadingText: { marginTop: 12, color: '#94a3b8', fontSize: 16 },
  logoText: { fontSize: 24, fontWeight: '800', color: '#128C7E', textAlign: 'center', marginBottom: 4 },
  nav: { flexDirection: 'row', backgroundColor: '#1e293b', paddingVertical: 6, paddingHorizontal: 4 },
  navItem: { flex: 1, paddingVertical: 10, alignItems: 'center', borderRadius: 8 },
  navActive: { backgroundColor: '#128C7E' },
  navText: { color: '#fff', fontWeight: '600', fontSize: 11 },
  body: { padding: 12, paddingBottom: 40 },
  card: { backgroundColor: '#1e293b', padding: 18, borderRadius: 14, gap: 12 },
  title: { fontSize: 18, fontWeight: '700', color: '#f8fafc' },
  subtitle: { fontSize: 13, color: '#94a3b8' },
  error: { color: '#f87171', fontSize: 13, fontWeight: '600' },
  input: {
    borderWidth: 1, borderColor: '#334155', borderRadius: 10, padding: 12,
    fontSize: 14, color: '#f8fafc', backgroundColor: '#0f172a'
  },
  btnPrimary: { backgroundColor: '#128C7E', padding: 14, borderRadius: 10, alignItems: 'center' },
  btnText: { color: '#fff', fontWeight: '700', fontSize: 15 },
  btnSecondary: { borderWidth: 1.5, borderColor: '#128C7E', padding: 12, borderRadius: 10, alignItems: 'center' },
  btnSecText: { color: '#128C7E', fontWeight: '600' },
  statsRow: { flexDirection: 'row', justifyContent: 'space-around', marginVertical: 8 },
  statBox: { alignItems: 'center' },
  statNum: { fontSize: 24, fontWeight: '800', color: '#f8fafc' },
  statLabel: { fontSize: 11, color: '#94a3b8', marginTop: 2 },
  pairingBox: { padding: 14, backgroundColor: '#0f172a', borderRadius: 10, alignItems: 'center', gap: 6 },
  pairingCode: { fontSize: 28, fontWeight: '800', color: '#22c55e', letterSpacing: 4 },
  qr: { width: 220, height: 220, alignSelf: 'center', marginVertical: 10, backgroundColor: '#fff', borderRadius: 8 },
  stepBox: { padding: 12, backgroundColor: '#0f172a', borderRadius: 10, gap: 4 },
  stepType: { fontSize: 11, fontWeight: '700', color: '#128C7E' },
  stepText: { fontSize: 13, color: '#e2e8f0', marginTop: 2 },
  divider: { height: 1, backgroundColor: '#334155', marginVertical: 4 },
  validationRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  validChip: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 20, borderWidth: 1, borderColor: '#334155' },
  validChipActive: { backgroundColor: '#128C7E', borderColor: '#128C7E' },
  validChipText: { fontSize: 12, color: '#94a3b8', fontWeight: '600' },
  chatBox: { maxHeight: 280, backgroundColor: '#0f172a', borderRadius: 10, padding: 10 },
  msgBubble: { padding: 10, borderRadius: 10, marginBottom: 6, maxWidth: '80%' },
  userMsg: { backgroundColor: '#128C7E', alignSelf: 'flex-end' },
  botMsg: { backgroundColor: '#334155', alignSelf: 'flex-start' },
  msgText: { color: '#fff', fontSize: 14 }
});
