import nodemailer from 'nodemailer';
import { company, config, emailConfigured } from '../config';

const transporter = nodemailer.createTransport({
  host: config.smtp.host,
  port: config.smtp.port,
  secure: config.smtp.port === 465,
  requireTLS: config.smtp.port !== 465,
  auth: { user: config.smtp.user, pass: config.smtp.pass },
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 15_000,
});

export const verifyEmailConnection = () => transporter.verify();

/** Makes text from customers and drivers safe to place inside an email or a web page. */
export const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (ch) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!
));

type Mail = { to: string | string[]; subject: string; text: string; html: string; replyTo?: string };

/** Returns how the message went out: by email, or (development only) to the server console. */
export async function sendMail(mail: Mail): Promise<'email' | 'console'> {
  if (!emailConfigured) {
    if (config.isProduction) throw new Error('Email is not configured');
    console.log(`[DEV] Email to ${[mail.to].flat().join(', ')}: ${mail.subject}\n${mail.text}\n`);
    return 'console';
  }
  const info = await transporter.sendMail({
    from: { name: company.name, address: config.smtp.from },
    to: mail.to,
    replyTo: mail.replyTo,
    subject: mail.subject.replace(/[\r\n]+/g, ' ').slice(0, 200),
    text: mail.text,
    html: mail.html,
  });
  if (info.rejected?.length) {
    console.error('SMTP rejected recipient(s):', { rejected: info.rejected, response: info.response, subject: mail.subject });
  }
  return 'email';
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retries background notification emails on transient SMTP errors (timeouts, brief relay hiccups). Permanent 5xx errors are not retried. */
export async function sendMailWithRetry(mail: Mail, delaysMs = [0, 2_000, 6_000]): Promise<'email' | 'console'> {
  let lastErr: unknown;
  for (let i = 0; i < delaysMs.length; i++) {
    if (delaysMs[i] > 0) await wait(delaysMs[i]);
    try {
      return await sendMail(mail);
    } catch (err: any) {
      lastErr = err;
      const code = Number(err?.responseCode);
      if (Number.isFinite(code) && code >= 500 && code < 600) {
        throw err;
      }
    }
  }
  throw lastErr;
}

/** The frame every BrugRide email shares. `body` must already be safe HTML. */
export const emailLayout = (body: string) => `
  <div style="font-family: Helvetica, Arial, sans-serif; max-width: 460px; margin: 0 auto; padding: 32px; color: #171717;">
    <h2 style="color: #090a0d; margin: 0 0 16px;">Brug<span style="color: #d97706;">Ride</span></h2>
    ${body}
    <p style="color: #737373; font-size: 13px; margin-top: 28px;">
      BrugRide · ${esc(company.address)} · <a href="tel:${company.phone}" style="color: #737373;">${company.phoneDisplay}</a>
    </p>
  </div>`;

export async function sendVerificationEmail(to: string, code: string): Promise<'email' | 'console'> {
  if (!emailConfigured && !config.isProduction) {
    console.log(`[DEV] Verification code for ${to}: ${code}`);
    return 'console';
  }
  return sendMailWithRetry({
    to,
    subject: `${code} is your BrugRide code`,
    text: `Your BrugRide verification code is: ${code}\n\nIt expires in ${config.code.expiryMinutes} minutes.\n\nIf you didn't request this, you can ignore this email.`,
    html: emailLayout(`
      <p style="color: #525252; margin: 0 0 24px;">Enter this code in the app to sign in:</p>
      <div style="background: #090a0d; border-radius: 12px; padding: 24px; text-align: center; margin-bottom: 24px;">
        <span style="font-size: 32px; font-weight: 700; letter-spacing: 8px; color: #f59e0b;">${esc(code)}</span>
      </div>
      <p style="color: #737373; font-size: 13px;">It expires in ${config.code.expiryMinutes} minutes. If you didn't request this, you can ignore this email.</p>`),
  }, [0, 1_500]);
}
