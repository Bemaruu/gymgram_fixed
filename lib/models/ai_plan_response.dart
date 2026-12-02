Map<String, dynamic>? readAiPlan(int status, Object? response) {
  if (status != 200 || response is! Map || response['ok'] != true) {
    return null;
  }
  // Deployed functions can omit this field. An explicit rejection still wins.
  if (response.containsKey('validated') && response['validated'] != true) {
    return null;
  }
  final plan = response['plan'];
  return plan is Map<String, dynamic> ? plan : null;
}

List<Map<String, dynamic>>? readNutritionWeek(int status, Object? response) {
  final week = readAiPlan(status, response)?['week'];
  if (week is! List || week.length != 7) return null;

  final days = <Map<String, dynamic>>[];
  for (final day in week) {
    if (day is! Map<String, dynamic> || day['day'] != days.length + 1) {
      return null;
    }
    final meals = day['meals'];
    if (meals is! List) return null;

    var foodCount = 0;
    for (final meal in meals) {
      if (meal is! Map || meal['meal_type'] is! String) return null;
      final foods = meal['foods'];
      if (foods is! List) return null;
      for (final food in foods) {
        if (food is! Map || !_isNutritionFood(food)) return null;
      }
      foodCount += foods.length;
    }
    if (foodCount == 0) return null;
    days.add(day);
  }
  return days;
}

bool _isNutritionFood(Map food) {
  final name = food['name'];
  final grams = food['grams'];
  return name is String &&
      name.trim().isNotEmpty &&
      grams is num &&
      grams.isFinite &&
      grams > 0 &&
      const ['kcal', 'protein', 'carbs', 'fat'].every((key) {
        final amount = food[key];
        return amount is num && amount.isFinite && amount >= 0;
      });
}
