// usage.ts — tope duro de costo IA por usuario/mes + burst por minuto.
//
// Registra cada invocación en ai_usage_events (vía service role) y lanza
// UsageCapError si el usuario superó el cap del mes calendario o si está
// disparando llamadas en ráfaga (scripts/abuse). Red de seguridad contra
// abuso/scripts que dispararían costo de IA sin control.

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Cap global mensual de TODAS las llamadas IA por usuario. Generoso: un Premium
// intensivo (≈310 chat + 60 post-entreno + 4 check-ins + algunas generaciones)
// ronda 380/mes, así que 800 nunca afecta a un usuario legítimo y corta el
// abuso a tiempo.
export const GLOBAL_MONTHLY_CAP = 800;

// Burst máximo por minuto por usuario (across TODAS las edges IA). Un uso
// legítimo intenso rara vez pasa de 5-6/min (chat consecutivo). 15/min deja
// margen y bloquea scripts que spameen el endpoint.
export const BURST_LIMIT_PER_MINUTE = 15;

export class UsageCapError extends Error {
  constructor(public used: number, public cap: number) {
    super(`Monthly AI usage cap reached (${used}/${cap})`);
    this.name = 'UsageCapError';
  }
}

export class BurstLimitError extends Error {
  constructor(public used: number, public limit: number) {
    super(`Burst limit reached (${used}/${limit} in last 60s)`);
    this.name = 'BurstLimitError';
  }
}

/**
 * Chequea burst por minuto sin registrar evento. Útil para edges que tienen
 * su propio contador (scan-food) y solo quieren protección contra ráfagas.
 */
export async function enforceBurstLimit(
  supabase: SupabaseClient,
  userId: string,
  limit: number = BURST_LIMIT_PER_MINUTE,
): Promise<void> {
  const minuteAgo = new Date(Date.now() - 60_000).toISOString();
  const { count, error } = await supabase
    .from('ai_usage_events')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .gte('created_at', minuteAgo);
  if (error) throw new Error('Could not verify burst limit');
  if ((count ?? 0) >= limit) throw new BurstLimitError(count ?? 0, limit);
}

/**
 * Verifica el cap mensual + burst por minuto y registra el evento. Llamar
 * antes de pegarle a OpenAI/Gemini. Lanza UsageCapError o BurstLimitError
 * (ambos deben traducirse a 429 en el handler).
 */
export async function enforceMonthlyCap(
  supabase: SupabaseClient,
  userId: string,
  fn: string,
  cap: number = GLOBAL_MONTHLY_CAP,
): Promise<void> {
  const start = new Date();
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);

  const { count, error: countError } = await supabase
    .from('ai_usage_events')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .gte('created_at', start.toISOString());

  if (countError || count == null) throw new Error('Could not verify monthly AI quota');
  const used = count;
  if (used >= cap) throw new UsageCapError(used, cap);

  // Burst por minuto: protege contra scripts aunque el cap mensual esté lejos.
  await enforceBurstLimit(supabase, userId);

  const { error: insertError } = await supabase.from('ai_usage_events').insert({ user_id: userId, fn });
  if (insertError) throw new Error('Could not register AI usage');
}
