// generate-nutrition-plan — RAG sobre custom_foods, plan SEMANAL cacheado.
//
// Lee perfil + nutrition_goals + user_dietary_restrictions + onboarding,
// filtra custom_foods por restricciones/preferencias, y le pide a GPT-4o-mini
// que arme un plan semanal (7 dias) seleccionando SOLO alimentos del catalogo.
// Persiste el plan en public.nutrition_plans para cache semanal (1 llamada
// IA por usuario por semana).
//
// Body opcional: { week_index?: number }
// Output JSON:
//   { ok: true, week_index, plan: { week: DayPlan[] }, totals: {...},
//     catalog_size, eating_disorder_safe_mode, low_variety, low_quality }

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { errorResponse, handlePreflight, jsonResponse } from '../_shared/cors.ts';
import { getAuthedUser, serviceClient } from '../_shared/supabase.ts';
import { chatJson, OpenAIError } from '../_shared/openai.ts';
import { BurstLimitError, enforceMonthlyCap, UsageCapError } from '../_shared/usage.ts';
import { captureException } from '../_shared/sentry.ts';
import { planContextKey } from '../_shared/plan-context.ts';
import { isPantryStaple, UNIVERSAL_PANTRY_HINTS } from '../_shared/casero-filter.ts';

type FoodRow = {
  id: string;
  name: string;
  category: string;
  serving_grams: number | null;
  kcal_per_100g: number;
  protein_per_100g: number;
  carbs_per_100g: number;
  fat_per_100g: number;
  fiber_per_100g: number;
  sodium_mg_per_100g: number | null;
  sugar_per_100g: number | null;
  sat_fat_per_100g: number | null;
  country_relevance?: string[] | null;
  popular_in?: string[] | null;
  ai_exclude_from_plan?: boolean | null;
};

type DayPlan = {
  day: number;
  meals: Array<{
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
  }>;
  daily_totals?: {
    kcal: number; protein: number; carbs: number; fat: number;
    fiber?: number; sodium?: number;
  };
};

type WeeklyPlan = {
  reasoning?: string;
  meta_warnings?: Record<string, string>;
  week: DayPlan[];
  totals?: { daily_avg: unknown; weekly: unknown };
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

function mealsByCount(n: number): string[] {
  if (n === 2) return ['lunch', 'dinner'];
  if (n === 3) return ['breakfast', 'lunch', 'dinner'];
  if (n === 4) return ['breakfast', 'lunch', 'snack', 'dinner'];
  if (n === 5) return ['breakfast', 'snack', 'lunch', 'snack', 'dinner'];
  return ['breakfast', 'snack', 'lunch', 'snack', 'dinner', 'snack'];
}

function normalizeFoodName(name: string): string {
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

// Las preparaciones mixtas no indican todos sus ingredientes en el catálogo.
// En dietas vegetales se usan sólo alimentos simples identificables por nombre.
function isPlainVegetarianFood(name: string, vegan: boolean): boolean {
  const plants = /^(?:arroz(?: blanco| integral)?|avena(?: integral| en hojuelas)?|lenteja[s]?|garbanzo[s]?|poroto[s]?(?: negro[s]?| blanco[s]?)?|frijol(?:es)?|quinoa|tofu(?: firme)?|choclo|papa[s]?|camote|zapallo|zanahoria|tomate|lechuga|brocoli|espinaca|pepino|palta|platano|manzana|pera|naranja|kiwi|fresa[s]?|frutilla[s]?|arandano[s]?|nuez|nueces|almendra[s]?|aceite de oliva)(?: (?:cocid[oa]s?|crud[oa]s?|fresc[oa]s?|al natural|sin sal))*$/;
  const dairyAndEggs = /^(?:huevo[s]?(?: de gallina)?(?: cocid[oa]s?| dur[oa]s?)?|leche(?: de vaca)?(?: entera| semidescremada| descremada)?|yogur(?:t)? natural(?: sin azucar)?)$/;
  return plants.test(name) || (!vegan && dairyAndEggs.test(name));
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

function validateWeek(
  plan: WeeklyPlan,
  meals: string[],
  catalog: Map<string, FoodRow>,
  target: Targets,
): { week?: DayPlan[]; issues: string[]; retryPortions?: boolean } {
  if (!Array.isArray(plan?.week) || plan.week.length !== 7 ||
      new Set(plan.week.map((day) => day?.day)).size !== 7 ||
      plan.week.some((day) => !Number.isInteger(day?.day) || day.day < 1 || day.day > 7)) {
    return { issues: ['entrega los días 1 a 7, sin repetir'] };
  }
  const week: DayPlan[] = [];
  const issues: string[] = [];
  for (const day of [...plan.week].sort((a, b) => a.day - b.day)) {
    if (!Array.isArray(day.meals) || day.meals.map((meal) => meal?.meal_type).sort().join(',') !==
        [...meals].sort().join(',')) {
      return { issues: [`día ${day.day}: comidas incorrectas o faltantes`] };
    }
    const totals = { kcal: 0, protein: 0, carbs: 0, fat: 0, fiber: 0, sodium: 0 };
    const cleanMeals: DayPlan['meals'] = [];
    for (const meal of day.meals) {
      if (!Array.isArray(meal.foods) || meal.foods.length < 1 || meal.foods.length > 4) {
        return { issues: [`día ${day.day}: cada comida debe tener 1 a 4 alimentos`] };
      }
      const foods: DayPlan['meals'][number]['foods'] = [];
      const seen = new Set<string>();
      const isMain = meal.meal_type === 'lunch' || meal.meal_type === 'dinner';
      let hasMain = false;
      for (const food of meal.foods) {
        const key = typeof food?.name === 'string' ? normalizeFoodName(food.name) : '';
        const item = catalog.get(key);
        const g = food?.grams;
        if (!item || !Number.isFinite(g) || g < 1 || g > 600 || seen.has(key)) {
          return { issues: [`día ${day.day}: alimento fuera del catálogo, duplicado o porción inválida`] };
        }
        seen.add(key);
        if (isMain && item.category === 'Frutas') {
          return { issues: [`día ${day.day}: la fruta corresponde a desayuno o snack`] };
        }
        hasMain ||= ['Preparaciones', 'Proteinas', 'Legumbres', 'Lacteos'].includes(item.category);
        const factor = g / 100;
        const nutrients = {
          kcal: item.kcal_per_100g * factor, protein: item.protein_per_100g * factor,
          carbs: item.carbs_per_100g * factor, fat: item.fat_per_100g * factor,
          fiber: item.fiber_per_100g * factor, sodium: item.sodium_mg_per_100g! * factor,
        };
        for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += nutrients[key];
        foods.push({ name: item.name, grams: g, category: item.category, ...nutrients });
      }
      if (isMain && !hasMain) return { issues: [`día ${day.day}: falta un plato principal`] };
      cleanMeals.push({ meal_type: meal.meal_type, foods });
    }
    if (totals.kcal < target.kcal * (target.safeMode ? 1 : 0.85) ||
        totals.kcal > target.kcal * 1.15) {
      issues.push(`día ${day.day}: ${Math.round(totals.kcal)} kcal frente a ${target.kcal}`);
    }
    if (totals.sodium > target.sodium) {
      issues.push(`día ${day.day}: sodio ${Math.round(totals.sodium)} mg sobre el límite ${target.sodium}`);
    }
    if (totals.protein < target.protein * 0.9) {
      issues.push(`día ${day.day}: proteína ${Math.round(totals.protein)} g frente a ${target.protein}`);
    }
    week.push({ day: day.day, meals: cleanMeals, daily_totals: totals });
  }
  const avg = (key: 'kcal' | 'fiber' | 'carbs' | 'fat') =>
    week.reduce((sum, day) => sum + (day.daily_totals![key] ?? 0), 0) / 7;
  if (Math.abs(avg('kcal') / target.kcal - 1) > 0.10) issues.push('ajusta el promedio semanal de kcal');
  if (avg('fiber') < target.fiber * 0.8) issues.push(`sube la fibra promedio hacia ${target.fiber} g`);
  for (const key of ['carbs', 'fat'] as const) {
    if (Math.abs(avg(key) / target[key] - 1) > 0.20) issues.push(`ajusta el promedio de ${key} a ${target[key]} g`);
  }
  return issues.length ? { issues, retryPortions: true } : { week, issues };
}

function balancePortions(
  plan: WeeklyPlan,
  catalog: Map<string, FoodRow>,
  target: Targets,
): WeeklyPlan {
  const goal = [1, 1, 1, 1, 0.9, 0.94];
  const weights = [4, 2, 1, 1, 0.6, 4];
  const portionPenalty = 0.00000012;
  const week = plan.week.map((day) => {
    const items = day.meals.flatMap((meal) => meal.foods).map((food) => {
      const row = catalog.get(normalizeFoodName(food.name))!;
      return {
        food,
        grams: food.grams,
        lower: Math.max(1, Math.min(food.grams, Math.round(food.grams * 0.4))),
        upper: Math.min(600, Math.max(food.grams * 2, row.serving_grams ?? 0)),
        perGram: [
          row.kcal_per_100g / target.kcal,
          row.protein_per_100g / target.protein,
          row.carbs_per_100g / target.carbs,
          row.fat_per_100g / target.fat,
          row.fiber_per_100g / target.fiber,
          row.sodium_mg_per_100g! / target.sodium,
        ].map((amount) => amount / 100),
      };
    });
    const totals = goal.map((_, i) =>
      items.reduce((sum, item) => sum + item.grams * item.perGram[i], 0));

    // Adjust one portion at a time while keeping the foods and serving bounds.
    for (let pass = 0; pass < 90; pass++) {
      for (const item of items) {
        let slope = portionPenalty * (item.grams - item.food.grams);
        let curvature = portionPenalty;
        for (let i = 0; i < goal.length; i++) {
          const difference = totals[i] - goal[i];
          if ((i === 4 && difference > 0) || (i === 5 && difference < 0)) continue;
          const amount = item.perGram[i];
          slope += weights[i] * difference * amount;
          curvature += weights[i] * amount * amount;
        }
        const grams = Math.max(item.lower, Math.min(item.upper, item.grams - slope / curvature));
        const change = grams - item.grams;
        item.grams = grams;
        for (let i = 0; i < totals.length; i++) totals[i] += change * item.perGram[i];
      }
    }
    const portions = new Map(items.map((item) => [item.food, Math.round(item.grams)]));
    return {
      ...day,
      meals: day.meals.map((meal) => ({
        ...meal,
        foods: meal.foods.map((food) => ({ ...food, grams: portions.get(food)! })),
      })),
    };
  });
  return { ...plan, week };
}

function catalogWeeklyPlan(
  mealTypes: string[],
  catalog: Map<string, FoodRow>,
  targets: Targets,
  isHomePopular: (food: FoodRow) => boolean,
): WeeklyPlan | null {
  const foods = [...catalog.values()].filter((food) => food.sodium_mg_per_100g! <= 160)
    .sort((a, b) => Number(isHomePopular(b)) - Number(isHomePopular(a)) || a.name.localeCompare(b.name));
  const oats = foods.filter((food) => food.category === 'Cereales' &&
    /\bavena\b/.test(normalizeFoodName(food.name)));
  const starch = foods.filter((food) => ['Cereales', 'Legumbres', 'Verduras'].includes(food.category) &&
    food.carbs_per_100g >= 12 && /\bcocid[oa]s?\b/.test(normalizeFoodName(food.name)));
  const mains = foods.filter((food) => ['Proteinas', 'Legumbres'].includes(food.category) &&
    food.protein_per_100g >= 16 && food.fat_per_100g <= 18 &&
    !/\b(crud[oa]s?|harina)\b/.test(normalizeFoodName(food.name)));
  const vegetables = foods.filter((food) => food.category === 'Verduras' &&
    food.carbs_per_100g < 12 && food.fat_per_100g < 6 && food.fiber_per_100g >= 2);
  const fruit = foods.filter((food) => food.category === 'Frutas' &&
    food.carbs_per_100g >= 8 && food.fat_per_100g <= 4);
  const fats = foods.filter((food) => ['Grasas', 'Verduras'].includes(food.category) &&
    food.fat_per_100g >= 12 &&
    /\b(aceite de oliva|almendras?|avellanas?|castanas?|palta|aguacate)\b/.test(normalizeFoodName(food.name)));
  const dairy = foods.filter((food) => food.category === 'Lacteos' &&
    food.protein_per_100g >= 3 &&
    /\b(natural|leche descremada|yogur griego)\b/.test(normalizeFoodName(food.name)));
  if ([oats, starch, mains, vegetables, fruit, fats, dairy].some((pool) => !pool.length)) return null;

  for (let attempt = 0; attempt < 8; attempt++) {
    const week = Array.from({ length: 7 }, (_, day) => ({
      day: day + 1,
      meals: mealTypes.map((meal_type, slot) => {
        const seed = 3 * attempt + day + 2 * slot;
        const pick = (pool: FoodRow[], offset: number, grams: number) => ({
          name: pool[(seed + offset) % pool.length].name, grams,
        } as DayPlan['meals'][number]['foods'][number]);
        const main = meal_type === 'lunch' || meal_type === 'dinner';
        const foods = main
          ? [pick(mains, 1, 195), pick(starch, 2, 240), pick(vegetables, 3, 140), pick(fats, 4, 24)]
          : [pick(dairy, 1, 200), pick(fruit, 2, 150), pick(fats, 3, 28)];
        if (meal_type === 'breakfast') foods.unshift(pick(oats, 0, 95));
        return { meal_type, foods };
      }),
    }));
    // The same weekly checks also guard combinations built from the catalog.
    const validated = validateWeek(balancePortions({ week }, catalog, targets), mealTypes, catalog, targets);
    if (validated.week) return { week: validated.week };
  }
  return null;
}

serve(async (req) => {
  let releaseLease: (() => Promise<void>) | undefined;
  try {
    return await handleRequest(req, (release) => { releaseLease = release; });
  } finally {
    try {
      await releaseLease?.();
    } catch {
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
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  // 1) profile (incluye flags clinicas para C3)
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

  // Usa la misma época semanal que Alimentación. Las apps anteriores enviaban
  // week_index=0 durante el registro.
  const shifted = new Date(Date.now() + (profile.tz_offset_minutes ?? 0) * 60_000);
  const localDay = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  const currentWeek = Math.floor((localDay - Date.UTC(2024, 0, 1)) / 604_800_000);
  const weekIndex = Number.isInteger(body.week_index) &&
      Math.abs(body.week_index! - currentWeek) <= 1
    ? body.week_index!
    : currentWeek;

  // Plazo vencido: si goal_target_date ya pasó, el objetivo entra en
  // mantenimiento automáticamente (coherente con NutritionCalculator del
  // cliente, que ya guarda los targets de mantenimiento en nutrition_goals).
  let goalExpired = false;
  if (profile.goal_target_date) {
    const target = Date.parse(profile.goal_target_date);
    if (Number.isFinite(target) && localDay > target) {
      profile.fitness_goal = 'maintain';
      goalExpired = true;
    }
  }

  // Safety override: si hay riesgo declarado en screening, forzar mantenimiento
  // cuando el objetivo sea perder peso o cutting. NUNCA se le dice al usuario
  // "tienes TCA"; el override es transparente para la generacion.
  let eatingDisorderSafeMode = false;
  if (
    profile.eating_disorder_risk === true &&
    ['lose_weight', 'cutting'].includes(`${profile.fitness_goal ?? ''}`.toLowerCase())
  ) {
    profile.fitness_goal = 'maintain';
    eatingDisorderSafeMode = true;
  }

  // 2) nutrition_goals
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

  // 3) onboarding (food preferences, allergies, disliked, cooking time)
  const { data: onbRows, error: onboardingError } = await supabase
    .from('user_onboarding_data')
    .select(
      'food_preferences, allergies, disliked_foods, cooking_time_preference, meals_per_day, country_code',
    )
    .eq('user_id', user.id)
    .order('created_at', { ascending: false })
    .limit(1);
  if (onboardingError) return errorResponse('Could not read nutrition preferences', 503);
  const onb = onbRows?.[0];

  // País del usuario: profile.country_code o el de onboarding, fallback 'CL'.
  const countryCode = (
    `${profile.country_code ?? onb?.country_code ?? 'CL'}`
      .toUpperCase()
      .replace(/[^A-Z]/g, '') || 'CL'
  ).slice(0, 2);

  // 4) restricciones explicitas
  const { data: restrictions, error: restrictionsError } = await supabase
    .from('user_dietary_restrictions')
    .select('restriction_type, value')
    .eq('user_id', user.id);

  if (restrictionsError) return errorResponse('Could not read dietary restrictions', 503);
  const allergies = new Set<string>(
    [
      ...((onb?.allergies as string[] | null) ?? []),
      ...((restrictions ?? [])
        .filter((r) => r.restriction_type === 'allergy')
        .map((r) => r.value as string)),
    ].map((s) => s.toLowerCase()),
  );
  const intolerances = new Set<string>(
    (restrictions ?? [])
      .filter((r) => r.restriction_type === 'intolerance')
      .map((r) => (r.value as string).toLowerCase()),
  );
  const preferences = new Set<string>(
    [
      ...((onb?.food_preferences as string[] | null) ?? []),
      ...((restrictions ?? [])
        .filter((r) => r.restriction_type === 'preference')
        .map((r) => r.value as string)),
    ].map((s) => s.toLowerCase()),
  );
  const disliked = new Set<string>(
    ((onb?.disliked_foods as string[] | null) ?? []).map((s) => s.toLowerCase()),
  );

  const hasFoodRestriction = [...allergies, ...intolerances]
    .some((value) => value.trim() !== '' && value.trim() !== 'none');
  // El catálogo identifica alimentos por nombre y macros, sin ingredientes
  // verificados. Un nombre por sí solo no permite validar alérgenos.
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
  const contextKey = await planContextKey('nutrition-v3-casero', [
    profile.fitness_goal, profile.weight, profile.age, profile.gender,
    profile.requires_medical_clearance === true, countryCode,
    onb?.cooking_time_preference, mealsPerDay, targets, goalExpired,
    [...preferences].sort(), [...disliked].sort(),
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

  // A worker may have saved this week between the initial read and our claim.
  const { data: cached, error: rereadError } = await loadSavedPlan();
  if (rereadError) return errorResponse('Could not read saved nutrition plan', 503);
  const latestWeek = readSavedWeek(cached?.plan_json, contextKey);
  if (latestWeek) {
    return jsonResponse({
      ok: true, validated: true, week_index: weekIndex,
      plan_revision: cached.updated_at, plan: latestWeek, cached: true,
    });
  }

  const prefList = [...preferences];
  const isVegan = prefList.some((p) => ['vegan', 'vegana'].includes(p));
  const isVegetarian = isVegan || prefList.some((p) => ['vegetarian', 'vegetariana'].includes(p));

  // 5) Catalog: filtrar por país, micros completos y exclusiones.
  //    A1: NO usar .limit(350) ciego (perdia ~58% del catalogo de forma
  //    sesgada alfabetico). Traer TODO el catalogo plan-IA del pais para
  //    despues hacer seleccion estratificada por categoria.
  const { data: foodsRaw, error: catalogError } = await supabase
    .from('custom_foods')
    .select(
      'id, name, category, serving_grams, kcal_per_100g, protein_per_100g, carbs_per_100g, fat_per_100g, fiber_per_100g, sodium_mg_per_100g, sugar_per_100g, sat_fat_per_100g, country_relevance, popular_in, ai_exclude_from_plan',
    )
    .overlaps('country_relevance', [countryCode, 'GLOBAL'])
    .eq('ai_exclude_from_plan', false)
    .gt('kcal_per_100g', 0)
    .limit(2000);

  if (catalogError) return errorResponse('Could not read food catalog', 503);
  const foods = (foodsRaw ?? []) as FoodRow[];
  const blacklist = [...disliked].map(normalizeFoodName).filter(Boolean);
  const filtered = foods.filter((f) => {
    if (f.ai_exclude_from_plan === true ||
        [f.kcal_per_100g, f.protein_per_100g, f.carbs_per_100g, f.fat_per_100g,
          f.fiber_per_100g, f.sodium_mg_per_100g].some((v) => v == null || !Number.isFinite(v) || v < 0)) return false;
    const name = normalizeFoodName(f.name);
    if (blacklist.some((value) => name.includes(value))) return false;
    return !isVegetarian || isPlainVegetarianFood(name, isVegan);
  });
  if (filtered.length === 0) {
    return errorResponse('No foods matched user constraints', 422);
  }

  // B2: AVOID_LIST — leer food_logs ultimos 14 dias para detectar alimentos
  // que el usuario rechazo o no registro (saltado). Heuristica: si un alimento
  // aparece en plan pero NUNCA en logs, probablemente lo rechazo.
  // Implementacion simple: lista de los 10 items mas LOGGED (gustan) +
  // items con 0 logs que estan en planes recientes (potencialmente rechazados).
  let avoidList: string[] = [];
  let favoriteList: string[] = [];
  try {
    const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    const { data: recentLogs } = await supabase
      .from('food_logs')
      .select('food_name')
      .eq('user_id', user.id)
      .gte('created_at', since)
      .limit(500);
    if (recentLogs && recentLogs.length > 0) {
      const tally: Record<string, number> = {};
      for (const l of recentLogs) {
        const n = (l.food_name as string | null)?.toLowerCase().trim() ?? '';
        if (!n) continue;
        tally[n] = (tally[n] ?? 0) + 1;
      }
      const sorted = Object.entries(tally).sort((a, b) => b[1] - a[1]);
      favoriteList = sorted.slice(0, 10).map(([k]) => k);
    }
  } catch (e) {
    console.error('AVOID_LIST food_logs read failed', e);
  }

  // 7) Prompt — SELECCION ESTRATIFICADA POR CATEGORIA (A1)
  //
  // Cuotas por categoria con balance nutricional (no alfabetico). Para cada
  // categoria, cuota dura [CASERO] primero (A3 / fix P5) y resto despues.
  // Total objetivo ~380 items balanceados, no 350 ciegos.
  const isHomePopular = (f: FoodRow) =>
    Array.isArray(f.popular_in) &&
    f.popular_in.some((c) => c.toUpperCase() === countryCode);

  const byCategory: Record<string, FoodRow[]> = {};
  for (const f of filtered) {
    const cat = f.category || 'Otros';
    byCategory[cat] = byCategory[cat] ?? [];
    byCategory[cat].push(f);
  }

  // Cuotas: { totalQuota, caseroQuota } — Preparaciones tiene más espacio
  // y más cuota CASERO porque es el corazón de la dieta casera.
  const CATEGORY_QUOTAS: Record<string, { total: number; casero: number }> = {
    'Preparaciones': { total: 90, casero: 50 },
    'Proteinas':     { total: 60, casero: 30 },
    'Cereales':      { total: 40, casero: 20 },
    'Verduras':      { total: 40, casero: 15 },
    'Frutas':        { total: 30, casero: 12 },
    'Lacteos':       { total: 35, casero: 15 },
    'Legumbres':     { total: 25, casero: 10 },
    'Grasas':        { total: 20, casero: 5 },
    'Bebidas':       { total: 25, casero: 10 },
    'Snacks':        { total: 20, casero: 5 },
  };

  // Modo CASERO estricto: cuando el usuario eligió dieta casera/omnívora,
  // filtramos la lista "rest" (no-casero) con isPantryStaple para que no
  // entren quinoa/bulgur/soba/udon/farro/tofu/kale/etc. al prompt.
  const strictCasero =
    prefList.includes('omnivore') ||
    prefList.includes('casero') ||
    prefList.length === 0 ||
    prefList.includes('no_preference');

  function pickStratified(cat: string): FoodRow[] {
    const items = (byCategory[cat] ?? []).slice();
    if (items.length === 0) return [];
    const quota = CATEGORY_QUOTAS[cat] ?? { total: 15, casero: 5 };
    const caseros = items.filter(isHomePopular).slice(0, quota.casero);
    const seen = new Set(caseros.map((f) => f.id));
    const rest = items
      .filter((f) => !seen.has(f.id))
      .filter((f) => !strictCasero || isPantryStaple(f.name, false));
    const remaining = Math.max(0, quota.total - caseros.length);
    return [...caseros, ...rest.slice(0, remaining)];
  }

  const categoriesOrdered = [
    'Preparaciones','Proteinas','Cereales','Legumbres','Verduras',
    'Frutas','Lacteos','Grasas','Bebidas','Snacks',
  ];

  // A2: foodList con TODOS los micros (fibra, sodio) + porcion sugerida.
  // El modelo ahora puede respetar reglas DRI fibra/sodio reales en vez de
  // adivinar. Formato compacto para no inflar tokens.
  const foodList = categoriesOrdered
    .map((cat) => {
      const picked = pickStratified(cat);
      if (picked.length === 0) return '';
      const lines = picked.map((f) => {
        const tag = isHomePopular(f) ? ' [CASERO]' : '';
        const fiber = f.fiber_per_100g ?? 0;
        const sodium = f.sodium_mg_per_100g ?? 0;
        const serving = f.serving_grams ?? 100;
        return `- ${f.name}${tag} | ${f.kcal_per_100g}kcal P${f.protein_per_100g} C${f.carbs_per_100g} G${f.fat_per_100g} F${fiber} Na${sodium} | porcion ${serving}g`;
      }).join('\n');
      return `=== ${cat.toUpperCase()} ===\n${lines}`;
    })
    .filter(Boolean)
    .join('\n\n');

  const isHomeStyle = strictCasero;
  // Peso real para reglas ACSM post-entreno (g/kg). Si no hay peso, usar 70 kg
  // como aproximación; el validador server-side acota cualquier exceso.
  const weightKg = Number(profile.weight ?? 70) || 70;

  // C3: flags clinicas para sub-prompts condicionales.
  const needsMedicalClearance = profile.requires_medical_clearance === true;
  // sodium_max_mg<=1500 indica perfil HTA en goals. Diabetes hoy no se detecta
  // automaticamente — placeholder para futuro health_conditions.
  const isHypertensionFlag = sodiumMax <= 1500;
  const canUseCatalogPlan = !needsMedicalClearance && !isHypertensionFlag &&
    !eatingDisorderSafeMode &&
    prefList.every((preference) => ['omnivore', 'casero', 'intermittent_fasting'].includes(preference)) &&
    !['no_time', 'quick_lt_15m'].includes(onb?.cooking_time_preference ?? '');

  const clinicalBlock = (() => {
    const parts: string[] = [];
    if (isHypertensionFlag) {
      parts.push(`- HIPERTENSION (sodium_max=${sodiumMax} mg). Patron DASH 2021:
   - Sodio diario estricto <= ${sodiumMax} mg. Sin embutidos, salame, jamon, anchoas, encurtidos.
   - Potasio alto: platano, palta, papa, espinaca, legumbres, naranja. Meta 4700 mg/dia (no calcules, prioriza estos items).
   - Calcio: 3 lacteos descremados/dia. Magnesio: granos integrales, almendras.
   - EVITAR snacks salados, mayonesa industrial, salsas de soja, caldos en cubo.`);
    }
    if (needsMedicalClearance && !isHypertensionFlag) {
      parts.push(`- requires_medical_clearance=true. Modo CLINICO conservador:
   - Macros centrados (no extremos), variedad alta, evitar restricciones agresivas.
   - Incluye SIEMPRE el campo "rationale" con justificacion clinica del plato (mas critico que normalmente).
   - Marca "vegan_warning" o equivalente si aplica suplementacion obligatoria.`);
    }
    return parts.length > 0 ? parts.join('\n') : '';
  })();

  // B2: AVOID/FAVORITE list desde food_logs
  const avoidFavoriteBlock = (avoidList.length === 0 && favoriteList.length === 0)
    ? ''
    : `\n\nMEMORIA NUTRICIONAL DEL USUARIO (food_logs ultimos 14 dias):
${favoriteList.length > 0 ? `- Le gustan / ya consume seguido: ${favoriteList.join(', ')}. Usa estos cuando puedas, no fuerces si no calzan.` : ''}
${avoidList.length > 0 ? `- AVOID_LIST (rechazos detectados): ${avoidList.join(', ')}. No los incluyas en esta semana.` : ''}`;

  const system = `Eres NutriCore, planificador nutricional semanal de GymGram. Pensas como nutricionista clinico con respaldo evidencia (ACSM Position Stand 2017 - Thomas/Erdman/Burke, ISSN 2017 - Jager, NIH DRI, WHO 2015 azucares, WHO 2018 grasa saturada, AND 2016 vegetariana, ACOG 2020 embarazo, DASH 2021 HTA). Devuelves JSON estricto sin texto adicional, sin markdown, sin comentarios.

PERFIL DEL USUARIO
- Objetivo: ${profile.fitness_goal ?? 'mantener'}
- Peso: ${profile.weight ?? 'desconocido'} kg | Edad: ${profile.age ?? 'desconocida'} | Género: ${profile.gender ?? 'desconocido'}
- País: ${countryCode}
- Tipo de dieta / preferencias: ${prefList.join(', ') || 'casero (omnívoro)'}
- Tiempo de cocina disponible: ${onb?.cooking_time_preference ?? 'sin preferencia'}
- Modo seguro (TCA): ${eatingDisorderSafeMode ? 'SÍ — evita lenguaje restrictivo, prioriza variedad y suficiencia calórica, NO bajes del target' : 'no'}
${clinicalBlock ? '\nMODO CLINICO ACTIVO:\n' + clinicalBlock : ''}${avoidFavoriteBlock}

TARGETS DIARIOS (promedio semanal debe cumplirlos)
- ${kcalTarget} kcal | P ${pTarget} g | C ${cTarget} g | G ${fTarget} g
- Fibra ≥ ${fiberTarget} g/día (NIH DRI 14 g / 1000 kcal)
- Sodio ≤ ${sodiumMax} mg/día (NIH DRI / DASH si HTA)
- Azúcares libres ≤ ${Math.round((kcalTarget * 0.10) / 4)} g/día (WHO 2015, 10% kcal)
- Grasa saturada ≤ ${Math.round((kcalTarget * 0.10) / 9)} g/día (WHO 2018, 10% kcal)
- ${meals.length} comidas/día: ${meals.map((m) => MEAL_LABELS[m]).join(', ')}

CATÁLOGO DE ALIMENTOS (usa SOLO estos nombres, literales). Formato: nombre [CASERO si aplica] | kcal/100g P/100g C/100g G/100g F(fibra)/100g Na(sodio mg)/100g | porcion sugerida en g. Los marcados [CASERO] son cotidianos en una casa promedio del país ${countryCode}.
${foodList}

REGLAS NUMERADAS (cúmplelas todas, en orden):

1. ESTRUCTURA: genera 7 días (day 1 a 7), cada uno con las ${meals.length} comidas indicadas. Cada comida lleva 1 a 4 alimentos. Cuando un plato principal es un solo ingrediente, incluye un acompañamiento para facilitar el balance.

2. COHERENCIA DE PLATOS (regla crítica — esto es lo que más rompe la calidad):
   a. Si eliges un ítem de la categoría "Preparaciones" en almuerzo o cena, ese ítem ES el plato principal. Acompáñalo SOLO con: una ensalada/verdura (categoría Verduras) o pan (Cereales) o bebida. NUNCA con una fruta suelta.
   b. Una fruta nunca puede ser "el plato" de almuerzo o cena. Las frutas (categoría Frutas) SOLO van en desayuno o snack.
   c. Cenas y almuerzos deben tener una fuente proteica clara (carne, pollo, pescado, huevo, legumbre, tofu, queso o una Preparación que ya la incluya). Tofu, atún o yogur NUNCA se combinan solos con una fruta como almuerzo o cena.
   d. Combinaciones prohibidas explícitamente: { tofu + fruta }, { atún + fruta sola }, { yogur + fruta como almuerzo/cena }, { fruta como único acompañamiento de un plato principal }, { taco/milanesa/humita/empanada + fruta }, { ensalada de fruta como cena }.
   e. Si el almuerzo o cena es un sándwich/hamburguesa/wrap, NO añadas otro ítem fuerte de Preparaciones; añade máximo una bebida y/o snack ligero.

3. DIETA CASERA (${isHomeStyle ? 'ACTIVA' : 'inactiva'}):
   ${isHomeStyle
     ? `- El usuario eligió dieta "Casera". Esto significa: platos sencillos, populares, con ingredientes que siempre hay en una casa del país ${countryCode}. NADA exótico, NADA raro, NADA gourmet.
   - EN LAS 7 CENAS Y LOS 7 ALMUERZOS el plato principal debe estar marcado [CASERO]. No es un piso, es un techo: usa SOLO [CASERO] como plato principal.
   - Acompañamientos y snacks: también preferir [CASERO]. Si no hay suficiente [CASERO] en la categoría, elige básicos de despensa universal: ${UNIVERSAL_PANTRY_HINTS}.
   - PROHIBIDO ABSOLUTAMENTE (aunque aparezca en el catálogo global): quinoa, bulgur, farro, espelta, mijo, buckwheat / trigo sarraceno, cous cous, tapioca, arrowroot, arroz basmati, arroz arborio, arroz para sushi, arroz salvaje, soba, udon, ramen, pho, tofu, tempeh, seitan, edamame, miso, kefir, kimchi, natto, kale, bok choy, radicchio, hinojo, pitahaya, durian, lychee, jackfruit, chía como ingrediente dominante, tahini, maca, hummus, falafel, sushi, poke, tempura, teriyaki, pad thai, focaccia, ciabatta, brioche, bagel, baguette, pretzel. Si alguno aparece en el catálogo, NO lo uses.
   - PROHIBIDO recomendar comida rápida de cadenas ni mezclas raras.`
     : `- Respeta la dieta declarada (${prefList.join(', ') || 'sin preferencia'}). Si es vegetariana/vegana evita carnes/pescados/huevo según corresponda.`}
   - Si preferencias incluye 'mediterránea': prioriza pescado, aceite de oliva, legumbres y vegetales.
   - Si tiempo de cocina = 'no_time' o 'quick_lt_15m': prioriza Preparaciones ya armadas (1 ítem fuerte + ensalada + bebida).

3.1 COMBINACIONES SENSATAS (regla anti "mezclas raras"):
   - Fruta se consume sola, con yogur/avena/granola, con lácteo, o como postre. NUNCA con sal, embutidos, pescado o carne salada. Prohibido: "frutilla con sal", "sandía con jamón" (salvo melón+jamón que sí es tradicional), "manzana con atún", "pollo con plátano", "huevo con frutilla".
   - No mezcles dos carnes principales en el mismo plato (ej. pollo + atún + res).
   - No pongas más de un lácteo dulce por comida (ej. yogur + leche + helado).
   - Si dudas si una combinación es normal en una casa del país ${countryCode}, NO la uses.

4. VARIEDAD SEMANAL (no seas perezoso):
   - Ningún alimento puede aparecer más de 3 veces en toda la semana en la misma comida.
   - Ninguna proteína animal principal (pollo, res, pescado, huevo, atún) puede aparecer en la cena de 2 días consecutivos.
   - Los almuerzos de los 7 días deben usar al menos 4 platos principales distintos.
   - Las cenas de los 7 días deben usar al menos 5 platos diferentes.
   - Desayuno: permite repetir hasta 4/7 días, pero rota al menos 2 variantes.

5. BALANCE DIARIO:
   - kcal diarias: cada día dentro de ±12% del target. Promedio semanal dentro de ±5%. Si faltan kcal, completa con ingredientes del catálogo bajos en sodio.
   - Proteína: cada día ≥90% del target. Promedio semanal ≥100%.
   - Carbos y grasas: promedio semanal dentro de ±15%.

6. DISTRIBUCIÓN PROTEÍNA POR COMIDA:
   - Comidas principales (desayuno/almuerzo/cena): 25-40 g de proteína.
   - Snacks/pre/post: 8-20 g.
   - Reparte la meta de proteína entre las comidas disponibles; con 2 comidas reparte la meta entre ambas.

7. TIMING NUTRICIONAL (ACSM Position Stand 2017 — Thomas, Erdman, Burke):
   - Si la comida es "pre_workout": ≥ ${Math.round(weightKg * 1.0)} g de carbohidratos (≈1 g/kg), proteína baja-moderada 10-20 g, GRASA total < 10 g (vacía gástrico rápido). Evita fibra alta y comidas pesadas.
   - Si la comida es "post_workout": carbohidratos 1.0-1.2 g/kg (≈ ${Math.round(weightKg * 1.0)}-${Math.round(weightKg * 1.2)} g) Y proteína ≥0.3 g/kg (≈ ${Math.round(weightKg * 0.3)} g). Esta es la "ventana anabólica" — prioriza absorción rápida (whey, leche, yogur, huevo, pan).
   - Si NO hay pre/post entreno explícitos en la lista de comidas, ignora esta regla.

8. NUTRIENTES PROTECTORES (usa los valores F y Na del catálogo para calcular):
   - Fibra promedio semanal ≥ ${fiberTarget} g/día. Items con F alta = legumbres, avena, fruta entera, verduras, integrales.
   - Sodio de CADA día ≤ ${sodiumMax} mg. Items con Na alta (Na>500 mg/100g) NO uses más de 2 por día.
   - Azúcares libres (dulces/snacks) ≤ 10% kcal/día. Usa fruta entera mejor que jugos.
   - Grasa saturada ≤ 10% kcal/día. Limita mantequilla, embutidos, helados.
   ${isVegan ? '- DIETA VEGANA: marca "vegan_warning":"B12 suplementación obligatoria + cuida hierro/zinc/omega-3 (AND 2016 Melina/Craig/Levin)" en meta_warnings.' : ''}
   ${isVegetarian && !isVegan ? '- Vegetariana: prioriza huevo + lácteos como proteína; combina legumbres + cereales (lentejas+arroz) para aminoácidos completos.' : ''}

9. PORCIONES (NO calcules macros, solo gramos):
   - Para cada alimento entrega SOLO "name" y "grams". El servidor calcula kcal/proteína/carbos/grasa desde el catálogo; NO los incluyas (ahorra tiempo y evita errores de cálculo).
   - Las "porciones sugeridas" del catálogo son orientativas; ajusta grams para cumplir targets pero RESPETA porciones razonables (ej. cazuela 300-400g, ensalada 100-200g, fruta entera 100-180g, NO porciones de 50g de un plato fuerte).

10. NOMBRES: usa SOLO los nombres exactos del catálogo, copiados literal (mismas tildes y mayúsculas).

11. RAZONAMIENTO (mejora la calidad del plan — NO lo omitas): incluye un campo "reasoning" antes de "week" con tu planificación:
   - distribución kcal aproximada por meal_type
   - estrategia para llegar a proteína y fibra
   - patrón cultural [CASERO] elegido (qué vas a usar varias veces)
   - 2-3 alternativas que descartaste y por qué
   Y en CADA comida incluye un "rationale" de 1 línea con la justificación clínica/cultural (ej. "Cazuela post-pierna: proteína + carbo reposición + casero CL").
   ÚNICA optimización: por cada alimento entrega SOLO "name" + "grams". NO incluyas macros por alimento, ni "daily_totals" ni "totals" — el servidor los calcula con precisión desde el catálogo.

12. NO incluyas texto fuera del JSON. NO uses markdown. NO añadas un día 8.

FORMATO JSON EXACTO:
{
  "reasoning": "Distribución kcal: desayuno 25%, almuerzo 35%, cena 30%, snacks 10%. Proteína concentrada en almuerzo/cena con pollo/legumbres rotando. Casero CL: cazuela 3x, milanesa 2x, plateada 1x, reineta 1x. Descarté: tofu (no es casero CL), sushi (cocina compleja para 'no_time'), fast food (excluido).",
  "meta_warnings": {"vegan_warning": "..."},
  "week": [
    {
      "day": 1,
      "meals": [
        {"meal_type":"breakfast","rationale":"Desayuno proteína moderada + fibra alta para saciedad","foods":[{"name":"Avena cocida","grams":200},{"name":"Plátano","grams":120}]}
      ]
    }
  ]
}`;

  let plan: WeeklyPlan | undefined;
  let cleanWeek: DayPlan[] | undefined;
  let issues: string[] = [];
  const foodByName = new Map(filtered.map((item) => [normalizeFoodName(item.name), item]));
  // Plans from older releases can be kept if they pass the current rules.
  const storedPlan = cached?.plan_json as StoredWeeklyPlan | undefined;
  const legacyPlan = storedPlan?.context_key == null ||
      (storedPlan.context_key === contextKey && storedPlan.storage_version !== 1)
    ? storedPlan : undefined;
  if (legacyPlan) {
    cleanWeek = validateWeek(legacyPlan, meals, foodByName, targets).week;
    if (cleanWeek) plan = legacyPlan;
  }
  const reusedLegacyPlan = cleanWeek != null;
  for (let attempt = 0; !cleanWeek && attempt < 2; attempt++) {
    try {
      await enforceMonthlyCap(supabase, user.id, 'generate-nutrition-plan');
      plan = await chatJson<WeeklyPlan>({
        model: 'gpt-4o-mini',
        temperature: 0.4,
        maxTokens: 6500,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: 'Genera los 7 días completos. Revisa las sumas de cada día antes de responder.' +
            (issues.length ? ' Corrige los errores de validación anteriores: ' + issues.join('; ') : '') },
        ],
      });
    } catch (error) {
      if (error instanceof UsageCapError) return errorResponse('Monthly AI limit reached', 429);
      if (error instanceof BurstLimitError) return errorResponse('Too many requests, try again in a minute', 429);
      captureException(error, { fn: 'generate-nutrition-plan', user_id: user.id });
      console.error('Nutrition generation failed', (error as OpenAIError).status);
      return errorResponse('Nutrition generation temporarily unavailable', 502);
    }

    let validated = validateWeek(plan, meals, foodByName, targets);
    if (!validated.week && validated.retryPortions) {
      validated = validateWeek(balancePortions(plan, foodByName, targets), meals, foodByName, targets);
    }
    if (validated.week) {
      cleanWeek = validated.week;
      break;
    }
    if (attempt === 0 && canUseCatalogPlan) {
      const catalogPlan = catalogWeeklyPlan(meals, foodByName, targets, isHomePopular);
      if (catalogPlan) {
        plan = catalogPlan;
        cleanWeek = catalogPlan.week;
        break;
      }
    }
    issues = validated.issues;
  }
  if (!plan || !cleanWeek) {
    console.warn('Nutrition plan rejected', issues);
    return jsonResponse({ ok: false, code: 'nutrition_plan_invalid' }, 422);
  }

  const dailyTotals = cleanWeek.map((d) => d.daily_totals!);
  const average = (key: keyof NonNullable<DayPlan['daily_totals']>) =>
    Math.round(dailyTotals.reduce((sum, day) => sum + (day[key] ?? 0), 0) / 7);
  const avgKcal = average('kcal');
  const avgProtein = average('protein');
  const avgCarbs = average('carbs');
  const avgFat = average('fat');
  const avgFiber = average('fiber');
  const avgSodium = average('sodium');
  const mainMeals = cleanWeek.flatMap((d) => d.meals)
    .filter((m) => m.meal_type === 'lunch' || m.meal_type === 'dinner');
  const caseroMains = mainMeals.filter((meal) => meal.foods.some((f) => {
    const row = foodByName.get(normalizeFoodName(f.name))!;
    return isHomePopular(row) && ['Preparaciones', 'Proteinas', 'Legumbres'].includes(row.category);
  })).length;
  const qualityFlags = {
    kcal_delta_pct: Math.round(Math.abs(avgKcal - kcalTarget) / kcalTarget * 100),
    fiber_ratio_pct: Math.round(avgFiber / fiberTarget * 100),
    sodium_ratio_pct: Math.round(avgSodium / sodiumMax * 100),
    casero_adherence_pct: Math.round(caseroMains / mainMeals.length * 100),
  };

  // 7. Persistir en nutrition_plans (cache semanal)
  const dailyAvg = {
    kcal: avgKcal, protein: avgProtein, carbs: avgCarbs, fat: avgFat,
    fiber: avgFiber, sodium: avgSodium,
  };
  const row = {
    plan_json: {
      reasoning: plan.reasoning ?? null,
      meta_warnings: plan.meta_warnings ?? null,
      quality_flags: qualityFlags,
      context_key: contextKey,
      storage_version: 1,
      week: cleanWeek,
    },
    daily_avg: dailyAvg,
    weekly_totals: {
      kcal: avgKcal * 7, protein: avgProtein * 7,
      carbs: avgCarbs * 7, fat: avgFat * 7,
    },
    meals_per_day: mealsPerDay,
    catalog_size: filtered.length,
    eating_disorder_safe_mode: eatingDisorderSafeMode,
    updated_at: new Date().toISOString(),
  };
  // Keep the first saved plan if another request won the same week.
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
    ok: true,
    validated: true,
    cached: reusedLegacyPlan,
    week_index: weekIndex,
    plan_revision: saved.updated_at,
    plan: {
      reasoning: plan.reasoning ?? null,
      meta_warnings: plan.meta_warnings ?? null,
      week: cleanWeek,
    },
    totals: {
      daily_avg: dailyAvg,
      weekly: {
        kcal: avgKcal * 7, protein: avgProtein * 7,
        carbs: avgCarbs * 7, fat: avgFat * 7,
      },
    },
    quality_flags: qualityFlags,
    catalog_size: filtered.length,
    eating_disorder_safe_mode: eatingDisorderSafeMode,
    goal_expired: goalExpired,
    low_quality: false,
    country_code: countryCode,
    fiber_target: fiberTarget,
    sodium_max_mg: sodiumMax,
    vegan_warning_required: isVegan,
    clinical_mode_active: clinicalBlock.length > 0,
    favorites_used: favoriteList,
    avoid_used: avoidList,
  });
}
