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
  const [tab, setTab] = useState<'home' | 'questions' | 'test' | 'data' | 'sheets'>('home');
  const [connectMode, setConnectMode] = useState<'cloud' | 'direct'>('cloud');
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

  // Direct Link
  const [pairingPhone, setPairingPhone] = useState('');
  const [waConnecting, setWaConnecting] = useState(false);

  // Flow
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

  // Official Cloud API
  const [cloudRelayUrl, setCloudRelayUrl] = useState('https://wabot-cloud-relay.pstech.workers.dev');
  const [cloudPhoneNumberId, setCloudPhoneNumberId] = useState('');
  const [cloudAccessToken, setCloudAccessToken] = useState('');
  const [cloudSavedToken, setCloudSavedToken] = useState(false);
  const [cloudStatusMsg, setCloudStatusMsg] = useState('');
  const [showAdvancedCloud, setShowAdvancedCloud] = useState(false);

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
        if (data.adminUrl) setAdminUrl(data.adminUrl);
      }
    } catch (err: any) {
      setBootError(err?.message || 'Starting...');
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
      if (showAlert) Alert.alert('Missing Details', 'Please enter your Phone Number ID.');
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
      if (!res.ok) throw new Error(data.error || 'Sync failed');
      setCloudAccessToken('');
      setCloudSavedToken(true);
      setCloudStatusMsg('Connected & Synced');
      if (showAlert) Alert.alert('Synced', 'Your automation & Google Sheets are live.');
    } catch (err: any) {
      setCloudStatusMsg(`Error: ${err?.message || 'Sync failed'}`);
      if (showAlert) Alert.alert('Sync Error', err?.message || 'Failed to sync');
    }
  }

  async function fetchCloudLeads() {
    const targetRelay = cloudRelayUrl.trim().replace(/\/+$/, '');
    const pid = cloudPhoneNumberId.trim();
    if (!targetRelay || !pid) {
      Alert.alert('Not Connected', 'Save your Phone Number ID on Home first.');
      return;
    }
    try {
      const res = await fetch(`${targetRelay}/api/tenant/leads?phoneNumberId=${encodeURIComponent(pid)}`);
      const cloudLeads = await res.json();
      if (!Array.isArray(cloudLeads)) throw new Error('Invalid response');
      setSubmissions((prev) => {
        const seen = new Set(prev.map((x) => String(x.id)));
        return [...cloudLeads.filter((c) => !seen.has(String(c.id))), ...prev];
      });
      Alert.alert('Leads Updated', `Loaded ${cloudLeads.length} leads.`);
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Failed to load leads');
    }
  }

  async function handleActivate() {
    setErrorMsg('');
    let targetUrl = adminUrl.trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\/+$/, '');
    if (!targetUrl) {
      setErrorMsg('Enter your Server URL');
      return;
    }
    if (!/^https?:\/\//i.test(targetUrl)) {
      targetUrl = `https://${targetUrl}`;
    }
    setAdminUrl(targetUrl);

    try {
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
        throw new Error(`Invalid server response (${res.status}).`);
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
      Alert.alert('Activated', `Welcome, ${data.customer?.businessName || 'Partner'}!`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Activation failed');
    }
  }

  async function connectWithQR() {
    setWaConnecting(true);
    try {
      const res = await fetch(`${ENGINE_URL}/whatsapp/start`, { method: 'POST' });
      const data = await res.json();
      if (!data.ok) Alert.alert('Connection Issue', data.error || 'Could not generate QR');
      await refreshStatus();
    } catch (err: any) {
      Alert.alert('Connection Issue', err?.message || 'Could not generate QR');
    } finally {
      setWaConnecting(false);
    }
  }

  async function connectWithPairingCode() {
    const clean = pairingPhone.trim().replace(/\D/g, '');
    if (clean.length < 10) {
      Alert.alert('Phone Number Required', 'Include country code, e.g. 919876543210');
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
      if (!data.ok) Alert.alert('Connection Issue', data.error || 'Could not generate code');
      await refreshStatus();
    } catch (err: any) {
      Alert.alert('Connection Issue', err?.message || 'Could not generate code');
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
        setErrorMsg('Paste your Service Account JSON.');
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
      Alert.alert('Saved', 'Google Sheets configuration saved.');
    } catch (err: any) {
      setErrorMsg(`Invalid JSON: ${err?.message || 'Check formatting'}`);
    }
  }

  async function testSheetsConnection() {
    setErrorMsg('');
    try {
      const res = await fetch(`${ENGINE_URL}/sheets/test`, { method: 'POST' });
      const data = await res.json();
      await loadSheets();
      if (!data.ok) {
        setErrorMsg(data.error || 'Connection test failed');
      } else {
        Alert.alert('Connected', 'Test row added to your Google Sheet.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Connection test failed');
    }
  }

  async function syncPendingNow() {
    try {
      const res = await fetch(`${ENGINE_URL}/sheets/sync`, { method: 'POST' });
      const data = await res.json();
      await loadSubmissions();
      await loadSheets();
      Alert.alert(
        'Sync Complete',
        `Synced ${data.synced} of ${data.totalPending} pending leads.${data.lastSheetError ? `\n\n${data.lastSheetError}` : ''}`
      );
    } catch (err: any) {
      Alert.alert('Sync Error', err?.message || 'Sync failed');
    }
  }

  if (!engineReady) {
    return (
      <SafeAreaView style={styles.container}>
        <StatusBar backgroundColor="#090d16" barStyle="light-content" />
        <View style={styles.loadingBox}>
          <ActivityIndicator size="large" color="#10b981" />
          <Text style={styles.brandTitle}>WABot Pro</Text>
          <Text style={styles.loadingText}>Initializing workspace...</Text>
          {bootError ? <Text style={styles.mutedSmall}>{bootError}</Text> : null}
        </View>
      </SafeAreaView>
    );
  }

  if (!status.licenseValid) {
    return (
      <SafeAreaView style={styles.container}>
        <StatusBar backgroundColor="#090d16" barStyle="light-content" />
        <ScrollView contentContainerStyle={styles.authBody}>
          <View style={styles.card}>
            <Text style={styles.brandTitle}>WABot Pro</Text>
            <Text style={styles.authSubtitle}>
              {status.lockReason || 'Activate your business account'}
            </Text>
            {errorMsg ? <Text style={styles.errorBanner}>{errorMsg}</Text> : null}
            <Text style={styles.label}>Server URL</Text>
            <TextInput
              style={styles.input}
              placeholder="https://..."
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              value={adminUrl}
              onChangeText={setAdminUrl}
            />
            <Text style={styles.label}>Customer ID</Text>
            <TextInput
              style={styles.input}
              placeholder="CUST-0000"
              placeholderTextColor="#64748b"
              value={customerId}
              onChangeText={setCustomerId}
            />
            <Text style={styles.label}>License Key</Text>
            <TextInput
              style={styles.input}
              placeholder="WA-XXXX-XXXX-XXXX"
              placeholderTextColor="#64748b"
              value={licenseKey}
              onChangeText={setLicenseKey}
            />
            <Text style={styles.label}>WhatsApp Business Number</Text>
            <TextInput
              style={styles.input}
              placeholder="919876543210"
              placeholderTextColor="#64748b"
              keyboardType="phone-pad"
              value={whatsappNumber}
              onChangeText={setWhatsappNumber}
            />
            <TouchableOpacity style={styles.btnPrimary} onPress={handleActivate}>
              <Text style={styles.btnText}>Activate Account</Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  const isCloudLive = cloudSavedToken && Boolean(cloudPhoneNumberId.trim());
  const statusLabel =
    status.waStatus === 'connected' ? 'LIVE' : isCloudLive ? 'CLOUD' : status.waStatus?.toUpperCase() || 'OFFLINE';
  const statusColor = status.waStatus === 'connected' || isCloudLive ? '#10b981' : '#f59e0b';

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar backgroundColor="#090d16" barStyle="light-content" />

      <View style={styles.header}>
        <Text style={styles.headerBrand}>WABot Pro</Text>
        <View style={[styles.statusPill, { borderColor: statusColor }]}>
          <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
          <Text style={[styles.statusPillText, { color: statusColor }]}>{statusLabel}</Text>
        </View>
      </View>

      <View style={styles.nav}>
        {[
          ['home', 'Home'],
          ['questions', 'Flow'],
          ['test', 'Test'],
          ['data', 'Leads'],
          ['sheets', 'Sheets']
        ].map(([key, label]) => (
          <TouchableOpacity
            key={key}
            style={[styles.navItem, tab === key && styles.navActive]}
            onPress={() => {
              setTab(key as any);
              if (key === 'questions') loadFlow();
              if (key === 'data') loadSubmissions();
              if (key === 'sheets') loadSheets();
            }}
          >
            <Text style={[styles.navText, tab === key && styles.navTextActive]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {tab === 'home' && (
          <>
            <View style={styles.statsRow}>
              <View style={styles.statCard}>
                <Text style={styles.statNum}>{status.submissionsCount || 0}</Text>
                <Text style={styles.statLabel}>Total Leads</Text>
              </View>
              <View style={styles.statCard}>
                <Text style={styles.statNum}>{status.activeSessions || 0}</Text>
                <Text style={styles.statLabel}>Active Chats</Text>
              </View>
              <View style={styles.statCard}>
                <Text style={[styles.statNum, { color: statusColor, fontSize: 18 }]}>{statusLabel}</Text>
                <Text style={styles.statLabel}>Automation</Text>
              </View>
            </View>

            <View style={styles.segmentWrap}>
              <TouchableOpacity
                style={[styles.segmentBtn, connectMode === 'cloud' && styles.segmentActive]}
                onPress={() => setConnectMode('cloud')}
              >
                <Text style={[styles.segmentText, connectMode === 'cloud' && styles.segmentTextActive]}>
                  Official Cloud API
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.segmentBtn, connectMode === 'direct' && styles.segmentActive]}
                onPress={() => setConnectMode('direct')}
              >
                <Text style={[styles.segmentText, connectMode === 'direct' && styles.segmentTextActive]}>
                  Direct Link
                </Text>
              </TouchableOpacity>
            </View>

            {connectMode === 'cloud' ? (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>WhatsApp Cloud API</Text>
                {cloudStatusMsg ? (
                  <Text style={cloudStatusMsg.startsWith('Error') ? styles.errorBanner : styles.successBanner}>
                    {cloudStatusMsg}
                  </Text>
                ) : null}
                <Text style={styles.label}>Phone Number ID</Text>
                <TextInput
                  style={styles.input}
                  placeholder="Enter Phone Number ID"
                  placeholderTextColor="#64748b"
                  keyboardType="numeric"
                  value={cloudPhoneNumberId}
                  onChangeText={setCloudPhoneNumberId}
                />
                <Text style={styles.label}>Access Token</Text>
                <TextInput
                  style={styles.input}
                  placeholder={cloudSavedToken ? 'Token saved (paste new to update)' : 'Paste Access Token'}
                  placeholderTextColor="#64748b"
                  autoCapitalize="none"
                  value={cloudAccessToken}
                  onChangeText={setCloudAccessToken}
                />
                <TouchableOpacity onPress={() => setShowAdvancedCloud(!showAdvancedCloud)}>
                  <Text style={styles.linkText}>
                    {showAdvancedCloud ? 'Hide Server Endpoint' : 'Server Endpoint Settings'}
                  </Text>
                </TouchableOpacity>
                {showAdvancedCloud && (
                  <TextInput
                    style={styles.input}
                    placeholder="Cloud Endpoint URL"
                    placeholderTextColor="#64748b"
                    autoCapitalize="none"
                    value={cloudRelayUrl}
                    onChangeText={setCloudRelayUrl}
                  />
                )}
                <TouchableOpacity style={styles.btnPrimary} onPress={() => syncToCloudRelay(true)}>
                  <Text style={styles.btnText}>Save & Sync Automation</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Link WhatsApp</Text>
                {status.connectedWaNumber ? (
                  <Text style={styles.successBanner}>Connected: +{status.connectedWaNumber}</Text>
                ) : null}
                {status.lastWaError ? <Text style={styles.errorBanner}>{status.lastWaError}</Text> : null}

                {status.pairingCode ? (
                  <View style={styles.pairingBox}>
                    <Text style={styles.label}>8-DIGIT PAIRING CODE</Text>
                    <Text style={styles.pairingCode}>{status.pairingCode}</Text>
                    <Text style={styles.mutedSmall}>
                      WhatsApp → Linked Devices → Link with phone number
                    </Text>
                  </View>
                ) : null}

                {status.qrCodeDataUrl ? <Image source={{ uri: status.qrCodeDataUrl }} style={styles.qr} /> : null}

                {status.waStatus !== 'connected' ? (
                  <>
                    <Text style={styles.label}>WhatsApp Number (with country code)</Text>
                    <TextInput
                      style={styles.input}
                      placeholder="919876543210"
                      placeholderTextColor="#64748b"
                      keyboardType="phone-pad"
                      value={pairingPhone}
                      onChangeText={setPairingPhone}
                    />
                    <TouchableOpacity style={styles.btnPrimary} onPress={connectWithPairingCode} disabled={waConnecting}>
                      <Text style={styles.btnText}>
                        {waConnecting ? 'Connecting...' : 'Get 8-Digit Pairing Code'}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.btnSecondary} onPress={connectWithQR} disabled={waConnecting}>
                      <Text style={styles.btnSecText}>
                        {waConnecting ? 'Generating QR...' : 'Scan QR Code'}
                      </Text>
                    </TouchableOpacity>
                  </>
                ) : (
                  <TouchableOpacity
                    style={styles.btnSecondary}
                    onPress={() => fetch(`${ENGINE_URL}/whatsapp/logout`, { method: 'POST' }).then(refreshStatus)}
                  >
                    <Text style={styles.btnSecText}>Disconnect WhatsApp</Text>
                  </TouchableOpacity>
                )}

                {Platform.OS === 'android' && (
                  <TouchableOpacity
                    style={styles.btnGhost}
                    onPress={() => WABotService?.requestBatteryOptimizationExemption()}
                  >
                    <Text style={styles.btnGhostText}>Keep Running in Background</Text>
                  </TouchableOpacity>
                )}
              </View>
            )}
          </>
        )}

        {tab === 'questions' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Conversation Flow ({flow.steps?.length || 0})</Text>
            {(flow.steps || []).map((s, idx) => (
              <View key={s.id} style={styles.stepBox}>
                <View style={styles.stepHeader}>
                  <Text style={styles.stepType}>
                    #{idx + 1} • {(s.validation || s.type || 'msg').toUpperCase()}
                    {s.saveAs ? ` → ${s.saveAs}` : ''}
                    {s.mediaType && s.mediaType !== 'none' ? ` • ${s.mediaType.toUpperCase()}` : ''}
                  </Text>
                  <TouchableOpacity onPress={() => removeQuestion(s.id)}>
                    <Text style={styles.deleteBtn}>Remove</Text>
                  </TouchableOpacity>
                </View>
                <Text style={styles.stepText}>{s.text}</Text>
              </View>
            ))}

            <View style={styles.divider} />
            <Text style={styles.label}>Step Mode</Text>
            <View style={styles.chipRow}>
              {(['question', 'message'] as const).map((t) => (
                <TouchableOpacity
                  key={t}
                  style={[styles.chip, newStepType === t && styles.chipActive]}
                  onPress={() => setNewStepType(t)}
                >
                  <Text style={[styles.chipText, newStepType === t && styles.chipTextActive]}>
                    {t === 'question' ? 'Ask Question' : 'Send Message'}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <TextInput
              style={styles.input}
              placeholder={newStepType === 'question' ? 'Enter question (use {{name}} to personalize)' : 'Enter message or caption'}
              placeholderTextColor="#64748b"
              value={newQuestionText}
              onChangeText={setNewQuestionText}
            />

            {newStepType === 'question' && (
              <>
                <TextInput
                  style={styles.input}
                  placeholder="Field name (e.g. name, email, location)"
                  placeholderTextColor="#64748b"
                  value={newFieldName}
                  onChangeText={setNewFieldName}
                />
                <Text style={styles.label}>Expected Reply Format</Text>
                <View style={styles.chipRow}>
                  {['text', 'email', 'phone', 'number', 'location', 'file'].map((v) => (
                    <TouchableOpacity
                      key={v}
                      style={[styles.chip, newValidation === v && styles.chipActive]}
                      onPress={() => setNewValidation(v)}
                    >
                      <Text style={[styles.chipText, newValidation === v && styles.chipTextActive]}>{v}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </>
            )}

            <Text style={styles.label}>Attachment</Text>
            <View style={styles.chipRow}>
              {(['none', 'image', 'video', 'pdf', 'location'] as const).map((m) => (
                <TouchableOpacity
                  key={m}
                  style={[styles.chip, newMediaType === m && styles.chipActive]}
                  onPress={() => setNewMediaType(m)}
                >
                  <Text style={[styles.chipText, newMediaType === m && styles.chipTextActive]}>{m}</Text>
                </TouchableOpacity>
              ))}
            </View>

            {(newMediaType === 'image' || newMediaType === 'video' || newMediaType === 'pdf') && (
              <TextInput
                style={styles.input}
                placeholder={`${newMediaType.toUpperCase()} URL (https://...)`}
                placeholderTextColor="#64748b"
                autoCapitalize="none"
                value={newMediaUrl}
                onChangeText={setNewMediaUrl}
              />
            )}

            {newMediaType === 'location' && (
              <>
                <TextInput
                  style={styles.input}
                  placeholder="Location Title"
                  placeholderTextColor="#64748b"
                  value={newLocName}
                  onChangeText={setNewLocName}
                />
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <TextInput
                    style={[styles.input, { flex: 1 }]}
                    placeholder="Latitude"
                    placeholderTextColor="#64748b"
                    keyboardType="numeric"
                    value={newLat}
                    onChangeText={setNewLat}
                  />
                  <TextInput
                    style={[styles.input, { flex: 1 }]}
                    placeholder="Longitude"
                    placeholderTextColor="#64748b"
                    keyboardType="numeric"
                    value={newLng}
                    onChangeText={setNewLng}
                  />
                </View>
              </>
            )}

            <TouchableOpacity style={styles.btnPrimary} onPress={addQuestion}>
              <Text style={styles.btnText}>Add to Flow</Text>
            </TouchableOpacity>
          </View>
        )}

        {tab === 'test' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Test Bot</Text>
            <ScrollView style={styles.chatBox}>
              {testReplies.length === 0 && <Text style={styles.mutedSmall}>Send a message below to preview your flow.</Text>}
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
                placeholderTextColor="#64748b"
                value={testMsg}
                onChangeText={setTestMsg}
                onSubmitEditing={handleTestMessage}
              />
              <TouchableOpacity style={[styles.btnPrimary, { paddingHorizontal: 20 }]} onPress={handleTestMessage}>
                <Text style={styles.btnText}>Send</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity
              style={styles.btnGhost}
              onPress={() => {
                setTestReplies([]);
                fetch(`${ENGINE_URL}/test/reset`, { method: 'POST' });
              }}
            >
              <Text style={styles.btnGhostText}>Reset Chat</Text>
            </TouchableOpacity>
          </View>
        )}

        {tab === 'data' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Collected Leads ({submissions.length})</Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TouchableOpacity style={[styles.btnPrimary, { flex: 1 }]} onPress={syncPendingNow}>
                <Text style={styles.btnText}>Sync Sheets</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.btnSecondary, { flex: 1 }]} onPress={fetchCloudLeads}>
                <Text style={styles.btnSecText}>Refresh Cloud</Text>
              </TouchableOpacity>
            </View>
            {submissions.length === 0 && <Text style={styles.mutedSmall}>No leads collected yet.</Text>}
            {submissions.slice(0, 50).map((sub) => (
              <View key={sub.id} style={styles.stepBox}>
                <View style={styles.stepHeader}>
                  <Text style={styles.stepType}>+{sub.phoneNumber}</Text>
                  <Text style={[styles.badge, sub.sheetSynced ? styles.badgeOk : styles.badgeWarn]}>
                    {sub.sheetSynced ? 'Synced' : 'Pending'}
                  </Text>
                </View>
                <Text style={styles.stepText}>
                  {Object.entries(sub.collected || {}).map(([k, v]) => `${k}: ${v}`).join('  •  ')}
                </Text>
                {!sub.sheetSynced && sub.sheetError ? (
                  <Text style={styles.errorSmall}>{sub.sheetError}</Text>
                ) : null}
              </View>
            ))}
          </View>
        )}

        {tab === 'sheets' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Google Sheets</Text>
            {sheetInfo.hasCredentials ? (
              <Text style={styles.successBanner}>Connected: {sheetInfo.clientEmail}</Text>
            ) : null}
            {sheetInfo.lastSheetError ? <Text style={styles.errorBanner}>{sheetInfo.lastSheetError}</Text> : null}
            {errorMsg ? <Text style={styles.errorBanner}>{errorMsg}</Text> : null}

            <Text style={styles.label}>Google Sheet URL or ID</Text>
            <TextInput
              style={styles.input}
              placeholder="Paste Sheet URL or ID"
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              value={sheetId}
              onChangeText={setSheetId}
            />
            <Text style={styles.label}>Sheet Tab Name</Text>
            <TextInput
              style={styles.input}
              placeholder="Sheet1"
              placeholderTextColor="#64748b"
              value={sheetName}
              onChangeText={setSheetName}
            />
            <Text style={styles.label}>Service Account JSON</Text>
            <TextInput
              style={[styles.input, { height: 100, textAlignVertical: 'top' }]}
              multiline
              placeholder={sheetInfo.hasCredentials ? 'Saved (paste new JSON to replace)' : 'Paste Service Account JSON'}
              placeholderTextColor="#64748b"
              value={saJson}
              onChangeText={setSaJson}
            />
            <TouchableOpacity style={styles.btnPrimary} onPress={saveSheets}>
              <Text style={styles.btnText}>Save Configuration</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btnSecondary} onPress={testSheetsConnection}>
              <Text style={styles.btnSecText}>Test Connection</Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#090d16' },
  loadingBox: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 10 },
  brandTitle: { fontSize: 26, fontWeight: '800', color: '#10b981', textAlign: 'center' },
  loadingText: { color: '#94a3b8', fontSize: 14 },
  authBody: { padding: 20, paddingTop: 40 },
  authSubtitle: { fontSize: 13, color: '#94a3b8', textAlign: 'center', marginBottom: 6 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: '#0f1624',
    borderBottomWidth: 1,
    borderBottomColor: '#1e293b'
  },
  headerBrand: { fontSize: 20, fontWeight: '800', color: '#f8fafc', letterSpacing: 0.3 },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 20,
    borderWidth: 1,
    backgroundColor: '#090d16'
  },
  statusDot: { width: 7, height: 7, borderRadius: 4 },
  statusPillText: { fontSize: 11, fontWeight: '700' },
  nav: {
    flexDirection: 'row',
    backgroundColor: '#0f1624',
    paddingHorizontal: 10,
    paddingBottom: 10,
    gap: 6
  },
  navItem: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 8 },
  navActive: { backgroundColor: '#10b981' },
  navText: { color: '#94a3b8', fontWeight: '600', fontSize: 12 },
  navTextActive: { color: '#052e16', fontWeight: '700' },
  body: { padding: 14, paddingBottom: 40, gap: 14 },
  statsRow: { flexDirection: 'row', gap: 10 },
  statCard: {
    flex: 1,
    backgroundColor: '#111827',
    borderWidth: 1,
    borderColor: '#1f2937',
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center'
  },
  statNum: { fontSize: 22, fontWeight: '800', color: '#f8fafc' },
  statLabel: { fontSize: 11, color: '#64748b', marginTop: 2, fontWeight: '600' },
  segmentWrap: {
    flexDirection: 'row',
    backgroundColor: '#111827',
    borderRadius: 10,
    padding: 4,
    borderWidth: 1,
    borderColor: '#1f2937'
  },
  segmentBtn: { flex: 1, paddingVertical: 9, alignItems: 'center', borderRadius: 8 },
  segmentActive: { backgroundColor: '#1e293b' },
  segmentText: { color: '#64748b', fontWeight: '600', fontSize: 13 },
  segmentTextActive: { color: '#10b981', fontWeight: '700' },
  card: {
    backgroundColor: '#111827',
    borderWidth: 1,
    borderColor: '#1f2937',
    padding: 16,
    borderRadius: 14,
    gap: 10
  },
  cardTitle: { fontSize: 16, fontWeight: '700', color: '#f8fafc' },
  label: { fontSize: 12, fontWeight: '600', color: '#94a3b8', marginTop: 2 },
  mutedSmall: { fontSize: 12, color: '#64748b' },
  linkText: { fontSize: 12, color: '#10b981', fontWeight: '600', alignSelf: 'flex-end' },
  errorBanner: {
    backgroundColor: '#450a0a',
    borderWidth: 1,
    borderColor: '#7f1d1d',
    color: '#fca5a5',
    padding: 10,
    borderRadius: 8,
    fontSize: 12
  },
  successBanner: {
    backgroundColor: '#052e16',
    borderWidth: 1,
    borderColor: '#14532d',
    color: '#86efac',
    padding: 10,
    borderRadius: 8,
    fontSize: 12
  },
  errorSmall: { color: '#fca5a5', fontSize: 11, marginTop: 4 },
  input: {
    borderWidth: 1,
    borderColor: '#1f2937',
    borderRadius: 10,
    padding: 12,
    fontSize: 14,
    color: '#f8fafc',
    backgroundColor: '#090d16'
  },
  btnPrimary: { backgroundColor: '#10b981', padding: 13, borderRadius: 10, alignItems: 'center' },
  btnText: { color: '#052e16', fontWeight: '800', fontSize: 14 },
  btnSecondary: {
    borderWidth: 1,
    borderColor: '#334155',
    backgroundColor: '#0f172a',
    padding: 12,
    borderRadius: 10,
    alignItems: 'center'
  },
  btnSecText: { color: '#e2e8f0', fontWeight: '600', fontSize: 13 },
  btnGhost: { padding: 10, alignItems: 'center' },
  btnGhostText: { color: '#64748b', fontWeight: '600', fontSize: 12 },
  pairingBox: { padding: 14, backgroundColor: '#090d16', borderRadius: 10, alignItems: 'center', gap: 4 },
  pairingCode: { fontSize: 28, fontWeight: '800', color: '#10b981', letterSpacing: 4 },
  qr: { width: 210, height: 210, alignSelf: 'center', marginVertical: 8, backgroundColor: '#fff', borderRadius: 10 },
  stepBox: { padding: 12, backgroundColor: '#090d16', borderRadius: 10, borderWidth: 1, borderColor: '#1f2937', gap: 4 },
  stepHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  stepType: { fontSize: 11, fontWeight: '700', color: '#10b981' },
  stepText: { fontSize: 13, color: '#e2e8f0', marginTop: 2 },
  deleteBtn: { color: '#f87171', fontSize: 11, fontWeight: '700' },
  divider: { height: 1, backgroundColor: '#1f2937', marginVertical: 4 },
  chipRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  chip: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 18, borderWidth: 1, borderColor: '#1f2937', backgroundColor: '#090d16' },
  chipActive: { backgroundColor: '#10b981', borderColor: '#10b981' },
  chipText: { fontSize: 12, color: '#94a3b8', fontWeight: '600' },
  chipTextActive: { color: '#052e16', fontWeight: '700' },
  chatBox: { maxHeight: 260, backgroundColor: '#090d16', borderRadius: 10, padding: 10 },
  msgBubble: { padding: 10, borderRadius: 10, marginBottom: 6, maxWidth: '80%' },
  userMsg: { backgroundColor: '#10b981', alignSelf: 'flex-end' },
  botMsg: { backgroundColor: '#1e293b', alignSelf: 'flex-start' },
  msgText: { color: '#fff', fontSize: 13 },
  badge: { fontSize: 10, fontWeight: '700', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 10 },
  badgeOk: { backgroundColor: '#052e16', color: '#86efac' },
  badgeWarn: { backgroundColor: '#451a03', color: '#fcd34d' }
});
