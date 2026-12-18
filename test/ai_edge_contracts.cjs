// DEPRECATED (2026-12-17): este harness modelaba el flujo OpenAI pre-v6
// (nutrición vía model.json). Tras la migración a bank-mode v7, la mayoría
// de tests acá no corren (los fixtures no modelan tabla recipes).
// La suite de regresión vigente para generate-nutrition-plan es:
//   test/nutrition_bank_test.cjs
// Este archivo queda como referencia histórica hasta reescribir los tests
// de los demás edges (ai-trainer-chat, generate-routine, monthly-report).
//
// Run offline with Node 24: node --disable-warning=ExperimentalWarning --test test/ai_edge_contracts.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const functions = path.join(__dirname, '..', 'supabase', 'functions');

function script(file) {
  const source = fs.readFileSync(path.join(functions, file), 'utf8')
    .replace(/^import .*\r?\n/gm, '')
    .replace(/^export \{.*\};\r?$/gm, '')
    .replace(/^export /gm, '');
  return stripTypeScriptTypes(source, { mode: 'transform' });
}

function simulate(slug, tables = {}, provider = {}, failedWrite, failedRead) {
  const writes = [];
  const leases = new Map();
  let handler;
  let calls = 0;
  const database = {
    async rpc(name, { p_user_id, p_week_index, p_token }) {
      assert.equal(name, 'claim_nutrition_generation');
      const key = `${p_user_id}:${p_week_index}`;
      if (leases.has(key)) return { data: false, error: null };
      leases.set(key, p_token);
      return { data: true, error: null };
    },
    from(table) {
      let count = false;
      let mutation;
      const filters = new Map();
      const chain = {
        select(columns, options) {
          count = options?.head === true;
          return chain;
        },
        upsert(value, options) {
          mutation = { value, ignoreDuplicates: options?.ignoreDuplicates };
          return chain;
        },
        update(value) {
          mutation = { value, update: true };
          return chain;
        },
        delete() {
          mutation = { delete: true };
          return chain;
        },
        insert(value) {
          mutation = { value };
          return chain;
        },
      };
      chain.eq = (column, value) => {
        filters.set(column, value);
        return chain;
      };
      for (const verb of ['order', 'limit', 'in', 'neq', 'overlaps', 'gt', 'gte', 'lt', 'is']) {
        chain[verb] = () => chain;
      }
      const result = () => {
        if (mutation) {
          if (table === failedWrite) return { error: { code: 'mock' } };
          if (table === 'nutrition_generation_leases' && mutation.delete) {
            const key = `${filters.get('user_id')}:${filters.get('week_index')}`;
            if (leases.get(key) === filters.get('token')) leases.delete(key);
            return { error: null };
          }
          let data = mutation.value;
          if (table === 'nutrition_plans') {
            const current = tables[table];
            if ((mutation.ignoreDuplicates && current) ||
                (mutation.update && current?.updated_at !== filters.get('updated_at'))) {
              return { data: null, error: null };
            }
            data = mutation.update ? { ...current, ...data } : data;
            tables[table] = structuredClone(data);
          }
          writes.push({ table, value: data });
          return { data, error: null };
        }
        if (table === failedRead) return { error: { code: 'mock' } };
        return count
          ? { count: tables[table]?.length ?? 0, error: null }
          : { data: structuredClone(tables[table] ?? null), error: null };
      };
      chain.maybeSingle = async () => result();
      chain.then = (resolve, reject) => Promise.resolve(result()).then(resolve, reject);
      return chain;
    },
  };
  const context = vm.createContext({
    serve: (callback) => { handler = callback; },
    handlePreflight: () => null,
    getAuthedUser: async () => ({ id: 'fixture-user' }),
    serviceClient: () => database,
    jsonResponse: (data, status = 200) => ({ status, data }),
    errorResponse: (error, status) => ({ status, data: { ok: false, error } }),
    enforceMonthlyCap: async () => {},
    UsageCapError: class extends Error {},
    screenUserMessage: () => ({ blocked: false }),
    trainerPersona: () => '',
    profileContext: () => '',
    GUARDRAIL_REMINDER: '',
    pushToUser: async () => {},
    chat: async (options) => { calls++; return provider.chat?.(options); },
    chatJson: async (options) => { calls++; return structuredClone(await provider.json?.(options)); },
    TextEncoder, crypto: globalThis.crypto,
    console: { error() {}, warn() {}, log() {} },
    // Shims para dependencias de _shared que no cargamos completas aquí.
    captureException: () => {},
    BurstLimitError: class extends Error { constructor(m) { super(m); this.code = 'burst_limit'; } },
    sanitizeSwap: (x) => x,
    sanitizeExclude: (x) => x,
  });
  vm.runInContext(script('_shared/plan-context.ts'), context);
  vm.runInContext(script(slug + '/index.ts'), context);
  return {
    run: (body = {}) => handler({ method: 'POST', json: async () => body }),
    writes,
    calls: () => calls,
  };
}

function nutritionFixture(profile = {}, allergies = []) {
  const food = (name, category) => ({
    id: name, name, category, serving_grams: 100, kcal_per_100g: 200,
    protein_per_100g: 10, carbs_per_100g: 25, fat_per_100g: 5,
    fiber_per_100g: 5, sodium_mg_per_100g: 100,
  });
  return {
    profiles: { id: 'fixture-user', country_code: 'CL', fitness_goal: 'MAINTAIN', ...profile },
    user_onboarding_data: [{ allergies, meals_per_day: 2 }],
    nutrition_goals: { daily_kcal: 2400, protein_g: 120, carbs_g: 300, fat_g: 60,
      fiber_g: 40, sodium_max_mg: 2300, meals_per_day: 2 },
    custom_foods: [food('Alimento A', 'Legumbres'), food('Alimento B', 'Cereales')],
  };
}

function nutritionWeek(grams = 300, duplicateDays = false) {
  return { week: Array.from({ length: 7 }, (_, day) => ({
    day: duplicateDays ? 1 : day + 1,
    meals: ['lunch', 'dinner'].map((meal_type) => ({
      meal_type, foods: ['Alimento A', 'Alimento B'].map((name) => ({ name, grams })),
    })),
  })) };
}

test('a complete two-meal diet is saved in the current week, not week zero', async () => {
  const tables = nutritionFixture();
  const edge = simulate('generate-nutrition-plan', tables, { json: () => nutritionWeek() });
  const result = await edge.run({ week_index: 0 });
  assert.equal(result.status, 200);
  assert.equal(result.data.validated, true);
  assert.notEqual(result.data.week_index, 0);
  assert.equal(result.data.plan.week.length, 7);
  assert.equal(result.data.plan.week[0].daily_totals.kcal, 2400);
  assert.equal(edge.writes[0].table, 'nutrition_plans');
  tables.nutrition_plans = edge.writes[0].value;
  const reopened = simulate('generate-nutrition-plan', tables);
  tables.profiles.tz_offset_minutes = 30;
  const cached = await reopened.run({ week_index: result.data.week_index });
  assert.equal(cached.data.cached, true);
  assert.equal(cached.data.plan_revision, result.data.plan_revision);
  assert.deepEqual(structuredClone(cached.data.plan.week), structuredClone(result.data.plan.week));
  assert.equal(reopened.calls(), 0);
  assert.equal(edge.calls(), 1);
  tables.user_onboarding_data[0].allergies = ['nuts'];
  assert.equal((await edge.run()).data.code, 'nutrition_review_required');
  assert.equal(edge.calls(), 1);
});

test('a valid stored legacy plan is revalidated and saved without generating another', async () => {
  const tables = nutritionFixture();
  tables.nutrition_plans = { plan_json: nutritionWeek(), updated_at: 'old' };
  const edge = simulate('generate-nutrition-plan', tables);
  const result = await edge.run();
  assert.equal(result.status, 200);
  assert.equal(result.data.cached, true);
  assert.equal(edge.calls(), 0);
  assert.ok(tables.nutrition_plans.plan_json.context_key);
});

test('plans saved before owner write restrictions are revalidated without calling the model', async () => {
  const tables = nutritionFixture();
  const initial = simulate('generate-nutrition-plan', tables, { json: () => nutritionWeek() });
  assert.equal((await initial.run()).status, 200);
  delete tables.nutrition_plans.plan_json.storage_version;

  const upgraded = simulate('generate-nutrition-plan', tables);
  assert.equal((await upgraded.run()).data.cached, true);
  assert.equal(upgraded.calls(), 0);
  assert.equal(tables.nutrition_plans.plan_json.storage_version, 1);
});

test('changed goals refresh the saved week only after a replacement validates', async () => {
  const tables = nutritionFixture();
  const initial = simulate('generate-nutrition-plan', tables, { json: () => nutritionWeek() });
  assert.equal((await initial.run()).status, 200);
  const savedKey = tables.nutrition_plans.plan_json.context_key;

  tables.nutrition_goals.daily_kcal = 2500;
  const invalid = simulate('generate-nutrition-plan', tables, { json: () => nutritionWeek(300, true) });
  assert.equal((await invalid.run()).status, 422);
  assert.equal(invalid.writes.length, 0);
  assert.equal(tables.nutrition_plans.plan_json.context_key, savedKey);

  const updated = simulate('generate-nutrition-plan', tables, { json: () => nutritionWeek(312) });
  const replacement = await updated.run();
  assert.equal(replacement.status, 200);
  assert.equal(updated.calls(), 1);
  assert.notEqual(tables.nutrition_plans.plan_json.context_key, savedKey);
  assert.equal((await simulate('generate-nutrition-plan', tables).run()).data.cached, true);
});

test('nutrition avoids generating if the saved plan lookup fails and requires a durable save', async () => {
  const unavailable = simulate('generate-nutrition-plan', nutritionFixture(), {}, null, 'nutrition_plans');
  assert.equal((await unavailable.run()).status, 503);
  assert.equal(unavailable.calls(), 0);

  const failedSave = simulate('generate-nutrition-plan', nutritionFixture(), {
    json: () => nutritionWeek(),
  }, 'nutrition_plans');
  assert.equal((await failedSave.run()).status, 503);
  assert.equal(failedSave.writes.length, 0);
});

test('simultaneous nutrition requests make only one provider call', async () => {
  let finishProvider;
  let beginProvider;
  const started = new Promise((resolve) => { beginProvider = resolve; });
  const edge = simulate('generate-nutrition-plan', nutritionFixture(), {
    json: () => new Promise((resolve) => {
      finishProvider = resolve;
      beginProvider();
    }),
  });
  const firstRequest = edge.run();
  await started;
  const waiting = await edge.run();
  assert.equal(waiting.status, 409);
  assert.equal(waiting.data.code, 'nutrition_plan_in_progress');
  finishProvider(nutritionWeek());
  const first = await firstRequest;
  const second = await edge.run();
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(second.data.cached, true);
  assert.equal(edge.calls(), 1);
  assert.deepEqual(structuredClone(first.data.plan.week), structuredClone(second.data.plan.week));
  assert.equal(edge.writes.length, 1);
});

test('a failed generation releases the reservation for a later request', async () => {
  let valid = false;
  const edge = simulate('generate-nutrition-plan', nutritionFixture(), {
    json: () => nutritionWeek(300, !valid),
  });
  assert.equal((await edge.run()).status, 422);
  valid = true;
  assert.equal((await edge.run()).status, 200);
});

test('nutrition retries invalid output once and never saves it', async () => {
  for (const plan of [nutritionWeek(100), nutritionWeek(300, true), nutritionWeek(601)]) {
    const edge = simulate('generate-nutrition-plan', nutritionFixture(), { json: () => plan });
    assert.equal((await edge.run()).status, 422);
    assert.equal(edge.calls(), 2);
    assert.equal(edge.writes.length, 0);
  }
  const salty = nutritionFixture();
  for (const food of salty.custom_foods) food.sodium_mg_per_100g = 500;
  const edge = simulate('generate-nutrition-plan', salty, { json: () => nutritionWeek() });
  assert.equal((await edge.run()).status, 422);
  assert.equal(edge.writes.length, 0);
});

test('nutrition balances portions before asking the model again', async () => {
  const edge = simulate('generate-nutrition-plan', nutritionFixture(), {
    json: () => nutritionWeek(230),
  });
  const result = await edge.run();
  assert.equal(result.status, 200);
  assert.equal(edge.calls(), 1);
  assert.equal(result.data.plan.week[0].meals[0].foods.length, 2);
  assert.equal(result.data.plan.week[0].daily_totals.kcal >= 2160, true);
  assert.equal(result.data.plan.week[0].daily_totals.sodium <= 2300, true);
});

test('a complete single-dish meal can count toward the validated week', async () => {
  const plan = nutritionWeek(600);
  for (const day of plan.week) {
    for (const meal of day.meals) meal.foods.pop();
  }
  const edge = simulate('generate-nutrition-plan', nutritionFixture(), {
    json: () => plan,
  });
  const result = await edge.run();
  assert.equal(result.status, 200);
  assert.equal(edge.calls(), 1);
  assert.equal(result.data.plan.week[0].meals[0].foods.length, 1);
});

test('an invalid model week can be replaced with a validated catalog plan and reused', async () => {
  const tables = nutritionFixture();
  tables.nutrition_goals = {
    daily_kcal: 2700, protein_g: 135, carbs_g: 338, fat_g: 90,
    fiber_g: 38, sodium_max_mg: 2300, meals_per_day: 4,
  };
  tables.user_onboarding_data = [{ meals_per_day: 4, food_preferences: ['omnivore'] }];
  tables.custom_foods = [
    ['Avena en hojuelas', 'Cereales', 380, 13, 66, 7, 10],
    ['Arroz integral cocido', 'Cereales', 130, 3, 28, 1, 2],
    ['Pollo cocido', 'Proteinas', 165, 31, 0, 4, 0],
    ['Brócoli cocido', 'Verduras', 35, 3, 7, 0, 3],
    ['Plátano', 'Frutas', 90, 1, 23, 0, 3],
    ['Almendras', 'Grasas', 580, 21, 22, 50, 12],
    ['Yogur natural', 'Lacteos', 60, 4, 6, 2, 0],
  ].map(([name, category, kcal, protein, carbs, fat, fiber]) => ({
    id: name, name, category, kcal_per_100g: kcal, protein_per_100g: protein,
    carbs_per_100g: carbs, fat_per_100g: fat, fiber_per_100g: fiber,
    sodium_mg_per_100g: 50, serving_grams: 100,
  }));
  const edge = simulate('generate-nutrition-plan', tables, { json: () => ({ week: [] }) });
  const first = await edge.run();
  assert.equal(first.status, 200);
  assert.equal(first.data.plan.week.length, 7);
  assert.equal(edge.calls(), 1);
  const reopened = simulate('generate-nutrition-plan', tables);
  assert.equal((await reopened.run()).data.cached, true);
  assert.equal(reopened.calls(), 0);
});
test('pregnancy and unverifiable allergies pause automatic nutrition before invoking the model', async () => {
  for (const tables of [nutritionFixture({ pregnancy_status: true }), nutritionFixture({}, ['nuts'])]) {
    const edge = simulate('generate-nutrition-plan', tables);
    assert.equal((await edge.run()).data.code, 'nutrition_review_required');
    assert.equal(edge.calls(), 0);
  }
});

function routineFixture() {
  return {
    profiles: { id: 'fixture-user', training_location: 'HOME' },
    user_onboarding_data: [{ session_duration_minutes: 45, available_days: ['0', '2', '4'] }],
    exercise_catalog: ['a', 'b', 'c', 'd'].map((slug) => ({
      slug, name_es: slug, muscle_group_primary: 'Espalda', exercise_type: 'fuerza',
      equipment: slug === 'd' ? ['bandas'] : ['peso corporal'], contraindications: [],
    })),
  };
}

function workout(days, slugs = ['a', 'b', 'c']) {
  return { days: Array.from({ length: days }, (_, day) => ({
    day: day + 1, focus: 'Fixture', exercises: slugs.map((slug) => ({
      slug, sets: 3, reps: '8-12', rest_seconds: 60,
    })),
  })) };
}

test('routines prefer the saved duration and reject incomplete or incompatible days', async () => {
  const tables = routineFixture();
  const edge = simulate('generate-routine', tables, { json: () => workout(3) });
  const good = await edge.run({ session_duration_min: 60 });
  assert.equal(good.status, 200);
  assert.equal(good.data.validated, true);
  assert.equal(edge.writes[0].value.session_duration_min, 45);
  tables.routine_plans = edge.writes[0].value;
  assert.equal((await edge.run()).data.cached, true);
  tables.user_onboarding_data[0].session_duration_minutes = 90;
  assert.equal((await edge.run()).data.cached, false);
  assert.equal(edge.writes[1].value.session_duration_min, 90);
  for (const output of [workout(1), workout(3, ['a', 'b', 'd'])]) {
    const invalid = simulate('generate-routine', routineFixture(), { json: () => output });
    assert.equal((await invalid.run()).status, 422);
    assert.equal(invalid.writes.length, 0);
  }
});

test('Premium chat sends the current user message and stores both halves together', async () => {
  const tables = { profiles: { subscription_tier: 'premium' }, ai_trainer_messages: [] };
  const reply = (options) => {
    assert.equal(options.messages.at(-1).content, 'Pregunta de prueba');
    return 'Respuesta de prueba';
  };
  const good = simulate('ai-trainer-chat', tables, { chat: reply });
  assert.equal((await good.run({ content: 'Pregunta de prueba' })).status, 200);
  assert.equal(good.writes[0].value.length, 2);
  const providerFailure = simulate('ai-trainer-chat', tables, { chat: () => { throw new Error('offline'); } });
  assert.equal((await providerFailure.run({ content: 'Pregunta de prueba' })).status, 502);
  assert.equal(providerFailure.writes.length, 0);
  const saveFailure = simulate('ai-trainer-chat', tables, { chat: reply }, 'ai_trainer_messages');
  assert.equal((await saveFailure.run({ content: 'Pregunta de prueba' })).status, 503);
  const plus = simulate('ai-trainer-chat', { profiles: { subscription_tier: 'plus' } });
  assert.equal((await plus.run({ content: 'Pregunta de prueba' })).status, 403);
});

test('Plus check-in uses a stable reply ID and surfaces database write errors', async () => {
  const tables = { profiles: { subscription_tier: 'plus' },
    ai_weekly_checkins: { id: 'fixture-checkin', user_id: 'fixture-user', response: 'Prueba' } };
  const good = simulate('weekly-checkin-response', tables, { chat: () => 'Respuesta' });
  assert.equal((await good.run({ checkin_id: 'fixture-checkin' })).status, 200);
  assert.equal(good.writes[0].value[1].id, 'fixture-checkin');
  const failed = simulate('weekly-checkin-response', tables, { chat: () => 'Respuesta' }, 'ai_trainer_messages');
  assert.equal((await failed.run({ checkin_id: 'fixture-checkin' })).status, 503);
});

test('monthly report separates insufficient activity from a failed report write', async () => {
  const profiles = { subscription_tier: 'plus' };
  const noData = simulate('generate-monthly-report', { profiles });
  assert.equal((await noData.run()).data.reason, 'insufficient_data');
  assert.equal(noData.calls(), 0);
  const workout_logs = Array.from({ length: 4 }, () => ({ logged_at: '2026-01-01' }));
  const failed = simulate('generate-monthly-report', { profiles, workout_logs }, { chat: () => 'Reporte' }, 'ai_monthly_summaries');
  assert.equal((await failed.run()).status, 503);
});

test('the model override switches to GPT-6 request parameters without network calls', async () => {
  let request;
  const config = { OPENAI_API_KEY: 'fixture', GYMGRAM_OPENAI_FAST_MODEL: 'gpt-6-luna' };
  const context = vm.createContext({
    Deno: { env: { get: (name) => config[name] } },
    fetch: async (_, opts) => {
      request = JSON.parse(opts.body);
      return { ok: true, json: async () => ({
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      }) };
    },
  });
  const call = vm.runInContext(script('_shared/openai.ts') + '\nchatJson', context);
  const response = await call({ messages: [], maxTokens: 400, json: true });
  assert.equal(response.ok, true);
  assert.equal(request.model, 'gpt-6-luna');
  assert.equal(request.reasoning_effort, 'none');
  assert.equal(request.max_completion_tokens, 400);
  assert.equal(request.temperature, undefined);
  assert.equal(request.response_format.type, 'json_object');
});
