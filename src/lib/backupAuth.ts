import { auth, googleProvider } from './firebase';
import { onAuthStateChanged, User, signInWithPopup, signInWithRedirect } from 'firebase/auth';

export type AuthStatusState = 'loading' | 'authenticated' | 'unauthenticated' | 'error';

export interface AuthErrorInfo {
  code: string;
  title: string;
  message: string;
  canRetry: boolean;
  actionLabel?: string;
}

/**
 * Classifies raw Firebase/Storage/Network errors into user-friendly error messages
 */
export function classifyBackupError(error: any): AuthErrorInfo {
  const code = String(error?.code || '').toLowerCase();
  const exactMessage = String(error?.message || error || '').trim();
  const rawMsg = exactMessage.toLowerCase();

  // Backend gateway / API unavailable
  if (
    code === 'backend_unavailable' ||
    rawMsg.includes('serverless gateway') ||
    rawMsg.includes('backend failed to initialize') ||
    rawMsg.includes('not mounted on the serverless api gateway')
  ) {
    return {
      code: 'BACKEND_UNAVAILABLE',
      title: 'Backup Backend Unavailable',
      message: exactMessage || 'The Smart Ledger backup backend service is currently unavailable. Please retry shortly.',
      canRetry: true,
      actionLabel: 'Retry Backup',
    };
  }

  // Request timeout
  if (code === 'request_timeout' || rawMsg.includes('timed out') || rawMsg.includes('timeout')) {
    return {
      code: 'REQUEST_TIMEOUT',
      title: 'Backup Request Timed Out',
      message: exactMessage || 'The backup request exceeded the server timeout window. Please retry.',
      canRetry: true,
      actionLabel: 'Retry Backup',
    };
  }

  // Duplicate concurrent backup lock
  if (code === 'backup_already_running' || rawMsg.includes('already in progress') || rawMsg.includes('already running')) {
    return {
      code: 'BACKUP_ALREADY_RUNNING',
      title: 'Backup Already Running',
      message: exactMessage || 'A backup operation is already running for your account. Please wait for it to finish.',
      canRetry: false,
    };
  }

  // Network unavailable
  if (
    (typeof navigator !== 'undefined' && !navigator.onLine) ||
    code.includes('network') ||
    rawMsg.includes('network') ||
    rawMsg.includes('offline') ||
    rawMsg.includes('failed to fetch')
  ) {
    return {
      code: 'NETWORK_UNAVAILABLE',
      title: 'Network Unavailable',
      message: 'Internet connection appears offline or unstable. Please check your connection and retry.',
      canRetry: true,
      actionLabel: 'Retry Connection',
    };
  }

  // Google authentication cancelled
  if (code.includes('popup-closed-by-user') || code.includes('cancelled-popup-request') || rawMsg.includes('popup closed')) {
    return {
      code: 'AUTH_CANCELLED',
      title: 'Sign In Cancelled',
      message: 'Google authentication was cancelled before completing. Click Sign In to resume.',
      canRetry: true,
      actionLabel: 'Sign In with Google',
    };
  }

  // Session expired / Not authenticated
  if (
    code.includes('unauthenticated') ||
    code.includes('session_expired') ||
    code.includes('auth/user-token-expired') ||
    code.includes('auth/invalid-user-token') ||
    code.includes('auth/user-not-found') ||
    rawMsg.includes('session expired') ||
    rawMsg.includes('authentication required') ||
    rawMsg.includes('unauthenticated')
  ) {
    return {
      code: 'SESSION_EXPIRED',
      title: 'Session Expired',
      message: exactMessage || 'Your secure session has expired or is not recognized. Please sign in again.',
      canRetry: true,
      actionLabel: 'Sign In Again',
    };
  }

  // Cloud permission denied
  if (code.includes('permission-denied') || rawMsg.includes('permission denied') || rawMsg.includes('permission_denied') || code.includes('storage/unauthorized')) {
    return {
      code: 'PERMISSION_DENIED',
      title: 'Cloud Permission Denied',
      message: exactMessage || 'Access to this secure backup vault was denied by security rules for your user ID.',
      canRetry: true,
      actionLabel: 'Retry Backup',
    };
  }

  // Storage quota exceeded
  if (code.includes('quota-exceeded') || rawMsg.includes('quota exceeded') || code.includes('storage/quota-exceeded')) {
    return {
      code: 'QUOTA_EXCEEDED',
      title: 'Storage Quota Exceeded',
      message: exactMessage || 'Your cloud storage quota has been reached. Please delete older backups to free space.',
      canRetry: true,
      actionLabel: 'Retry Backup',
    };
  }

  // Integrity / SHA-256 verification failure
  if (rawMsg.includes('sha-256') || rawMsg.includes('checksum') || rawMsg.includes('integrity') || rawMsg.includes('decrypt')) {
    return {
      code: 'VERIFICATION_FAILED',
      title: 'Backup Verification Failed',
      message: exactMessage,
      canRetry: true,
      actionLabel: 'Retry Backup',
    };
  }

  // Cloud upload / missing cloud storage credentials
  if (
    code.includes('storage/retry-limit-exceeded') ||
    code.includes('storage/canceled') ||
    rawMsg.includes('cloud upload failed') ||
    rawMsg.includes('upload failed') ||
    rawMsg.includes('storage upload') ||
    rawMsg.includes('bucket')
  ) {
    return {
      code: 'UPLOAD_FAILED',
      title: 'Cloud Upload Failed',
      message: exactMessage || 'Cloud Storage upload did not complete. Please check storage configuration and retry.',
      canRetry: true,
      actionLabel: 'Retry Upload',
    };
  }

  // Generic fallback preserving exact server error message
  return {
    code: 'BACKUP_ERROR',
    title: 'Backup Failed',
    message: exactMessage || 'An unexpected error occurred during the backup operation.',
    canRetry: true,
    actionLabel: 'Retry Backup',
  };
}

/**
 * Global promise-based helper that resolves the currently authenticated user
 * with up to `maxRetries` (1 second apart) to completely eliminate false "not logged in" flashes.
 */
export async function getAuthenticatedUser(maxRetries = 5, retryDelayMs = 1000): Promise<User> {
  // Step 1: Immediate check
  if (auth.currentUser) {
    try {
      // Step 2: Validate or fetch fresh token
      await auth.currentUser.getIdToken(false);
      return auth.currentUser;
    } catch (tokenErr) {
      console.warn('[BackupAuth] Initial token validation notice:', tokenErr);
    }
  }

  // Step 2: Wait for authStateReady if available in Firebase SDK
  if (typeof (auth as any).authStateReady === 'function') {
    try {
      await (auth as any).authStateReady();
      if (auth.currentUser) {
        await auth.currentUser.getIdToken(false);
        return auth.currentUser;
      }
    } catch (readyErr) {
      console.warn('[BackupAuth] authStateReady notice:', readyErr);
    }
  }

  // Step 3: Loop with auto-retry up to maxRetries
  return new Promise<User>((resolve, reject) => {
    let resolved = false;
    let attempt = 0;

    const unsubscribe = onAuthStateChanged(
      auth,
      async (user) => {
        if (user && !resolved) {
          resolved = true;
          unsubscribe();
          try {
            await user.getIdToken(false);
          } catch (tErr) {
            console.warn('[BackupAuth] onAuthStateChanged token refresh warning:', tErr);
          }
          resolve(user);
        }
      },
      (authErr) => {
        console.error('[BackupAuth] onAuthStateChanged stream error:', authErr);
      }
    );

    const intervalId = setInterval(async () => {
      attempt++;
      if (auth.currentUser) {
        resolved = true;
        clearInterval(intervalId);
        unsubscribe();
        try {
          await auth.currentUser.getIdToken(false);
        } catch {}
        resolve(auth.currentUser);
        return;
      }

      console.log(`[BackupAuth] Checking auth status... (Attempt ${attempt}/${maxRetries})`);

      if (attempt >= maxRetries) {
        clearInterval(intervalId);
        unsubscribe();
        if (!resolved) {
          const classified = classifyBackupError(new Error('Session expired. Please sign in again.'));
          const err = new Error(classified.message);
          (err as any).code = 'SESSION_EXPIRED';
          reject(err);
        }
      }
    }, retryDelayMs);
  });
}

/**
 * Ensures valid ID token or force-refreshes if needed
 */
export async function ensureValidIdToken(forceRefresh = false): Promise<string> {
  const user = await getAuthenticatedUser(3, 800);
  return await user.getIdToken(forceRefresh);
}

/**
 * Trigger Google sign in directly with fallback
 */
export async function signInGoogleUser(): Promise<User> {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    return result.user;
  } catch (err: any) {
    if (err?.code === 'auth/popup-blocked') {
      console.warn('[BackupAuth] Popup blocked, falling back to redirect...');
      await signInWithRedirect(auth, googleProvider);
    }
    throw err;
  }
}
