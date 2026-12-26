import { config, emailConfigured } from '../config';
import { sendVerificationEmail, verifyEmailConnection } from '../utils/email';

// Usage: npm run email:test -- you@example.com
async function main() {
  const to = process.argv[2];
  if (!to) throw new Error('Usage: npm run email:test -- you@example.com');
  if (!emailConfigured) throw new Error('Set SMTP_HOST, SMTP_USER, SMTP_PASS and EMAIL_FROM in .env first.');
  await verifyEmailConnection();
  console.log(`Signed in to ${config.smtp.host}.`);
  await sendVerificationEmail(to, '123456');
  console.log(`Test email accepted for ${to}. Check the inbox and the spam folder.`);
}

main().catch((err) => {
  console.error(`Email test failed: ${err.message}`);
  process.exit(1);
});
