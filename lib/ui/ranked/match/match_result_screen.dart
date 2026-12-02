import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_animate/flutter_animate.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/app_colors.dart';
import '../../../models/match_model.dart';

/// Pantalla de resultado del duelo 1v1 — cinemática completa.
class MatchResultScreen extends StatefulWidget {
  final MatchState state;
  final String mySlot; // 'a' | 'b'
  final VoidCallback? onRematch;

  const MatchResultScreen({
    super.key,
    required this.state,
    required this.mySlot,
    this.onRematch,
  });

  @override
  State<MatchResultScreen> createState() => _MatchResultScreenState();
}

class _MatchResultScreenState extends State<MatchResultScreen> {

  bool get _iWon =>
      widget.state.match.winnerId != null &&
      ((widget.mySlot == 'a' &&
              widget.state.match.winnerId == widget.state.match.playerA) ||
          (widget.mySlot == 'b' &&
              widget.state.match.winnerId == widget.state.match.playerB));

  int get _myWins =>
      widget.mySlot == 'a' ? widget.state.match.winsA : widget.state.match.winsB;
  int get _rivalWins =>
      widget.mySlot == 'a' ? widget.state.match.winsB : widget.state.match.winsA;
  int get _myDelta => (widget.mySlot == 'a'
          ? widget.state.match.rpDeltaA
          : widget.state.match.rpDeltaB) ??
      0;

  MatchPlayer get _rival =>
      widget.mySlot == 'a' ? widget.state.playerB : widget.state.playerA;

  @override
  void initState() {
    super.initState();
    // Secuencia de haptics tipo cinemática.
    HapticFeedback.mediumImpact();
    Future.delayed(const Duration(milliseconds: 600), () {
      if (mounted) {
        _iWon
            ? HapticFeedback.heavyImpact()
            : HapticFeedback.selectionClick();
      }
    });
    Future.delayed(const Duration(milliseconds: 1800), () {
      if (mounted) HapticFeedback.lightImpact();
    });
    Future.delayed(const Duration(milliseconds: 2400), () {
      if (mounted) HapticFeedback.lightImpact();
    });
  }

  @override
  Widget build(BuildContext context) {
    final won = _iWon;
    final abandoned = widget.state.match.status == MatchStatus.abandoned;
    final size = MediaQuery.of(context).size;

    return Scaffold(
      backgroundColor: AppColors.darkSurface,
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.symmetric(horizontal: 20),
          physics: const ClampingScrollPhysics(),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SizedBox(height: size.height * 0.04),
              _buildHero(won, abandoned),
              const SizedBox(height: 20),
              _buildScoreboard(won),
              const SizedBox(height: 24),
              _buildRpCinematic(won),
              const SizedBox(height: 28),
              _sectionTitle('Resumen del duelo')
                  .animate()
                  .fadeIn(delay: 2800.ms, duration: 400.ms)
                  .slideX(begin: -0.1, end: 0),
              const SizedBox(height: 12),
              ..._buildRecap(),
              const SizedBox(height: 28),
              _buildActions(context)
                  .animate()
                  .fadeIn(delay: 3600.ms, duration: 500.ms)
                  .slideY(begin: 0.3, end: 0),
              const SizedBox(height: 24),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildHero(bool won, bool abandoned) {
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.all(14),
          child: Icon(
            won ? PhosphorIconsFill.crown : PhosphorIconsFill.shield,
            size: 70,
            color: won ? AppColors.gold : Colors.white.withValues(alpha: 0.5),
          ),
        )
            .animate()
            .scale(
              duration: 800.ms,
              curve: Curves.elasticOut,
              begin: const Offset(0.1, 0.1),
              end: const Offset(1, 1),
            )
            .then()
            .shake(hz: won ? 3 : 0, offset: const Offset(2, 0), duration: 400.ms),
        const SizedBox(height: 14),
        Text(
          won ? 'VICTORIA' : 'DERROTA',
          textAlign: TextAlign.center,
          style: TextStyle(
            color: won ? AppColors.ember100 : Colors.white,
            fontSize: 44,
            fontWeight: FontWeight.w900,
            letterSpacing: 4,
            height: 1,
          ),
        )
            .animate()
            .fadeIn(delay: 200.ms, duration: 500.ms)
            .slideY(begin: 0.3, end: 0, curve: Curves.easeOutCubic),
        const SizedBox(height: 6),
        Text(
          abandoned
              ? (won
                  ? '@${_rival.username} abandonó el duelo'
                  : 'Abandonaste el duelo')
              : 'Marcador final',
          style: const TextStyle(color: Colors.white60, fontSize: 12),
        ).animate().fadeIn(delay: 800.ms, duration: 400.ms),
      ],
    );
  }

  Widget _buildScoreboard(bool won) {
    return Row(
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        _scoreNumber(_myWins, won ? AppColors.primary : Colors.white70, won),
        const Padding(
          padding: EdgeInsets.symmetric(horizontal: 14),
          child: Text(
            '·',
            style: TextStyle(
                color: Colors.white38,
                fontSize: 36,
                fontWeight: FontWeight.w900),
          ),
        ),
        _scoreNumber(_rivalWins,
            !won ? AppColors.accentOrange : Colors.white70, !won),
      ],
    )
        .animate()
        .fadeIn(delay: 1000.ms, duration: 400.ms)
        .slideY(begin: 0.2, end: 0);
  }

  Widget _scoreNumber(int value, Color color, bool emphasis) {
    return TweenAnimationBuilder<double>(
      tween: Tween(begin: 0, end: value.toDouble()),
      duration: const Duration(milliseconds: 700),
      curve: Curves.easeOutCubic,
      builder: (_, v, __) => Text(
        v.round().toString(),
        style: TextStyle(
          color: color,
          fontSize: emphasis ? 44 : 36,
          fontWeight: FontWeight.w900,
        ),
      ),
    );
  }

  Widget _buildRpCinematic(bool won) {
    final delta = _myDelta;
    final positive = delta >= 0;
    final color = positive ? AppColors.success : AppColors.danger;
    final sign = positive ? '+' : '−';
    final absDelta = delta.abs();

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 24),
      decoration: BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [
            color.withValues(alpha: 0.18),
            color.withValues(alpha: 0.04),
          ],
        ),
        borderRadius: BorderRadius.circular(22),
        border: Border.all(color: color.withValues(alpha: 0.55), width: 1.5),
      ),
      child: Column(
        children: [
          Text(
            positive ? 'Has ganado' : 'Has perdido',
            style: TextStyle(
              color: color.withValues(alpha: 0.85),
              fontSize: 12,
              fontWeight: FontWeight.w700,
              letterSpacing: 2,
            ),
          ).animate().fadeIn(delay: 1700.ms, duration: 300.ms),
          const SizedBox(height: 8),
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            crossAxisAlignment: CrossAxisAlignment.center,
            children: [
              Text(
                sign,
                style: TextStyle(
                  color: color,
                  fontSize: 56,
                  fontWeight: FontWeight.w900,
                  height: 1,
                ),
              ),
              TweenAnimationBuilder<double>(
                tween: Tween(begin: 0, end: absDelta.toDouble()),
                duration: const Duration(milliseconds: 1400),
                curve: Curves.easeOutCubic,
                builder: (_, v, __) => Text(
                  v.round().toString(),
                  style: TextStyle(
                    color: color,
                    fontSize: 72,
                    fontWeight: FontWeight.w900,
                    height: 1,
                  ),
                ),
              ),
              Padding(
                padding: const EdgeInsets.only(left: 8, bottom: 8),
                child: Text(
                  'RP',
                  style: TextStyle(
                    color: color.withValues(alpha: 0.85),
                    fontSize: 22,
                    fontWeight: FontWeight.w900,
                    letterSpacing: 1,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          Text(
            positive
                ? '¡Sigue subiendo, leyenda!'
                : 'La revancha está ahí. Vuelve más fuerte.',
            textAlign: TextAlign.center,
            style: const TextStyle(
              color: Colors.white70,
              fontSize: 12,
              fontWeight: FontWeight.w600,
            ),
          ).animate().fadeIn(delay: 2600.ms, duration: 400.ms),
        ],
      ),
    )
        .animate()
        .fadeIn(delay: 1500.ms, duration: 500.ms)
        .scale(
          begin: const Offset(0.85, 0.85),
          end: const Offset(1, 1),
          curve: Curves.easeOutBack,
        )
        .then(delay: 200.ms)
        .shake(
          hz: positive ? 0 : 4,
          offset: const Offset(3, 0),
          duration: 350.ms,
        );
  }

  List<Widget> _buildRecap() {
    final rounds =
        widget.state.rounds.where((r) => r.bothSubmitted).toList();
    return List.generate(rounds.length, (i) {
      return _recapRow(rounds[i])
          .animate()
          .fadeIn(
            delay: Duration(milliseconds: 3000 + i * 120),
            duration: 400.ms,
          )
          .slideX(begin: 0.1, end: 0);
    });
  }

  Widget _recapRow(MatchRound r) {
    final myScore = widget.mySlot == 'a' ? r.scoreA : r.scoreB;
    final rivalScore = widget.mySlot == 'a' ? r.scoreB : r.scoreA;
    final myWeight = widget.mySlot == 'a' ? r.weightA : r.weightB;
    final myReps = widget.mySlot == 'a' ? r.repsA : r.repsB;
    final rivalWeight = widget.mySlot == 'a' ? r.weightB : r.weightA;
    final rivalReps = widget.mySlot == 'a' ? r.repsB : r.repsA;
    final iWonRound = r.roundWinner == widget.mySlot;
    final tie = r.roundWinner == 'tie';

    return Container(
      margin: const EdgeInsets.only(bottom: 6),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      decoration: BoxDecoration(
        color: AppColors.darkSurfaceCard.withValues(alpha: 0.85),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: tie
              ? Colors.white12
              : (iWonRound
                  ? AppColors.success.withValues(alpha: 0.35)
                  : AppColors.danger.withValues(alpha: 0.35)),
        ),
      ),
      child: Row(
        children: [
          Container(
            width: 30,
            height: 30,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: AppColors.primary.withValues(alpha: 0.15),
              borderRadius: BorderRadius.circular(8),
            ),
            child: Text(
              'R${r.roundNumber}',
              style: const TextStyle(
                color: AppColors.primary,
                fontSize: 11,
                fontWeight: FontWeight.w800,
              ),
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  widget.state.exerciseNameFor(r),
                  style: const TextStyle(
                    color: Colors.white,
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 2),
                Row(
                  children: [
                    Text(
                      '${_fmt(myWeight)}×${myReps ?? '-'} (${myScore?.toStringAsFixed(0) ?? '-'})',
                      style: const TextStyle(
                          color: AppColors.primary, fontSize: 11),
                    ),
                    const Text('  vs  ',
                        style: TextStyle(color: Colors.white38, fontSize: 11)),
                    Text(
                      '${_fmt(rivalWeight)}×${rivalReps ?? '-'} (${rivalScore?.toStringAsFixed(0) ?? '-'})',
                      style: const TextStyle(
                          color: AppColors.accentOrange, fontSize: 11),
                    ),
                  ],
                ),
              ],
            ),
          ),
          const SizedBox(width: 8),
          Icon(
            tie
                ? PhosphorIconsRegular.equals
                : (iWonRound
                    ? PhosphorIconsFill.checkCircle
                    : PhosphorIconsFill.xCircle),
            color: tie
                ? Colors.white38
                : (iWonRound ? AppColors.success : AppColors.danger),
            size: 20,
          ),
        ],
      ),
    );
  }

  String _fmt(double? v) {
    if (v == null) return '-';
    return v == v.roundToDouble() ? v.toInt().toString() : v.toString();
  }

  Widget _buildActions(BuildContext context) {
    return Column(
      children: [
        if (widget.onRematch != null)
          SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              onPressed: () {
                HapticFeedback.mediumImpact();
                Navigator.of(context).pop();
                widget.onRematch!();
              },
              icon: const Icon(PhosphorIconsFill.sword, size: 18),
              label: const Text('Revancha'),
              style: FilledButton.styleFrom(
                backgroundColor: AppColors.accentOrange,
                padding: const EdgeInsets.symmetric(vertical: 16),
                shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(14)),
                textStyle:
                    const TextStyle(fontWeight: FontWeight.w800, fontSize: 15),
              ),
            ),
          ),
        const SizedBox(height: 10),
        SizedBox(
          width: double.infinity,
          child: OutlinedButton(
            onPressed: () => Navigator.of(context).pop(),
            style: OutlinedButton.styleFrom(
              foregroundColor: Colors.white70,
              side: const BorderSide(color: AppColors.darkBorder),
              padding: const EdgeInsets.symmetric(vertical: 14),
              shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(14)),
            ),
            child: const Text('Volver a Ranked'),
          ),
        ),
      ],
    );
  }

  Widget _sectionTitle(String t) => Row(
        children: [
          Container(
            width: 3,
            height: 16,
            decoration: BoxDecoration(
              gradient: const LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: [AppColors.gold, AppColors.accentOrange],
              ),
              borderRadius: BorderRadius.circular(2),
            ),
          ),
          const SizedBox(width: 10),
          Text(
            t,
            style: const TextStyle(
              color: Colors.white,
              fontWeight: FontWeight.w800,
              fontSize: 16,
            ),
          ),
        ],
      );
}

/// Rayos radiales que se expanden desde el centro (sunburst).
