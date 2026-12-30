/**
 * Cloud Accounts, Firestore Cross-Device Sync & Shareable Dashboard Engine
 * Uses Firebase Auth (Google + Email/Password) & Cloud Firestore on Spark Free Tier
 */
import { FIREBASE_CONFIG } from '../config/firebaseConfig.js';
import { getAirport, calculateDistance } from '../data/airports.js';

const FIREBASE_SDK_VERSION = '13.5.1';
const FIREBASE_CDN_BASE = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}`;
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{2,31}$/;

function isValidConfig(cfg) {
  return Boolean(cfg && cfg.apiKey && cfg.authDomain && cfg.projectId && cfg.appId);
}

/**
 * Recursively strips `undefined` values because Firestore rejects them.
 */
function stripUndefined(value) {
  if (Array.isArray(value)) {
    return value.map(stripUndefined);
  }
  if (value && typeof value === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        clean[k] = stripUndefined(v);
      }
    }
    return clean;
  }
  return value;
}

/**
 * Detects if a flight array is solely the untouched 2-flight starter demo dataset.
 */
export function isStarterDemoOnly(flights) {
  if (!Array.isArray(flights) || flights.length === 0) return true;
  if (flights.length > 2) return false;
  const demoKeys = new Set([
    '2024-06-15_AA50_DFW_LHR',
    '2024-06-20_BA139_LHR_BOM'
  ]);
  return flights.every(f => demoKeys.has(`${f.date}_${f.flightNumber}_${f.fromCode}_${f.toCode}`));
}

/**
 * Re-hydrates airport coordinates/distances if missing on any synced/shared record.
 */
export function hydrateFlight(f) {
  const fromAirport = f.fromAirport?.lat ? f.fromAirport : getAirport(f.fromCode);
  const toAirport = f.toAirport?.lat ? f.toAirport : getAirport(f.toCode);
  let distanceKm = f.distanceKm || 0;
  let distanceMiles = f.distanceMiles || 0;
  let distanceNm = f.distanceNm || 0;

  if (!distanceKm && fromAirport?.lat && toAirport?.lat) {
    const d = calculateDistance(fromAirport.lat, fromAirport.lon, toAirport.lat, toAirport.lon);
    distanceKm = d.km;
    distanceMiles = d.mi;
    distanceNm = d.nm;
  }

  return {
    ...f,
    fromAirport,
    toAirport,
    distanceKm,
    distanceMiles,
    distanceNm
  };
}

/**
 * Produces a sanitized flight list for public share links.
 */
export function sanitizeFlightsForShare(flights, hideNotes = true) {
  return (flights || []).map(f => {
    const clean = stripUndefined({
      id: f.id,
      date: f.date || '',
      flightNumber: f.flightNumber || '',
      fromRaw: f.fromRaw || f.fromCode || '',
      fromCode: f.fromCode || '',
      fromAirport: f.fromAirport || null,
      toRaw: f.toRaw || f.toCode || '',
      toCode: f.toCode || '',
      toAirport: f.toAirport || null,
      depTime: f.depTime || '',
      arrTime: f.arrTime || '',
      durationRaw: f.durationRaw || '',
      durationMinutes: f.durationMinutes || 0,
      airlineRaw: f.airlineRaw || '',
      airlineCode: f.airlineCode || '',
      aircraftRaw: f.aircraftRaw || '',
      aircraftCode: f.aircraftCode || '',
      registration: f.registration || '',
      seatNumber: hideNotes ? '' : (f.seatNumber || ''),
      seatType: f.seatType || 0,
      seatTypeLabel: f.seatTypeLabel || '',
      flightClass: f.flightClass || 1,
      flightClassLabel: f.flightClassLabel || '',
      flightReason: f.flightReason || 1,
      flightReasonLabel: f.flightReasonLabel || '',
      note: hideNotes ? '' : (f.note || ''),
      distanceKm: f.distanceKm || 0,
      distanceMiles: f.distanceMiles || 0,
      distanceNm: f.distanceNm || 0,
      isFuture: Boolean(f.isFuture)
    });
    return clean;
  });
}

export function normalizeSlug(raw) {
  return (raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export function isValidSlug(slug) {
  return SLUG_REGEX.test(slug || '');
}

export function mergeFlightLists(cloudFlights, localFlights) {
  const merged = [...(cloudFlights || [])];
  const existingKeys = new Set(
    merged.map(f => f.id || `${f.date}_${f.flightNumber}_${f.fromCode}_${f.toCode}`)
  );
  const compositeKeys = new Set(
    merged.map(f => `${f.date}_${f.flightNumber}_${f.fromCode}_${f.toCode}`)
  );

  let added = 0;
  for (const lf of (localFlights || [])) {
    const compKey = `${lf.date}_${lf.flightNumber}_${lf.fromCode}_${lf.toCode}`;
    const idKey = lf.id || compKey;
    if (!existingKeys.has(idKey) && !compositeKeys.has(compKey)) {
      merged.push(lf);
      existingKeys.add(idKey);
      compositeKeys.add(compKey);
      added++;
    }
  }

  merged.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  return { merged, added };
}

export class CloudSyncService {
  constructor(store) {
    this.store = store;
    this.configured = false;
    this.sdkLoaded = false;
    this.user = null;
    this.syncStatus = 'idle'; // 'idle' | 'unconfigured' | 'syncing' | 'synced' | 'error' | 'offline'
    this.lastSyncedAt = null;
    this.lastError = null;
    this.shareConfig = {
      enabled: false,
      slug: '',
      displayName: '',
      hideNotes: true
    };

    this._app = null;
    this._auth = null;
    this._db = null;
    this._sdk = null;
    this._unsubscribeDoc = null;
    this._unsubscribeAuth = null;
    this._syncTimer = null;
    this._isApplyingRemote = false;
    this._lastPushedHash = '';
    this._listeners = [];
    this._readOnlyMode = false;
  }

  subscribe(listener) {
    this._listeners.push(listener);
    return () => {
      this._listeners = this._listeners.filter(l => l !== listener);
    };
  }

  emit() {
    const state = this.getState();
    for (const listener of this._listeners) {
      try {
        listener(state);
      } catch (e) {
        console.error('CloudSync listener error:', e);
      }
    }
  }

  getState() {
    return {
      configured: this.configured,
      sdkLoaded: this.sdkLoaded,
      user: this.user,
      syncStatus: this.syncStatus,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
      shareConfig: { ...this.shareConfig },
      readOnlyMode: this._readOnlyMode
    };
  }

  setReadOnlyMode(flag) {
    this._readOnlyMode = Boolean(flag);
    this.emit();
  }

  async resolveConfig() {
    if (isValidConfig(FIREBASE_CONFIG)) {
      return FIREBASE_CONFIG;
    }

    try {
      const res = await fetch('/api/firebase-config', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data && data.configured && isValidConfig(data.config)) {
          return data.config;
        }
      }
    } catch (err) {
      // Static local server without /api/firebase-config or offline
    }

    return null;
  }

  async init() {
    const cfg = await this.resolveConfig();
    if (!cfg) {
      this.configured = false;
      this.syncStatus = 'unconfigured';
      this.emit();
      return false;
    }

    try {
      const [appMod, authMod, fsMod] = await Promise.all([
        import(`${FIREBASE_CDN_BASE}/firebase-app.js`),
        import(`${FIREBASE_CDN_BASE}/firebase-auth.js`),
        import(`${FIREBASE_CDN_BASE}/firebase-firestore.js`)
      ]);

      this._sdk = { ...appMod, ...authMod, ...fsMod };
      this._app = appMod.getApps().length ? appMod.getApps()[0] : appMod.initializeApp(cfg);
      this._auth = authMod.getAuth(this._app);
      this._db = fsMod.getFirestore(this._app);

      this.configured = true;
      this.sdkLoaded = true;

      // Complete any pending mobile redirect sign-in silently
      try {
        await authMod.getRedirectResult(this._auth);
      } catch (redirectErr) {
        console.warn('Redirect sign-in note:', redirectErr.message);
      }

      this._unsubscribeAuth = authMod.onAuthStateChanged(this._auth, async (user) => {
        await this._handleAuthChanged(user);
      });

      this.emit();
      return true;
    } catch (err) {
      console.warn('Could not load Firebase SDK:', err);
      this.configured = true;
      this.sdkLoaded = false;
      this.syncStatus = 'offline';
      this.lastError = 'Cloud services are unreachable right now (you may be offline).';
      this.emit();
      return false;
    }
  }

  async _handleAuthChanged(firebaseUser) {
    if (this._unsubscribeDoc) {
      this._unsubscribeDoc();
      this._unsubscribeDoc = null;
    }

    if (!firebaseUser) {
      this.user = null;
      this.syncStatus = 'idle';
      this.lastError = null;
      this.shareConfig = { enabled: false, slug: '', displayName: '', hideNotes: true };
      this.emit();
      return;
    }

    this.user = {
      uid: firebaseUser.uid,
      email: firebaseUser.email || '',
      displayName: firebaseUser.displayName || (firebaseUser.email ? firebaseUser.email.split('@')[0] : 'Pilot'),
      photoURL: firebaseUser.photoURL || ''
    };
    this.syncStatus = 'syncing';
    this.lastError = null;
    this.emit();

    // Don't overwrite the visitor's view when viewing someone else's public share link
    if (this._readOnlyMode) {
      this.syncStatus = 'synced';
      this.emit();
      return;
    }

    try {
      await this._initialSyncForUser();
      this._subscribeToRemoteUserDoc();
    } catch (err) {
      console.error('Initial cloud sync failed:', err);
      this.syncStatus = 'error';
      this.lastError = this._formatFirebaseError(err);
      this.emit();
    }
  }

  async _initialSyncForUser() {
    const { doc, getDoc } = this._sdk;
    const userRef = doc(this._db, 'users', this.user.uid);
    const snap = await getDoc(userRef);

    const localFlights = this.store.getFlights();
    const localSettings = this.store.getSettings();

    if (!snap.exists()) {
      // First sign-in ever: initialize cloud doc with current local flights
      const defaultSlug = this._suggestDefaultSlug();
      this.shareConfig = {
        enabled: false,
        slug: defaultSlug,
        displayName: `${this.user.displayName}'s Flight Log`,
        hideNotes: true
      };
      await this._pushUserDoc(localFlights, localSettings);
      this._notifyNewCloudUser().catch(() => {});
      return;
    }

    const remoteData = snap.data() || {};
    const remoteFlights = Array.isArray(remoteData.flights)
      ? remoteData.flights.map(hydrateFlight)
      : [];

    this.shareConfig = {
      enabled: Boolean(remoteData.shareEnabled),
      slug: remoteData.shareSlug || this._suggestDefaultSlug(),
      displayName: remoteData.shareDisplayName || `${this.user.displayName}'s Flight Log`,
      hideNotes: remoteData.shareHideNotes !== false
    };

    // Smart merge: if local only contains the 2 starter demo flights and cloud already has flights,
    // adopt cloud cleanly instead of polluting cloud with demo rows.
    let finalFlights = remoteFlights;
    let shouldPushBack = false;

    if (remoteFlights.length === 0 && !isStarterDemoOnly(localFlights)) {
      finalFlights = localFlights;
      shouldPushBack = true;
    } else if (!isStarterDemoOnly(localFlights)) {
      const { merged, added } = mergeFlightLists(remoteFlights, localFlights);
      if (added > 0) {
        finalFlights = merged;
        shouldPushBack = true;
      }
    }

    this._applyRemoteDataToStore(finalFlights, remoteData.settings);

    if (shouldPushBack) {
      await this._pushUserDoc(finalFlights, this.store.getSettings());
    } else {
      this.syncStatus = 'synced';
      this.lastSyncedAt = remoteData.updatedAt || new Date().toISOString();
      this.emit();
    }
  }

  _subscribeToRemoteUserDoc() {
    const { doc, onSnapshot } = this._sdk;
    const userRef = doc(this._db, 'users', this.user.uid);

    this._unsubscribeDoc = onSnapshot(
      userRef,
      (snap) => {
        if (!snap.exists() || this._readOnlyMode) return;
        const data = snap.data() || {};
        const incomingHash = data.clientHash || '';
        if (incomingHash && incomingHash === this._lastPushedHash) {
          return; // Skip echo of our own write
        }

        const remoteFlights = Array.isArray(data.flights)
          ? data.flights.map(hydrateFlight)
          : [];

        this.shareConfig = {
          enabled: Boolean(data.shareEnabled),
          slug: data.shareSlug || this.shareConfig.slug || this._suggestDefaultSlug(),
          displayName: data.shareDisplayName || this.shareConfig.displayName || `${this.user.displayName}'s Flight Log`,
          hideNotes: data.shareHideNotes !== false
        };

        this._applyRemoteDataToStore(remoteFlights, data.settings);
        this.syncStatus = 'synced';
        this.lastSyncedAt = data.updatedAt || new Date().toISOString();
        this.emit();
      },
      (err) => {
        console.warn('Firestore realtime listener error:', err);
        this.syncStatus = 'error';
        this.lastError = this._formatFirebaseError(err);
        this.emit();
      }
    );
  }

  _applyRemoteDataToStore(flights, remoteSettings) {
    this._isApplyingRemote = true;
    try {
      if (remoteSettings && typeof remoteSettings === 'object') {
        const mergedSettings = { ...this.store.getSettings(), ...remoteSettings };
        this.store.settings = mergedSettings;
      }
      this.store.setFlights(flights);
    } finally {
      this._isApplyingRemote = false;
    }
  }

  _suggestDefaultSlug() {
    const base = normalizeSlug(this.user?.displayName || this.user?.email?.split('@')[0] || 'pilot');
    const suffix = (this.user?.uid || 'xxxx').slice(0, 4).toLowerCase();
    const candidate = base.length >= 3 ? `${base}-${suffix}` : `pilot-${suffix}`;
    return normalizeSlug(candidate);
  }

  scheduleSync(flights, settings) {
    if (!this.user || !this.sdkLoaded || this._isApplyingRemote || this._readOnlyMode) {
      return;
    }

    if (this._syncTimer) clearTimeout(this._syncTimer);
    this.syncStatus = 'syncing';
    this.emit();

    this._syncTimer = setTimeout(() => {
      this._pushUserDoc(flights, settings).catch(err => {
        console.error('Background cloud sync failed:', err);
        this.syncStatus = 'error';
        this.lastError = this._formatFirebaseError(err);
        this.emit();
      });
    }, 450);
  }

  async syncNow() {
    if (!this.user || !this.sdkLoaded || this._readOnlyMode) return;
    if (this._syncTimer) clearTimeout(this._syncTimer);
    await this._pushUserDoc(this.store.getFlights(), this.store.getSettings());
  }

  async _pushUserDoc(flights, settings) {
    if (!this.user || !this._db) return;
    const { doc, setDoc } = this._sdk;

    const nowIso = new Date().toISOString();
    const clientHash = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this._lastPushedHash = clientHash;

    const cleanFlights = stripUndefined(flights || []);
    const cleanSettings = stripUndefined(settings || {});

    const userPayload = stripUndefined({
      uid: this.user.uid,
      email: this.user.email,
      displayName: this.user.displayName,
      photoURL: this.user.photoURL,
      flights: cleanFlights,
      settings: cleanSettings,
      shareEnabled: Boolean(this.shareConfig.enabled),
      shareSlug: this.shareConfig.slug || '',
      shareDisplayName: this.shareConfig.displayName || `${this.user.displayName}'s Flight Log`,
      shareHideNotes: this.shareConfig.hideNotes !== false,
      updatedAt: nowIso,
      clientHash
    });

    await setDoc(doc(this._db, 'users', this.user.uid), userPayload, { merge: true });

    // Keep public share snapshot in sync when enabled
    if (this.shareConfig.enabled && isValidSlug(this.shareConfig.slug)) {
      await this._writePublicShareDoc(this.shareConfig.slug, cleanFlights, nowIso);
    }

    this.syncStatus = 'synced';
    this.lastSyncedAt = nowIso;
    this.lastError = null;
    this.emit();
  }

  async _writePublicShareDoc(slug, flights, nowIso = new Date().toISOString()) {
    const { doc, setDoc } = this._sdk;
    const sharePayload = stripUndefined({
      ownerUid: this.user.uid,
      slug,
      displayName: this.shareConfig.displayName || `${this.user.displayName}'s Flight Log`,
      hideNotes: this.shareConfig.hideNotes !== false,
      flights: sanitizeFlightsForShare(flights, this.shareConfig.hideNotes !== false),
      updatedAt: nowIso
    });
    await setDoc(doc(this._db, 'shares', slug), sharePayload);
  }

  async updateShareSettings({ enabled, slug, displayName, hideNotes }) {
    if (!this.user || !this._db) {
      throw new Error('Sign in first to manage dashboard sharing.');
    }

    const { doc, deleteDoc } = this._sdk;
    const cleanSlug = normalizeSlug(slug);
    const oldSlug = this.shareConfig.slug;
    const wasEnabled = this.shareConfig.enabled;

    if (enabled && !isValidSlug(cleanSlug)) {
      throw new Error('Share link name must be 3–32 characters using lowercase letters, numbers, and hyphens.');
    }

    this.syncStatus = 'syncing';
    this.emit();

    try {
      const nextConfig = {
        enabled: Boolean(enabled),
        slug: cleanSlug || oldSlug || this._suggestDefaultSlug(),
        displayName: (displayName || '').trim() || `${this.user.displayName}'s Flight Log`,
        hideNotes: hideNotes !== false
      };

      // If turning sharing ON (or renaming slug), write the new public share doc first
      // so ownership conflicts surface before changing user settings.
      if (nextConfig.enabled) {
        const prevConfig = this.shareConfig;
        this.shareConfig = nextConfig;
        try {
          await this._writePublicShareDoc(nextConfig.slug, this.store.getFlights());
        } catch (err) {
          this.shareConfig = prevConfig;
          if (err?.code === 'permission-denied') {
            throw new Error(`The link name "${nextConfig.slug}" is already taken. Try another slug.`);
          }
          throw err;
        }

        // Remove old public doc if the slug was renamed
        if (wasEnabled && oldSlug && oldSlug !== nextConfig.slug) {
          try {
            await deleteDoc(doc(this._db, 'shares', oldSlug));
          } catch (delErr) {
            console.warn('Could not delete previous share slug:', delErr);
          }
        }
      } else {
        // Turning sharing OFF: delete existing public snapshot immediately
        this.shareConfig = nextConfig;
        if (oldSlug) {
          try {
            await deleteDoc(doc(this._db, 'shares', oldSlug));
          } catch (delErr) {
            console.warn('Share doc removal note:', delErr);
          }
        }
      }

      await this._pushUserDoc(this.store.getFlights(), this.store.getSettings());
      return { ...this.shareConfig };
    } catch (err) {
      this.syncStatus = 'error';
      this.lastError = this._formatFirebaseError(err);
      this.emit();
      throw err;
    }
  }

  async loadSharedDashboard(rawSlug) {
    const slug = normalizeSlug(rawSlug);
    if (!isValidSlug(slug)) {
      return { error: 'Invalid share link format.' };
    }
    if (!this.configured || !this._db) {
      return { error: 'Cloud sharing is not configured on this deployment yet.' };
    }

    try {
      const { doc, getDoc } = this._sdk;
      const snap = await getDoc(doc(this._db, 'shares', slug));
      if (!snap.exists()) {
        return { error: 'This shared dashboard link does not exist or sharing has been turned off.' };
      }

      const data = snap.data() || {};
      const flights = Array.isArray(data.flights) ? data.flights.map(hydrateFlight) : [];
      return {
        slug,
        displayName: data.displayName || 'Shared Flight Log',
        flights,
        updatedAt: data.updatedAt || null
      };
    } catch (err) {
      return { error: this._formatFirebaseError(err) };
    }
  }

  async signInWithGoogle() {
    this._assertReady();
    const { GoogleAuthProvider, signInWithPopup, signInWithRedirect } = this._sdk;
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });

    try {
      await signInWithPopup(this._auth, provider);
    } catch (err) {
      if (err?.code === 'auth/popup-blocked' || err?.code === 'auth/operation-not-supported-in-this-environment') {
        await signInWithRedirect(this._auth, provider);
        return;
      }
      if (err?.code === 'auth/popup-closed-by-user') {
        throw new Error('Sign-in popup was closed before completing.');
      }
      throw new Error(this._formatFirebaseError(err));
    }
  }

  async signInWithEmail(email, password) {
    this._assertReady();
    const { signInWithEmailAndPassword } = this._sdk;
    try {
      await signInWithEmailAndPassword(this._auth, email.trim(), password);
    } catch (err) {
      throw new Error(this._formatFirebaseError(err));
    }
  }

  async signUpWithEmail(email, password, displayName) {
    this._assertReady();
    const { createUserWithEmailAndPassword, updateProfile } = this._sdk;
    try {
      const cred = await createUserWithEmailAndPassword(this._auth, email.trim(), password);
      if (displayName && displayName.trim()) {
        await updateProfile(cred.user, { displayName: displayName.trim() });
        if (this.user) {
          this.user.displayName = displayName.trim();
          this.emit();
        }
      }
    } catch (err) {
      throw new Error(this._formatFirebaseError(err));
    }
  }

  async sendPasswordReset(email) {
    this._assertReady();
    const { sendPasswordResetEmail } = this._sdk;
    if (!email || !email.trim()) {
      throw new Error('Enter your email address first to reset your password.');
    }
    try {
      await sendPasswordResetEmail(this._auth, email.trim());
    } catch (err) {
      throw new Error(this._formatFirebaseError(err));
    }
  }

  async signOut() {
    if (!this._auth || !this._sdk) return;
    if (this._syncTimer) clearTimeout(this._syncTimer);
    if (this._unsubscribeDoc) {
      this._unsubscribeDoc();
      this._unsubscribeDoc = null;
    }
    await this._sdk.signOut(this._auth);
  }

  async getIdToken() {
    if (!this._auth?.currentUser) return null;
    try {
      return await this._auth.currentUser.getIdToken();
    } catch (err) {
      return null;
    }
  }

  async _notifyNewCloudUser() {
    const token = await this.getIdToken();
    if (!token) return;
    await fetch('/api/notify-usage', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ event: 'new_user' })
    });
  }

  getShareUrl(slug = this.shareConfig.slug) {
    const clean = normalizeSlug(slug);
    if (!clean) return '';
    return `${window.location.origin}/?share=${encodeURIComponent(clean)}`;
  }

  _assertReady() {
    if (!this.configured) {
      throw new Error('Firebase is not configured yet. Follow FIREBASE_SETUP.md to connect your free Firebase Spark project.');
    }
    if (!this.sdkLoaded || !this._auth) {
      throw new Error('Cloud authentication is unavailable while offline.');
    }
  }

  _formatFirebaseError(err) {
    const code = err?.code || '';
    switch (code) {
      case 'auth/invalid-credential':
      case 'auth/wrong-password':
      case 'auth/user-not-found':
        return 'Invalid email or password.';
      case 'auth/email-already-in-use':
        return 'An account with this email already exists. Try signing in instead.';
      case 'auth/weak-password':
        return 'Password should be at least 6 characters.';
      case 'auth/invalid-email':
        return 'Please enter a valid email address.';
      case 'auth/unauthorized-domain':
        return `This domain (${window.location.hostname}) is not authorized in Firebase Auth → Settings → Authorized domains.`;
      case 'permission-denied':
        return 'Firestore permission denied. Make sure firestore.rules is deployed in Firebase Console.';
      default:
        return err?.message || 'Cloud operation failed.';
    }
  }
}
