import { timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import nodemailer from 'npm:nodemailer@8.0.11';

const relaySecret = Deno.env.get('PASSWORD_RESET_EMAIL_RELAY_SECRET') ?? '';
const smtpUser = Deno.env.get('SMTP_USER') ?? '';
const smtpPass = Deno.env.get('SMTP_PASS') ?? '';
const smtpFrom = Deno.env.get('SMTP_FROM') || smtpUser;
const expectedAuthorization = Buffer.from(`Bearer ${relaySecret}`);
const transport = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 465,
  secure: true,
  auth: { user: smtpUser, pass: smtpPass },
  connectionTimeout: 5000,
  greetingTimeout: 5000,
  socketTimeout: 7000,
});

Deno.serve(async (request) => {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });

  const authorization = Buffer.from(request.headers.get('Authorization') ?? '');
  if (relaySecret.length < 32 || authorization.length !== expectedAuthorization.length ||
      !timingSafeEqual(authorization, expectedAuthorization)) {
    return new Response(null, { status: 401 });
  }
  if (!smtpUser || !smtpPass) return new Response(null, { status: 503 });

  const input = await request.json().catch(() => null);
  const recipient = input?.recipient;
  const code = input?.code;
  if (typeof recipient !== 'string' || recipient.length > 254 ||
      !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(recipient) ||
      typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    return new Response(null, { status: 400 });
  }

  try {
    const result = await transport.sendMail({
      from: smtpFrom,
      to: [{ address: recipient, name: '' }],
      subject: 'Your PrimeWin password reset code',
      text: `Your password reset code is ${code}. It expires in 10 minutes. If you did not ask to reset your password, you can ignore this email.`,
    });
    if (!result.accepted.length) return new Response(null, { status: 502 });
    return new Response(null, { status: 204 });
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error('Password reset email SMTP failure', typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : 'unknown');
    return new Response(null, { status: 502 });
  }
});
