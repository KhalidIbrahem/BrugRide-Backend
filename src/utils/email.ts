import nodemailer from 'nodemailer';
import { config } from '../config';

const transporter = nodemailer.createTransport({
  host: config.smtp.host,
  port: config.smtp.port,
  secure: config.smtp.port === 465,
  auth: {
    user: config.smtp.user,
    pass: config.smtp.pass,
  },
});

export async function sendVerificationEmail(to: string, code: string): Promise<void> {
  if (config.nodeEnv === 'development' && !config.smtp.user) {
    console.log(`[DEV] Verification code for ${to}: ${code}`);
    return;
  }

  await transporter.sendMail({
    from: `"BrugRide" <${config.smtp.from}>`,
    to,
    subject: 'Your BrugRide verification code',
    text: `Your verification code is: ${code}\n\nThis code expires in ${config.code.expiryMinutes} minutes.\n\nIf you didn't request this, please ignore this email.`,
    html: `
      <div style="font-family: sans-serif; max-width: 400px; margin: 0 auto; padding: 32px;">
        <h2 style="color: #1a1a1a; margin-bottom: 8px;">BrugRide</h2>
        <p style="color: #666; margin-bottom: 24px;">Enter this code to verify your email:</p>
        <div style="background: #f5f5f5; border-radius: 12px; padding: 24px; text-align: center; margin-bottom: 24px;">
          <span style="font-size: 32px; font-weight: 700; letter-spacing: 8px; color: #1a1a1a;">${code}</span>
        </div>
        <p style="color: #999; font-size: 13px;">This code expires in ${config.code.expiryMinutes} minutes. If you didn't request this, ignore this email.</p>
      </div>
    `,
  });
}
