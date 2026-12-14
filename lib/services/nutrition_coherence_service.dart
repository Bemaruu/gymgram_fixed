/// Reglas de coherencia entre objetivo, peso objetivo y plazo. NO bloquea
/// la generación del plan; emite warnings para que la UI muestre banners
/// explicativos. Las reglas de seguridad duras (eating_disorder_risk, IMC<18,
/// amenorrea) viven aparte en el pipeline validado con nutricionista.
library;

class CoherenceWarning {
  final String code;
  final String title;
  final String message;
  const CoherenceWarning({
    required this.code,
    required this.title,
    required this.message,
  });
}

class NutritionCoherenceService {
  NutritionCoherenceService._();

  /// Analiza inconsistencias razonables entre lo que el usuario dijo querer
  /// y lo que su data sugiere. Entradas asumidas válidas (no null).
  static List<CoherenceWarning> evaluate({
    required String fitnessGoal,
    required double weightKg,
    required double targetWeightKg,
    required int? goalTimeframeMonths,
  }) {
    final warnings = <CoherenceWarning>[];
    final goal = fitnessGoal.toUpperCase();
    final diff = targetWeightKg - weightKg; // negativo = bajar

    // 1) GAIN_MUSCLE pero quiere bajar >2 kg: contradicción.
    if (goal == 'GAIN_MUSCLE' && diff < -2.0) {
      warnings.add(const CoherenceWarning(
        code: 'gain_muscle_but_target_lower',
        title: 'Tu meta y tu peso objetivo no coinciden',
        message:
            'Elegiste ganar masa muscular, pero tu peso objetivo es menor '
            'que tu peso actual. Si buscas perder grasa y mantener músculo, '
            '"Recomposición corporal" es más coherente.',
      ));
    }

    // 2) LOSE_WEIGHT pero target mayor: contradicción.
    if (goal == 'LOSE_WEIGHT' && diff > 2.0) {
      warnings.add(const CoherenceWarning(
        code: 'lose_weight_but_target_higher',
        title: 'Tu meta y tu peso objetivo no coinciden',
        message:
            'Elegiste perder grasa, pero tu peso objetivo es mayor que tu '
            'peso actual. Revisa tu objetivo o tu peso objetivo.',
      ));
    }

    // 3) MAINTAIN con diferencia significativa: no es realmente mantener.
    if (goal == 'MAINTAIN' && diff.abs() > 5.0) {
      warnings.add(CoherenceWarning(
        code: 'maintain_but_large_target_gap',
        title: 'Tu peso objetivo está lejos del actual',
        message:
            'Elegiste mantenerte, pero hay ${diff.abs().toStringAsFixed(1)} '
            'kg de diferencia con tu peso objetivo. Puede ser más útil '
            'elegir "Perder grasa" o "Ganar músculo".',
      ));
    }

    // 4) Ritmo de pérdida mayor a 1% de peso corporal por semana.
    //    Guideline ACSM 2009: 0.5–1 %/sem para pérdida segura.
    if (goalTimeframeMonths != null && diff < 0 && weightKg > 0) {
      final weeks = goalTimeframeMonths * 4.345;
      final weeklyPct = (diff.abs() / weightKg) / weeks * 100.0;
      if (weeklyPct > 1.0) {
        warnings.add(CoherenceWarning(
          code: 'unsafe_weight_loss_pace',
          title: 'El ritmo que elegiste es más rápido de lo recomendado',
          message:
              'Perder ${diff.abs().toStringAsFixed(1)} kg en '
              '$goalTimeframeMonths meses implica más de 1 % de tu peso por '
              'semana. El estándar seguro (ACSM) es 0,5–1 %. Considera un '
              'plazo más largo o una meta menos exigente.',
        ));
      }
    }

    // 5) Ritmo de ganancia magra mayor a 0.5 kg/semana.
    //    Guideline Aragon & Schoenfeld 2013: 0.25–0.5 %/sem en principiantes.
    if (goalTimeframeMonths != null && diff > 0 && weightKg > 0) {
      final weeks = goalTimeframeMonths * 4.345;
      final weeklyPct = (diff.abs() / weightKg) / weeks * 100.0;
      if (weeklyPct > 0.5) {
        warnings.add(CoherenceWarning(
          code: 'unsafe_muscle_gain_pace',
          title: 'El ritmo de ganancia es muy acelerado',
          message:
              'Ganar ${diff.abs().toStringAsFixed(1)} kg en '
              '$goalTimeframeMonths meses supera lo que la literatura define '
              'como ganancia magra limpia. Un plazo más largo reduce la '
              'ganancia de grasa.',
        ));
      }
    }

    return warnings;
  }
}
