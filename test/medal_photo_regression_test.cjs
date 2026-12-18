// Suite de regresión para verify-medal-photo (GPT-4o vision + medal gating).
// Ejecutar: node --test test/medal_photo_regression_test.cjs
//
// Valida:
//   - Auth + badge_id válido (en CRITERIA) + image_path requerido
//   - SEGURIDAD: image_path debe empezar con {uid}/ (bloquea cross-user)
//   - Skip IA si ya tiene medalla (progress>=1.0)
//   - Cap diario por medalla (5/día) + monthly cap + burst → 429
//   - Download storage falla → 404 sin cobrar IA
//   - Vision aprueba → inserta medal_submissions + upsert user_badges
//   - Vision rechaza → inserta medal_submissions rejected, NO otorga medalla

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
// MOCK DB + STORAGE
// ────────────────────────────────────────────────────────────────────────────
function makeDB(tables) {
  if (!tables.submissions) tables.submissions = [];
  if (!tables.userBadges) tables.userBadges = [];
  const state = {
    user_badges: tables.userBadges,
    medal_submissions: tables.submissions,
  };

  function match(row, q) {
    for (const [c, v] of Object.entries(q.eqs)) if (row[c] !== v) return false;
    for (const [c, v] of Object.entries(q.gtes)) if (row[c] < v) return false;
    return true;
  }

  function from(table) {
    const q = { eqs: {}, gtes: {}, mutation: null, countExact: false };
    const chain = {};
    chain.select = (cols, opts) => { q.countExact = opts?.count === 'exact'; return chain; };
    chain.eq = (c, v) => { q.eqs[c] = v; return chain; };
    chain.gte = (c, v) => { q.gtes[c] = v; return chain; };
    chain.order = () => chain;
    chain.limit = () => chain;
    chain.insert = (val) => { q.mutation = { type: 'insert', val }; return chain; };
    chain.upsert = (val) => { q.mutation = { type: 'upsert', val }; return chain; };

    const applyRead = () => (state[table] ?? []).filter((r) => match(r, q))
      .map((r) => structuredClone(r));
    const applyMut = () => {
      const list = state[table] ?? (state[table] = []);
      const m = q.mutation;
      if (m.type === 'insert') {
        const rows = Array.isArray(m.val) ? m.val : [m.val];
        for (const r of rows) list.push(structuredClone(r));
        return { data: rows, error: null };
      }
      if (m.type === 'upsert') {
        const existing = list.find((r) => r.user_id === m.val.user_id && r.badge_id === m.val.badge_id);
        if (existing) Object.assign(existing, m.val);
        else list.push(structuredClone(m.val));
        return { data: m.val, error: null };
      }
      return { data: null, error: null };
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
    storage: {
      from: (bucket) => ({
        async download(filePath) {
          if (tables.downloadFails) return { data: null, error: { message: 'not found' } };
          // Blob simulado con arrayBuffer()
          return {
            data: { arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff]).buffer },
            error: null,
          };
        },
      }),
    },
    _state: state,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// EDGE RUNNER
// ────────────────────────────────────────────────────────────────────────────
function runEdge(tables, body, { visionFn = null, capError = null } = {}) {
  let handler;
  let visionCalls = 0;
  const vision = visionFn ?? (async () => ({ approved: true, reason: 'Cumple el criterio' }));
  const UsageCapError = class extends Error {};
  const BurstLimitError = class extends Error {};
  const OpenAIError = class extends Error { constructor(m, s) { super(m); this.status = s; } };
  const enforceMonthlyCap = async () => {
    if (capError === 'quota') throw new UsageCapError('cap');
    if (capError === 'burst') throw new BurstLimitError('burst');
  };
  const ctx = vm.createContext({
    serve: (cb) => { handler = cb; },
    handlePreflight: () => null,
    getAuthedUser: async () => ({ id: tables.authedUser ?? 'fixture-user' }),
    serviceClient: () => makeDB(tables),
    jsonResponse: (d, s = 200) => ({ status: s, data: d }),
    errorResponse: (e, s) => ({ status: s, data: { ok: false, error: e } }),
    captureException: () => {},
    visionJson: async (opts) => { visionCalls++; return vision(opts); },
    OpenAIError,
    enforceMonthlyCap, UsageCapError, BurstLimitError,
    base64Encode: (bytes) => 'base64fake',
    TextEncoder, crypto: globalThis.crypto,
    console: { error() {}, warn() {}, log() {} },
  });
  vm.runInContext(loadScript('verify-medal-photo/index.ts'), ctx);
  return {
    run: () => handler({ method: 'POST', json: async () => body }),
    visionCalls: () => visionCalls,
    tables: () => tables,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// TESTS
// ────────────────────────────────────────────────────────────────────────────

test('V1 — badge válido + imagen aprobada → medal_submissions registrado + user_badges otorgado', async () => {
  const tables = { authedUser: 'fixture-user' };
  const edge = runEdge(tables, { badge_id: 'runner', image_path: 'fixture-user/strava.jpg' });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.approved, true);
  assert.equal(edge.visionCalls(), 1);
  assert.equal(tables.submissions.length, 1);
  assert.equal(tables.submissions[0].status, 'approved');
  assert.equal(tables.userBadges.length, 1);
  assert.equal(tables.userBadges[0].badge_id, 'runner');
  assert.equal(tables.userBadges[0].progress, 1.0);
});

test('V2 — badge_id inexistente → 400 sin IA', async () => {
  const edge = runEdge({}, { badge_id: 'inexistente', image_path: 'fixture-user/x.jpg' });
  const res = await edge.run();
  assert.equal(res.status, 400);
  assert.equal(edge.visionCalls(), 0);
});

test('V3 — image_path vacío → 400 sin IA', async () => {
  const edge = runEdge({}, { badge_id: 'runner', image_path: '' });
  const res = await edge.run();
  assert.equal(res.status, 400);
  assert.equal(edge.visionCalls(), 0);
});

test('V4 — SEGURIDAD: image_path NO empieza con uid → 403 (bloquea cross-user)', async () => {
  const cases = [
    'otro-usuario/strava.jpg',
    '/fixture-user/x.jpg',           // slash inicial
    'fixture-userX/x.jpg',            // prefijo no termina en /
    '../fixture-user/x.jpg',          // path traversal
  ];
  for (const image_path of cases) {
    const edge = runEdge({}, { badge_id: 'runner', image_path });
    const res = await edge.run();
    assert.equal(res.status, 403, `"${image_path}" debería dar 403, obtuve ${res.status}`);
    assert.equal(edge.visionCalls(), 0, `"${image_path}" NO debería llamar IA`);
  }
});

test('V5 — ya tiene la medalla (progress>=1.0) → 200 sin IA, sin tocar medal_submissions', async () => {
  const tables = {
    authedUser: 'fixture-user',
    userBadges: [{ user_id: 'fixture-user', badge_id: 'runner', progress: 1.0 }],
  };
  const edge = runEdge(tables, { badge_id: 'runner', image_path: 'fixture-user/x.jpg' });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.approved, true);
  assert.equal(edge.visionCalls(), 0, 'no debe llamar IA si ya tiene la medalla');
  assert.equal(tables.submissions.length, 0);
});

test('V6 — 5 intentos del día para la misma medalla → 429 sin IA', async () => {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const subs = [];
  for (let i = 0; i < 5; i++) {
    subs.push({
      user_id: 'fixture-user', badge_id: 'runner', status: 'rejected',
      reviewed_at: new Date(today.getTime() + i * 1000).toISOString(),
    });
  }
  const edge = runEdge({ submissions: subs }, { badge_id: 'runner', image_path: 'fixture-user/x.jpg' });
  const res = await edge.run();
  assert.equal(res.status, 429);
  assert.equal(edge.visionCalls(), 0);
});

test('V7 — UsageCapError (monthly) → 429 sin IA', async () => {
  const edge = runEdge({}, { badge_id: 'runner', image_path: 'fixture-user/x.jpg' },
    { capError: 'quota' });
  const res = await edge.run();
  assert.equal(res.status, 429);
  assert.equal(edge.visionCalls(), 0);
});

test('V8 — BurstLimitError → 429 mensaje específico', async () => {
  const edge = runEdge({}, { badge_id: 'runner', image_path: 'fixture-user/x.jpg' },
    { capError: 'burst' });
  const res = await edge.run();
  assert.equal(res.status, 429);
  assert.ok(/minute|minuto|again/i.test(res.data.error), 'mensaje debería mencionar reintentar');
});

test('V9 — download storage falla → 404 sin IA', async () => {
  const edge = runEdge({ downloadFails: true },
    { badge_id: 'runner', image_path: 'fixture-user/strava.jpg' });
  const res = await edge.run();
  assert.equal(res.status, 404);
  assert.equal(edge.visionCalls(), 0, 'no debe llamar IA si no pudo descargar');
});

test('V10 — Vision rechaza → medal_submissions rejected, NO otorga medalla', async () => {
  const tables = { authedUser: 'fixture-user' };
  const edge = runEdge(tables,
    { badge_id: 'conquistador', image_path: 'fixture-user/foto.jpg' },
    { visionFn: async () => ({ approved: false, reason: 'No se ve actividad al aire libre' }) });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.equal(res.data.approved, false);
  assert.equal(edge.visionCalls(), 1);
  assert.equal(tables.submissions.length, 1);
  assert.equal(tables.submissions[0].status, 'rejected');
  assert.equal(tables.userBadges.length, 0, 'rechazo NO debe otorgar medalla');
});

test('V11 — reason del vision se trunca a 160 chars', async () => {
  const tables = { authedUser: 'fixture-user' };
  const longReason = 'A'.repeat(300);
  const edge = runEdge(tables,
    { badge_id: 'runner', image_path: 'fixture-user/x.jpg' },
    { visionFn: async () => ({ approved: true, reason: longReason }) });
  const res = await edge.run();
  assert.equal(res.status, 200);
  assert.ok(res.data.reason.length <= 160, `reason debería estar truncado, length=${res.data.reason.length}`);
});

test('V12 — CRITERIA tiene todas las medallas conocidas (snapshot)', async () => {
  // Protege contra que un deploy renombre o elimine criterios activos.
  const expected = ['conquistador', 'runner', 'renacido'];
  for (const badge of expected) {
    const edge = runEdge({}, { badge_id: badge, image_path: 'fixture-user/x.jpg' });
    const res = await edge.run();
    // No debería dar 400 (badge inválido)
    assert.notEqual(res.status, 400, `medalla "${badge}" debería estar en CRITERIA`);
  }
});
