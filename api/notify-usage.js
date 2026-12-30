/**
 * Vercel Serverless API Route: /api/notify-usage
 * Optional zero-cost owner alert when a new user signs up for cloud sync.
 * Requires a verified Firebase ID token and an ALERT_WEBHOOK_URL env var
 * (works with ntfy.sh, Discord webhook, Slack webhook, or custom JSON webhook).
 */

const notifiedUids = new Set();

function maskEmail(email) {
  if (!email || !email.includes('@')) return 'unknown';
  const [local, domain] = email.split('@');
  const shown = local.slice(0, 2);
  return `${shown}***@${domain}`;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const webhookUrl = process.env.ALERT_WEBHOOK_URL;
  const firebaseApiKey = process.env.FIREBASE_API_KEY;
  if (!webhookUrl || !firebaseApiKey) {
    return res.status(200).json({ ok: true, notified: false });
  }

  const authHeader = req.headers.authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!idToken) {
    return res.status(401).json({ error: 'AUTH_REQUIRED' });
  }

  try {
    const lookupRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken })
      }
    );
    if (!lookupRes.ok) {
      return res.status(401).json({ error: 'INVALID_TOKEN' });
    }
    const lookupData = await lookupRes.json();
    const user = lookupData?.users?.[0];
    if (!user?.localId) {
      return res.status(401).json({ error: 'INVALID_TOKEN' });
    }

    if (notifiedUids.has(user.localId)) {
      return res.status(200).json({ ok: true, notified: false });
    }
    notifiedUids.add(user.localId);

    const title = 'AirplaneMode: New Cloud User';
    const message = `New user initialized cloud sync: ${maskEmail(user.email)} (UID prefix: ${user.localId.slice(0, 6)})`;

    if (/ntfy\.sh/i.test(webhookUrl)) {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { Title: title, Priority: 'default' },
        body: message
      });
    } else {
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

    return res.status(200).json({ ok: true, notified: true });
  } catch (err) {
    console.warn('Notify usage note:', err.message);
    return res.status(200).json({ ok: true, notified: false });
  }
}
