const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Rejects NUL (\x00) and non-printable C0/DEL control characters (keeps \t, \n, \r for multi-line text). */
const TEXT_CTRL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
/** Rejects NUL and ALL ASCII control characters (including CR/LF/TAB) for single-line fields like email. */
const ANY_CTRL = /[\x00-\x1F\x7F]/;

const URL_OR_MARKUP = /(?:https?:\/\/|www\.|<\/?[a-z][^>]*>)/i;

const SEQ_ASC = '01234567890123456789';
const SEQ_DESC = '98765432109876543210';

const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'mailinator.net', 'mailinator.org', 'mailinator2.com', 'mailnator.com',
  'guerrillamail.com', 'guerrillamail.org', 'guerrillamail.net', 'guerrillamail.biz',
  'guerrillamail.de', 'guerrillamail.info', 'guerrillamailblock.com', 'grr.la',
  'pokemail.net', 'spam4.me', 'sharklasers.com',
  'tempmail.com', 'tempmail.net', 'tempmail.org', 'tempmail.de', 'tempmail.io',
  'tempmail.plus', 'tempmailo.com', 'tempmailaddress.com', 'tempail.com',
  'tempemail.net', 'tempmailer.com', 'tmpmail.org', 'tmpmail.net',
  'temp-mail.org', 'temp-mail.io', 'temp-mail.ru', 'temp-mail.de', 'temp-mail.com',
  '10minutemail.com', '10minutemail.net', '10minutemail.org', '10minutemail.co.uk',
  '10minutemail.de', '10minemail.com', 'minuteinbox.com',
  'yopmail.com', 'yopmail.fr', 'yopmail.net', 'cool.fr.nf', 'jetable.fr.nf',
  'nospam.ze.tc', 'nomail.xl.cx', 'mega.zik.dj', 'speed.1s.fr', 'courriel.fr.nf',
  'moncourrier.fr.nf', 'monemail.fr.nf', 'monmail.fr.nf', 'jetable.org',
  'trashmail.com', 'trashmail.net', 'trashmail.org', 'trashmail.me',
  'trashmail.io', 'trashmail.de', 'trashmail.at', 'trash-mail.com',
  'trash-mail.at', 'trash-mail.de', 'mytrashmail.com',
  'throwawaymail.com', 'throwaway.email',
  'getnada.com', 'nada.email', 'nada.ltd',
  'mohmal.com', 'mohmal.im', 'mohmal.in', 'mohmal.tech',
  'dispostable.com', 'maildrop.cc', 'fakeinbox.com', 'fakemailgenerator.com',
  'emailfake.com', 'burnermail.io', 'mailnesia.com', 'tempinbox.com',
  'temp-inbox.com', 'dropmail.me', 'mintemail.com', 'mailcatch.com',
  'spamgourmet.com', 'spamgourmet.net', 'spamgourmet.org',
  'binkmail.com', 'bobmail.info', 'chammy.info', 'devnullmail.com',
  'dodgeit.com', 'dodgit.com', 'e4ward.com', 'emailondeck.com',
  'filzmail.com', 'getairmail.com', 'harakirimail.com', 'inboxalias.com',
  'mailexpire.com', 'mailforspam.com', 'mailmoat.com', 'mailnull.com',
  'meltmail.com', 'mytemp.email', 'nowmymail.com', 'pookmail.com',
  'spambox.us', 'spamex.com', 'spamfree24.org', 'spamherelots.com',
  'spamhole.com', 'spaml.com', 'spammotel.com', 'spamslicer.com', 'spamspot.com',
  'wegwerfmail.de', 'wegwerfmail.net', 'wegwerfmail.org', 'crazymailing.com',
]);

const DISPOSABLE_FAMILY = /(?:^|\.)(?:guerrillamail|tempmail|temp-mail|10minutemail|trashmail|throwawaymail)\.[a-z0-9.-]+$/i;

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

export const isText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max && !TEXT_CTRL.test(v);

export const isEmail = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length <= 254 &&
  !ANY_CTRL.test(v) &&
  /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]{2,}$/.test(v);

export const isPhone = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  const trimmed = v.trim();
  if (!/^[+0-9 ()./-]{7,50}$/.test(trimmed)) return false;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return false;
  // Reject all-identical digits (0000000, 1111111) or 7+ repeated identical digits (+32 0000000)
  if (/^(\d)\1+$/.test(digits) || /(\d)\1{6,}/.test(digits)) return false;
  // Reject obvious sequential fake numbers (12345678, 01234567, 98765432)
  if (SEQ_ASC.includes(digits) || SEQ_DESC.includes(digits)) return false;
  return true;
};

export const isCoord = (lat: unknown, lng: unknown): boolean =>
  typeof lat === 'number' && typeof lng === 'number' &&
  Number.isFinite(lat) && Number.isFinite(lng) &&
  Math.abs(lat) <= 90 && Math.abs(lng) <= 180 &&
  !(lat === 0 && lng === 0);

export const containsUrlOrMarkup = (v: unknown): boolean =>
  typeof v === 'string' && URL_OR_MARKUP.test(v);

/** Normalizes an email address for anti-abuse deduplication (strips dots and +tags on Gmail/Googlemail). */
export function canonicalEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at <= 0) return normalized;
  let local = normalized.slice(0, at);
  let domain = normalized.slice(at + 1);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    domain = 'gmail.com';
    const plus = local.indexOf('+');
    if (plus !== -1) local = local.slice(0, plus);
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

export function isDisposableEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at <= 0) return false;
  const domain = normalized.slice(at + 1);
  if (DISPOSABLE_DOMAINS.has(domain)) return true;
  if (DISPOSABLE_FAMILY.test(domain)) return true;
  // Catch subdomains of known disposable providers (e.g., sub.mailinator.com)
  const parts = domain.split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    if (DISPOSABLE_DOMAINS.has(parts.slice(i).join('.'))) return true;
  }
  return false;
}
