import 'package:flutter_test/flutter_test.dart';
import 'package:gymgram_beta/models/ai_plan_response.dart';

void main() {
  test('accepts successful routine responses from both server versions', () {
    final plan = {
      'days': [
        {'day': 1, 'exercises': []},
      ],
    };
    expect(readAiPlan(200, {'ok': true, 'plan': plan}), plan);
    expect(
      readAiPlan(200, {'ok': true, 'validated': true, 'plan': plan}),
      plan,
    );
  });

  test('rejects failures and explicit negative validation', () {
    expect(readAiPlan(502, {'ok': true, 'plan': <String, dynamic>{}}), isNull);
    expect(readAiPlan(200, {'ok': false, 'plan': <String, dynamic>{}}), isNull);
    expect(
      readAiPlan(200, {
        'ok': true,
        'validated': false,
        'plan': <String, dynamic>{},
      }),
      isNull,
    );
  });

  test(
    'accepts an ordered legacy nutrition week and rejects incomplete days',
    () {
      final day = {
        'meals': [
          {
            'meal_type': 'breakfast',
            'foods': [
              {
                'name': 'Avena',
                'grams': 45,
                'kcal': 170,
                'protein': 6,
                'carbs': 30,
                'fat': 3,
              },
            ],
          },
        ],
      };
      final week = List.generate(7, (index) => {'day': index + 1, ...day});
      final response = {
        'ok': true,
        'plan': {'week': week},
      };
      expect(readNutritionWeek(200, response), hasLength(7));

      week[2]['day'] = 2;
      expect(readNutritionWeek(200, response), isNull);
      week[2] = {'day': 3, 'meals': []};
      expect(readNutritionWeek(200, response), isNull);
    },
  );
}
