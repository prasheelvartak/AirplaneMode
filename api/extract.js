/**
 * Vercel Serverless API Route: /api/extract
 * Hardened server-side Gemini proxy for flight extraction (images, PDFs, text).
 *
 * Protections:
 * 1. GEMINI_API_KEY stays strictly server-side (never returned to client).
 * 2. Origin allowlist (no wildcard CORS `*`).
 * 3. Verifies caller's Firebase ID token when FIREBASE_API_KEY is configured,
 *    blocking unauthenticated anonymous bots from burning Gemini quota.
 * 4. Strict payload size & MIME allowlist (images + native PDF).
 * 5. Per-user & per-IP sliding-window rate limits + optional ALERT_WEBHOOK_URL
 *    notifications on multi-user growth milestones or bot/rate-limit spikes.
 */

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'application/pdf'
]);

const MAX_TEXT_CHARS = 40000;
const MAX_BASE64_CHARS = 8_200_000; // ~6 MB decoded binary
const TEN_MIN_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Warm-instance in-memory rate limiters & user milestone tracker
const userWindow10m = new Map();
const userWindowDay = new Map();
const ipWindow10m = new Map();
const activeUidsToday = new Set();
const alertedMilestones = new Set();
let lastSpikeAlertAt = 0;

function getAllowedOrigins() {
  const fromEnv = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return new Set([
    'https://airmode.vercel.app',
    ...fromEnv
  ]);
}

function isAllowedOrigin(origin) {
  if (!origin) return true; // Same-origin requests without Origin header
  const allowed = getAllowedOrigins();
  if (allowed.has(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  if (process.env.VERCEL_URL && origin === `https://${process.env.VERCEL_URL}`) return true;
  return false;
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length > 0) {
    return xff.split(',')[0].trim();
  }
  return req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}

function recordAndCheckWindow(map, key, windowMs, limit) {
  const now = Date.now();
  const cutoff = now - windowMs;
  const timestamps = (map.get(key) || []).filter(ts => ts > cutoff);
  if (timestamps.length >= limit) {
    map.set(key, timestamps);
    const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
    return { allowed: false, count: timestamps.length, retryAfterSec };
  }
  timestamps.push(now);
  map.set(key, timestamps);
  // Prevent unbounded memory growth on long-lived warm instances
  if (map.size > 5000) {
    const firstKey = map.keys().next().value;
    map.delete(firstKey);
  }
  return { allowed: true, count: timestamps.length, retryAfterSec: 0 };
}

async function verifyFirebaseIdToken(idToken) {
  const firebaseApiKey = process.env.FIREBASE_API_KEY;
  if (!firebaseApiKey) {
    return { verified: true, uid: 'unverified-local', skipped: true };
  }
  if (!idToken) {
    return { verified: false, error: 'AUTH_REQUIRED' };
  }

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken })
      }
    );
    if (!res.ok) {
      return { verified: false, error: 'INVALID_TOKEN' };
    }
    const data = await res.json();
    const user = data?.users?.[0];
    if (!user || !user.localId) {
      return { verified: false, error: 'INVALID_TOKEN' };
    }
    return { verified: true, uid: user.localId, email: user.email || '' };
  } catch (err) {
    return { verified: false, error: 'TOKEN_VERIFY_FAILED' };
  }
}

export async function sendAlertWebhook(title, message) {
  const webhookUrl = process.env.ALERT_WEBHOOK_URL;
  if (!webhookUrl) return;

  try {
    const isNtfy = /ntfy\.sh/i.test(webhookUrl);
    if (isNtfy) {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { Title: title, Priority: 'default' },
        body: message
      });
    } else {
      // Compatible with Discord (`content`), Slack (`text`), and generic JSON webhooks
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: `**${title}**\n${message}`,
          text: `*${title}*\n${message}`,
          title,
          message,
          timestamp: new Date().toISOString()
        })
      });
    }
  } catch (err) {
    console.warn('Alert webhook delivery note:', err.message);
  }
}

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  if (origin) {
    if (!isAllowedOrigin(origin)) {
      return res.status(403).json({ error: 'Origin not allowed' });
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }

  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: 'NO_SERVER_KEY' });
  }

  // 1. Per-IP burst protection (blocks anonymous bot floods before token lookup)
  const ip = getClientIp(req);
  const maxIp10m = parseInt(process.env.EXTRACT_MAX_IP_10M || '12', 10);
  const ipCheck = recordAndCheckWindow(ipWindow10m, ip, TEN_MIN_MS, maxIp10m);
  if (!ipCheck.allowed) {
    res.setHeader('Retry-After', String(ipCheck.retryAfterSec));
    if (Date.now() - lastSpikeAlertAt > TEN_MIN_MS) {
      lastSpikeAlertAt = Date.now();
      await sendAlertWebhook(
        'AirplaneMode: Rate Limit / Bot Spike',
        `IP ${ip} exceeded ${maxIp10m} AI extraction requests in 10 minutes.`
      );
    }
    return res.status(429).json({
      error: 'RATE_LIMITED',
      message: 'Too many extraction requests. Please try again in a few minutes.'
    });
  }

  // 2. Verify Firebase Auth ID token so only signed-in users can use server Gemini quota
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const authCheck = await verifyFirebaseIdToken(bearerToken);
  if (!authCheck.verified) {
    return res.status(401).json({
      error: authCheck.error || 'AUTH_REQUIRED',
      message: 'Sign in to use server AI flight extraction, or use free in-browser OCR.'
    });
  }

  // 3. Per-user sliding window & daily quota
  const uid = authCheck.uid;
  const maxUser10m = parseInt(process.env.EXTRACT_MAX_USER_10M || '6', 10);
  const maxUserDay = parseInt(process.env.EXTRACT_MAX_USER_DAY || '20', 10);

  const u10m = recordAndCheckWindow(userWindow10m, uid, TEN_MIN_MS, maxUser10m);
  if (!u10m.allowed) {
    res.setHeader('Retry-After', String(u10m.retryAfterSec));
    return res.status(429).json({
      error: 'RATE_LIMITED',
      message: 'You hit the 10-minute AI extraction limit. Try again shortly or use your own Gemini key.'
    });
  }

  const uDay = recordAndCheckWindow(userWindowDay, uid, DAY_MS, maxUserDay);
  if (!uDay.allowed) {
    res.setHeader('Retry-After', String(uDay.retryAfterSec));
    return res.status(429).json({
      error: 'DAILY_QUOTA_REACHED',
      message: `Daily AI extraction limit (${maxUserDay}/day) reached. You can still use in-browser OCR or your own Gemini key.`
    });
  }

  // Track distinct active users on this instance and alert on multi-user milestones
  if (!authCheck.skipped) {
    activeUidsToday.add(uid);
    const count = activeUidsToday.size;
    for (const milestone of [2, 5, 10, 25, 50, 100]) {
      if (count >= milestone && !alertedMilestones.has(milestone)) {
        alertedMilestones.add(milestone);
        sendAlertWebhook(
          `AirplaneMode: ${milestone}+ Active AI Users`,
          `${count} distinct signed-in users have used Smart Flight Import on this deployment instance.`
        ).catch(() => {});
      }
    }
  }

  // 4. Validate payload size & MIME types
  try {
    const { text, imageBase64, fileBase64, mimeType } = req.body || {};
    const mediaBase64 = fileBase64 || imageBase64 || '';

    if (!text && !mediaBase64) {
      return res.status(400).json({ error: 'No input provided' });
    }

    if (text && (typeof text !== 'string' || text.length > MAX_TEXT_CHARS)) {
      return res.status(413).json({ error: `Text input exceeds ${MAX_TEXT_CHARS} character limit.` });
    }

    if (mediaBase64 && (typeof mediaBase64 !== 'string' || mediaBase64.length > MAX_BASE64_CHARS)) {
      return res.status(413).json({ error: 'Uploaded file is too large (max ~6 MB).' });
    }

    const safeMime = (mimeType || 'image/jpeg').toLowerCase().trim();
    if (mediaBase64 && !ALLOWED_MIME_TYPES.has(safeMime)) {
      return res.status(400).json({ error: 'Unsupported file type. Use PNG, JPEG, WebP, HEIC, or PDF.' });
    }

    const systemPrompt = `
      You are an expert flight itinerary and boarding pass parser.
      Extract ALL flight segments from the provided text, image, or PDF into a clean JSON array.
      Schema for each flight segment:
      {
        "date": "YYYY-MM-DD",
        "flightNumber": "e.g. AA50, BA139, 6E2113",
        "fromCode": "3-letter IATA code e.g. DFW, LHR, JFK",
        "toCode": "3-letter IATA code e.g. LHR, BOM, LAX",
        "depTime": "HH:MM:SS or HH:MM",
        "arrTime": "HH:MM:SS or HH:MM",
        "duration": "HH:MM:SS (optional)",
        "airline": "Airline name e.g. American Airlines",
        "aircraft": "Aircraft model if mentioned e.g. Boeing 777-300ER",
        "seat": "Seat number e.g. 17A (optional)",
        "flightClass": "Economy, Business, First, or Premium Economy",
        "note": "Any confirmation reference e.g. PNR: XYZ123"
      }
      Return ONLY a JSON array of flight objects: [{"date": ...}, ...]
    `;

    const parts = [];
    if (mediaBase64) {
      const cleanBase64 = mediaBase64.includes(',') ? mediaBase64.split(',')[1] : mediaBase64;
      parts.push({
        inline_data: {
          mime_type: safeMime,
          data: cleanBase64
        }
      });
      parts.push({
        text: systemPrompt + `\nExtract flight details from this ${safeMime === 'application/pdf' ? 'PDF e-ticket' : 'boarding pass/booking screenshot'}.`
      });
    } else {
      parts.push({ text: systemPrompt + '\nInput Text:\n' + text });
    }

    const models = ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash', 'gemini-flash-latest'];
    let lastErr = null;

    for (const model of models) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { responseMimeType: 'application/json' }
          })
        });

        const data = await response.json();
        if (response.ok && data.candidates && data.candidates.length > 0) {
          let raw = data.candidates[0].content.parts[0].text.trim();
          if (raw.startsWith('```')) {
            raw = raw.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/i, '').trim();
          }
          const parsed = JSON.parse(raw);
          return res.status(200).json({ flights: Array.isArray(parsed) ? parsed : (parsed.flights || [parsed]) });
        } else {
          lastErr = data.error?.message || `HTTP ${response.status}`;
        }
      } catch (err) {
        lastErr = err.message;
      }
    }

    console.error('Gemini extraction failed across models:', lastErr);
    return res.status(502).json({ error: 'AI extraction temporarily unavailable. Try again or use in-browser OCR.' });
  } catch (e) {
    console.error('Extract endpoint error:', e.message);
    return res.status(500).json({ error: 'Internal extraction error.' });
  }
}
