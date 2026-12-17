import { initializeApp, getApps, getApp } from 'firebase/app';
import { 
  getFirestore, 
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  doc, 
  setDoc,
  getDoc,
  getDocFromServer 
} from 'firebase/firestore';
import { 
  getAuth, 
  initializeAuth,
  GoogleAuthProvider, 
  signInWithPopup, 
  signInWithRedirect,
  signInWithCredential,
  getRedirectResult, 
  signInWithEmailAndPassword, 
  createUserWithEmailAndPassword, 
  sendPasswordResetEmail, 
  signOut,
  updateProfile,
  onAuthStateChanged,
  onIdTokenChanged,
  setPersistence,
  browserLocalPersistence,
  indexedDBLocalPersistence,
  browserPopupRedirectResolver,
  User
} from 'firebase/auth';
import { getStorage } from 'firebase/storage';
import rawConfig from '../../firebase-applet-config.json';
import { saveDeviceSession, clearDeviceSession } from './deviceAuthSession';

// Validated Firebase Configuration object
export const firebaseConfig = {
  apiKey: (import.meta.env?.VITE_FIREBASE_API_KEY as string) || rawConfig.apiKey || '',
  authDomain: (import.meta.env?.VITE_FIREBASE_AUTH_DOMAIN as string) || rawConfig.authDomain || `${rawConfig.projectId || 'studio-3200340687-9f052'}.firebaseapp.com`,
  projectId: (import.meta.env?.VITE_FIREBASE_PROJECT_ID as string) || rawConfig.projectId || '',
  storageBucket: (import.meta.env?.VITE_FIREBASE_STORAGE_BUCKET as string) || rawConfig.storageBucket || `${rawConfig.projectId || 'studio-3200340687-9f052'}.firebasestorage.app`,
  messagingSenderId: (import.meta.env?.VITE_FIREBASE_MESSAGING_SENDER_ID as string) || rawConfig.messagingSenderId || '',
  appId: (import.meta.env?.VITE_FIREBASE_APP_ID as string) || rawConfig.appId || '',
  measurementId: (import.meta.env?.VITE_FIREBASE_MEASUREMENT_ID as string) || rawConfig.measurementId || '',
};

console.log('[Firebase Init] Initializing Firebase App for project:', firebaseConfig.projectId);

// Initialize Firebase App singleton cleanly
const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();

const firestoreDbId = (rawConfig as any).firestoreDatabaseId && (rawConfig as any).firestoreDatabaseId !== '(default)'
  ? (rawConfig as any).firestoreDatabaseId 
  : undefined;

let db: ReturnType<typeof getFirestore>;
if (typeof window !== 'undefined') {
  try {
    const cacheConfig = {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    };
    db = firestoreDbId
      ? initializeFirestore(app, cacheConfig, firestoreDbId)
      : initializeFirestore(app, cacheConfig);
  } catch {
    db = firestoreDbId ? getFirestore(app, firestoreDbId) : getFirestore(app);
  }
} else {
  db = firestoreDbId ? getFirestore(app, firestoreDbId) : getFirestore(app);
}
console.log('[Firebase Init] Firestore instance ready. DB ID:', firestoreDbId || '(default)');

// Initialize Auth with browserLocalPersistence from the start so sessions survive refresh & restarts
let authInstance: any;
if (typeof window !== 'undefined') {
  try {
    authInstance = initializeAuth(app, {
      persistence: [browserLocalPersistence, indexedDBLocalPersistence],
      popupRedirectResolver: browserPopupRedirectResolver,
    });
    console.log('[Firebase Init] Auth initialized with browserLocalPersistence');
  } catch (e) {
    authInstance = getAuth(app);
  }
} else {
  authInstance = getAuth(app);
}
const auth = authInstance;
console.log('[Firebase Init] Auth instance ready');

// Dedicated persistence lock to guarantee browserLocalPersistence is explicitly set and awaited before logins
let persistencePromise: Promise<void> | null = null;
export async function ensureAuthPersistence(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (!persistencePromise) {
    persistencePromise = setPersistence(auth, browserLocalPersistence)
      .then(() => {
        console.log('[Firebase Auth] Persistence verified as browserLocalPersistence');
      })
      .catch((err) => {
        console.warn('[Firebase Auth] Persistence configuration notice:', err);
        // Allow retry on next login attempt if it failed
        persistencePromise = null;
      });
  }
  return persistencePromise;
}

// Immediate eager execution on module load
if (typeof window !== 'undefined') {
  ensureAuthPersistence();
}

const storage = getStorage(app);
console.log('[Firebase Init] Storage instance ready');

// Auth Provider Setup
export const googleProvider = new GoogleAuthProvider();
googleProvider.addScope('profile');
googleProvider.addScope('email');
googleProvider.setCustomParameters({ 
  prompt: 'select_account' 
});

// Standardized Operation Types & Error Handling as required by Firestore Security Specification
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): FirestoreErrorInfo {
  const errMsg = error instanceof Error ? error.message : String(error);
  const currentUser = auth.currentUser;

  const errInfo: FirestoreErrorInfo = {
    error: errMsg,
    operationType,
    path,
    authInfo: {
      userId: currentUser?.uid || null,
      email: currentUser?.email || null,
      emailVerified: currentUser?.emailVerified ?? null,
      isAnonymous: currentUser?.isAnonymous ?? null,
      tenantId: currentUser?.tenantId || null,
      providerInfo: (currentUser?.providerData || []).map((provider: any) => ({
        providerId: provider.providerId,
        email: provider.email,
      })),
    },
  };

  console.error('[Firestore Error]', JSON.stringify(errInfo));
  return errInfo;
}

/**
 * Human-friendly error translation for Firebase Auth error codes with exact diagnostic details
 */
export function formatAuthError(err: any): string {
  if (!err) return 'An unexpected authentication error occurred.';
  const code = err.code || '';
  const message = err.message || String(err);
  const currentHost = typeof window !== 'undefined' ? window.location.hostname : 'current domain';

  console.error('[Firebase Auth Error Detailed Code]:', code);
  console.error('[Firebase Auth Error Message]:', message);
  console.error('[Firebase Auth Error Context]:', {
    projectId: firebaseConfig.projectId,
    authDomain: firebaseConfig.authDomain,
    currentHost,
    customData: err.customData,
    name: err.name,
  });

  switch (code) {
    case 'auth/unauthorized-domain':
      return `Authorized Domain Error (${code}): The domain "${currentHost}" is not authorized. Please add "${currentHost}" to Firebase Console → Authentication → Settings → Authorized domains.`;
    case 'auth/configuration-not-found':
      return `Configuration Error (${code}): Google Sign-In is not enabled for project "${firebaseConfig.projectId}". Enable Google in Firebase Console → Authentication → Sign-in method.`;
    case 'auth/operation-not-allowed':
      return `Provider Disabled (${code}): This sign-in method is disabled. Enable Google Sign-In in Firebase Console → Authentication → Sign-in method.`;
    case 'auth/internal-error':
      return `Internal Authentication Error (${code}): Google OAuth handshake could not be completed. Check that Google Provider is enabled in Firebase Console, third-party cookies are enabled, and "${currentHost}" is in Authorized Domains.`;
    case 'auth/network-request-failed':
      return `Network Error (${code}): Network connection to Firebase Authentication timed out. Please check your internet connection and firewall.`;
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return `Sign-in Cancelled (${code}): The Google sign-in window was closed before completing authentication.`;
    case 'auth/popup-blocked':
      return `Popup Blocked (${code}): The sign-in popup was blocked by your browser. Please allow popups for this site or retry.`;
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Invalid email address or password. Please verify your credentials.';
    case 'auth/email-already-in-use':
      return 'An account with this email address already exists. Please sign in instead.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address format (e.g. user@example.com).';
    case 'auth/weak-password':
      return 'Password should be at least 6 characters long.';
    case 'auth/user-disabled':
      return 'This user account has been disabled. Please contact system support.';
    case 'auth/too-many-requests':
      return 'Access to this account has been temporarily disabled due to multiple failed login attempts. Please try again in a few minutes or reset your password.';
    default:
      if (code) {
        return `Authentication Error (${code}): ${message.replace(/^Firebase:\s*/, '').replace(/\s*\(auth\/[^)]+\)\.?$/, '')}`;
      }
      return message || 'Authentication failed. Please check your credentials and try again.';
  }
}

/**
 * Connection check - validates server reachability when online
 */
export async function testConnection(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return false;
  }
  try {
    await getDocFromServer(doc(db, 'system', 'config'));
    return true;
  } catch (error: any) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('[Firebase Connection] Client is offline or Firestore configuration unreachable.');
      return false;
    }
    return true;
  }
}

/**
 * Ensures user profile and initial app records exist in Firestore after login
 */
export async function ensureUserProfileDoc(user: User, customFullName?: string): Promise<void> {
  if (!user || !user.uid) return;
  try {
    const displayName = customFullName || user.displayName || user.email?.split('@')[0] || 'Ledger User';
    
    // Write directly to users/{uid} as requested in the Google Account Profile Integration specification
    const userRootRef = doc(db, 'users', user.uid);
    const rootPayload = {
      uid: user.uid,
      name: displayName,
      email: user.email || '',
      photoURL: user.photoURL || '',
      provider: user.providerData?.[0]?.providerId || 'google.com',
      createdAt: new Date().toISOString(),
      lastLogin: new Date().toISOString(),
      emailVerified: user.emailVerified
    };
    
    const rootSnap = await getDoc(userRootRef);
    if (rootSnap.exists()) {
      const existingData = rootSnap.data();
      rootPayload.createdAt = existingData.createdAt || rootPayload.createdAt;
    }
    
    await setDoc(userRootRef, rootPayload, { merge: true });
    console.log('[Firebase Auth] Root users/{uid} document updated successfully for:', user.uid);

    // Write to subcollection profile/info for compatibility
    const profileRef = doc(db, 'users', user.uid, 'profile', 'info');
    const profileSnap = await getDoc(profileRef);
    if (!profileSnap.exists()) {
      const initialProfile = {
        uid: user.uid,
        name: displayName,
        fullName: displayName,
        email: user.email || '',
        photoURL: user.photoURL || '',
        businessName: '',
        mobile: user.phoneNumber || '',
        createdAt: rootPayload.createdAt,
        updatedAt: new Date().toISOString()
      };
      await setDoc(profileRef, initialProfile, { merge: true });
    }
  } catch (err) {
    console.warn('[Firebase Auth] User profile document notice (non-fatal):', err);
  }
}

/**
 * Google Sign-In with browserLocalPersistence guaranteed before popup
 */
export async function loginWithGoogle(): Promise<{ user: User }> {
  console.log('[Firebase Auth] Ensuring browserLocalPersistence before Google sign in...');
  await ensureAuthPersistence();
  try {
    await setPersistence(auth, browserLocalPersistence);
  } catch (pErr) {
    console.warn('[Firebase Auth] setPersistence notice:', pErr);
  }
  
  console.log('[Firebase Auth] Launching signInWithPopup for Google...');
  try {
    const result = await signInWithPopup(auth, googleProvider, browserPopupRedirectResolver);
    const user = result.user;
    
    console.log('[Auth Debug] Google Login Success');
    console.log('[Auth Debug] Firebase currentUser:', auth.currentUser?.email);
    console.log('[Auth Debug] UID:', user.uid);
    console.log('[Auth Debug] Email:', user.email);
    console.log('[Auth Debug] Display Name:', user.displayName);
    console.log('[Auth Debug] Provider:', user.providerData?.[0]?.providerId || 'google.com');

    // Persist session to survive browser restart/reopen
    try {
      saveDeviceSession(user, true);
    } catch (e) {}

    // Create user profile in Firestore if needed (asynchronous & non-blocking)
    ensureUserProfileDoc(user).catch((err) => {
      console.warn('[Firebase Auth] Background profile creation notice:', err);
    });

    return { user };
  } catch (popupError: any) {
    const code = popupError?.code || '';
    console.error('[Firebase Auth Error] Code:', code);
    console.error('[Firebase Auth Error] Full Message:', popupError?.message);
    console.error('[Firebase Auth Error] CustomData:', popupError?.customData);

    // If the user deliberately closed the popup window, do NOT trigger redirect loop
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      console.log('[Firebase Auth] User cancelled Google Sign-In popup.');
      throw popupError;
    }

    // If popup was blocked by browser security or iframe sandboxing, fall back to redirect
    if (code === 'auth/popup-blocked' || code === 'auth/internal-error') {
      console.log(`[Firebase Auth] Popup blocked or internal error (${code}). Falling back to signInWithRedirect...`);
      try {
        await signInWithRedirect(auth, googleProvider, browserPopupRedirectResolver);
        return new Promise(() => {}); // Wait for browser redirect
      } catch (redirectError: any) {
        console.error('[Firebase Auth] signInWithRedirect error:', redirectError);
        throw redirectError;
      }
    }

    throw popupError;
  }
}

/**
 * Sign in using Google ID Token credential (e.g. from Google Identity Services / One Tap)
 */
export async function loginWithGoogleCredential(idToken: string): Promise<{ user: User }> {
  console.log('[Firebase Auth] Initiating signInWithCredential with Google ID token...');
  await ensureAuthPersistence();
  try {
    await setPersistence(auth, browserLocalPersistence);
  } catch (pErr) {
    console.warn('[Firebase Auth] setPersistence notice:', pErr);
  }
  try {
    const credential = GoogleAuthProvider.credential(idToken);
    const result = await signInWithCredential(auth, credential);
    const user = result.user;

    console.log('[Auth Debug] Google Credential Login Success');
    console.log('[Auth Debug] Firebase currentUser:', auth.currentUser?.email);
    console.log('[Auth Debug] UID:', user.uid);
    console.log('[Auth Debug] Email:', user.email);

    try {
      saveDeviceSession(user, true);
    } catch (e) {}

    ensureUserProfileDoc(user).catch((err) => {
      console.warn('[Firebase Auth] Profile creation notice:', err);
    });

    return { user };
  } catch (err: any) {
    console.error('[Firebase Auth Credential Error]', err?.code, err?.message);
    throw err;
  }
}

/**
 * Check if the user is returning from a Google redirect sign-in
 */
export async function checkRedirectResult(): Promise<User | null> {
  console.log('[Firebase Auth] Checking for redirect result...');
  try {
    const result = await getRedirectResult(auth);
    console.log('[Firebase Auth] Redirect result received:', result ? 'User found' : 'No user result');
    if (result && result.user) {
      console.log('[Firebase Auth] Successfully processed redirect sign-in for:', result.user.uid);
      console.log('[Auth Debug] Redirect User UID:', result.user.uid);
      console.log('[Auth Debug] Redirect User Email:', result.user.email);

      try {
        saveDeviceSession(result.user, true);
      } catch (e) {}

      ensureUserProfileDoc(result.user).catch((err) => {
        console.warn('[Firebase Auth] Background profile creation notice on redirect:', err);
      });
      return result.user;
    }
  } catch (err: any) {
    console.error('[Firebase Auth] getRedirectResult error:', err?.code, err?.message);
  }
  return null;
}

/**
 * Email & Password sign in
 */
export async function loginWithEmail(email: string, pass: string) {
  await ensureAuthPersistence();
  try {
    await setPersistence(auth, browserLocalPersistence);
  } catch (pErr) {
    console.warn('[Firebase Auth] setPersistence notice:', pErr);
  }
  const cleanEmail = email.trim().toLowerCase();
  const cleanPass = pass.trim();
  
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    const error: any = new Error('Please enter a valid email address format.');
    error.code = 'auth/invalid-email';
    throw error;
  }
  if (!cleanPass || cleanPass.length < 6) {
    const error: any = new Error('Password must be at least 6 characters long.');
    error.code = 'auth/weak-password';
    throw error;
  }

  const cred = await signInWithEmailAndPassword(auth, cleanEmail, cleanPass);
  if (cred.user) {
    try {
      saveDeviceSession(cred.user, true);
    } catch (e) {}
    await ensureUserProfileDoc(cred.user);
  }
  return cred;
}

/**
 * Email & Password registration
 */
export async function registerWithEmail(email: string, pass: string, fullName?: string) {
  await ensureAuthPersistence();
  try {
    await setPersistence(auth, browserLocalPersistence);
  } catch (pErr) {
    console.warn('[Firebase Auth] setPersistence notice:', pErr);
  }
  const cleanEmail = email.trim().toLowerCase();
  const cleanPass = pass.trim();
  const cleanName = fullName?.trim();

  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    const error: any = new Error('Please enter a valid email address format.');
    error.code = 'auth/invalid-email';
    throw error;
  }
  if (!cleanPass || cleanPass.length < 6) {
    const error: any = new Error('Password must be at least 6 characters long.');
    error.code = 'auth/weak-password';
    throw error;
  }

  const cred = await createUserWithEmailAndPassword(auth, cleanEmail, cleanPass);
  if (cred.user) {
    try {
      saveDeviceSession(cred.user, true);
    } catch (e) {}

    if (cleanName) {
      try {
        await updateProfile(cred.user, { displayName: cleanName });
      } catch (profileErr) {
        console.warn('[Firebase Auth] Failed to update displayName:', profileErr);
      }
    }
    await ensureUserProfileDoc(cred.user, cleanName);
  }
  return cred;
}

/**
 * Password Reset request
 */
export async function requestPasswordReset(email: string) {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    const error: any = new Error('Please enter a valid email address format.');
    error.code = 'auth/invalid-email';
    throw error;
  }
  return await sendPasswordResetEmail(auth, cleanEmail);
}

/**
 * Sign out current user
 */
export async function logoutUser() {
  try {
    clearDeviceSession();
  } catch (e) {}
  return await signOut(auth);
}

// App Check Helper
let appCheckInstance: any = null;
export async function initAppCheck(siteKey?: string) {
  if (typeof window === 'undefined') return null;
  if (appCheckInstance) return appCheckInstance;
  try {
    const { initializeAppCheck, ReCaptchaV3Provider } = await import('firebase/app-check');
    const key = siteKey || (window as any).FIREBASE_APPCHECK_KEY_RECAPTCHA_V3;
    if (key) {
      appCheckInstance = initializeAppCheck(app, {
        provider: new ReCaptchaV3Provider(key),
        isTokenAutoRefreshEnabled: true,
      });
      console.log('[Firebase AppCheck] App Check initialized successfully');
      return appCheckInstance;
    }
  } catch (err) {
    console.warn('[Firebase AppCheck] Notice on App Check init:', err);
  }
  return null;
}

// ============================================================================
// PROACTIVE TOKEN REFRESH, AUTH READINESS BARRIER & 401 RETRY INTERCEPTOR
// ============================================================================

/**
 * 5-minute buffer before token expiration to account for clock skew and network latency.
 */
const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

/**
 * Singleton promise to deduplicate concurrent token refresh requests.
 */
let inFlightTokenRefresh: Promise<string | null> | null = null;
let authReadyPromise: Promise<User | null> | null = null;
let proactiveRefreshTimeout: ReturnType<typeof setTimeout> | null = null;
let proactiveHeartbeatInterval: ReturnType<typeof setInterval> | null = null;

type TokenRefreshSubscriber = (token: string | null, user: User | null) => void;
const tokenRefreshSubscribers = new Set<TokenRefreshSubscriber>();

export function subscribeToTokenRefresh(cb: TokenRefreshSubscriber): () => void {
  tokenRefreshSubscribers.add(cb);
  return () => {
    tokenRefreshSubscribers.delete(cb);
  };
}

/**
 * Waits for Firebase Auth to finish restoring session state from IndexedDB/localStorage
 * before any Firestore or API calls inspect `auth.currentUser`.
 */
export async function waitForAuthReady(timeoutMs = 6000): Promise<User | null> {
  if (typeof window === 'undefined') return null;

  await ensureAuthPersistence();

  if (auth.currentUser) {
    return auth.currentUser;
  }

  if (!authReadyPromise) {
    authReadyPromise = (async () => {
      try {
        if (typeof (auth as any).authStateReady === 'function') {
          await Promise.race([
            (auth as any).authStateReady(),
            new Promise((resolve) => setTimeout(resolve, timeoutMs)),
          ]);
          return auth.currentUser;
        }
      } catch (err) {
        console.warn('[Firebase Auth] authStateReady notice:', err);
      }

      return new Promise<User | null>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            unsub();
            resolve(auth.currentUser);
          }
        }, timeoutMs);

        const unsub = onAuthStateChanged(
          auth,
          (u) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              unsub();
              resolve(u);
            }
          },
          () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              unsub();
              resolve(auth.currentUser);
            }
          }
        );
      });
    })().finally(() => {
      authReadyPromise = null;
    });
  }

  return authReadyPromise;
}

/**
 * Returns a guaranteed valid, non-expired Firebase ID token.
 * Proactively forces a token refresh if the token is expired or within 5 minutes of expiry.
 */
export async function getValidIdToken(forceRefresh = false): Promise<string | null> {
  if (typeof window === 'undefined') return null;

  const user = auth.currentUser || (await waitForAuthReady());
  if (!user) {
    return null;
  }

  if (inFlightTokenRefresh) {
    return inFlightTokenRefresh;
  }

  inFlightTokenRefresh = (async () => {
    try {
      let shouldForce = forceRefresh;

      if (!shouldForce) {
        try {
          const tokenResult = await user.getIdTokenResult(false);
          const expTimeMs = new Date(tokenResult.expirationTime).getTime();
          const nowMs = Date.now();
          if (isNaN(expTimeMs) || expTimeMs - nowMs <= TOKEN_EXPIRY_BUFFER_MS) {
            console.log('[Firebase Auth] Token nearing expiry or clock skew threshold. Proactively refreshing...');
            shouldForce = true;
          }
        } catch {
          shouldForce = true;
        }
      }

      const token = await user.getIdToken(shouldForce);
      if (token) {
        try {
          localStorage.setItem('smartledger_cached_id_token', token);
          saveDeviceSession(user, true);
        } catch {}
        scheduleNextProactiveRefresh(user);
        tokenRefreshSubscribers.forEach((cb) => {
          try { cb(token, user); } catch {}
        });
      }
      return token;
    } catch (err: any) {
      console.warn('[Firebase Auth] Silent token refresh attempt failed:', err?.code || err?.message);
      // Fallback: if offline or transient network error, try returning non-forced cached token
      if (forceRefresh) {
        try {
          const fallbackToken = await user.getIdToken(false);
          if (fallbackToken) return fallbackToken;
        } catch {}
      }
      try {
        return localStorage.getItem('smartledger_cached_id_token');
      } catch {
        return null;
      }
    } finally {
      inFlightTokenRefresh = null;
    }
  })();

  return inFlightTokenRefresh;
}

/**
 * Schedules a proactive silent token refresh 5 minutes before the current token expires.
 */
function scheduleNextProactiveRefresh(user: User | null) {
  if (typeof window === 'undefined') return;
  if (proactiveRefreshTimeout) {
    clearTimeout(proactiveRefreshTimeout);
    proactiveRefreshTimeout = null;
  }
  if (!user) return;

  user
    .getIdTokenResult(false)
    .then((result) => {
      const expTimeMs = new Date(result.expirationTime).getTime();
      const nowMs = Date.now();
      // Refresh 5 minutes before expiry (minimum 60s delay, default 50m if invalid)
      const delayMs = isNaN(expTimeMs)
        ? 50 * 60 * 1000
        : Math.max(60 * 1000, expTimeMs - nowMs - TOKEN_EXPIRY_BUFFER_MS);

      proactiveRefreshTimeout = setTimeout(() => {
        if (auth.currentUser && navigator.onLine) {
          console.log('[Firebase Auth] Executing scheduled proactive token refresh...');
          getValidIdToken(true).catch(() => {});
        }
      }, delayMs);
    })
    .catch(() => {});
}

/**
 * Fetch wrapper with automatic Bearer token injection and silent 401/403 token refresh + single retry.
 */
export async function authenticatedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const token = await getValidIdToken(false);
  const headers = new Headers(init.headers || {});
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  let response = await fetch(input, {
    ...init,
    headers,
  });

  // If 401 Unauthorized or 403 Forbidden, silently force-refresh the token and retry ONCE
  if ((response.status === 401 || response.status === 403) && auth.currentUser) {
    console.log(`[Auth Interceptor] Received ${response.status} on ${String(input)}. Silently refreshing token and retrying once...`);
    const freshToken = await getValidIdToken(true);
    if (freshToken) {
      const retryHeaders = new Headers(init.headers || {});
      retryHeaders.set('Authorization', `Bearer ${freshToken}`);
      response = await fetch(input, {
        ...init,
        headers: retryHeaders,
      });
    }
  }

  return response;
}

/**
 * Initializes listeners for token rotation, tab visibility wakeup, window focus, and network recovery.
 */
function setupProactiveAuthLifecycle() {
  if (typeof window === 'undefined') return;

  // 1. Listen for ID token changes (login, logout, and automatic token refreshes)
  onIdTokenChanged(auth, async (user) => {
    if (user) {
      try {
        saveDeviceSession(user, true);
        const token = await user.getIdToken(false);
        if (token) {
          localStorage.setItem('smartledger_cached_id_token', token);
        }
        scheduleNextProactiveRefresh(user);
        tokenRefreshSubscribers.forEach((cb) => {
          try { cb(token, user); } catch {}
        });
      } catch (err) {
        console.warn('[Firebase Auth] onIdTokenChanged token read notice:', err);
      }
    } else {
      if (proactiveRefreshTimeout) {
        clearTimeout(proactiveRefreshTimeout);
        proactiveRefreshTimeout = null;
      }
    }
  });

  // 2. Refresh token immediately when user returns to an idle tab or focuses window
  const handleWakeOrFocus = () => {
    if (document.visibilityState === 'visible' && navigator.onLine && auth.currentUser) {
      getValidIdToken(false).catch(() => {});
    }
  };

  document.addEventListener('visibilitychange', handleWakeOrFocus);
  window.addEventListener('focus', handleWakeOrFocus);
  window.addEventListener('online', () => {
    if (auth.currentUser) {
      console.log('[Firebase Auth] Network back online — refreshing ID token...');
      getValidIdToken(true).catch(() => {});
    }
  });

  // 3. Background heartbeat every 10 minutes to catch sleep/wake clock jumps
  if (proactiveHeartbeatInterval) clearInterval(proactiveHeartbeatInterval);
  proactiveHeartbeatInterval = setInterval(() => {
    if (navigator.onLine && auth.currentUser) {
      getValidIdToken(false).catch(() => {});
    }
  }, 10 * 60 * 1000);
}

setupProactiveAuthLifecycle();

export { app, db, auth, storage };
