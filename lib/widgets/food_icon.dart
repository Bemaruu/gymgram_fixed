import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import '../core/app_colors.dart';
import '../core/food_icon_map.dart';

class FoodIcon extends StatelessWidget {
  final String foodName;
  final double size;
  final Color? background;
  final bool subtle;

  const FoodIcon({
    super.key,
    required this.foodName,
    this.size = 40,
    this.background,
    this.subtle = false,
  });

  static const _mutedArtwork = ColorFilter.matrix(<double>[
    0.795, 0.18, 0.025, 0, 0,
    0.054, 0.921, 0.025, 0, 0,
    0.054, 0.18, 0.766, 0, 0,
    0, 0, 0, 1, 0,
  ]);

  @override
  Widget build(BuildContext context) {
    final asset = FoodIconMap.assetFor(foodName);
    final bg = background ?? (subtle ? const Color(0xFFEDF2F5) : AppColors.sky50);

    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(subtle ? size * 0.30 : size / 2),
      ),
      padding: EdgeInsets.all(size * 0.18),
      child: asset != null
          ? SvgPicture.asset(
              asset,
              fit: BoxFit.contain,
              colorFilter: subtle ? _mutedArtwork : null,
            )
          : Icon(
              Icons.restaurant_outlined,
              color: AppColors.sky700,
              size: size * 0.55,
            ),
    );
  }
}
