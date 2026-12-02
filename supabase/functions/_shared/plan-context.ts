/** Makes old plans ineligible when their inputs or validation rules change. */
export async function planContextKey(version: string, data: unknown): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify([version, data]));
  const hash = await crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
