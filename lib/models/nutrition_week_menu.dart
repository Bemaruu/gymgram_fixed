typedef NutritionSwap = ({int day, int item, int sourceDay, int sourceItem});

typedef NutritionLimits =
    ({
      int calories,
      int protein,
      int carbs,
      int fat,
      int fiber,
      int sodium,
      bool maintenanceFloor,
    });

class NutritionWeekMenu {
  NutritionWeekMenu(List<Map<String, dynamic>> week)
    : this._(
        [for (final day in week) _readDay(day)],
        [for (final day in week) _readFlags(day)],
      );

  NutritionWeekMenu._(this._base, this._flags)
    : _days = [for (final day in _base) List.of(day)];

  final List<List<Map<String, dynamic>>> _base;
  final List<List<Map<String, dynamic>>> _days;
  final List<Map<String, dynamic>?> _flags;
  final Map<(int, int), NutritionSwap> _applied = {};

  List<Map<String, dynamic>> itemsForDay(int day) =>
      List.unmodifiable(_days[day]);

  bool manualRequired(int day) {
    if (day < 0 || day >= _flags.length) return false;
    return _flags[day]?['manual_required'] == true;
  }

  NutritionSwap? nextSwap(int day, int item, NutritionLimits limits) {
    final previous = _applied[(day, item)];
    NutritionSwap? first;
    for (var sourceDay = 0; sourceDay < _base.length; sourceDay++) {
      for (
        var sourceItem = 0;
        sourceItem < _base[sourceDay].length;
        sourceItem++
      ) {
        final swap = (
          day: day,
          item: item,
          sourceDay: sourceDay,
          sourceItem: sourceItem,
        );
        if (!_fits(swap, limits)) continue;
        first ??= swap;
        if (previous == null ||
            sourceDay > previous.sourceDay ||
            (sourceDay == previous.sourceDay &&
                sourceItem > previous.sourceItem)) {
          return swap;
        }
      }
    }
    return first;
  }

  bool apply(NutritionSwap swap, NutritionLimits limits) {
    if (!_fits(swap, limits)) return false;
    _days[swap.day][swap.item] = _base[swap.sourceDay][swap.sourceItem];
    _applied[(swap.day, swap.item)] = swap;
    return true;
  }

  void restore(Iterable<NutritionSwap> swaps, NutritionLimits limits) {
    final draft = [for (final day in _days) List.of(day)];
    final referenced = swaps.where(_matchesSlot).toList();
    for (final swap in referenced) {
      draft[swap.day][swap.item] = _base[swap.sourceDay][swap.sourceItem];
    }
    final changedDays = referenced.map((swap) => swap.day).toSet();
    if (!referenced.any((swap) => _hasDuplicate(draft[swap.day], swap.item)) &&
        _meetsLimits(draft, changedDays, limits)) {
      for (final day in changedDays) {
        _days[day] = draft[day];
      }
      for (final swap in referenced) {
        _applied[(swap.day, swap.item)] = swap;
      }
      return;
    }
    for (final swap in referenced) {
      apply(swap, limits);
    }
  }

  bool _matchesSlot(NutritionSwap swap) {
    if (swap.day == swap.sourceDay ||
        swap.day < 0 ||
        swap.day >= _days.length ||
        swap.sourceDay < 0 ||
        swap.sourceDay >= _base.length ||
        swap.item < 0 ||
        swap.item >= _days[swap.day].length ||
        swap.sourceItem < 0 ||
        swap.sourceItem >= _base[swap.sourceDay].length) {
      return false;
    }
    final current = _base[swap.day][swap.item];
    final replacement = _base[swap.sourceDay][swap.sourceItem];
    return replacement['meal_type'] == current['meal_type'] &&
        current['category'] != null &&
        current['category'] == replacement['category'];
  }

  bool _fits(NutritionSwap swap, NutritionLimits limits) {
    if (!_matchesSlot(swap)) return false;
    final day = _days[swap.day];
    final current = day[swap.item];
    final replacement = _base[swap.sourceDay][swap.sourceItem];
    final name = (replacement['name'] as String).toLowerCase();
    if ((current['name'] as String).toLowerCase() == name) {
      return false;
    }
    final draft = List<List<Map<String, dynamic>>>.of(_days);
    final changedDay = List<Map<String, dynamic>>.of(day);
    changedDay[swap.item] = replacement;
    draft[swap.day] = changedDay;
    return !_hasDuplicate(changedDay, swap.item) &&
        _meetsLimits(draft, {swap.day}, limits);
  }

  bool _hasDuplicate(List<Map<String, dynamic>> day, int slot) {
    final food = day[slot];
    final name = (food['name'] as String).toLowerCase();
    return day.asMap().entries.any(
      (entry) =>
          entry.key != slot &&
          entry.value['meal_type'] == food['meal_type'] &&
          (entry.value['name'] as String).toLowerCase() == name,
    );
  }

  bool _meetsLimits(
    List<List<Map<String, dynamic>>> days,
    Set<int> changedDays,
    NutritionLimits limits,
  ) {
    double sum(Iterable<Map<String, dynamic>> items, String key) {
      var total = 0.0;
      for (final food in items) {
        final value = food[key];
        if (value is! num || !value.isFinite) return double.nan;
        total += value;
      }
      return total;
    }

    double weeklyAverage(String key) =>
        days.fold(0.0, (total, day) => total + sum(day, key)) / days.length;

    return changedDays.every((index) {
          final day = days[index];
          final calories = sum(day, 'calories');
          return calories >=
                  limits.calories * (limits.maintenanceFloor ? 1 : 0.85) &&
              calories <= limits.calories * 1.15 &&
              sum(day, 'protein') >= limits.protein * 0.90 &&
              sum(day, 'sodium') <= limits.sodium;
        }) &&
        (weeklyAverage('calories') / limits.calories - 1).abs() <= 0.10 &&
        (weeklyAverage('carbs') / limits.carbs - 1).abs() <= 0.20 &&
        (weeklyAverage('fats') / limits.fat - 1).abs() <= 0.20 &&
        weeklyAverage('fiber') >= limits.fiber * 0.80;
  }

  static Map<String, dynamic>? _readFlags(Map<String, dynamic> day) {
    final flags = day['flags'];
    return flags is Map<String, dynamic> ? flags : null;
  }

  static List<Map<String, dynamic>> _readDay(Map<String, dynamic> day) {
    final items = <Map<String, dynamic>>[];
    for (final meal in (day['meals'] as List?) ?? const []) {
      if (meal is! Map) continue;
      final mealType = meal['meal_type']?.toString() ?? 'snack';
      for (final food in (meal['foods'] as List?) ?? const []) {
        if (food is! Map) continue;
        items.add({
          'meal_type': mealType,
          'name': food['name']?.toString() ?? '',
          'ingredients': const <String>[],
          'calories': food['kcal'],
          'protein': food['protein'],
          'carbs': food['carbs'],
          'fats': food['fat'],
          'fiber': food['fiber'],
          'sodium': food['sodium'],
          'category': food['category'],
          'porcion_g': (food['grams'] as num?)?.toDouble() ?? 0,
        });
      }
    }
    return items;
  }
}
