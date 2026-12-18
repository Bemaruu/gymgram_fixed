// Suite de regresión para generate-routine (RAG sobre exercise_catalog + IA).
// Ejecutar: node --test test/routine_regression_test.cjs
//
// Valida:
//   - Filtros: location, difficulty, contraindications, equipo
//   - PAR-Q+: heart_or_pressure → cardiaco+hipertension bloqueadas
//   - Embarazo: bloquea categoría + reduce volumen
//   - requires_medical_clearance: sin avanzado, sin explosivo, lowVol
//   - Split preference respetado en system prompt
//   - validateRoutine: slug inexistente, duración excedida, sets fuera de rango
//   - Cache via context_key = 'routine-v2'
//   - Quality flags: push/pull imbalance, piernas abandonadas, bajo volumen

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
// CATÁLOGO DE EJERCICIOS SINTÉTICO
// ────────────────────────────────────────────────────────────────────────────
function exerciseCatalog() {
  const E = (slug, overrides = {}) => ({
    slug,
    name_es: overrides.name_es ?? slug.replace(/-/g, ' '),
    muscle_group_primary: overrides.muscle ?? 'Pecho',
    muscle_group_secondary: null,
    location: overrides.location ?? 'both',
    exercise_type: overrides.type ?? 'compuesto',
    difficulty: overrides.difficulty ?? 'intermedio',
    contraindications: overrides.contra ?? null,
    equipment: overrides.equip ?? ['peso corporal'],
    is_active: true,
    ...overrides,
  });

  return [
    // Pecho (push)
    E('press-banca-barra',    { muscle: 'Pecho',       equip: ['barra', 'banca'] }),
    E('press-banca-mancuerna',{ muscle: 'Pecho',       equip: ['mancuernas', 'banca'] }),
    E('flexiones',            { muscle: 'Pecho',       equip: ['peso corporal'], difficulty: 'principiante' }),
    // Hombros
    E('press-militar-barra',  { muscle: 'Hombros',     equip: ['barra'] }),
    E('elevaciones-laterales',{ muscle: 'Hombros',     equip: ['mancuernas'], type: 'aislamiento' }),
    // Tríceps
    E('fondos-paralelas',     { muscle: 'Tríceps',     equip: ['paralelas'] }),
    E('extension-triceps-polea',{ muscle: 'Tríceps',   equip: ['cable'], type: 'aislamiento' }),
    // Espalda (pull)
    E('dominadas',            { muscle: 'Espalda',     equip: ['barra fija'] }),
    E('remo-mancuerna',       { muscle: 'Espalda',     equip: ['mancuernas', 'banca'] }),
    E('jalon-polea',          { muscle: 'Espalda',     equip: ['polea'] }),
    // Bíceps
    E('curl-biceps-mancuerna',{ muscle: 'Bíceps',      equip: ['mancuernas'], type: 'aislamiento' }),
    // Piernas
    E('sentadilla-barra',     { muscle: 'Cuádriceps',  equip: ['barra', 'rack'] }),
    E('sentadilla-goblet',    { muscle: 'Cuádriceps',  equip: ['mancuernas o kettlebell'] }),
    E('peso-muerto-rumano',   { muscle: 'Femoral',     equip: ['barra'], contra: ['lumbar'] }),
    E('hip-thrust-barra',     { muscle: 'Glúteos',     equip: ['barra', 'banca'] }),
    E('zancadas-mancuerna',   { muscle: 'Cuádriceps',  equip: ['mancuernas'] }),
    E('elevacion-pantorrillas',{ muscle: 'Pantorrillas',equip: ['peso corporal'], difficulty: 'principiante' }),
    // Core
    E('plancha',              { muscle: 'Core',        equip: ['peso corporal'], difficulty: 'principiante', type: 'core' }),
    E('ab-wheel',             { muscle: 'Core',        equip: ['ab wheel'], difficulty: 'avanzado' }),
    // Cardio
    E('burpees',              { muscle: 'Cardio',      equip: ['peso corporal'], type: 'cardio', difficulty: 'intermedio' }),
    E('cinta-trote',          { muscle: 'Cardio',      equip: ['cinta'], type: 'cardio' }),
    // Explosivo (bloqueable por clearance)
    E('clean-and-jerk',       { muscle: 'Full',        equip: ['barra'], type: 'explosivo', difficulty: 'avanzado' }),
    E('box-jump',             { muscle: 'Cuádriceps',  equip: ['cajón'], type: 'explosivo' }),
    // Con contraindicaciones específicas
    E('press-militar-sentado',{ muscle: 'Hombros',     equip: ['mancuernas'], contra: ['hombro'] }),
    E('extension-pierna',     { muscle: 'Cuádriceps',  equip: ['maquina'], contra: ['rodilla'], type: 'aislamiento' }),
    E('curl-femoral',         { muscle: 'Femoral',     equip: ['maquina'], contra: ['rodilla'], type: 'aislamiento' }),
    E('decubito-pesas',       { muscle: 'Pecho',       equip: ['mancuernas', 'banca'], contra: ['embarazo'] }),
    E('sentadilla-salto',     { muscle: 'Cuádriceps',  equip: ['peso corporal'], contra: ['cardiaco'], type: 'explosivo' }),
    E('rotacion-cable',       { muscle: 'Core',        equip: ['cable'], contra: ['lumbar'] }),
    // Home-friendly para variedad
    E('mountain-climbers',    { muscle: 'Core',        equip: ['peso corporal'], type: 'cardio', difficulty: 'principiante' }),
    E('sentadilla-aire',      { muscle: 'Cuádriceps',  equip: ['peso corporal'], difficulty: 'principiante' }),
  ];
}

// ────────────────────────────────────────────────────────────────────────────
// MOCK DB — soporta las queries que usa generate-routine
// ────────────────────────────────────────────────────────────────────────────
function makeDB(tables) {
  // routine_plans debe compartir referencia con tables para que mutaciones
  // sean visibles en llamadas sucesivas (necesario para test de cache hit).
  if (!tables.routinePlans) tables.routinePlans = [];
  const state = {
    profiles: tables.profile ? [tables.profile] : [],
    user_onboarding_data: tables.onboarding ?? [],
    exercise_catalog: tables.catalog ?? exerciseCatalog(),
    routine_plans: tables.routinePlans,
  };

  function match(row, q) {
    for (const [c, v] of Object.entries(q.eqs)) if (row[c] !== v) return false;
    for (const [c, arr] of Object.entries(q.ins)) if (!arr.includes(row[c])) return false;
    for (const [c, v] of Object.entries(q.neqs)) if (row[c] === v) return false;
    return true;
  }

  function from(table) {
    const q = { eqs: {}, ins: {}, neqs: {}, mutation: null, limitN: null };
    const chain = {};
    chain.select = () => chain;
    chain.eq = (c, v) => { q.eqs[c] = v; return chain; };
    chain.in = (c, arr) => { q.ins[c] = arr; return chain; };
    chain.neq = (c, v) => { q.neqs[c] = v; return chain; };
    chain.order = () => chain;
    chain.limit = (n) => { q.limitN = n; return chain; };
    chain.upsert = (val) => { q.mutation = { type: 'upsert', val }; return chain; };
    chain.update = (val) => { q.mutation = { type: 'update', val }; return chain; };
    chain.delete = () => { q.mutation = { type: 'delete' }; return chain; };

    const applyRead = () => {
      let rows = (state[table] ?? []).filter((r) => match(r, q));
      if (q.limitN != null) rows = rows.slice(0, q.limitN);
      return rows.map((r) => structuredClone(r));
    };
    const applyMut = () => {
      const m = q.mutation;
      const list = state[table] ?? (state[table] = []);
      if (m.type === 'upsert') {
        const existing = list.find((r) => r.user_id === m.val.user_id);
        if (existing) Object.assign(existing, m.val);
        else list.push(structuredClone(m.val));
        return { data: m.val, error: null };
      }
      if (m.type === 'delete') {
        state[table] = list.filter((r) => !match(r, q));
        return { data: null, error: null };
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
// PROVIDER MOCK (chatJson)
// Extrae slugs disponibles del systemPrompt (que los lista como
// "- slug | name | muscle | type | difficulty") y arma un plan estructurado.
// ────────────────────────────────────────────────────────────────────────────
function parseAvailableSlugs(systemPrompt) {
  const slugs = [];
  const re = /^-\s+([a-z0-9-]+)\s+\|/gm;
  let m;
  while ((m = re.exec(systemPrompt)) !== null) slugs.push(m[1]);
  return slugs;
}

function defaultPlan(days, availableSlugs, { exercisesPerDay = 4, sets = 3, rest = 90 } = {}) {
  const chunk = (arr, size) => {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };
  const chunks = chunk(availableSlugs, exercisesPerDay);
  const dayPlans = [];
  for (let d = 0; d < days; d++) {
    const picks = chunks[d % chunks.length] ?? availableSlugs.slice(0, exercisesPerDay);
    const useful = picks.length >= 3 ? picks : availableSlugs.slice(0, Math.max(3, exercisesPerDay));
    dayPlans.push({
      day: d + 1,
      focus: `Día ${d + 1}`,
      exercises: useful.slice(0, exercisesPerDay).map((slug) => ({
        slug, name: slug, sets, reps: '8-12', rest_seconds: rest,
      })),
    });
  }
  return { days: dayPlans };
}

// ────────────────────────────────────────────────────────────────────────────
// EDGE RUNNER
// ────────────────────────────────────────────────────────────────────────────
function runEdge(tables, body = {}, providerFn = null) {
  let handler;
  const promptsReceived = [];
  let chatCalls = 0;
  const provider = providerFn ?? (async ({ messages }) => {
    const sysPrompt = messages.find((m) => m.role === 'system')?.content ?? '';
    const slugs = parseAvailableSlugs(sysPrompt);
    const daysMatch = messages.find((m) => m.role === 'user')?.content?.match(/(\d+) días/);
    const days = daysMatch ? parseInt(daysMatch[1], 10) : 3;
    return defaultPlan(days, slugs);
  });
  const ctx = vm.createContext({
    serve: (cb) => { handler = cb; },
    handlePreflight: () => null,
    getAuthedUser: async () => ({ id: tables.profile?.id ?? 'fixture-user' }),
    serviceClient: () => makeDB(tables),
    jsonResponse: (data, status = 200) => ({ status, data }),
    errorResponse: (error, status) => ({ status, data: { ok: false, error } }),
    captureException: () => {},
    corsHeaders: {},
    chatJson: async (options) => {
      chatCalls++;
      promptsReceived.push(options.messages);
      return provider(options);
    },
    OpenAIError: class extends Error { constructor(m, s) { super(m); this.status = s; } },
    enforceMonthlyCap: async () => {},
    UsageCapError: class extends Error {},
    BurstLimitError: class extends Error {},
    profileContext: () => 'Perfil fixture',
    TextEncoder, crypto: globalThis.crypto,
    console: { error() {}, warn() {}, log() {} },
  });
  vm.runInContext(loadScript('_shared/plan-context.ts'), ctx);
  vm.runInContext(loadScript('generate-routine/index.ts'), ctx);
  return {
    run: () => handler({ method: 'POST', json: async () => body }),
    prompts: () => promptsReceived,
    chatCalls: () => chatCalls,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// PERFILES CANÓNICOS
// ────────────────────────────────────────────────────────────────────────────
const baseProfile = {
  id: 'fixture-user',
  fitness_goal: 'GAIN_MUSCLE',
  training_location: 'GYM',
  weight: 75, target_weight: 80, age: 28, gender: 'male',
  requires_medical_clearance: false,
  pregnancy_status: false,
  parq_answers: null,
};

function profile(overrides = {}) { return { ...baseProfile, ...overrides }; }
function onb(overrides = {}) {
  return [{
    user_id: 'fixture-user',
    training_level: 'intermediate_1y_3y',
    experience_level: 'INTERMEDIATE',
    session_duration_minutes: 60,
    available_days: ['mon', 'wed', 'fri'],
    equipment_available: ['full_gym'],
    injuries: [],
    routine_split_preference: 'full_body',
    created_at: '2026-01-01',
    ...overrides,
  }];
}

// ────────────────────────────────────────────────────────────────────────────
// TESTS
// ────────────────────────────────────────────────────────────────────────────

test('R1 — gym intermedio hipertrofia 3 días: plan válido + cache hit en 2do call', async () => {
  const tables = { profile: profile(), onboarding: onb() };
  const first = runEdge(tables);
  const res1 = await first.run();
  assert.equal(res1.status, 200, JSON.stringify(res1.data).slice(0, 300));
  assert.equal(res1.data.ok, true);
  assert.equal(res1.data.plan.days.length, 3);
  assert.equal(res1.data.cached, false);
  assert.equal(first.chatCalls(), 1);

  // 2do call: debería hacer cache hit
  const second = runEdge(tables);
  const res2 = await second.run();
  assert.equal(res2.status, 200);
  assert.equal(res2.data.cached, true, 'segundo call debería servir desde cache');
  assert.equal(second.chatCalls(), 0, 'cache hit no debe llamar IA');
});

test('R2 — casa principiante sin equipo: solo ejercicios bodyweight o home-friendly', async () => {
  const tables = {
    profile: profile({ training_location: 'HOME' }),
    onboarding: onb({
      experience_level: 'BEGINNER', training_level: 'beginner',
      equipment_available: [], available_days: ['mon', 'wed', 'fri'],
    }),
  };
  const edge = runEdge(tables);
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 300));
  const sysPrompt = edge.prompts()[0].find((m) => m.role === 'system').content;
  const slugsInPrompt = parseAvailableSlugs(sysPrompt);
  // Ejercicios con barra, rack, polea NO deben aparecer (requieren gym)
  const gymOnly = ['press-banca-barra', 'press-militar-barra', 'sentadilla-barra',
                   'jalon-polea', 'extension-triceps-polea', 'cinta-trote'];
  for (const s of gymOnly) {
    assert.ok(!slugsInPrompt.includes(s),
      `${s} requiere gym y no debería estar disponible para user en casa sin equipo`);
  }
});

test('R3 — lesión lumbar: excluye ejercicios con contraindications=["lumbar"]', async () => {
  const tables = {
    profile: profile(),
    onboarding: onb({ injuries: ['lumbar'] }),
  };
  const edge = runEdge(tables);
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 200));
  const sysPrompt = edge.prompts()[0].find((m) => m.role === 'system').content;
  const slugsInPrompt = parseAvailableSlugs(sysPrompt);
  assert.ok(!slugsInPrompt.includes('peso-muerto-rumano'),
    'peso-muerto-rumano tiene contra=lumbar, debe excluirse');
  assert.ok(!slugsInPrompt.includes('rotacion-cable'),
    'rotacion-cable tiene contra=lumbar, debe excluirse');
  // El prompt debe mencionar la lesión
  assert.ok(/lumbar/i.test(sysPrompt),
    'system prompt debería mencionar la lesión lumbar al IA');
});

test('R4 — pregnancy=true: bloquea categoría embarazo + no permite avanzado + lowVol', async () => {
  const tables = {
    profile: profile({ gender: 'female', pregnancy_status: true }),
    onboarding: onb({ experience_level: 'ADVANCED', training_level: 'advanced_gt_3y' }),
  };
  const edge = runEdge(tables);
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 200));
  const sysPrompt = edge.prompts()[0].find((m) => m.role === 'system').content;
  const slugsInPrompt = parseAvailableSlugs(sysPrompt);
  assert.ok(!slugsInPrompt.includes('decubito-pesas'),
    'decubito-pesas tiene contra=embarazo, debe excluirse');
  // No avanzados en pregnancy
  assert.ok(!slugsInPrompt.includes('ab-wheel'),
    'ab-wheel es avanzado, pregnancy no permite avanzado');
  // Sets ≤ 3 en lowVol — verifica en plan generado
  const plan = res.data.plan;
  for (const day of plan.days) {
    for (const ex of day.exercises) {
      assert.ok(ex.sets <= 3,
        `pregnancy lowVol: ${ex.slug} tiene ${ex.sets} sets, máx 3`);
    }
  }
});

test('R5 — requires_medical_clearance: sin avanzado + sin explosivo + cardiaco/hipertension bloqueado', async () => {
  const tables = {
    profile: profile({
      requires_medical_clearance: true,
      parq_answers: { heart_or_pressure: true, chest_pain: false },
    }),
    onboarding: onb({ experience_level: 'ADVANCED' }),
  };
  const edge = runEdge(tables);
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 300));
  const sysPrompt = edge.prompts()[0].find((m) => m.role === 'system').content;
  const slugsInPrompt = parseAvailableSlugs(sysPrompt);
  // No avanzados
  assert.ok(!slugsInPrompt.includes('ab-wheel'));
  assert.ok(!slugsInPrompt.includes('clean-and-jerk'));
  // No explosivo
  assert.ok(!slugsInPrompt.includes('box-jump'));
  // No cardiaco (sentadilla-salto)
  assert.ok(!slugsInPrompt.includes('sentadilla-salto'));
  // Warning en respuesta
  assert.equal(res.data.medical_clearance_warning, true,
    'medical_clearance_warning debería estar activo');
});

test('R6 — split_preference push_pull_legs aparece en el system prompt', async () => {
  const tables = {
    profile: profile(),
    onboarding: onb({
      routine_split_preference: 'push_pull_legs',
      available_days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
    }),
  };
  const edge = runEdge(tables);
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 300));
  const sysPrompt = edge.prompts()[0].find((m) => m.role === 'system').content;
  assert.ok(/PUSH\/PULL\/LEGS/i.test(sysPrompt),
    'system prompt debería incluir la estructura PUSH/PULL/LEGS');
  assert.equal(res.data.split_used, 'push_pull_legs');
});

test('R7 — catálogo vacío post-filtros → 422 routine_catalog_insufficient', async () => {
  // Combinación imposible: todas las contraindicaciones + beginner + home sin equipo
  // → prácticamente nada queda
  const minimalCatalog = [
    { slug: 'press-banca-barra', name_es: 'Press banca', muscle_group_primary: 'Pecho',
      muscle_group_secondary: null, location: 'gym', exercise_type: 'compuesto',
      difficulty: 'avanzado', contraindications: null, equipment: ['barra', 'banca'],
      is_active: true },
    { slug: 'sentadilla-barra', name_es: 'Sentadilla', muscle_group_primary: 'Cuádriceps',
      muscle_group_secondary: null, location: 'gym', exercise_type: 'compuesto',
      difficulty: 'avanzado', contraindications: null, equipment: ['barra', 'rack'],
      is_active: true },
  ];
  const tables = {
    profile: profile({ training_location: 'HOME' }),
    onboarding: onb({
      experience_level: 'BEGINNER', training_level: 'beginner',
      equipment_available: [],
    }),
    catalog: minimalCatalog,
  };
  const edge = runEdge(tables);
  const res = await edge.run();
  assert.ok(res.status === 422 || res.status === 400,
    `esperaba 422/400 catalog insufficient, obtuve ${res.status}: ${JSON.stringify(res.data)}`);
});

test('R8 — plan con slug inexistente del model → retry y luego 422 routine_plan_invalid', async () => {
  let callCount = 0;
  const bogusProvider = async () => {
    callCount++;
    // Siempre devuelve plan con slugs inexistentes
    return {
      days: [
        { day: 1, focus: 'Día 1', exercises: [
          { slug: 'ejercicio-fantasma', name: 'Fantasma', sets: 3, reps: '8', rest_seconds: 60 },
          { slug: 'otro-fantasma', name: 'Otro', sets: 3, reps: '8', rest_seconds: 60 },
          { slug: 'tercero', name: 'Tercero', sets: 3, reps: '8', rest_seconds: 60 },
        ]},
        { day: 2, focus: 'Día 2', exercises: [
          { slug: 'ejercicio-fantasma', name: 'Fantasma', sets: 3, reps: '8', rest_seconds: 60 },
          { slug: 'otro-fantasma', name: 'Otro', sets: 3, reps: '8', rest_seconds: 60 },
          { slug: 'tercero', name: 'Tercero', sets: 3, reps: '8', rest_seconds: 60 },
        ]},
        { day: 3, focus: 'Día 3', exercises: [
          { slug: 'ejercicio-fantasma', name: 'Fantasma', sets: 3, reps: '8', rest_seconds: 60 },
          { slug: 'otro-fantasma', name: 'Otro', sets: 3, reps: '8', rest_seconds: 60 },
          { slug: 'tercero', name: 'Tercero', sets: 3, reps: '8', rest_seconds: 60 },
        ]},
      ],
    };
  };
  const edge = runEdge(
    { profile: profile(), onboarding: onb() },
    {}, bogusProvider,
  );
  const res = await edge.run();
  assert.equal(res.status, 422);
  assert.equal(res.data.code, 'routine_plan_invalid');
  assert.equal(callCount, 2, 'el edge debe hacer retry una vez antes de rendirse');
});

test('R9 — context_key cambia (fitness_goal distinto) → regenera, no sirve cache viejo', async () => {
  const tables = { profile: profile(), onboarding: onb() };
  const first = runEdge(tables);
  await first.run();
  const savedPlan = tables.routinePlans?.[0];
  // Como el harness no persiste state entre instancias, construimos el escenario:
  // guardamos el plan viejo con context_key distinto y verificamos que regenera.
  const tables2 = {
    profile: profile({ fitness_goal: 'LOSE_WEIGHT' }), // cambio de goal → nuevo context_key
    onboarding: onb(),
    routinePlans: [{
      user_id: 'fixture-user',
      plan_json: { context_key: 'stale-v1', days: [] },
      days_per_week: 3, session_duration_min: 60,
      quality_flags: {}, catalog_size: 10,
    }],
  };
  const second = runEdge(tables2);
  const res = await second.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.cached, false,
    'con context_key distinto NO debería servir cache viejo');
  assert.equal(second.chatCalls(), 1, 'debe regenerar via IA');
});

test('R11 — days inválidos o duration fuera de rango → 400', async () => {
  const tooManyDays = runEdge({
    profile: profile(),
    onboarding: onb({ available_days: ['a','b','c','d','e','f','g','h'], session_duration_minutes: 60 }),
  });
  const res1 = await tooManyDays.run();
  assert.equal(res1.status, 400, 'más de 7 días debería dar 400');

  const tooShort = runEdge({
    profile: profile(),
    onboarding: onb({ session_duration_minutes: 5, available_days: ['mon', 'wed', 'fri'] }),
  });
  const res2 = await tooShort.run();
  assert.equal(res2.status, 400, 'duración < 15min debería dar 400');
});

test('R12 — sin preferencia de split con 4 días → prompt sugiere UPPER/LOWER', async () => {
  const edge = runEdge({
    profile: profile(),
    onboarding: onb({
      routine_split_preference: 'no_preference',
      available_days: ['mon', 'tue', 'wed', 'thu'],
    }),
  });
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 200));
  const sysPrompt = edge.prompts()[0].find((m) => m.role === 'system').content;
  assert.ok(/UPPER\/LOWER/i.test(sysPrompt),
    '4 días sin preferencia debería sugerir UPPER/LOWER');
});

test('R10 — plan desbalanceado (todo torso, sin piernas) → lowQuality=true', async () => {
  // Provider devuelve plan solo con push/pull, 0 piernas
  const unbalancedProvider = async ({ messages }) => {
    const sys = messages.find((m) => m.role === 'system').content;
    const slugs = parseAvailableSlugs(sys);
    // Filtrar solo pecho/hombro/tríceps (push)
    const pushSlugs = ['press-banca-barra', 'press-banca-mancuerna', 'flexiones',
                        'press-militar-barra', 'elevaciones-laterales',
                        'fondos-paralelas', 'extension-triceps-polea']
      .filter((s) => slugs.includes(s));
    return {
      days: Array.from({ length: 3 }, (_, i) => ({
        day: i + 1,
        focus: 'Push',
        exercises: pushSlugs.slice(0, 4).map((slug) => ({
          slug, name: slug, sets: 3, reps: '8-12', rest_seconds: 90,
        })),
      })),
    };
  };
  const edge = runEdge(
    { profile: profile(), onboarding: onb() },
    {}, unbalancedProvider,
  );
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 300));
  assert.equal(res.data.low_quality, true,
    'plan sin piernas debería marcar low_quality=true');
  const qf = res.data.quality_flags;
  assert.ok(qf.leg_sets === 0 || qf.leg_sets === undefined,
    `leg_sets debería ser 0, obtuve ${qf.leg_sets}`);
});
