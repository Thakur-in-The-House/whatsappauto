const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9\s\-()]{7,18}$/;

function validateStepInput(input, validation = 'any') {
  const val = String(input ?? '').trim();
  if (!val && validation !== 'any') return { valid: false, error: 'Please enter a valid response.' };
  if (validation === 'text' && val.length < 2) return { valid: false, error: 'Please enter at least 2 characters.' };
  if (validation === 'email' && !EMAIL_RE.test(val)) return { valid: false, error: 'Please enter a valid email address.' };
  if (validation === 'phone') {
    const digits = val.replace(/\D/g, '');
    if (!PHONE_RE.test(val) || digits.length < 7 || digits.length > 15) {
      return { valid: false, error: 'Please enter a valid phone number.' };
    }
  }
  return { valid: true, value: val };
}

function interpolate(text, vars) {
  return String(text || '').replace(/\{\{([^}]+)\}\}/g, (m, k) => {
    const key = k.trim();
    return vars[key] !== undefined ? String(vars[key]) : m;
  });
}

async function processMobileMessage(store, phoneNumber, text, onFlowComplete) {
  const { flow, settings, sessions } = store.state;
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();

  let session = sessions[phoneNumber];
  if (!session) {
    const matches = (flow.triggerKeywords || ['hi']).some(
      (kw) => lower === kw.toLowerCase() || lower.startsWith(kw.toLowerCase() + ' ')
    );
    if (!matches) {
      return { replies: [settings.fallbackMessage || 'Send "hi" to start.'], completed: false };
    }
    session = { stepIndex: 0, collected: {}, updatedAt: Date.now() };
    sessions[phoneNumber] = session;
  }

  const steps = flow.steps || [];
  const replies = [];
  const currentStep = steps[session.stepIndex];

  // If currently waiting on a question step, validate answer
  if (currentStep && currentStep.type === 'question' && session.awaitingReply) {
    const check = validateStepInput(trimmed, currentStep.validation);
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
    const msg = interpolate(step.text, vars);
    replies.push(msg);

    if (step.type === 'question') {
      session.awaitingReply = true;
      session.updatedAt = Date.now();
      store.save();
      return { replies, completed: false };
    }

    session.stepIndex += 1;
  }

  // Flow completed!
  const submission = {
    id: Date.now(),
    phoneNumber,
    collected: { ...session.collected },
    sheetSynced: false,
    completedAt: new Date().toISOString()
  };
  store.state.submissions.push(submission);
  delete sessions[phoneNumber];
  store.save();

  if (typeof onFlowComplete === 'function') {
    await onFlowComplete(submission);
  }

  return { replies, completed: true, submission };
}

module.exports = { processMobileMessage, validateStepInput, interpolate };
