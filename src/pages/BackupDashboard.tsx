import React, { useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { useBackup } from '../hooks/useBackup';
import BackupAuthGuard from '../components/backup/BackupAuthGuard';
import BackupStatusHeader from '../components/backup/BackupStatusHeader';
import BackupMetricCards from '../components/backup/BackupMetricCards';
import BackupLiveProgressRing from '../components/backup/BackupLiveProgressRing';
import BackupErrorBanner from '../components/backup/BackupErrorBanner';
import BackupHistoryList from '../components/backup/BackupHistoryList';
import BackupRestoreModal from '../components/backup/BackupRestoreModal';
import BackupDeleteModal from '../components/backup/BackupDeleteModal';
import BackupDetailsModal from '../components/backup/BackupDetailsModal';
import BackupSettingsModal from '../components/backup/BackupSettingsModal';
import { BackupMetadata } from '../types';
import { BackupService } from '../lib/backupService';
import { useStore } from '../context/StoreContext';
import { Server, Clock, CheckCircle2, AlertTriangle, Shield, RefreshCw } from 'lucide-react';

export default function BackupDashboard() {
  const { backupSettings } = useStore();
  const {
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
    refreshBackups,
    handleGoogleSignIn,
    clearError,
  } = useBackup();

  // Modals state
  const [restoreTarget, setRestoreTarget] = useState<BackupMetadata | null>(null);
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoreProgressMsg, setRestoreProgressMsg] = useState('');
  const [restoreProgressPercent, setRestoreProgressPercent] = useState(0);

  const [deleteTarget, setDeleteTarget] = useState<BackupMetadata | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const [inspectTarget, setInspectTarget] = useState<BackupMetadata | null>(null);
  const [showSettingsModal, setShowSettingsModal] = useState(false);

  const formatIST = (dateStr?: string | null, defaultText = 'Pending Initial Backup') => {
    return BackupService.formatIST(dateStr, defaultText);
  };

  const mostRecentBackup = backups[0] || null;
  const isMostRecentFailed = serverSummary?.isMostRecentFailed ?? mostRecentBackup?.status === 'failed';
  const autoEnabled = serverSummary?.schedule?.enabled ?? (backupSettings?.autoBackupEnabled !== false);
  const frequencyHours = serverSummary?.schedule?.frequency_hours || 24;

  const displaySuccessCount7d = stats.successCount7d;
  const displayLastBackupIST = stats.lastBackupIST || (stats.latestBackupDate ? formatIST(stats.latestBackupDate) : null);
  const displayNextBackupIST = autoEnabled
    ? stats.nextBackupIST || (stats.nextBackupDate ? formatIST(stats.nextBackupDate, `Every ${frequencyHours}h (IST)`) : `Scheduled (${frequencyHours}h IST)`)
    : 'Paused (Auto Backup Off)';

  const handleRunBackup = async () => {
    if (isCreating) return;
    try {
      await runBackup('manual');
    } catch {
      // Handled inside useBackup (error banner + toast + backend history log)
    }
  };

  const handleConfirmRestore = async () => {
    if (!restoreTarget) return;
    setIsRestoring(true);
    setRestoreProgressMsg('Authenticating & fetching encrypted backup archive...');
    setRestoreProgressPercent(15);

    try {
      await restoreBackup(restoreTarget.id, (msg, pct) => {
        setRestoreProgressMsg(msg);
        setRestoreProgressPercent(pct);
      });

      setTimeout(() => {
        setIsRestoring(false);
        setRestoreTarget(null);
      }, 900);
    } catch {
      setIsRestoring(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setIsDeleting(true);
    try {
      await deleteBackup(deleteTarget.id, deleteTarget.fileName);
      setDeleteTarget(null);
    } catch {
      // Error handled in hook
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div className="w-full max-w-7xl mx-auto space-y-6 sm:space-y-8 text-slate-100">
      <BackupAuthGuard authStatus={authStatus} onSignIn={handleGoogleSignIn}>
        {/* Header with quick system indicators & Run Backup button */}
        <BackupStatusHeader
          user={authUser}
          isOnline={isOnline}
          isCreating={isCreating}
          isRefreshing={isRefreshing}
          autoBackupEnabled={autoEnabled}
          onRefresh={refreshBackups}
          onOpenSettings={() => setShowSettingsModal(true)}
          onRunBackup={handleRunBackup}
        />

        {/* Dynamic Error Banner with contextual retry */}
        <AnimatePresence>
          {errorInfo && (
            <BackupErrorBanner
              error={errorInfo}
              onRetry={
                errorInfo.code === 'SESSION_EXPIRED' || errorInfo.code === 'AUTH_CANCELLED'
                  ? handleGoogleSignIn
                  : handleRunBackup
              }
              onDismiss={clearError}
            />
          )}
        </AnimatePresence>

        {/* Live Progress Ring during active backup operation */}
        <AnimatePresence>
          {isCreating && (
            <BackupLiveProgressRing progress={progressInfo} />
          )}
        </AnimatePresence>

        {/* Metrics Grid Cards */}
        <BackupMetricCards stats={stats} frequencyHours={frequencyHours} />

        {/* Failure Handling & Alert Banner */}
        {isMostRecentFailed && (
          <div className="p-4 bg-rose-500/10 border border-rose-500/30 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-rose-200 text-xs">
            <div className="flex items-start gap-3">
              <AlertTriangle size={18} className="text-rose-400 flex-shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <h4 className="font-bold text-rose-300">Cloud Backup Failure Alert</h4>
                <p className="text-rose-200/90 font-mono">
                  Last backup failed: {stats.lastError || mostRecentBackup?.errorMessage || 'Cloud backup pipeline encountered an error during execution'}
                </p>
                <p className="text-[11px] text-rose-300/70 pt-0.5">
                  Timestamp: {mostRecentBackup?.date || ''} {mostRecentBackup?.time || ''} • The server-side scheduler will retry automatically, or click Retry Backup.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleRunBackup}
              disabled={isCreating}
              className="flex items-center justify-center gap-1.5 px-3.5 py-2 bg-rose-500/20 hover:bg-rose-500/30 disabled:opacity-50 text-rose-100 text-xs font-semibold rounded-xl border border-rose-500/30 transition-all flex-shrink-0"
            >
              <RefreshCw size={13} className={isCreating ? 'animate-spin' : ''} />
              <span>Retry Backup</span>
            </button>
          </div>
        )}

        {/* Server-Side 24h Automatic Backup Status Card */}
        <div className="p-6 bg-slate-900/60 backdrop-blur-xl border border-indigo-500/20 rounded-3xl shadow-xl space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] pb-4">
            <div className="flex items-center gap-3">
              <div className="p-2.5 bg-indigo-500/10 border border-indigo-500/30 rounded-2xl text-indigo-400">
                <Server size={22} className={isCreating ? 'animate-pulse' : ''} />
              </div>
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2 flex-wrap">
                  <span>Automated Daily Cloud Backup</span>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${
                      isMostRecentFailed
                        ? 'bg-rose-500/10 text-rose-400 border border-rose-500/20'
                        : stats.isOverdue
                        ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20'
                        : stats.checksumVerified
                        ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                        : 'bg-indigo-500/10 text-indigo-300 border border-indigo-500/20'
                    }`}
                  >
                    {isMostRecentFailed
                      ? 'Backup Failed • Retry Scheduled'
                      : stats.isOverdue
                      ? 'Backup Overdue • Action Needed'
                      : stats.checksumVerified
                      ? 'Optimal • Cloud Verified'
                      : 'Scheduled • Ready'}
                  </span>
                </h3>
                <p className="text-xs text-slate-400">
                  Server-side scheduler runs encrypted incremental backups every {frequencyHours} hours (IST)—even when your browser or dashboard is closed.
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
            <div className="p-3.5 bg-white/[0.02] border border-white/10 rounded-2xl space-y-1">
              <span className="text-slate-400 flex items-center gap-1.5 font-medium">
                <Clock size={13} className="text-indigo-400" /> Last Cloud Backup (IST)
              </span>
              <p className="text-white font-semibold text-sm">
                {displayLastBackupIST || 'Pending Initial Backup'}
              </p>
            </div>

            <div className="p-3.5 bg-white/[0.02] border border-white/10 rounded-2xl space-y-1">
              <span className="text-slate-400 flex items-center gap-1.5 font-medium">
                <Clock size={13} className="text-emerald-400" /> Next Automatic Backup (IST)
              </span>
              <p className="text-emerald-300 font-semibold text-sm">
                {displayNextBackupIST}
              </p>
            </div>

            <div className="p-3.5 bg-white/[0.02] border border-white/10 rounded-2xl space-y-1">
              <span className="text-slate-400 flex items-center gap-1.5 font-medium">
                <CheckCircle2 size={13} className="text-emerald-400" /> Successful Backups (7d)
              </span>
              <p className="text-white font-semibold text-sm">
                {displaySuccessCount7d} Verified Backup{displaySuccessCount7d === 1 ? '' : 's'}
                {stats.autoSuccessCount7d > 0 ? (
                  <span className="text-slate-400 font-normal text-xs ml-1">
                    ({stats.autoSuccessCount7d} auto)
                  </span>
                ) : null}
              </p>
            </div>

            <div className="p-3.5 bg-white/[0.02] border border-white/10 rounded-2xl space-y-1">
              <span className="text-slate-400 flex items-center gap-1.5 font-medium">
                <Shield size={13} className="text-indigo-400" /> Security & Integrity
              </span>
              <p className="text-white font-semibold text-sm">
                {stats.checksumVerified ? 'AES-256-GCM • SHA-256 Verified' : 'Pending First Verification'}
              </p>
            </div>
          </div>

          {lastRunResult && (
            <motion.div
              initial={{ opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              className={`p-4 rounded-2xl border text-xs space-y-2 ${
                lastRunResult.success
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                  : 'bg-rose-500/10 border-rose-500/30 text-rose-200'
              }`}
            >
              <div className="flex items-center justify-between font-bold">
                <span className="flex items-center gap-2">
                  {lastRunResult.success ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                  <span>{lastRunResult.message}</span>
                </span>
                <span className="text-[10px] opacity-80">
                  Status: {lastRunResult.success ? 'Verified' : 'Failed'}
                </span>
              </div>
              {lastRunResult.backup && (
                <div className="font-mono bg-black/30 p-2.5 rounded-xl space-y-1 text-[11px] overflow-x-auto">
                  <p><span className="text-slate-400">ID:</span> {lastRunResult.backup.id}</p>
                  <p>
                    <span className="text-slate-400">Type / Mode:</span>{' '}
                    {lastRunResult.backup.type === 'manual' ? 'Manual' : 'Automatic'} •{' '}
                    {lastRunResult.backup.backupMode === 'incremental' ? 'Incremental Delta' : 'Full Snapshot'}
                  </p>
                  <p>
                    <span className="text-slate-400">Completed (IST):</span>{' '}
                    {formatIST(lastRunResult.backup.createdAt)}
                  </p>
                  <p>
                    <span className="text-slate-400">Encrypted Size:</span>{' '}
                    {BackupService.formatSize(lastRunResult.backup.size)}
                    {lastRunResult.backup.durationFormatted ? ` • Duration: ${lastRunResult.backup.durationFormatted}` : ''}
                  </p>
                  <p>
                    <span className="text-slate-400">SHA-256 Checksum:</span>{' '}
                    {lastRunResult.backup.checksumSha256 || lastRunResult.backup.checksum}
                  </p>
                </div>
              )}
            </motion.div>
          )}
        </div>

        {/* Snapshot History Vault */}
        <div className="pt-2">
          <BackupHistoryList
            backups={backups}
            isLoading={isLoadingBackups}
            onRestore={(b) => setRestoreTarget(b)}
            onDelete={(b) => setDeleteTarget(b)}
            onDownload={(b) => downloadBackup(b.id, b.fileName)}
            onInspect={(b) => setInspectTarget(b)}
            onVerify={(b) => verifyBackup(b.id)}
          />
        </div>

        {/* Modals */}
        <AnimatePresence>
          {restoreTarget && (
            <BackupRestoreModal
              backup={restoreTarget}
              isRestoring={isRestoring}
              progressMsg={restoreProgressMsg}
              progressPercent={restoreProgressPercent}
              onConfirm={handleConfirmRestore}
              onClose={() => !isRestoring && setRestoreTarget(null)}
            />
          )}
        </AnimatePresence>

        <AnimatePresence>
          {deleteTarget && (
            <BackupDeleteModal
              backup={deleteTarget}
              isDeleting={isDeleting}
              onConfirm={handleConfirmDelete}
              onClose={() => !isDeleting && setDeleteTarget(null)}
            />
          )}
        </AnimatePresence>

        <AnimatePresence>
          {inspectTarget && (
            <BackupDetailsModal
              backup={inspectTarget}
              onClose={() => setInspectTarget(null)}
            />
          )}
        </AnimatePresence>

        <AnimatePresence>
          {showSettingsModal && (
            <BackupSettingsModal
              isOpen={showSettingsModal}
              onClose={() => setShowSettingsModal(false)}
              onSaveSchedule={updateSchedule}
            />
          )}
        </AnimatePresence>
      </BackupAuthGuard>
    </div>
  );
}
