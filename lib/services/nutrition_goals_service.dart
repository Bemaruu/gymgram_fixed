import 'package:supabase_flutter/supabase_flutter.dart';

import 'nutrition_calculator.dart';

/// Objetivos nutricionales del usuario (un registro por usuario).
/// Persistido en `nutrition_goals` (ver migracion 20260518000002).
class NutritionGoalsService {
  static final NutritionGoalsService instance = NutritionGoalsService._();
  NutritionGoalsService._();

  // Bump cuando cambie el algoritmo de NutritionCalculator. Se persiste en
  // nutrition_computation_log para que una auditoría pueda reproducir el
  // resultado con la versión correcta del método.
  static const String algoVersion = 'v2026-12-14-post-nutri-signoff';

  final _client = Supabase.instance.client;
  String? get _uid => _client.auth.currentUser?.id;

  Future<Map<String, dynamic>?> get() async {
    final uid = _uid;
    if (uid == null) return null;
    try {
      final row = await _client
          .from('nutrition_goals')
          .select(
            'id, daily_kcal, protein_g, carbs_g, fat_g, fiber_g, sodium_max_mg, water_target_ml, meals_per_day, recalc_at, updated_at',
          )
          .eq('user_id', uid)
          .maybeSingle();
      if (row == null) return null;
      return Map<String, dynamic>.from(row);
    } catch (_) {
      return null;
    }
  }

  Future<void> save({
    required int kcal,
    required int protein,
    required int carbs,
    required int fat,
    int? fiber,
    int? sodiumMaxMg,
    int? waterTargetMl,
    int mealsPerDay = 4,
  }) async {
    final uid = _uid;
    if (uid == null) return;
    await _client.from('nutrition_goals').upsert({
      'user_id': uid,
      'daily_kcal': kcal,
      'protein_g': protein,
      'carbs_g': carbs,
      'fat_g': fat,
      if (fiber != null) 'fiber_g': fiber,
      if (sodiumMaxMg != null) 'sodium_max_mg': sodiumMaxMg,
      if (waterTargetMl != null) 'water_target_ml': waterTargetMl,
      'meals_per_day': mealsPerDay,
      'recalc_at': DateTime.now().toUtc().toIso8601String(),
      'updated_at': DateTime.now().toUtc().toIso8601String(),
    }, onConflict: 'user_id');
  }

  /// True si los objetivos deben recalcularse: o bien no existen, o bien hay
  /// un cambio de peso/objetivo posterior a `recalc_at`.
  Future<bool> needsRecalc() async {
    final uid = _uid;
    if (uid == null) return false;
    final goals = await get();
    if (goals == null) return true;
    final recalcAt = goals['recalc_at'] as String?;
    if (recalcAt == null) return true;

    try {
      final weights = await _client
          .from('weight_logs')
          .select('logged_at')
          .eq('user_id', uid)
          .gt('logged_at', recalcAt)
          .limit(1);
      if ((weights as List).isNotEmpty) return true;
    } catch (_) {}

    try {
      final goalChanges = await _client
          .from('profile_change_logs')
          .select('id')
          .eq('user_id', uid)
          .eq('field', 'fitness_goal')
          .gt('changed_at', recalcAt)
          .limit(1);
      if ((goalChanges as List).isNotEmpty) return true;
    } catch (_) {}

    return false;
  }

  /// Promedio real de días entrenados/semana en los últimos 28 días.
  /// Devuelve null si el usuario tiene <14 días de histórico (fallback a
  /// available_days declarado). Refleja la práctica real, no la intención.
  Future<double?> getAvgTrainingDaysPerWeek() async {
    final uid = _uid;
    if (uid == null) return null;
    try {
      final res = await _client.rpc(
        'get_training_days_28d',
        params: {'p_user_id': uid},
      );
      if (res == null) return null;
      if (res is num) return res.toDouble();
      return double.tryParse('$res');
    } catch (_) {
      return null;
    }
  }

  /// Persiste un snapshot completo del cálculo nutricional. Permite reproducir
  /// y auditar cualquier recomendación pasada. Sin bloqueo: si falla, el plan
  /// se genera igual (es telemetría, no camino crítico).
  Future<void> logComputation({
    required NutritionResult result,
    required Map<String, dynamic> inputs,
    List<String>? coherenceWarnings,
  }) async {
    final uid = _uid;
    if (uid == null) return;
    try {
      await _client.from('nutrition_computation_log').insert({
        'user_id': uid,
        'algo_version': algoVersion,
        'inputs': inputs,
        'bmr': result.bmr,
        'maintenance_kcal': result.maintenanceCalories,
        'activity_factor': result.activityFactorUsed,
        'goal_for_calc': result.goalForCalc,
        'adjustment_kcal': result.calorieAdjustment,
        'recommended_kcal': result.recommendedCalories,
        'protein_g': result.proteinGrams,
        'carbs_g': result.carbsGrams,
        'fat_g': result.fatsGrams,
        'fiber_g': result.fiberGrams,
        'sodium_max_mg': result.sodiumMaxMg,
        'water_target_ml': result.waterMl,
        'expired_without_renewal': result.expiredWithoutRenewal,
        'safety_override_applied': result.safetyOverrideApplied,
        'coherence_warnings': coherenceWarnings == null || coherenceWarnings.isEmpty
            ? null
            : coherenceWarnings,
      });
    } catch (_) {
      // Telemetría best-effort.
    }
  }
}
