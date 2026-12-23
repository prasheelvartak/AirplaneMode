/**
 * Vercel Serverless API Route: /api/firebase-config
 * Returns the public Firebase Web App config from Vercel environment variables
 * so the static frontend can initialize Firebase Auth & Firestore without
 * hardcoding project identifiers in git.
 */

export default function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const config = {
    apiKey: process.env.FIREBASE_API_KEY || '',
    authDomain: process.env.FIREBASE_AUTH_DOMAIN || '',
    projectId: process.env.FIREBASE_PROJECT_ID || '',
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET || '',
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || '',
    appId: process.env.FIREBASE_APP_ID || ''
  };

  const configured = Boolean(
    config.apiKey && config.authDomain && config.projectId && config.appId
  );

  return res.status(200).json({
    configured,
    config: configured ? config : null
  });
}
