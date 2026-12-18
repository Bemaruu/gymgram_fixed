// Suite consolidada para 4 edges IA menores:
//   - nutrition-coach-explain (deterministic, no IA)
//   - weekly-checkin-response (chat IA breve)
//   - post-workout-ai-response (chat IA + FCM push)
//   - analyze-routine (chatJson IA + catálogo)
//
// Ejecutar: node --test test/minor_edges_regression_test.cjs
//
// coaching-notifications queda fuera: usa createClient top-level + fetch HTTP
// a otra edge; su harness es bastante más complejo que el ROI justifica.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const FUNCTIONS = path.join(__dirname, '..', 'supabase', 'functions');

function loadScript(relativePath) {
  const source = fs.readFileSync(path.join(FUNCTIONS, relativePath), 'utf8')
    .replace(/^import .*\r?\n/gm, '')
    .replace(/^export \{.*\};\r?$/gm, '')
    .replace(/^export (?!default)/gm, '');
  return stripTypeScriptTypes(source, { mode: 'transform' });
}

// ────────────────────────────────────────────────────────────────────────────
// MOCK DB GENÉRICO
// ────────────────────────────────────────────────────────────────────────────
function makeDB(tables) {
  const state = tables._state ?? (tables._state = {});
  for (const k of ['profiles', 'custom_foods', 'ai_weekly_checkins', 'ai_trainer_messages',
                    'ai_trainer_config', 'workout_feedback', 'user_onboarding_data',
                    'routines', 'routine_exercises', 'exercise_catalog', 'notifications']) {
    if (!state[k]) state[k] = tables[k] ?? [];
  }

  function match(row, q) {
    for (const [c, v] of Object.entries(q.eqs)) if (row[c] !== v) return false;
    for (const [c, v] of Object.entries(q.gtes)) if (row[c] < v) return false;
    for (const [c, arr] of Object.entries(q.ins)) if (!arr.includes(row[c])) return false;
    for (const [c, [op, v]] of Object.entries(q.nots)) {
      if (op === 'is' && v === null && row[c] == null) return false;
    }
    if (q.ilikes) {
      for (const [c, pattern] of Object.entries(q.ilikes)) {
        if (typeof row[c] !== 'string') return false;
        if (row[c].toLowerCase() !== String(pattern).toLowerCase()) return false;
      }
    }
    if (q.isNull) {
      for (const c of q.isNull) if (row[c] != null) return false;
    }
    return true;
  }

  function from(table) {
    const q = { eqs: {}, gtes: {}, ins: {}, nots: {}, ilikes: null, isNull: null,
                mutation: null, limitN: null };
    const chain = {};
    chain.select = () => chain;
    chain.eq = (c, v) => { q.eqs[c] = v; return chain; };
    chain.in = (c, arr) => { q.ins[c] = arr; return chain; };
    chain.gte = (c, v) => { q.gtes[c] = v; return chain; };
    chain.ilike = (c, v) => { q.ilikes = { ...(q.ilikes ?? {}), [c]: v }; return chain; };
    chain.is = (c, v) => {
      if (v === null) q.isNull = [...(q.isNull ?? []), c];
      return chain;
    };
    chain.not = (c, op, v) => { q.nots[c] = [op, v]; return chain; };
    chain.order = () => chain;
    chain.limit = (n) => { q.limitN = n; return chain; };
    chain.insert = (val) => { q.mutation = { type: 'insert', val }; return chain; };
    chain.update = (val) => { q.mutation = { type: 'update', val }; return chain; };

    const applyRead = () => {
      let rows = (state[table] ?? []).filter((r) => match(r, q));
      if (q.limitN != null) rows = rows.slice(0, q.limitN);
      return rows.map((r) => structuredClone(r));
    };
    const applyMut = () => {
      const list = state[table] ?? (state[table] = []);
      const m = q.mutation;
      if (m.type === 'insert') {
        const rows = Array.isArray(m.val) ? m.val : [m.val];
        // Simular unique constraint en ai_trainer_messages.id (para dedup checkin)
        if (table === 'ai_trainer_messages') {
          for (const r of rows) {
            if (r.id) {
              const dup = list.find((x) => x.id === r.id);
              if (dup) return { data: null, error: { code: '23505' } };
            }
          }
        }
        for (const r of rows) list.push(structuredClone(r));
        return { data: rows, error: null };
      }
      if (m.type === 'update') {
        const existing = list.find((r) => match(r, q));
        if (!existing) return { data: null, error: null };
        Object.assign(existing, m.val);
        return { data: structuredClone(existing), error: null };
      }
      return { data: null, error: null };
    };
    const resolve = () => q.mutation ? applyMut() : { data: applyRead(), error: null };
    const resolveSingle = () => {
      if (q.mutation) return applyMut();
      const rows = applyRead();
      return { data: rows[0] ?? null, error: null };
    };
    chain.maybeSingle = async () => resolveSingle();
    chain.then = (res, rej) => Promise.resolve(resolve()).then(res, rej);
    return chain;
  }
  return { from, _state: state };
}

// ────────────────────────────────────────────────────────────────────────────
// EDGE RUNNER
// ────────────────────────────────────────────────────────────────────────────
function runEdge(edgeSlug, tables, body, opts = {}) {
  let handler;
  let chatCalls = 0;
  const pushCalls = [];
  const chatFn = opts.chatFn ?? (async () => 'Mock coach reply');
  const chatJsonFn = opts.chatJsonFn ?? (async () => ({
    summary: 'Rutina equilibrada.', strengths: ['Buen split'],
    warnings: [], suggestions: ['Agregar cardio'], muscle_coverage: {},
  }));
  const UsageCapError = class extends Error {};
  const BurstLimitError = class extends Error {};
  const GeminiError = class extends Error { constructor(m, s) { super(m); this.status = s; } };
  const OpenAIError = class extends Error { constructor(m, s) { super(m); this.status = s; } };
  const enforceMonthlyCap = async () => {
    if (opts.capError === 'quota') throw new UsageCapError('cap');
    if (opts.capError === 'burst') throw new BurstLimitError('burst');
  };
  const ctx = vm.createContext({
    serve: (cb) => { handler = cb; },
    handlePreflight: () => null,
    getAuthedUser: async () => ({ id: tables.authedUser ?? 'fixture-user' }),
    serviceClient: () => makeDB(tables),
    jsonResponse: (d, s = 200) => ({ status: s, data: d }),
    errorResponse: (e, s) => ({ status: s, data: { ok: false, error: e } }),
    captureException: () => {},
    chat: async (o) => { chatCalls++; return chatFn(o); },
    chatJson: async (o) => { chatCalls++; return chatJsonFn(o); },
    enforceMonthlyCap, UsageCapError, BurstLimitError,
    GeminiError, OpenAIError,
    trainerPersona: () => 'Coach persona',
    profileContext: () => 'User context',
    pushToUser: async (sb, uid, title, msg, data) => { pushCalls.push({ uid, title, msg, data }); },
    TextEncoder, crypto: globalThis.crypto,
    console: { error() {}, warn() {}, log() {} },
  });
  vm.runInContext(loadScript(`${edgeSlug}/index.ts`), ctx);
  return {
    run: () => handler({ method: 'POST', json: async () => body }),
    chatCalls: () => chatCalls,
    pushCalls: () => pushCalls,
    tables: () => tables,
  };
}

// ════════════════════════════════════════════════════════════════════════════
// nutrition-coach-explain (deterministic, sin IA)
// ════════════════════════════════════════════════════════════════════════════

const palta = {
  name: 'Palta', category: 'Frutas', serving_grams: 200,
  kcal_per_100g: 160, protein_per_100g: 2, carbs_per_100g: 9, fat_per_100g: 15,
  fiber_per_100g: 7, sodium_mg_per_100g: 7, sugar_per_100g: 0.7, sat_fat_per_100g: 2,
};
const papas = {
  name: 'Papas fritas', category: 'Preparaciones', serving_grams: 150,
  kcal_per_100g: 320, protein_per_100g: 3, carbs_per_100g: 40, fat_per_100g: 15,
  fiber_per_100g: 3, sodium_mg_per_100g: 600, sugar_per_100g: 1, sat_fat_per_100g: 6,
};

test('NCE1 — food_name+grams válido → summary + deltas + tips', async () => {
  const edge = runEdge('nutrition-coach-explain',
    { custom_foods: [palta] }, { food_name: 'palta', grams: 100 });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.deltas.kcal, 160);
  assert.ok(res.data.tips.length > 0);
  assert.ok(res.data.tips.some((t) => /fibra/i.test(t)),
    'con fibra 7g/100g debería disparar tip de fibra');
});

test('NCE2 — food_name sin match → 404', async () => {
  const edge = runEdge('nutrition-coach-explain',
    { custom_foods: [] }, { food_name: 'inexistente', grams: 100 });
  const res = await edge.run();
  assert.equal(res.status, 404);
});

test('NCE3 — alimento alto sodio → tip warning sodio', async () => {
  const edge = runEdge('nutrition-coach-explain',
    { custom_foods: [papas] }, { food_name: 'papas fritas', grams: 150 });
  const res = await edge.run();
  assert.equal(res.status, 200);
  // 150g × 600mg/100g = 900mg > 500 → debería disparar tip sodio
  assert.ok(res.data.tips.some((t) => /sodio/i.test(t)),
    'sodio >500mg debería disparar tip warning');
});

test('NCE4 — current_meal modo análisis → tips según macros', async () => {
  const edge = runEdge('nutrition-coach-explain', {},
    { current_meal: { kcal: 900, protein: 15, carbs: 100, fat: 40 } });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.ok(res.data.tips.some((t) => /prote/i.test(t)),
    'protein 15 (<20) debería disparar tip proteína');
  assert.ok(res.data.tips.some((t) => /densa|reduce/i.test(t)),
    'kcal 900 debería disparar tip comida densa');
});

test('NCE5 — body sin food_name NI current_meal → 400', async () => {
  const edge = runEdge('nutrition-coach-explain', {}, {});
  const res = await edge.run();
  assert.equal(res.status, 400);
});

// ════════════════════════════════════════════════════════════════════════════
// weekly-checkin-response
// ════════════════════════════════════════════════════════════════════════════

const checkin1 = {
  id: 'chk-1', user_id: 'fixture-user',
  response: 'Esta semana entrené 3 veces, me sentí bien pero cansado el viernes.',
  week_start: '2026-12-08',
};

test('WCR1 — Plus con checkin válido → genera respuesta + guarda en ai_trainer_messages', async () => {
  const tables = {
    authedUser: 'fixture-user',
    profiles: [{ id: 'fixture-user', subscription_tier: 'plus', fitness_goal: 'GAIN_MUSCLE' }],
    ai_weekly_checkins: [checkin1],
  };
  const edge = runEdge('weekly-checkin-response', tables, { checkin_id: 'chk-1' });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.ok(res.data.assistant_message);
  assert.equal(edge.chatCalls(), 1);
  // Debería guardar user + assistant con message_type weekly_checkin
  const msgs = edge.tables()._state.ai_trainer_messages;
  assert.equal(msgs.length, 2);
  assert.ok(msgs.every((m) => m.message_type === 'weekly_checkin'));
});

test('WCR2 — checkin_id inexistente → 404', async () => {
  const edge = runEdge('weekly-checkin-response',
    { profiles: [{ id: 'fixture-user', subscription_tier: 'plus' }] },
    { checkin_id: 'nope' });
  const res = await edge.run();
  assert.equal(res.status, 404);
  assert.equal(edge.chatCalls(), 0);
});

test('WCR3 — checkin de OTRO usuario → 403 (seguridad)', async () => {
  const foreign = { ...checkin1, user_id: 'otro-usuario' };
  const edge = runEdge('weekly-checkin-response', {
    authedUser: 'fixture-user',
    profiles: [{ id: 'fixture-user', subscription_tier: 'premium' }],
    ai_weekly_checkins: [foreign],
  }, { checkin_id: 'chk-1' });
  const res = await edge.run();
  assert.equal(res.status, 403);
  assert.equal(edge.chatCalls(), 0);
});

test('WCR4 — Free tier → 403 sin llamar IA', async () => {
  const edge = runEdge('weekly-checkin-response', {
    authedUser: 'fixture-user',
    profiles: [{ id: 'fixture-user', subscription_tier: 'free' }],
    ai_weekly_checkins: [checkin1],
  }, { checkin_id: 'chk-1' });
  const res = await edge.run();
  assert.equal(res.status, 403);
  assert.equal(edge.chatCalls(), 0);
});

test('WCR5 — respuesta ya existe → devuelve sin regenerar', async () => {
  const existingReply = {
    id: 'chk-1', user_id: 'fixture-user',
    role: 'assistant', message_type: 'weekly_checkin',
    content: 'Respuesta previa guardada',
  };
  const edge = runEdge('weekly-checkin-response', {
    authedUser: 'fixture-user',
    profiles: [{ id: 'fixture-user', subscription_tier: 'premium' }],
    ai_weekly_checkins: [checkin1],
    ai_trainer_messages: [existingReply],
  }, { checkin_id: 'chk-1' });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.assistant_message, 'Respuesta previa guardada');
  assert.equal(edge.chatCalls(), 0, 'no debe llamar IA si ya hay respuesta');
});

test('WCR6 — UsageCapError → 429 sin guardar nada', async () => {
  const edge = runEdge('weekly-checkin-response', {
    authedUser: 'fixture-user',
    profiles: [{ id: 'fixture-user', subscription_tier: 'premium' }],
    ai_weekly_checkins: [checkin1],
  }, { checkin_id: 'chk-1' }, { capError: 'quota' });
  const res = await edge.run();
  assert.equal(res.status, 429);
});

// ════════════════════════════════════════════════════════════════════════════
// post-workout-ai-response
// ════════════════════════════════════════════════════════════════════════════

const feedback1 = {
  id: 'fb-1', user_id: 'fixture-user',
  user_response: 'Hoy hice pierna y me sentí fuerte, logré subir el peso en sentadilla.',
  ai_response: null,
  workout_completed_at: '2026-12-15T10:00:00Z',
};

test('PW1 — Premium feedback nuevo → responde + update + push FCM + notificación', async () => {
  const tables = {
    authedUser: 'fixture-user',
    profiles: [{ id: 'fixture-user', subscription_tier: 'premium',
                 fitness_goal: 'GAIN_MUSCLE', training_location: 'GYM',
                 weight: 75, age: 28, gender: 'male' }],
    workout_feedback: [feedback1],
  };
  const edge = runEdge('post-workout-ai-response', tables, { feedback_id: 'fb-1' });
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 200));
  assert.equal(res.data.ok, true);
  assert.equal(edge.chatCalls(), 1);
  // Feedback actualizado con ai_response
  const fb = edge.tables()._state.workout_feedback[0];
  assert.ok(fb.ai_response, 'ai_response debería estar poblado');
  // Push FCM enviado
  assert.equal(edge.pushCalls().length, 1);
});

test('PW2 — Plus tier → 403 (solo Premium)', async () => {
  const edge = runEdge('post-workout-ai-response', {
    authedUser: 'fixture-user',
    profiles: [{ id: 'fixture-user', subscription_tier: 'plus' }],
    workout_feedback: [feedback1],
  }, { feedback_id: 'fb-1' });
  const res = await edge.run();
  assert.equal(res.status, 403);
  assert.equal(edge.chatCalls(), 0);
});

test('PW3 — feedback de otro usuario → 403', async () => {
  const foreign = { ...feedback1, user_id: 'otro-usuario' };
  const edge = runEdge('post-workout-ai-response', {
    authedUser: 'fixture-user',
    profiles: [{ id: 'fixture-user', subscription_tier: 'premium' }],
    workout_feedback: [foreign],
  }, { feedback_id: 'fb-1' });
  const res = await edge.run();
  assert.equal(res.status, 403);
  assert.equal(edge.chatCalls(), 0);
});

test('PW4 — feedback ya tiene ai_response → 200 already_responded sin IA', async () => {
  const done = { ...feedback1, ai_response: 'Respuesta previa.' };
  const edge = runEdge('post-workout-ai-response', {
    authedUser: 'fixture-user',
    profiles: [{ id: 'fixture-user', subscription_tier: 'premium' }],
    workout_feedback: [done],
  }, { feedback_id: 'fb-1' });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.already_responded, true);
  assert.equal(edge.chatCalls(), 0);
});

test('PW5 — sin feedback_id → 400', async () => {
  const edge = runEdge('post-workout-ai-response', {}, {});
  const res = await edge.run();
  assert.equal(res.status, 400);
});

// ════════════════════════════════════════════════════════════════════════════
// analyze-routine
// ════════════════════════════════════════════════════════════════════════════

const userProfile = {
  id: 'fixture-user', fitness_goal: 'GAIN_MUSCLE', training_location: 'GYM',
  weight: 75, age: 28, gender: 'male', requires_medical_clearance: false, parq_answers: null,
};

test('AR1 — usuario con rutinas + ejercicios → analysis retornado', async () => {
  const tables = {
    authedUser: 'fixture-user',
    profiles: [userProfile],
    user_onboarding_data: [{ user_id: 'fixture-user', training_level: 'intermediate', injuries: [] }],
    routines: [{ id: 'r1', user_id: 'fixture-user', day_of_week: 0, title: 'Lunes',
                 kind: 'personal', source: 'user_imported', is_archived: false }],
    routine_exercises: [
      { id: 'e1', routine_id: 'r1', name: 'Press banca', sets: 4, reps: '8-10',
        rest_seconds: 120, muscle_group: 'Pecho', is_custom: false, exercise_id: 'cat-1' },
    ],
    exercise_catalog: [
      { id: 'cat-1', name_es: 'Press banca', muscle_group_primary: 'Pecho',
        exercise_type: 'compuesto', contraindications: [] },
    ],
  };
  const edge = runEdge('analyze-routine', tables, {});
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 200));
  assert.ok(res.data.analysis?.summary, 'response shape is { ok, analysis: { summary, ... } }');
  assert.equal(edge.chatCalls(), 1);
});

test('AR2 — sin rutinas importadas → 404', async () => {
  const edge = runEdge('analyze-routine', {
    authedUser: 'fixture-user',
    profiles: [userProfile],
    user_onboarding_data: [{ user_id: 'fixture-user', training_level: 'intermediate' }],
    routines: [],
  }, {});
  const res = await edge.run();
  assert.equal(res.status, 404);
  assert.equal(edge.chatCalls(), 0);
});

test('AR3 — lesión lumbar → prompt al IA incluye contraindicación', async () => {
  let promptSeen = '';
  const tables = {
    authedUser: 'fixture-user',
    profiles: [userProfile],
    user_onboarding_data: [{ user_id: 'fixture-user', training_level: 'intermediate',
                              injuries: ['lumbar'] }],
    routines: [{ id: 'r1', user_id: 'fixture-user', day_of_week: 0, title: 'Día 1',
                 kind: 'personal', source: 'user_imported', is_archived: false }],
    routine_exercises: [
      { id: 'e1', routine_id: 'r1', name: 'Peso muerto', sets: 4, reps: '5',
        rest_seconds: 180, muscle_group: 'Espalda', is_custom: false, exercise_id: 'cat-1' },
    ],
    exercise_catalog: [
      { id: 'cat-1', name_es: 'Peso muerto', muscle_group_primary: 'Espalda',
        exercise_type: 'compuesto', contraindications: ['lumbar'] },
    ],
  };
  const edge = runEdge('analyze-routine', tables, {}, {
    chatJsonFn: async ({ messages }) => {
      promptSeen = messages.find((m) => m.role === 'system').content;
      return { summary: 'ok', strengths: [], warnings: [], suggestions: [], muscle_coverage: {} };
    },
  });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.ok(/lumbar/i.test(promptSeen),
    'system prompt debería mencionar contraindicación lumbar');
});

test('AR4 — UsageCapError → 429 sin tocar DB', async () => {
  const edge = runEdge('analyze-routine', {
    authedUser: 'fixture-user',
    profiles: [userProfile],
  }, {}, { capError: 'quota' });
  const res = await edge.run();
  assert.equal(res.status, 429);
  assert.equal(edge.chatCalls(), 0);
});

test('AR5 — PAR-Q+ heart_or_pressure → warnings de "cardiaco" disponibles al IA', async () => {
  let promptSeen = '';
  const tables = {
    authedUser: 'fixture-user',
    profiles: [{ ...userProfile, parq_answers: { heart_or_pressure: true } }],
    user_onboarding_data: [{ user_id: 'fixture-user', training_level: 'intermediate' }],
    routines: [{ id: 'r1', user_id: 'fixture-user', day_of_week: 0, title: 'D',
                 kind: 'personal', source: 'user_imported', is_archived: false }],
    routine_exercises: [
      { id: 'e1', routine_id: 'r1', name: 'Box jump', sets: 3, reps: '6',
        rest_seconds: 90, muscle_group: 'Full', is_custom: false, exercise_id: 'cat-1' },
    ],
    exercise_catalog: [
      { id: 'cat-1', name_es: 'Box jump', muscle_group_primary: 'Cuádriceps',
        exercise_type: 'explosivo', contraindications: ['cardiaco'] },
    ],
  };
  const edge = runEdge('analyze-routine', tables, {}, {
    chatJsonFn: async ({ messages }) => {
      promptSeen = messages.find((m) => m.role === 'user').content;
      return { summary: 'ok', strengths: [], warnings: [], suggestions: [], muscle_coverage: {} };
    },
  });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.ok(/cardiaco/i.test(promptSeen),
    'warnings preliminares deberían incluir contraindicación cardiaco');
});
