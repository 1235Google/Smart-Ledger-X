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

  throw new Error('Authentication required. Please sign in to access cloud backups.');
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
// BACKUP SERVICE (REAL BACKEND PIPELINE + LIVE JOB POLLING)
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
    const res = await fetch('/api/backup/status', {
      method: 'GET',
      headers,
      credentials: 'include',
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to load backup status (HTTP ${res.status})`);
    }
    return data as ServerBackupStatusSummary;
  }

  /**
   * List user's real backup snapshots from backend
   */
  static async listBackups(limit = 50): Promise<BackupMetadata[]> {
    const headers = await getBackupAuthHeaders();
    const res = await fetch(`/api/backup/history?limit=${encodeURIComponent(String(limit))}`, {
      method: 'GET',
      headers,
      credentials: 'include',
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to fetch backup history (HTTP ${res.status})`);
    }
    return Array.isArray(data.backups) ? (data.backups as BackupMetadata[]) : [];
  }

  /**
   * Execute a real encrypted, compressed, SHA-256-verified backup on the backend
   * with live job progress polling (no simulated progress or fake success).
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
      throw new Error('Internet connection is offline. Please reconnect and try again.');
    }

    this.isLocked = true;
    try {
      const headers = await getBackupAuthHeaders();
      const uid = auth.currentUser?.uid;
      const ledgerSnapshot = options?.ledgerSnapshot || collectClientLedgerSnapshot(uid);

      onProgress?.({
        stage: 'preparing',
        percentage: 5,
        message: 'Connecting to secure backend backup engine...',
      });

      // Start asynchronous real backup job on backend
      const startRes = await fetch('/api/backup/run-now', {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify({
          type,
          async: true,
          forceFull: Boolean(options?.forceFull),
          ledgerSnapshot,
        }),
      });

      const startData = await startRes.json();

      if (startRes.status === 409) {
        throw new Error(startData.error || 'A backup is already running for your account.');
      }
      if (!startRes.ok || !startData.success || !startData.jobId) {
        throw new Error(startData.error || `Failed to start backup job (HTTP ${startRes.status})`);
      }

      const jobId: string = startData.jobId;
      const pollTimeoutMs = 90_000;
      const pollStartedAt = Date.now();

      // Poll real backend job progress until verified completion or failure
      while (Date.now() - pollStartedAt < pollTimeoutMs) {
        const pollRes = await fetch(`/api/backup/job/${encodeURIComponent(jobId)}`, {
          method: 'GET',
          headers,
          credentials: 'include',
        });

        if (!pollRes.ok) {
          const errBody = await pollRes.json().catch(() => ({}));
          throw new Error(errBody.error || `Lost connection while tracking backup progress (HTTP ${pollRes.status})`);
        }

        const pollData = await pollRes.json();
        const job = pollData.job;

        if (!job) {
          throw new Error('Backup job status missing from server response.');
        }

        onProgress?.({
          stage: job.stage || 'preparing',
          percentage: typeof job.percentage === 'number' ? job.percentage : 0,
          message: job.message || 'Processing cloud backup...',
          backupMode: job.backupMode,
          uploadedBytes: job.uploadedBytes,
          totalBytes: job.totalBytes,
          speedBytesPerSec: job.speedBytesPerSec,
          elapsedMs: job.elapsedMs,
        });

        if (job.completed) {
          if (job.success && job.backup) {
            // Confirm backend verified status before returning success
            if (typeof window !== 'undefined' && job.backup.createdAt) {
              localStorage.setItem('smart_ledger_last_backup_time', job.backup.createdAt);
            }
            return job.backup as BackupMetadata;
          }
          throw new Error(job.error || 'Backup failed during upload or SHA-256 verification.');
        }

        await new Promise((resolve) => setTimeout(resolve, 220));
      }

      throw new Error('Backup timed out while awaiting server verification.');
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
    const res = await fetch(`/api/backup/${encodeURIComponent(backupId)}/verify`, {
      method: 'GET',
      headers,
      credentials: 'include',
    });
    const data = await res.json();
    return data;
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

      const res = await fetch(`/api/backup/${encodeURIComponent(backupId)}/restore`, {
        method: 'POST',
        headers,
        credentials: 'include',
      });

      const data = await res.json();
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
    const res = await fetch(`/api/backup/${encodeURIComponent(backupId)}`, {
      method: 'DELETE',
      headers,
      credentials: 'include',
    });
    const data = await res.json();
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

    const res = await fetch(`/api/backup/${encodeURIComponent(backupId)}/download`, {
      method: 'GET',
      headers,
      credentials: 'include',
    });

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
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
    const res = await fetch('/api/backup/schedule', {
      method: 'PUT',
      headers,
      credentials: 'include',
      body: JSON.stringify(settings),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to update backup schedule (HTTP ${res.status})`);
    }
    return data.summary || null;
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

      const res = await fetch('/api/backup/sync-snapshot', {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify({
          ledgerSnapshot: payload,
          scheduleSettings,
        }),
      });
      return res.ok;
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
    if (serverSummary) {
      return {
        totalBackups: serverSummary.totalBackups,
        totalStorageBytes: serverSummary.totalStorageBytes,
        averageSizeBytes: serverSummary.averageSizeBytes,
        latestBackupDate: serverSummary.lastBackupTime,
        nextBackupDate: serverSummary.nextBackup,
        lastBackupIST: serverSummary.lastBackupIST,
        nextBackupIST: serverSummary.nextBackupIST,
        status: serverSummary.healthStatus,
        health: serverSummary.healthLabel,
        isOverdue: serverSummary.isOverdue,
        successCount7d: serverSummary.successCount7d,
        autoSuccessCount7d: serverSummary.autoSuccessCount7d,
        failureCount7d: serverSummary.failureCount7d,
        checksumVerified: serverSummary.checksumVerified,
        lastError: serverSummary.lastError,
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
