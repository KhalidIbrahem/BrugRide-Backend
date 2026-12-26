import nodemailer from 'nodemailer';
import { config, emailConfigured } from '../config';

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

/** Returns how the code was delivered: by email, or (development only) to the server console. */
export async function sendVerificationEmail(to: string, code: string): Promise<'email' | 'console'> {
  if (!emailConfigured) {
    if (config.isProduction) throw new Error('Email is not configured');
    console.log(`[DEV] Verification code for ${to}: ${code}`);
    return 'console';
  }

  await transporter.sendMail({
    from: { name: 'BrugRide', address: config.smtp.from },
    to,
    subject: `${code} is your BrugRide code`,
    text: `Your BrugRide verification code is: ${code}\n\nIt expires in ${config.code.expiryMinutes} minutes.\n\nIf you didn't request this, you can ignore this email.`,
    html: `
      <div style="font-family: Helvetica, Arial, sans-serif; max-width: 420px; margin: 0 auto; padding: 32px;">
        <h2 style="color: #090a0d; margin: 0 0 8px;">Brug<span style="color: #d97706;">Ride</span></h2>
        <p style="color: #525252; margin: 0 0 24px;">Enter this code in the app to sign in:</p>
        <div style="background: #090a0d; border-radius: 12px; padding: 24px; text-align: center; margin-bottom: 24px;">
          <span style="font-size: 32px; font-weight: 700; letter-spacing: 8px; color: #f59e0b;">${code}</span>
        </div>
        <p style="color: #737373; font-size: 13px;">It expires in ${config.code.expiryMinutes} minutes. If you didn't request this, you can ignore this email.</p>
      </div>
    `,
  });
  return 'email';
}
