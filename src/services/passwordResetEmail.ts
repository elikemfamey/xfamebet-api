import { env } from '../config/env';

export function passwordResetEmailAvailable(): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

const smtpOptions = {
  host: env.SMTP_HOST,
  port: env.SMTP_PORT,
  secure: env.SMTP_PORT === 465,
  requireTLS: env.SMTP_PORT !== 465,
  auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
  connectionTimeout: 8000,
  greetingTimeout: 8000,
  socketTimeout: 10000,
};

// Nodemailer is CommonJS. Keep the SMTP interface this service uses local.
const nodemailer = require('nodemailer') as {
  createTransport(options: typeof smtpOptions): {
    sendMail(message: { from: string; to: string; subject: string; text: string }): Promise<{ accepted: unknown[] }>;
  };
};
const transport = nodemailer.createTransport(smtpOptions);

export async function sendPasswordResetEmail(recipient: string, code: string): Promise<void> {
  const result = await transport.sendMail({
    from: env.SMTP_FROM,
    to: recipient,
    subject: 'Your PrimeWin password reset code',
    text: `Your password reset code is ${code}. It expires in 10 minutes. If you did not ask to reset your password, you can ignore this email.`,
  });
  if (!result.accepted.length) throw new Error('SMTP did not accept the password reset email');
}
