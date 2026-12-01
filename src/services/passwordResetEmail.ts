import { env } from '../config/env';

export function passwordResetEmailAvailable(): boolean {
  return Boolean(env.SUPABASE_URL && env.PASSWORD_RESET_EMAIL_RELAY_SECRET.length >= 32);
}

export async function sendPasswordResetEmail(recipient: string, code: string): Promise<void> {
  if (!passwordResetEmailAvailable()) throw new Error('Password reset email relay is not configured');
  const url = new URL('/functions/v1/password-reset-email', env.SUPABASE_URL);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.PASSWORD_RESET_EMAIL_RELAY_SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ recipient, code }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Password reset email relay returned HTTP ${response.status}`);
}
