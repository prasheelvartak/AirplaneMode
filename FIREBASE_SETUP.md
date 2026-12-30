# ☁️ Free Cloud Sync & Dashboard Sharing Setup (Firebase Spark + Vercel)

AirplaneMode supports **Google Sign-In**, **Email/Password accounts**, **real-time cross-device sync** (phone ↔ laptop), and **public read-only share links** (`https://airmode.vercel.app/?share=your-name`) at **$0/month** on Firebase's Spark free tier — no credit card required, and your database never auto-pauses.

---

## 5-Minute Setup Steps

### 1. Create a Free Firebase Project
1. Go to [console.firebase.google.com](https://console.firebase.google.com/) and click **Create a project**.
2. Name it (e.g., `airplanemode-tracker`) and stay on the default **Spark (No-cost)** plan (you can disable Google Analytics).

### 2. Enable Authentication (Google + Email/Password)
1. In the left sidebar, open **Build → Authentication** and click **Get started**.
2. Under **Sign-in method**, enable:
   - **Google** (select your support email and click **Save**)
   - **Email/Password** (enable the top toggle and click **Save**)
3. Under **Authentication → Settings → Authorized domains**, click **Add domain** and add your Vercel domain:
   - `airmode.vercel.app` (and any custom domain you use; `localhost` is already included).

### 3. Create Cloud Firestore & Apply Security Rules
1. In the left sidebar, open **Build → Firestore Database** and click **Create database**.
2. Choose a region near you (e.g., `eur3` or `us-central1`) and start in **Production mode**.
3. Open the **Rules** tab, replace the contents with the rules in [`firestore.rules`](./firestore.rules), and click **Publish**.

### 4. Register a Web App & Copy Config to Vercel
1. Open **Project Settings** (gear icon) → **General** → **Your apps** → click the **`</>` (Web)** icon.
2. Give it a nickname (e.g., `AirplaneMode Web`), skip Firebase Hosting, and click **Register app**.
3. Copy the 6 fields from `firebaseConfig` into **Vercel → Your Project → Settings → Environment Variables** (for Production & Preview):

| Vercel Environment Variable | Firebase Config Field |
|---|---|
| `FIREBASE_API_KEY` | `apiKey` |
| `FIREBASE_AUTH_DOMAIN` | `authDomain` |
| `FIREBASE_PROJECT_ID` | `projectId` |
| `FIREBASE_STORAGE_BUCKET` | `storageBucket` |
| `FIREBASE_MESSAGING_SENDER_ID` | `messagingSenderId` |
| `FIREBASE_APP_ID` | `appId` |

*(Alternatively, for local testing without Vercel, you can paste the 6 values directly into `js/config/firebaseConfig.js`.)*

### 5. Redeploy on Vercel
Trigger a redeploy in Vercel so `/api/firebase-config` picks up the new environment variables. Once live:
- Click **👤 Sign In** in the header to sign in with Google or Email/Password.
- Your existing local flights automatically migrate to your cloud account on first sign-in.
- Open the account menu again to toggle **Shareable Read-Only Dashboard** ON, customize your link (`https://airmode.vercel.app/?share=your-name`), and copy it to share with friends!

---

## 🔔 Optional: Get Notified About New Users, Growth & Bot Spikes ($0)

Add an optional `ALERT_WEBHOOK_URL` environment variable in **Vercel → Settings → Environment Variables** to get instant alerts whenever a **new user signs up**, **multiple active users hit AI extraction milestones (2, 5, 10, 25...)**, or a **bot hits the rate limit (`429`)**:

- **Phone Push (Free, 30 seconds, no account)**: Install the free **ntfy** app on iOS/Android, subscribe to a secret random topic name (e.g. `airmode-alerts-9f8a2c`), and set:
  `ALERT_WEBHOOK_URL=https://ntfy.sh/airmode-alerts-9f8a2c`
- **Discord or Slack**: Paste any Discord or Slack Incoming Webhook URL into `ALERT_WEBHOOK_URL`.

### Built-in Gemini API Quota & Bot Controls (Vercel Env Vars)
`GEMINI_API_KEY` never leaves the Vercel server. `/api/extract` requires a verified Firebase Auth token, blocks foreign origins, enforces MIME/size caps (~6 MB), and applies rate limits (configurable via env vars):

| Environment Variable | Default | Purpose |
|---|---|---|
| `EXTRACT_MAX_USER_10M` | `6` | Max AI extractions per signed-in user per 10 minutes |
| `EXTRACT_MAX_USER_DAY` | `20` | Max AI extractions per signed-in user per 24 hours |
| `EXTRACT_MAX_IP_10M` | `12` | Max requests per IP per 10 minutes (blocks bot floods) |
| `ALLOWED_ORIGINS` | `https://airmode.vercel.app` | Comma-separated extra origins if you add a custom domain |
| `ALERT_WEBHOOK_URL` | *(optional)* | `ntfy.sh`, Discord, or Slack URL for signup & spike alerts |

