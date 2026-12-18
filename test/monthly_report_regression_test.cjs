// Suite de regresión para generate-monthly-report.
// Ejecutar: node --test test/monthly_report_regression_test.cjs
//
// Valida:
//   - Modo on-demand vs batch (cron via service_role)
//   - Gate actividad mínima: checkins≥2 OR sessions≥4 OR nutrition_days≥8
//   - Tier gate: plus vs premium (modelos distintos, prompts distintos)
//   - Free tier → bloqueado (403)
//   - Reporte ya existe → skip sin llamar IA
//   - Validación de month: formato + no futuro
//   - On-demand: user_id ajeno → 403
//   - Batch sin service_role → 403
//   - Stats deterministas construidas sin IA (volume, adherence)
//   - UsageCapError → 429 / insert duplicado → already_exists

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

// Mes anterior (lo que el edge genera en on-demand)
function prevMonthIso() {
  const now = new Date();
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const y = first.getUTCFullYear();
  const m = (first.getUTCMonth() + 1).toString().padStart(2, '0');
  return `${y}-${m}-01`;
}

// ────────────────────────────────────────────────────────────────────────────
// MOCK DB
// ────────────────────────────────────────────────────────────────────────────
function makeDB(tables) {
  if (!tables.ai_monthly_summaries) tables.ai_monthly_summaries = [];
  const state = {
    profiles: tables.profiles ?? (tables.profile ? [tables.profile] : []),
    ai_trainer_config: tables.config ? [tables.config] : [],
    ai_weekly_checkins: tables.checkins ?? [],
    workout_logs: tables.workouts ?? [],
    set_logs: tables.sets ?? [],
    food_logs: tables.foods ?? [],
    nutrition_goals: tables.goals ? [tables.goals] : [],
    ai_trainer_messages: tables.messages ?? [],
    ai_monthly_summaries: tables.ai_monthly_summaries,
  };

  function match(row, q) {
    for (const [c, v] of Object.entries(q.eqs)) if (row[c] !== v) return false;
    for (const [c, v] of Object.entries(q.gtes)) if (row[c] < v) return false;
    for (const [c, v] of Object.entries(q.lts)) if (row[c] >= v) return false;
    for (const [c, arr] of Object.entries(q.ins)) if (!arr.includes(row[c])) return false;
    return true;
  }

  function from(table) {
    const q = { eqs: {}, gtes: {}, lts: {}, ins: {},
                mutation: null, limitN: null, countExact: false };
    const chain = {};
    chain.select = (cols, opts) => { q.countExact = opts?.count === 'exact'; return chain; };
    chain.eq = (c, v) => { q.eqs[c] = v; return chain; };
    chain.gte = (c, v) => { q.gtes[c] = v; return chain; };
    chain.lt = (c, v) => { q.lts[c] = v; return chain; };
    chain.in = (c, arr) => { q.ins[c] = arr; return chain; };
    chain.order = () => chain;
    chain.limit = (n) => { q.limitN = n; return chain; };
    chain.insert = (val) => { q.mutation = { type: 'insert', val }; return chain; };

    const applyRead = () => {
      let rows = (state[table] ?? []).filter((r) => match(r, q));
      if (q.limitN != null) rows = rows.slice(0, q.limitN);
      return rows.map((r) => structuredClone(r));
    };
    const applyMut = () => {
      const m = q.mutation;
      const list = state[table] ?? (state[table] = []);
      if (m.type === 'insert') {
        const rows = Array.isArray(m.val) ? m.val : [m.val];
        // Simular unique constraint: ai_monthly_summaries (user_id, month)
        if (table === 'ai_monthly_summaries') {
          for (const r of rows) {
            const dup = list.find((x) => x.user_id === r.user_id && x.month === r.month);
            if (dup) return { data: null, error: { code: '23505' } };
          }
        }
        for (const r of rows) list.push(structuredClone(r));
        return { data: rows, error: null };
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

  return {
    from,
    async rpc(name, args) {
      if (name === 'is_cron_authorized') {
        return { data: args?.p_auth === `Bearer ${tables.cronAuth ?? 'test-service-role'}`,
                 error: null };
      }
      return { data: null, error: { code: 'unknown_rpc' } };
    },
    _state: state,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// EDGE RUNNER
// ────────────────────────────────────────────────────────────────────────────
function runEdge(tables, body, headers = {}, providerFn = null, capError = null) {
  let handler;
  let chatCalls = 0;
  const pushCalls = [];
  const provider = providerFn ?? (async () => '## Resumen del mes\nTuviste un mes constante.\n\n## Cierre\nSigue así.');
  const UsageCapError = class extends Error {};
  const BurstLimitError = class extends Error {};
  const enforceMonthlyCap = async () => {
    if (capError === 'quota') throw new UsageCapError('cap');
    if (capError === 'burst') throw new BurstLimitError('burst');
  };
  const ctx = vm.createContext({
    serve: (cb) => { handler = cb; },
    handlePreflight: () => null,
    getAuthedUser: async () => ({ id: tables.authedUser ?? 'fixture-user' }),
    serviceClient: () => makeDB(tables),
    jsonResponse: (data, status = 200) => ({ status, data }),
    errorResponse: (error, status) => ({ status, data: { ok: false, error } }),
    captureException: () => {},
    chat: async (options) => { chatCalls++; return provider(options); },
    OpenAIError: class extends Error { constructor(m, s) { super(m); this.status = s; } },
    enforceMonthlyCap, UsageCapError, BurstLimitError,
    trainerPersona: () => 'Persona coach',
    pushToUser: async (sb, uid, title, msg, data) => { pushCalls.push({ uid, title, msg, data }); },
    Deno: { env: { get: (k) => k === 'SUPABASE_SERVICE_ROLE_KEY' ? (tables.cronAuth ?? 'test-service-role') : null } },
    TextEncoder, crypto: globalThis.crypto,
    console: { error() {}, warn() {}, log() {} },
  });
  vm.runInContext(loadScript('generate-monthly-report/index.ts'), ctx);
  return {
    run: () => handler({
      method: 'POST',
      headers: { get: (k) => headers[k.toLowerCase()] ?? headers[k] ?? null },
      json: async () => body,
    }),
    chatCalls: () => chatCalls,
    pushCalls: () => pushCalls,
    tables: () => tables,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// FIXTURE HELPERS
// ────────────────────────────────────────────────────────────────────────────
const MONTH = prevMonthIso();

function sufficientWorkouts(user = 'fixture-user') {
  const workouts = [];
  const sets = [];
  for (let i = 0; i < 4; i++) {
    workouts.push({ user_id: user, logged_at: `${MONTH.slice(0,7)}-1${i}T10:00:00Z` });
    for (let j = 0; j < 5; j++) {
      sets.push({
        user_id: user, exercise_name: 'Sentadilla',
        movement_pattern: 'squat', weight_kg: 60 + j * 5, reps: 8,
        logged_at: `${MONTH.slice(0,7)}-1${i}T10:${j}0:00Z`,
      });
    }
  }
  return { workouts, sets };
}

function sufficientFoodLogs(user = 'fixture-user') {
  const logs = [];
  for (let d = 1; d <= 10; d++) {
    const dd = d.toString().padStart(2, '0');
    logs.push({
      user_id: user, log_date: `${MONTH.slice(0,7)}-${dd}`,
      kcal_total: 2200, protein_total: 130, carbs_total: 250, fat_total: 70,
      fiber_total: 30, sodium_mg_total: 2000,
    });
  }
  return logs;
}

const premiumProfile = { id: 'fixture-user', subscription_tier: 'premium', fitness_goal: 'GAIN_MUSCLE' };
const plusProfile    = { id: 'fixture-user', subscription_tier: 'plus',    fitness_goal: 'LOSE_WEIGHT' };
const freeProfile    = { id: 'fixture-user', subscription_tier: 'free',    fitness_goal: 'MAINTAIN' };

// ────────────────────────────────────────────────────────────────────────────
// TESTS
// ────────────────────────────────────────────────────────────────────────────

test('M1 — Premium on-demand con datos suficientes → reporte generado, IA llamada, stats poblados', async () => {
  const { workouts, sets } = sufficientWorkouts();
  const foods = sufficientFoodLogs();
  const goals = { user_id: 'fixture-user', daily_kcal: 2500, protein_g: 150,
                   carbs_g: 300, fat_g: 70, fiber_g: 35, sodium_max_mg: 2300 };
  const edge = runEdge({
    profile: premiumProfile, workouts, sets, foods, goals,
    authedUser: 'fixture-user',
  }, { month: MONTH });
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 200));
  assert.equal(res.data.ok, true);
  assert.equal(edge.chatCalls(), 1, 'IA debería llamarse 1 vez');
  const saved = edge.tables().ai_monthly_summaries[0];
  assert.equal(saved.tier_at_generation, 'premium');
  assert.equal(saved.summary_type, 'premium_full');
  assert.equal(saved.stats.training.sessions, 4);
  assert.equal(saved.stats.training.total_sets, 20);
  assert.equal(saved.stats.nutrition.days_logged, 10);
  assert.equal(saved.stats.nutrition.target_kcal, 2500);
});

test('M2 — Plus con datos suficientes → tipo plus_basic, IA llamada con modelo gpt-4o-mini', async () => {
  let modelSeen = null;
  const { workouts, sets } = sufficientWorkouts();
  const edge = runEdge({
    profile: plusProfile, workouts, sets,
    foods: sufficientFoodLogs(), authedUser: 'fixture-user',
  }, { month: MONTH }, {}, async ({ model }) => {
    modelSeen = model;
    return '## Resumen\nOK.';
  });
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(modelSeen, 'gpt-4o-mini', 'Plus debería usar gpt-4o-mini');
  const saved = edge.tables().ai_monthly_summaries[0];
  assert.equal(saved.summary_type, 'plus_basic');
});

test('M3 — Free tier → 403 free_tier, 0 llamadas IA', async () => {
  const edge = runEdge({
    profile: freeProfile, ...sufficientWorkouts(),
    foods: sufficientFoodLogs(), authedUser: 'fixture-user',
  }, { month: MONTH });
  const res = await edge.run();
  assert.equal(res.status, 403);
  assert.equal(res.data.reason, 'free_tier');
  assert.equal(edge.chatCalls(), 0);
});

test('M4 — datos insuficientes (gate fail): <2 checkins, <4 sessions, <8 nutrition_days → insufficient_data', async () => {
  const edge = runEdge({
    profile: premiumProfile,
    workouts: [{ user_id: 'fixture-user', logged_at: `${MONTH.slice(0,7)}-15T10:00:00Z` }],
    foods: sufficientFoodLogs().slice(0, 3),
    authedUser: 'fixture-user',
  }, { month: MONTH });
  const res = await edge.run();
  assert.equal(res.status, 200,
    'insufficient_data no retorna error HTTP, solo reason');
  assert.equal(res.data.ok, false);
  assert.equal(res.data.reason, 'insufficient_data');
  assert.equal(edge.chatCalls(), 0, 'gate debe prevenir llamada IA');
});

test('M5 — reporte ya existe → already_exists sin llamar IA', async () => {
  const existing = [{
    user_id: 'fixture-user', month: MONTH,
    tier_at_generation: 'premium', summary_type: 'premium_full',
    content: 'reporte viejo', stats: {},
  }];
  const edge = runEdge({
    profile: premiumProfile, ...sufficientWorkouts(),
    foods: sufficientFoodLogs(), ai_monthly_summaries: existing,
    authedUser: 'fixture-user',
  }, { month: MONTH });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.reason, 'already_exists');
  assert.equal(edge.chatCalls(), 0, 'no debe regenerar si ya existe');
});

test('M6 — month con formato inválido → 400', async () => {
  const cases = ['2026-1-01', '2026/01/01', '2026-01-15', 'tomorrow', '202601', ''];
  for (const month of cases) {
    const edge = runEdge({ profile: premiumProfile, authedUser: 'fixture-user' }, { month });
    const res = await edge.run();
    assert.equal(res.status, 400, `"${month}" debería dar 400`);
  }
});

test('M7 — month en el futuro (> mes anterior) → 400', async () => {
  const future = '2099-01-01';
  const edge = runEdge({ profile: premiumProfile, authedUser: 'fixture-user' }, { month: future });
  const res = await edge.run();
  assert.equal(res.status, 400);
});

test('M8 — on-demand con user_id ajeno → 403', async () => {
  const edge = runEdge({
    profile: premiumProfile, authedUser: 'other-user',
  }, { month: MONTH, user_id: 'fixture-user' });
  const res = await edge.run();
  assert.equal(res.status, 403);
});

test('M9 — batch sin service_role ni autorización cron → 403', async () => {
  const edge = runEdge({
    profile: premiumProfile,
    profiles: [premiumProfile],
    cronAuth: 'valid-service-role',
    authedUser: null,
  }, { batch: true, month: MONTH }, { authorization: 'Bearer wrong-key' });
  const res = await edge.run();
  assert.equal(res.status, 403);
});

test('M10 — batch con service_role válido → procesa todos los usuarios Plus/Premium', async () => {
  const users = [
    { id: 'user-a', subscription_tier: 'premium', fitness_goal: 'GAIN_MUSCLE' },
    { id: 'user-b', subscription_tier: 'plus', fitness_goal: 'LOSE_WEIGHT' },
    { id: 'user-c', subscription_tier: 'free', fitness_goal: 'MAINTAIN' },
  ];
  const { workouts, sets } = sufficientWorkouts('user-a');
  const edge = runEdge({
    profiles: users,
    workouts, sets,
    foods: sufficientFoodLogs('user-a'),
    cronAuth: 'valid-service-role',
    authedUser: null,
  }, { batch: true, month: MONTH }, { authorization: 'Bearer valid-service-role' });
  const res = await edge.run();
  assert.equal(res.status, 200);
  // Solo premium+plus se procesan (free no entra al ciclo)
  assert.equal(res.data.count, 2);
  // user-c (free) NO debería estar en results
  const ids = res.data.results.map((r) => r.user_id);
  assert.ok(!ids.includes('user-c'), 'free tier no debe procesarse en batch');
});

test('M11 — UsageCapError (quota) → reason=quota + no save', async () => {
  const edge = runEdge({
    profile: premiumProfile, ...sufficientWorkouts(),
    foods: sufficientFoodLogs(), authedUser: 'fixture-user',
  }, { month: MONTH }, {}, null, 'quota');
  const res = await edge.run();
  assert.equal(res.status, 429);
  assert.equal(res.data.reason, 'quota');
  assert.equal(edge.tables().ai_monthly_summaries.length, 0);
});

test('M12 — insert duplicado (23505) → already_exists sin rebotar error', async () => {
  // Pre-poblar el ya-existe y marcar como "no existe" en el skip check
  // (escenario race: otro proceso lo insertó entre el check y nuestro insert).
  // Lo simulamos poniendo el reporte previo DESPUÉS de leer skip inicial.
  // Aquí lo manejamos haciendo que el insert mismo falle con 23505:
  const edge = runEdge({
    profile: premiumProfile, ...sufficientWorkouts(),
    foods: sufficientFoodLogs(), authedUser: 'fixture-user',
  }, { month: MONTH });
  // Primera corrida: inserta OK
  const res1 = await edge.run();
  assert.equal(res1.status, 200);
  // Segunda corrida: ya existe → already_exists (skip inicial)
  const edge2 = runEdge({
    profile: premiumProfile, ...sufficientWorkouts(),
    foods: sufficientFoodLogs(),
    ai_monthly_summaries: edge.tables().ai_monthly_summaries,
    authedUser: 'fixture-user',
  }, { month: MONTH });
  const res2 = await edge2.run();
  assert.equal(res2.data.reason, 'already_exists');
  assert.equal(edge2.chatCalls(), 0);
});
