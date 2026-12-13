import { auth } from './firebase';
import { getAuthenticatedUser, ensureValidIdToken } from './backupAuth';
import {
  BackupMetadata,
  BackupType,
  BackupSettings,
  BackupProgressStage,
  BackupItemCounts,
  AppState,
} from '../types';

export interface BackupProgressInfo {
  stage: BackupProgressStage;
  percentage: number;
  message: string;
  backupMode?: 'full' | 'incremental';
  speedBytesPerSec?: number;
  uploadedBytes?: number;
  totalBytes?: number;
  elapsedMs?: number;
  errorStage?: string | null;
}

export interface BackupStats {
  totalBackups: number;
  totalStorageBytes: number;
  averageSizeBytes: number;
  latestBackupDate: string | null;
  nextBackupDate: string | null;
  lastBackupIST: string | null;
  nextBackupIST: string | null;
  status: 'healthy' | 'warning' | 'error';
  health: string;
  isOverdue: boolean;
  successCount7d: number;
  autoSuccessCount7d: number;
  failureCount7d: number;
  checksumVerified: boolean;
  lastError: string | null;
}

export interface CloudStorageDiagnostics {
  runtime: 'serverless' | 'persistent-server';
  encryptionKeyConfigured: boolean;
  firebaseProjectId: string | null;
  firebaseStorageBucket: string | null;
  firebaseAdminReady: boolean;
  supabaseConfigured: boolean;
  supabaseBucket: string;
  serverVaultPath: string;
  schedulerActive: boolean;
}

export interface ServerBackupStatusSummary {
  success: boolean;
  userId: string;
  timezone: string;
  schedule: {
    enabled: boolean;
    frequency_hours: number;
    retention_limit: number | 'unlimited';
    preferred_time_ist: string;
    timezone: string;
    last_run_at: string | null;
    last_success_at: string | null;
    next_run_at: string | null;
    last_status: 'success' | 'failed' | 'pending';
    last_error: string | null;
    retry_count?: number;
    next_retry_at?: string | null;
  };
  isRunning: boolean;
  activeJobId: string | null;
  healthStatus: 'healthy' | 'warning' | 'error';
  healthLabel: string;
  isOverdue: boolean;
  isMostRecentFailed: boolean;
  lastError: string | null;
  lastBackup: BackupMetadata | null;
  lastBackupTime: string | null;
  lastBackupIST: string | null;
  nextBackup: string | null;
  nextBackupIST: string | null;
  totalBackups: number;
  totalStorageBytes: number;
  averageSizeBytes: number;
  successCount7d: number;
  autoSuccessCount7d: number;
  failureCount7d: number;
  checksumVerified: boolean;
  encryptionScheme: string;
  storageDiagnostics?: CloudStorageDiagnostics;
  backups: BackupMetadata[];
}

export interface RestoreResult {
  success: boolean;
  restoredState?: AppState;
  restoredBackupId?: string;
  chainLength?: number;
  checksumVerified?: boolean;
  error?: string;
}

const IST_TIMEZONE = 'Asia/Kolkata';

// ============================================================================
// SAFE FETCH + STRICT RESPONSE VALIDATION
// ============================================================================

async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs = 25_000
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      const timeoutErr = new Error(`Backup request timed out after ${Math.round(timeoutMs / 1000)}s while waiting for server response.`);
      (timeoutErr as any).code = 'REQUEST_TIMEOUT';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function parseApiJson(res: Response, endpointLabel: string): Promise<any> {
  const rawText = await res.text();
  if (!rawText) {
    const err = new Error(`Backup API (${endpointLabel}) returned an empty response (HTTP ${res.status}).`);
    (err as any).code = 'INVALID_API_RESPONSE';
    throw err;
  }

  let data: any;
  try {
    data = JSON.parse(rawText);
  } catch {
    const preview = rawText.trim().slice(0, 120).replace(/\s+/g, ' ');
    const err = new Error(
      `Backup API (${endpointLabel}) returned a non-JSON response (HTTP ${res.status}): ${preview || 'unexpected server output'}`
    );
    (err as any).code = res.status >= 500 ? 'BACKEND_UNAVAILABLE' : 'INVALID_API_RESPONSE';
    throw err;
  }

  // Explicitly catch misconfigured gateway fallback instead of letting HTTP 200 silently corrupt UI state
  if (data && data.note === 'Serverless gateway active') {
    const err = new Error(
      'Backup backend service is not mounted on the serverless API gateway (received gateway placeholder instead of backup engine).'
    );
    (err as any).code = 'BACKEND_UNAVAILABLE';
    throw err;
  }

  if (data && data.code === 'BACKEND_UNAVAILABLE') {
    const err = new Error(data.error || 'Smart Ledger backup backend is temporarily unavailable.');
    (err as any).code = 'BACKEND_UNAVAILABLE';
    throw err;
  }

  return data;
}

function isValidStatusSummary(data: any): data is ServerBackupStatusSummary {
  return Boolean(
    data &&
      typeof data === 'object' &&
      data.success === true &&
      typeof data.userId === 'string' &&
      typeof data.healthStatus === 'string' &&
      Array.isArray(data.backups)
  );
}

// ============================================================================
// AUTH HEADERS & CLIENT LEDGER SNAPSHOT COLLECTION
// ============================================================================

async function getBackupAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  // 1. Prefer authenticated Firebase ID token
  try {
    if (auth.currentUser) {
      const token = await auth.currentUser.getIdToken(false);
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
        return headers;
      }
    }
    const token = await ensureValidIdToken(false);
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
      return headers;
    }
  } catch {
    // Fall through to admin token if in Admin Panel
  }

  // 2. Fallback for Admin Backup Panel (uses server-verified admin session token)
  if (typeof window !== 'undefined') {
    const adminToken =
      sessionStorage.getItem('smartledger_admin_session_token') ||
      localStorage.getItem('smartledger_admin_session_token') ||
      localStorage.getItem('admin_session_token') ||
      '';
    if (adminToken) {
      headers['x-admin-session'] = adminToken;
      headers['x-admin-token'] = adminToken;
      return headers;
    }
  }

  const err = new Error('Authentication required. Please sign in to access cloud backups.');
  (err as any).code = 'SESSION_EXPIRED';
  throw err;
}

/**
 * Collects the user's real current ledger state from browser storage so the backend
 * always captures every transaction, due money entry, customer, gullak record, goal,
 * investment, report, and setting alongside cloud database state.
 */
function collectClientLedgerSnapshot(uid?: string): Record<string, any> | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const candidateKeys = [
      uid ? `smart_ledger_state_${uid}` : '',
      'smart_ledger_state',
      'smart_ledger_app_state',
      'smartledger_state',
    ].filter(Boolean);

    for (const key of candidateKeys) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          isSetupComplete: parsed.isSetupComplete ?? true,
          startingBalance: typeof parsed.startingBalance === 'number' ? parsed.startingBalance : 0,
          transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
          customers: Array.isArray(parsed.customers) ? parsed.customers : [],
          gullakEntries: Array.isArray(parsed.gullakEntries) ? parsed.gullakEntries : [],
          savingsGoals: Array.isArray(parsed.savingsGoals) ? parsed.savingsGoals : [],
          investments: Array.isArray(parsed.investments) ? parsed.investments : [],
          generatedReports: Array.isArray(parsed.generatedReports) ? parsed.generatedReports : [],
          financeHabits: Array.isArray(parsed.financeHabits) ? parsed.financeHabits : [],
          automationRules: Array.isArray(parsed.automationRules) ? parsed.automationRules : [],
          securityLogs: Array.isArray(parsed.securityLogs) ? parsed.securityLogs : [],
          emailHistory: Array.isArray(parsed.emailHistory) ? parsed.emailHistory : [],
          gullakSettings: parsed.gullakSettings || {},
          securitySettings: parsed.securitySettings || {},
          emailSettings: parsed.emailSettings || {},
          reportSettings: parsed.reportSettings || {},
          generalSettings: parsed.generalSettings || { timezone: IST_TIMEZONE },
          backupSettings: parsed.backupSettings || {},
        };
      }
    }
  } catch (err) {
    console.warn('[BackupService] Could not read local ledger snapshot:', err);
  }
  return undefined;
}

// ============================================================================
// BACKUP SERVICE (REAL BACKEND PIPELINE + LIVE JOB POLLING / SERVERLESS SYNC)
// ============================================================================

export class BackupService {
  private static isLocked = false;

  static isOperationActive(): boolean {
    return this.isLocked;
  }

  /**
   * Fetch authoritative backup status, schedule, IST timestamps, metrics & history from backend
   */
  static async getStatusSummary(): Promise<ServerBackupStatusSummary> {
    const headers = await getBackupAuthHeaders();
    const res = await fetchWithTimeout(
      '/api/backup/status',
      {
        method: 'GET',
        headers,
        credentials: 'include',
      },
      20_000
    );
    const data = await parseApiJson(res, '/api/backup/status');
    if (!res.ok || !data.success) {
      const err = new Error(data.error || `Failed to load backup status (HTTP ${res.status})`);
      (err as any).code = data.code || (res.status === 401 ? 'SESSION_EXPIRED' : 'STATUS_FETCH_FAILED');
      throw err;
    }
    if (!isValidStatusSummary(data)) {
      const err = new Error('Backup status API returned an incomplete payload. Please verify the backend deployment.');
      (err as any).code = 'INVALID_API_RESPONSE';
      throw err;
    }
    return data;
  }

  /**
   * List user's real backup snapshots from backend
   */
  static async listBackups(limit = 50): Promise<BackupMetadata[]> {
    const headers = await getBackupAuthHeaders();
    const res = await fetchWithTimeout(
      `/api/backup/history?limit=${encodeURIComponent(String(limit))}`,
      {
        method: 'GET',
        headers,
        credentials: 'include',
      },
      20_000
    );
    const data = await parseApiJson(res, '/api/backup/history');
    if (!res.ok || !data.success || !Array.isArray(data.backups)) {
      throw new Error(data.error || `Failed to fetch backup history (HTTP ${res.status})`);
    }
    return data.backups as BackupMetadata[];
  }

  /**
   * Fetch cloud storage provider diagnostics from backend
   */
  static async getDiagnostics(): Promise<CloudStorageDiagnostics> {
    const headers = await getBackupAuthHeaders();
    const res = await fetchWithTimeout(
      '/api/backup/diagnostics',
      {
        method: 'GET',
        headers,
        credentials: 'include',
      },
      15_000
    );
    const data = await parseApiJson(res, '/api/backup/diagnostics');
    if (!res.ok || !data.success || !data.diagnostics) {
      throw new Error(data.error || `Failed to load storage diagnostics (HTTP ${res.status})`);
    }
    return data.diagnostics as CloudStorageDiagnostics;
  }

  /**
   * Execute a real encrypted, compressed, SHA-256-verified backup on the backend.
   * Supports BOTH:
   * - Persistent Node/Express async execution (HTTP 202 + live /api/backup/job/:jobId polling)
   * - Serverless awaited execution (HTTP 200 with completed: true + verified backup record)
   */
  static async createBackup(
    type: BackupType = 'manual',
    onProgress?: (progress: BackupProgressInfo) => void,
    options?: { forceFull?: boolean; ledgerSnapshot?: Record<string, any> }
  ): Promise<BackupMetadata> {
    if (this.isLocked) {
      throw new Error('A backup operation is already in progress.');
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const err = new Error('Internet connection is offline. Please reconnect and try again.');
      (err as any).code = 'NETWORK_UNAVAILABLE';
      throw err;
    }

    this.isLocked = true;
    try {
      const headers = await getBackupAuthHeaders();
      const uid = auth.currentUser?.uid;
      const ledgerSnapshot = options?.ledgerSnapshot || collectClientLedgerSnapshot(uid);

      onProgress?.({
        stage: 'collecting',
        percentage: 5,
        message: 'Connecting to secure backend backup engine...',
      });

      const startRes = await fetchWithTimeout(
        '/api/backup/run-now',
        {
          method: 'POST',
          headers,
          credentials: 'include',
          body: JSON.stringify({
            type,
            async: true,
            forceFull: Boolean(options?.forceFull),
            ledgerSnapshot,
          }),
        },
        65_000
      );

      const startData = await parseApiJson(startRes, '/api/backup/run-now');

      if (startRes.status === 409) {
        const err = new Error(startData.error || 'A backup is already running for your account.');
        (err as any).code = 'BACKUP_ALREADY_RUNNING';
        throw err;
      }

      if (!startRes.ok || !startData.success) {
        const stageSuffix = startData.errorStage ? ` (stage: ${startData.errorStage})` : '';
        const err = new Error(
          `${startData.error || `Backup execution failed (HTTP ${startRes.status})`}${stageSuffix}`
        );
        (err as any).code = startData.code || (startRes.status === 401 ? 'SESSION_EXPIRED' : 'BACKUP_EXECUTION_FAILED');
        (err as any).stage = startData.errorStage || null;
        throw err;
      }

      // Case A: Backend executed & verified the full pipeline synchronously (e.g., Vercel Serverless runtime)
      if (startData.completed === true && startData.backup) {
        const backupRecord = startData.backup as BackupMetadata;
        const jobInfo = startData.job || {};
        onProgress?.({
          stage: 'completed',
          percentage: 100,
          message:
            jobInfo.message ||
            `Backup verified (SHA-256 OK)${backupRecord.durationFormatted ? ` in ${backupRecord.durationFormatted}` : ''}`,
          backupMode: backupRecord.backupMode,
          uploadedBytes: jobInfo.uploadedBytes ?? backupRecord.size,
          totalBytes: jobInfo.totalBytes ?? backupRecord.size,
          speedBytesPerSec: jobInfo.speedBytesPerSec,
          elapsedMs: jobInfo.elapsedMs ?? backupRecord.durationMs,
        });
        if (typeof window !== 'undefined' && backupRecord.createdAt) {
          localStorage.setItem('smart_ledger_last_backup_time', backupRecord.createdAt);
        }
        return backupRecord;
      }

      // Case B: Backend started an asynchronous job (HTTP 202) — require a real jobId to poll
      if (!startData.jobId || typeof startData.jobId !== 'string') {
        const err = new Error(
          startData.error ||
            'Backup API did not return a valid job ID or verified backup record. Please verify backend deployment.'
        );
        (err as any).code = 'INVALID_API_RESPONSE';
        throw err;
      }

      if (startData.job) {
        onProgress?.({
          stage: startData.job.stage || 'collecting',
          percentage: typeof startData.job.percentage === 'number' ? startData.job.percentage : 10,
          message: startData.job.message || 'Collecting Smart Ledger records...',
          backupMode: startData.job.backupMode,
          uploadedBytes: startData.job.uploadedBytes,
          totalBytes: startData.job.totalBytes,
          speedBytesPerSec: startData.job.speedBytesPerSec,
          elapsedMs: startData.job.elapsedMs,
        });
      }

      const jobId: string = startData.jobId;
      const pollTimeoutMs = 90_000;
      const pollStartedAt = Date.now();
      let transientPollFailures = 0;

      // Poll real backend job progress until verified completion or failure
      while (Date.now() - pollStartedAt < pollTimeoutMs) {
        let pollRes: Response;
        try {
          pollRes = await fetchWithTimeout(
            `/api/backup/job/${encodeURIComponent(jobId)}`,
            {
              method: 'GET',
              headers,
              credentials: 'include',
            },
            15_000
          );
        } catch (pollErr: any) {
          transientPollFailures++;
          if (transientPollFailures <= 2) {
            await new Promise((resolve) => setTimeout(resolve, 600));
            continue;
          }
          throw pollErr;
        }

        const pollData = await parseApiJson(pollRes, `/api/backup/job/${jobId}`);
        if (!pollRes.ok || !pollData.success) {
          throw new Error(
            pollData.error || `Lost connection while tracking backup progress (HTTP ${pollRes.status})`
          );
        }

        transientPollFailures = 0;
        const job = pollData.job;
        if (!job) {
          throw new Error('Backup job status missing from server response.');
        }

        onProgress?.({
          stage: job.stage || 'collecting',
          percentage: typeof job.percentage === 'number' ? job.percentage : 0,
          message: job.message || 'Processing cloud backup...',
          backupMode: job.backupMode,
          uploadedBytes: job.uploadedBytes,
          totalBytes: job.totalBytes,
          speedBytesPerSec: job.speedBytesPerSec,
          elapsedMs: job.elapsedMs,
          errorStage: job.errorStage || null,
        });

        if (job.completed) {
          if (job.success && job.backup) {
            if (typeof window !== 'undefined' && job.backup.createdAt) {
              localStorage.setItem('smart_ledger_last_backup_time', job.backup.createdAt);
            }
            return job.backup as BackupMetadata;
          }
          const stageSuffix = job.errorStage ? ` (stage: ${job.errorStage})` : '';
          const failErr = new Error(
            `${job.error || 'Backup failed during upload or SHA-256 verification.'}${stageSuffix}`
          );
          (failErr as any).code = 'BACKUP_EXECUTION_FAILED';
          (failErr as any).stage = job.errorStage || null;
          throw failErr;
        }

        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      const timeoutErr = new Error('Backup timed out while awaiting server verification.');
      (timeoutErr as any).code = 'REQUEST_TIMEOUT';
      throw timeoutErr;
    } finally {
      this.isLocked = false;
    }
  }

  /**
   * Verify SHA-256 checksum & AES-256-GCM decryption integrity on backend
   */
  static async verifyBackup(backupId: string): Promise<{
    success: boolean;
    verified: boolean;
    checksumMatch?: boolean;
    payloadMatch?: boolean;
    calculatedChecksum?: string;
    storedChecksum?: string;
    error?: string;
  }> {
    const headers = await getBackupAuthHeaders();
    const res = await fetchWithTimeout(
      `/api/backup/${encodeURIComponent(backupId)}/verify`,
      {
        method: 'GET',
        headers,
        credentials: 'include',
      },
      25_000
    );
    return await parseApiJson(res, `/api/backup/${backupId}/verify`);
  }

  /**
   * Restore a backup snapshot via backend decryption, SHA-256 verification, and incremental chain reconstruction
   */
  static async restoreBackup(
    backupId: string,
    onProgress?: (message: string, percent: number) => void
  ): Promise<RestoreResult> {
    if (this.isLocked) {
      throw new Error('Another backup or restore operation is currently active.');
    }

    this.isLocked = true;
    try {
      const headers = await getBackupAuthHeaders();

      onProgress?.('Authenticating & locating encrypted snapshot archive...', 15);
      onProgress?.('Verifying SHA-256 checksum & decrypting on secure backend...', 45);

      const res = await fetchWithTimeout(
        `/api/backup/${encodeURIComponent(backupId)}/restore`,
        {
          method: 'POST',
          headers,
          credentials: 'include',
        },
        45_000
      );

      const data = await parseApiJson(res, `/api/backup/${backupId}/restore`);
      if (!res.ok || !data.success || !data.restoredState) {
        throw new Error(data.error || `Restore failed (HTTP ${res.status})`);
      }

      onProgress?.('Applying verified point-in-time ledger state...', 85);
      onProgress?.('Restore verified & complete!', 100);

      return {
        success: true,
        restoredState: data.restoredState as AppState,
        restoredBackupId: data.restoredBackupId || backupId,
        chainLength: data.chainLength,
        checksumVerified: data.checksumVerified,
      };
    } finally {
      this.isLocked = false;
    }
  }

  /**
   * Delete a backup snapshot from cloud storage, database, and vault (user-scoped on backend)
   */
  static async deleteBackup(backupId: string, _fileName?: string): Promise<void> {
    const headers = await getBackupAuthHeaders();
    const res = await fetchWithTimeout(
      `/api/backup/${encodeURIComponent(backupId)}`,
      {
        method: 'DELETE',
        headers,
        credentials: 'include',
      },
      20_000
    );
    const data = await parseApiJson(res, `/api/backup/${backupId}`);
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to delete backup (HTTP ${res.status})`);
    }
  }

  /**
   * Download the user's encrypted .backup archive securely from backend
   */
  static async downloadBackup(backupId: string, fileName?: string): Promise<void> {
    const headers = await getBackupAuthHeaders();
    delete headers['Content-Type'];

    const res = await fetchWithTimeout(
      `/api/backup/${encodeURIComponent(backupId)}/download`,
      {
        method: 'GET',
        headers,
        credentials: 'include',
      },
      30_000
    );

    if (!res.ok) {
      const errBody = await parseApiJson(res, `/api/backup/${backupId}/download`).catch(() => ({}));
      throw new Error(errBody.error || `Failed to download archive (HTTP ${res.status})`);
    }

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || `ledger_${backupId}.backup`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  /**
   * Persist automatic 24h IST backup schedule preferences to the server-side scheduler
   */
  static async updateSchedule(settings: {
    autoBackupEnabled?: boolean;
    frequency?: '12h' | '24h' | '7d';
    retention?: '10' | '25' | '30' | 'unlimited';
    preferredTimeIST?: string;
  }): Promise<ServerBackupStatusSummary | null> {
    const headers = await getBackupAuthHeaders();
    const res = await fetchWithTimeout(
      '/api/backup/schedule',
      {
        method: 'PUT',
        headers,
        credentials: 'include',
        body: JSON.stringify(settings),
      },
      20_000
    );
    const data = await parseApiJson(res, '/api/backup/schedule');
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to update backup schedule (HTTP ${res.status})`);
    }
    return isValidStatusSummary(data.summary) ? data.summary : null;
  }

  /**
   * Sync the user's encrypted ledger state cache to backend so unattended 24h server cron
   * backups always capture up-to-date data even when the browser/dashboard is closed.
   */
  static async syncSnapshotCache(
    ledgerSnapshot?: Record<string, any>,
    scheduleSettings?: {
      autoBackupEnabled?: boolean;
      frequency?: '12h' | '24h' | '7d';
      retention?: '10' | '25' | '30' | 'unlimited';
    }
  ): Promise<boolean> {
    try {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
      const headers = await getBackupAuthHeaders();
      const uid = auth.currentUser?.uid;
      const payload = ledgerSnapshot || collectClientLedgerSnapshot(uid);
      if (!payload) return false;

      const res = await fetchWithTimeout(
        '/api/backup/sync-snapshot',
        {
          method: 'POST',
          headers,
          credentials: 'include',
          body: JSON.stringify({
            ledgerSnapshot: payload,
            scheduleSettings,
          }),
        },
        15_000
      );
      if (!res.ok) return false;
      const data = await parseApiJson(res, '/api/backup/sync-snapshot');
      return Boolean(data?.success && data?.synced);
    } catch {
      return false;
    }
  }

  /**
   * Flush any queued local changes to backend snapshot cache when reconnecting online
   */
  static async processOfflineQueue(): Promise<void> {
    await this.syncSnapshotCache();
  }

  /**
   * Compute synchronized BackupStats from backend summary (preferred) or backup list fallback
   */
  static calculateStats(
    backups: BackupMetadata[],
    backupSettings?: BackupSettings,
    serverSummary?: ServerBackupStatusSummary | null
  ): BackupStats {
    if (serverSummary && isValidStatusSummary(serverSummary)) {
      return {
        totalBackups: Number(serverSummary.totalBackups) || 0,
        totalStorageBytes: Number(serverSummary.totalStorageBytes) || 0,
        averageSizeBytes: Number(serverSummary.averageSizeBytes) || 0,
        latestBackupDate: serverSummary.lastBackupTime || null,
        nextBackupDate: serverSummary.nextBackup || null,
        lastBackupIST: serverSummary.lastBackupIST || null,
        nextBackupIST: serverSummary.nextBackupIST || null,
        status: serverSummary.healthStatus,
        health: serverSummary.healthLabel || 'Ready • Scheduled (24h IST)',
        isOverdue: Boolean(serverSummary.isOverdue),
        successCount7d: Number(serverSummary.successCount7d) || 0,
        autoSuccessCount7d: Number(serverSummary.autoSuccessCount7d) || 0,
        failureCount7d: Number(serverSummary.failureCount7d) || 0,
        checksumVerified: Boolean(serverSummary.checksumVerified),
        lastError: serverSummary.lastError || null,
      };
    }

    const successful = backups.filter(
      (b) => b.status === 'verified' || b.status === 'restored' || (b.status as string) === 'success'
    );
    const totalStorageBytes = successful.reduce((acc, b) => acc + (b.size || b.fileSize || 0), 0);
    const averageSizeBytes = successful.length > 0 ? Math.round(totalStorageBytes / successful.length) : 0;

    const latestSuccess = successful[0] || null;
    const mostRecent = backups[0] || null;
    const isMostRecentFailed = mostRecent?.status === 'failed';

    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const successCount7d = successful.filter((b) => new Date(b.createdAt).getTime() >= sevenDaysAgo).length;
    const autoSuccessCount7d = successful.filter(
      (b) => (b.type === 'automatic' || b.type === 'daily') && new Date(b.createdAt).getTime() >= sevenDaysAgo
    ).length;
    const failureCount7d = backups.filter(
      (b) => b.status === 'failed' && new Date(b.createdAt).getTime() >= sevenDaysAgo
    ).length;

    const freqHours =
      backupSettings?.frequency === '12h' ? 12 : backupSettings?.frequency === '7d' ? 168 : 24;
    const freqMs = freqHours * 60 * 60 * 1000;
    const graceMs = 2 * 60 * 60 * 1000;
    const latestDate = latestSuccess?.createdAt || null;
    const latestMs = latestDate ? new Date(latestDate).getTime() : null;
    const autoEnabled = backupSettings?.autoBackupEnabled !== false;

    const isOverdue = Boolean(autoEnabled && latestMs && Date.now() - latestMs > freqMs + graceMs);
    const nextBackupDate = autoEnabled
      ? new Date((latestMs || Date.now()) + freqMs).toISOString()
      : null;

    let status: 'healthy' | 'warning' | 'error' = 'healthy';
    let health = 'Optimal • Cloud Verified';

    if (isMostRecentFailed) {
      status = 'error';
      health = 'Last Backup Failed • Retry Needed';
    } else if (isOverdue) {
      status = 'warning';
      health = 'Warning • Backup Overdue';
    } else if (!latestSuccess) {
      status = 'healthy';
      health = 'Ready • Scheduled (24h IST)';
    }

    return {
      totalBackups: successful.length,
      totalStorageBytes,
      averageSizeBytes,
      latestBackupDate: latestDate,
      nextBackupDate,
      lastBackupIST: latestDate ? this.formatIST(latestDate) : null,
      nextBackupIST: nextBackupDate ? this.formatIST(nextBackupDate) : null,
      status,
      health,
      isOverdue,
      successCount7d,
      autoSuccessCount7d,
      failureCount7d,
      checksumVerified: Boolean(latestSuccess),
      lastError: isMostRecentFailed ? mostRecent?.errorMessage || 'Backup failed' : null,
    };
  }

  static formatIST(dateStr?: string | null, fallback = 'Not scheduled'): string {
    if (!dateStr) return fallback;
    try {
      const dt = new Date(dateStr);
      if (isNaN(dt.getTime())) return fallback;
      return (
        new Intl.DateTimeFormat('en-IN', {
          timeZone: IST_TIMEZONE,
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        }).format(dt) + ' IST'
      );
    } catch {
      return fallback;
    }
  }

  static formatSize(bytes?: number): string {
    if (!bytes || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  static formatRelativeTime(dateStr?: string | null): string {
    if (!dateStr) return 'Never';
    const ts = new Date(dateStr).getTime();
    if (isNaN(ts)) return 'Unknown';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 45) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  }
}

export type { BackupItemCounts, BackupMetadata, BackupType, BackupSettings };
export { getAuthenticatedUser };
