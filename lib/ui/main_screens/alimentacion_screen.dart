import 'dart:async';
import 'dart:io';
import 'dart:math' show pi, sin;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show HapticFeedback;
import 'package:image_picker/image_picker.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import '../../core/app_colors.dart';
import '../../core/country_utils.dart';
import '../../models/ai_plan_response.dart';
import '../../models/food_log.dart';
import '../../models/nutrition_week_menu.dart';
import '../../services/analytics_service.dart';
import '../../services/food_scan_service.dart';
import '../../services/food_service.dart';
import '../../services/nutrition_calculator.dart';
import '../../services/nutrition_coherence_service.dart';
import '../../services/nutrition_goals_service.dart';
import '../../services/single_flight.dart';
import '../../services/subscription_service.dart';
import '../../services/supabase_service.dart';
import '../../services/water_service.dart';
import '../../widgets/food_icon.dart';
import '../shared/daily_dashboard.dart';
import '../shared/first_use_disclaimer_modal.dart';
import 'settings/sheets/change_goal_sheet.dart';
import '../../core/onboarding_constants.dart';
import 'food_scan_animation_screen.dart';
import 'food_search_screen.dart';
import 'nutrition_food_tile.dart';

typedef _PlanUnit = ({int item, int component});

class AlimentacionScreen extends StatefulWidget {
  final int resetToken;
  const AlimentacionScreen({super.key, this.resetToken = 0});

  @override
  State<AlimentacionScreen> createState() => _AlimentacionScreenState();
}

class _AlimentacionScreenState extends State<AlimentacionScreen> {
  bool _loadingProfile = true;
  bool _loadingPlan = false;
  bool _isPaid = false; // Plus/Premium: habilita el escáner de comida.
  int _selectedDayIndex = DateTime.now().weekday - 1;
  int _waterCount = 0;

  Map<String, dynamic>? _plan;
  List<Map<String, dynamic>> _items = [];
  NutritionWeekMenu? _weekMenu;
  String? _planRevision;
  bool _swapsLoaded = false;
  bool _savingSwap = false;
  int? _weekPlanIndex;
  String? _weekPlanError;
  bool _canRetryWeekPlan = true;
  // true cuando el fallo del plan viene de targets inalcanzables para el banco
  // (p.ej. plazo muy agresivo). Reintentar es inútil; ofrecemos cambiar plazo.
  bool _suggestChangeGoal = false;
  int _weekEpoch = 0;
  final SingleFlight<(int, int)> _weekPlanFlight = SingleFlight<(int, int)>();
  // Mapea la unidad del plan al id de su food_log registrado.
  Map<_PlanUnit, String> _registeredLogIds = {};
  final Map<(DateTime, _PlanUnit), String?> _pendingPlanAdds = {};
  final Set<String> _pendingLogDeletes = {};

  List<FoodLog> _dailyLogs = [];
  bool _logsLoading = false;
  int _logRequest = 0;
  int _logRevision = 0;
  int _planRequest = 0;
  int _profileRequest = 0;

  DateTime get _selectedDate =>
      DateUtils.dateOnly(_dateForDayIndex(_selectedDayIndex));

  String _goal = 'MAINTAIN';
  String _gender = 'MALE';
  double _weight = 70.0;
  double _targetWeight = 0;
  int _age = 30;
  double _height = 170.0;
  int _trainingDaysPerWeek = 3;
  // Días reales promedio/sem desde workout_logs 28d. null = <14d histórico.
  double? _trainingDaysReal;
  // null si el usuario aún no respondió el onboarding NEAT. Mientras tanto
  // la UI pide completar y el calc usa el default conservador (sedentary).
  String? _dailyActivityLevel;
  // Preferencia dietaria normalizada para el calculador ('vegana', 'vegetariana',
  // 'proteica', 'normal'). Derivada de user_onboarding_data.food_preferences.
  String _dietPref = 'normal';
  bool _eatingDisorderRisk = false;
  // Plazo del objetivo (3/6/12 meses) y si ya venció → mantenimiento auto.
  int? _goalTimeframeMonths;
  bool _goalExpired = false;
  int _mealsPerDay = 4;
  // Firma del último nutrition_goals persistido (evita escrituras redundantes).
  String? _savedGoalsSig;
  String? _cookingTime;
  String? _userId;
  String _countryCode = CountryUtils.defaultCountry;
  // Si food_preferences incluye 'vegan'/'vegana', mostramos warning B12
  // (NIH DRI: la B12 no se obtiene de fuentes 100% vegetales).
  bool _isVegan = false;
  // Warnings de coherencia emitidos por el último cálculo. No bloquean el
  // plan; la UI los muestra como banners informativos.
  List<CoherenceWarning> _coherenceWarnings = const [];

  static const _mealOrder = ['breakfast', 'lunch', 'dinner', 'snack'];
  static const _mealLabel = {
    'breakfast': 'Desayuno',
    'lunch': 'Almuerzo',
    'dinner': 'Cena',
    'snack': 'Merienda / Snack',
    'pre_workout': 'Pre-entreno',
    'post_workout': 'Post-entreno',
  };
  static const _mealIcon = {
    'breakfast': PhosphorIconsRegular.sun,
    'lunch': PhosphorIconsRegular.forkKnife,
    'dinner': PhosphorIconsRegular.moon,
    'snack': PhosphorIconsRegular.cookie,
    'pre_workout': PhosphorIconsRegular.lightning,
    'post_workout': PhosphorIconsRegular.barbell,
  };

  @override
  void initState() {
    super.initState();
    AnalyticsService.instance.nutritionScreenViewed();
    _load();
    _loadTier();
  }

  Future<void> _loadTier() async {
    final status = await SubscriptionService.instance.currentStatus();
    if (mounted) setState(() => _isPaid = status.isPaid);
  }

  @override
  void didUpdateWidget(AlimentacionScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.resetToken != widget.resetToken) {
      setState(() {
        _selectedDayIndex = DateTime.now().weekday - 1;
        _dailyLogs = [];
        _items = [];
        _registeredLogIds.clear();
        _logRequest++;
        _planRequest++;
        _weekEpoch++;
        _weekMenu = null;
        _planRevision = null;
        _weekPlanIndex = null;
        _weekPlanError = null;
        _loadingProfile = true;
        _loadingPlan = false;
      });
      _load();
    }
  }

  DateTime _dateForDayIndex(int i) {
    final now = DateTime.now();
    final monday = now.subtract(Duration(days: now.weekday - 1));
    return monday.add(Duration(days: i));
  }

  Future<void> _load() async {
    final request = ++_profileRequest;
    unawaited(_loadDailyLogs(_selectedDate));
    try {
      final (profile, onboarding, water, trainingDaysReal) = await (
        SupabaseService.instance.getRawMyProfile(),
        SupabaseService.instance.getOnboardingData(),
        WaterService.instance.getGlassesToday(),
        NutritionGoalsService.instance.getAvgTrainingDaysPerWeek(),
      ).wait;

      final goal =
          (profile?['fitness_goal'] as String? ?? 'MAINTAIN').toUpperCase();
      final gender = (profile?['gender'] as String? ?? 'MALE').toUpperCase();
      final weight = (profile?['weight'] as num?)?.toDouble() ?? 70.0;
      final age = (profile?['age'] as num?)?.toInt() ?? 30;
      final height = (profile?['height'] as num?)?.toDouble() ?? 170.0;
      final targetWeight =
          (profile?['target_weight'] as num?)?.toDouble() ?? weight;

      // Plazo del objetivo: si goal_target_date ya pasó (fecha LOCAL), el plan
      // entra en mantenimiento automáticamente hasta que el usuario fije uno
      // nuevo desde "Cambiar objetivo".
      final timeframeMonths =
          (profile?['goal_timeframe_months'] as num?)?.toInt();
      final targetDateStr = profile?['goal_target_date'] as String?;
      bool goalExpired = false;
      if (targetDateStr != null) {
        final td = DateTime.tryParse(targetDateStr);
        if (td != null) {
          final now = DateTime.now();
          final today = DateTime(now.year, now.month, now.day);
          final target = DateTime(td.year, td.month, td.day);
          goalExpired = today.isAfter(target);
        }
      }

      final rawDays =
          (onboarding?['available_days'] as List?)?.cast<String>() ?? [];
      final declaredTrainingDays =
          rawDays.isEmpty ? 3 : rawDays.length.clamp(1, 7);
      // Promedio real últimos 28d (null si <14d histórico). Prefiere la
      // realidad sobre la declaración, pero nunca excede lo declarado
      // (evita sobreestimar factor por rachas).
      final effectiveTrainingDays = trainingDaysReal == null
          ? declaredTrainingDays
          : trainingDaysReal.round().clamp(0, declaredTrainingDays);
      final mealsPerDay =
          (onboarding?['meals_per_day'] as num?)?.toInt().clamp(2, 6) ?? 4;

      // NEAT (daily_activity_level) viene explícito. null = onboarding
      // incompleto → UI pide completar y el calc usa default conservador.
      final dailyActivityLevel =
          onboarding?['daily_activity_level'] as String?;

      final cookingTime = onboarding?['cooking_time_preference'] as String?;
      final eatingDisorderRisk = profile?['eating_disorder_risk'] == true;
      final foodPrefs =
          (onboarding?['food_preferences'] as List?)?.cast<String?>() ??
          const [];
      final normalizedPrefs = foodPrefs
          .map((p) => (p ?? '').toLowerCase())
          .toSet();
      final isVegan = normalizedPrefs.any((s) => s == 'vegan' || s == 'vegana');
      // Normaliza a la etiqueta que espera NutritionCalculator._macros.
      // 'high_protein' → 'proteica' empuja proteína al tope validado por la
      // nutricionista (30% cap). Vegan prima sobre vegetariana.
      final String dietPref;
      if (isVegan) {
        dietPref = 'vegana';
      } else if (normalizedPrefs.any((s) => s == 'vegetarian' || s == 'vegetariana')) {
        dietPref = 'vegetariana';
      } else if (normalizedPrefs.contains('high_protein')) {
        dietPref = 'proteica';
      } else {
        dietPref = 'normal';
      }
      final countryCode = CountryUtils.normalize(
        profile?['country_code'] as String? ??
            onboarding?['country_code'] as String?,
        fallback: CountryUtils.detectDeviceCountry(),
      );
      final userId = SupabaseService.instance.currentUserId;

      if (!mounted || request != _profileRequest) return;
      setState(() {
        _goal = goal;
        _gender = gender;
        _weight = weight;
        _targetWeight = targetWeight;
        _age = age;
        _height = height;
        _trainingDaysPerWeek = effectiveTrainingDays;
        _trainingDaysReal = trainingDaysReal;
        _dailyActivityLevel = dailyActivityLevel;
        _dietPref = dietPref;
        _goalTimeframeMonths = timeframeMonths;
        _goalExpired = goalExpired;
        _mealsPerDay = mealsPerDay;
        _cookingTime = cookingTime;
        _eatingDisorderRisk = eatingDisorderRisk;
        _isVegan = isVegan;
        _userId = userId;
        _countryCode = countryCode;
        _waterCount = water;
        _loadingProfile = false;
      });

      _maybeShowFirstUseDisclaimer();
      await _generatePlan();
    } catch (e) {
      debugPrint('AlimentacionScreen load error: $e');
      if (!mounted || request != _profileRequest) return;
      setState(() {
        _loadingProfile = false;
        _loadingPlan = false;
        _weekPlanError = 'No pudimos cargar tus datos de alimentación.';
      });
    }
  }

  void _selectDay(int index) {
    if (index == _selectedDayIndex) return;
    setState(() {
      _selectedDayIndex = index;
      _dailyLogs = [];
      _items = [];
      _registeredLogIds.clear();
    });
    _refreshSelectedDay();
  }

  Future<void> _refreshSelectedDay() async {
    // No invoca edge: solo re-mapea el dia del plan semanal cacheado y
    // refresca los logs reales del dia.
    await Future.wait([
      _loadDailyLogs(_selectedDate),
      if (!_loadingProfile && _plan != null) _generatePlan(),
    ]);
  }

  void _maybeShowFirstUseDisclaimer() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      FirstUseDisclaimerModal.ensureAcceptedFor(context);
    });
  }

  /// Construye el día visible a partir del plan semanal validado por la API.
  Future<void> _generatePlan() async {
    final request = ++_planRequest;
    final weekIndex = _weeksSinceEpoch(_selectedDate);

    // Targets nutricionales (locales, deterministas).
    final effectiveTarget = _targetWeight > 0 ? _targetWeight : _weight;
    // NEAT null = onboarding incompleto → asumimos SEDENTARY (conservador,
    // no sobrealimenta) mientras la UI pide al usuario completar el dato.
    final effectiveActivity =
        _dailyActivityLevel ?? DailyActivityLevel.sedentary;
    final nutrition = NutritionCalculator.calculate(
      gender: _gender,
      age: _age,
      weightKg: _weight,
      heightCm: _height,
      targetWeightKg: effectiveTarget,
      fitnessGoal: _goal,
      trainingDaysPerWeek: _trainingDaysPerWeek,
      dailyActivityLevel: effectiveActivity,
      dietPref: _dietPref,
      eatingDisorderRisk: _eatingDisorderRisk,
      goalTimeframeMonths: _goalTimeframeMonths,
      goalExpired: _goalExpired,
    );
    // Evalúa coherencia goal×target×plazo (warnings no bloqueantes).
    final coherenceWarnings = NutritionCoherenceService.evaluate(
      fitnessGoal: _goal,
      weightKg: _weight,
      targetWeightKg: effectiveTarget,
      goalTimeframeMonths: _goalTimeframeMonths,
    );

    final plan = <String, dynamic>{
      'title': 'Plan ${_goalLabel(_goal)}',
      'country_code': _countryCode,
      'total_calories': nutrition.recommendedCalories,
      'maintenance_calories': nutrition.maintenanceCalories,
      'bmr': nutrition.bmr,
      'calorie_adjustment': nutrition.calorieAdjustment,
      'goal_interpretation': nutrition.goalInterpretation,
      'strategy': nutrition.strategy,
      'explanation_text': nutrition.explanationText,
      'protein_grams': nutrition.proteinGrams,
      'carbs_grams': nutrition.carbsGrams,
      'fats_grams': nutrition.fatsGrams,
      'fiber_grams': nutrition.fiberGrams,
      'water_ml': nutrition.waterMl,
      'sodium_max_mg': nutrition.sodiumMaxMg,
      'expired_without_renewal': nutrition.expiredWithoutRenewal,
      'safety_override_applied': nutrition.safetyOverrideApplied,
      'disclaimer': _disclaimerText,
      'week_index': weekIndex,
      'cooking_time': _cookingTime,
    };

    final epoch = _weekEpoch;
    final needsPlan = _weekPlanIndex != weekIndex ||
        _weekPlanFlight.isInFlight((epoch, weekIndex));
    setState(() {
      _plan = plan;
      _coherenceWarnings = coherenceWarnings;
      _loadingPlan = needsPlan;
      _items = needsPlan
          ? []
          : _weekMenu?.itemsForDay(_selectedDayIndex) ?? [];
      _reconcilePlanChecks();
    });
    if (!needsPlan) return;

    // Persist audit snapshot (best-effort; no bloquea el plan).
    unawaited(NutritionGoalsService.instance.logComputation(
      result: nutrition,
      inputs: {
        'gender': _gender,
        'age': _age,
        'weight_kg': _weight,
        'height_cm': _height,
        'target_weight_kg': effectiveTarget,
        'fitness_goal': _goal,
        'goal_timeframe_months': _goalTimeframeMonths,
        'goal_expired': _goalExpired,
        'training_days_declared': _trainingDaysPerWeek,
        'training_days_real': _trainingDaysReal,
        'daily_activity_level': _dailyActivityLevel,
        'daily_activity_effective': effectiveActivity,
        'diet_pref': _dietPref,
        'eating_disorder_risk': _eatingDisorderRisk,
      },
      coherenceWarnings: coherenceWarnings.map((w) => w.code).toList(),
    ));

    // The weekly generator reads the same targets stored for this account.
    final goalsReady = await _persistNutritionGoals(nutrition);
    if (!mounted || request != _planRequest) return;
    if (goalsReady) {
      await _weekPlanFlight.run((epoch, weekIndex), () => _loadWeekPlan(weekIndex, epoch));
    } else {
      _weekPlanError = 'No pudimos sincronizar tus metas nutricionales.';
      _canRetryWeekPlan = true;
    }
    if (!mounted || request != _planRequest) return;
    setState(() {
      _loadingPlan = false;
      _items = _weekMenu?.itemsForDay(_selectedDayIndex) ?? [];
      _reconcilePlanChecks();
    });
  }

  /// Persiste los targets nutricionales en `nutrition_goals` (fuente única que
  /// lee la edge). Devuelve true si los targets cambiaron respecto a lo
  /// almacenado (para invalidar el plan cacheado). Deduplica por firma para no
  /// escribir/leer en cada cambio de día.
  Future<bool> _persistNutritionGoals(NutritionResult n) async {
    final sig = '${n.recommendedCalories}|${n.proteinGrams}|${n.carbsGrams}|'
        '${n.fatsGrams}|${n.fiberGrams}|${n.sodiumMaxMg}|${n.waterMl}|'
        '$_mealsPerDay';
    if (sig == _savedGoalsSig) return true; // ya sincronizado en esta sesión

    try {
      final stored = await NutritionGoalsService.instance.get();
      final storedSig = stored == null
          ? null
          : '${stored['daily_kcal']}|${stored['protein_g']}|'
              '${stored['carbs_g']}|${stored['fat_g']}|${stored['fiber_g']}|'
              '${stored['sodium_max_mg']}|${stored['water_target_ml']}|'
              '${stored['meals_per_day']}';
      if (storedSig == sig) {
        _savedGoalsSig = sig;
        return true; // DB ya tiene los targets correctos
      }

      await NutritionGoalsService.instance.save(
        kcal: n.recommendedCalories,
        protein: n.proteinGrams,
        carbs: n.carbsGrams,
        fat: n.fatsGrams,
        fiber: n.fiberGrams,
        sodiumMaxMg: n.sodiumMaxMg,
        waterTargetMl: n.waterMl,
        mealsPerDay: _mealsPerDay,
      );
      _savedGoalsSig = sig;
      return true;
    } catch (e) {
      debugPrint('persist nutrition_goals error: $e');
      return false;
    }
  }

  NutritionLimits get _nutritionLimits => (
    calories: _totalCalories,
    protein: _targetProtein,
    carbs: _targetCarbs,
    fat: _targetFat,
    fiber: _plan!['fiber_grams'] as int,
    sodium: _plan!['sodium_max_mg'] as int,
    maintenanceFloor: _eatingDisorderRisk,
  );

  Future<void> _loadWeekPlan(int weekIndex, int epoch) async {
    _weekPlanIndex = weekIndex;
    _weekMenu = null;
    _planRevision = null;
    _swapsLoaded = false;
    _weekPlanError = null;
    _suggestChangeGoal = false;
    final limits = _nutritionLimits;
    final userId = _userId;
    final client = Supabase.instance.client;
    const maxChecks = 13;
    for (var check = 0; check < maxChecks; check++) {
      if (!mounted || epoch != _weekEpoch) return;
      Object? data;
      int status;
      try {
        final result = await client.functions.invoke(
          'generate-nutrition-plan',
          body: {'week_index': weekIndex},
        );
        data = result.data;
        status = result.status;
      } on FunctionException catch (error) {
        data = error.details;
        status = error.status;
      } catch (_) {
        status = 0;
      }
      if (!mounted || epoch != _weekEpoch) return;
      final code = data is Map ? data['code'] : null;
      if (code == 'nutrition_plan_in_progress' && check + 1 < maxChecks) {
        await Future<void>.delayed(const Duration(seconds: 5));
        continue;
      }
      final week = readNutritionWeek(status, data);
      if (week == null) {
        _setWeekPlanError(status, data);
        return;
      }

      final menu = NutritionWeekMenu(week);
      final revision = data is Map ? data['plan_revision'] as String? : null;
      var swapsLoaded = false;
      if (revision != null && userId != null) {
        try {
          final rows = await client
              .from('nutrition_plan_swaps')
              .select('day_index, item_index, source_day_index, source_item_index')
              .eq('user_id', userId)
              .eq('week_index', weekIndex)
              .eq('plan_revision', revision)
              .order('updated_at')
              .order('day_index')
              .order('item_index');
          menu.restore(rows.map((row) => (
            day: row['day_index'] as int,
            item: row['item_index'] as int,
            sourceDay: row['source_day_index'] as int,
            sourceItem: row['source_item_index'] as int,
          )), limits);
          swapsLoaded = true;
        } catch (_) {
          debugPrint('Could not load saved nutrition swaps');
        }
      }
      if (!mounted || epoch != _weekEpoch) return;
      _weekMenu = menu;
      _planRevision = revision;
      _swapsLoaded = swapsLoaded;
      return;
    }
  }

  void _setWeekPlanError(int status, Object? data) {
    final code = data is Map ? data['code'] : null;
    _canRetryWeekPlan = code != 'nutrition_review_required' &&
        code != 'nutrition_plan_invalid' &&
        status != 429;
    _suggestChangeGoal = code == 'nutrition_plan_invalid';
    _weekPlanError = switch (code) {
      'nutrition_review_required' =>
        'No podemos generar un plan automático con tus restricciones actuales. Puedes seguir registrando tus comidas.',
      'nutrition_plan_invalid' =>
        'Con tu plazo actual no podemos armar una semana completa dentro de rangos seguros. Prueba un plazo más gradual (6 o 12 meses).',
      'nutrition_context_changed' =>
        'Tus datos cambiaron mientras se preparaba el plan. Reintenta.',
      'nutrition_plan_in_progress' =>
        'Tu plan sigue en preparación. Vuelve a comprobar en unos segundos.',
      _ when status == 429 => 'Alcanzaste el límite de generación de IA.',
      _ when status == 502 =>
        'El servicio de IA no pudo completar este intento. Reintenta en unos segundos.',
      _ when status == 503 =>
        'No pudimos acceder al plan semanal. Reintenta en unos segundos.',
      _ => 'No pudimos preparar tu plan semanal. Intenta más tarde.',
    };
  }

  Future<void> _retryWeekPlan() async {
    if (_loadingPlan || _loadingProfile) return;
    setState(() {
      _weekEpoch++;
      _weekPlanError = null;
      _weekPlanIndex = null;
      _weekMenu = null;
      _planRevision = null;
      _items = [];
    });
    if (_plan == null) {
      setState(() => _loadingProfile = true);
      await _load();
    } else {
      await _generatePlan();
    }
  }

  // Disclaimer reforzado: GymGram entrega estimaciones nutricionales. NO
  // sustituye consulta con nutricionista, médico o profesional habilitado.
  // Macros de marcas comerciales tomadas de etiqueta oficial pública. Macros
  // de platos caseros LATAM son estimaciones basadas en INTA/LATINFOODS.
  static const String _disclaimerText =
      'Estimación nutricional. No reemplaza la asesoría de un nutricionista o '
      'médico. Marcas comerciales: macros de etiqueta oficial. Platos caseros: '
      'aproximación basada en tablas INTA/LATINFOODS.';

  static String _goalLabel(String goal) {
    switch (goal.toUpperCase()) {
      case 'LOSE_WEIGHT':
        return 'pérdida de grasa';
      case 'GAIN_MUSCLE':
        return 'ganancia muscular';
      default:
        return 'mantenimiento';
    }
  }

  Future<void> _swapMeal(int itemIndex) async {
    final menu = _weekMenu;
    final weekIndex = _weekPlanIndex;
    if (_logsLoading || _savingSwap || menu == null || weekIndex == null ||
        _pendingPlanKeys.any((key) => key.item == itemIndex)) {
      return;
    }
    final limits = _nutritionLimits;
    final swap = menu.nextSwap(_selectedDayIndex, itemIndex, limits);
    if (swap == null) {
      _showLogError('No hay alternativas que mantengan tus metas.');
      return;
    }

    final revision = _planRevision;
    final uid = _userId;
    if (revision != null && (!_swapsLoaded || uid == null)) {
      _showLogError('No pudimos cargar tus cambios guardados. Vuelve a abrir Alimentación.');
      return;
    }

    setState(() => _savingSwap = true);
    try {
      if (revision != null) {
        await Supabase.instance.client.from('nutrition_plan_swaps').upsert(
          {
            'user_id': uid,
            'week_index': weekIndex,
            'plan_revision': revision,
            'day_index': swap.day,
            'item_index': swap.item,
            'source_day_index': swap.sourceDay,
            'source_item_index': swap.sourceItem,
            'updated_at': DateTime.now().toUtc().toIso8601String(),
          },
          onConflict: 'user_id,week_index,plan_revision,day_index,item_index',
        );
      }
      if (!mounted || !identical(_weekMenu, menu)) return;
      if (menu.apply(swap, limits)) {
        HapticFeedback.selectionClick();
        setState(() {
          _items = menu.itemsForDay(_selectedDayIndex);
          _reconcilePlanChecks();
        });
      }
    } catch (_) {
      if (mounted) _showLogError('No pudimos guardar el cambio. Intenta otra vez.');
    } finally {
      if (mounted) setState(() => _savingSwap = false);
    }
  }

  /// Número de semana absoluto desde una referencia fija. Cambia cada lunes
  /// a medianoche LOCAL del usuario y sirve como semilla determinista para
  /// rotar el plan semanal. Antes usábamos date.toUtc() y la semana saltaba
  /// al UTC midnight (= 20:00 hora Chile del domingo), generando un plan
  /// "de la próxima semana" un día antes.
  static int _weeksSinceEpoch(DateTime date) {
    // Comparamos día calendario LOCAL contra el lunes 1 enero 2024 local.
    // Construir ambas como UTC desde los componentes locales evita el drift
    // por horarios de verano cuando calculamos .inDays.
    final localDay = DateTime.utc(date.year, date.month, date.day);
    final epoch = DateTime.utc(2024, 1, 1); // lunes 1 enero 2024
    final daysDiff = localDay.difference(epoch).inDays;
    return daysDiff ~/ 7;
  }

  Future<void> _loadDailyLogs(DateTime date, {bool showLoading = true}) async {
    date = DateUtils.dateOnly(date);
    if (!mounted || date != _selectedDate) return;
    final request = ++_logRequest;
    if (showLoading) setState(() => _logsLoading = true);
    try {
      while (mounted && request == _logRequest && date == _selectedDate) {
        final revision = _logRevision;
        final logs = await FoodService.instance.getDailyLog(date);
        if (!mounted || request != _logRequest || date != _selectedDate) return;
        // A write confirmed while this query was running. Discard the old read.
        if (revision != _logRevision) continue;
        setState(() {
          _dailyLogs = logs;
          _logsLoading = false;
          _reconcilePlanChecks();
        });
        return;
      }
    } catch (e) {
      if (mounted && request == _logRequest) {
        setState(() => _logsLoading = false);
      }
    }
  }

  int get _totalCalories => _plan?['total_calories'] as int? ?? 2000;
  int get _targetProtein => _plan?['protein_grams'] as int? ?? 0;
  int get _targetCarbs => _plan?['carbs_grams'] as int? ?? 0;
  int get _targetFat => _plan?['fats_grams'] as int? ?? 0;

  /// Marca como registradas las unidades del plan (alimento o receta) que ya
  /// existen en food_logs del día. Empareja 1-a-1 por tipo + nombre para no
  /// checkear dos unidades con el mismo log.
  void _reconcilePlanChecks() {
    final ids = <_PlanUnit, String>{};
    final consumed = <String>{}; // ids de logs ya emparejados

    void match(int i, int c, String? name, String mealType) {
      if (name == null) return;
      for (final log in _dailyLogs) {
        if (consumed.contains(log.id)) continue;
        if (log.mealType == mealType && log.foodName == name) {
          ids[(item: i, component: c)] = log.id;
          consumed.add(log.id);
          break;
        }
      }
    }

    for (var i = 0; i < _items.length; i++) {
      final item = _items[i];
      final mealType = item['meal_type'] as String?;
      if (mealType == null) continue;
      final comps =
          (item['components'] as List?)?.cast<Map<String, dynamic>>() ??
              const [];
      if (comps.isEmpty) {
        match(i, -1, item['name'] as String?, mealType);
      } else {
        for (var c = 0; c < comps.length; c++) {
          match(i, c, comps[c]['name'] as String?, mealType);
        }
      }
    }
    _registeredLogIds = ids;
  }

  Set<_PlanUnit> get _pendingPlanKeys => {
    for (final (date, key) in _pendingPlanAdds.keys)
      if (date == _selectedDate) key,
    for (final entry in _registeredLogIds.entries)
      if (_pendingLogDeletes.contains(entry.value)) entry.key,
  };

  Future<void> _togglePlanUnit(_PlanUnit key) async {
    if (_logsLoading || _pendingPlanKeys.contains(key)) return;
    final date = _selectedDate;
    final existingId = _registeredLogIds[key];
    if (existingId != null) {
      HapticFeedback.selectionClick();
      await _removeDailyLog(existingId);
      return;
    }

    final item = _items.asMap()[key.item];
    if (item == null) return;
    final components =
        (item['components'] as List?)?.cast<Map<String, dynamic>>();
    final component = components?.asMap()[key.component];
    if (key.component >= 0 && component == null) return;
    final pending = (date, key);
    HapticFeedback.selectionClick();
    setState(() => _pendingPlanAdds[pending] = item['name'] as String?);
    try {
      final service = FoodService.instance;
      final log = component == null
          ? await service.logPlanMeal(item, date: date)
          : await service.logPlanComponent(
              component,
              item['meal_type'] as String? ?? 'snack',
              date: date,
            );
      if (!mounted || date != _selectedDate) return;
      _applyLogChange(removedId: log.id, added: log);
    } catch (e) {
      if (mounted) {
        _showLogError('No pudimos registrar el alimento. Intenta otra vez.');
      }
    } finally {
      if (mounted) setState(() => _pendingPlanAdds.remove(pending));
    }
  }

  Future<void> _removeDailyLog(String logId) async {
    if (_pendingLogDeletes.contains(logId)) return;
    final date = _selectedDate;
    setState(() => _pendingLogDeletes.add(logId));
    try {
      await FoodService.instance.deleteFoodLog(logId);
      if (!mounted || date != _selectedDate) return;
      _applyLogChange(removedId: logId);
    } catch (e) {
      if (mounted) {
        _showLogError('No pudimos quitar el alimento. Intenta otra vez.');
      }
    } finally {
      if (mounted) setState(() => _pendingLogDeletes.remove(logId));
    }
  }

  void _applyLogChange({required String removedId, FoodLog? added}) {
    setState(() {
      _logRevision++;
      _dailyLogs = [
        for (final log in _dailyLogs)
          if (log.id != removedId) log,
        if (added != null) added,
      ]..sort((a, b) => a.createdAt.compareTo(b.createdAt));
      _reconcilePlanChecks();
    });
  }

  void _showLogError(String message) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message), behavior: SnackBarBehavior.floating),
    );
  }

  // Fija el contador exacto al tocar un vaso (permite subir o bajar).
  Future<void> _setWater(int count) async {
    final safe = count < 0 ? 0 : count;
    setState(() => _waterCount = safe);
    await WaterService.instance.setGlasses(safe);
  }

  Future<void> _resetWater() async {
    await WaterService.instance.resetToday();
    if (!mounted) return;
    setState(() => _waterCount = 0);
  }

  String _suggestedMealType() {
    final h = DateTime.now().hour;
    if (h < 10) return 'breakfast';
    if (h < 15) return 'lunch';
    if (h < 18) return 'snack';
    return 'dinner';
  }

  /// Flujo del escáner de comida (Plus/Premium): elegir foto → IA estima
  /// alimentos → el usuario edita porciones y confirma el registro.
  Future<void> _scanFood() async {
    final source = await showModalBottomSheet<ImageSource>(
      context: context,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: const Icon(PhosphorIconsFill.camera,
                  color: Color(0xFF00BFFF)),
              title: const Text('Tomar foto'),
              onTap: () => Navigator.pop(ctx, ImageSource.camera),
            ),
            ListTile(
              leading: const Icon(PhosphorIconsFill.image,
                  color: Color(0xFF00BFFF)),
              title: const Text('Elegir de la galería'),
              onTap: () => Navigator.pop(ctx, ImageSource.gallery),
            ),
          ],
        ),
      ),
    );
    if (source == null) return;

    // maxWidth evita cargar 12MP en memoria; la compresion final la hace
    // ImageCompressor.compressForVision (896/70) dentro del servicio.
    final picked = await ImagePicker().pickImage(
      source: source,
      maxWidth: 1280,
    );
    if (picked == null || !mounted) return;

    // Cinemática full-screen mientras la IA analiza la foto.
    final scanFuture = FoodScanService.instance.scan(File(picked.path));
    final animResult = await Navigator.of(context).push<FoodScanAnimationResult>(
      MaterialPageRoute(
        fullscreenDialog: true,
        builder: (_) => FoodScanAnimationScreen(
          imageFile: File(picked.path),
          scanFuture: scanFuture,
        ),
      ),
    );

    if (!mounted) return;
    final result = animResult?.success;
    final scanError = animResult?.error;

    if (scanError != null) {
      // NSFW o suspensión → diálogo rojo bloqueante. Resto → SnackBar.
      if (scanError.isNsfw || scanError.isSuspended) {
        await showDialog<void>(
          context: context,
          builder: (_) => AlertDialog(
            icon: const Icon(PhosphorIconsFill.warningOctagon,
                color: Color(0xFFE53935), size: 36),
            title: Text(
              scanError.isSuspended
                  ? 'Cuenta suspendida'
                  : 'Solo fotos de comida',
            ),
            content: Text(scanError.message),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context),
                child: const Text('Entendido'),
              ),
            ],
          ),
        );
      } else {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(scanError.message)));
      }
      return;
    }
    if (result == null || result.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(result?.message ?? 'No detectamos comida en la foto.')),
      );
      return;
    }

    final saved = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (_) => _ScanResultsSheet(
        result: result,
        mealType: _suggestedMealType(),
        date: _dateForDayIndex(_selectedDayIndex),
      ),
    );
    if (saved == true) _loadDailyLogs(_selectedDate, showLoading: false);
  }

  @override
  Widget build(BuildContext context) {
    final visibleLogs = [
      for (final log in _dailyLogs)
        if (!_pendingLogDeletes.contains(log.id)) log,
    ];
    final totals = FoodService.totalsForLogs(visibleLogs);
    final checkedKeys = {
      for (final entry in _registeredLogIds.entries)
        if (!_pendingLogDeletes.contains(entry.value)) entry.key,
      for (final MapEntry(key: (date, unit), value: name)
          in _pendingPlanAdds.entries)
        if (date == _selectedDate && _items.asMap()[unit.item]?['name'] == name)
          unit,
    };

    return Scaffold(
      backgroundColor: dashboardBackground,
      bottomNavigationBar: DashboardActionDock(
        child: Row(
          children: [
            Expanded(
              child: FilledButton.icon(
                onPressed: () async {
                  final date = _selectedDate;
                  final result = await Navigator.push<bool>(
                    context,
                    MaterialPageRoute(
                      builder:
                          (_) => FoodSearchScreen(
                            initialMealType: _suggestedMealType(),
                            date: date,
                          ),
                    ),
                  );
                  if (result == true && mounted) {
                    _loadDailyLogs(date, showLoading: false);
                  }
                },
                icon: const Icon(PhosphorIconsRegular.plus, size: 20),
                label: const Text('Agregar alimento'),
                style: dashboardActionStyle(context),
              ),
            ),
            if (_isPaid) ...[
              const SizedBox(width: 10),
              IconButton(
                tooltip: 'Escanear alimento',
                onPressed: _scanFood,
                icon: const Icon(PhosphorIconsRegular.camera),
                style: IconButton.styleFrom(
                  foregroundColor: dashboardBlue,
                  backgroundColor: const Color(0xFFE8F4FA),
                  minimumSize: const Size.square(50),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(15),
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
      body: CustomScrollView(
        slivers: [
          SliverAppBar(
            pinned: true,
            backgroundColor: dashboardBackground,
            foregroundColor: dashboardInk,
            surfaceTintColor: Colors.transparent,
            scrolledUnderElevation: 0,
            title: const Text(
              'Alimentación',
              style: TextStyle(
                fontWeight: FontWeight.w800,
                fontSize: 26,
                letterSpacing: -0.6,
              ),
            ),
            centerTitle: false,
          ),

          // Selector de día
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 14),
              child: DashboardWeek(
                selectedDay: _selectedDayIndex,
                onSelect: _selectDay,
              ),
            ),
          ),

          if (_eatingDisorderRisk)
            SliverToBoxAdapter(child: _buildSafetyInfoBanner()),
          if (_isVegan) SliverToBoxAdapter(child: _buildVeganB12Banner()),
          if (_dailyActivityLevel == null && !_loadingProfile)
            SliverToBoxAdapter(child: _buildNeatMissingBanner()),
          if (_plan?['expired_without_renewal'] == true)
            SliverToBoxAdapter(child: _buildExpiredGoalBanner()),
          for (final w in _coherenceWarnings)
            SliverToBoxAdapter(child: _buildCoherenceBanner(w)),

          // Tarjeta de calorías + macros
          if (_plan != null) SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
              child: DashboardReveal(
                key: ValueKey(_selectedDayIndex),
                child: _CalorieCard(
                  loading: _logsLoading,
                  consumed: totals['kcal']!.round(),
                  target: _totalCalories,
                  consumedProtein: totals['protein']!.round(),
                  consumedCarbs: totals['carbs']!.round(),
                  consumedFat: totals['fat']!.round(),
                  targetProtein: _targetProtein,
                  targetCarbs: _targetCarbs,
                  targetFat: _targetFat,
                ),
              ),
            ),
          ),

          if (_weekMenu?.manualRequired(_selectedDayIndex) == true)
            SliverToBoxAdapter(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
                child: const _ManualDayBanner(),
              ),
            ),

          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
              child: _loadingProfile || _loadingPlan
                  ? const _NutritionPlanUnavailable(
                      message: 'Preparando tu plan semanal…',
                      loading: true,
                    )
                  : _weekPlanError != null
                  ? _NutritionPlanUnavailable(
                      message: _weekPlanError!,
                      onRetry: _canRetryWeekPlan ? _retryWeekPlan : null,
                      onChangeGoal: _suggestChangeGoal ? _promptRenewGoal : null,
                    )
                  : _PlanSection(
                      plan: _plan,
                      items: _items,
                      checkedKeys: checkedKeys,
                      pendingKeys: _pendingPlanKeys,
                      mealOrder: _mealOrder,
                      mealLabel: _mealLabel,
                      mealIcon: _mealIcon,
                      dayIndex: _selectedDayIndex,
                      onToggle: _logsLoading || _savingSwap ? null : _togglePlanUnit,
                      onSwap: _swapMeal,
                    ),
            ),
          ),

          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
              child: _MyLogSection(
                logs: visibleLogs,
                loading: _logsLoading,
                mealLabel: _mealLabel,
                mealIcon: _mealIcon,
                mealOrder: _mealOrder,
                onDelete: _removeDailyLog,
              ),
            ),
          ),

          // Hidratación
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
              child: _WaterSection(
                count: _waterCount,
                targetMl: _plan?['water_ml'] as int?,
                onSetGlasses: _setWater,
                onReset: _resetWater,
              ),
            ),
          ),

          // Disclaimer
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(20, 4, 20, 28),
              child: Text(
                _disclaimerText,
                style: const TextStyle(
                  color: Colors.black45,
                  fontSize: 12,
                  height: 1.35,
                ),
                textAlign: TextAlign.center,
              ),
            ),
          ),
        ],
      ),
    );
  }

  // Warning B12: dieta vegana requiere suplementación obligatoria de B12
  // (NIH DRI / Academy of Nutrition and Dietetics 2016). No es opinión nuestra
  // — es estándar clínico documentado. No bloqueamos, solo informamos.
  Widget _buildVeganB12Banner() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
      child: Container(
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: Colors.orange.shade50,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: Colors.orange.shade200),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(Icons.warning_amber_rounded,
                size: 18, color: Colors.orange.shade800),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                'Dieta vegana detectada. La vitamina B12 no se obtiene de '
                'fuentes 100% vegetales. Se recomienda suplementación '
                '(B12) y supervisión de un nutricionista.',
                style: TextStyle(
                  fontSize: 13,
                  color: Colors.orange.shade900,
                  height: 1.35,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  // Banner: usuario antiguo sin daily_activity_level respondido. Mientras
  // tanto el cálculo usa SEDENTARY (conservador). Al completar, recarga.
  Widget _buildNeatMissingBanner() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
      child: Material(
        color: Colors.orange.shade50,
        borderRadius: BorderRadius.circular(12),
        child: InkWell(
          onTap: _promptDailyActivity,
          borderRadius: BorderRadius.circular(12),
          child: Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: Colors.orange.shade200),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(Icons.warning_amber_rounded,
                    size: 18, color: Colors.orange.shade800),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'Nos falta un dato para ajustar tus calorías',
                        style: TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w700,
                          color: Colors.orange.shade900,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        'Cuéntanos cómo es tu día fuera del gimnasio. Hasta '
                        'entonces usamos un cálculo conservador.',
                        style: TextStyle(
                          fontSize: 12.5,
                          color: Colors.orange.shade900,
                          height: 1.3,
                        ),
                      ),
                    ],
                  ),
                ),
                Icon(Icons.chevron_right, color: Colors.orange.shade700),
              ],
            ),
          ),
        ),
      ),
    );
  }

  // Banner: plazo del objetivo venció y el plan pasó a mantenimiento.
  // Reemplaza el flip silencioso anterior.
  Widget _buildExpiredGoalBanner() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
      child: Material(
        color: Colors.amber.shade50,
        borderRadius: BorderRadius.circular(12),
        child: InkWell(
          onTap: _promptRenewGoal,
          borderRadius: BorderRadius.circular(12),
          child: Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: Colors.amber.shade300),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(Icons.hourglass_bottom,
                    size: 18, color: Colors.amber.shade800),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'El plazo de tu objetivo venció',
                        style: TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w700,
                          color: Colors.amber.shade900,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        'Mientras tanto estás en mantenimiento. Renueva tu '
                        'objetivo para volver a un plan de pérdida, ganancia '
                        'o recomposición.',
                        style: TextStyle(
                          fontSize: 12.5,
                          color: Colors.amber.shade900,
                          height: 1.3,
                        ),
                      ),
                    ],
                  ),
                ),
                Icon(Icons.chevron_right, color: Colors.amber.shade700),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildCoherenceBanner(CoherenceWarning w) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
      child: Container(
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: Colors.yellow.shade50,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: Colors.yellow.shade300),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(Icons.info_outline, size: 18, color: Colors.amber.shade900),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    w.title,
                    style: TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.w700,
                      color: Colors.brown.shade900,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    w.message,
                    style: TextStyle(
                      fontSize: 12.5,
                      color: Colors.brown.shade800,
                      height: 1.3,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _promptRenewGoal() async {
    final selected = await ChangeGoalSheet.show(context, _goal);
    if (!mounted) return;
    if (selected != null) {
      setState(() {
        _loadingProfile = true;
        _planRequest++;
        _weekEpoch++;
        _weekMenu = null;
        _planRevision = null;
        _weekPlanIndex = null;
      });
      await _load();
    }
  }

  Future<void> _promptDailyActivity() async {
    final selected = await showModalBottomSheet<String>(
      context: context,
      backgroundColor: AppColors.settingsSurface,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (_) => const _DailyActivityPickerSheet(),
    );
    if (!mounted || selected == null) return;
    final uid = _userId;
    if (uid == null) return;
    try {
      await Supabase.instance.client
          .from('user_onboarding_data')
          .update({'daily_activity_level': selected})
          .eq('user_id', uid);
    } catch (e) {
      debugPrint('save daily_activity_level error: $e');
      return;
    }
    if (!mounted) return;
    setState(() {
      _dailyActivityLevel = selected;
      _savedGoalsSig = null; // fuerza re-persist de goals
      _planRequest++;
      _weekEpoch++;
      _weekMenu = null;
      _planRevision = null;
      _weekPlanIndex = null;
    });
    await _generatePlan();
  }

  Widget _buildSafetyInfoBanner() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
      child: Container(
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: Colors.blue.shade50,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: Colors.blue.shade100),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(Icons.info_outline, size: 18, color: Colors.blue.shade700),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                'Por tu bienestar ajustamos tu plan con un enfoque seguro (sin '
                'déficits agresivos). Te recomendamos acompañarte de un '
                'profesional de la salud —nutricionista o médico— para una guía '
                'personalizada.',
                style: TextStyle(
                  fontSize: 13,
                  color: Colors.blue.shade700,
                  height: 1.35,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _DailyActivityPickerSheet extends StatefulWidget {
  const _DailyActivityPickerSheet();

  @override
  State<_DailyActivityPickerSheet> createState() =>
      _DailyActivityPickerSheetState();
}

class _DailyActivityPickerSheetState extends State<_DailyActivityPickerSheet> {
  String? _selected;

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      top: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(20, 12, 20, 16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Center(
              child: Container(
                width: 36,
                height: 4,
                decoration: BoxDecoration(
                  color: Colors.white24,
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
            ),
            const SizedBox(height: 16),
            const Text(
              '¿Cómo es tu actividad fuera del gimnasio?',
              style: TextStyle(
                color: Colors.white,
                fontSize: 17,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 4),
            const Text(
              'Nos ayuda a estimar mejor tus calorías.',
              style: TextStyle(color: Colors.white60, fontSize: 13),
            ),
            const SizedBox(height: 14),
            for (final o in OnboardingCatalogs.dailyActivity)
              InkWell(
                onTap: () => setState(() => _selected = o.value),
                borderRadius: BorderRadius.circular(12),
                child: Container(
                  margin: const EdgeInsets.only(bottom: 8),
                  padding:
                      const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
                  decoration: BoxDecoration(
                    color: AppColors.settingsElevated,
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(
                      color: _selected == o.value
                          ? AppColors.primary
                          : Colors.transparent,
                      width: 1.5,
                    ),
                  ),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          o.label,
                          style: const TextStyle(
                              color: Colors.white, fontSize: 14.5),
                        ),
                      ),
                      Icon(
                        _selected == o.value
                            ? Icons.radio_button_checked
                            : Icons.radio_button_unchecked,
                        color: _selected == o.value
                            ? AppColors.primary
                            : Colors.white38,
                        size: 22,
                      ),
                    ],
                  ),
                ),
              ),
            const SizedBox(height: 12),
            SizedBox(
              width: double.infinity,
              height: 50,
              child: ElevatedButton(
                onPressed: _selected == null
                    ? null
                    : () => Navigator.pop(context, _selected),
                style: ElevatedButton.styleFrom(
                  backgroundColor: AppColors.primary,
                  foregroundColor: AppColors.deepBlue,
                  shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(14)),
                ),
                child: const Text(
                  'Guardar',
                  style:
                      TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _CalorieCard extends StatelessWidget {
  const _CalorieCard({
    required this.consumed,
    required this.target,
    required this.consumedProtein,
    required this.consumedCarbs,
    required this.consumedFat,
    required this.targetProtein,
    required this.targetCarbs,
    required this.targetFat,
    required this.loading,
  });

  final int consumed;
  final int target;
  final int consumedProtein;
  final int consumedCarbs;
  final int consumedFat;
  final int targetProtein;
  final int targetCarbs;
  final int targetFat;
  final bool loading;

  @override
  Widget build(BuildContext context) {
    final progress = target > 0 ? (consumed / target).clamp(0.0, 1.0) : 0.0;
    final remaining = target - consumed;
    const secondary = Color(0xFFBFDEEE);
    const track = Color(0xFF355069);
    final accent =
        remaining < 0 && !loading ? const Color(0xFFFFC37C) : dashboardCyan;
    final macros = [
      _MacroBar(
        label: 'Proteína',
        consumed: consumedProtein,
        target: targetProtein,
        color: const Color(0xFF8EC4FF),
        loading: loading,
      ),
      _MacroBar(
        label: 'Carbos',
        consumed: consumedCarbs,
        target: targetCarbs,
        color: const Color(0xFFFFC37C),
        loading: loading,
      ),
      _MacroBar(
        label: 'Grasas',
        consumed: consumedFat,
        target: targetFat,
        color: const Color(0xFF8CE2BC),
        loading: loading,
      ),
    ];
    return Container(
      padding: const EdgeInsets.all(20),
      decoration: dashboardHeroDecoration(),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text(
            'Calorías del día',
            style: TextStyle(
              color: secondary,
              fontSize: 14,
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text.rich(
                      TextSpan(
                        style: const TextStyle(color: Colors.white),
                        children: [
                          TextSpan(
                            text: loading ? '—' : '$consumed',
                            style: const TextStyle(
                              fontSize: 40,
                              height: 1.05,
                              fontWeight: FontWeight.w800,
                              letterSpacing: -1.5,
                            ),
                          ),
                          const TextSpan(
                            text: ' kcal',
                            style: TextStyle(
                              color: secondary,
                              fontSize: 13,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 5),
                    Text(
                      'Meta diaria · $target kcal',
                      style: const TextStyle(color: secondary, fontSize: 13),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      loading
                          ? 'Cargando registro…'
                          : remaining < 0
                          ? '${-remaining} kcal sobre la meta'
                          : remaining == 0
                          ? 'Meta alcanzada'
                          : '$remaining kcal restantes',
                      style: TextStyle(
                        color: accent,
                        fontSize: 13,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 12),
              ExcludeSemantics(
                child: SizedBox.square(
                  dimension: 62,
                  child: Stack(
                    alignment: Alignment.center,
                    fit: StackFit.expand,
                    children: [
                      TweenAnimationBuilder<double>(
                        tween: Tween(begin: 0, end: loading ? 0 : progress),
                        duration: dashboardMotion(context, 320),
                        curve: Curves.easeOutCubic,
                        builder:
                            (context, value, _) => CircularProgressIndicator(
                              value: value,
                              strokeWidth: 5,
                              strokeCap: StrokeCap.round,
                              backgroundColor: track,
                              color: accent,
                            ),
                      ),
                      Icon(PhosphorIconsRegular.flame, color: accent, size: 25),
                    ],
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          const Divider(height: 1, color: track),
          const SizedBox(height: 14),
          LayoutBuilder(
            builder: (context, constraints) {
              if (MediaQuery.textScalerOf(context).scale(13) > 17 ||
                  constraints.maxWidth < 228) {
                return Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  spacing: 10,
                  children: macros,
                );
              }
              return Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: 12,
                children:
                    macros.map((macro) => Expanded(child: macro)).toList(),
              );
            },
          ),
        ],
      ),
    );
  }
}

class _MacroBar extends StatelessWidget {
  const _MacroBar({
    required this.label,
    required this.consumed,
    required this.target,
    required this.color,
    required this.loading,
  });

  final String label;
  final int consumed;
  final int target;
  final Color color;
  final bool loading;

  @override
  Widget build(BuildContext context) {
    final progress =
        target > 0 && !loading ? (consumed / target).clamp(0.0, 1.0) : 0.0;
    final amount = loading ? '—' : '$consumed';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          label,
          style: TextStyle(
            color: color,
            fontSize: 12,
            fontWeight: FontWeight.w700,
          ),
        ),
        const SizedBox(height: 4),
        Text(
          target > 0 ? '$amount / $target g' : '$amount g',
          style: const TextStyle(
            color: Colors.white,
            fontSize: 12,
            fontWeight: FontWeight.w600,
          ),
        ),
        const SizedBox(height: 7),
        DashboardProgress(
          value: progress,
          color: color,
          track: const Color(0xFF355069),
          height: 4,
        ),
      ],
    );
  }
}

// ─── My Log Section ──────────────────────────────────────────────────────────

class _MyLogSection extends StatelessWidget {
  final List<FoodLog> logs;
  final bool loading;
  final Map<String, String> mealLabel;
  final Map<String, IconData> mealIcon;
  final List<String> mealOrder;
  final Future<void> Function(String logId) onDelete;

  const _MyLogSection({
    required this.logs,
    required this.loading,
    required this.mealLabel,
    required this.mealIcon,
    required this.mealOrder,
    required this.onDelete,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: dashboardBorder),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Expanded(
                child: Text(
                  'Mi registro del día',
                  style: TextStyle(
                    fontSize: 17,
                    fontWeight: FontWeight.w800,
                    color: dashboardInk,
                  ),
                ),
              ),
              if (logs.isNotEmpty && !loading)
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 3,
                  ),
                  decoration: BoxDecoration(
                    color: const Color(0xFFE8F4FA),
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Text(
                    '${logs.length} alimento${logs.length == 1 ? '' : 's'}',
                    style: const TextStyle(
                      fontSize: 12,
                      color: dashboardBlue,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
            ],
          ),
          const SizedBox(height: 12),
          if (loading)
            const Center(
              child: Padding(
                padding: EdgeInsets.symmetric(vertical: 20),
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
            )
          else if (logs.isEmpty)
            const _EmptyLog()
          else
            _LogList(
              logs: logs,
              mealLabel: mealLabel,
              mealIcon: mealIcon,
              mealOrder: mealOrder,
              onDelete: onDelete,
            ),
        ],
      ),
    );
  }
}

class _EmptyLog extends StatelessWidget {
  const _EmptyLog();

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(16, 18, 16, 20),
      decoration: BoxDecoration(
        color: dashboardBackground,
        borderRadius: BorderRadius.circular(14),
      ),
      child: Column(
        children: [
          const Icon(
            PhosphorIconsRegular.bowlFood,
            size: 27,
            color: dashboardBlue,
          ),
          const SizedBox(height: 10),
          const Text(
            'Aún no hay alimentos registrados',
            textAlign: TextAlign.center,
            style: TextStyle(
              fontWeight: FontWeight.w600,
              fontSize: 14,
              color: dashboardInk,
            ),
          ),
          const SizedBox(height: 4),
          const Text(
            'Marca un alimento del plan o agrégalo con la búsqueda.',
            style: TextStyle(fontSize: 12, color: dashboardMuted),
            textAlign: TextAlign.center,
          ),
        ],
      ),
    );
  }
}

class _LogList extends StatelessWidget {
  final List<FoodLog> logs;
  final Map<String, String> mealLabel;
  final Map<String, IconData> mealIcon;
  final List<String> mealOrder;
  final Future<void> Function(String) onDelete;

  const _LogList({
    required this.logs,
    required this.mealLabel,
    required this.mealIcon,
    required this.mealOrder,
    required this.onDelete,
  });

  @override
  Widget build(BuildContext context) {
    final grouped = <String, List<FoodLog>>{};
    for (final log in logs) {
      grouped.putIfAbsent(log.mealType, () => []).add(log);
    }

    final orderedTypes = [
      ...mealOrder.where(grouped.containsKey),
      ...grouped.keys.where((k) => !mealOrder.contains(k)),
    ];

    return Column(
      children: orderedTypes.map((type) {
        final group = grouped[type]!;
        final label = mealLabel[type] ?? type;
        final icon = mealIcon[type] ?? PhosphorIconsRegular.bowlFood;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Row(
                children: [
                  Icon(icon, size: 16, color: Colors.black45),
                  const SizedBox(width: 6),
                  Text(
                    label,
                    style: const TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: Colors.black54,
                    ),
                  ),
                ],
              ),
            ),
            ...group.map((log) => _LogItem(log: log, onDelete: onDelete)),
          ],
        );
      }).toList(),
    );
  }
}

class _LogItem extends StatelessWidget {
  final FoodLog log;
  final Future<void> Function(String) onDelete;

  const _LogItem({required this.log, required this.onDelete});

  @override
  Widget build(BuildContext context) {
    return Dismissible(
      key: ValueKey(log.id),
      direction: DismissDirection.endToStart,
      background: Container(
        alignment: Alignment.centerRight,
        padding: const EdgeInsets.only(right: 16),
        margin: const EdgeInsets.only(bottom: 8),
        decoration: BoxDecoration(
          color: const Color(0xFFAA3F48),
          borderRadius: BorderRadius.circular(12),
        ),
        child: const Icon(PhosphorIconsRegular.trash, color: Colors.white, size: 22),
      ),
      confirmDismiss: (_) async {
        await onDelete(log.id);
        return false;
      },
      child: Container(
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: dashboardBackground,
          borderRadius: BorderRadius.circular(14),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            FoodIcon(foodName: log.foodName, size: 40, subtle: true),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    log.foodName,
                    style: const TextStyle(
                      fontWeight: FontWeight.w700,
                      fontSize: 14,
                      color: dashboardInk,
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    log.portionLabel,
                    style: const TextStyle(fontSize: 12, color: dashboardMuted),
                  ),
                  if (log.proteinTotal != null ||
                      log.carbsTotal != null ||
                      log.fatTotal != null) ...[
                    const SizedBox(height: 5),
                    Wrap(
                      spacing: 4,
                      runSpacing: 4,
                      children: [
                        if (log.proteinTotal != null)
                          _MiniChip(
                            label: 'P ${log.proteinTotal!.toStringAsFixed(0)} g',
                            color: const Color(0xFF285DA4),
                          ),
                        if (log.carbsTotal != null)
                          _MiniChip(
                            label: 'C ${log.carbsTotal!.toStringAsFixed(0)} g',
                            color: const Color(0xFF8C4E09),
                          ),
                        if (log.fatTotal != null)
                          _MiniChip(
                            label: 'G ${log.fatTotal!.toStringAsFixed(0)} g',
                            color: const Color(0xFF236D48),
                          ),
                      ],
                    ),
                  ],
                ],
              ),
            ),
            if (log.kcalTotal != null) ...[
              const SizedBox(width: 8),
              Text(
                '${log.kcalTotal!.toStringAsFixed(0)} kcal',
                style: const TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w800,
                  color: dashboardInk,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _MiniChip extends StatelessWidget {
  final String label;
  final Color color;
  const _MiniChip({required this.label, required this.color});

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(5),
      ),
      child: Text(
        label,
        style: TextStyle(fontSize: 10, color: color, fontWeight: FontWeight.w600),
      ),
    );
  }
}

// ─── Plan Section ────────────────────────────────────────────────────────────

class _ManualDayBanner extends StatelessWidget {
  const _ManualDayBanner();

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: const Color(0xFFFFF4E5),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: const Color(0xFFF59E0B)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Icon(Icons.warning_amber_rounded,
              color: Color(0xFFB45309), size: 22),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: const [
                Text(
                  'Elige manualmente este día',
                  style: TextStyle(
                    fontWeight: FontWeight.w800,
                    color: Color(0xFF7C2D12),
                  ),
                ),
                SizedBox(height: 4),
                Text(
                  'No encontramos una combinación que cumpla los límites seguros '
                  'para hoy. Regístrate las comidas manualmente abajo.',
                  style: TextStyle(color: Color(0xFF7C2D12), height: 1.35),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _NutritionPlanUnavailable extends StatelessWidget {
  const _NutritionPlanUnavailable({
    required this.message,
    this.onRetry,
    this.onChangeGoal,
    this.loading = false,
  });

  final String message;
  final VoidCallback? onRetry;
  final VoidCallback? onChangeGoal;
  final bool loading;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: dashboardBorder),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text('Plan sugerido',
              style: TextStyle(fontWeight: FontWeight.w800, color: dashboardInk)),
          const SizedBox(height: 6),
          Text(message, style: const TextStyle(color: dashboardMuted)),
          if (loading) ...[
            const SizedBox(height: 12),
            const LinearProgressIndicator(color: dashboardBlue),
          ],
          if (onChangeGoal != null)
            TextButton(
              onPressed: onChangeGoal,
              child: const Text('Cambiar objetivo / plazo'),
            ),
          if (onRetry != null)
            TextButton(onPressed: onRetry, child: const Text('Reintentar')),
        ],
      ),
    );
  }
}

class _PlanSection extends StatelessWidget {
  final Map<String, dynamic>? plan;
  final List<Map<String, dynamic>> items;
  final Set<_PlanUnit> checkedKeys;
  final Set<_PlanUnit> pendingKeys;
  final List<String> mealOrder;
  final Map<String, String> mealLabel;
  final Map<String, IconData> mealIcon;
  final int dayIndex;
  final void Function(_PlanUnit)? onToggle;
  final void Function(int) onSwap;

  const _PlanSection({
    required this.plan,
    required this.items,
    required this.checkedKeys,
    required this.pendingKeys,
    required this.mealOrder,
    required this.mealLabel,
    required this.mealIcon,
    required this.dayIndex,
    required this.onToggle,
    required this.onSwap,
  });

  @override
  Widget build(BuildContext context) {
    if (plan == null) return const SizedBox.shrink();

    final groups = <String, List<MapEntry<int, Map<String, dynamic>>>>{};
    for (final entry in items.asMap().entries) {
      final type = entry.value['meal_type'] as String? ?? 'snack';
      groups.putIfAbsent(type, () => []).add(entry);
    }
    final orderedTypes = [
      ...mealOrder.where(groups.containsKey),
      ...groups.keys.where((type) => !mealOrder.contains(type)),
    ];

    return Container(
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: dashboardBorder),
      ),
      child: Theme(
        data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
        child: ExpansionTile(
          initiallyExpanded: true,
          tilePadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 3),
          expansionAnimationStyle: AnimationStyle(
            duration: dashboardMotion(context, 220),
            curve: Curves.easeOutCubic,
          ),
          leading: const _MealIcon(
            icon: PhosphorIconsRegular.listChecks,
          ),
          title: const Text(
            'Tu plan de comidas',
            style: TextStyle(
              fontWeight: FontWeight.w800,
              fontSize: 16,
              color: dashboardInk,
            ),
          ),
          subtitle: const Text(
            'Marca lo que comiste',
            style: TextStyle(fontSize: 12, color: dashboardMuted),
          ),
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 2, 12, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  for (final type in orderedTypes)
                    DashboardReveal(
                      key: ValueKey((dayIndex, type)),
                      child: _MealSection(
                        title: mealLabel[type] ?? type,
                        icon: mealIcon[type] ?? PhosphorIconsRegular.bowlFood,
                        items: groups[type]!,
                        checkedKeys: checkedKeys,
                        pendingKeys: pendingKeys,
                        onToggle: onToggle,
                        onSwap: onSwap,
                      ),
                    ),
                  _NutritionSummaryCard(plan: plan!),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _MealIcon extends StatelessWidget {
  const _MealIcon({required this.icon});

  final IconData icon;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 34,
      height: 34,
      decoration: BoxDecoration(
        color: const Color(0xFFE8EFF4),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Icon(icon, size: 18, color: dashboardBlue),
    );
  }
}

// ─── Water Section ───────────────────────────────────────────────────────────

class _WaterSection extends StatelessWidget {
  final int count;
  // Meta diaria de hidratación en ML calculada por NutritionCalculator
  // (ACSM 35 ml/kg + 500 ml por sesión de entreno repartida en la semana).
  // Convertido a vasos asumiendo 250 ml por vaso, mínimo 6, máximo 14.
  final int? targetMl;
  final ValueChanged<int> onSetGlasses;
  final VoidCallback onReset;

  static const Color _blue = dashboardBlue;

  const _WaterSection({
    required this.count,
    required this.targetMl,
    required this.onSetGlasses,
    required this.onReset,
  });

  int get _targetGlasses {
    final ml = targetMl ?? 2000;
    return (ml / 250).round().clamp(6, 14);
  }

  @override
  Widget build(BuildContext context) {
    final target = _targetGlasses;
    final done = count.clamp(0, target);
    final progress = target == 0 ? 0.0 : done / target;
    final ml = done * 250;

    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: dashboardBorder),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Row(
            children: [
              Icon(PhosphorIconsRegular.drop, color: _blue, size: 20),
              SizedBox(width: 8),
              Expanded(
                child: Text(
                  'Hidratación de hoy',
                  style: TextStyle(
                    fontSize: 17,
                    fontWeight: FontWeight.w800,
                    color: dashboardInk,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Text(
            '$done de $target vasos · $ml ml',
            style: const TextStyle(
              fontSize: 13,
              color: dashboardMuted,
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 10),
          DashboardProgress(
            value: progress,
            color: _blue,
            track: const Color(0xFFE8F4FA),
          ),
          const SizedBox(height: 16),
          // Vasos en Wrap: si no caben en la fila, bajan a la siguiente.
          Wrap(
            runSpacing: 6,
            alignment: WrapAlignment.center,
            children: List.generate(target, (i) {
              final filled = i < done;
              final nextCount = i + 1 == done ? i : i + 1;
              return IconButton(
                tooltip: 'Registrar $nextCount vasos',
                isSelected: filled,
                onPressed: () {
                  HapticFeedback.lightImpact();
                  onSetGlasses(nextCount);
                },
                style: IconButton.styleFrom(padding: const EdgeInsets.all(4)),
                icon: _WaterGlass(filled: filled),
              );
            }),
          ),
          const SizedBox(height: 14),
          Center(
            child: TextButton.icon(
              onPressed: () {
                HapticFeedback.selectionClick();
                onReset();
              },
              icon: const Icon(
                PhosphorIconsRegular.arrowCounterClockwise,
                size: 14,
                color: Colors.black38,
              ),
              style: TextButton.styleFrom(
                minimumSize: const Size(88, 40),
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 8,
                ),
                foregroundColor: Colors.black38,
              ),
              label: const Text(
                'Reiniciar contador',
                style: TextStyle(fontSize: 12),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Un vaso individual que se llena con una ola animada al marcarse.
class _WaterGlass extends StatelessWidget {
  final bool filled;
  const _WaterGlass({required this.filled});

  @override
  Widget build(BuildContext context) {
    return TweenAnimationBuilder<double>(
      tween: Tween(begin: 0, end: filled ? 1 : 0),
      duration: dashboardMotion(context, 360),
      curve: Curves.easeOutCubic,
      builder:
          (context, fill, _) => CustomPaint(
            size: const Size(30, 44),
            painter: _GlassPainter(fill: fill),
          ),
    );
  }
}

class _GlassPainter extends CustomPainter {
  final double fill; // 0..1 nivel de agua
  const _GlassPainter({required this.fill});

  static const Color _blue = Color(0xFF00BFFF);

  @override
  void paint(Canvas canvas, Size size) {
    final w = size.width, h = size.height;
    // Copa ligeramente cónica: más ancha arriba que abajo.
    const topInset = 1.0;
    final botInset = w * 0.16;
    final glass = Path()
      ..moveTo(topInset, 2)
      ..lineTo(w - topInset, 2)
      ..lineTo(w - botInset, h - 2)
      ..lineTo(botInset, h - 2)
      ..close();

    // Fondo del vaso.
    canvas.drawPath(
      glass,
      Paint()..color = const Color(0xFFF3FAFE),
    );

    // Agua recortada al interior del vaso.
    if (fill > 0.01) {
      canvas.save();
      canvas.clipPath(glass);
      final level = (h - 2) - fill * (h - 4);
      final amp = 1.6; // amplitud de la ola
      final wave = Path()..moveTo(0, level);
      for (double x = 0; x <= w; x += 1) {
        final y = level + amp * sin((x / w * 2 * pi) + fill * 6);
        wave.lineTo(x, y);
      }
      wave
        ..lineTo(w, h)
        ..lineTo(0, h)
        ..close();
      canvas.drawPath(
        wave,
        Paint()..color = _blue.withValues(alpha: 0.85),
      );
      // Brillo superior del agua.
      canvas.drawPath(
        wave,
        Paint()
          ..color = Colors.white.withValues(alpha: 0.18)
          ..blendMode = BlendMode.softLight,
      );
      canvas.restore();
    }

    // Contorno del vaso.
    canvas.drawPath(
      glass,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.5
        ..color = fill > 0.01 ? _blue : const Color(0xFFD7E6EE),
    );
  }

  @override
  bool shouldRepaint(covariant _GlassPainter old) => old.fill != fill;
}

// ─── Nutrition Summary Card (plan IA) ────────────────────────────────────────

class _NutritionSummaryCard extends StatelessWidget {
  final Map<String, dynamic> plan;
  const _NutritionSummaryCard({required this.plan});

  @override
  Widget build(BuildContext context) {
    final explanation = plan['explanation_text'] as String? ?? '';
    final maintenance = plan['maintenance_calories'] as int? ?? 0;
    final recommended = plan['total_calories'] as int? ?? 0;
    final protein = plan['protein_grams'] as int? ?? 0;
    final carbs = plan['carbs_grams'] as int? ?? 0;
    final fats = plan['fats_grams'] as int? ?? 0;
    final interpretation = plan['goal_interpretation'] as String? ?? '';

    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: AppColors.primary.withValues(alpha: 0.07),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: AppColors.primary.withValues(alpha: 0.2)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (interpretation.isNotEmpty) ...[
            Text(
              interpretation,
              style: TextStyle(
                fontWeight: FontWeight.bold,
                fontSize: 13,
                color: AppColors.primary,
              ),
            ),
            const SizedBox(height: 6),
          ],
          if (explanation.isNotEmpty) ...[
            Text(
              explanation,
              style: const TextStyle(
                  fontSize: 12, color: Colors.black87, height: 1.4),
            ),
            const SizedBox(height: 10),
          ],
          Row(
            children: [
              _CalStat(
                label: 'Mantenimiento',
                value: '$maintenance kcal',
                icon: PhosphorIconsRegular.scales,
              ),
              const SizedBox(width: 12),
              _CalStat(
                label: 'Objetivo',
                value: '$recommended kcal',
                icon: PhosphorIconsRegular.flag,
                highlight: true,
              ),
            ],
          ),
          if (maintenance > 0 && recommended > 0 && recommended != maintenance) ...[
            const SizedBox(height: 8),
            Builder(builder: (_) {
              final delta = recommended - maintenance;
              final pct = (delta.abs() / maintenance * 100).round();
              final isDeficit = delta < 0;
              final sign = isDeficit ? '-' : '+';
              return Text(
                '${isDeficit ? "Déficit" : "Superávit"} de $sign${delta.abs()} kcal ($pct% del mantenimiento). '
                'Incluye tu entrenamiento, por eso el objetivo puede verse más alto que una recomendación genérica.',
                style: const TextStyle(
                  fontSize: 11,
                  color: Colors.black54,
                  height: 1.35,
                ),
              );
            }),
          ],
          const SizedBox(height: 10),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceAround,
            children: [
              _MacroChipPlan(
                  label: 'Proteína', grams: protein, color: const Color(0xFF5B8DEF)),
              _MacroChipPlan(
                  label: 'Carbos', grams: carbs, color: const Color(0xFFF5A623)),
              _MacroChipPlan(
                  label: 'Grasas', grams: fats, color: const Color(0xFF7ED321)),
            ],
          ),
        ],
      ),
    );
  }
}

class _CalStat extends StatelessWidget {
  final String label;
  final String value;
  final IconData icon;
  final bool highlight;
  const _CalStat({
    required this.label,
    required this.value,
    required this.icon,
    this.highlight = false,
  });

  @override
  Widget build(BuildContext context) {
    return Expanded(
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 10),
        decoration: BoxDecoration(
          color: highlight
              ? AppColors.primary.withValues(alpha: 0.12)
              : Colors.grey.shade100,
          borderRadius: BorderRadius.circular(10),
        ),
        child: Row(
          children: [
            Icon(icon,
                size: 16,
                color: highlight ? AppColors.primary : Colors.black54),
            const SizedBox(width: 6),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(label,
                      style:
                          const TextStyle(fontSize: 10, color: Colors.black54)),
                  Text(
                    value,
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.bold,
                      color: highlight ? AppColors.primary : Colors.black87,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _MacroChipPlan extends StatelessWidget {
  final String label;
  final int grams;
  final Color color;
  const _MacroChipPlan(
      {required this.label, required this.grams, required this.color});

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        Text(
          '${grams}g',
          style:
              TextStyle(fontWeight: FontWeight.bold, fontSize: 15, color: color),
        ),
        Text(label, style: const TextStyle(fontSize: 11, color: Colors.black54)),
      ],
    );
  }
}

// ─── Meal Section (plan IA items) ────────────────────────────────────────────

class _MealSection extends StatelessWidget {
  const _MealSection({
    required this.title,
    required this.icon,
    required this.items,
    required this.checkedKeys,
    required this.pendingKeys,
    required this.onToggle,
    required this.onSwap,
  });

  final String title;
  final IconData icon;
  final List<MapEntry<int, Map<String, dynamic>>> items;
  final Set<_PlanUnit> checkedKeys;
  final Set<_PlanUnit> pendingKeys;
  final void Function(_PlanUnit)? onToggle;
  final void Function(int) onSwap;

  @override
  Widget build(BuildContext context) {
    final rows = <Widget>[];
    var total = 0;
    var registered = 0;

    void addFood({
      required _PlanUnit key,
      required Map<String, dynamic> food,
      required String detail,
      required bool canRegister,
      VoidCallback? change,
    }) {
      final calories = (food['calories'] as num?)?.round() ?? 0;
      final checked = checkedKeys.contains(key);
      total++;
      if (checked) registered++;
      rows.add(
        Padding(
          key: ValueKey(key),
          padding: const EdgeInsets.only(top: 6),
          child: NutritionFoodTile(
            name: food['name'] as String? ?? 'Comida',
            detail: detail,
            calories: calories,
            registered: checked,
            pending: pendingKeys.contains(key),
            onToggle: onToggle != null && (canRegister || calories > 0 || checked)
                ? () => onToggle!(key)
                : null,
            onSwap: change,
          ),
        ),
      );
    }

    for (final entry in items) {
      final index = entry.key;
      final item = entry.value;
      final isSupplement = item['is_supplement'] == true;
      final components =
          (item['components'] as List?)?.cast<Map<String, dynamic>>() ?? const [];

      if (components.isEmpty) {
        final grams = (item['porcion_g'] as num?)?.round() ?? 0;
        final ingredients =
            (item['ingredients'] as List?)?.cast<String>() ?? const [];
        addFood(
          key: (item: index, component: -1),
          food: item,
          canRegister: grams > 0,
          detail: [
            if (grams > 0) '$grams g',
            ...ingredients,
          ].join(' · '),
          change: isSupplement ? null : () => onSwap(index),
        );
        continue;
      }

      rows.add(
        Padding(
          padding: const EdgeInsets.only(top: 6, left: 2),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  isSupplement
                      ? 'Para completar tus macros'
                      : item['name'] as String? ?? '',
                  style: const TextStyle(
                    color: dashboardMuted,
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              if (!isSupplement)
                TextButton(
                  onPressed: pendingKeys.any((key) => key.item == index)
                      ? null
                      : () => onSwap(index),
                  child: const Text('Cambiar'),
                ),
            ],
          ),
        ),
      );
      for (final component in components.asMap().entries) {
        final food = component.value;
        final units = food['units'] as int? ?? 1;
        final grams = (food['grams'] as num?)?.round() ?? 0;
        addFood(
          key: (item: index, component: component.key),
          food: food,
          canRegister: true,
          detail: [
            if (units > 1) '× $units',
            if (grams > 0) '$grams g',
          ].join(' · '),
        );
      }
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              _MealIcon(icon: icon),
              const SizedBox(width: 9),
              Expanded(
                child: Text(
                  title,
                  style: const TextStyle(
                    color: dashboardInk,
                    fontWeight: FontWeight.w800,
                    fontSize: 15,
                  ),
                ),
              ),
              Text(
                '$registered de $total',
                semanticsLabel: '$registered de $total registrados',
                style: const TextStyle(
                  color: dashboardMuted,
                  fontSize: 12,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
          ),
          ...rows,
        ],
      ),
    );
  }
}

// ─── Hoja de resultados del escáner de comida ────────────────────────────────

class _ScanResultsSheet extends StatefulWidget {
  final ScanResult result;
  final String mealType;
  final DateTime date;

  const _ScanResultsSheet({
    required this.result,
    required this.mealType,
    required this.date,
  });

  @override
  State<_ScanResultsSheet> createState() => _ScanResultsSheetState();
}

class _ScanResultsSheetState extends State<_ScanResultsSheet> {
  late List<ScannedFood> _items;
  late List<double> _grams;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    _items = List.of(widget.result.items);
    _grams = _items.map((e) => e.grams).toList();
  }

  double get _totalKcal {
    var t = 0.0;
    for (var i = 0; i < _items.length; i++) {
      final f = _items[i].grams > 0 ? _grams[i] / _items[i].grams : 1.0;
      t += _items[i].kcal * f;
    }
    return t;
  }

  Future<void> _confirm() async {
    if (_items.isEmpty || _saving) return;
    setState(() => _saving = true);
    try {
      for (var i = 0; i < _items.length; i++) {
        await FoodService.instance.logPlanComponent(
          _items[i].toLogComponent(_grams[i]),
          widget.mealType,
          date: widget.date,
        );
      }
      if (mounted) Navigator.pop(context, true);
    } catch (e) {
      if (mounted) {
        setState(() => _saving = false);
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('No se pudo registrar. Intenta de nuevo.')),
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final warnings = widget.result.allergyWarnings;
    return Padding(
      padding: EdgeInsets.only(
        bottom: MediaQuery.of(context).viewInsets.bottom,
      ),
      child: DraggableScrollableSheet(
        initialChildSize: 0.7,
        minChildSize: 0.4,
        maxChildSize: 0.95,
        expand: false,
        builder: (context, scrollController) => Column(
          children: [
            const SizedBox(height: 12),
            Container(
              width: 40,
              height: 4,
              decoration: BoxDecoration(
                color: Colors.black12,
                borderRadius: BorderRadius.circular(2),
              ),
            ),
            const Padding(
              padding: EdgeInsets.fromLTRB(20, 16, 20, 4),
              child: Row(
                children: [
                  Icon(PhosphorIconsFill.sparkle, color: Color(0xFF00BFFF)),
                  SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      'Alimentos detectados',
                      style: TextStyle(
                        fontSize: 18,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const Padding(
              padding: EdgeInsets.fromLTRB(20, 0, 20, 8),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(
                  'Valores estimados por IA. Ajusta la porción antes de guardar.',
                  style: TextStyle(fontSize: 12, color: Colors.black54),
                ),
              ),
            ),
            if (warnings.isNotEmpty)
              Container(
                margin: const EdgeInsets.fromLTRB(20, 4, 20, 4),
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: const Color(0xFFFFF3E0),
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Row(
                  children: [
                    const Icon(PhosphorIconsFill.warning,
                        color: Color(0xFFE67E22), size: 20),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'Ojo: ${warnings.join(", ")} podría chocar con tus alergias.',
                        style: const TextStyle(
                            fontSize: 12, color: Color(0xFFB35900)),
                      ),
                    ),
                  ],
                ),
              ),
            Expanded(
              child: ListView.separated(
                controller: scrollController,
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 8),
                itemCount: _items.length,
                separatorBuilder: (_, __) => const Divider(height: 16),
                itemBuilder: (context, i) => _itemTile(i),
              ),
            ),
            SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 16),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        'Total: ${_totalKcal.round()} kcal',
                        style: const TextStyle(
                          fontSize: 16,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                    ElevatedButton(
                      onPressed: _items.isEmpty || _saving ? null : _confirm,
                      style: ElevatedButton.styleFrom(
                        backgroundColor: const Color(0xFF00BFFF),
                        foregroundColor: Colors.white,
                        padding: const EdgeInsets.symmetric(
                            horizontal: 24, vertical: 12),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(12),
                        ),
                      ),
                      child: _saving
                          ? const SizedBox(
                              width: 18,
                              height: 18,
                              child: CircularProgressIndicator(
                                strokeWidth: 2,
                                color: Colors.white,
                              ),
                            )
                          : Text('Registrar (${_items.length})'),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _itemTile(int i) {
    final item = _items[i];
    final f = item.grams > 0 ? _grams[i] / item.grams : 1.0;
    final kcal = (item.kcal * f).round();
    return Row(
      children: [
        FoodIcon(foodName: item.name, size: 38, subtle: true),
        const SizedBox(width: 10),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                item.name,
                style: const TextStyle(
                    fontSize: 15, fontWeight: FontWeight.w600),
              ),
              const SizedBox(height: 2),
              Text(
                '$kcal kcal',
                style: const TextStyle(fontSize: 12, color: Colors.black54),
              ),
            ],
          ),
        ),
        SizedBox(
          width: 72,
          child: TextFormField(
            initialValue: _grams[i].round().toString(),
            textAlign: TextAlign.center,
            keyboardType: TextInputType.number,
            decoration: const InputDecoration(
              isDense: true,
              suffixText: 'g',
              contentPadding: EdgeInsets.symmetric(vertical: 8, horizontal: 8),
              border: OutlineInputBorder(),
            ),
            onChanged: (v) {
              final g = double.tryParse(v) ?? 0;
              setState(() => _grams[i] = g > 0 ? g : 0);
            },
          ),
        ),
        IconButton(
          icon: const Icon(PhosphorIconsRegular.x, size: 18),
          color: Colors.black38,
          onPressed: () => setState(() {
            _items.removeAt(i);
            _grams.removeAt(i);
          }),
        ),
      ],
    );
  }
}
