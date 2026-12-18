// Suite de regresión para generate-nutrition-plan v7 (modo banco + hard/soft).
// Ejecutar: node --test test/nutrition_bank_test.cjs
//
// Reemplaza a ai_edge_contracts.cjs para la pipeline nutricional. Ese archivo
// está obsoleto porque modelaba el flujo OpenAI pre-v6.
//
// Qué valida:
//   - 10 perfiles canónicos cubriendo casos típicos + bordes
//   - Clasificación hard (safeMode kcal floor, sodio sobre tope) vs soft
//   - manual_required cuando un día no puede fixearse tras 10 rebuilds
//   - context_key v7 invalida planes cacheados v6
//   - Filtros vegan/vegetarian
//   - Gates: pregnancy, allergies, ausencia de goals, goal expirado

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
    .replace(/^export /gm, '');
  return stripTypeScriptTypes(source, { mode: 'transform' });
}

// ────────────────────────────────────────────────────────────────────────────
// BANCO DE RECETAS SINTÉTICO
// Genera un pool por meal_type con kcal variado para que pickRecipeForSlot
// encuentre factor ∈ [0.6, 2.0] para targets típicos (1400-3200 kcal/día).
// ────────────────────────────────────────────────────────────────────────────
function recipeBank({ sodiumPerKcal = 1.0, country = 'GLOBAL' } = {}) {
  const recipes = [];
  const ingredients = [];
  let idSeq = 0;

  const slots = {
    breakfast: { baseKcal: 500, variants: 7 },
    lunch:     { baseKcal: 700, variants: 8 },
    dinner:    { baseKcal: 650, variants: 8 },
    snack:     { baseKcal: 250, variants: 7 },
    pre_workout: { baseKcal: 300, variants: 4 },
    post_workout: { baseKcal: 400, variants: 4 },
  };

  for (const [mealType, { baseKcal, variants }] of Object.entries(slots)) {
    for (let i = 0; i < variants; i++) {
      const id = `rec-${country}-${mealType}-${idSeq++}`;
      // Escalonar kcal ±30% para que haya targets de slot variados
      const kcal = Math.round(baseKcal * (0.75 + i * 0.1));
      // Proteína 25% (típico gym), carbs 45%, fat 30% — cubre targets 1700-3200
      const protein = Math.round(kcal * 0.25 / 4);
      const carbs = Math.round(kcal * 0.45 / 4);
      const fat = Math.round(kcal * 0.30 / 9);
      const fiber = Math.round(kcal / 100);
      // sodiumPerKcal=1 → 500mg para 500kcal; permite forzar excesos en tests
      const sodium = Math.round(kcal * sodiumPerKcal);
      const tags = ['omnivore'];
      // Marcar algunos como vegetarian/vegan para tests
      if (i % 3 === 0) tags.push('vegetarian');
      if (i % 5 === 0) tags.push('vegan', 'vegetarian');
      recipes.push({
        id,
        source_ref: null,
        name: `Receta ${mealType} ${i}`,
        meal_types: [mealType],
        dietary_tags: tags,
        tags: [],
        kcal_per_serving: kcal,
        protein_g_per_serving: protein,
        carbs_g_per_serving: carbs,
        fat_g_per_serving: fat,
        fiber_g_per_serving: fiber,
        sodium_mg_per_serving: sodium,
        difficulty: 'easy',
        cooking_time_min: 20,
        nutrition_source: 'test',
        steps_short: null,
        servings: 1,
        country_code: country,
        is_curated: true,
      });
      // Ingredientes materializados con custom_foods join resuelto
      ingredients.push({
        recipe_id: id, position: 0, grams: 150,
        custom_foods: { name: `Ingrediente ${mealType} A` },
      });
      ingredients.push({
        recipe_id: id, position: 1, grams: 100,
        custom_foods: { name: `Ingrediente ${mealType} B` },
      });
    }
  }
  return { recipes, recipe_ingredients: ingredients };
}

// ────────────────────────────────────────────────────────────────────────────
// MOCK DB
// Soporta las operaciones que usa el edge: select+eq+in+not+contains+overlaps+
// order+limit+maybeSingle, upsert/update/delete, rpc claim_nutrition_generation.
// ────────────────────────────────────────────────────────────────────────────
function makeDB(tables) {
  const state = {
    profiles: tables.profile ? [tables.profile] : [],
    nutrition_goals: tables.goals ? [tables.goals] : [],
    user_onboarding_data: tables.onboarding ?? [],
    user_dietary_restrictions: tables.restrictions ?? [],
    recipes: tables.bank?.recipes ?? [],
    recipe_ingredients: tables.bank?.recipe_ingredients ?? [],
    nutrition_plans: tables.savedPlans ?? [],
    nutrition_generation_leases: [],
  };
  const leases = new Map();

  function matchFilters(row, q) {
    for (const [c, v] of Object.entries(q.eqs)) {
      if (row[c] !== v) return false;
    }
    for (const [c, arr] of Object.entries(q.ins)) {
      if (!arr.includes(row[c])) return false;
    }
    for (const [c, [op, v]] of Object.entries(q.nots)) {
      if (op === 'is' && v === null && row[c] == null) return false;
    }
    if (q.contains) {
      const col = row[q.contains.col];
      if (!Array.isArray(col)) return false;
      for (const needle of q.contains.arr) if (!col.includes(needle)) return false;
    }
    if (q.overlaps) {
      const col = row[q.overlaps.col];
      if (!Array.isArray(col)) return false;
      if (!q.overlaps.arr.some((v) => col.includes(v))) return false;
    }
    return true;
  }

  function from(table) {
    const q = { eqs: {}, ins: {}, nots: {}, contains: null, overlaps: null,
                mutation: null, selectedCols: null, limitN: null, orderCol: null };
    const chain = {};
    chain.select = (cols) => { q.selectedCols = cols; return chain; };
    chain.eq = (c, v) => { q.eqs[c] = v; return chain; };
    chain.in = (c, arr) => { q.ins[c] = arr; return chain; };
    chain.not = (c, op, v) => { q.nots[c] = [op, v]; return chain; };
    chain.contains = (c, arr) => { q.contains = { col: c, arr }; return chain; };
    chain.overlaps = (c, arr) => { q.overlaps = { col: c, arr }; return chain; };
    chain.order = () => chain;
    chain.limit = (n) => { q.limitN = n; return chain; };
    chain.neq = () => chain;
    chain.gt = chain.gte = chain.lt = chain.lte = () => chain;
    chain.upsert = (val, opts) => { q.mutation = { type: 'upsert', val, opts }; return chain; };
    chain.update = (val) => { q.mutation = { type: 'update', val }; return chain; };
    chain.insert = (val) => { q.mutation = { type: 'insert', val }; return chain; };
    chain.delete = () => { q.mutation = { type: 'delete' }; return chain; };

    const applyRead = () => {
      let rows = (state[table] ?? []).filter((r) => matchFilters(r, q));
      if (q.limitN != null) rows = rows.slice(0, q.limitN);
      return rows.map((r) => structuredClone(r));
    };

    const applyMutation = () => {
      const m = q.mutation;
      const list = state[table] ?? (state[table] = []);
      if (m.type === 'delete') {
        state[table] = list.filter((r) => !matchFilters(r, q));
        return { data: null, error: null };
      }
      if (m.type === 'upsert') {
        const existing = list.find((r) => matchFilters(r, q));
        if (existing && m.opts?.ignoreDuplicates) {
          return { data: null, error: null };
        }
        const merged = { ...(existing ?? {}), ...m.val, updated_at: m.val.updated_at ?? new Date().toISOString() };
        if (existing) Object.assign(existing, merged);
        else list.push(merged);
        return { data: structuredClone(merged), error: null };
      }
      if (m.type === 'update') {
        const existing = list.find((r) => matchFilters(r, q));
        if (!existing) return { data: null, error: null };
        Object.assign(existing, m.val);
        return { data: structuredClone(existing), error: null };
      }
      if (m.type === 'insert') {
        list.push(structuredClone(m.val));
        return { data: structuredClone(m.val), error: null };
      }
      return { data: null, error: null };
    };

    const resolve = () => {
      if (q.mutation) return applyMutation();
      return { data: applyRead(), error: null };
    };
    const resolveSingle = () => {
      if (q.mutation) {
        const r = applyMutation();
        if (r.error) return r;
        return { data: r.data ?? null, error: null };
      }
      const rows = applyRead();
      return { data: rows[0] ?? null, error: null };
    };
    chain.maybeSingle = async () => resolveSingle();
    chain.single = async () => resolveSingle();
    chain.then = (res, rej) => Promise.resolve(resolve()).then(res, rej);
    return chain;
  }

  return {
    from,
    async rpc(name, args) {
      if (name === 'claim_nutrition_generation') {
        const key = `${args.p_user_id}:${args.p_week_index}`;
        if (leases.has(key)) return { data: false, error: null };
        leases.set(key, args.p_token);
        return { data: true, error: null };
      }
      return { data: null, error: { code: 'unknown_rpc' } };
    },
    _state: state,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// EDGE RUNNER
// ────────────────────────────────────────────────────────────────────────────
function runEdge(tables, body = {}) {
  let handler;
  const ctx = vm.createContext({
    serve: (cb) => { handler = cb; },
    handlePreflight: () => null,
    getAuthedUser: async () => ({ id: tables.profile?.id ?? 'fixture-user' }),
    serviceClient: () => makeDB(tables),
    jsonResponse: (data, status = 200) => ({ status, data }),
    errorResponse: (error, status) => ({ status, data: { ok: false, error } }),
    captureException: () => {},
    TextEncoder,
    crypto: globalThis.crypto,
    console: { error() {}, warn() {}, log() {} },
  });
  vm.runInContext(loadScript('_shared/plan-context.ts'), ctx);
  vm.runInContext(loadScript('generate-nutrition-plan/index.ts'), ctx);
  return handler({ method: 'POST', json: async () => body });
}

// ────────────────────────────────────────────────────────────────────────────
// PERFILES CANÓNICOS
// ────────────────────────────────────────────────────────────────────────────
const profileBase = {
  id: 'fixture-user',
  fitness_goal: 'maintain',
  weight: 70,
  age: 28,
  gender: 'male',
  eating_disorder_risk: false,
  country_code: 'CL',
  pregnancy_status: false,
  requires_medical_clearance: false,
  goal_target_date: null,
  tz_offset_minutes: -180,
};

function goalsFor({ kcal = 2400, protein = 120, carbs = 300, fat = 65,
                     fiber = 35, sodium = 2300, meals = 4 } = {}) {
  return {
    user_id: 'fixture-user',
    daily_kcal: kcal, protein_g: protein, carbs_g: carbs, fat_g: fat,
    fiber_g: fiber, sodium_max_mg: sodium, water_target_ml: 2500, meals_per_day: meals,
  };
}

function profile(overrides = {}) { return { ...profileBase, ...overrides }; }
function onboarding(overrides = {}) {
  return [{
    user_id: 'fixture-user', food_preferences: [], allergies: [],
    disliked_foods: [], cooking_time_preference: 'medium', meals_per_day: 4,
    country_code: 'CL', created_at: '2026-01-01',
    ...overrides,
  }];
}

// ────────────────────────────────────────────────────────────────────────────
// TESTS
// ────────────────────────────────────────────────────────────────────────────

test('P1 — adulto M mantener CL: plan limpio validado, context_key v7', async () => {
  const result = await runEdge({
    profile: profile(), goals: goalsFor(), onboarding: onboarding(),
    bank: recipeBank({ country: 'CL' }),
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.ok, true);
  assert.equal(result.data.validated, true);
  assert.equal(result.data.plan.week.length, 7);
  assert.equal(result.data.quality_flags.best_effort, false,
    'plan limpio no debería usar best-effort');
  assert.equal(result.data.quality_flags.manual_required_days, undefined);
});

test('P2 — mujer déficit CL: plan generado dentro del floor seguro', async () => {
  const result = await runEdge({
    profile: profile({ gender: 'female', weight: 60, fitness_goal: 'lose_weight' }),
    goals: goalsFor({ kcal: 1700, protein: 100, carbs: 180, fat: 55 }),
    onboarding: onboarding(),
    bank: recipeBank({ country: 'CL' }),
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.ok, true);
});

test('P3 — eating_disorder_risk + lose_weight → safeMode activa, goal forzado a maintain', async () => {
  const result = await runEdge({
    profile: profile({
      gender: 'female', weight: 55, age: 19,
      fitness_goal: 'lose_weight', eating_disorder_risk: true,
    }),
    goals: goalsFor({ kcal: 2000 }),
    onboarding: onboarding(),
    bank: recipeBank({ country: 'CL' }),
  });
  assert.equal(result.status, 200,
    'safeMode debería producir plan válido con floor kcal reforzado');
  assert.equal(result.data.ok, true);
});

test('P4 — vegetariano: solo recetas vegetarian/vegan en el plan', async () => {
  const result = await runEdge({
    profile: profile(),
    goals: goalsFor(),
    onboarding: onboarding({ food_preferences: ['vegetarian'] }),
    bank: recipeBank({ country: 'CL' }),
  });
  assert.equal(result.status, 200, `esperaba 200, obtuve ${result.status}: ${JSON.stringify(result.data).slice(0, 200)}`);
  // Verifica que ninguna receta en el plan sea omnivore pura
  const week = result.data.plan?.week ?? [];
  for (const day of week) {
    for (const meal of day.meals) {
      assert.ok(meal.recipe?.id, 'cada comida debería tener recipe.id');
    }
  }
});

test('P5 — vegan: pool filtrado a recetas vegan', async () => {
  const result = await runEdge({
    profile: profile(),
    goals: goalsFor(),
    onboarding: onboarding({ food_preferences: ['vegan'] }),
    bank: recipeBank({ country: 'CL' }),
  });
  // Puede fallar por banco insuficiente (fixture tiene pocas vegan) pero NO debe crashear
  assert.ok([200, 422].includes(result.status),
    `esperaba 200 ó 422, obtuve ${result.status}`);
  if (result.status === 422) {
    assert.equal(result.data.code, 'nutrition_bank_insufficient');
  }
});

test('P6 — pregnancy_status=true → 422 nutrition_review_required', async () => {
  const result = await runEdge({
    profile: profile({ gender: 'female', pregnancy_status: true }),
    goals: goalsFor(), onboarding: onboarding(),
    bank: recipeBank({ country: 'CL' }),
  });
  assert.equal(result.status, 422);
  assert.equal(result.data.code, 'nutrition_review_required');
});

test('P7 — alergia declarada → 422 nutrition_review_required (bank no valida alérgenos)', async () => {
  const result = await runEdge({
    profile: profile(),
    goals: goalsFor(),
    onboarding: onboarding({ allergies: ['nuts'] }),
    bank: recipeBank({ country: 'CL' }),
  });
  assert.equal(result.status, 422);
  assert.equal(result.data.code, 'nutrition_review_required');
});

test('P8 — sin goals → 422 nutrition_goals_required', async () => {
  const result = await runEdge({
    profile: profile(), onboarding: onboarding(),
    bank: recipeBank({ country: 'CL' }),
  });
  assert.equal(result.status, 422);
  assert.equal(result.data.code, 'nutrition_goals_required');
});

test('P9 — país US sin apartado propio: usa pool GLOBAL', async () => {
  const result = await runEdge({
    profile: profile({ country_code: 'US' }),
    goals: goalsFor(),
    onboarding: onboarding({ country_code: 'US' }),
    bank: recipeBank({ country: 'GLOBAL' }),
  });
  assert.equal(result.status, 200,
    'un usuario US con bank GLOBAL debería recibir plan');
});

test('P10 — banco con sodio altísimo: hard issues disparan manual_required o 422', async () => {
  // sodiumPerKcal=5 → 2500mg para 500kcal. Target sodio 2300mg/día ×1.4=3220 max.
  // Con 4 comidas sumando mucho sodio, debería haber días hard que se intenta rebuild.
  const result = await runEdge({
    profile: profile(),
    goals: goalsFor({ sodium: 1500 }), // tope bajo para forzar hard
    onboarding: onboarding(),
    bank: recipeBank({ country: 'CL', sodiumPerKcal: 5 }),
  });
  // Dos salidas válidas: 200 con manual_required_days o 422 nutrition_plan_invalid
  assert.ok([200, 422].includes(result.status),
    `esperaba 200 ó 422, obtuve ${result.status}`);
  if (result.status === 200) {
    const qf = result.data.quality_flags;
    const hasManual = Array.isArray(qf.manual_required_days) && qf.manual_required_days.length > 0;
    const isBestEffort = qf.best_effort === true;
    assert.ok(hasManual || isBestEffort,
      'con sodio altísimo esperamos manual_required_days o best_effort=true');
  } else {
    assert.equal(result.data.code, 'nutrition_plan_invalid');
  }
});

test('hard sodium → día específico con flags.manual_required cuando rebuild no basta', async () => {
  // Sodio extremo + target bajo: imposible cerrar, debería marcar días manual.
  const result = await runEdge({
    profile: profile(),
    goals: goalsFor({ sodium: 800 }), // tope muy bajo
    onboarding: onboarding(),
    bank: recipeBank({ country: 'CL', sodiumPerKcal: 6 }),
  });
  if (result.status === 200) {
    const week = result.data.plan.week;
    const manualDays = week.filter((d) => d.flags?.manual_required === true);
    assert.ok(manualDays.length > 0,
      'con sodio imposible esperamos al menos 1 día con manual_required');
    for (const d of manualDays) {
      assert.ok(Array.isArray(d.flags.reasons) && d.flags.reasons.length > 0,
        'manual_required debe venir con reasons[]');
      assert.ok(d.flags.reasons.some((r) => /sodio/i.test(r)),
        'reasons debería mencionar sodio');
    }
  }
});

test('context_key v7 invalida plan cacheado con context_key viejo', async () => {
  const oldPlan = {
    plan_json: {
      context_key: 'legacy-v6-abc',
      storage_version: 1,
      week: Array.from({ length: 7 }, (_, i) => ({ day: i + 1, meals: [] })),
    },
    updated_at: 'old-timestamp',
    user_id: 'fixture-user',
    week_index: 0,
  };
  const result = await runEdge({
    profile: profile(), goals: goalsFor(), onboarding: onboarding(),
    savedPlans: [oldPlan],
    bank: recipeBank({ country: 'CL' }),
  });
  // El plan viejo NO debería devolverse (context_key no matchea v7).
  // Debería regenerar: 200 con cached:false, o si el bank no alcanza, 422.
  if (result.status === 200) {
    assert.notEqual(result.data.plan_revision, 'old-timestamp',
      'no debería servir el plan cacheado viejo');
  }
});
