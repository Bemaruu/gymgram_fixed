// sentry.ts — cliente mínimo de Sentry para Deno edge functions.
//
// Usa el endpoint `envelope` de Sentry directamente via fetch (sin npm).
// Si SENTRY_DSN no está seteado, captureException es no-op (no rompe nada).
//
// Setup:
//   1. Crear proyecto Deno en https://sentry.io
//   2. Copiar el DSN completo (forma: https://PUBKEY@oXXXX.ingest.sentry.io/PROJECT_ID)
//   3. supabase secrets set SENTRY_DSN="https://..."
//
// Uso en una edge:
//   import { captureException } from '../_shared/sentry.ts';
//   try { ... }
//   catch (e) {
//     captureException(e, { fn: 'generate-nutrition-plan', user_id: user.id });
//     return errorResponse(...);
//   }

const SENTRY_DSN = Deno.env.get('SENTRY_DSN')?.trim() ?? '';

type ParsedDsn = {
  host: string;
  projectId: string;
  publicKey: string;
};

function parseDsn(dsn: string): ParsedDsn | null {
  try {
    const u = new URL(dsn);
    const projectId = u.pathname.replace(/^\/+/, '');
    return { host: u.host, projectId, publicKey: u.username };
  } catch {
    return null;
  }
}

const PARSED = SENTRY_DSN ? parseDsn(SENTRY_DSN) : null;

/**
 * Envía el error a Sentry sin bloquear. Si no hay DSN o Sentry rechaza,
 * cae en console.error (igual que antes). NUNCA tira error — observabilidad
 * no debe romper el request.
 */
export function captureException(
  err: unknown,
  context: Record<string, unknown> = {},
): void {
  if (!PARSED) {
    console.error('[sentry disabled]', err, context);
    return;
  }

  const error = err instanceof Error ? err : new Error(String(err));
  const eventId = crypto.randomUUID().replace(/-/g, '');
  const now = Date.now() / 1000;

  const envelopeHeader = JSON.stringify({
    event_id: eventId,
    sent_at: new Date().toISOString(),
    dsn: SENTRY_DSN,
  });
  const itemHeader = JSON.stringify({ type: 'event' });
  const event = JSON.stringify({
    event_id: eventId,
    timestamp: now,
    platform: 'deno',
    level: 'error',
    environment: Deno.env.get('SENTRY_ENV') ?? 'production',
    tags: context,
    exception: {
      values: [
        {
          type: error.name || 'Error',
          value: error.message,
          stacktrace: error.stack
            ? { frames: parseStack(error.stack) }
            : undefined,
        },
      ],
    },
  });
  const payload = `${envelopeHeader}\n${itemHeader}\n${event}\n`;

  const url =
    `https://${PARSED.host}/api/${PARSED.projectId}/envelope/?sentry_key=${PARSED.publicKey}&sentry_version=7`;

  // Fire-and-forget. No await (no bloquear la respuesta al usuario).
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-sentry-envelope' },
    body: payload,
  }).catch((e) => {
    console.error('[sentry fetch failed]', e);
  });
}

function parseStack(stack: string) {
  return stack
    .split('\n')
    .slice(1, 20)
    .map((line) => {
      const m = /at (?:(.+?) )?\(?(.+?):(\d+):(\d+)\)?/.exec(line.trim());
      if (!m) return { filename: line.trim() };
      return {
        function: m[1] ?? '<anonymous>',
        filename: m[2],
        lineno: parseInt(m[3], 10),
        colno: parseInt(m[4], 10),
        in_app: !m[2].includes('deno.land') && !m[2].includes('esm.sh'),
      };
    });
}
