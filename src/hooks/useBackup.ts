import { useState, useEffect, useCallback, useRef } from 'react';
import { onAuthStateChanged, User } from 'firebase/auth';
import { auth } from '../lib/firebase';
import {
  BackupService,
  BackupStats,
  BackupProgressInfo,
  ServerBackupStatusSummary,
} from '../lib/backupService';
import {
  classifyBackupError,
  signInGoogleUser,
  AuthErrorInfo,
  AuthStatusState,
} from '../lib/backupAuth';
import { BackupMetadata, BackupType } from '../types';
import { useToast } from '../context/ToastContext';
import { useStore } from '../context/StoreContext';

export function useBackup() {
  const store = useStore();
  const { backupSettings, updateBackupSettings, applyRestoredState } = store;
  const { showSuccess, showError, showInfo } = useToast();

  const [authStatus, setAuthStatus] = useState<AuthStatusState>('loading');
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);

  const [serverSummary, setServerSummary] = useState<ServerBackupStatusSummary | null>(null);
  const [backups, setBackups] = useState<BackupMetadata[]>([]);
  const [isLoadingBackups, setIsLoadingBackups] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Active operation states
  const [isCreating, setIsCreating] = useState(false);
  const [progressInfo, setProgressInfo] = useState<BackupProgressInfo>({
    stage: 'idle',
    percentage: 0,
    message: '',
  });
  const [lastRunResult, setLastRunResult] = useState<{
    success: boolean;
    message: string;
    backup?: BackupMetadata | null;
  } | null>(null);

  const [errorInfo, setErrorInfo] = useState<AuthErrorInfo | null>(null);
  const isMountedRef = useRef(true);

  const buildCurrentLedgerSnapshot = useCallback(() => {
    return {
      isSetupComplete: store.isSetupComplete,
      startingBalance: store.startingBalance,
      transactions: store.transactions || [],
      customers: store.customers || [],
      gullakEntries: store.gullakEntries || [],
      savingsGoals: store.savingsGoals || [],
      investments: store.investments || [],
      generatedReports: store.generatedReports || [],
      financeHabits: store.financeHabits || [],
      automationRules: store.automationRules || [],
      securityLogs: store.securityLogs || [],
      emailHistory: store.emailHistory || [],
      gullakSettings: store.gullakSettings || {},
      securitySettings: store.securitySettings || {},
      emailSettings: store.emailSettings || {},
      reportSettings: store.reportSettings || {},
      generalSettings: store.generalSettings || { timezone: 'Asia/Kolkata' },
      backupSettings: store.backupSettings || {},
    };
  }, [
    store.isSetupComplete,
    store.startingBalance,
    store.transactions,
    store.customers,
    store.gullakEntries,
    store.savingsGoals,
    store.investments,
    store.generatedReports,
    store.financeHabits,
    store.automationRules,
    store.securityLogs,
    store.emailHistory,
    store.gullakSettings,
    store.securitySettings,
    store.emailSettings,
    store.reportSettings,
    store.generalSettings,
    store.backupSettings,
  ]);

  // Monitor Network Status
  useEffect(() => {
    isMountedRef.current = true;
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      isMountedRef.current = false;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Global onAuthStateChanged subscriber to prevent false "unauthenticated" flashes
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;

    const unsubscribe = onAuthStateChanged(
      auth,
      (user) => {
        if (!isMountedRef.current) return;
        if (timer) clearTimeout(timer);

        if (user) {
          setAuthUser(user);
          setAuthStatus('authenticated');
          setErrorInfo(null);
        } else {
          timer = setTimeout(() => {
            if (!isMountedRef.current) return;
            if (!auth.currentUser) {
              setAuthUser(null);
              setAuthStatus('unauthenticated');
            }
          }, 1200);
        }
      },
      (err) => {
        if (!isMountedRef.current) return;
        console.error('[useBackup] Auth stream error:', err);
        setAuthStatus('error');
        setErrorInfo(classifyBackupError(err));
      }
    );

    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Load synchronized status + history directly from authoritative backend
  const loadBackups = useCallback(async (isManualRefresh = false, preserveError = false) => {
    if (!isMountedRef.current) return;

    if (isManualRefresh) setIsRefreshing(true);
    else setIsLoadingBackups(true);

    try {
      const summary = await BackupService.getStatusSummary();
      if (isMountedRef.current) {
        setServerSummary(summary);
        setBackups(Array.isArray(summary.backups) ? summary.backups : []);
        if (!preserveError) {
          setErrorInfo(null);
        }
      }
    } catch (err: any) {
      if (isMountedRef.current) {
        console.error('[useBackup] Fetch status error:', err);
        setErrorInfo(classifyBackupError(err));
      }
    } finally {
      if (isMountedRef.current) {
        setIsLoadingBackups(false);
        setIsRefreshing(false);
      }
    }
  }, []);

  // Load backups & sync encrypted snapshot cache when user authenticates
  useEffect(() => {
    if (authStatus === 'authenticated' && authUser) {
      loadBackups();
      // Keep backend snapshot cache fresh for unattended 24h IST scheduled backups
      BackupService.syncSnapshotCache(buildCurrentLedgerSnapshot(), {
        autoBackupEnabled: backupSettings?.autoBackupEnabled !== false,
        frequency: backupSettings?.frequency || '24h',
        retention: backupSettings?.retention || '30',
      }).catch(() => {});

      const pollInterval = setInterval(() => {
        if (!BackupService.isOperationActive()) {
          loadBackups(false);
        }
      }, 30000);
      return () => clearInterval(pollInterval);
    }
  }, [authStatus, authUser?.uid, loadBackups]);

  // Execute real backend backup with live progress polling
  const runBackup = async (
    type: BackupType = 'manual',
    options?: { forceFull?: boolean }
  ): Promise<BackupMetadata> => {
    if (isCreating || BackupService.isOperationActive()) {
      throw new Error('A backup operation is already in progress.');
    }

    setIsCreating(true);
    setErrorInfo(null);
    setLastRunResult(null);
    setProgressInfo({
      stage: 'collecting',
      percentage: 5,
      message: 'Starting secure backend backup job...',
    });

    try {
      const newBackup = await BackupService.createBackup(
        type,
        (info) => {
          if (isMountedRef.current) {
            setProgressInfo(info);
          }
        },
        {
          forceFull: options?.forceFull,
          ledgerSnapshot: buildCurrentLedgerSnapshot(),
        }
      );

      if (isMountedRef.current) {
        // Refresh full backend status summary so metrics, 7d count, IST timestamps & health sync immediately
        await loadBackups(false, false);

        const backupSize = BackupService.formatSize(newBackup.size || newBackup.fileSize);
        const modeLabel = newBackup.backupMode === 'incremental' ? 'Incremental' : 'Full';
        const durationLabel = newBackup.durationFormatted || (newBackup.durationMs ? `${(newBackup.durationMs / 1000).toFixed(2)}s` : '');

        if (updateBackupSettings) {
          updateBackupSettings({
            lastBackupTime: newBackup.createdAt,
            lastBackupStatus: 'healthy',
            backupHealth: 'Optimal • Cloud Verified',
            lastBackupSize: newBackup.size,
            lastBackupChecksum: newBackup.checksumSha256 || newBackup.checksum,
            lastBackupLocation: newBackup.storagePath,
            lastError: null,
          });
        }

        setLastRunResult({
          success: true,
          message: `${modeLabel} backup encrypted, uploaded & SHA-256 verified${durationLabel ? ` in ${durationLabel}` : ''}`,
          backup: newBackup,
        });

        showSuccess(
          'Backup Verified & Saved',
          `${modeLabel} encrypted snapshot (${backupSize}) verified with SHA-256 checksum.`
        );

        setTimeout(() => {
          if (isMountedRef.current) {
            setIsCreating(false);
            setProgressInfo({ stage: 'idle', percentage: 0, message: '' });
          }
        }, 1200);
      }

      return newBackup;
    } catch (err: any) {
      console.error('[useBackup] Backup execution failed:', err);
      const classified = classifyBackupError(err);
      if (isMountedRef.current) {
        setErrorInfo(classified);
        setProgressInfo({
          stage: 'failed',
          percentage: 0,
          message: err?.message || classified.message,
          errorStage: err?.stage || null,
        });
        setLastRunResult({
          success: false,
          message: err?.message || classified.message,
        });
        showError('Backup Failed', err?.message || classified.message);
        await loadBackups(false, true).catch(() => {});

        setTimeout(() => {
          if (isMountedRef.current) {
            setIsCreating(false);
            setProgressInfo({ stage: 'idle', percentage: 0, message: '' });
          }
        }, 2500);
      }
      throw err;
    }
  };

  // Verify Integrity of a specific snapshot on backend
  const verifyBackup = async (backupId: string) => {
    try {
      const res = await BackupService.verifyBackup(backupId);
      if (res.verified) {
        showSuccess(
          'Integrity Verified',
          `SHA-256 archive & payload checksums matched (${(res.calculatedChecksum || '').slice(0, 12)}...).`
        );
      } else {
        showError('Integrity Check Failed', res.error || 'SHA-256 checksum mismatch detected.');
      }
      return res;
    } catch (err: any) {
      const classified = classifyBackupError(err);
      showError(classified.title, classified.message);
      throw err;
    }
  };

  // Restore Backup from verified encrypted archive (supports incremental chains)
  const restoreBackup = async (
    backupId: string,
    onProgress?: (message: string, percent: number) => void
  ) => {
    setErrorInfo(null);
    try {
      const result = await BackupService.restoreBackup(backupId, onProgress);
      if (result.success && result.restoredState) {
        applyRestoredState(result.restoredState);
        const txCount = Array.isArray(result.restoredState.transactions)
          ? result.restoredState.transactions.length
          : 0;
        showSuccess(
          'Restore Verified & Applied',
          `Restored ${txCount} transactions after SHA-256 & AES-256-GCM verification.`
        );
        await loadBackups(true);
      }
      return result;
    } catch (err: any) {
      const classified = classifyBackupError(err);
      setErrorInfo(classified);
      showError(classified.title, err?.message || classified.message);
      throw err;
    }
  };

  // Delete Backup
  const deleteBackup = async (backupId: string, fileName?: string) => {
    setErrorInfo(null);
    try {
      await BackupService.deleteBackup(backupId, fileName);
      setBackups((prev) => prev.filter((b) => b.id !== backupId));
      await loadBackups(false);
      showSuccess('Backup Removed', 'Snapshot permanently deleted from cloud vault.');
    } catch (err: any) {
      const classified = classifyBackupError(err);
      setErrorInfo(classified);
      showError(classified.title, err?.message || classified.message);
      throw err;
    }
  };

  // Download Encrypted Backup
  const downloadBackup = async (backupId: string, fileName?: string) => {
    try {
      await BackupService.downloadBackup(backupId, fileName);
      showInfo('Download Started', 'Encrypted .backup archive saved to your device.');
    } catch (err: any) {
      const classified = classifyBackupError(err);
      showError(classified.title, err?.message || classified.message);
    }
  };

  // Update Server Schedule Settings (24h IST scheduler)
  const updateSchedule = async (settings: {
    autoBackupEnabled?: boolean;
    frequency?: '12h' | '24h' | '7d';
    retention?: '10' | '25' | '30' | 'unlimited';
    preferredTimeIST?: string;
  }) => {
    const updatedSummary = await BackupService.updateSchedule(settings);
    if (updatedSummary && isMountedRef.current) {
      setServerSummary(updatedSummary);
      setBackups(Array.isArray(updatedSummary.backups) ? updatedSummary.backups : []);
    } else {
      await loadBackups(false);
    }
  };

  // Sign In with Google
  const handleGoogleSignIn = async () => {
    setErrorInfo(null);
    try {
      const user = await signInGoogleUser();
      setAuthUser(user);
      setAuthStatus('authenticated');
      showSuccess('Signed In', `Welcome back, ${user.displayName || user.email}!`);
      await loadBackups(true);
    } catch (err: any) {
      const classified = classifyBackupError(err);
      setErrorInfo(classified);
      showError(classified.title, classified.message);
    }
  };

  const clearError = () => setErrorInfo(null);

  const stats: BackupStats = BackupService.calculateStats(backups, backupSettings, serverSummary);

  return {
    authStatus,
    authUser,
    isOnline,
    serverSummary,
    backups,
    isLoadingBackups,
    isRefreshing,
    isCreating,
    progressInfo,
    lastRunResult,
    errorInfo,
    stats,
    runBackup,
    verifyBackup,
    restoreBackup,
    deleteBackup,
    downloadBackup,
    updateSchedule,
    refreshBackups: () => loadBackups(true),
    handleGoogleSignIn,
    clearError,
  };
}
