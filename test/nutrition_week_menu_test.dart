import 'package:flutter_test/flutter_test.dart';
import 'package:gymgram_beta/models/nutrition_week_menu.dart';

const limits = (
  calories: 2400,
  protein: 120,
  carbs: 300,
  fat: 60,
  fiber: 40,
  sodium: 2300,
  maintenanceFloor: false,
);

List<Map<String, dynamic>> weekFixture() => [
  for (var day = 0; day < 7; day++)
    {
      'day': day + 1,
      'meals': [
        {
          'meal_type': 'lunch',
          'foods': [
            for (var item = 0; item < 2; item++)
              {
                'name': 'Alimento $day $item',
                'category': 'Preparaciones',
                'grams': 200 + day * 4.5 + item,
                'kcal': 1200,
                'protein': 60,
                'carbs': 150,
                'fat': 30,
                'fiber': 20,
                'sodium': switch ((day, item)) {
                  (0, 0) => 1400,
                  (0, 1) => 700,
                  (1, 0) => 1800,
                  (1, 1) => 300,
                  (2, 0) => 1600,
                  (2, 1) => 200,
                  _ => 800,
                },
              },
          ],
        },
      ],
    },
];

void main() {
  const higherSodium = (day: 0, item: 0, sourceDay: 1, sourceItem: 0);
  const lowerSodium = (day: 0, item: 1, sourceDay: 2, sourceItem: 1);

  test(
    'restores the exact servings from two combined swaps after reopening',
    () {
      final week = weekFixture();
      final menu = NutritionWeekMenu(week);
      expect(menu.apply(lowerSodium, limits), isTrue);
      expect(menu.apply(higherSodium, limits), isTrue);

      final reopened = NutritionWeekMenu(week);
      reopened.restore([higherSodium, lowerSodium], limits);
      expect(reopened.itemsForDay(0), menu.itemsForDay(0));
      expect(reopened.itemsForDay(0).first['name'], 'Alimento 1 0');
      expect(reopened.itemsForDay(0).first['porcion_g'], 204.5);
    },
  );

  test(
    'drops saved swaps that no longer fit the plan or exceed its limits',
    () {
      final menu = NutritionWeekMenu(weekFixture());
      menu.restore([
        higherSodium,
        (day: 0, item: 0, sourceDay: 8, sourceItem: 1),
      ], limits);
      expect(menu.itemsForDay(0).first['name'], 'Alimento 0 0');
      expect(menu.nextSwap(0, 0, limits), isNotNull);
    },
  );
}
