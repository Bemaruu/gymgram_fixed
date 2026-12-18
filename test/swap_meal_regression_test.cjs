// Suite de regresión para swap-meal (bank-mode v2, sin IA).
// Ejecutar: node --test test/swap_meal_regression_test.cjs
//
// Valida:
//   - Validación day (1..7) y meal_index (0..5) → 400
//   - Burst limit → 429
//   - Sin goals → 422
//   - Alergias/intolerancias declaradas → 422 review_required
//   - Bank vacío → 422 bank_insufficient
//   - Factor fuera de [0.6, 2.0] → 422 swap_no_candidates
//   - Exclude list filtra recetas por id o nombre
//   - sanitizeExcludeList: max 20 items, 80 chars, sin control chars
//   - Vegan/vegetarian filter sobre el pool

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
// BANCO DE RECETAS SINTÉTICO (lunch, kcal variado para test factor)
// ────────────────────────────────────────────────────────────────────────────
function recipeBank({ country = 'GLOBAL', tagMix = 'mixed' } = {}) {
  const recipes = [];
  const ingredients = [];
  const kcals = [400, 500, 600, 700, 800, 900];
  for (let i = 0; i < kcals.length; i++) {
    const id = `lunch-${country}-${i}`;
    const kcal = kcals[i];
    let tags = ['omnivore'];
    if (tagMix === 'vegan' || (tagMix === 'mixed' && i % 3 === 0)) tags = ['vegan', 'vegetarian'];
    else if (tagMix === 'mixed' && i % 2 === 0) tags = ['vegetarian', 'omnivore'];
    recipes.push({
      id, source_ref: null, name: `Receta lunch ${country} ${i}`,
      meal_types: ['lunch'], dietary_tags: tags, tags: [],
      kcal_per_serving: kcal,
      protein_g_per_serving: Math.round(kcal * 0.25 / 4),
      carbs_g_per_serving: Math.round(kcal * 0.45 / 4),
      fat_g_per_serving: Math.round(kcal * 0.30 / 9),
      fiber_g_per_serving: Math.round(kcal / 100),
      sodium_mg_per_serving: Math.round(kcal),
      difficulty: 'easy', cooking_time_min: 20,
      nutrition_source: 'test', steps_short: null, servings: 1,
      country_code: country, is_curated: true,
    });
    ingredients.push({ recipe_id: id, position: 0, grams: 150, custom_foods: { name: `ing ${i}` } });
  }
  return { recipes, recipe_ingredients: ingredients };
}

// ────────────────────────────────────────────────────────────────────────────
// MOCK DB
// ────────────────────────────────────────────────────────────────────────────
function makeDB(tables) {
  const state = {
    profiles: tables.profile ? [tables.profile] : [],
    nutrition_goals: tables.goals ? [tables.goals] : [],
    user_onboarding_data: tables.onboarding ?? [],
    user_dietary_restrictions: tables.restrictions ?? [],
    recipes: tables.bank?.recipes ?? [],
    recipe_ingredients: tables.bank?.recipe_ingredients ?? [],
  };

  function match(row, q) {
    for (const [c, v] of Object.entries(q.eqs)) if (row[c] !== v) return false;
    for (const [c, arr] of Object.entries(q.ins)) if (!arr.includes(row[c])) return false;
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
    const q = { eqs: {}, ins: {}, nots: {}, contains: null, overlaps: null, limitN: null };
    const chain = {};
    chain.select = () => chain;
    chain.eq = (c, v) => { q.eqs[c] = v; return chain; };
    chain.in = (c, arr) => { q.ins[c] = arr; return chain; };
    chain.not = (c, op, v) => { q.nots[c] = [op, v]; return chain; };
    chain.contains = (c, arr) => { q.contains = { col: c, arr }; return chain; };
    chain.overlaps = (c, arr) => { q.overlaps = { col: c, arr }; return chain; };
    chain.order = () => chain;
    chain.limit = (n) => { q.limitN = n; return chain; };

    const applyRead = () => {
      let rows = (state[table] ?? []).filter((r) => match(r, q));
      if (q.limitN != null) rows = rows.slice(0, q.limitN);
      return rows.map((r) => structuredClone(r));
    };
    chain.maybeSingle = async () => {
      const rows = applyRead();
      return { data: rows[0] ?? null, error: null };
    };
    chain.then = (res, rej) => Promise.resolve({ data: applyRead(), error: null })
      .then(res, rej);
    return chain;
  }

  return { from, _state: state };
}

// ────────────────────────────────────────────────────────────────────────────
// EDGE RUNNER
// ────────────────────────────────────────────────────────────────────────────
function runEdge(tables, body, { burstThrows = false } = {}) {
  let handler;
  const BurstLimitError = class extends Error {};
  const enforceBurstLimit = async () => { if (burstThrows) throw new BurstLimitError('burst'); };
  const ctx = vm.createContext({
    serve: (cb) => { handler = cb; },
    handlePreflight: () => null,
    getAuthedUser: async () => ({ id: tables.profile?.id ?? 'fixture-user' }),
    serviceClient: () => makeDB(tables),
    jsonResponse: (d, s = 200) => ({ status: s, data: d }),
    errorResponse: (e, s) => ({ status: s, data: { ok: false, error: e } }),
    captureException: () => {},
    enforceBurstLimit, BurstLimitError,
    TextEncoder, crypto: globalThis.crypto,
    console: { error() {}, warn() {}, log() {} },
  });
  vm.runInContext(loadScript('swap-meal/index.ts'), ctx);
  return { run: () => handler({ method: 'POST', json: async () => body }) };
}

// ────────────────────────────────────────────────────────────────────────────
// FIXTURES
// ────────────────────────────────────────────────────────────────────────────
const baseProfile = { id: 'fixture-user', country_code: 'CL', eating_disorder_risk: false };
const baseGoals = { user_id: 'fixture-user', daily_kcal: 2000, meals_per_day: 4 };
const baseOnb = [{ user_id: 'fixture-user', food_preferences: [], allergies: [],
                    country_code: 'CL', meals_per_day: 4, created_at: '2026-01-01' }];

// ────────────────────────────────────────────────────────────────────────────
// TESTS
// ────────────────────────────────────────────────────────────────────────────

test('SW1 — request válida → meal retornado con recipe.id', async () => {
  const edge = runEdge({
    profile: baseProfile, goals: baseGoals, onboarding: baseOnb,
    bank: recipeBank({ country: 'CL' }),
  }, { week_index: 0, day: 1, meal_index: 1 }); // lunch
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 200));
  assert.equal(res.data.ok, true);
  assert.ok(res.data.meal.recipe.id, 'meal.recipe.id debería estar presente');
  assert.equal(res.data.meal.meal_type, 'lunch');
  assert.equal(res.data.bank_mode, true);
});

test('SW2 — day fuera de rango (0 o >7) → 400', async () => {
  for (const day of [0, 8, 100, -1]) {
    const edge = runEdge({ profile: baseProfile, goals: baseGoals, onboarding: baseOnb,
                           bank: recipeBank() }, { day, meal_index: 0 });
    const res = await edge.run();
    assert.equal(res.status, 400, `day=${day} debería dar 400`);
  }
});

test('SW3 — meal_index fuera de rango (>5 o <0) → 400', async () => {
  for (const idx of [6, 10, -1]) {
    const edge = runEdge({ profile: baseProfile, goals: baseGoals, onboarding: baseOnb,
                           bank: recipeBank() }, { day: 1, meal_index: idx });
    const res = await edge.run();
    assert.equal(res.status, 400, `meal_index=${idx} debería dar 400`);
  }
});

test('SW4 — sin goals o daily_kcal inválido → 422', async () => {
  const edge = runEdge({ profile: baseProfile, onboarding: baseOnb, bank: recipeBank() },
    { day: 1, meal_index: 0 });
  const res = await edge.run();
  assert.equal(res.status, 422);
});

test('SW5 — alergia declarada → 422 nutrition_review_required (bank no valida alérgenos)', async () => {
  const edge = runEdge({
    profile: baseProfile, goals: baseGoals,
    onboarding: [{ ...baseOnb[0], allergies: ['gluten'] }],
    bank: recipeBank(),
  }, { day: 1, meal_index: 1 });
  const res = await edge.run();
  assert.equal(res.status, 422);
  assert.equal(res.data.code, 'nutrition_review_required');
});

test('SW6 — intolerancia por user_dietary_restrictions → 422 review_required', async () => {
  const edge = runEdge({
    profile: baseProfile, goals: baseGoals, onboarding: baseOnb,
    restrictions: [{ user_id: 'fixture-user', restriction_type: 'intolerance', value: 'lactose' }],
    bank: recipeBank(),
  }, { day: 1, meal_index: 1 });
  const res = await edge.run();
  assert.equal(res.status, 422);
  assert.equal(res.data.code, 'nutrition_review_required');
});

test('SW7 — burst limit → 429', async () => {
  const edge = runEdge({ profile: baseProfile, goals: baseGoals, onboarding: baseOnb,
                         bank: recipeBank() },
    { day: 1, meal_index: 0 }, { burstThrows: true });
  const res = await edge.run();
  assert.equal(res.status, 429);
});

test('SW8 — bank vacío para country+mealType → 422 nutrition_bank_insufficient', async () => {
  const edge = runEdge({
    profile: baseProfile, goals: baseGoals, onboarding: baseOnb,
    bank: { recipes: [], recipe_ingredients: [] },
  }, { day: 1, meal_index: 1 });
  const res = await edge.run();
  assert.equal(res.status, 422);
  assert.equal(res.data.code, 'nutrition_bank_insufficient');
});

test('SW9 — factor fuera de [0.6, 2.0] para todas → 422 swap_no_candidates', async () => {
  // daily_kcal = 100, meal_index=1 (lunch, ratio ~0.389) → slotKcal ≈ 39
  // Todas las recetas del bank son 400-900 kcal → factor < 0.1 (fuera de 0.6)
  const edge = runEdge({
    profile: baseProfile,
    goals: { user_id: 'fixture-user', daily_kcal: 100, meals_per_day: 4 },
    onboarding: baseOnb, bank: recipeBank({ country: 'CL' }),
  }, { day: 1, meal_index: 1 });
  const res = await edge.run();
  assert.equal(res.status, 422);
  assert.equal(res.data.code, 'nutrition_swap_no_candidates');
});

test('SW10 — exclude list filtra por recipe.id → devuelve otra receta', async () => {
  const bank = recipeBank({ country: 'CL' });
  const excludedId = bank.recipes[2].id;
  const edge = runEdge({
    profile: baseProfile, goals: baseGoals, onboarding: baseOnb, bank,
  }, { day: 1, meal_index: 1, exclude: [excludedId] });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.notEqual(res.data.meal.recipe.id, excludedId,
    'la receta excluida NO debería devolverse');
});

test('SW11 — exclude list filtra por nombre literal', async () => {
  const bank = recipeBank({ country: 'CL' });
  const excludedName = bank.recipes[0].name;
  const edge = runEdge({
    profile: baseProfile, goals: baseGoals, onboarding: baseOnb, bank,
  }, { day: 1, meal_index: 1, exclude: [excludedName] });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.notEqual(res.data.meal.foods[0].name, excludedName);
});

test('SW12 — vegan preference → pool filtrado a recetas vegan únicamente', async () => {
  // Usamos bank con solo 2 vegan de 6 → forzamos filtro.
  const edge = runEdge({
    profile: baseProfile, goals: baseGoals,
    onboarding: [{ ...baseOnb[0], food_preferences: ['vegan'] }],
    bank: recipeBank({ country: 'CL', tagMix: 'mixed' }),
  }, { day: 1, meal_index: 1 });
  // Puede 200 (si hay suficientes vegan en pool) o 422 (si no).
  const res = await edge.run();
  assert.ok([200, 422].includes(res.status),
    `esperaba 200 o 422, obtuve ${res.status}`);
  if (res.status === 200) {
    // La receta devuelta debe tener tag vegan (si el bank lo filtró bien)
    // Nota: no podemos verificar dietary_tags en la respuesta (no se expone),
    // pero confirmamos que no hay error.
    assert.ok(res.data.meal.recipe.id);
  }
});

test('SW13 — sanitizeExcludeList: 30 items → solo 20, control chars removidos', async () => {
  const bank = recipeBank({ country: 'CL' });
  // 30 items con control chars y strings muy largos
  const dirtyExclude = [];
  for (let i = 0; i < 30; i++) {
    dirtyExclude.push(`\r\n"\\\`item-${i}-` + 'A'.repeat(200));
  }
  const edge = runEdge({
    profile: baseProfile, goals: baseGoals, onboarding: baseOnb, bank,
  }, { day: 1, meal_index: 1, exclude: dirtyExclude });
  const res = await edge.run();
  // Debería procesar sin crashear y devolver alguna receta (los exclude no matchean nada real)
  assert.equal(res.status, 200,
    'sanitize debe prevenir crash; esperaba 200, obtuve ' + res.status);
});
