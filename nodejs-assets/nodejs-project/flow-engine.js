const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9\s\-()]{7,18}$/;
const COORDS_RE = /(-?\d{1,3}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/;

function validateStepInput(input, validation = 'any') {
  // Structured location payload from Baileys
  if (input && typeof input === 'object' && input.type === 'location') {
    const coords = `${input.latitude}, ${input.longitude}`;
    if (validation === 'location' || validation === 'any' || validation === 'text') {
      return { valid: true, value: coords };
    }
  }

  // Structured media payload (image, video, pdf, document) from Baileys
  if (input && typeof input === 'object' && input.type === 'media') {
    const tag = String(input.mediaType || 'file').toUpperCase();
    const label = `[${tag}: ${input.fileName}]`;
    if (validation === 'file' || validation === 'any' || validation === 'text') {
      return { valid: true, value: label };
    }
  }

  const val = String((typeof input === 'object' ? input?.text : input) ?? '').trim();

  if (validation === 'location') {
    const m = val.match(COORDS_RE);
    if (m) return { valid: true, value: `${m[1]}, ${m[2]}` };
    return { valid: false, error: '📍 Please share your WhatsApp Location (tap 📎 → Location).' };
  }

  if (validation === 'file') {
    return { valid: false, error: '📎 Please send an Image, Video, PDF, or File.' };
  }

  if (!val && validation !== 'any') return { valid: false, error: 'Please enter a valid response.' };
  if (validation === 'text' && val.length < 2) return { valid: false, error: 'Please enter at least 2 characters.' };
  if (validation === 'email' && !EMAIL_RE.test(val)) return { valid: false, error: '❌ Please enter a valid email address.' };
  if (validation === 'phone') {
    const digits = val.replace(/\D/g, '');
    if (!PHONE_RE.test(val) || digits.length < 7 || digits.length > 15) {
      return { valid: false, error: '❌ Please enter a valid phone number.' };
    }
  }
  if (validation === 'number' && !/^\d+$/.test(val)) {
    return { valid: false, error: '❌ Please enter a number.' };
  }
  return { valid: true, value: val };
}

function interpolate(text, vars) {
  return String(text || '').replace(/\{\{([^}]+)\}\}/g, (_, k) => {
    const key = k.trim();
    if (vars[key] !== undefined && vars[key] !== '') return String(vars[key]);
    const match = Object.keys(vars).find((vk) => vk.toLowerCase() === key.toLowerCase());
    return match && vars[match] ? String(vars[match]) : '';
  });
}

function buildStepReply(step, vars) {
  const text = interpolate(step.text || '', vars);
  if (step.mediaType && step.mediaType !== 'none') {
    return {
      text,
      mediaType: step.mediaType,
      mediaUrl: step.mediaUrl || '',
      latitude: step.latitude || '',
      longitude: step.longitude || '',
      locationName: step.locationName || ''
    };
  }
  return text;
}

function buildVerificationMessage(flow, collected) {
  const nameKey = Object.keys(collected).find((k) => k.toLowerCase().includes('name'));
  const greeting = nameKey && collected[nameKey] ? `Hey ${collected[nameKey]}, ` : 'Hey, ';
  const editableSteps = (flow.steps || []).filter((s) => s.type === 'question' || s.saveAs);
  const lines = editableSteps.map((s, idx) => {
    const field = s.saveAs || s.id;
    return `${idx + 1}. *${field}*: ${collected[field] || '-'}`;
  });

  return (
    `${greeting}please verify your details:\n\n` +
    `${lines.join('\n')}\n\n` +
    `Reply *OK* if all details are correct.\n` +
    `If something is wrong, reply with the *number* or *field name* (e.g. *1* or *${editableSteps[0]?.saveAs || 'name'}*) to update it.`
  );
}

async function completeFlow(store, phoneNumber, session, onFlowComplete) {
  const submission = {
    id: Date.now(),
    phoneNumber,
    collected: { ...session.collected },
    sheetSynced: false,
    sheetError: null,
    completedAt: new Date().toISOString()
  };
  store.state.submissions.push(submission);
  delete store.state.sessions[phoneNumber];
  store.save();

  if (typeof onFlowComplete === 'function') {
    await onFlowComplete(submission);
  }
  return submission;
}

async function processMobileMessage(store, phoneNumber, input, onFlowComplete) {
  const { flow, settings, sessions } = store.state;
  const rawText = typeof input === 'object' ? (input?.text || '') : String(input || '');
  const trimmed = rawText.trim();
  const lower = trimmed.toLowerCase();
  const steps = flow.steps || [];

  if (steps.length === 0) {
    return { replies: ['Bot is not configured yet. Please add questions in the app.'], completed: false };
  }

  let session = sessions[phoneNumber];
  if (!session) {
    session = { stepIndex: 0, collected: {}, updatedAt: Date.now() };
    sessions[phoneNumber] = session;
  }

  // Handle verification & correction state
  if (session.awaitingConfirmation) {
    if (/^(ok|okay|yes|y|confirm|confirmed|correct|done|all ok|haan|ha|thik|sahi)$/.test(lower)) {
      const submission = await completeFlow(store, phoneNumber, session, onFlowComplete);
      const vars = { ...settings, ...submission.collected, phone_number: phoneNumber };
      const doneMsg = flow.completionMessage || '✅ Thank you {{name}}! Your details have been saved.';
      return { replies: [interpolate(doneMsg, vars)], completed: true, submission };
    }

    const editableSteps = steps.filter((s) => s.type === 'question' || s.saveAs);
    let targetIdx = -1;
    const numMatch = lower.match(/\b(\d+)\b/);
    if (numMatch) {
      const n = parseInt(numMatch[1], 10) - 1;
      if (n >= 0 && n < editableSteps.length) {
        targetIdx = steps.indexOf(editableSteps[n]);
      }
    }
    if (targetIdx === -1) {
      const matched = editableSteps.find((s) => {
        const field = (s.saveAs || s.id || '').toLowerCase();
        return field && lower.includes(field);
      });
      if (matched) targetIdx = steps.indexOf(matched);
    }

    if (targetIdx !== -1) {
      session.awaitingConfirmation = false;
      session.editingStepIndex = targetIdx;
      session.updatedAt = Date.now();
      store.save();
      const step = steps[targetIdx];
      const vars = { ...settings, ...session.collected, phone_number: phoneNumber };
      return {
        replies: [`Okay, let's update *${step.saveAs || step.id}*.\n\n${interpolate(step.text, vars)}`],
        completed: false
      };
    }

    return {
      replies: [
        `Please reply *OK* if everything is correct, or reply with the *number* / *field name* that is wrong.`
      ],
      completed: false
    };
  }

  // Handle editing a single wrong field
  if (typeof session.editingStepIndex === 'number') {
    const editStep = steps[session.editingStepIndex];
    if (!editStep) {
      session.editingStepIndex = null;
      session.awaitingConfirmation = true;
      store.save();
      return { replies: [buildVerificationMessage(flow, session.collected)], completed: false };
    }
    const check = validateStepInput(input, editStep.validation);
    if (!check.valid) {
      return { replies: [check.error], completed: false };
    }
    session.collected[editStep.saveAs || editStep.id] = check.value;
    session.editingStepIndex = null;
    session.awaitingConfirmation = true;
    session.updatedAt = Date.now();
    store.save();
    return { replies: [buildVerificationMessage(flow, session.collected)], completed: false };
  }

  const replies = [];
  const currentStep = steps[session.stepIndex];

  // Validate answer if currently waiting on a question step
  if (currentStep && currentStep.type === 'question' && session.awaitingReply) {
    const check = validateStepInput(input, currentStep.validation);
    if (!check.valid) {
      return { replies: [check.error], completed: false };
    }
    session.collected[currentStep.saveAs || currentStep.id] = check.value;
    session.awaitingReply = false;
    session.stepIndex += 1;
  }

  // Advance through consecutive message steps until next question or end
  while (session.stepIndex < steps.length) {
    const step = steps[session.stepIndex];
    const vars = { ...settings, ...session.collected, phone_number: phoneNumber };
    replies.push(buildStepReply(step, vars));

    if (step.type === 'question') {
      session.awaitingReply = true;
      session.updatedAt = Date.now();
      store.save();
      return { replies, completed: false };
    }

    session.stepIndex += 1;
  }

  // Ask customer to verify all collected details before saving
  const hasQuestions = steps.some((s) => s.type === 'question' || s.saveAs);
  if (hasQuestions && flow.confirmBeforeSave !== false) {
    session.awaitingConfirmation = true;
    session.updatedAt = Date.now();
    store.save();
    replies.push(buildVerificationMessage(flow, session.collected));
    return { replies, completed: false };
  }

  const submission = await completeFlow(store, phoneNumber, session, onFlowComplete);
  return { replies, completed: true, submission };
}

module.exports = { processMobileMessage, validateStepInput, interpolate };
