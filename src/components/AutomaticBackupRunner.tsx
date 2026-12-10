import { useEffect, useRef } from 'react';
import { BackupService } from '../lib/backupService';
import { useStore } from '../context/StoreContext';

/**
 * Keeps the server-side 24-hour IST backup scheduler synchronized with the
 * authenticated user's latest ledger state and schedule preferences so that
 * automatic backups execute reliably even when the dashboard/browser is closed.
 */
export default function AutomaticBackupRunner() {
  const store = useStore();
  const { isAuthenticated, currentUser, backupSettings } = store;
  const lastSyncRef = useRef<number>(0);

  useEffect(() => {
    if (!isAuthenticated || !currentUser?.uid) return;

    const syncCache = () => {
      const now = Date.now();
      // Throttle snapshot cache sync to at most once every 2 minutes
      if (now - lastSyncRef.current < 2 * 60 * 1000) return;
      lastSyncRef.current = now;

      BackupService.syncSnapshotCache(
        {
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
        },
        {
          autoBackupEnabled: backupSettings?.autoBackupEnabled !== false,
          frequency: backupSettings?.frequency || '24h',
          retention: backupSettings?.retention || '30',
        }
      ).catch(() => {});
    };

    // Initial sync shortly after login/hydration
    const initialTimer = setTimeout(syncCache, 3500);

    const handleOnline = () => {
      lastSyncRef.current = 0;
      syncCache();
    };
    window.addEventListener('online', handleOnline);

    return () => {
      clearTimeout(initialTimer);
      window.removeEventListener('online', handleOnline);
    };
  }, [
    isAuthenticated,
    currentUser?.uid,
    store.transactions?.length,
    store.customers?.length,
    store.gullakEntries?.length,
    store.savingsGoals?.length,
    backupSettings?.autoBackupEnabled,
    backupSettings?.frequency,
    backupSettings?.retention,
  ]);

  return null;
}
