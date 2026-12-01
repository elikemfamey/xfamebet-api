import nodemailer from 'nodemailer';
import { env } from '../config/env';

export function passwordResetEmailAvailable(): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

const transport = nodemailer.createTransport({
  host: env.SMTP_HOST,
  port: env.SMTP_PORT,
  secure: env.SMTP_PORT === 465,
  requireTLS: env.SMTP_PORT !== 465,
  auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
  connectionTimeout: 8000,
  greetingTimeout: 8000,
  socketTimeout: 10000,
});

export async function sendPasswordResetEmail(recipient: string, code: string): Promise<void> {
  const result = await transport.sendMail({
    from: env.SMTP_FROM,
    to: recipient,
    subject: 'Your PrimeWin password reset code',
    text: `Your password reset code is ${code}. It expires in 10 minutes. If you did not ask to reset your password, you can ignore this email.`,
  });
  if (!result.accepted.length) throw new Error('SMTP did not accept the password reset email');
}
