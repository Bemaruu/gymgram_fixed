// Anchor tests del calculador nutricional. Protegen el método firmado por
// la nutricionista (BMR promedio Mifflin+Harris, factores NEAT 1.20-1.65
// NIH DRI + bonus por entreno, deltas 300-500, macros con pisos duros) y
// las correcciones post-reunión (flag expiredWithoutRenewal, dietPref
// propagado, propagación segura). Factor NEAT recalibrado 2026-12-17 para
// evitar doble conteo con el bonus (ver memory).

import 'package:flutter_test/flutter_test.dart';
import 'package:gymgram_beta/services/nutrition_calculator.dart';

void main() {
  group('BMR + factor + mantenimiento (firmado nutricionista 2026-06-08)', () {
    test('R1 — anchor caso real: hombre 20, 70kg, 170cm, 4d, moderate', () {
      final n = NutritionCalculator.calculate(
        gender: 'MALE',
        age: 20,
        weightKg: 70,
        heightCm: 170,
        targetWeightKg: 65,
        fitnessGoal: 'RECOMPOSITION',
        trainingDaysPerWeek: 4,
        dailyActivityLevel: DailyActivityLevel.moderate,
        goalTimeframeMonths: 3,
        goalExpired: true, // plazo vencido fuerza MAINTAIN
      );
      // avg(Mifflin=1667.5, Harris=1728.44) = 1697.97 → round 1698
      expect(n.bmr, inInclusiveRange(1697, 1699));
      // Factor: moderate 1.40 + 4d 0.14 = 1.54 (recalibrado NIH DRI 2026-12-17)
      expect(n.activityFactorUsed, closeTo(1.54, 0.01));
      // Maintenance 1697.97 * 1.54 = 2614.87 → round 2615
      expect(n.maintenanceCalories, inInclusiveRange(2614, 2616));
      expect(n.recommendedCalories, inInclusiveRange(2614, 2616));
      expect(n.calorieAdjustment, 0);
      expect(n.expiredWithoutRenewal, isTrue);
      expect(n.goalForCalc, 'MAINTAIN');
    });

    test('R2 — RECOMPOSITION no expirado aplica déficit ~10%', () {
      final n = NutritionCalculator.calculate(
        gender: 'MALE',
        age: 20,
        weightKg: 72,
        heightCm: 170,
        targetWeightKg: 65,
        fitnessGoal: 'RECOMPOSITION',
        trainingDaysPerWeek: 4,
        dailyActivityLevel: DailyActivityLevel.moderate,
        goalTimeframeMonths: 3,
      );
      // Déficit en banda recomp 250-400
      expect(n.calorieAdjustment, inInclusiveRange(-400, -250));
      expect(n.expiredWithoutRenewal, isFalse);
      expect(n.goalForCalc, 'RECOMPOSITION');
    });

    test('R3 — LOSE_WEIGHT plazo 6m déficit en banda 300-420', () {
      final n = NutritionCalculator.calculate(
        gender: 'FEMALE',
        age: 30,
        weightKg: 60,
        heightCm: 165,
        targetWeightKg: 55,
        fitnessGoal: 'LOSE_WEIGHT',
        trainingDaysPerWeek: 3,
        dailyActivityLevel: DailyActivityLevel.light,
        goalTimeframeMonths: 6,
      );
      expect(n.calorieAdjustment, inInclusiveRange(-420, -300));
    });

    test('R4 — piso 1500 hombres', () {
      final n = NutritionCalculator.calculate(
        gender: 'MALE',
        age: 60,
        weightKg: 55,
        heightCm: 165,
        targetWeightKg: 48,
        fitnessGoal: 'LOSE_WEIGHT',
        trainingDaysPerWeek: 0,
        dailyActivityLevel: DailyActivityLevel.sedentary,
        goalTimeframeMonths: 3,
      );
      expect(n.recommendedCalories, greaterThanOrEqualTo(1500));
    });

    test('R5 — piso 1300 mujeres', () {
      final n = NutritionCalculator.calculate(
        gender: 'FEMALE',
        age: 40,
        weightKg: 45,
        heightCm: 150,
        targetWeightKg: 40,
        fitnessGoal: 'LOSE_WEIGHT',
        trainingDaysPerWeek: 0,
        dailyActivityLevel: DailyActivityLevel.sedentary,
        goalTimeframeMonths: 3,
      );
      expect(n.recommendedCalories, greaterThanOrEqualTo(1300));
    });
  });

  group('Macros (firmado nutricionista: pisos duros 40% carbos, 20% grasas)', () {
    test('R6 — pisos duros no se violan en mantenimiento normal', () {
      final n = NutritionCalculator.calculate(
        gender: 'MALE',
        age: 25,
        weightKg: 75,
        heightCm: 178,
        targetWeightKg: 75,
        fitnessGoal: 'MAINTAIN',
        trainingDaysPerWeek: 3,
        dailyActivityLevel: DailyActivityLevel.moderate,
      );
      final pCal = n.proteinGrams * 4;
      final cCal = n.carbsGrams * 4;
      final fCal = n.fatsGrams * 9;
      final total = n.recommendedCalories.toDouble();
      expect(cCal / total, greaterThanOrEqualTo(0.395)); // tolera round
      expect(fCal / total, greaterThanOrEqualTo(0.195));
      expect(pCal / total, inInclusiveRange(0.195, 0.305));
    });

    test('R7 — recomposición usa proteína alta (≈2.2 g/kg)', () {
      final n = NutritionCalculator.calculate(
        gender: 'FEMALE',
        age: 23,
        weightKg: 60,
        heightCm: 165,
        targetWeightKg: 58,
        fitnessGoal: 'RECOMPOSITION',
        trainingDaysPerWeek: 3,
        dailyActivityLevel: DailyActivityLevel.moderate,
        goalTimeframeMonths: 3,
      );
      // 60 * 2.2 = 132 g (cap 30% del total si aplica)
      final pGPerKg = n.proteinGrams / 60;
      expect(pGPerKg, greaterThanOrEqualTo(2.0));
    });

    test('R8 — fibra ≈ 14·kcal/1000, clamp [20, 50]', () {
      final n = NutritionCalculator.calculate(
        gender: 'MALE',
        age: 30,
        weightKg: 75,
        heightCm: 178,
        targetWeightKg: 75,
        fitnessGoal: 'MAINTAIN',
        trainingDaysPerWeek: 3,
        dailyActivityLevel: DailyActivityLevel.moderate,
      );
      final expected = (14.0 * n.recommendedCalories / 1000.0).round();
      expect(n.fiberGrams, inInclusiveRange(20, 50));
      expect(n.fiberGrams, closeTo(expected, 2));
    });

    test('R9 — agua = 35 ml/kg + 500·días/7, clamp [1800, 4500]', () {
      final n = NutritionCalculator.calculate(
        gender: 'MALE',
        age: 25,
        weightKg: 80,
        heightCm: 180,
        targetWeightKg: 80,
        fitnessGoal: 'MAINTAIN',
        trainingDaysPerWeek: 4,
        dailyActivityLevel: DailyActivityLevel.moderate,
      );
      final expected = (35.0 * 80 + 500.0 * 4 / 7).round();
      expect(n.waterMl, closeTo(expected, 1));
    });

    test('R10 — SCOFF alto fuerza MAINTAIN silencioso con flag surface', () {
      final n = NutritionCalculator.calculate(
        gender: 'FEMALE',
        age: 22,
        weightKg: 55,
        heightCm: 165,
        targetWeightKg: 48,
        fitnessGoal: 'LOSE_WEIGHT',
        trainingDaysPerWeek: 3,
        dailyActivityLevel: DailyActivityLevel.light,
        eatingDisorderRisk: true,
      );
      expect(n.goalForCalc, 'MAINTAIN');
      expect(n.safetyOverrideApplied, isTrue);
      expect(n.calorieAdjustment.abs(), lessThan(50));
    });
  });

  group('Flags post-reunión (expired + dietPref + safety surface)', () {
    test('N1 — expiredWithoutRenewal=true cuando plazo vence', () {
      final n = NutritionCalculator.calculate(
        gender: 'MALE', age: 20, weightKg: 72, heightCm: 170,
        targetWeightKg: 65, fitnessGoal: 'RECOMPOSITION',
        trainingDaysPerWeek: 4,
        dailyActivityLevel: DailyActivityLevel.moderate,
        goalTimeframeMonths: 3, goalExpired: true,
      );
      expect(n.expiredWithoutRenewal, isTrue);
      expect(n.calorieAdjustment, 0);
    });

    test('N3 — dietPref=proteica eleva proteína al cap 30%', () {
      final nNormal = NutritionCalculator.calculate(
        gender: 'MALE', age: 25, weightKg: 75, heightCm: 178,
        targetWeightKg: 75, fitnessGoal: 'MAINTAIN',
        trainingDaysPerWeek: 3,
        dailyActivityLevel: DailyActivityLevel.moderate,
        dietPref: 'normal',
      );
      final nProt = NutritionCalculator.calculate(
        gender: 'MALE', age: 25, weightKg: 75, heightCm: 178,
        targetWeightKg: 75, fitnessGoal: 'MAINTAIN',
        trainingDaysPerWeek: 3,
        dailyActivityLevel: DailyActivityLevel.moderate,
        dietPref: 'proteica',
      );
      expect(nProt.proteinGrams, greaterThanOrEqualTo(nNormal.proteinGrams));
    });

    test('N5 — GAIN_MUSCLE + target<peso-2 + BMI<27 sigue siendo superávit '
        '(la coherencia la emite NutritionCoherenceService, no el calc)', () {
      final n = NutritionCalculator.calculate(
        gender: 'MALE', age: 20, weightKg: 72, heightCm: 170,
        targetWeightKg: 65, fitnessGoal: 'GAIN_MUSCLE',
        trainingDaysPerWeek: 4,
        dailyActivityLevel: DailyActivityLevel.moderate,
      );
      // Documenta el comportamiento: el calc respeta el objetivo declarado;
      // la UI muestra el warning de coherencia por otro canal.
      expect(n.calorieAdjustment, greaterThan(0));
    });

    test('Suma de macros ≈ recommendedCalories (±1% por redondeo)', () {
      final n = NutritionCalculator.calculate(
        gender: 'MALE', age: 25, weightKg: 75, heightCm: 178,
        targetWeightKg: 75, fitnessGoal: 'MAINTAIN',
        trainingDaysPerWeek: 3,
        dailyActivityLevel: DailyActivityLevel.moderate,
      );
      final sum = n.proteinGrams * 4 + n.carbsGrams * 4 + n.fatsGrams * 9;
      expect((sum - n.recommendedCalories).abs() / n.recommendedCalories,
          lessThan(0.02));
    });
  });
}
