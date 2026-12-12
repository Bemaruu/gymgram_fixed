// swap-meal — regenera UN solo plato del plan semanal eligiendo otra receta
// del banco curado (public.recipes WHERE is_curated=true).
//
// Arquitectura v2-bank (2026-12-12): sin llamadas a Gemini. Selección
// algorítmica sobre el mismo banco que usa generate-nutrition-plan. Aplica
// factor_escala ∈ [0.6, 2.0] para calzar kcal del slot.
//
// Body: { week_index: number, day: 1..7, meal_index: number,
//         exclude?: string[] }  // ids o nombres de recetas a NO sugerir
//
// Burst-limit de 15/min para protección contra scripts (compartido con
// otras edges IA). Sin cap mensual: el swap ya no cuesta tokens de IA.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { errorResponse, handlePreflight, jsonResponse } from '../_shared/cors.ts';
import { getAuthedUser, serviceClient } from '../_shared/supabase.ts';
import { captureException } from '../_shared/sentry.ts';
import { BurstLimitError, enforceBurstLimit } from '../_shared/usage.ts';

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
  recipe: {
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

// Sanitiza exclude[]: strings cortos, sin control chars, max 20 items.
// Acepta tanto UUIDs de recipe.id como nombres literales.
function sanitizeExcludeList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 20)
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.slice(0, 80).replace(/[\r\n`\\"]/g, '').trim())
    .filter((s) => s.length > 0);
}

async function loadBankRecipes(
  supabase: ReturnType<typeof serviceClient>,
  countryCode: string,
  isVegetarian: boolean,
  isVegan: boolean,
  mealType: string,
): Promise<BankRecipe[]> {
  let query = supabase.from('recipes')
    .select('id, source_ref, name, meal_types, dietary_tags, tags, kcal_per_serving, protein_g_per_serving, carbs_g_per_serving, fat_g_per_serving, fiber_g_per_serving, sodium_mg_per_serving, difficulty, cooking_time_min, nutrition_source, steps_short, servings')
    .eq('is_curated', true)
    .in('country_code', [countryCode, 'GLOBAL'])
    .contains('meal_types', [mealType])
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
  }).filter((r) => r.total_grams > 0);
}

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

serve(async (req) => {
  const pre = handlePreflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const user = await getAuthedUser(req);
  if (!user) return errorResponse('Unauthorized', 401);

  const supabase = serviceClient();
  let body: { week_index?: number; day?: number; meal_index?: number; exclude?: string[] } = {};
  try { body = await req.json(); } catch { /* empty */ }

  const day = Number(body.day ?? 1);
  const mealIndex = Number(body.meal_index ?? 0);
  if (!Number.isFinite(day) || day < 1 || day > 7) {
    return errorResponse('day must be 1..7', 400);
  }
  if (!Number.isFinite(mealIndex) || mealIndex < 0 || mealIndex > 5) {
    return errorResponse('meal_index must be 0..5', 400);
  }
  const excludeRaw = sanitizeExcludeList(body.exclude);
  const excludeSet = new Set(excludeRaw.map((s) => s.toLowerCase()));

  try { await enforceBurstLimit(supabase, user.id); }
  catch (e) {
    if (e instanceof BurstLimitError) return errorResponse('Demasiadas solicitudes, espera un minuto', 429);
    throw e;
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('id, country_code, eating_disorder_risk')
    .eq('id', user.id).maybeSingle();
  if (!profile) return errorResponse('Profile not found', 404);

  const { data: goals } = await supabase
    .from('nutrition_goals')
    .select('daily_kcal, meals_per_day')
    .eq('user_id', user.id).maybeSingle();
  if (!goals || !Number.isFinite(goals.daily_kcal) || goals.daily_kcal <= 0) {
    return errorResponse('Nutrition goals missing', 422);
  }

  const { data: onbRows } = await supabase
    .from('user_onboarding_data')
    .select('food_preferences, allergies, country_code, meals_per_day')
    .eq('user_id', user.id)
    .order('created_at', { ascending: false }).limit(1);
  const onb = onbRows?.[0];

  const { data: restrictions } = await supabase
    .from('user_dietary_restrictions')
    .select('restriction_type, value')
    .eq('user_id', user.id);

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

  // Mismo gate que generate-nutrition-plan: el banco aún no tiene alérgenos
  // a nivel ingrediente, así que no podemos filtrar seguro.
  const hasFoodRestriction = [...allergies, ...intolerances]
    .some((v) => v.trim() !== '' && v.trim() !== 'none');
  if (hasFoodRestriction) {
    return jsonResponse({ ok: false, code: 'nutrition_review_required' }, 422);
  }

  const countryCode = (
    `${profile.country_code ?? onb?.country_code ?? 'CL'}`
      .toUpperCase().replace(/[^A-Z]/g, '') || 'CL'
  ).slice(0, 2);

  const mealsPerDay = Math.min(6, Math.max(2, goals.meals_per_day ?? onb?.meals_per_day ?? 4));
  const meals = mealsByCount(mealsPerDay);
  const safeIndex = Math.max(0, Math.min(mealIndex, meals.length - 1));
  const mealType = meals[safeIndex];
  const ratios = normalizeRatios(meals);
  const slotKcal = goals.daily_kcal * ratios[safeIndex];

  const isVegan = preferences.has('vegan') || preferences.has('vegana');
  const isVegetarian = isVegan || preferences.has('vegetarian') || preferences.has('vegetariana');

  let pool: BankRecipe[] = [];
  try {
    pool = await loadBankRecipes(supabase, countryCode, isVegetarian, isVegan, mealType);
  } catch (e) {
    captureException(e, { fn: 'swap-meal', phase: 'load_bank', user_id: user.id });
    return errorResponse('Could not read recipe bank', 503);
  }
  if (pool.length === 0) {
    return jsonResponse({
      ok: false, code: 'nutrition_bank_insufficient',
      detail: `Banco sin recetas de ${mealType} para ${countryCode}.`,
    }, 422);
  }

  // Filtra recetas excluidas (por id o por nombre lower).
  const candidates = pool
    .filter((r) => !excludeSet.has(r.id.toLowerCase()) && !excludeSet.has(r.name.toLowerCase()))
    .map((r) => {
      const factor = slotKcal / r.kcal_per_serving;
      if (!Number.isFinite(factor) || factor < FACTOR_MIN || factor > FACTOR_MAX) return null;
      return { recipe: r, factor, distortion: Math.abs(factor - 1) };
    })
    .filter((x): x is { recipe: BankRecipe; factor: number; distortion: number } => x !== null);

  if (candidates.length === 0) {
    return jsonResponse({
      ok: false, code: 'nutrition_swap_no_candidates',
      detail: `Sin recetas alternativas compatibles con ${mealType}.`,
    }, 422);
  }

  // Elige entre el top-5 por distorsión al azar (si hay suficientes) para
  // que iteraciones sucesivas no devuelvan siempre la misma receta.
  candidates.sort((a, b) => a.distortion - b.distortion);
  const topN = Math.min(5, candidates.length);
  const pick = candidates[Math.floor(Math.random() * topN)];

  const meal = buildMealFromRecipe(pick.recipe, pick.factor, mealType);

  return jsonResponse({
    ok: true,
    week_index: body.week_index ?? null,
    day,
    meal_index: safeIndex,
    meal,
    bank_mode: true,
  });
});
