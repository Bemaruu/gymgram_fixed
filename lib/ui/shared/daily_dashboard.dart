import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

const dashboardBackground = Color(0xFFF3F6FA);
const dashboardInk = Color(0xFF142238);
const dashboardMuted = Color(0xFF506176);
const dashboardBorder = Color(0xFFDCE5EF);
const dashboardBlue = Color(0xFF006C93);
const dashboardCyan = Color(0xFF53D7FF);

Duration dashboardMotion(BuildContext context, [int milliseconds = 240]) {
  return MediaQuery.disableAnimationsOf(context)
      ? Duration.zero
      : Duration(milliseconds: milliseconds);
}

class DashboardWeek extends StatelessWidget {
  const DashboardWeek({
    super.key,
    required this.selectedDay,
    required this.onSelect,
    this.trainingDays,
  });

  final int selectedDay;
  final ValueChanged<int>? onSelect;
  final List<bool>? trainingDays;

  static const _shortDays = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  static const days = [
    'Lunes',
    'Martes',
    'Miércoles',
    'Jueves',
    'Viernes',
    'Sábado',
    'Domingo',
  ];

  @override
  Widget build(BuildContext context) {
    final now = DateTime.now();
    final today = now.weekday - 1;
    final duration = dashboardMotion(context, 180);
    return DecoratedBox(
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: dashboardBorder),
      ),
      child: Padding(
        padding: const EdgeInsets.all(5),
        child: Row(
          children: List.generate(7, (index) {
            final selected = index == selectedDay;
            final isToday = index == today;
            final day = DateTime(now.year, now.month, now.day + index - today);
            final training = trainingDays?[index];
            final label = [
              '${days[index]} ${day.day}',
              if (isToday) 'Hoy',
              if (training != null) training ? 'Entrenamiento' : 'Descanso',
            ].join(', ');
            final onTap =
                onSelect == null
                    ? null
                    : () {
                      if (!selected) HapticFeedback.selectionClick();
                      onSelect!(index);
                    };
            final foreground = selected ? Colors.white : dashboardInk;
            final shape = BorderRadius.circular(15);
            return Expanded(
              child: Semantics(
                label: label,
                button: true,
                selected: selected,
                enabled: onTap != null,
                onTap: onTap,
                excludeSemantics: true,
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 1),
                  child: AnimatedContainer(
                    duration: duration,
                    curve: Curves.easeOutCubic,
                    decoration: BoxDecoration(
                      color: selected ? dashboardInk : Colors.transparent,
                      border: Border.all(
                        color:
                            isToday && !selected
                                ? dashboardBorder
                                : Colors.transparent,
                      ),
                      borderRadius: shape,
                    ),
                    child: Material(
                      type: MaterialType.transparency,
                      child: InkWell(
                        onTap: onTap,
                        borderRadius: shape,
                        child: ConstrainedBox(
                          constraints: const BoxConstraints(minHeight: 62),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(vertical: 7),
                            child: Column(
                              mainAxisAlignment: MainAxisAlignment.center,
                              children: [
                                Text(
                                  _shortDays[index],
                                  maxLines: 1,
                                  overflow: TextOverflow.clip,
                                  style: TextStyle(
                                    color:
                                        selected
                                            ? const Color(0xFFBFDEEE)
                                            : dashboardMuted,
                                    fontSize: 11,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                Text(
                                  '${day.day}',
                                  maxLines: 1,
                                  style: TextStyle(
                                    color: foreground,
                                    fontSize: 16,
                                    fontWeight: FontWeight.w800,
                                  ),
                                ),
                                const SizedBox(height: 4),
                                DecoratedBox(
                                  decoration: BoxDecoration(
                                    shape: BoxShape.circle,
                                    color:
                                        (training ?? isToday)
                                            ? (selected
                                                ? dashboardCyan
                                                : dashboardBlue)
                                            : Colors.transparent,
                                  ),
                                  child: const SizedBox.square(dimension: 4),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            );
          }),
        ),
      ),
    );
  }
}

class DashboardProgress extends StatelessWidget {
  const DashboardProgress({
    super.key,
    required this.value,
    required this.color,
    required this.track,
    this.height = 6,
  });

  final double value;
  final Color color;
  final Color track;
  final double height;

  @override
  Widget build(BuildContext context) {
    return ExcludeSemantics(
      child: TweenAnimationBuilder<double>(
        duration: dashboardMotion(context, 320),
        curve: Curves.easeOutCubic,
        tween: Tween(begin: 0, end: value),
        builder:
            (context, progress, _) => LinearProgressIndicator(
              value: progress,
              minHeight: height,
              borderRadius: BorderRadius.circular(height),
              backgroundColor: track,
              color: color,
            ),
      ),
    );
  }
}

class DashboardActionDock extends StatelessWidget {
  const DashboardActionDock({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    return DecoratedBox(
      decoration: const BoxDecoration(
        color: Colors.white,
        border: Border(top: BorderSide(color: dashboardBorder)),
      ),
      child: SafeArea(
        top: false,
        minimum: const EdgeInsets.fromLTRB(16, 10, 16, 10),
        child: child,
      ),
    );
  }
}

ButtonStyle dashboardActionStyle(BuildContext context) =>
    FilledButton.styleFrom(
      backgroundColor: dashboardBlue,
      foregroundColor: Colors.white,
      minimumSize: const Size(0, 50),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(15)),
      textStyle: Theme.of(context).textTheme.labelLarge?.copyWith(
        fontSize: 15,
        fontWeight: FontWeight.w700,
      ),
    );

BoxDecoration dashboardHeroDecoration() => BoxDecoration(
  borderRadius: BorderRadius.circular(24),
  gradient: const LinearGradient(
    begin: Alignment.topLeft,
    end: Alignment.bottomRight,
    colors: [dashboardInk, Color(0xFF153952)],
  ),
);

class DashboardReveal extends StatelessWidget {
  const DashboardReveal({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    final duration = dashboardMotion(context);
    if (duration == Duration.zero) return child;
    return TweenAnimationBuilder<double>(
      duration: duration,
      curve: Curves.easeOutCubic,
      tween: Tween(begin: 0, end: 1),
      child: child,
      builder:
          (context, value, child) => Opacity(
            opacity: 0.5 + 0.5 * value,
            child: Transform.translate(
              offset: Offset(0, 7 * (1 - value)),
              child: child,
            ),
          ),
    );
  }
}
