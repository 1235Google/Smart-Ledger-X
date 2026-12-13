import React from 'react';
import { motion } from 'motion/react';
import {
  Cloud,
  Database,
  Lock,
  Zap,
  ShieldCheck,
  Check,
  AlertTriangle,
} from 'lucide-react';
import { BackupProgressInfo, BackupService } from '../../lib/backupService';

interface BackupLiveProgressRingProps {
  progress: BackupProgressInfo;
}

export default function BackupLiveProgressRing({ progress }: BackupLiveProgressRingProps) {
  const { stage, percentage, message, speedBytesPerSec, uploadedBytes, totalBytes, backupMode, errorStage } = progress;

  const radius = 54;
  const circumference = 2 * Math.PI * radius;
  const safePercent = Math.min(100, Math.max(0, percentage || 0));
  const strokeDashoffset = circumference - (safePercent / 100) * circumference;

  const isCompleted = stage === 'completed';
  const isFailed = stage === 'failed';

  const stages = [
    { key: 'collecting', label: 'Collecting', icon: Database },
    { key: 'encrypting', label: 'Encrypting', icon: Lock },
    { key: 'uploading', label: 'Uploading', icon: Cloud },
    { key: 'verifying', label: 'Verifying', icon: ShieldCheck },
  ];

  const getStageIndex = (s?: string | null) => {
    switch (s) {
      case 'preparing':
      case 'collecting':
        return 0;
      case 'compressing':
      case 'encrypting':
        return 1;
      case 'uploading':
        return 2;
      case 'verifying':
      case 'completed':
        return 3;
      default:
        return 0;
    }
  };

  const currentIdx = isFailed ? getStageIndex(errorStage) : getStageIndex(stage);

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.96, y: 10 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96, y: -10 }}
      transition={{ duration: 0.3 }}
      className={`relative overflow-hidden rounded-[28px] bg-gradient-to-b from-[#0e1222]/95 to-[#080a14]/95 border p-6 sm:p-8 shadow-2xl backdrop-blur-2xl ${
        isFailed ? 'border-rose-500/40' : isCompleted ? 'border-emerald-500/40' : 'border-indigo-500/30'
      }`}
    >
      {/* Background ambient lighting */}
      <div
        className={`absolute top-1/2 left-1/4 -translate-y-1/2 w-80 h-80 rounded-full blur-3xl pointer-events-none ${
          isFailed ? 'bg-rose-600/15' : isCompleted ? 'bg-emerald-600/15' : 'bg-indigo-600/15'
        }`}
      />
      <div className="absolute top-1/2 right-1/4 -translate-y-1/2 w-80 h-80 bg-blue-600/10 rounded-full blur-3xl pointer-events-none" />

      <div className="relative z-10 flex flex-col md:flex-row items-center justify-between gap-8">
        {/* Left: Animated Progress Ring & Live Stats */}
        <div className="flex items-center gap-6">
          <div className="relative w-32 h-32 flex items-center justify-center flex-shrink-0">
            <svg className="w-full h-full transform -rotate-90" viewBox="0 0 128 128">
              <circle
                cx="64"
                cy="64"
                r={radius}
                className="stroke-white/[0.08]"
                strokeWidth="8"
                fill="transparent"
              />
              <circle
                cx="64"
                cy="64"
                r={radius}
                className={`transition-all duration-300 ease-out ${
                  isFailed ? 'stroke-rose-500' : isCompleted ? 'stroke-emerald-400' : 'stroke-indigo-400'
                }`}
                strokeWidth="8"
                strokeDasharray={circumference}
                strokeDashoffset={isFailed ? 0 : strokeDashoffset}
                strokeLinecap="round"
                fill="transparent"
              />
            </svg>

            <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
              {isCompleted ? (
                <motion.div
                  initial={{ scale: 0, rotate: -45 }}
                  animate={{ scale: 1, rotate: 0 }}
                  className="p-3 bg-emerald-500/20 text-emerald-400 rounded-full border border-emerald-500/40 shadow-lg shadow-emerald-500/20"
                >
                  <Check size={28} strokeWidth={3} />
                </motion.div>
              ) : isFailed ? (
                <motion.div
                  initial={{ scale: 0 }}
                  animate={{ scale: 1 }}
                  className="p-3 bg-rose-500/20 text-rose-400 rounded-full border border-rose-500/40 shadow-lg shadow-rose-500/20"
                >
                  <AlertTriangle size={26} />
                </motion.div>
              ) : (
                <>
                  <span className="text-2xl font-black text-white tracking-tight">
                    {Math.round(safePercent)}%
                  </span>
                  <span className="text-[10px] text-indigo-300/80 font-semibold uppercase tracking-wider">
                    {stage}
                  </span>
                </>
              )}
            </div>
          </div>

          {/* Text Descriptions & Live Speed */}
          <div className="space-y-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`w-2 h-2 rounded-full ${
                  isFailed
                    ? 'bg-rose-400'
                    : isCompleted
                    ? 'bg-emerald-400'
                    : 'bg-indigo-400 animate-ping'
                }`}
              />
              <h4 className="text-lg font-bold text-white tracking-tight">
                {isFailed
                  ? 'Backup Failed'
                  : isCompleted
                  ? 'Snapshot Verified & Saved'
                  : 'Cloud Backup in Progress'}
              </h4>
              {backupMode && !isFailed && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                  {backupMode}
                </span>
              )}
            </div>

            <p className={`text-sm max-w-md line-clamp-2 leading-relaxed ${isFailed ? 'text-rose-200/90' : 'text-slate-300'}`}>
              {message || 'Running server-side AES-256-GCM encryption & SHA-256 verification...'}
            </p>

            {/* Metrics Chips */}
            {!isFailed && (
              <div className="flex items-center gap-2 pt-1 flex-wrap text-xs">
                {speedBytesPerSec && speedBytesPerSec > 0 ? (
                  <div className="px-2.5 py-1 rounded-xl bg-indigo-500/20 border border-indigo-500/30 text-indigo-300 flex items-center gap-1 font-mono font-medium">
                    <Zap size={13} className="text-amber-400" />
                    <span>{BackupService.formatSize(speedBytesPerSec)}/s</span>
                  </div>
                ) : null}

                {uploadedBytes !== undefined && totalBytes !== undefined && totalBytes > 0 ? (
                  <div className="px-2.5 py-1 rounded-xl bg-white/[0.04] border border-white/10 text-slate-300 font-mono">
                    {BackupService.formatSize(uploadedBytes)} / {BackupService.formatSize(totalBytes)}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </div>

        {/* Right: Stage Stepper */}
        <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-2 lg:grid-cols-4 gap-3 w-full md:w-auto">
          {stages.map((st, idx) => {
            const Icon = st.icon;
            const isDone = isCompleted || (!isFailed && idx < currentIdx) || (isFailed && idx < currentIdx);
            const isStageFailed = isFailed && idx === currentIdx;
            const isCurrent = !isCompleted && !isFailed && idx === currentIdx;

            return (
              <div
                key={st.key}
                className={`p-3 rounded-2xl border transition-all flex flex-col items-center text-center gap-2 min-w-[90px] ${
                  isStageFailed
                    ? 'bg-rose-500/15 border-rose-500/40 text-rose-300 ring-1 ring-rose-400/30'
                    : isDone
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : isCurrent
                    ? 'bg-indigo-500/20 border-indigo-500/40 text-indigo-200 ring-1 ring-indigo-400/30'
                    : 'bg-white/[0.02] border-white/[0.06] text-slate-500'
                }`}
              >
                <div
                  className={`p-2 rounded-xl ${
                    isStageFailed
                      ? 'bg-rose-500/25 text-rose-400'
                      : isDone
                      ? 'bg-emerald-500/20 text-emerald-400'
                      : isCurrent
                      ? 'bg-indigo-500/30 text-indigo-300 animate-bounce'
                      : 'bg-white/[0.04]'
                  }`}
                >
                  {isStageFailed ? <AlertTriangle size={16} /> : <Icon size={16} />}
                </div>
                <span className="text-xs font-semibold">{st.label}</span>
              </div>
            );
          })}
        </div>
      </div>
    </motion.div>
  );
}
