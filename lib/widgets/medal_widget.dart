import 'package:flutter/material.dart';
import '../models/badge_model.dart';

/// Widget circular de medalla. Muestra la imagen PNG del asset o un ícono
/// de respaldo si la imagen aún no existe. Soporta estado bloqueado/ganado.
class MedalWidget extends StatelessWidget {
  final BadgeModel badge;
  final bool isEarned;
  final double size;
  final bool showLabel;
  final VoidCallback? onTap;

  const MedalWidget({
    super.key,
    required this.badge,
    required this.isEarned,
    this.size = 60,
    this.showLabel = false,
    this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final rankColor = badge.rank.color;
    final child = GestureDetector(
      onTap: onTap,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          _buildCircle(rankColor),
          if (showLabel) ...[
            const SizedBox(height: 5),
            SizedBox(
              width: size + 4,
              child: Text(
                badge.medalName,
                textAlign: TextAlign.center,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: isEarned ? Colors.white : Colors.white60,
                  fontSize: 10,
                  fontWeight: FontWeight.w600,
                  height: 1.2,
                ),
              ),
            ),
          ],
        ],
      ),
    );
    return child;
  }

  Widget _buildCircle(Color rankColor) {
    return Container(
      width: size,
      height: size,
      decoration: const BoxDecoration(
        shape: BoxShape.circle,
        color: Color(0xFF131927),
      ),
      foregroundDecoration: BoxDecoration(
        shape: BoxShape.circle,
        border: Border.all(
          color: isEarned ? rankColor.withValues(alpha: 0.5) : Colors.white24,
        ),
      ),
      child: Stack(
        fit: StackFit.expand,
        children: [_buildImage(rankColor), if (!isEarned) _buildLockOverlay()],
      ),
    );
  }

  Widget _buildImage(Color rankColor) {
    final iconSize = size * 0.42;
    return ClipOval(
      child: Image.asset(
        badge.imagePath,
        width: size,
        height: size,
        fit: BoxFit.cover,
        color: isEarned ? null : Colors.grey.shade700,
        colorBlendMode: isEarned ? null : BlendMode.saturation,
        errorBuilder:
            (_, __, ___) => Icon(
              badge.rank.icon,
              size: iconSize,
              color: isEarned ? rankColor : Colors.grey.shade600,
            ),
      ),
    );
  }

  Widget _buildLockOverlay() {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: Colors.black.withValues(alpha: 0.67),
      ),
      child: Icon(Icons.lock, size: size * 0.3, color: Colors.white60),
    );
  }
}

/// Chip pequeño que muestra el rango de una medalla (Bronce, Plata, etc.)
class RankChip extends StatelessWidget {
  final BadgeRank rank;

  const RankChip({super.key, required this.rank});

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
      decoration: BoxDecoration(
        color: rank.color.withValues(alpha: 0.18),
        border: Border.all(color: rank.color.withValues(alpha: 0.6)),
        borderRadius: BorderRadius.circular(20),
      ),
      child: Text(
        rank.label,
        style: TextStyle(
          color: rank.color,
          fontSize: 11,
          fontWeight: FontWeight.bold,
          letterSpacing: 0.5,
        ),
      ),
    );
  }
}
