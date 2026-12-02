import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:gymgram_beta/ui/main_screens/nutrition_food_tile.dart';

void main() {
  testWidgets('pending mark shows immediately and prevents a second tap', (
    tester,
  ) async {
    final semantics = tester.ensureSemantics();
    var marks = 0;
    var swaps = 0;

    Future<void> render({required bool registered, required bool pending}) {
      return tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: NutritionFoodTile(
              name: 'Avena',
              detail: '45 g',
              calories: 170,
              registered: registered,
              pending: pending,
              onToggle: () => marks++,
              onSwap: () => swaps++,
            ),
          ),
        ),
      );
    }

    final row = find.bySemanticsLabel('Avena, 45 g · 170 kcal');
    await render(registered: false, pending: false);
    await tester.tap(find.text('Avena'));
    expect(marks, 1);

    await render(registered: true, pending: true);
    expect(tester.getSemantics(row).hasFlag(SemanticsFlag.isChecked), isTrue);
    expect(tester.getSemantics(row).value, 'Guardando');
    await tester.tap(find.text('Avena'));
    await tester.tap(find.byType(IconButton));
    expect(marks, 1);
    expect(swaps, 0);

    await render(registered: false, pending: false);
    expect(tester.getSemantics(row).hasFlag(SemanticsFlag.isChecked), isFalse);
    await tester.tap(find.byTooltip('Cambiar alimento'));
    expect(swaps, 1);
    expect(marks, 1);
    semantics.dispose();
  });

  testWidgets('long names fit on narrow screens with large text', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: MediaQuery(
          data: const MediaQueryData(
            textScaler: TextScaler.linear(2),
            disableAnimations: true,
          ),
          child: Scaffold(
            body: Center(
              child: SizedBox(
                width: 242,
                child: NutritionFoodTile(
                  name: 'Pechuga de pollo con verduras asadas',
                  detail: '150 g · 2 porciones',
                  calories: 220,
                  registered: true,
                  pending: false,
                  onToggle: () {},
                  onSwap: () {},
                ),
              ),
            ),
          ),
        ),
      ),
    );

    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    expect(find.byTooltip('Cambiar alimento'), findsOneWidget);
  });
}
