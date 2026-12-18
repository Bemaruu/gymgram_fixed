// generate-nutrition-plan — PLAN SEMANAL desde BANCO de recetas curadas.
//
// Arquitectura v6-bank-global (2026-12-11): selección algorítmica de recetas
// pre-curadas (public.recipes WHERE is_curated=true). Cada receta tiene
// macros verificados por serving + meal_types + dietary_tags. El algoritmo:
//   1) carga recetas del país del usuario + pool GLOBAL (pan-latino),
//   2) para cada día+comida elige una receta y aplica factor_escala
//      ∈ [0.6, 2.0] para calzar kcal del slot,
//   3) valida sumas diarias y promedio semanal.
//
// Países sin apartado propio (US, UY, etc.) usan sólo el pool GLOBAL.
//
// Sin llamadas a OpenAI en el flujo principal. OpenAI queda sólo para
// chat educativo (nutrition-coach-explain) y swap especiales.
//
// Body opcional: { week_index?: number }

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { errorResponse, handlePreflight, jsonResponse } from '../_shared/cors.ts';
import { getAuthedUser, serviceClient } from '../_shared/supabase.ts';
import { captureException } from '../_shared/sentry.ts';
import { planContextKey } from '../_shared/plan-context.ts';

type BankRecipe = {
  id: string;
  source_ref: string | null;
  name: string;
  meal_types: string[];
  dietary_tags: string[];
  tags: string[];
  kcal_per_serving: number;
  protein_g_per_serving: number;
  carbs_g_per_serving: number;
  fat_g_per_serving: number;
  fiber_g_per_serving: number;
  sodium_mg_per_serving: number;
  difficulty: string | null;
  cooking_time_min: number | null;
  nutrition_source: string | null;
  steps_short: string | null;
  servings: number;
  ingredients: Array<{ name: string; grams: number }>;
  total_grams: number;
};

type MealOutput = {
  meal_type: string;
  rationale?: string;
  foods: Array<{
    name: string;
    grams: number;
    kcal: number;
    protein: number;
    carbs: number;
    fat: number;
    fiber: number;
    sodium: number;
    category: string;
  }>;
  recipe?: {
    id: string;
    source_ref: string | null;
    factor_escala: number;
    difficulty: string | null;
    cooking_time_min: number | null;
    steps_short: string | null;
    nutrition_source: string | null;
    ingredients: Array<{ name: string; grams: number }>;
  };
};

type DayPlan = {
  day: number;
  meals: MealOutput[];
  daily_totals?: {
    kcal: number; protein: number; carbs: number; fat: number;
    fiber: number; sodium: number;
  };
  // Si tras reintentos no logramos cumplir límites duros (piso kcal safeMode
  // o tope sodio), marcamos el día para que el frontend pida elegir manual.
  flags?: { manual_required?: boolean; reasons?: string[] };
};

type WeeklyPlan = {
  reasoning?: string;
  meta_warnings?: Record<string, string>;
  week: DayPlan[];
};

type StoredWeeklyPlan = WeeklyPlan & { context_key?: string; storage_version?: number };

const MEAL_LABELS: Record<string, string> = {
  breakfast: 'Desayuno',
  lunch: 'Almuerzo',
  dinner: 'Cena',
  snack: 'Merienda',
  pre_workout: 'Pre-entreno',
  post_workout: 'Post-entreno',
};

// Fracción aproximada de kcal diarias por tipo de comida (suma por meal list).
const MEAL_KCAL_RATIOS: Record<string, number> = {
  breakfast: 0.25,
  lunch: 0.35,
  dinner: 0.30,
  snack: 0.10,
  pre_workout: 0.12,
  post_workout: 0.18,
};

const FACTOR_MIN = 0.6;
const FACTOR_MAX = 2.0;

function mealsByCount(n: number): string[] {
  if (n === 2) return ['lunch', 'dinner'];
  if (n === 3) return ['breakfast', 'lunch', 'dinner'];
  if (n === 4) return ['breakfast', 'lunch', 'snack', 'dinner'];
  if (n === 5) return ['breakfast', 'snack', 'lunch', 'snack', 'dinner'];
  return ['breakfast', 'snack', 'lunch', 'snack', 'dinner', 'snack'];
}

function normalizeRatios(meals: string[]): number[] {
  const raw = meals.map((m) => MEAL_KCAL_RATIOS[m] ?? 0.15);
  const total = raw.reduce((s, v) => s + v, 0);
  return raw.map((v) => v / total);
}

type Targets = {
  kcal: number; protein: number; carbs: number; fat: number;
  fiber: number; sodium: number; safeMode: boolean;
};

function readSavedWeek(plan: StoredWeeklyPlan | undefined, contextKey: string) {
  if (plan?.context_key !== contextKey || plan.storage_version !== 1 ||
      !Array.isArray(plan.week) ||
      plan.week.length !== 7) return null;
  const { context_key: _contextKey, storage_version: _storageVersion, ...weekPlan } = plan;
  return weekPlan;
}

// Carga las recetas curadas del país filtradas por restricción dietaria.
// Devuelve también los ingredientes con nombre (para UI) y gramaje base.
async function loadBankRecipes(
  supabase: ReturnType<typeof serviceClient>,
  countryCode: string,
  isVegetarian: boolean,
  isVegan: boolean,
): Promise<BankRecipe[]> {
  // Trae recetas del país del usuario + pool GLOBAL (pan-latino). Si el país
  // no tiene apartado específico (ej. US, UY), el pool GLOBAL es suficiente
  // para generar un plan semanal (70 recetas variadas).
  let query = supabase.from('recipes')
    .select('id, source_ref, name, meal_types, dietary_tags, tags, kcal_per_serving, protein_g_per_serving, carbs_g_per_serving, fat_g_per_serving, fiber_g_per_serving, sodium_mg_per_serving, difficulty, cooking_time_min, nutrition_source, steps_short, servings, country_code')
    .eq('is_curated', true)
    .in('country_code', [countryCode, 'GLOBAL'])
    .not('meal_types', 'is', null)
    .not('kcal_per_serving', 'is', null);
  if (isVegan) query = query.contains('dietary_tags', ['vegan']);
  else if (isVegetarian) query = query.overlaps('dietary_tags', ['vegetarian', 'vegan']);

  const { data: rows, error } = await query;
  if (error) throw error;
  const recipes = rows ?? [];
  if (recipes.length === 0) return [];

  const ids = recipes.map((r) => r.id);
  const { data: ingRows, error: ingErr } = await supabase
    .from('recipe_ingredients')
    .select('recipe_id, position, grams, custom_foods!inner(name)')
    .in('recipe_id', ids)
    .order('position', { ascending: true });
  if (ingErr) throw ingErr;
  type IngRow = { recipe_id: string; grams: number; custom_foods: { name: string } | { name: string }[] };
  const byRecipe = new Map<string, Array<{ name: string; grams: number }>>();
  for (const raw of (ingRows ?? []) as IngRow[]) {
    const cf = Array.isArray(raw.custom_foods) ? raw.custom_foods[0] : raw.custom_foods;
    const name = cf?.name;
    if (!name || !Number.isFinite(raw.grams) || raw.grams <= 0) continue;
    const bucket = byRecipe.get(raw.recipe_id) ?? [];
    bucket.push({ name, grams: Number(raw.grams) });
    byRecipe.set(raw.recipe_id, bucket);
  }

  return recipes.map((r) => {
    const ingredients = byRecipe.get(r.id) ?? [];
    const total_grams = ingredients.reduce((s, i) => s + i.grams, 0);
    return {
      id: r.id,
      source_ref: r.source_ref ?? null,
      name: r.name,
      meal_types: (r.meal_types ?? []) as string[],
      dietary_tags: (r.dietary_tags ?? []) as string[],
      tags: (r.tags ?? []) as string[],
      kcal_per_serving: Number(r.kcal_per_serving),
      protein_g_per_serving: Number(r.protein_g_per_serving ?? 0),
      carbs_g_per_serving: Number(r.carbs_g_per_serving ?? 0),
      fat_g_per_serving: Number(r.fat_g_per_serving ?? 0),
      fiber_g_per_serving: Number(r.fiber_g_per_serving ?? 0),
      sodium_mg_per_serving: Number(r.sodium_mg_per_serving ?? 0),
      difficulty: r.difficulty ?? null,
      cooking_time_min: r.cooking_time_min ?? null,
      nutrition_source: r.nutrition_source ?? null,
      steps_short: r.steps_short ?? null,
      servings: Number(r.servings ?? 1),
      ingredients,
      total_grams,
    };
  }).filter((r) => r.meal_types.length > 0 && r.total_grams > 0);
}

// Construye la comida materializada aplicando factor_escala a la receta
// completa. Las macros vienen del per_serving del banco (verificado por
// libro UChile en 36/60, suma de ingredientes en 24/60) para evitar el
// problema de ingredientes UNMAPPED con nutrientes en 0.
function buildMealFromRecipe(
  recipe: BankRecipe,
  factor: number,
  mealType: string,
): MealOutput {
  const f = Math.max(FACTOR_MIN, Math.min(FACTOR_MAX, factor));
  const macros = {
    kcal: recipe.kcal_per_serving * f,
    protein: recipe.protein_g_per_serving * f,
    carbs: recipe.carbs_g_per_serving * f,
    fat: recipe.fat_g_per_serving * f,
    fiber: recipe.fiber_g_per_serving * f,
    sodium: recipe.sodium_mg_per_serving * f,
  };
  const scaledIngredients = recipe.ingredients.map((ing) => ({
    name: ing.name,
    grams: Math.round(ing.grams * f * 10) / 10,
  }));
  return {
    meal_type: mealType,
    foods: [{
      name: recipe.name,
      grams: Math.round(recipe.total_grams * f),
      category: 'Preparaciones',
      ...macros,
    }],
    recipe: {
      id: recipe.id,
      source_ref: recipe.source_ref,
      factor_escala: Math.round(f * 100) / 100,
      difficulty: recipe.difficulty,
      cooking_time_min: recipe.cooking_time_min,
      steps_short: recipe.steps_short,
      nutrition_source: recipe.nutrition_source,
      ingredients: scaledIngredients,
    },
  };
}

type Tolerance = {
  dailyKcalPct: number;
  proteinMinPct: number;
  weeklyKcalPct: number;
  fiberMinPct: number;
  sodiumMaxPct: number;
};

// 3er tier (0.22 / 0.80) habilita 3 meses: los targets kcal/macros del método
// ya están clampados a pisos seguros, aquí solo se ensancha la rigidez con que
// la composición de recetas los aproxima. En safeMode (eating_disorder_risk o
// floor aplicado), kcalMin sigue siendo >= target → nunca subaliman.
const TOLERANCES: Tolerance[] = [
  { dailyKcalPct: 0.12, proteinMinPct: 0.90, weeklyKcalPct: 0.05, fiberMinPct: 0.80, sodiumMaxPct: 1.15 },
  { dailyKcalPct: 0.18, proteinMinPct: 0.85, weeklyKcalPct: 0.10, fiberMinPct: 0.70, sodiumMaxPct: 1.30 },
  { dailyKcalPct: 0.22, proteinMinPct: 0.80, weeklyKcalPct: 0.15, fiberMinPct: 0.60, sodiumMaxPct: 1.40 },
];

function dayTotals(day: DayPlan) {
  const totals = { kcal: 0, protein: 0, carbs: 0, fat: 0, fiber: 0, sodium: 0 };
  for (const meal of day.meals) {
    for (const food of meal.foods) {
      totals.kcal += food.kcal; totals.protein += food.protein;
      totals.carbs += food.carbs; totals.fat += food.fat;
      totals.fiber += food.fiber; totals.sodium += food.sodium;
    }
  }
  return totals;
}

// Issues HARD (nunca se perdonan, bloquean entrega):
//  - safeMode: kcal del día bajo el piso seguro (targets.kcal)
//  - sodio del día sobre el tope de la tolerancia
// Issues SOFT (tolerables en best-effort, hasta 4 en la semana):
//  - kcal sobre el techo diario
//  - proteína por debajo del mínimo tolerado
//  - kcal promedio semanal fuera de banda
//  - fibra promedio baja
//  - kcal del día bajo rango (no safeMode) — ya aplica tolerancia
type DayValidation = { day: number; hard: string[]; soft: string[] };
type PlanValidation = {
  dayIssues: DayValidation[];
  weeklySoft: string[];
  totalHard: number;
  totalSoft: number;
};

function validateDay(day: DayPlan, targets: Targets, tol: Tolerance): DayValidation {
  const t = dayTotals(day);
  day.daily_totals = t;
  const hard: string[] = [];
  const soft: string[] = [];
  const kcalMin = targets.kcal * (targets.safeMode ? 1 : (1 - tol.dailyKcalPct));
  const kcalMax = targets.kcal * (1 + tol.dailyKcalPct);
  if (t.kcal < kcalMin) {
    const msg = `día ${day.day}: ${Math.round(t.kcal)} kcal bajo mínimo ${Math.round(kcalMin)}`;
    if (targets.safeMode) hard.push(msg); else soft.push(msg);
  } else if (t.kcal > kcalMax) {
    soft.push(`día ${day.day}: ${Math.round(t.kcal)} kcal sobre máximo ${Math.round(kcalMax)}`);
  }
  if (t.protein < targets.protein * tol.proteinMinPct) {
    soft.push(`día ${day.day}: proteína ${Math.round(t.protein)}g < ${Math.round(targets.protein * tol.proteinMinPct)}`);
  }
  if (t.sodium > targets.sodium * tol.sodiumMaxPct) {
    hard.push(`día ${day.day}: sodio ${Math.round(t.sodium)}mg sobre tope ${Math.round(targets.sodium * tol.sodiumMaxPct)}`);
  }
  return { day: day.day, hard, soft };
}

function validatePlan(plan: WeeklyPlan, targets: Targets, tol: Tolerance): PlanValidation {
  const dayIssues = plan.week.map((d) => validateDay(d, targets, tol));
  const sumKcal = plan.week.reduce((s, d) => s + (d.daily_totals?.kcal ?? 0), 0);
  const sumFiber = plan.week.reduce((s, d) => s + (d.daily_totals?.fiber ?? 0), 0);
  const avgKcal = sumKcal / plan.week.length;
  const avgFiber = sumFiber / plan.week.length;
  const weeklySoft: string[] = [];
  if (Math.abs(avgKcal / targets.kcal - 1) > tol.weeklyKcalPct) {
    weeklySoft.push(`promedio kcal ${Math.round(avgKcal)} fuera de ±${Math.round(tol.weeklyKcalPct * 100)}%`);
  }
  if (avgFiber < targets.fiber * tol.fiberMinPct) {
    weeklySoft.push(`fibra promedio ${Math.round(avgFiber)}g < ${Math.round(targets.fiber * tol.fiberMinPct)}`);
  }
  const totalHard = dayIssues.reduce((s, d) => s + d.hard.length, 0);
  const totalSoft = dayIssues.reduce((s, d) => s + d.soft.length, 0) + weeklySoft.length;
  return { dayIssues, weeklySoft, totalHard, totalSoft };
}

// PRNG determinístico por (user, week) para variedad reproducible.
function mulberry32(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6D2B79F5) >>> 0;
    let r = t;
    r = Math.imul(r ^ (r >>> 15), r | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

// Selecciona la mejor receta para un slot dado:
// - factor requerido debe caer en [FACTOR_MIN, FACTOR_MAX]
// - penaliza recetas usadas >3x esta semana
// - evita repetir misma receta en el mismo meal_type del día anterior
// - penaliza sodio escalado del slot sobre el presupuesto del slot (sodio es
//   lo que más revienta en comida chilena: cazuelas/guisos/sopas)
// - prioriza score más cercano a 1.0 (menos distorsión)
function pickRecipeForSlot(
  pool: BankRecipe[],
  slotKcal: number,
  slotSodiumBudget: number,
  usage: Map<string, number>,
  lastDayByMeal: Map<string, string | undefined>,
  mealType: string,
  rnd: () => number,
  recentDinnerIds: Set<string>,
): { recipe: BankRecipe; factor: number } | null {
  const candidates = pool
    .filter((r) => r.meal_types.includes(mealType))
    .map((r) => {
      const factor = slotKcal / r.kcal_per_serving;
      if (!Number.isFinite(factor) || factor < FACTOR_MIN || factor > FACTOR_MAX) return null;
      const used = usage.get(r.id) ?? 0;
      if (used >= 3) return null;
      let penalty = 0;
      if (mealType === 'dinner' && recentDinnerIds.has(r.id)) penalty += 100;
      if (lastDayByMeal.get(mealType) === r.id) penalty += 50;
      penalty += used * 10;
      const scaledSodium = r.sodium_mg_per_serving * factor;
      const sodiumRatio = slotSodiumBudget > 0 ? scaledSodium / slotSodiumBudget : 0;
      // Penalty cuadrático sobre el exceso: receta en budget (ratio<=1) no suma,
      // 2x budget suma 1.0, 3x suma 4.0. Supera a la distorsión de kcal.
      if (sodiumRatio > 1) penalty += Math.pow(sodiumRatio - 1, 2) * 10;
      const distortion = Math.abs(factor - 1);
      return { recipe: r, factor, score: distortion + penalty + rnd() * 0.5 };
    })
    .filter((x): x is { recipe: BankRecipe; factor: number; score: number } => x !== null);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.score - b.score);
  return { recipe: candidates[0].recipe, factor: candidates[0].factor };
}

type BuildArgs = {
  pool: BankRecipe[];
  meals: string[];
  targets: Targets;
  seed: number;
  pastRecipeIds: Set<string>;
};

function buildWeekFromBank(args: BuildArgs): { plan: WeeklyPlan | null; bottleneck?: string } {
  const { pool, meals, targets, seed, pastRecipeIds } = args;
  const ratios = normalizeRatios(meals);
  const rnd = mulberry32(seed);
  const usage = new Map<string, number>();
  for (const id of pastRecipeIds) usage.set(id, 1);
  const lastDayByMeal = new Map<string, string | undefined>();
  const recentDinnerIds = new Set<string>();

  const week: DayPlan[] = [];
  for (let day = 1; day <= 7; day++) {
    const mealsOut: MealOutput[] = [];
    const todayDinnerIds: string[] = [];
    for (let i = 0; i < meals.length; i++) {
      const mealType = meals[i];
      const slotKcal = targets.kcal * ratios[i];
      const slotSodiumBudget = targets.sodium * ratios[i];
      const choice = pickRecipeForSlot(
        pool, slotKcal, slotSodiumBudget, usage, lastDayByMeal, mealType, rnd, recentDinnerIds,
      );
      if (!choice) return { plan: null, bottleneck: `${mealType} día ${day}` };
      usage.set(choice.recipe.id, (usage.get(choice.recipe.id) ?? 0) + 1);
      lastDayByMeal.set(mealType, choice.recipe.id);
      if (mealType === 'dinner') todayDinnerIds.push(choice.recipe.id);
      mealsOut.push(buildMealFromRecipe(choice.recipe, choice.factor, mealType));
    }
    // dinner-no-consecutivo: solo el día actual bloquea el siguiente
    recentDinnerIds.clear();
    for (const id of todayDinnerIds) recentDinnerIds.add(id);
    week.push({ day, meals: mealsOut });
  }
  return { plan: { week } };
}

// Reconstruye SOLO un día específico preservando el resto de la semana.
// Se usa cuando un día tiene issues hard (piso kcal safeMode o sodio sobre
// tope): preferimos mantener los 6 días buenos y reintentar el malo con
// otras recetas antes de tirar la semana completa.
function rebuildDay(
  currentWeek: WeeklyPlan,
  dayNumber: number,
  pool: BankRecipe[],
  meals: string[],
  targets: Targets,
  seed: number,
  pastRecipeIds: Set<string>,
): DayPlan | null {
  const ratios = normalizeRatios(meals);
  const rnd = mulberry32(seed);
  const usage = new Map<string, number>();
  for (const id of pastRecipeIds) usage.set(id, 1);
  // Cuenta uso en los OTROS días para no repetir recetas ya usadas esta semana
  for (const d of currentWeek.week) {
    if (d.day === dayNumber) continue;
    for (const m of d.meals) {
      const id = m.recipe?.id;
      if (id) usage.set(id, (usage.get(id) ?? 0) + 1);
    }
  }
  // Contexto del día anterior para no repetir misma receta en el mismo meal
  const prev = currentWeek.week.find((d) => d.day === dayNumber - 1);
  const lastDayByMeal = new Map<string, string | undefined>();
  const recentDinnerIds = new Set<string>();
  if (prev) {
    for (const m of prev.meals) {
      if (m.recipe?.id) lastDayByMeal.set(m.meal_type, m.recipe.id);
      if (m.meal_type === 'dinner' && m.recipe?.id) recentDinnerIds.add(m.recipe.id);
    }
  }
  const mealsOut: MealOutput[] = [];
  for (let i = 0; i < meals.length; i++) {
    const mealType = meals[i];
    const slotKcal = targets.kcal * ratios[i];
    const slotSodiumBudget = targets.sodium * ratios[i];
    const choice = pickRecipeForSlot(
      pool, slotKcal, slotSodiumBudget, usage, lastDayByMeal, mealType, rnd, recentDinnerIds,
    );
    if (!choice) return null;
    usage.set(choice.recipe.id, (usage.get(choice.recipe.id) ?? 0) + 1);
    lastDayByMeal.set(mealType, choice.recipe.id);
    mealsOut.push(buildMealFromRecipe(choice.recipe, choice.factor, mealType));
  }
  return { day: dayNumber, meals: mealsOut };
}

serve(async (req) => {
  let releaseLease: (() => Promise<void>) | undefined;
  try {
    return await handleRequest(req, (release) => { releaseLease = release; });
  } finally {
    try { await releaseLease?.(); } catch {
      console.warn('Nutrition generation lease cleanup failed');
    }
  }
});

async function handleRequest(req: Request, onLease: (release: () => Promise<void>) => void) {
  const pre = handlePreflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const user = await getAuthedUser(req);
  if (!user) return errorResponse('Unauthorized', 401);

  const supabase = serviceClient();

  let body: { week_index?: number } = {};
  try { body = await req.json(); } catch { body = {}; }

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('id, fitness_goal, weight, age, gender, eating_disorder_risk, country_code, pregnancy_status, requires_medical_clearance, goal_target_date, tz_offset_minutes')
    .eq('id', user.id)
    .maybeSingle();
  if (profileError) return errorResponse('Could not read profile', 503);
  if (!profile) return errorResponse('Profile not found', 404);
  if (profile.pregnancy_status === true) {
    return jsonResponse({ ok: false, code: 'nutrition_review_required' }, 422);
  }

  const shifted = new Date(Date.now() + (profile.tz_offset_minutes ?? 0) * 60_000);
  const localDay = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  const currentWeek = Math.floor((localDay - Date.UTC(2024, 0, 1)) / 604_800_000);
  const weekIndex = Number.isInteger(body.week_index) &&
      Math.abs(body.week_index! - currentWeek) <= 1
    ? body.week_index!
    : currentWeek;

  let goalExpired = false;
  if (profile.goal_target_date) {
    const target = Date.parse(profile.goal_target_date);
    if (Number.isFinite(target) && localDay > target) {
      profile.fitness_goal = 'maintain';
      goalExpired = true;
    }
  }

  let eatingDisorderSafeMode = false;
  if (
    profile.eating_disorder_risk === true &&
    ['lose_weight', 'cutting'].includes(`${profile.fitness_goal ?? ''}`.toLowerCase())
  ) {
    profile.fitness_goal = 'maintain';
    eatingDisorderSafeMode = true;
  }

  const { data: goals, error: goalsError } = await supabase
    .from('nutrition_goals')
    .select('daily_kcal, protein_g, carbs_g, fat_g, fiber_g, sodium_max_mg, water_target_ml, meals_per_day')
    .eq('user_id', user.id)
    .maybeSingle();
  if (goalsError) return errorResponse('Could not read nutrition goals', 503);
  if (!goals || [goals.daily_kcal, goals.protein_g, goals.carbs_g, goals.fat_g,
      goals.fiber_g, goals.sodium_max_mg].some((v) => !Number.isFinite(v) || v <= 0)) {
    return jsonResponse({ ok: false, code: 'nutrition_goals_required' }, 422);
  }

  const { data: onbRows, error: onboardingError } = await supabase
    .from('user_onboarding_data')
    .select('food_preferences, allergies, disliked_foods, cooking_time_preference, meals_per_day, country_code')
    .eq('user_id', user.id)
    .order('created_at', { ascending: false })
    .limit(1);
  if (onboardingError) return errorResponse('Could not read nutrition preferences', 503);
  const onb = onbRows?.[0];

  const countryCode = (
    `${profile.country_code ?? onb?.country_code ?? 'CL'}`
      .toUpperCase().replace(/[^A-Z]/g, '') || 'CL'
  ).slice(0, 2);

  const { data: restrictions, error: restrictionsError } = await supabase
    .from('user_dietary_restrictions')
    .select('restriction_type, value')
    .eq('user_id', user.id);
  if (restrictionsError) return errorResponse('Could not read dietary restrictions', 503);

  const allergies = new Set<string>([
    ...((onb?.allergies as string[] | null) ?? []),
    ...((restrictions ?? []).filter((r) => r.restriction_type === 'allergy').map((r) => r.value as string)),
  ].map((s) => s.toLowerCase()));
  const intolerances = new Set<string>(
    (restrictions ?? []).filter((r) => r.restriction_type === 'intolerance').map((r) => (r.value as string).toLowerCase()),
  );
  const preferences = new Set<string>([
    ...((onb?.food_preferences as string[] | null) ?? []),
    ...((restrictions ?? []).filter((r) => r.restriction_type === 'preference').map((r) => r.value as string)),
  ].map((s) => s.toLowerCase()));

  const hasFoodRestriction = [...allergies, ...intolerances]
    .some((value) => value.trim() !== '' && value.trim() !== 'none');
  // El banco no verifica alérgenos a nivel ingrediente. Hasta que se cargue
  // esa metadata, cualquier alergia obliga a revisión manual.
  if (hasFoodRestriction) {
    return jsonResponse({ ok: false, code: 'nutrition_review_required' }, 422);
  }

  const kcalTarget = goals.daily_kcal;
  const pTarget = goals.protein_g;
  const cTarget = goals.carbs_g;
  const fTarget = goals.fat_g;
  const fiberTarget = goals.fiber_g;
  const sodiumMax = goals.sodium_max_mg;
  const mealsPerDay = Math.min(6, Math.max(2, goals.meals_per_day ?? onb?.meals_per_day ?? 4));
  const meals = mealsByCount(mealsPerDay);
  const targets: Targets = {
    kcal: kcalTarget, protein: pTarget, carbs: cTarget, fat: fTarget,
    fiber: fiberTarget, sodium: sodiumMax, safeMode: eatingDisorderSafeMode,
  };

  const prefList = [...preferences];
  const isVegan = prefList.some((p) => ['vegan', 'vegana'].includes(p));
  const isVegetarian = isVegan || prefList.some((p) => ['vegetarian', 'vegetariana'].includes(p));

  const contextKey = await planContextKey('nutrition-v7-hard-soft', [
    profile.fitness_goal, profile.weight, profile.age, profile.gender,
    profile.requires_medical_clearance === true, countryCode,
    mealsPerDay, targets, goalExpired, isVegan, isVegetarian,
  ]);

  const loadSavedPlan = () => supabase
    .from('nutrition_plans')
    .select('plan_json, updated_at')
    .eq('user_id', user.id)
    .eq('week_index', weekIndex)
    .maybeSingle();
  const { data: beforeClaim, error: cacheError } = await loadSavedPlan();
  if (cacheError) return errorResponse('Could not read saved nutrition plan', 503);
  const savedWeek = readSavedWeek(beforeClaim?.plan_json, contextKey);
  if (savedWeek) {
    return jsonResponse({
      ok: true, validated: true, week_index: weekIndex,
      plan_revision: beforeClaim.updated_at, plan: savedWeek, cached: true,
    });
  }

  const token = crypto.randomUUID();
  const { data: acquired, error: leaseError } = await supabase.rpc('claim_nutrition_generation', {
    p_user_id: user.id, p_week_index: weekIndex, p_token: token,
  });
  if (leaseError) return errorResponse('Could not reserve nutrition generation', 503);
  if (acquired !== true) {
    return jsonResponse({ ok: false, code: 'nutrition_plan_in_progress' }, 409);
  }
  onLease(async () => {
    const { error } = await supabase.from('nutrition_generation_leases').delete()
      .eq('user_id', user.id).eq('week_index', weekIndex).eq('token', token);
    if (error) console.warn('Nutrition generation lease cleanup failed');
  });

  const { data: cached, error: rereadError } = await loadSavedPlan();
  if (rereadError) return errorResponse('Could not read saved nutrition plan', 503);
  const latestWeek = readSavedWeek(cached?.plan_json, contextKey);
  if (latestWeek) {
    return jsonResponse({
      ok: true, validated: true, week_index: weekIndex,
      plan_revision: cached.updated_at, plan: latestWeek, cached: true,
    });
  }

  // Cargar banco
  let pool: BankRecipe[] = [];
  try {
    pool = await loadBankRecipes(supabase, countryCode, isVegetarian, isVegan);
  } catch (e) {
    captureException(e, { fn: 'generate-nutrition-plan', phase: 'load_bank', user_id: user.id });
    return errorResponse('Could not read recipe bank', 503);
  }

  // Chequeo de suficiencia por meal_type
  const requiredMealTypes = Array.from(new Set(meals));
  const insufficientMeal = requiredMealTypes.find((mt) =>
    pool.filter((r) => r.meal_types.includes(mt)).length < 3);
  if (insufficientMeal || pool.length < 10) {
    captureException(new Error('nutrition_bank_insufficient'), {
      fn: 'generate-nutrition-plan', country: countryCode,
      vegan: isVegan, vegetarian: isVegetarian, pool_size: pool.length,
      meal_insufficient: insufficientMeal ?? 'none',
    });
    return jsonResponse({
      ok: false, code: 'nutrition_bank_insufficient',
      detail: `Banco de recetas insuficiente para ${insufficientMeal ?? 'tu dieta'} en ${countryCode}.`,
    }, 422);
  }

  // Leer recetas usadas en las 2 semanas anteriores para evitar repetición.
  const pastRecipeIds = new Set<string>();
  try {
    const { data: priorPlans } = await supabase
      .from('nutrition_plans')
      .select('plan_json')
      .eq('user_id', user.id)
      .in('week_index', [weekIndex - 1, weekIndex - 2]);
    for (const row of priorPlans ?? []) {
      const pj = row.plan_json as StoredWeeklyPlan | null;
      for (const day of pj?.week ?? []) {
        for (const meal of day.meals ?? []) {
          const rid = (meal as MealOutput).recipe?.id;
          if (rid) pastRecipeIds.add(rid);
        }
      }
    }
  } catch (e) {
    console.warn('past_recipes read failed', (e as Error).message);
  }

  // Construcción del plan:
  //  1) Intenta semana completa con 3 tolerancias (estricta → relajada).
  //     Aceptamos de inmediato si pasa SIN issues (ni hard ni soft).
  //  2) Si ninguna produjo plan limpio, tomamos el mejor candidato
  //     (menos hard, luego menos soft) y reconstruimos SOLO los días con
  //     issues hard, hasta 10 intentos por día.
  //  3) Si tras reintentos un día sigue hard, lo marcamos manual_required:
  //     el frontend muestra aviso y pide elegir manual. Los otros 6 días
  //     se entregan normales.
  //  4) El best-effort se acepta solo si no quedan days hard sin marcar
  //     como manual, y el total de soft es ≤ 4.
  const LOOSEST_TOL = TOLERANCES[TOLERANCES.length - 1];
  let plan: WeeklyPlan | null = null;
  let toleranceUsed = 0;
  let bottleneck: string | undefined;
  let bestCandidate: { plan: WeeklyPlan; report: PlanValidation } | null = null;
  const scoreReport = (r: PlanValidation) => r.totalHard * 1000 + r.totalSoft;

  for (let tolIdx = 0; tolIdx < TOLERANCES.length && !plan; tolIdx++) {
    const tol = TOLERANCES[tolIdx];
    for (let attempt = 0; attempt < 6 && !plan; attempt++) {
      const seed = (weekIndex * 1000 + attempt * 37) | 0;
      const built = buildWeekFromBank({
        pool, meals, targets, seed,
        pastRecipeIds: attempt === 0 ? pastRecipeIds : new Set(),
      });
      if (!built.plan) { bottleneck = built.bottleneck; break; }
      const report = validatePlan(built.plan, targets, tol);
      if (report.totalHard === 0 && report.totalSoft === 0) {
        plan = built.plan;
        toleranceUsed = tolIdx;
        break;
      }
      if (!bestCandidate || scoreReport(report) < scoreReport(bestCandidate.report)) {
        bestCandidate = { plan: built.plan, report };
      }
    }
  }

  // Best-effort con rebuild por día cuando ninguna tolerancia dio limpio.
  let bestEffortUsed = false;
  const manualDays: number[] = [];
  let finalReport: PlanValidation | null = null;
  if (!plan && bestCandidate) {
    const candidate = bestCandidate.plan;
    const hardReport = validatePlan(candidate, targets, LOOSEST_TOL);
    for (const dv of hardReport.dayIssues) {
      if (dv.hard.length === 0) continue;
      let fixed = false;
      for (let attempt = 0; attempt < 10 && !fixed; attempt++) {
        const seed = (weekIndex * 1_000_000 + dv.day * 1000 + attempt * 37) | 0;
        const newDay = rebuildDay(candidate, dv.day, pool, meals, targets, seed, pastRecipeIds);
        if (!newDay) break;
        const check = validateDay(newDay, targets, LOOSEST_TOL);
        if (check.hard.length === 0) {
          const idx = candidate.week.findIndex((d) => d.day === dv.day);
          if (idx >= 0) candidate.week[idx] = newDay;
          fixed = true;
        }
      }
      if (!fixed) manualDays.push(dv.day);
    }
    // Validación final tras reintentos
    const afterFix = validatePlan(candidate, targets, LOOSEST_TOL);
    for (const dayNum of manualDays) {
      const idx = candidate.week.findIndex((d) => d.day === dayNum);
      const dvAfter = afterFix.dayIssues.find((d) => d.day === dayNum);
      if (idx >= 0 && dvAfter && dvAfter.hard.length > 0) {
        candidate.week[idx].flags = {
          manual_required: true,
          reasons: dvAfter.hard,
        };
      }
    }
    const nonManualHard = afterFix.dayIssues
      .filter((d) => !manualDays.includes(d.day))
      .reduce((s, d) => s + d.hard.length, 0);
    if (nonManualHard === 0 && afterFix.totalSoft <= 4) {
      plan = candidate;
      toleranceUsed = TOLERANCES.length; // marcador = best-effort
      bestEffortUsed = true;
      finalReport = afterFix;
      captureException(new Error('nutrition_plan_best_effort'), {
        fn: 'generate-nutrition-plan',
        soft: afterFix.totalSoft,
        manual_days: manualDays,
        pool_size: pool.length, country: countryCode,
      });
    }
  }

  if (!plan) {
    captureException(new Error('nutrition_plan_bank_failed'), {
      fn: 'generate-nutrition-plan', bottleneck,
      hard: bestCandidate?.report.totalHard,
      soft: bestCandidate?.report.totalSoft,
      pool_size: pool.length, country: countryCode,
    });
    return jsonResponse({
      ok: false, code: 'nutrition_plan_invalid',
      detail: bottleneck
        ? `Sin receta compatible para ${bottleneck}.`
        : 'No se pudo construir un plan dentro de los límites seguros.',
    }, 422);
  }

  // Métricas de calidad
  const dailyTotalsArr = plan.week.map((d) => d.daily_totals!);
  const average = (key: keyof NonNullable<DayPlan['daily_totals']>) =>
    Math.round(dailyTotalsArr.reduce((sum, day) => sum + (day[key] ?? 0), 0) / 7);
  const avgKcal = average('kcal');
  const avgProtein = average('protein');
  const avgCarbs = average('carbs');
  const avgFat = average('fat');
  const avgFiber = average('fiber');
  const avgSodium = average('sodium');

  const uniqueRecipeIds = new Set<string>();
  for (const day of plan.week) {
    for (const meal of day.meals) {
      if (meal.recipe?.id) uniqueRecipeIds.add(meal.recipe.id);
    }
  }

  const qualityFlags = {
    kcal_delta_pct: Math.round(Math.abs(avgKcal - kcalTarget) / kcalTarget * 100),
    fiber_ratio_pct: Math.round(avgFiber / fiberTarget * 100),
    sodium_ratio_pct: Math.round(avgSodium / sodiumMax * 100),
    unique_recipes: uniqueRecipeIds.size,
    tolerance_used: toleranceUsed,
    bank_size: pool.length,
    best_effort: bestEffortUsed,
    best_effort_soft_issues: bestEffortUsed
      ? [
          ...(finalReport?.dayIssues.flatMap((d) => d.soft) ?? []),
          ...(finalReport?.weeklySoft ?? []),
        ].slice(0, 5)
      : undefined,
    manual_required_days: manualDays.length > 0 ? manualDays : undefined,
  };

  const dailyAvg = {
    kcal: avgKcal, protein: avgProtein, carbs: avgCarbs, fat: avgFat,
    fiber: avgFiber, sodium: avgSodium,
  };

  if (isVegan) {
    plan.meta_warnings = {
      ...(plan.meta_warnings ?? {}),
      vegan_warning: 'B12 suplementación obligatoria + cuida hierro/zinc/omega-3 (AND 2016).',
    };
  }

  const row = {
    plan_json: {
      reasoning: `Plan generado desde banco curado ${countryCode} (${pool.length} recetas, ${uniqueRecipeIds.size} únicas esta semana, tolerancia ${toleranceUsed === 0 ? 'estricta' : 'relajada'}).`,
      meta_warnings: plan.meta_warnings ?? null,
      quality_flags: qualityFlags,
      context_key: contextKey,
      storage_version: 1,
      week: plan.week,
    },
    daily_avg: dailyAvg,
    weekly_totals: {
      kcal: avgKcal * 7, protein: avgProtein * 7,
      carbs: avgCarbs * 7, fat: avgFat * 7,
    },
    meals_per_day: mealsPerDay,
    catalog_size: pool.length,
    eating_disorder_safe_mode: eatingDisorderSafeMode,
    updated_at: new Date().toISOString(),
  };
  const table = supabase.from('nutrition_plans');
  const write = cached
    ? table.update(row).eq('user_id', user.id).eq('week_index', weekIndex)
      .eq('updated_at', cached.updated_at)
    : table.upsert({ ...row, user_id: user.id, week_index: weekIndex },
      { onConflict: 'user_id,week_index', ignoreDuplicates: true });
  const { data: saved, error: saveError } = await write.select('updated_at').maybeSingle();
  if (saveError) {
    console.error('nutrition_plans save failed', saveError.code);
    return errorResponse('Could not save nutrition plan', 503);
  }
  if (!saved) {
    const { data: winner, error: readError } = await loadSavedPlan();
    if (readError) return errorResponse('Could not read saved nutrition plan', 503);
    const winnerPlan = readSavedWeek(winner?.plan_json, contextKey);
    if (winnerPlan) {
      return jsonResponse({
        ok: true, validated: true, week_index: weekIndex,
        plan_revision: winner.updated_at, plan: winnerPlan, cached: true,
      });
    }
    return jsonResponse({ ok: false, code: 'nutrition_context_changed' }, 409);
  }

  return jsonResponse({
    ok: true, validated: true, cached: false,
    week_index: weekIndex,
    plan_revision: saved.updated_at,
    plan: {
      reasoning: row.plan_json.reasoning,
      meta_warnings: plan.meta_warnings ?? null,
      week: plan.week,
    },
    totals: {
      daily_avg: dailyAvg,
      weekly: { kcal: avgKcal * 7, protein: avgProtein * 7, carbs: avgCarbs * 7, fat: avgFat * 7 },
    },
    quality_flags: qualityFlags,
    catalog_size: pool.length,
    eating_disorder_safe_mode: eatingDisorderSafeMode,
    goal_expired: goalExpired,
    low_quality: toleranceUsed > 0,
    country_code: countryCode,
    fiber_target: fiberTarget,
    sodium_max_mg: sodiumMax,
    vegan_warning_required: isVegan,
    bank_mode: true,
  });
}
