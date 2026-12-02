import 'package:flutter/foundation.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'subscription_service.dart';

class AITrainerConfig {
  final String trainerName;
  final String avatarId;
  final String tone;
  final String focus;

  const AITrainerConfig({
    required this.trainerName,
    required this.avatarId,
    required this.tone,
    required this.focus,
  });

  factory AITrainerConfig.defaults() => const AITrainerConfig(
        trainerName: 'Coach',
        avatarId: 'avatar_1',
        tone: 'motivador',
        focus: 'ambos',
      );

  factory AITrainerConfig.fromRow(Map<String, dynamic> r) => AITrainerConfig(
        trainerName: (r['trainer_name'] as String?) ?? 'Coach',
        avatarId: (r['avatar_id'] as String?) ?? 'avatar_1',
        tone: (r['tone'] as String?) ?? 'motivador',
        focus: (r['focus'] as String?) ?? 'ambos',
      );
}

class AITrainerService {
  static final AITrainerService instance = AITrainerService._();
  AITrainerService._();

  static const int dailyMessageLimit = 10;

  final _client = Supabase.instance.client;
  String? get _uid => _client.auth.currentUser?.id;

  Future<AITrainerConfig?> getConfig() async {
    final uid = _uid;
    if (uid == null) return null;
    try {
      final row = await _client
          .from('ai_trainer_config')
          .select('trainer_name, avatar_id, tone, focus')
          .eq('user_id', uid)
          .maybeSingle();
      if (row == null) return null;
      return AITrainerConfig.fromRow(Map<String, dynamic>.from(row));
    } catch (_) {
      return null;
    }
  }

  Future<void> saveConfig({
    required String name,
    required String avatarId,
    required String tone,
    required String focus,
  }) async {
    final uid = _uid;
    if (uid == null) return;
    await _client.from('ai_trainer_config').upsert({
      'user_id': uid,
      'trainer_name': name,
      'avatar_id': avatarId,
      'tone': tone,
      'focus': focus,
      'updated_at': DateTime.now().toUtc().toIso8601String(),
    }, onConflict: 'user_id');
  }

  Future<List<Map<String, dynamic>>> getMessages({int limit = 50}) async {
    final uid = _uid;
    if (uid == null) return [];
    try {
      final rows = await _client
          .from('ai_trainer_messages')
          .select('id, role, content, message_type, created_at')
          .eq('user_id', uid)
          .order('created_at', ascending: false)
          .limit(limit);
      final list = List<Map<String, dynamic>>.from(rows);
      return list.reversed.toList();
    } catch (e) {
      debugPrint('AITrainerService.getMessages error: $e');
      return [];
    }
  }

  /// Devuelve un error visible o null cuando el coach guardó su respuesta.
  Future<String?> sendMessage(String content) async {
    if (_uid == null) return 'Inicia sesión para hablar con el coach.';
    try {
      final result = await _client.functions.invoke(
        'ai-trainer-chat',
        body: {'content': content},
      );
      final data = result.data;
      if (result.status == 200 && data is Map &&
          data['ok'] == true && data['assistant_message'] is String &&
          (data['assistant_message'] as String).trim().isNotEmpty) {
        return null;
      }
      return _sendError(result.status);
    } on FunctionException catch (error) {
      return _sendError(error.status);
    } catch (_) {
      return _sendError(0);
    }
  }

  String _sendError(int status) => switch (status) {
        401 => 'Inicia sesión para hablar con el coach.',
        403 => 'Necesitas Premium para chatear con el coach.',
        429 => 'Alcanzaste el límite del coach. Intenta más tarde.',
        _ => 'El coach no pudo responder. Revisa el chat o intenta más tarde.',
      };

  Future<int> dailyMessagesUsed() async {
    final uid = _uid;
    if (uid == null) return 0;
    final now = DateTime.now().toUtc();
    final startOfDay = DateTime.utc(now.year, now.month, now.day);
    try {
      final rows = await _client
          .from('ai_trainer_messages')
          .select('id')
          .eq('user_id', uid)
          .eq('role', 'user')
          .eq('message_type', 'chat')
          .gte('created_at', startOfDay.toIso8601String());
      return (rows as List).length;
    } catch (_) {
      return 0;
    }
  }

  Future<bool> canSendMessage() async {
    final tier = await SubscriptionService.instance.currentTier();
    if (tier != SubscriptionTier.premium) return false;
    final used = await dailyMessagesUsed();
    return used < dailyMessageLimit;
  }
}
