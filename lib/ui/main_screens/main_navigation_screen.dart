import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../../services/analytics_service.dart';
import '../../services/supabase_service.dart';
import '../onboarding/beta_welcome_screen.dart';
import 'home_screen.dart';
import 'rutina_screen.dart';
import 'alimentacion_screen.dart';
import 'perfil_screen.dart';
import '../shared/custom_bottom_nav.dart';

class MainNavigationScreen extends StatefulWidget {
  final Map<String, dynamic> userData;
  const MainNavigationScreen({super.key, required this.userData});

  @override
  State<MainNavigationScreen> createState() => _MainNavigationScreenState();
}

class _MainNavigationScreenState extends State<MainNavigationScreen> {
  int _selectedIndex = 0;
  final Set<int> _visitedTabs = {0};
  String? _avatarUrl;
  int _routineResetToken = 0;
  int _alimentacionResetToken = 0;

  late String username;
  late String bio;

  @override
  void initState() {
    super.initState();
    username = widget.userData['username'] ?? 'usuario';
    bio = widget.userData['bio'] ?? '';
    _loadAvatar();
    WidgetsBinding.instance.addPostFrameCallback((_) => _maybeShowBetaWelcome());
  }

  // Muestra la bienvenida de la beta solo a cuentas recien creadas (ventana
  // de 10 min desde auth.createdAt). Al iniciar sesion en cuentas existentes
  // no vuelve a aparecer. Ademas se marca en prefs para no mostrarla dos veces
  // aunque el usuario reabra la app dentro de esa ventana.
  Future<void> _maybeShowBetaWelcome() async {
    if (!kBetaWelcomeEnabled) return;
    final user = SupabaseService.instance.client.auth.currentUser;
    final uid = user?.id;
    if (uid == null) return;
    final createdAtStr = user?.createdAt;
    final createdAt = createdAtStr != null
        ? DateTime.tryParse(createdAtStr)?.toUtc()
        : null;
    if (createdAt == null) return;
    final ageMinutes =
        DateTime.now().toUtc().difference(createdAt).inMinutes;
    if (ageMinutes > 10) return;

    final prefs = await SharedPreferences.getInstance();
    final key = 'beta_welcome_seen_$uid';
    if (prefs.getBool(key) == true) return;
    await prefs.setBool(key, true);
    if (!mounted) return;
    await Navigator.of(context).push(
      MaterialPageRoute(
        fullscreenDialog: true,
        builder: (_) => const BetaWelcomeScreen(),
      ),
    );
  }

  Future<void> _loadAvatar() async {
    try {
      final profile = await SupabaseService.instance.getRawMyProfile();
      if (!mounted) return;
      final url = profile?['avatar_url'] as String?;
      if (url != null && url.isNotEmpty) {
        setState(() => _avatarUrl = url);
      }
    } catch (_) {}
  }

  void _onAvatarChanged(String? newUrl) {
    if (newUrl != null && newUrl.isNotEmpty && newUrl != _avatarUrl) {
      setState(() => _avatarUrl = newUrl);
    }
  }

  List<Widget> get _screens => [
        RoutineScreen(resetToken: _routineResetToken),
        _visitedTabs.contains(1) ? const HomeScreen() : const SizedBox.shrink(),
        _visitedTabs.contains(2)
            ? AlimentacionScreen(resetToken: _alimentacionResetToken)
            : const SizedBox.shrink(),
        _visitedTabs.contains(3)
            ? ProfileScreen(
                initialUsername: username,
                initialBio: bio,
                onAvatarChanged: _onAvatarChanged,
              )
            : const SizedBox.shrink(),
      ];

  static const _tabNames = ['rutina', 'feed', 'nutricion', 'perfil'];

  void _onItemTapped(int index) {
    setState(() {
      final visited = !_visitedTabs.add(index);
      _selectedIndex = index;
      if (visited && index == 0) _routineResetToken++;
      if (visited && index == 2) _alimentacionResetToken++;
    });
    AnalyticsService.instance.tabChanged(_tabNames[index]);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: IndexedStack(
        index: _selectedIndex,
        children: _screens,
      ),
      bottomNavigationBar: CustomBottomNav(
        currentIndex: _selectedIndex,
        onTap: _onItemTapped,
        profileImageUrl: _avatarUrl,
      ),
    );
  }
}
