import 'package:flutter_test/flutter_test.dart';
import 'package:gymgram_beta/services/nutrition_coherence_service.dart';

void main() {
  group('NutritionCoherenceService', () {
    test('GAIN_MUSCLE con target inferior emite warning', () {
      final w = NutritionCoherenceService.evaluate(
        fitnessGoal: 'GAIN_MUSCLE',
        weightKg: 72,
        targetWeightKg: 65,
        goalTimeframeMonths: 6,
      );
      expect(w.map((e) => e.code), contains('gain_muscle_but_target_lower'));
    });

    test('LOSE_WEIGHT con target superior emite warning', () {
      final w = NutritionCoherenceService.evaluate(
        fitnessGoal: 'LOSE_WEIGHT',
        weightKg: 70,
        targetWeightKg: 80,
        goalTimeframeMonths: 6,
      );
      expect(w.map((e) => e.code), contains('lose_weight_but_target_higher'));
    });

    test('MAINTAIN con gap >5kg emite warning', () {
      final w = NutritionCoherenceService.evaluate(
        fitnessGoal: 'MAINTAIN',
        weightKg: 70,
        targetWeightKg: 60,
        goalTimeframeMonths: null,
      );
      expect(w.map((e) => e.code),
          contains('maintain_but_large_target_gap'));
    });

    test('Ritmo >1%/sem emite warning de pérdida insegura', () {
      // 10 kg en 2 meses = 5 kg/mes = 1.15 kg/sem sobre 70 kg → 1.64%/sem
      final w = NutritionCoherenceService.evaluate(
        fitnessGoal: 'LOSE_WEIGHT',
        weightKg: 70,
        targetWeightKg: 60,
        goalTimeframeMonths: 2,
      );
      expect(w.map((e) => e.code), contains('unsafe_weight_loss_pace'));
    });

    test('Ritmo normal (0.5-1%/sem) no emite warning de pérdida', () {
      // 3 kg en 3 meses = ~0.23 kg/sem sobre 70 kg = 0.33%/sem
      final w = NutritionCoherenceService.evaluate(
        fitnessGoal: 'LOSE_WEIGHT',
        weightKg: 70,
        targetWeightKg: 67,
        goalTimeframeMonths: 3,
      );
      expect(w.map((e) => e.code),
          isNot(contains('unsafe_weight_loss_pace')));
    });

    test('Ganancia muscular >0.5%/sem emite warning', () {
      // 5 kg en 2 meses = 2.5 kg/mes = 0.576 kg/sem sobre 65 kg = 0.88%/sem
      final w = NutritionCoherenceService.evaluate(
        fitnessGoal: 'GAIN_MUSCLE',
        weightKg: 65,
        targetWeightKg: 70,
        goalTimeframeMonths: 2,
      );
      expect(w.map((e) => e.code), contains('unsafe_muscle_gain_pace'));
    });

    test('Perfil coherente no emite warnings', () {
      final w = NutritionCoherenceService.evaluate(
        fitnessGoal: 'LOSE_WEIGHT',
        weightKg: 72,
        targetWeightKg: 65,
        goalTimeframeMonths: 6,
      );
      expect(w, isEmpty);
    });
  });
}
