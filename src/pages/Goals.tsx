import React, { useState, useEffect, useRef } from 'react';
import { motion } from 'motion/react';
import { Target, Plus, Trash2 } from 'lucide-react';
import { formatCurrency } from '../lib/utils';
import { useStore } from '../context/StoreContext';
import { roundCurrency } from '../lib/financeMath';
import DataStateGuard from '../components/ui/DataStateGuard';

export default function Goals() {
  const {
    savingsGoals,
    addSavingsGoal,
    updateSavingsGoal,
    deleteSavingsGoal,
    dataStatus,
    dataError,
    retryFetchData,
  } = useStore();

  const [newGoalName, setNewGoalName] = useState('');
  const [newGoalAmount, setNewGoalAmount] = useState('');
  const hasMigratedRef = useRef(false);

  // One-time safe migration of any legacy localStorage goals into Firestore-backed StoreContext
  useEffect(() => {
    if (dataStatus !== 'success' || hasMigratedRef.current) return;
    hasMigratedRef.current = true;
    try {
      const saved = localStorage.getItem('smartledger_manual_goals');
      if (!saved) return;
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const existingNames = new Set(
          (savingsGoals || []).map((g) => g.name.trim().toLowerCase())
        );
        for (const g of parsed) {
          const name = String(g?.name || '').trim();
          const targetAmount = roundCurrency(Number(g?.targetAmount) || 0);
          const savedAmount = roundCurrency(Number(g?.currentAmount ?? g?.savedAmount) || 0);
          if (name && targetAmount > 0 && !existingNames.has(name.toLowerCase())) {
            addSavingsGoal({
              name,
              targetAmount,
              savedAmount,
              deadline: g?.deadline || '',
            });
          }
        }
        localStorage.removeItem('smartledger_manual_goals');
      }
    } catch {}
  }, [dataStatus, savingsGoals, addSavingsGoal]);

  const goals = savingsGoals || [];

  const handleAddGoal = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newGoalName.trim();
    const parsedTarget = roundCurrency(Number(newGoalAmount));
    if (!trimmed || !Number.isFinite(parsedTarget) || parsedTarget <= 0) return;

    addSavingsGoal({
      name: trimmed,
      targetAmount: parsedTarget,
      savedAmount: 0,
      deadline: '',
    });
    setNewGoalName('');
    setNewGoalAmount('');
  };

  const handleDeleteGoal = (id: string) => {
    deleteSavingsGoal(id);
  };

  const handleUpdateProgress = (id: string, amount: number) => {
    const target = goals.find((g) => g.id === id);
    if (!target) return;
    const nextSaved = roundCurrency(
      Math.min(target.targetAmount, (Number(target.savedAmount) || 0) + amount)
    );
    updateSavingsGoal(id, { savedAmount: nextSaved });
  };

  return (
    <DataStateGuard
      status={dataStatus}
      error={dataError}
      onRetry={retryFetchData}
      loadingMessage="Loading your savings goals..."
      skeletonType="cards"
    >
      <div className="w-full space-y-8 animate-[fade-in-up_0.4s_ease-out_forwards]">
        <header>
          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500/20 to-purple-500/20 flex items-center justify-center text-indigo-400">
              <Target size={24} />
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-white">Goal Tracker</h1>
          </div>
          <p className="text-slate-400">Set and track your financial goals synced across all devices.</p>
        </header>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          <div className="space-y-6 lg:col-span-1">
            <div className="bg-[#0a0b10] border border-white/5 rounded-2xl p-4 sm:p-6">
              <h2 className="text-lg font-bold text-white flex items-center gap-2 mb-6">
                <Plus size={20} className="text-indigo-400" />
                Add a New Goal
              </h2>

              <form onSubmit={handleAddGoal} className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-sm font-semibold text-slate-400">Goal Name</label>
                  <input
                    type="text"
                    value={newGoalName}
                    onChange={(e) => setNewGoalName(e.target.value)}
                    className="w-full bg-black/20 border border-white/10 rounded-xl min-h-[48px] px-4 text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/50 transition-colors text-sm"
                    placeholder="e.g. New Car, Dream Vacation"
                    required
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-sm font-semibold text-slate-400">Target Amount</label>
                  <div className="relative">
                    <span className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500">₹</span>
                    <input
                      type="number"
                      value={newGoalAmount}
                      onChange={(e) => setNewGoalAmount(e.target.value)}
                      className="w-full bg-black/20 border border-white/10 rounded-xl min-h-[48px] pl-8 pr-4 text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/50 transition-colors text-sm"
                      placeholder="50000"
                      required
                      min="1"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={!newGoalName.trim() || !newGoalAmount}
                  className="w-full mt-4 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-semibold min-h-[48px] rounded-xl transition-all flex items-center justify-center gap-2 text-sm shadow-lg shadow-indigo-600/30"
                >
                  <Plus size={18} />
                  Add Goal
                </button>
              </form>
            </div>
          </div>

          <div className="lg:col-span-2 space-y-4">
            <h2 className="text-lg font-bold text-white mb-4">Your Goals</h2>
            {goals.length === 0 ? (
              <div className="bg-[#0a0b10] border border-white/5 rounded-2xl p-6 sm:p-8 text-center flex flex-col items-center">
                <div className="w-16 h-16 rounded-full bg-white/5 flex items-center justify-center text-slate-400 mb-4">
                  <Target size={32} />
                </div>
                <p className="text-slate-300 font-medium">No goals yet</p>
                <p className="text-sm text-slate-500 mt-2">Create your first goal to start tracking.</p>
              </div>
            ) : (
              goals.map((goal) => {
                const savedAmt = Number(goal.savedAmount) || 0;
                const targetAmt = Number(goal.targetAmount) || 1;
                const progress = Math.min(100, Math.round((savedAmt / targetAmt) * 100));
                return (
                  <motion.div
                    key={goal.id}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="bg-[#0a0b10] border border-white/5 rounded-2xl p-4 sm:p-6"
                  >
                    <div className="flex justify-between items-start mb-4">
                      <div>
                        <h3 className="font-bold text-white text-base sm:text-lg">{goal.name}</h3>
                        <p className="text-xs sm:text-sm text-slate-400 mt-1">Target: {formatCurrency(goal.targetAmount)}</p>
                      </div>
                      <button
                        onClick={() => handleDeleteGoal(goal.id)}
                        aria-label="Delete goal"
                        className="text-slate-500 hover:text-red-400 transition-colors p-2.5 min-h-[44px] min-w-[44px] flex items-center justify-center"
                      >
                        <Trash2 size={18} />
                      </button>
                    </div>

                    <div className="space-y-2 mt-4">
                      <div className="flex justify-between text-xs sm:text-sm">
                        <span className="text-indigo-400 font-medium">{formatCurrency(savedAmt)}</span>
                        <span className="text-slate-400">{progress}%</span>
                      </div>
                      <div className="h-2 w-full bg-white/10 rounded-full overflow-hidden">
                        <div className="h-full bg-indigo-500 rounded-full transition-all duration-500" style={{ width: `${progress}%` }}></div>
                      </div>
                    </div>

                    <div className="mt-4 pt-4 border-t border-white/5 flex flex-wrap gap-2">
                      <button
                        onClick={() => handleUpdateProgress(goal.id, 1000)}
                        className="px-3.5 py-2 min-h-[38px] text-xs font-medium bg-white/5 hover:bg-white/10 active:scale-95 rounded-lg text-slate-300 transition-all flex items-center justify-center"
                      >
                        + ₹1,000
                      </button>
                      <button
                        onClick={() => handleUpdateProgress(goal.id, 5000)}
                        className="px-3.5 py-2 min-h-[38px] text-xs font-medium bg-white/5 hover:bg-white/10 active:scale-95 rounded-lg text-slate-300 transition-all flex items-center justify-center"
                      >
                        + ₹5,000
                      </button>
                    </div>
                  </motion.div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </DataStateGuard>
  );
}
