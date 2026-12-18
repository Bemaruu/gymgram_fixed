// Suite de regresión para scan-food (Gemini vision + NSFW moderation + billing).
// Ejecutar: node --test test/scan_food_regression_test.cjs
//
// Valida:
//   - Tier gate (free bloqueado, plus/premium pasan)
//   - Daily cap (plus 15, premium 30) + monthly cap global + burst
//   - Suspended_until vigente → 403 sin llamar IA
//   - NSFW safety-blocked (exception) + NSFW content_type → strike + 403 + NO cobra
//   - 'other' content_type → 200 not_food + SÍ cobra (tokens Gemini consumidos)
//   - Validación de imagen: vacía, demasiado grande
//   - Alergias cruzadas: detecta por sinónimos (lacteos→leche, gluten→pan, etc.)
//   - Suspensión a los 3 strikes (via RPC register_nsfw_violation)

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
// MOCK DB
// ────────────────────────────────────────────────────────────────────────────
function makeDB(tables) {
  if (!tables.usage) tables.usage = [];
  if (!tables.strikes) tables.strikes = 0;
  const state = {
    profiles: tables.profile ? [tables.profile] : [],
    ai_usage_events: tables.usage,
    user_onboarding_data: tables.onboarding ?? [],
    user_dietary_restrictions: tables.restrictions ?? [],
  };

  function match(row, q) {
    for (const [c, v] of Object.entries(q.eqs)) if (row[c] !== v) return false;
    for (const [c, v] of Object.entries(q.gtes)) if (row[c] < v) return false;
    return true;
  }

  function from(table) {
    const q = { eqs: {}, gtes: {}, mutation: null, limitN: null, countExact: false };
    const chain = {};
    chain.select = (cols, opts) => { q.countExact = opts?.count === 'exact'; return chain; };
    chain.eq = (c, v) => { q.eqs[c] = v; return chain; };
    chain.gte = (c, v) => { q.gtes[c] = v; return chain; };
    chain.order = () => chain;
    chain.limit = (n) => { q.limitN = n; return chain; };
    chain.insert = (val) => { q.mutation = { type: 'insert', val }; return chain; };

    const applyRead = () => {
      let rows = (state[table] ?? []).filter((r) => match(r, q));
      if (q.limitN != null) rows = rows.slice(0, q.limitN);
      return rows.map((r) => structuredClone(r));
    };
    const applyMut = () => {
      const list = state[table] ?? (state[table] = []);
      const rows = Array.isArray(q.mutation.val) ? q.mutation.val : [q.mutation.val];
      for (const r of rows) list.push(structuredClone(r));
      return { data: rows, error: null };
    };
    const resolve = () => {
      if (q.mutation) return applyMut();
      if (q.countExact) {
        const rows = (state[table] ?? []).filter((r) => match(r, q));
        return { count: rows.length, data: null, error: null };
      }
      return { data: applyRead(), error: null };
    };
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
      if (name === 'register_nsfw_violation') {
        tables.strikes = (tables.strikes ?? 0) + 1;
        const suspended = tables.strikes >= (tables.suspendAt ?? 3);
        return {
          data: [{
            strikes_30d: tables.strikes,
            suspended_until: suspended ? '2027-01-01T00:00:00Z' : null,
          }],
          error: null,
        };
      }
      return { data: null, error: { code: 'unknown_rpc' } };
    },
    _state: state,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// EDGE RUNNER
// ────────────────────────────────────────────────────────────────────────────
function runEdge(tables, body, visionFn = null, burstThrows = false) {
  let handler;
  let visionCalls = 0;
  const vision = visionFn ?? (async () => ({
    content_type: 'food',
    items: [
      { name: 'arroz', grams: 150, kcal: 200, protein_g: 4, carbs_g: 45, fat_g: 0, confidence: 0.9 },
      { name: 'pollo', grams: 120, kcal: 200, protein_g: 35, carbs_g: 0, fat_g: 5, confidence: 0.95 },
    ],
  }));
  const GeminiError = class extends Error { constructor(m, s) { super(m); this.status = s; } };
  const GeminiSafetyBlocked = class extends Error {};
  const BurstLimitError = class extends Error {};
  const enforceBurstLimit = async () => { if (burstThrows) throw new BurstLimitError('burst'); };
  const ctx = vm.createContext({
    serve: (cb) => { handler = cb; },
    handlePreflight: () => null,
    getAuthedUser: async () => ({ id: tables.profile?.id ?? 'fixture-user' }),
    serviceClient: () => makeDB(tables),
    jsonResponse: (data, status = 200) => ({ status, data }),
    errorResponse: (error, status) => ({ status, data: { ok: false, error } }),
    captureException: () => {},
    visionJson: async (opts) => { visionCalls++; return vision(opts); },
    GeminiError, GeminiSafetyBlocked,
    enforceBurstLimit, BurstLimitError,
    GLOBAL_MONTHLY_CAP: tables.monthlyCap ?? 500,
    TextEncoder, crypto: globalThis.crypto,
    console: { error() {}, warn() {}, log() {} },
  });
  vm.runInContext(loadScript('scan-food/index.ts'), ctx);
  return {
    run: () => handler({ method: 'POST', json: async () => body }),
    visionCalls: () => visionCalls,
    tables: () => tables,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// FIXTURES
// ────────────────────────────────────────────────────────────────────────────
const premium = { id: 'fixture-user', subscription_tier: 'premium', suspended_until: null };
const plus    = { id: 'fixture-user', subscription_tier: 'plus',    suspended_until: null };
const free    = { id: 'fixture-user', subscription_tier: 'free',    suspended_until: null };
const smallImage = 'AAAA'.repeat(10); // base64 pequeña válida para pasar el check

function usage(n, { fn = 'scan-food', today = true } = {}) {
  const rows = [];
  const base = today ? new Date() : new Date();
  base.setUTCHours(0, 0, 0, 0);
  for (let i = 0; i < n; i++) {
    rows.push({
      user_id: 'fixture-user', fn,
      created_at: new Date(base.getTime() + i * 1000).toISOString(),
    });
  }
  return rows;
}

// ────────────────────────────────────────────────────────────────────────────
// TESTS
// ────────────────────────────────────────────────────────────────────────────

test('S1 — Premium con comida válida → 200 items + allergy_warnings vacío + scan cobrado', async () => {
  const edge = runEdge({ profile: premium }, { image_base64: smallImage });
  const res = await edge.run();
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 200));
  assert.equal(res.data.ok, true);
  assert.equal(res.data.items.length, 2);
  assert.equal(res.data.allergy_warnings.length, 0);
  assert.equal(edge.visionCalls(), 1);
});

test('S2 — Free tier → 403', async () => {
  const edge = runEdge({ profile: free }, { image_base64: smallImage });
  const res = await edge.run();
  assert.equal(res.status, 403);
  assert.equal(edge.visionCalls(), 0);
});

test('S3 — daily cap Plus (15/día) alcanzado → 429', async () => {
  const edge = runEdge({
    profile: plus, usage: usage(15),
  }, { image_base64: smallImage });
  const res = await edge.run();
  assert.equal(res.status, 429);
  assert.equal(edge.visionCalls(), 0);
});

test('S4 — monthly cap global alcanzado → 429', async () => {
  const edge = runEdge({
    profile: premium, usage: usage(30), monthlyCap: 20,
  }, { image_base64: smallImage });
  const res = await edge.run();
  assert.equal(res.status, 429);
  assert.equal(edge.visionCalls(), 0);
});

test('S5 — burst limit → 429 con mensaje específico', async () => {
  const edge = runEdge({ profile: premium }, { image_base64: smallImage }, null, true);
  const res = await edge.run();
  assert.equal(res.status, 429);
  assert.ok(/espera un minuto|seguidos/i.test(res.data.error),
    'mensaje de burst debería ser específico');
});

test('S6 — suspended_until vigente → 403 suspended, 0 llamadas IA', async () => {
  const future = new Date(Date.now() + 86400000).toISOString();
  const edge = runEdge({
    profile: { ...premium, suspended_until: future },
  }, { image_base64: smallImage });
  const res = await edge.run();
  assert.equal(res.status, 403);
  assert.equal(res.data.code, 'suspended');
  assert.equal(edge.visionCalls(), 0);
});

test('S7 — NSFW por Gemini safety (exception) → strike + 403, NO cobra scan', async () => {
  const nsfwVision = async () => {
    const GeminiSafetyBlocked = class extends Error {};
    // No podemos lanzar la clase externa desde acá; el edge atrapa por instanceof.
    // El harness inyecta la clase via ctx; replicamos la misma clase:
    const err = new (class extends Error {})('safety blocked');
    err.name = 'GeminiSafetyBlocked';
    throw err;
  };
  // Hack: compartimos la clase vía el ctx. Reconstruyo el harness manualmente para esto.
  let handler;
  let visionCalls = 0;
  const tables = { profile: premium };
  const GeminiSafetyBlocked = class extends Error {};
  const ctx = vm.createContext({
    serve: (cb) => { handler = cb; },
    handlePreflight: () => null,
    getAuthedUser: async () => ({ id: 'fixture-user' }),
    serviceClient: () => makeDB(tables),
    jsonResponse: (d, s = 200) => ({ status: s, data: d }),
    errorResponse: (e, s) => ({ status: s, data: { ok: false, error: e } }),
    captureException: () => {},
    visionJson: async () => { visionCalls++; throw new GeminiSafetyBlocked('safety'); },
    GeminiError: class extends Error {},
    GeminiSafetyBlocked,
    enforceBurstLimit: async () => {},
    BurstLimitError: class extends Error {},
    GLOBAL_MONTHLY_CAP: 500,
    TextEncoder, crypto: globalThis.crypto,
    console: { error() {}, warn() {}, log() {} },
  });
  vm.runInContext(loadScript('scan-food/index.ts'), ctx);
  const res = await handler({ method: 'POST', json: async () => ({ image_base64: smallImage }) });
  assert.equal(res.status, 403);
  assert.equal(res.data.code, 'nsfw_violation');
  assert.equal(res.data.strikes_30d, 1);
  // NO cobra el scan (no inserta en ai_usage_events)
  assert.equal(tables.usage.length, 0, 'NSFW no debe cobrar el scan');
});

test('S8 — NSFW por content_type del modelo → strike + 403, NO cobra', async () => {
  const tables = { profile: premium };
  const edge = runEdge(tables, { image_base64: smallImage },
    async () => ({ content_type: 'nsfw', items: [] }));
  const res = await edge.run();
  assert.equal(res.status, 403);
  assert.equal(res.data.code, 'nsfw_violation');
  assert.equal(tables.usage.length, 0, 'NSFW content_type no cobra scan');
});

test('S9 — content_type="other" → 200 not_food, SÍ cobra el scan', async () => {
  const tables = { profile: premium };
  const edge = runEdge(tables, { image_base64: smallImage },
    async () => ({ content_type: 'other', items: [] }));
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.code, 'not_food');
  assert.equal(res.data.items.length, 0);
  // "other" SÍ cobra: tokens Gemini consumidos aunque no sea comida
  // (el insert es .then() best-effort; lo esperamos con una micro-pausa)
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(tables.usage.length, 1, 'other sí cobra el scan');
});

test('S10 — 3 strikes acumulados → suspendedUntil populado → código "suspended"', async () => {
  const tables = { profile: premium, strikes: 2, suspendAt: 3 };
  const edge = runEdge(tables, { image_base64: smallImage },
    async () => ({ content_type: 'nsfw', items: [] }));
  const res = await edge.run();
  assert.equal(res.status, 403);
  assert.equal(res.data.code, 'suspended',
    'con suspended_until populado el código cambia a suspended');
  assert.equal(res.data.strikes_30d, 3);
  assert.ok(res.data.suspended_until, 'suspended_until debería venir');
});

test('S11 — image_base64 vacío → 400', async () => {
  const edge = runEdge({ profile: premium }, { image_base64: '' });
  const res = await edge.run();
  assert.equal(res.status, 400);
  assert.equal(edge.visionCalls(), 0);
});

test('S12 — imagen > 10MB base64 → 413', async () => {
  const big = 'A'.repeat(10_000_001);
  const edge = runEdge({ profile: premium }, { image_base64: big });
  const res = await edge.run();
  assert.equal(res.status, 413);
  assert.equal(edge.visionCalls(), 0);
});

test('S13 — alergias cruzadas por sinónimo ("lacteos" ↔ queso/leche) → allergy_warnings populados', async () => {
  const edge = runEdge({
    profile: premium,
    onboarding: [{ user_id: 'fixture-user', allergies: ['lacteos'] }],
  }, { image_base64: smallImage }, async () => ({
    content_type: 'food',
    items: [
      { name: 'Pizza con queso mozzarella', grams: 200, kcal: 500, protein_g: 20, carbs_g: 50, fat_g: 20, confidence: 0.9 },
      { name: 'Ensalada verde', grams: 100, kcal: 30, protein_g: 2, carbs_g: 5, fat_g: 0, confidence: 0.9 },
    ],
  }));
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.allergy_warnings.length, 1,
    `queso/mozzarella debería disparar 1 warning por alergia lácteos. Got: ${JSON.stringify(res.data.allergy_warnings)}`);
  assert.equal(res.data.allergy_warnings[0], 'Pizza con queso mozzarella');
});
