import React, { useEffect, useState, useRef } from 'react';
import {
  SafeAreaView,
  ScrollView,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  NativeModules,
  StyleSheet,
  Alert,
  Platform,
  StatusBar,
  ActivityIndicator,
  DeviceEventEmitter,
  AppState
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import WABotEngine from './src/engine/WABotEngine';

const { WABotService } = NativeModules;
const SUPER_ADMIN_URL = 'https://admin.yourdomain.com'; // Change to your deployed Super Admin URL

const engine = new WABotEngine();

export default function App() {
  const [tab, setTab] = useState('home');
  const [status, setStatus] = useState(engine.getStatus());
  const [loading, setLoading] = useState(true);

  // Activation
  const [adminUrl, setAdminUrl] = useState(SUPER_ADMIN_URL);
  const [customerId, setCustomerId] = useState('');
  const [licenseKey, setLicenseKey] = useState('');
  const [whatsappNumber, setWhatsappNumber] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Questions
  const [flow, setFlow] = useState({ steps: [] });
  const [newQuestionText, setNewQuestionText] = useState('');
  const [newFieldName, setNewFieldName] = useState('');
  const [newValidation, setNewValidation] = useState('text');

  // Sheets
  const [sheetId, setSheetId] = useState('');
  const [saJson, setSaJson] = useState('');

  // Data
  const [submissions, setSubmissions] = useState([]);

  // WhatsApp Notification Auto-Reply
  const [notifAccessEnabled, setNotifAccessEnabled] = useState(false);
  const [autoReplyEnabled, setAutoReplyEnabled] = useState(true);

  async function refreshNotifPermission() {
    if (Platform.OS === 'android' && WABotService?.isNotificationListenerEnabled) {
      try {
        const enabled = await WABotService.isNotificationListenerEnabled();
        setNotifAccessEnabled(Boolean(enabled));
        engine.waStatus = enabled && autoReplyEnabled ? 'connected' : 'disconnected';
      } catch {}
    }
  }

  // ─── Startup ───
  useEffect(() => {
    (async () => {
      await engine.load(AsyncStorage);
      const savedAdminUrl = engine.state.settings?.adminUrl || SUPER_ADMIN_URL;
      setAdminUrl(savedAdminUrl);
      const savedAutoReply = engine.state.settings?.autoReplyEnabled !== false;
      setAutoReplyEnabled(savedAutoReply);
      setFlow(engine.state.flow);
      setSubmissions(engine.state.submissions);
      setStatus(engine.getStatus());
      setLoading(false);

      // Start foreground service to keep app alive
      if (Platform.OS === 'android') {
        WABotService?.startAlwaysOnService();
        WABotService?.setAutoReplyEnabled?.(savedAutoReply);
        await refreshNotifPermission();
      }

      // Start heartbeat if licensed
      if (engine.state.license.token) {
        engine.startHeartbeat(savedAdminUrl);
      }
    })();

    // Re-check Notification Access when returning from Android Settings
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        refreshNotifPermission();
      }
    });

    // Per-chat sequential queue so multiple users never mix or race
    const chatQueues = {};
    const waSub = DeviceEventEmitter.addListener('onWhatsAppMessage', (event) => {
      const chatKey = event?.chatId || event?.replyId || event?.sender;
      if (!chatKey || !event?.replyId || !event?.text) return;
      if (!engine.verifyLicense().valid) return;
      if (engine.state.settings?.autoReplyEnabled === false) return;

      const prev = chatQueues[chatKey] || Promise.resolve();
      chatQueues[chatKey] = prev
        .then(async () => {
          const result = engine.processMessage(chatKey, event.text, event.sender);
          const delayMs = Number(engine.state.settings?.replyDelayMs || 800);
          for (const reply of result.replies || []) {
            await new Promise((r) => setTimeout(r, delayMs));
            try {
              await WABotService?.sendWhatsAppReply(event.replyId, reply);
            } catch (err) {
              engine.logError('whatsapp_reply', err?.message || 'Reply failed');
            }
          }
          engine.waStatus = 'connected';
          setSubmissions([...engine.state.submissions]);
          await saveState();
        })
        .catch((err) => {
          engine.logError('chat_queue', err?.message || 'Queue error');
        });
    });

    // Refresh status every 3 seconds
    const timer = setInterval(() => {
      setStatus(engine.getStatus());
    }, 3000);
    return () => {
      clearInterval(timer);
      appStateSub.remove();
      waSub.remove();
    };
  }, []);

  // ─── Auto-save state changes ───
  async function saveState() {
    await engine.save(AsyncStorage);
    setStatus(engine.getStatus());
  }

  // ─── Activation ───
  async function handleActivate() {
    setErrorMsg('');
    let targetUrl = adminUrl.trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\/+$/, '');
    if (targetUrl && !/^https?:\/\//i.test(targetUrl)) {
      targetUrl = `https://${targetUrl}`;
    }
    setAdminUrl(targetUrl);
    try {
      const data = await engine.activate(targetUrl, {
        customerId: customerId.trim(),
        licenseKey: licenseKey.trim(),
        whatsappNumber: whatsappNumber.trim()
      });
      engine.state.settings = { ...engine.state.settings, adminUrl: targetUrl };
      await saveState();
      engine.startHeartbeat(targetUrl);
      Alert.alert('✅ Activated!', `Welcome, ${data.customer?.businessName || 'Customer'}!`);
    } catch (err) {
      setErrorMsg(err.message);
    }
  }

  // ─── Add Question ───
  function addQuestion() {
    if (!newQuestionText.trim()) return;
    const step = {
      id: `q_${Date.now()}`,
      type: 'question',
      text: newQuestionText.trim(),
      saveAs: newFieldName.trim() || `field_${(flow.steps?.length || 0) + 1}`,
      validation: newValidation
    };
    const updated = { ...flow, steps: [...(flow.steps || []), step] };
    engine.state.flow = updated;
    setFlow(updated);
    setNewQuestionText('');
    setNewFieldName('');
    saveState();
  }

  function removeQuestion(id) {
    const updated = { ...flow, steps: flow.steps.filter(s => s.id !== id) };
    engine.state.flow = updated;
    setFlow(updated);
    saveState();
  }

  // ─── Save Sheets Config ───
  async function saveSheets() {
    setErrorMsg('');
    try {
      const credentials = JSON.parse(saJson);
      engine.state.sheets = {
        ...engine.state.sheets,
        spreadsheetId: sheetId.trim(),
        credentials
      };
      await saveState();
      Alert.alert('✅ Saved', 'Google Sheets config saved!');
    } catch (err) {
      setErrorMsg(`Invalid JSON: ${err.message}`);
    }
  }

  // ─── Simulate incoming message (for testing without WhatsApp) ───
  const [testPhone, setTestPhone] = useState('919999999999');
  const [testMsg, setTestMsg] = useState('');
  const [testReplies, setTestReplies] = useState([]);

  function handleTestMessage() {
    if (!testMsg.trim()) return;
    const result = engine.processMessage(testPhone, testMsg.trim());
    setTestReplies(prev => [
      ...prev,
      { from: 'user', text: testMsg.trim() },
      ...result.replies.map(r => ({ from: 'bot', text: r }))
    ]);
    setTestMsg('');
    setSubmissions([...engine.state.submissions]);
    saveState();
  }

  if (loading) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.loadingBox}>
          <ActivityIndicator size="large" color="#128C7E" />
          <Text style={styles.loadingText}>Loading WABot Pro...</Text>
        </View>
      </SafeAreaView>
    );
  }

  // ─── Activation Screen ───
  if (!status.licenseValid) {
    return (
      <SafeAreaView style={styles.container}>
        <StatusBar backgroundColor="#0f172a" barStyle="light-content" />
        <ScrollView contentContainerStyle={styles.card}>
          <Text style={styles.logoText}>📱 WABot Pro</Text>
          <Text style={styles.title}>Activate Your Bot</Text>
          <Text style={styles.subtitle}>
            {status.lockReason || 'Enter your Customer ID, License Key & WhatsApp Number.'}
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
            placeholder="Customer ID (e.g. CUST-1042)"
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
        </ScrollView>
      </SafeAreaView>
    );
  }

  // ─── Main App ───
  return (
    <SafeAreaView style={styles.container}>
      <StatusBar backgroundColor="#0f172a" barStyle="light-content" />

      {/* Navigation */}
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
              if (key === 'data') setSubmissions([...engine.state.submissions]);
            }}
          >
            <Text style={styles.navText}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {/* HOME TAB */}
        {tab === 'home' && (
          <View style={styles.card}>
            <Text style={styles.logoText}>📱 WABot Pro Mobile</Text>
            <View style={styles.statsRow}>
              <View style={styles.statBox}>
                <Text style={styles.statNum}>{status.submissionsCount}</Text>
                <Text style={styles.statLabel}>Leads</Text>
              </View>
              <View style={styles.statBox}>
                <Text style={styles.statNum}>{status.activeSessions}</Text>
                <Text style={styles.statLabel}>Active Chats</Text>
              </View>
              <View style={styles.statBox}>
                <Text style={[styles.statNum, { color: '#128C7E' }]}>
                  {flow.steps?.length || 0}
                </Text>
                <Text style={styles.statLabel}>Questions</Text>
              </View>
            </View>
            <Text style={styles.subtitle}>
              License: ✅ Valid • Engine v{status.engineVersion}
            </Text>
            <View style={styles.stepBox}>
              <Text style={styles.stepType}>WHATSAPP AUTO-REPLY</Text>
              <Text style={styles.stepText}>
                {!notifAccessEnabled
                  ? '⚠️ Notification Access needed to read & reply to WhatsApp'
                  : autoReplyEnabled
                  ? '🟢 Active — Replying to WhatsApp & WA Business with your saved Flow'
                  : '⏸️ Paused — Tap Resume below to enable'}
              </Text>
            </View>
            {Platform.OS === 'android' && !notifAccessEnabled && (
              <TouchableOpacity
                style={styles.btnPrimary}
                onPress={() => WABotService?.openNotificationListenerSettings()}
              >
                <Text style={styles.btnText}>🔔 Enable WhatsApp Notification Access</Text>
              </TouchableOpacity>
            )}
            {Platform.OS === 'android' && (
              <TouchableOpacity
                style={autoReplyEnabled ? styles.btnSecondary : styles.btnPrimary}
                onPress={async () => {
                  const next = !autoReplyEnabled;
                  setAutoReplyEnabled(next);
                  engine.state.settings = { ...engine.state.settings, autoReplyEnabled: next };
                  WABotService?.setAutoReplyEnabled?.(next);
                  engine.waStatus = notifAccessEnabled && next ? 'connected' : 'disconnected';
                  await saveState();
                }}
              >
                <Text style={autoReplyEnabled ? styles.btnSecText : styles.btnText}>
                  {autoReplyEnabled ? '⏸️ Pause WhatsApp Auto-Reply' : '▶️ Resume WhatsApp Auto-Reply'}
                </Text>
              </TouchableOpacity>
            )}
            {Platform.OS === 'android' && (
              <TouchableOpacity
                style={styles.btnSecondary}
                onPress={() => WABotService?.requestBatteryOptimizationExemption()}
              >
                <Text style={styles.btnSecText}>🔋 Enable Unrestricted Battery</Text>
              </TouchableOpacity>
            )}
          </View>
        )}

        {/* QUESTIONS TAB */}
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
                    #{idx + 1} • {s.validation?.toUpperCase() || 'TEXT'} → {s.saveAs}
                  </Text>
                  <TouchableOpacity onPress={() => removeQuestion(s.id)}>
                    <Text style={{ color: '#dc2626', fontWeight: '700' }}>✕</Text>
                  </TouchableOpacity>
                </View>
                <Text style={styles.stepText}>{s.text}</Text>
              </View>
            ))}
            <View style={styles.divider} />
            <Text style={styles.subtitle}>Add New Question:</Text>
            <TextInput
              style={styles.input}
              placeholder="Question text (e.g. What is your name?)"
              placeholderTextColor="#94a3b8"
              value={newQuestionText}
              onChangeText={setNewQuestionText}
            />
            <TextInput
              style={styles.input}
              placeholder="Save as field name (e.g. name, email)"
              placeholderTextColor="#94a3b8"
              value={newFieldName}
              onChangeText={setNewFieldName}
            />
            <View style={styles.validationRow}>
              {['text', 'email', 'phone', 'number'].map(v => (
                <TouchableOpacity
                  key={v}
                  style={[styles.validChip, newValidation === v && styles.validChipActive]}
                  onPress={() => setNewValidation(v)}
                >
                  <Text style={[styles.validChipText, newValidation === v && { color: '#fff' }]}>
                    {v}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <TouchableOpacity style={styles.btnPrimary} onPress={addQuestion}>
              <Text style={styles.btnText}>+ Add Question</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* TEST TAB — Simulate conversations */}
        {tab === 'test' && (
          <View style={styles.card}>
            <Text style={styles.title}>💬 Test Bot Conversation</Text>
            <Text style={styles.subtitle}>Simulate an incoming message to test your flow.</Text>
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
              onPress={() => { setTestReplies([]); engine.state.sessions = {}; }}
            >
              <Text style={styles.btnSecText}>🗑️ Clear Chat & Reset Sessions</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* LEADS TAB */}
        {tab === 'data' && (
          <View style={styles.card}>
            <Text style={styles.title}>📊 Collected Leads ({submissions.length})</Text>
            {submissions.length === 0 && (
              <Text style={styles.subtitle}>No leads yet. Test the bot or wait for real messages.</Text>
            )}
            {submissions.slice(0, 50).map(sub => (
              <View key={sub.id} style={styles.stepBox}>
                <Text style={styles.stepType}>
                  📱 +{sub.phoneNumber} • {sub.sheetSynced ? '✅ Synced' : '⏳ Pending'}
                </Text>
                <Text style={styles.stepText}>
                  {Object.entries(sub.collected).map(([k, v]) => `${k}: ${v}`).join(' • ')}
                </Text>
                <Text style={{ fontSize: 10, color: '#94a3b8', marginTop: 2 }}>{sub.completedAt}</Text>
              </View>
            ))}
          </View>
        )}

        {/* SHEETS TAB */}
        {tab === 'sheets' && (
          <View style={styles.card}>
            <Text style={styles.title}>📋 Google Sheets Sync</Text>
            <Text style={styles.subtitle}>
              Connect to Google Sheets to auto-sync collected leads.
            </Text>
            {errorMsg ? <Text style={styles.error}>{errorMsg}</Text> : null}
            <TextInput
              style={styles.input}
              placeholder="Spreadsheet ID (from the Google Sheet URL)"
              placeholderTextColor="#94a3b8"
              value={sheetId}
              onChangeText={setSheetId}
            />
            <TextInput
              style={[styles.input, { height: 120, textAlignVertical: 'top' }]}
              multiline
              placeholder="Paste entire Service Account JSON here..."
              placeholderTextColor="#94a3b8"
              value={saJson}
              onChangeText={setSaJson}
            />
            <TouchableOpacity style={styles.btnPrimary} onPress={saveSheets}>
              <Text style={styles.btnText}>💾 Save Sheets Config</Text>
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
  statNum: { fontSize: 28, fontWeight: '800', color: '#f8fafc' },
  statLabel: { fontSize: 11, color: '#94a3b8', marginTop: 2 },
  stepBox: { padding: 12, backgroundColor: '#0f172a', borderRadius: 10, gap: 4 },
  stepType: { fontSize: 11, fontWeight: '700', color: '#128C7E' },
  stepText: { fontSize: 13, color: '#e2e8f0', marginTop: 2 },
  divider: { height: 1, backgroundColor: '#334155', marginVertical: 4 },
  validationRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  validChip: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 20, borderWidth: 1, borderColor: '#334155' },
  validChipActive: { backgroundColor: '#128C7E', borderColor: '#128C7E' },
  validChipText: { fontSize: 12, color: '#94a3b8', fontWeight: '600' },
  chatBox: { maxHeight: 300, backgroundColor: '#0f172a', borderRadius: 10, padding: 10 },
  msgBubble: { padding: 10, borderRadius: 10, marginBottom: 6, maxWidth: '80%' },
  userMsg: { backgroundColor: '#128C7E', alignSelf: 'flex-end' },
  botMsg: { backgroundColor: '#334155', alignSelf: 'flex-start' },
  msgText: { color: '#fff', fontSize: 14 }
});
