import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../../core/app_colors.dart';

const _welcomeSurface = Color(0xFF111317);

class WelcomeScreen extends StatelessWidget {
  const WelcomeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: const SystemUiOverlayStyle(
        statusBarColor: Colors.transparent,
        statusBarIconBrightness: Brightness.light,
        statusBarBrightness: Brightness.dark,
        systemNavigationBarColor: _welcomeSurface,
        systemNavigationBarIconBrightness: Brightness.light,
      ),
      child: Scaffold(
        backgroundColor: _welcomeSurface,
        body: Stack(
          fit: StackFit.expand,
          children: [
            Transform.scale(
              scale: 1.1,
              alignment: Alignment.topCenter,
              child: Image.asset(
                'assets/images/welcome_gym.jpg',
                fit: BoxFit.cover,
                alignment: const Alignment(0, -0.6),
                excludeFromSemantics: true,
              ),
            ),
            const DecoratedBox(
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  colors: [
                    Color(0x70111317),
                    Color(0x1F111317),
                    Color(0x38111317),
                    Color(0x95111317),
                    Color(0xAD111317),
                    _welcomeSurface,
                  ],
                  stops: [0, 0.15, 0.34, 0.55, 0.73, 1],
                ),
              ),
            ),
            SafeArea(
              child: LayoutBuilder(
                builder: (context, constraints) {
                  return SingleChildScrollView(
                    child: Center(
                      child: ConstrainedBox(
                        constraints: BoxConstraints(
                          minHeight: constraints.maxHeight,
                          maxWidth: 440,
                        ),
                        child: const Padding(
                          padding: EdgeInsets.fromLTRB(24, 24, 24, 28),
                          child: Column(
                            mainAxisAlignment: MainAxisAlignment.spaceBetween,
                            children: [
                              SizedBox(height: 24),
                              _WelcomeBrand(),
                              Padding(
                                padding: EdgeInsets.only(top: 48),
                                child: _WelcomeActions(),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _WelcomeBrand extends StatelessWidget {
  const _WelcomeBrand();

  @override
  Widget build(BuildContext context) {
    final typography = Theme.of(context).textTheme;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Image.asset(
          'assets/images/logo.png',
          width: 152,
          height: 152,
          fit: BoxFit.contain,
          excludeFromSemantics: true,
        ),
        const SizedBox(height: 22),
        Text.rich(
          const TextSpan(
            text: 'Gym',
            children: [
              TextSpan(text: 'Gram', style: TextStyle(color: AppColors.sky400)),
            ],
          ),
          semanticsLabel: 'GymGram',
          textAlign: TextAlign.center,
          style: typography.displaySmall?.copyWith(
            color: const Color(0xFFF4F8FF),
            fontFamily: 'Space Grotesk',
            fontWeight: FontWeight.w700,
            height: 1.08,
            letterSpacing: -1.6,
          ),
        ),
        const SizedBox(height: 12),
        Text(
          'Entrena y sigue tu progreso.',
          textAlign: TextAlign.center,
          style: typography.bodyLarge?.copyWith(
            color: const Color(0xFFE4E6E9),
            height: 1.5,
          ),
        ),
      ],
    );
  }
}

class _WelcomeActions extends StatelessWidget {
  const _WelcomeActions();

  @override
  Widget build(BuildContext context) {
    const buttonText = TextStyle(fontSize: 16, fontWeight: FontWeight.w700);
    final shape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(14),
    );

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        FilledButton(
          style: FilledButton.styleFrom(
            backgroundColor: AppColors.ember400,
            foregroundColor: const Color(0xFF1D100A),
            minimumSize: const Size(0, 54),
            textStyle: buttonText,
            shape: shape,
          ),
          onPressed: () => Navigator.pushNamed(context, '/signup_step_1'),
          child: const Text('Crear cuenta'),
        ),
        const SizedBox(height: 12),
        OutlinedButton(
          style: OutlinedButton.styleFrom(
            foregroundColor: AppColors.sky400,
            backgroundColor: const Color(0x80131F29),
            side: const BorderSide(color: Color(0xB363C8FC)),
            minimumSize: const Size(0, 54),
            textStyle: buttonText,
            shape: shape,
          ),
          onPressed: () => Navigator.pushNamed(context, '/login'),
          child: const Text('Iniciar sesión'),
        ),
      ],
    );
  }
}
