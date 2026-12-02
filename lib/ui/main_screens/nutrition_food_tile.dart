import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../widgets/food_icon.dart';
import '../shared/daily_dashboard.dart';

class NutritionFoodTile extends StatelessWidget {
  const NutritionFoodTile({
    super.key,
    required this.name,
    required this.calories,
    required this.registered,
    required this.pending,
    this.detail,
    this.onToggle,
    this.onSwap,
  });

  final String name;
  final int calories;
  final String? detail;
  final bool registered;
  final bool pending;
  final VoidCallback? onToggle;
  final VoidCallback? onSwap;

  static const _registeredInk = Color(0xFF17634F);

  @override
  Widget build(BuildContext context) {
    final duration = dashboardMotion(context, 170);
    final radius = BorderRadius.circular(14);
    final toggle = pending ? null : onToggle;
    final portion = detail;
    final description = [
      if (portion != null && portion.isNotEmpty) portion,
      '$calories kcal',
    ].join(' · ');

    return AnimatedContainer(
      duration: duration,
      curve: Curves.easeOutCubic,
      decoration: BoxDecoration(
        color: registered ? const Color(0xFFF1F8F5) : Colors.white,
        borderRadius: radius,
        border: Border.all(
          color: registered ? const Color(0xFFB7D8CC) : dashboardBorder,
        ),
      ),
      child: Material(
        color: Colors.transparent,
        borderRadius: radius,
        clipBehavior: Clip.antiAlias,
        child: Row(
          children: [
            Expanded(
              child: Semantics(
                label: '$name, $description',
                checked: registered,
                enabled: toggle != null,
                value: pending ? 'Guardando' : null,
                onTap: toggle,
                excludeSemantics: true,
                child: InkWell(
                  onTap: toggle,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 10,
                      vertical: 10,
                    ),
                    child: Row(
                      children: [
                        Expanded(
                          child: AnimatedSwitcher(
                            duration: duration,
                            switchInCurve: Curves.easeOutCubic,
                            layoutBuilder:
                                (current, previous) => Stack(
                                  alignment: Alignment.centerLeft,
                                  children: [
                                    ...previous,
                                    if (current != null) current,
                                  ],
                                ),
                            child: Row(
                              key: ValueKey((name, description)),
                              children: [
                                FoodIcon(
                                  foodName: name,
                                  size: 40,
                                  subtle: true,
                                ),
                                const SizedBox(width: 10),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        name,
                                        maxLines: 2,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(
                                          color: dashboardInk,
                                          fontSize: 14,
                                          fontWeight: FontWeight.w700,
                                          height: 1.2,
                                        ),
                                      ),
                                      const SizedBox(height: 4),
                                      Text(
                                        description,
                                        maxLines: 2,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(
                                          color: dashboardMuted,
                                          fontSize: 12,
                                          height: 1.2,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        SizedBox.square(
                          dimension: 26,
                          child: Stack(
                            alignment: Alignment.center,
                            children: [
                              AnimatedContainer(
                                duration: duration,
                                width: 22,
                                height: 22,
                                decoration: BoxDecoration(
                                  color:
                                      registered
                                          ? _registeredInk
                                          : Colors.transparent,
                                  borderRadius: BorderRadius.circular(7),
                                  border: Border.all(
                                    color:
                                        registered
                                            ? _registeredInk
                                            : const Color(0xFF8193A6),
                                  ),
                                ),
                                child: AnimatedSwitcher(
                                  duration: duration,
                                  transitionBuilder:
                                      (child, animation) => ScaleTransition(
                                        scale: animation,
                                        child: FadeTransition(
                                          opacity: animation,
                                          child: child,
                                        ),
                                      ),
                                  child:
                                      registered
                                          ? const Icon(
                                            PhosphorIconsBold.check,
                                            color: Colors.white,
                                            size: 13,
                                          )
                                          : const SizedBox.shrink(),
                                ),
                              ),
                              if (pending)
                                const Positioned(
                                  right: 0,
                                  bottom: 0,
                                  child: DecoratedBox(
                                    decoration: BoxDecoration(
                                      color: Colors.white,
                                      shape: BoxShape.circle,
                                    ),
                                    child: Padding(
                                      padding: EdgeInsets.all(2),
                                      child: SizedBox.square(
                                        dimension: 8,
                                        child: CircularProgressIndicator(
                                          strokeWidth: 1.4,
                                          color: _registeredInk,
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
            if (onSwap != null)
              IconButton(
                tooltip: 'Cambiar alimento',
                onPressed: pending ? null : onSwap,
                icon: const Icon(
                  PhosphorIconsRegular.arrowsLeftRight,
                  size: 19,
                ),
                color: dashboardBlue,
              ),
          ],
        ),
      ),
    );
  }
}
