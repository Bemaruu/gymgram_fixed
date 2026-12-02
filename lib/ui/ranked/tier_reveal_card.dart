import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/app_colors.dart';
import '../../models/ranked_profile_model.dart';
import 'ranked_screen.dart';

/// Tarjeta 9:16 exportable a PNG (1080x1920) para compartir el ascenso.
///
/// Diseñada para renderizarse dentro de un [RepaintBoundary] a pixelRatio
/// fijo. La composición es estática para que el resultado sea determinista.
class TierRevealCard extends StatelessWidget {
  final RankedProfile profile;
  final String username;

  /// Lado lógico de referencia. El RepaintBoundary se captura con un
  /// pixelRatio que lleva esto a 1080x1920.
  static const double logicalWidth = 360;
  static const double logicalHeight = 640;

  const TierRevealCard({
    super.key,
    required this.profile,
    required this.username,
  });

  bool get _isInmortal => profile.tier == RankedTier.inmortal;

  @override
  Widget build(BuildContext context) {
    final color = tierColorOf(profile.tier);
    final label = tierLabelOf(profile.tier);
    final division = profile.romanDivision();
    final title =
        _isInmortal || division.isEmpty
            ? label.toUpperCase()
            : '${label.toUpperCase()} $division';

    return SizedBox(
      width: logicalWidth,
      height: logicalHeight,
      child: Container(
        color: _isInmortal ? const Color(0xFF171428) : AppColors.darkSurface,
        child: Center(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(24, 28, 24, 24),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _header(),
                const Spacer(flex: 2),
                _hero(color, title),
                const Spacer(flex: 1),
                _pillars(),
                const Spacer(flex: 2),
                _footer(),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _header() {
    return Row(
      children: [
        const Text(
          'GymGram',
          style: TextStyle(
            color: Colors.white,
            fontSize: 18,
            fontWeight: FontWeight.w900,
            letterSpacing: 0.5,
          ),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: Text(
            '@$username',
            textAlign: TextAlign.end,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(
              color: Colors.white70,
              fontSize: 14,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
      ],
    );
  }

  Widget _hero(Color color, String title) {
    return Column(
      children: [
        Container(
          width: 240,
          height: 240,
          alignment: Alignment.center,
          child: TierEmblem(tier: profile.tier, size: 190, animated: false),
        ),
        const SizedBox(height: 8),
        const Text(
          'ASCENSO',
          style: TextStyle(
            color: AppColors.accentOrange,
            fontSize: 14,
            fontWeight: FontWeight.w900,
            letterSpacing: 5,
          ),
        ),
        const SizedBox(height: 6),
        Text(
          title,
          textAlign: TextAlign.center,
          style: const TextStyle(
            color: Colors.white,
            fontSize: 34,
            fontWeight: FontWeight.w900,
            letterSpacing: 2,
          ),
        ),
        const SizedBox(height: 4),
        Text(
          '${profile.currentRp} RP',
          style: TextStyle(
            color: color,
            fontSize: 16,
            fontWeight: FontWeight.w800,
          ),
        ),
      ],
    );
  }

  Widget _pillars() {
    return Row(
      mainAxisAlignment: MainAxisAlignment.spaceEvenly,
      children: [
        _pillar(PhosphorIconsFill.barbell, 'Fuerza', profile.strengthScore),
        _pillar(
          PhosphorIconsFill.flame,
          'Constancia',
          profile.consistencyScore,
        ),
        _pillar(PhosphorIconsFill.users, 'Comunidad', profile.communityScore),
        _pillar(PhosphorIconsFill.target, 'Reto', profile.challengeScore),
      ],
    );
  }

  Widget _pillar(IconData icon, String label, int value) {
    return Expanded(
      child: Column(
        children: [
          Icon(icon, color: AppColors.accentOrange, size: 22),
          const SizedBox(height: 6),
          Text(
            '$value',
            style: const TextStyle(
              color: Colors.white,
              fontSize: 16,
              fontWeight: FontWeight.w900,
            ),
          ),
          const SizedBox(height: 2),
          FittedBox(
            fit: BoxFit.scaleDown,
            child: Text(
              label,
              style: const TextStyle(color: Colors.white54, fontSize: 11),
            ),
          ),
        ],
      ),
    );
  }

  Widget _footer() {
    return const Text(
      'GymGram · Sube tu rango',
      textAlign: TextAlign.center,
      style: TextStyle(
        color: Colors.white60,
        fontSize: 13,
        fontWeight: FontWeight.w600,
        letterSpacing: 0.5,
      ),
    );
  }
}
