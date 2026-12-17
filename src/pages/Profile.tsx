import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { useStore } from '../context/StoreContext';
import { isActivePendingTransaction, roundCurrency, getLocalTodayString } from '../lib/financeMath';
import { 
  User, Mail, Phone, MapPin, Globe, Building2, BadgeCheck, 
  Calendar, ShieldCheck, Smartphone, Edit3, Share2, Download, 
  Camera, CheckCircle2, ChevronRight, Activity, Clock, Award, Wallet, 
  ArrowUpRight, ArrowDownLeft, Sparkles, TrendingUp, Lock, Eye, QrCode,
  FileText, Shield, Zap, RefreshCw, AlertCircle, Check, Star, Heart, MessageSquare, X, Target
} from 'lucide-react';
import { cn } from '../lib/utils';
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';

import PremiumProfileCard from '../components/ui/PremiumProfileCard';

export default function Profile() {
  const { userProfile, customers, transactions, generalSettings, updateUserProfile, dataStatus } = useStore();
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [selectedAchievement, setSelectedAchievement] = useState<any | null>(null);
  const [selectedDoc, setSelectedDoc] = useState<any | null>(null);
  const hasMigratedGoalRef = useRef(false);
  
  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3000);
  };

  // Money Goal synced permanently in Firestore-backed userProfile.moneyGoal
  const cloudGoal = userProfile?.moneyGoal && Number(userProfile.moneyGoal) > 0 ? Number(userProfile.moneyGoal) : null;
  const legacySavedGoal = (() => {
    try {
      const saved = localStorage.getItem('smartledger_money_goal');
      return saved && Number(saved) > 0 ? Math.max(1000, Number(saved)) : null;
    } catch {
      return null;
    }
  })();

  const goalAmount = cloudGoal ?? legacySavedGoal ?? 1000000;
  const [isEditingGoal, setIsEditingGoal] = useState(false);
  const [tempGoalInput, setTempGoalInput] = useState(goalAmount.toString());

  useEffect(() => {
    if (dataStatus === 'success' && !hasMigratedGoalRef.current && !cloudGoal && legacySavedGoal) {
      hasMigratedGoalRef.current = true;
      updateUserProfile({ moneyGoal: legacySavedGoal });
      try {
        localStorage.removeItem('smartledger_money_goal');
      } catch {}
    }
  }, [dataStatus, cloudGoal, legacySavedGoal, updateUserProfile]);

  // Financial calculations
  const totalCustomers = customers ? customers.length : 0;
  const activeCustomersList = customers ? customers.filter(c => transactions?.some(t => t.personName === c.name)) : [];
  const activeCustomers = activeCustomersList.length;
  const totalReceived = transactions ? roundCurrency(transactions.filter(t => t.type === 'received').reduce((sum, t) => sum + (Number(t.amount) || 0), 0)) : 0;
  const totalPending = transactions ? roundCurrency(transactions.filter(t => isActivePendingTransaction(t)).reduce((sum, t) => sum + (Number(t.amount) || 0), 0)) : 0;
  const totalPendingCreated = transactions ? roundCurrency(transactions.filter(t => t.type === 'pending').reduce((sum, t) => sum + (Number(t.amount) || 0), 0)) : 0;
  const recoveredPayments = transactions ? roundCurrency(transactions.filter(t => t.type === 'received' && t.purpose?.includes('Settled')).reduce((sum, t) => sum + (Number(t.amount) || 0), 0)) : 0;

  const collectionRate = (totalReceived + totalPending) > 0 ? Math.round((totalReceived / (totalReceived + totalPending)) * 100) : 0;
  const recoveryRate = totalPendingCreated > 0 ? Math.round((recoveredPayments / totalPendingCreated) * 100) : 0;
  
  // Calculate average monthly income
  const completedTransactions = transactions ? transactions.filter(t => t.type === 'received') : [];
  const monthlyIncomes: { [key: string]: number } = {};
  completedTransactions.forEach(t => {
      if (!t.date) return;
      const month = String(t.date).substring(0, 7);
      monthlyIncomes[month] = roundCurrency((monthlyIncomes[month] || 0) + Number(t.amount));
  });
  const incomeValues = Object.values(monthlyIncomes);
  const avgMonthlyIncome = incomeValues.length > 0 ? Math.round(incomeValues.reduce((a, b) => a + b, 0) / incomeValues.length) : 0;

  // Trend calculations (current month vs previous)
  const currentMonth = getLocalTodayString(generalSettings?.timezone).substring(0, 7);
  const prevMonthDate = new Date();
  prevMonthDate.setMonth(prevMonthDate.getMonth() - 1);
  const prevMonth = prevMonthDate.toISOString().substring(0, 7);
  
  const getIncomeForMonth = (month: string) => completedTransactions.filter(t => t.date && String(t.date).startsWith(month)).reduce((sum, t) => sum + Number(t.amount), 0);
  const prevIncome = getIncomeForMonth(prevMonth);
  const currIncome = getIncomeForMonth(currentMonth);
  const incomeTrend = prevIncome > 0 ? Math.round(((currIncome - prevIncome) / prevIncome) * 100) : 0;

  // Auto-calculated current savings from SmartLedger balance (Net = Received - Pending)
  const currentSavings = Math.max(0, roundCurrency(totalReceived - totalPending));
  const remainingAmount = Math.max(0, roundCurrency(goalAmount - currentSavings));
  const progressPercentage = goalAmount > 0 
    ? Math.min(100, Math.round((currentSavings / goalAmount) * 100)) 
    : 0;

  const handleSaveGoal = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const parsed = roundCurrency(parseFloat(tempGoalInput.replace(/[^0-9.]/g, '')));
    if (isNaN(parsed) || parsed <= 0) {
      showToast("Please enter a valid goal amount!");
      return;
    }
    updateUserProfile({ moneyGoal: parsed, updatedAt: new Date().toISOString() });
    try {
      localStorage.removeItem('smartledger_money_goal');
    } catch {}
    setIsEditingGoal(false);
    showToast(`Money goal updated to ₹${parsed.toLocaleString('en-IN')}!`);
  };

  const financialTrendData = [
    { month: 'Jan', income: 95000, pending: 20000 },
    { month: 'Feb', income: 110000, pending: 15000 },
    { month: 'Mar', income: 105000, pending: 18000 },
    { month: 'Apr', income: 130000, pending: 12000 },
    { month: 'May', income: 142000, pending: 14000 },
    { month: 'Jun', income: 155000, pending: 9000 },
  ];

  const achievementsList = [
    { id: '1', title: 'First Customer', desc: 'Added your very first client to SmartLedger', unlocked: true, icon: Award, date: 'Jan 15, 2024' },
    { id: '2', title: '₹1 Lakh Received', desc: 'Successfully collected over ₹1 Lakh in revenue', unlocked: true, icon: Wallet, date: 'Feb 20, 2024' },
    { id: '3', title: '30 Day Streak', desc: 'Maintained active ledger entries for 30 consecutive days', unlocked: true, icon: Zap, date: 'Mar 10, 2024' },
    { id: '4', title: 'Zero Pending Month', desc: 'Closed a month with 0% pending collection dues', unlocked: false, icon: ShieldCheck, date: 'In Progress' },
    { id: '5', title: 'Diamond Member', desc: 'Reached Platinum+ tier with verified business status', unlocked: true, icon: Star, date: 'Jun 01, 2024' },
  ];

  const timelineEvents = [
    { date: 'Jan 10, 2024', title: 'Account Created', desc: 'Sharma Digital Enterprises registered on SmartLedgerX' },
    { date: 'Jan 15, 2024', title: 'First Transaction', desc: 'Received ₹15,000 opening invoice from Aarav Patel' },
    { date: 'Aug 12, 2024', title: 'Highest Collection', desc: 'Successfully settled single record of ₹75,000' },
    { date: 'Dec 01, 2024', title: 'Premium Purchased', desc: 'Upgraded to Enterprise Security & AI Insights suite' },
    { date: 'Today', title: 'Latest Login', desc: 'Secure session authenticated via Biometric & 2FA' },
  ];

  const documentsList = [
    { id: 'doc1', name: 'PAN Card (Business)', status: 'Verified', date: 'Jan 10, 2024', type: 'PDF Document' },
    { id: 'doc2', name: 'Aadhaar Card (Director)', status: 'Verified', date: 'Jan 10, 2024', type: 'PDF Document' },
    { id: 'doc3', name: 'GST Registration Certificate', status: 'Verified', date: 'Jan 12, 2024', type: 'Official Certificate' },
    { id: 'doc4', name: 'Business Trade License', status: 'Verified', date: 'Feb 01, 2024', type: 'License Document' },
    { id: 'doc5', name: 'Cancelled Cheque (Current A/c)', status: 'Verified', date: 'Jan 15, 2024', type: 'Bank Verification' },
    { id: 'doc6', name: 'Company Logo & Branding Kit', status: 'Uploaded', date: 'Mar 20, 2024', type: 'PNG/Vector Kit' },
  ];

  return (
    <div className="w-full text-white space-y-8 overflow-x-hidden">
      
      {/* Toast Notification Banner */}
      <AnimatePresence>
        {toastMessage && (
          <motion.div 
            initial={{ opacity: 0, y: -20, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -20, scale: 0.95 }}
            className="fixed top-6 right-6 z-50 bg-emerald-600/90 text-white px-6 py-3.5 rounded-2xl shadow-2xl flex items-center gap-3 border border-emerald-400/30 backdrop-blur-xl font-medium text-sm"
          >
            <CheckCircle2 size={20} className="text-white" />
            <span>{toastMessage}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Ambient Background Lights */}
      <div className="fixed inset-0 z-0 pointer-events-none overflow-hidden">
        <div className="absolute top-[-5%] left-1/2 -translate-x-1/2 w-[600px] h-[350px] bg-indigo-600/10 rounded-full blur-[150px]" />
        <div className="absolute top-[20%] right-[-10%] w-[450px] h-[450px] bg-purple-600/10 rounded-full blur-[160px]" />
        <div className="absolute bottom-[10%] left-[-10%] w-[400px] h-[400px] bg-emerald-600/10 rounded-full blur-[140px]" />
      </div>

      <div className="relative z-10 max-w-7xl mx-auto px-4 pt-6 md:pt-10 space-y-8">
        
        {/* CENTERPIECE: DIGITAL IDENTITY CARD (ULTRA-LUXURY ATM/CREDIT CARD AESTHETIC) */}
        <div className="flex justify-center w-full">
          <PremiumProfileCard />
        </div>

        {/* SIX PREMIUM GLASS CARDS IN RESPONSIVE 3x2 GRID (3 Cols Desktop, 2 Cols Tablet, 1 Col Mobile) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 md:gap-5">
          {[
            { title: 'Total Received', value: `₹${totalReceived.toLocaleString()}`, change: `${incomeTrend >= 0 ? '+' : ''}${incomeTrend}%`, icon: ArrowDownLeft, color: 'text-emerald-400', bg: 'bg-emerald-500/10 border-emerald-500/20' },
            { title: 'Total Pending', value: `₹${totalPending.toLocaleString()}`, change: 'Active', icon: ArrowUpRight, color: 'text-amber-400', bg: 'bg-amber-500/10 border-amber-500/20' },
            { title: 'Active Customers', value: `${activeCustomers} / ${totalCustomers}`, change: totalCustomers > 0 ? `${Math.round((activeCustomers/totalCustomers)*100)}% Active` : '0% Active', icon: User, color: 'text-indigo-400', bg: 'bg-indigo-500/10 border-indigo-500/20' },
            { title: 'Collection Rate', value: `${collectionRate}%`, change: 'Optimal', icon: TrendingUp, color: 'text-blue-400', bg: 'bg-blue-500/10 border-blue-500/20' },
            { title: 'Recovery Rate', value: `${recoveryRate}%`, change: 'High Trust', icon: ShieldCheck, color: 'text-purple-400', bg: 'bg-purple-500/10 border-purple-500/20' },
            { title: 'Avg Monthly Income', value: `₹${avgMonthlyIncome.toLocaleString()}`, change: `${incomeTrend >= 0 ? '+' : ''}${incomeTrend}%`, icon: Wallet, color: 'text-emerald-400', bg: 'bg-emerald-500/10 border-emerald-500/20' },
          ].map((card, idx) => {
            const Icon = card.icon;
            return (
              <motion.div 
                key={idx} 
                whileHover={{ scale: 1.02, y: -2 }}
                transition={{ duration: 0.2 }}
                className="relative overflow-hidden bg-white/[0.03] border border-white/10 hover:border-indigo-500/40 rounded-2xl p-5 backdrop-blur-xl transition-all shadow-xl flex flex-col justify-between group"
              >
                <div className="absolute top-0 right-0 w-24 h-24 bg-gradient-to-br from-white/5 to-transparent rounded-full blur-xl pointer-events-none group-hover:bg-indigo-500/10 transition-colors" />
                
                <div className="flex items-center justify-between mb-3 relative z-10">
                  <div className={cn("w-10 h-10 rounded-xl flex items-center justify-center border backdrop-blur-md", card.bg, card.color)}>
                    <Icon size={20} />
                  </div>
                  <span className="text-[11px] font-bold px-2.5 py-1 rounded-full bg-white/5 text-slate-300 border border-white/10 font-mono">
                    {card.change}
                  </span>
                </div>
                
                <div className="relative z-10">
                  <div className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mb-1 font-mono">
                    {card.value}
                  </div>
                  <div className="text-xs font-semibold text-slate-400 tracking-wide">
                    {card.title}
                  </div>
                </div>
              </motion.div>
            );
          })}
        </div>

        {/* MONEY GOAL CARD (PREMIUM GLASSMORPHISM SAVINGS TRACKER) */}
        <motion.div 
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="relative overflow-hidden bg-white/[0.03] border border-white/10 hover:border-emerald-500/30 rounded-3xl p-6 md:p-8 backdrop-blur-xl shadow-2xl transition-all duration-300 group"
        >
          {/* Subtle Background Glows */}
          <div className="absolute top-0 right-0 w-80 h-80 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none group-hover:bg-emerald-500/15 transition-colors" />
          <div className="absolute bottom-0 left-0 w-64 h-64 bg-indigo-500/10 rounded-full blur-3xl pointer-events-none" />

          {/* Card Header */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6 relative z-10 border-b border-white/10 pb-5">
            <div className="flex items-center gap-3.5">
              <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-emerald-500/20 via-teal-500/20 to-indigo-500/20 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shadow-[0_0_20px_rgba(16,185,129,0.25)]">
                <Target size={24} />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-xl sm:text-2xl font-bold text-white tracking-tight">Money Goal</h2>
                  <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 text-[11px] font-bold uppercase tracking-wider font-mono">
                    Auto-Tracked
                  </span>
                </div>
                <p className="text-slate-400 text-xs sm:text-sm">Current savings synced live from SmartLedger balance</p>
              </div>
            </div>

            <button
              onClick={() => {
                setTempGoalInput(goalAmount.toString());
                setIsEditingGoal(true);
              }}
              className="px-4 py-2.5 bg-white/5 hover:bg-white/10 border border-white/15 hover:border-emerald-500/40 text-white rounded-xl text-xs font-semibold transition-all shadow-md flex items-center gap-2 cursor-pointer w-max shrink-0"
            >
              <Edit3 size={15} className="text-emerald-400" />
              <span>Edit Goal</span>
            </button>
          </div>

          {/* Main Content Layout: Progress Gauge + Metric Cards */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center relative z-10 mb-6">
            
            {/* Left Circular Gauge */}
            <div className="lg:col-span-4 flex flex-col items-center justify-center bg-black/40 border border-white/5 rounded-2xl p-6 text-center">
              <div className="relative w-36 h-36 flex items-center justify-center">
                <svg className="w-full h-full transform -rotate-90" viewBox="0 0 100 100">
                  <circle 
                    cx="50" 
                    cy="50" 
                    r="40" 
                    stroke="currentColor" 
                    strokeWidth="8" 
                    className="text-white/10 fill-none" 
                  />
                  <circle 
                    cx="50" 
                    cy="50" 
                    r="40" 
                    stroke="currentColor" 
                    strokeWidth="8" 
                    strokeLinecap="round"
                    className="text-emerald-400 fill-none transition-all duration-1000 ease-out" 
                    style={{
                      strokeDasharray: 251.32,
                      strokeDashoffset: 251.32 - (251.32 * progressPercentage) / 100
                    }}
                  />
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center">
                  <span className="text-3xl font-extrabold text-white font-mono tracking-tight">{progressPercentage}%</span>
                  <span className="text-[10px] text-emerald-400 font-bold uppercase tracking-widest mt-0.5">
                    {progressPercentage >= 100 ? 'Achieved!' : 'Reached'}
                  </span>
                </div>
              </div>
            </div>

            {/* Right Metrics Grid */}
            <div className="lg:col-span-8 grid grid-cols-1 sm:grid-cols-3 gap-4">
              {/* Metric 1: Goal Amount */}
              <div className="bg-black/40 border border-white/10 rounded-2xl p-4 flex flex-col justify-between">
                <div className="text-slate-400 text-xs font-semibold uppercase tracking-wider mb-1">Goal Amount</div>
                <div className="text-xl sm:text-2xl font-extrabold text-white font-mono truncate">
                  ₹{goalAmount.toLocaleString('en-IN')}
                </div>
                <div className="text-[11px] text-indigo-400 font-medium mt-2 flex items-center gap-1">
                  <Sparkles size={12} /> Target Limit
                </div>
              </div>

              {/* Metric 2: Current Savings */}
              <div className="bg-black/40 border border-white/10 rounded-2xl p-4 flex flex-col justify-between">
                <div className="text-slate-400 text-xs font-semibold uppercase tracking-wider mb-1">Current Savings</div>
                <div className="text-xl sm:text-2xl font-extrabold text-emerald-400 font-mono truncate">
                  ₹{currentSavings.toLocaleString('en-IN')}
                </div>
                <div className="text-[11px] text-emerald-400/80 font-medium mt-2 flex items-center gap-1">
                  <CheckCircle2 size={12} /> SmartLedger Sync
                </div>
              </div>

              {/* Metric 3: Remaining Amount */}
              <div className="bg-black/40 border border-white/10 rounded-2xl p-4 flex flex-col justify-between">
                <div className="text-slate-400 text-xs font-semibold uppercase tracking-wider mb-1">Remaining</div>
                <div className={cn("text-xl sm:text-2xl font-extrabold font-mono truncate", remainingAmount === 0 ? "text-emerald-400" : "text-amber-400")}>
                  ₹{remainingAmount.toLocaleString('en-IN')}
                </div>
                <div className="text-[11px] text-amber-400/80 font-medium mt-2 flex items-center gap-1">
                  <Clock size={12} /> To Collect
                </div>
              </div>
            </div>

          </div>

          {/* Animated Progress Bar Footer */}
          <div className="space-y-2 relative z-10">
            <div className="flex justify-between items-center text-xs font-semibold">
              <span className="text-slate-400">Goal Progress</span>
              <span className="text-emerald-400 font-mono font-bold">₹{currentSavings.toLocaleString('en-IN')} / ₹{goalAmount.toLocaleString('en-IN')} ({progressPercentage}%)</span>
            </div>
            <div className="w-full h-3 bg-black/50 rounded-full overflow-hidden p-0.5 border border-white/10">
              <motion.div 
                initial={{ width: 0 }}
                animate={{ width: `${progressPercentage}%` }}
                transition={{ duration: 0.8, ease: "easeOut" }}
                className="h-full bg-gradient-to-r from-emerald-500 via-teal-400 to-indigo-500 rounded-full shadow-[0_0_12px_rgba(16,185,129,0.5)]"
              />
            </div>
          </div>
        </motion.div>

      </div>

      {/* EDIT MONEY GOAL MODAL */}
      <AnimatePresence>
        {isEditingGoal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
            <motion.div 
              initial={{ scale: 0.9, opacity: 0 }} 
              animate={{ scale: 1, opacity: 1 }} 
              exit={{ scale: 0.9, opacity: 0 }} 
              className="bg-[#121212] border border-white/15 rounded-3xl p-6 sm:p-8 max-w-md w-full shadow-2xl space-y-6 relative overflow-hidden"
            >
              <div className="flex items-center justify-between border-b border-white/10 pb-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center border border-emerald-500/30">
                    <Target size={20} />
                  </div>
                  <div>
                    <h3 className="text-xl font-bold text-white">Edit Money Goal</h3>
                    <p className="text-xs text-slate-400">Set your financial target amount</p>
                  </div>
                </div>
                <button 
                  onClick={() => setIsEditingGoal(false)} 
                  className="p-2 text-slate-400 hover:text-white rounded-xl hover:bg-white/5 cursor-pointer transition"
                >
                  <X size={20} />
                </button>
              </div>

              <form onSubmit={handleSaveGoal} className="space-y-5">
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-2">
                    Goal Amount (₹)
                  </label>
                  <div className="relative flex items-center">
                    <span className="absolute left-4 text-xl font-extrabold text-emerald-400 font-mono">₹</span>
                    <input 
                      type="number"
                      min="1"
                      step="1"
                      value={tempGoalInput}
                      onChange={(e) => setTempGoalInput(e.target.value)}
                      placeholder="e.g. 1000000"
                      className="w-full bg-black/60 border border-white/15 rounded-2xl pl-10 pr-4 py-3.5 text-white font-mono text-xl font-bold focus:outline-none focus:border-emerald-500 transition shadow-inner"
                      autoFocus
                    />
                  </div>
                  {tempGoalInput && !isNaN(Number(tempGoalInput.replace(/[^0-9.]/g, ''))) && Number(tempGoalInput.replace(/[^0-9.]/g, '')) > 0 && (
                    <div className="mt-2 text-xs font-mono text-emerald-400 flex items-center justify-between px-1">
                      <span className="text-slate-400 font-sans">Formatted Target:</span>
                      <span className="font-bold">₹{Number(tempGoalInput.replace(/[^0-9.]/g, '')).toLocaleString('en-IN')}</span>
                    </div>
                  )}
                </div>

                {/* Quick Presets */}
                <div>
                  <label className="block text-[11px] font-medium text-slate-400 mb-2">
                    Quick Presets:
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {[
                      { label: '₹5 Lakhs', val: 500000 },
                      { label: '₹10 Lakhs', val: 1000000 },
                      { label: '₹25 Lakhs', val: 2500000 },
                      { label: '₹50 Lakhs', val: 5000000 },
                      { label: '₹1 Crore', val: 10000000 },
                    ].map((preset, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => setTempGoalInput(preset.val.toString())}
                        className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 hover:border-emerald-500/40 text-xs font-mono font-medium text-slate-300 hover:text-white transition cursor-pointer"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex gap-3 pt-2">
                  <button 
                    type="button"
                    onClick={() => setIsEditingGoal(false)} 
                    className="flex-1 py-3 bg-white/5 hover:bg-white/10 rounded-xl font-medium text-sm text-slate-300 transition cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button 
                    type="submit"
                    className="flex-1 py-3 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl font-semibold text-sm transition shadow-lg cursor-pointer"
                  >
                    Save Goal
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* ACHIEVEMENT DETAILS MODAL */}
      <AnimatePresence>
        {selectedAchievement && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
            <motion.div initial={{ scale: 0.9, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.9, opacity: 0 }} className="vision-glass rounded-[24px] p-8 max-w-md w-full shadow-2xl space-y-6">
              <div className="flex items-center justify-between">
                <div className="w-12 h-12 rounded-2xl bg-amber-500/20 text-amber-400 flex items-center justify-center">
                  <selectedAchievement.icon size={24} />
                </div>
                <button onClick={() => setSelectedAchievement(null)} className="p-2 text-slate-400 hover:text-white cursor-pointer"><X size={20} /></button>
              </div>
              <div>
                <h3 className="text-2xl font-bold text-white mb-1">{selectedAchievement.title}</h3>
                <p className="text-sm text-slate-400 mb-4">{selectedAchievement.desc}</p>
                <div className="p-4 rounded-xl bg-black/40 border border-white/5 space-y-2 text-xs">
                  <div className="flex justify-between"><span className="text-slate-400">Status</span><span className="text-amber-400 font-bold uppercase">{selectedAchievement.unlocked ? 'Unlocked' : 'Locked'}</span></div>
                  <div className="flex justify-between"><span className="text-slate-400">Milestone Date</span><span className="text-white font-mono">{selectedAchievement.date}</span></div>
                </div>
              </div>
              <button onClick={() => setSelectedAchievement(null)} className="w-full py-3 bg-white/10 hover:bg-white/20 rounded-xl font-semibold text-sm transition cursor-pointer">Close</button>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* DOCUMENT PREVIEW MODAL */}
      <AnimatePresence>
        {selectedDoc && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
            <motion.div initial={{ scale: 0.9, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.9, opacity: 0 }} className="vision-glass rounded-[24px] p-8 max-w-md w-full shadow-2xl space-y-6">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <FileText className="text-emerald-400" size={24} />
                  <h3 className="text-xl font-bold text-white">{selectedDoc.name}</h3>
                </div>
                <button onClick={() => setSelectedDoc(null)} className="p-2 text-slate-400 hover:text-white cursor-pointer"><X size={20} /></button>
              </div>
              <div className="p-6 rounded-2xl vision-glass text-center space-y-3">
                <FileText size={48} className="mx-auto text-emerald-400/60" />
                <div className="text-sm text-slate-300 font-medium">Verified Compliance Document</div>
                <div className="text-xs text-slate-500 font-mono">ID: {selectedDoc.id} • {selectedDoc.date}</div>
              </div>
              <div className="flex gap-3">
                <button onClick={() => setSelectedDoc(null)} className="flex-1 py-3 bg-white/5 hover:bg-white/10 rounded-xl font-medium text-sm cursor-pointer">Cancel</button>
                <button onClick={() => { showToast(`Downloading ${selectedDoc.name}...`); setSelectedDoc(null); }} className="flex-1 py-3 bg-emerald-600 hover:bg-emerald-500 rounded-xl font-semibold text-sm transition shadow-lg cursor-pointer">Download PDF</button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

    </div>
  );
}
