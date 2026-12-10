/**
 * Serverless function (Vercel) — validates & filters project inquiry submissions
 * before forwarding legitimate inquiries to the configured Google Form.
 *
 * Keeping the Google Form URL and entry IDs server-side prevents bots from
 * scraping the endpoint from the client bundle and posting directly.
 *
 * Optional environment variables (Vercel):
 * - GOOGLE_FORM_URL            (override formResponse URL — recommended after rotating old form)
 * - GOOGLE_FORM_ENTRY_NAME     (default: entry.429560998)
 * - GOOGLE_FORM_ENTRY_EMAIL    (default: entry.1763658554)
 * - GOOGLE_FORM_ENTRY_MOBILE   (default: entry.387365061)
 * - GOOGLE_FORM_ENTRY_DOMAIN   (default: entry.833238667)
 * - GOOGLE_FORM_ENTRY_DETAILS  (default: entry.1292918307)
 * - TURNSTILE_SECRET_KEY       (optional Cloudflare Turnstile server-side verification)
 */

const DEFAULT_GOOGLE_FORM_URL =
  'https://docs.google.com/forms/d/e/1FAIpQLSd_pr1BlGWrfvcKoMpDN3vmhYHB9IY0BNdxD3RVT35_L6CFZA/formResponse';

const ALLOWED_DOMAINS = new Set([
  'Website Development',
  'Mobile App Development',
  'Automation Tools',
  'AI & Machine Learning',
  'AI/ML Training & Education',
]);

const DOMAIN_ALIASES: Record<string, string> = {
  'Automation & AI Engineering': 'Automation Tools',
  'Website & Web App Development': 'Website Development',
  'AI / LLM / MCP Engineering': 'AI & Machine Learning',
  'AI/ML & Python Training': 'AI/ML Training & Education',
};

const INDIAN_MOBILE_REGEX = /^(?:\+91[\s-]?)?[6-9][0-9]{9}$/;
const INTERNATIONAL_MOBILE_REGEX = /^\+(?:[1-8]|9[02-9])(?:[\s-]?[0-9]){7,14}$/;
const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 5;
const MIN_HUMAN_SUBMIT_MS = 2000;
const MAX_FORM_AGE_MS = 24 * 60 * 60 * 1000;

const ipSubmissions = new Map<string, number[]>();

interface InquiryRequestBody {
  name?: unknown;
  email?: unknown;
  mobile?: unknown;
  projectScope?: unknown;
  message?: unknown;
  source?: unknown;
  website?: unknown;
  loadedAt?: unknown;
  submittedAt?: unknown;
  interacted?: unknown;
  turnstileToken?: unknown;
}

interface VercelReq {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
}

interface VercelRes {
  status: (code: number) => { json: (data: unknown) => void };
}

function getClientIp(req: VercelReq): string {
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return forwarded[0].split(',')[0].trim();
  }
  const realIp = req.headers?.['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip: string, now: number): boolean {
  const recent = (ipSubmissions.get(ip) ?? []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
    ipSubmissions.set(ip, recent);
    return true;
  }
  recent.push(now);
  ipSubmissions.set(ip, recent);

  if (ipSubmissions.size > 1000) {
    for (const [key, timestamps] of ipSubmissions.entries()) {
      const valid = timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
      if (valid.length === 0) ipSubmissions.delete(key);
      else ipSubmissions.set(key, valid);
    }
  }

  return false;
}

function looksLikeGibberish(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  const tokens = trimmed.match(/[A-Za-z]+/g) ?? [];
  for (const token of tokens) {
    if (token.length >= 10) {
      const lowerToUpper = token.match(/[a-z][A-Z]/g)?.length ?? 0;
      if (lowerToUpper >= 3) return true;
    }

    if (token.length >= 12) {
      let caseTransitions = 0;
      for (let i = 1; i < token.length; i += 1) {
        const prevUpper = token[i - 1] >= 'A' && token[i - 1] <= 'Z';
        const currUpper = token[i] >= 'A' && token[i] <= 'Z';
        if (prevUpper !== currUpper) caseTransitions += 1;
      }
      if (caseTransitions >= 5) return true;
    }

    if (/[bcdfghjklmnpqrstvwxyzBCDFGHJKLMNPQRSTVWXYZ]{6,}/.test(token)) {
      return true;
    }
  }

  if (trimmed.length >= 12 && !trimmed.includes(' ') && /^[A-Za-z]+$/.test(trimmed)) {
    const vowelCount = trimmed.match(/[aeiouAEIOU]/g)?.length ?? 0;
    if (vowelCount / trimmed.length < 0.15) return true;
  }

  return false;
}

function isSuspiciousEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  if (!EMAIL_REGEX.test(normalized)) return true;

  const atIndex = normalized.lastIndexOf('@');
  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);

  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    const dotCount = (local.match(/\./g) ?? []).length;
    if (dotCount >= 3 || local.includes('..')) return true;
  }

  return false;
}

function isValidMobileNumber(mobile: string): boolean {
  const normalized = mobile.trim();
  return INDIAN_MOBILE_REGEX.test(normalized) || INTERNATIONAL_MOBILE_REGEX.test(normalized);
}

async function verifyTurnstile(token: string, remoteIp: string): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true;
  if (!token) return false;

  const params = new URLSearchParams();
  params.append('secret', secret);
  params.append('response', token);
  if (remoteIp && remoteIp !== 'unknown') {
    params.append('remoteip', remoteIp);
  }

  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });

  if (!res.ok) return false;
  const data = (await res.json()) as { success?: boolean };
  return Boolean(data.success);
}

export default async function handler(req: VercelReq, res: VercelRes) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    let body: InquiryRequestBody;
    if (typeof req.body === 'string') {
      try {
        body = JSON.parse(req.body) as InquiryRequestBody;
      } catch {
        return res.status(400).json({ error: 'Invalid JSON payload' });
      }
    } else if (req.body && typeof req.body === 'object') {
      body = req.body as InquiryRequestBody;
    } else {
      return res.status(400).json({ error: 'Invalid request payload' });
    }

    // Silent drop if honeypot field was filled by an automated bot.
    if (typeof body.website === 'string' && body.website.trim().length > 0) {
      return res.status(200).json({ ok: true });
    }

    const now = Date.now();
    const clientIp = getClientIp(req);
    if (isRateLimited(clientIp, now)) {
      return res.status(429).json({
        error: 'Too many submissions. Please wait a few minutes or contact us directly.',
      });
    }

    const loadedAt = typeof body.loadedAt === 'number' ? body.loadedAt : NaN;
    const submittedAt = typeof body.submittedAt === 'number' ? body.submittedAt : NaN;
    const elapsed = submittedAt - loadedAt;
    if (
      body.interacted !== true ||
      !Number.isFinite(elapsed) ||
      elapsed < MIN_HUMAN_SUBMIT_MS ||
      elapsed > MAX_FORM_AGE_MS
    ) {
      return res.status(400).json({
        error: 'Submission check failed. Please review your details and try again.',
      });
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const mobile = typeof body.mobile === 'string' ? body.mobile.trim() : '';
    const projectScope = typeof body.projectScope === 'string' ? body.projectScope.trim() : '';
    const message = typeof body.message === 'string' ? body.message.trim() : '';

    if (
      name.length < 2 ||
      name.length > 80 ||
      /https?:\/\/|www\./i.test(name) ||
      !/[A-Za-z]{2}/.test(name) ||
      looksLikeGibberish(name)
    ) {
      return res.status(400).json({ error: 'Please enter a valid full name or organization name.' });
    }

    if (!EMAIL_REGEX.test(email) || email.length > 120 || isSuspiciousEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    if (!isValidMobileNumber(mobile)) {
      return res.status(400).json({
        error: 'Please enter a valid Indian mobile number or international number with country code.',
      });
    }

    if (message.length > 3000 || (message && looksLikeGibberish(message))) {
      return res.status(400).json({
        error: 'Please enter a clear description of your project requirements.',
      });
    }

    if (process.env.TURNSTILE_SECRET_KEY) {
      const token = typeof body.turnstileToken === 'string' ? body.turnstileToken.trim() : '';
      const turnstileOk = await verifyTurnstile(token, clientIp);
      if (!turnstileOk) {
        return res.status(403).json({
          error: 'Security verification failed. Please complete the check and try again.',
        });
      }
    }

    const formUrl = process.env.GOOGLE_FORM_URL || DEFAULT_GOOGLE_FORM_URL;
    const entryName = process.env.GOOGLE_FORM_ENTRY_NAME || 'entry.429560998';
    const entryEmail = process.env.GOOGLE_FORM_ENTRY_EMAIL || 'entry.1763658554';
    const entryMobile = process.env.GOOGLE_FORM_ENTRY_MOBILE || 'entry.387365061';
    const entryDomain = process.env.GOOGLE_FORM_ENTRY_DOMAIN || 'entry.833238667';
    const entryDetails = process.env.GOOGLE_FORM_ENTRY_DETAILS || 'entry.1292918307';

    const formBody = new URLSearchParams();
    formBody.append(entryName, name);
    formBody.append(entryEmail, email);
    formBody.append(entryMobile, mobile);

    const normalizedDomain = DOMAIN_ALIASES[projectScope] ?? projectScope;
    if (ALLOWED_DOMAINS.has(normalizedDomain)) {
      formBody.append(entryDomain, normalizedDomain);
    }

    formBody.append(entryDetails, message);

    const googleRes = await fetch(formUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: formBody.toString(),
    });

    if (!googleRes.ok) {
      console.error('[/api/inquiry] Google Form rejected submission:', googleRes.status);
      return res.status(502).json({
        error: 'Unable to record inquiry right now. Please try again or email d2developerss@gmail.com.',
      });
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[/api/inquiry] error:', err);
    return res.status(500).json({ error: 'Failed to submit inquiry. Please try again later.' });
  }
}
