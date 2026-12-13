import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'motion/react';
import {
  Wallet,
  ArrowRight,
  ArrowUpRight,
  ArrowDownLeft,
  Clock,
  BarChart3,
  History,
  FileSpreadsheet,
  ChevronDown,
  Menu,
  X,
  Check,
  Mail,
} from 'lucide-react';
import { useStore } from '../context/StoreContext';
import { getDeviceSession } from '../lib/deviceAuthSession';

type PreviewPeriod = 'this_month' | 'last_month';

const PREVIEW_DATA: Record<
  PreviewPeriod,
  {
    label: string;
    balance: string;
    delta: string;
    income: string;
    expenses: string;
    dueMoney: string;
    bars: { month: string; incomePct: number; expensePct: number; active?: boolean }[];
    entries: {
      title: string;
      category: string;
      date: string;
      amount: string;
      type: 'in' | 'out' | 'due';
    }[];
  }
> = {
  this_month: {
    label: 'This Month',
    balance: '₹1,42,850',
    delta: '+14.2% vs last month',
    income: '₹94,500',
    expenses: '₹41,200',
    dueMoney: '₹12,400',
    bars: [
      { month: 'Oct', incomePct: 68, expensePct: 44 },
      { month: 'Nov', incomePct: 74, expensePct: 49 },
      { month: 'Dec', incomePct: 82, expensePct: 58 },
      { month: 'Jan', incomePct: 71, expensePct: 42 },
      { month: 'Feb', incomePct: 79, expensePct: 46 },
      { month: 'Mar', incomePct: 92, expensePct: 48, active: true },
    ],
    entries: [
      {
        title: 'Monthly Salary Credit',
        category: 'Income · Bank Transfer',
        date: '12 Mar',
        amount: '+₹78,000',
        type: 'in',
      },
      {
        title: 'Apartment Rent & Maintenance',
        category: 'Expense · Housing',
        date: '10 Mar',
        amount: '-₹22,500',
        type: 'out',
      },
      {
        title: 'Shared Trip Settlement',
        category: 'Due Money · Pending',
        date: 'Due 18 Mar',
        amount: '₹4,800',
        type: 'due',
      },
    ],
  },
  last_month: {
    label: 'Last Month',
    balance: '₹1,25,080',
    delta: '+8.6% vs prior month',
    income: '₹84,200',
    expenses: '₹45,650',
    dueMoney: '₹9,500',
    bars: [
      { month: 'Sep', incomePct: 62, expensePct: 47 },
      { month: 'Oct', incomePct: 68, expensePct: 44 },
      { month: 'Nov', incomePct: 74, expensePct: 49 },
      { month: 'Dec', incomePct: 82, expensePct: 58 },
      { month: 'Jan', incomePct: 71, expensePct: 42 },
      { month: 'Feb', incomePct: 79, expensePct: 46, active: true },
    ],
    entries: [
      {
        title: 'Design Consultation Payout',
        category: 'Income · UPI',
        date: '24 Feb',
        amount: '+₹26,200',
        type: 'in',
      },
      {
        title: 'Groceries & Utilities',
        category: 'Expense · Essentials',
        date: '19 Feb',
        amount: '-₹11,450',
        type: 'out',
      },
      {
        title: 'Equipment Reimbursement',
        category: 'Due Money · Pending',
        date: 'Due 28 Feb',
        amount: '₹9,500',
        type: 'due',
      },
    ],
  },
};

const FAQ_ITEMS = [
  {
    question: 'What can I manage inside Smart Ledger?',
    answer:
      'Smart Ledger brings your everyday personal finances into one workspace. You can set your current balance, log money received and outgoing expenses, track pending due money with due dates, explore visual spending analytics, browse your transaction timeline, and review monthly reports.',
  },
  {
    question: 'Can I download monthly reports of my transactions?',
    answer:
      'Yes. The Monthly Reports section summarizes your monthly income, expenses, and net position, and lets you export statements in PDF or CSV format for your own records.',
  },
  {
    question: 'How do I sign in and protect my account?',
    answer:
      'You can sign in using your Google account, email and password, or mobile QR login approval. Once signed in, you can also turn on optional app PIN lock or Face Unlock on supported devices from Security settings.',
  },
  {
    question: 'Does Smart Ledger work across desktop and mobile browsers?',
    answer:
      'Yes. Your personal ledger is tied to your signed-in account and uses responsive layouts so you can review balances, add entries, or approve logins from desktop or mobile devices.',
  },
  {
    question: 'Is Smart Ledger free to start using?',
    answer:
      'Yes. You can get started for free by signing in with your Google account or creating an account with your email address.',
  },
];

const HOW_IT_WORKS_STEPS = [
  {
    number: '01',
    title: 'Create your free account',
    description:
      'Sign in in seconds with Google, email and password, or mobile QR approval to open your private personal ledger.',
  },
  {
    number: '02',
    title: 'Log income, expenses & dues',
    description:
      'Set your starting balance and record money received, daily spending, and pending dues with clear notes and dates.',
  },
  {
    number: '03',
    title: 'Review insights & monthly reports',
    description:
      'Follow your live balance, spot spending patterns in Analytics, and export clean monthly PDF or CSV statements whenever you need them.',
  },
];

export default function LandingPage() {
  const navigate = useNavigate();
  const { user, isAuthenticated } = useStore();
  const hasSignedInSession = Boolean(user || isAuthenticated || getDeviceSession());

  const [previewPeriod, setPreviewPeriod] = useState<PreviewPeriod>('this_month');
  const [openFaqIndex, setOpenFaqIndex] = useState<number | null>(0);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const activePreview = PREVIEW_DATA[previewPeriod];

  const handlePrimaryAuthNav = (mode: 'signup' | 'signin') => {
    if (hasSignedInSession) {
      navigate('/dashboard');
      return;
    }
    navigate(mode === 'signup' ? '/login?mode=signup' : '/login');
  };

  return (
    <div className="min-h-screen bg-[#090C12] text-[#F8FAFC] font-sans antialiased selection:bg-[#2563EB]/30 selection:text-white overflow-x-clip">
      {/* Subtle architectural top ambient glow — restrained single source */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 top-0 h-[520px] bg-[radial-gradient(ellipse_65%_45%_at_50%_-10%,rgba(37,99,235,0.16),transparent_70%)]"
      />

      {/* TOP NAVIGATION — Strict 3-zone contract */}
      <header className="sticky top-0 z-40 h-16 border-b border-white/[0.08] bg-[#090C12]/85 backdrop-blur-xl">
        <div className="mx-auto flex h-full max-w-7xl items-center justify-between gap-8 px-5 sm:px-8">
          {/* Zone 1: Brand Lockup (single-line, no subtitle or badge) */}
          <Link
            to="/"
            className="flex shrink-0 items-center gap-2.5 text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3B82F6] rounded-lg"
          >
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#2563EB] text-white shadow-[0_6px_20px_rgba(37,99,235,0.35)]">
              <Wallet className="h-[18px] w-[18px]" strokeWidth={2.2} />
            </span>
            <span className="whitespace-nowrap text-[17px] font-bold tracking-[-0.02em]">
              Smart Ledger
            </span>
          </Link>

          {/* Zone 2: Navigation Links (4 single-line links) */}
          <nav aria-label="Primary" className="hidden md:flex items-center gap-8">
            <a
              href="#features"
              className="whitespace-nowrap shrink-0 text-sm font-medium text-[#94A3B8] transition-colors hover:text-white"
            >
              Features
            </a>
            <a
              href="#how-it-works"
              className="whitespace-nowrap shrink-0 text-sm font-medium text-[#94A3B8] transition-colors hover:text-white"
            >
              How It Works
            </a>
            <a
              href="#faq"
              className="whitespace-nowrap shrink-0 text-sm font-medium text-[#94A3B8] transition-colors hover:text-white"
            >
              FAQ
            </a>
            <a
              href="#about"
              className="whitespace-nowrap shrink-0 text-sm font-medium text-[#94A3B8] transition-colors hover:text-white"
            >
              About
            </a>
          </nav>

          {/* Zone 3: Single Primary Header Action + Mobile Toggle */}
          <div className="flex shrink-0 items-center gap-3">
            <button
              type="button"
              onClick={() => handlePrimaryAuthNav('signin')}
              className="hidden sm:inline-flex whitespace-nowrap shrink-0 items-center justify-center rounded-xl bg-[#2563EB] px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#1D4ED8] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#60A5FA]"
            >
              {hasSignedInSession ? 'Open Dashboard' : 'Sign In'}
            </button>

            <button
              type="button"
              aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'}
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/[0.03] text-[#E2E8F0] transition-colors hover:bg-white/[0.08] md:hidden"
            >
              {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
            </button>
          </div>
        </div>

        {/* Mobile Drawer */}
        <AnimatePresence>
          {mobileMenuOpen && (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.18 }}
              className="border-b border-white/[0.08] bg-[#0D111A] px-5 py-4 md:hidden"
            >
              <nav className="flex flex-col gap-1">
                {[
                  { label: 'Features', href: '#features' },
                  { label: 'How It Works', href: '#how-it-works' },
                  { label: 'FAQ', href: '#faq' },
                  { label: 'About', href: '#about' },
                ].map((item) => (
                  <a
                    key={item.href}
                    href={item.href}
                    onClick={() => setMobileMenuOpen(false)}
                    className="rounded-lg px-3 py-2.5 text-sm font-medium text-[#CBD5E1] transition-colors hover:bg-white/[0.05] hover:text-white"
                  >
                    {item.label}
                  </a>
                ))}
                <div className="mt-3 flex flex-col gap-2 border-t border-white/[0.08] pt-3">
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      handlePrimaryAuthNav('signup');
                    }}
                    className="w-full rounded-xl bg-[#2563EB] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
                  >
                    Get Started Free
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      handlePrimaryAuthNav('signin');
                    }}
                    className="w-full rounded-xl border border-white/15 bg-white/[0.03] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-white/[0.08]"
                  >
                    {hasSignedInSession ? 'Open Dashboard' : 'Sign In'}
                  </button>
                </div>
              </nav>
            </motion.div>
          )}
        </AnimatePresence>
      </header>

      <main className="relative z-10">
        {/* HERO SECTION */}
        <section className="mx-auto max-w-7xl px-5 pt-14 pb-20 sm:px-8 sm:pt-20 sm:pb-28 lg:pt-24 lg:pb-32">
          <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-12 lg:gap-10">
            {/* Left Copy Column */}
            <motion.div
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
              className="lg:col-span-6"
            >
              <p className="mb-4 text-xs font-semibold uppercase tracking-[0.16em] text-[#60A5FA]">
                Personal Finance Platform
              </p>

              <h1 className="text-[clamp(2.25rem,4.1vw,3.65rem)] font-bold leading-[1.08] tracking-[-0.03em] text-white [text-wrap:balance]">
                Take Control of Your Money with Smart Ledger
              </h1>

              <p className="mt-6 max-w-xl text-base leading-relaxed text-[#94A3B8] sm:text-lg">
                Track your income, manage expenses and understand your spending with one simple
                personal finance platform.
              </p>

              <div className="mt-9 flex flex-col gap-3.5 sm:flex-row sm:items-center">
                <button
                  type="button"
                  onClick={() => handlePrimaryAuthNav('signup')}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#2563EB] px-6 py-3.5 text-sm font-semibold text-white shadow-[0_12px_32px_rgba(37,99,235,0.32)] transition-all hover:bg-[#1D4ED8] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#60A5FA]"
                >
                  <span>Get Started Free</span>
                  <ArrowRight className="h-4 w-4" />
                </button>

                <button
                  type="button"
                  onClick={() => handlePrimaryAuthNav('signin')}
                  className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/15 bg-[#111622] px-6 py-3.5 text-sm font-semibold text-[#F8FAFC] transition-colors hover:border-white/30 hover:bg-[#171E2E] focus:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
                >
                  <span>Sign In</span>
                </button>
              </div>

              <div className="mt-10 flex flex-wrap items-center gap-x-6 gap-y-2.5 border-t border-white/[0.08] pt-6 text-sm text-[#94A3B8]">
                <span className="inline-flex items-center gap-2">
                  <Check className="h-4 w-4 text-[#60A5FA]" />
                  <span>Income, expenses &amp; due money</span>
                </span>
                <span className="inline-flex items-center gap-2">
                  <Check className="h-4 w-4 text-[#60A5FA]" />
                  <span>PDF &amp; CSV monthly reports</span>
                </span>
                <span className="inline-flex items-center gap-2">
                  <Check className="h-4 w-4 text-[#60A5FA]" />
                  <span>Google, email or QR sign-in</span>
                </span>
              </div>
            </motion.div>

            {/* Right Interactive Product Preview Column */}
            <motion.div
              initial={{ opacity: 0, y: 22 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.55, delay: 0.08, ease: [0.16, 1, 0.3, 1] }}
              className="lg:col-span-6"
            >
              <div className="rounded-2xl border border-white/[0.1] bg-[#101520] p-5 shadow-[0_24px_80px_rgba(0,0,0,0.55)] sm:p-6">
                {/* Preview Header */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-4">
                  <div>
                    <p className="text-xs font-medium text-[#94A3B8]">Current Balance</p>
                    <div className="mt-1 flex items-baseline gap-3">
                      <span className="font-mono text-3xl font-bold tracking-tight text-white tabular-nums sm:text-[34px]">
                        {activePreview.balance}
                      </span>
                      <span className="text-xs font-medium text-[#34D399]">
                        {activePreview.delta}
                      </span>
                    </div>
                  </div>

                  {/* Period Switcher */}
                  <div
                    role="tablist"
                    aria-label="Sample ledger timeframe"
                    className="inline-flex rounded-lg border border-white/[0.08] bg-[#0B0F18] p-1"
                  >
                    {(
                      [
                        { id: 'this_month', label: 'This Month' },
                        { id: 'last_month', label: 'Last Month' },
                      ] as const
                    ).map((tab) => {
                      const active = previewPeriod === tab.id;
                      return (
                        <button
                          key={tab.id}
                          role="tab"
                          aria-selected={active}
                          type="button"
                          onClick={() => setPreviewPeriod(tab.id)}
                          className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                            active
                              ? 'bg-[#2563EB] text-white'
                              : 'text-[#94A3B8] hover:text-white'
                          }`}
                        >
                          {tab.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Three Core Metrics */}
                <div className="mt-5 grid grid-cols-3 gap-3">
                  <div className="rounded-xl border border-white/[0.06] bg-[#151C2B] p-3.5">
                    <div className="flex items-center justify-between text-xs text-[#94A3B8]">
                      <span>Money In</span>
                      <ArrowDownLeft className="h-3.5 w-3.5 text-[#34D399]" />
                    </div>
                    <p className="mt-2 font-mono text-base font-semibold text-[#34D399] tabular-nums sm:text-lg">
                      {activePreview.income}
                    </p>
                  </div>

                  <div className="rounded-xl border border-white/[0.06] bg-[#151C2B] p-3.5">
                    <div className="flex items-center justify-between text-xs text-[#94A3B8]">
                      <span>Expenses</span>
                      <ArrowUpRight className="h-3.5 w-3.5 text-[#CBD5E1]" />
                    </div>
                    <p className="mt-2 font-mono text-base font-semibold text-white tabular-nums sm:text-lg">
                      {activePreview.expenses}
                    </p>
                  </div>

                  <div className="rounded-xl border border-white/[0.06] bg-[#151C2B] p-3.5">
                    <div className="flex items-center justify-between text-xs text-[#94A3B8]">
                      <span>Due Money</span>
                      <Clock className="h-3.5 w-3.5 text-[#FBBF24]" />
                    </div>
                    <p className="mt-2 font-mono text-base font-semibold text-[#FBBF24] tabular-nums sm:text-lg">
                      {activePreview.dueMoney}
                    </p>
                  </div>
                </div>

                {/* Clean 6-Month Cashflow Chart */}
                <div className="mt-5 rounded-xl border border-white/[0.06] bg-[#0C1019] p-4">
                  <div className="mb-3 flex items-center justify-between text-xs">
                    <span className="font-medium text-[#CBD5E1]">6-Month Cash Flow</span>
                    <div className="flex items-center gap-4 text-[#94A3B8]">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-2 w-2 rounded-sm bg-[#3B82F6]" />
                        Income
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-2 w-2 rounded-sm bg-white/25" />
                        Expenses
                      </span>
                    </div>
                  </div>

                  <div className="grid h-28 grid-cols-6 items-end gap-2.5 pt-2">
                    {activePreview.bars.map((bar) => (
                      <div key={bar.month} className="flex h-full flex-col items-center justify-end gap-1.5">
                        <div className="flex h-20 w-full items-end justify-center gap-1">
                          <div
                            style={{ height: `${bar.incomePct}%` }}
                            className={`w-2.5 rounded-t-sm transition-all duration-300 ${
                              bar.active ? 'bg-[#3B82F6]' : 'bg-[#2563EB]/60'
                            }`}
                          />
                          <div
                            style={{ height: `${bar.expensePct}%` }}
                            className={`w-2.5 rounded-t-sm transition-all duration-300 ${
                              bar.active ? 'bg-white/45' : 'bg-white/20'
                            }`}
                          />
                        </div>
                        <span
                          className={`text-[11px] font-medium ${
                            bar.active ? 'text-white' : 'text-[#64748B]'
                          }`}
                        >
                          {bar.month}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Recent Ledger Entries */}
                <div className="mt-5">
                  <div className="mb-2.5 flex items-center justify-between text-xs text-[#94A3B8]">
                    <span className="font-medium text-[#CBD5E1]">Recent Ledger Entries</span>
                    <span>Sample workspace preview</span>
                  </div>
                  <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.06] bg-[#151C2B]/70">
                    {activePreview.entries.map((entry) => (
                      <div
                        key={entry.title}
                        className="flex items-center justify-between gap-3 px-3.5 py-3"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-white">{entry.title}</p>
                          <p className="truncate text-xs text-[#94A3B8]">
                            {entry.category} &middot; {entry.date}
                          </p>
                        </div>
                        <span
                          className={`shrink-0 font-mono text-sm font-semibold tabular-nums ${
                            entry.type === 'in'
                              ? 'text-[#34D399]'
                              : entry.type === 'due'
                              ? 'text-[#FBBF24]'
                              : 'text-[#E2E8F0]'
                          }`}
                        >
                          {entry.amount}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </motion.div>
          </div>
        </section>

        {/* FEATURES SECTION — Asymmetric Bento Grid (5 real supported capabilities) */}
        <section
          id="features"
          className="border-t border-white/[0.07] bg-[#0B0F17] py-20 sm:py-28"
        >
          <div className="mx-auto max-w-7xl px-5 sm:px-8">
            <div className="max-w-2xl">
              <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#60A5FA]">
                Core Capabilities
              </p>
              <h2 className="mt-3 text-3xl font-bold tracking-[-0.025em] text-white sm:text-4xl [text-wrap:balance]">
                Built for everyday clarity across every rupee
              </h2>
              <p className="mt-4 text-base leading-relaxed text-[#94A3B8]">
                Every tool inside Smart Ledger is designed to keep your personal ledger accurate,
                searchable, and effortless to review.
              </p>
            </div>

            {/* Asymmetric 12-Column Bento Layout */}
            <div className="mt-14 grid grid-cols-1 gap-5 lg:grid-cols-12">
              {/* 1. Expense Tracking (7 cols) */}
              <div className="flex flex-col justify-between rounded-2xl border border-white/[0.08] bg-[#111622] p-6 transition-colors hover:border-white/[0.16] sm:p-8 lg:col-span-7">
                <div>
                  <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#2563EB]/15 text-[#60A5FA]">
                    <ArrowUpRight className="h-5 w-5" />
                  </div>
                  <h3 className="mt-5 text-xl font-semibold tracking-tight text-white">
                    Expense Tracking
                  </h3>
                  <p className="mt-2.5 max-w-lg text-sm leading-relaxed text-[#94A3B8]">
                    Record outgoing payments and pending dues with clear descriptions, person names,
                    and due dates. Keep track of what you have paid and what still needs attention.
                  </p>
                </div>

                <div className="mt-6 grid grid-cols-1 gap-2.5 border-t border-white/[0.07] pt-5 sm:grid-cols-2">
                  <div className="flex items-center justify-between rounded-xl bg-[#0B0F18] px-3.5 py-2.5 text-xs">
                    <span className="text-[#CBD5E1]">Pending Dues</span>
                    <span className="font-mono font-semibold text-[#FBBF24] tabular-nums">
                      Due date reminders
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded-xl bg-[#0B0F18] px-3.5 py-2.5 text-xs">
                    <span className="text-[#CBD5E1]">Settlement Status</span>
                    <span className="font-mono font-semibold text-[#60A5FA] tabular-nums">
                      Mark paid in 1 click
                    </span>
                  </div>
                </div>
              </div>

              {/* 2. Income Management (5 cols) */}
              <div className="flex flex-col justify-between rounded-2xl border border-white/[0.08] bg-[#111622] p-6 transition-colors hover:border-white/[0.16] sm:p-8 lg:col-span-5">
                <div>
                  <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#34D399]/15 text-[#34D399]">
                    <ArrowDownLeft className="h-5 w-5" />
                  </div>
                  <h3 className="mt-5 text-xl font-semibold tracking-tight text-white">
                    Income Management
                  </h3>
                  <p className="mt-2.5 text-sm leading-relaxed text-[#94A3B8]">
                    Log salary credits, client payouts, and personal receipts in one place. Your
                    starting balance and live current balance stay synchronized automatically.
                  </p>
                </div>

                <div className="mt-6 flex items-center justify-between rounded-xl border border-white/[0.06] bg-[#0B0F18] px-4 py-3">
                  <span className="text-xs text-[#94A3B8]">Balance recalculation</span>
                  <span className="font-mono text-xs font-semibold text-[#34D399]">
                    Automatic on every entry
                  </span>
                </div>
              </div>

              {/* 3. Financial Insights (5 cols) */}
              <div className="flex flex-col justify-between rounded-2xl border border-white/[0.08] bg-[#111622] p-6 transition-colors hover:border-white/[0.16] sm:p-8 lg:col-span-5">
                <div>
                  <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#2563EB]/15 text-[#60A5FA]">
                    <BarChart3 className="h-5 w-5" />
                  </div>
                  <h3 className="mt-5 text-xl font-semibold tracking-tight text-white">
                    Financial Insights
                  </h3>
                  <p className="mt-2.5 text-sm leading-relaxed text-[#94A3B8]">
                    Turn raw ledger records into visual trends. Understand monthly cash flow, net
                    savings progress, and spending patterns at a glance.
                  </p>
                </div>

                <div className="mt-6 flex items-end gap-2 border-t border-white/[0.07] pt-5">
                  {[38, 54, 46, 68, 60, 82, 74].map((height, idx) => (
                    <div
                      key={idx}
                      style={{ height: `${height * 0.55}px` }}
                      className={`flex-1 rounded-t-sm ${
                        idx === 5 ? 'bg-[#3B82F6]' : 'bg-white/15'
                      }`}
                    />
                  ))}
                </div>
              </div>

              {/* 4. Transaction History (7 cols) */}
              <div className="flex flex-col justify-between rounded-2xl border border-white/[0.08] bg-[#111622] p-6 transition-colors hover:border-white/[0.16] sm:p-8 lg:col-span-7">
                <div>
                  <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#2563EB]/15 text-[#60A5FA]">
                    <History className="h-5 w-5" />
                  </div>
                  <h3 className="mt-5 text-xl font-semibold tracking-tight text-white">
                    Transaction History
                  </h3>
                  <p className="mt-2.5 max-w-lg text-sm leading-relaxed text-[#94A3B8]">
                    Revisit every financial move in chronological order. Search by person, purpose,
                    or amount and trace how your balance evolved over time.
                  </p>
                </div>

                <div className="mt-6 flex flex-wrap items-center gap-3 border-t border-white/[0.07] pt-5 text-xs text-[#94A3B8]">
                  <span className="rounded-lg bg-[#0B0F18] px-3 py-1.5 text-[#CBD5E1]">
                    Chronological timeline replay
                  </span>
                  <span className="rounded-lg bg-[#0B0F18] px-3 py-1.5 text-[#CBD5E1]">
                    Instant keyword &amp; amount search
                  </span>
                  <span className="rounded-lg bg-[#0B0F18] px-3 py-1.5 text-[#CBD5E1]">
                    Filter by received, sent, or pending
                  </span>
                </div>
              </div>

              {/* 5. Monthly Reports (Full-width horizontal feature showcase) */}
              <div className="grid grid-cols-1 items-center gap-6 rounded-2xl border border-white/[0.08] bg-[#111622] p-6 transition-colors hover:border-white/[0.16] sm:p-8 lg:col-span-12 lg:grid-cols-12">
                <div className="lg:col-span-7">
                  <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#2563EB]/15 text-[#60A5FA]">
                    <FileSpreadsheet className="h-5 w-5" />
                  </div>
                  <h3 className="mt-5 text-xl font-semibold tracking-tight text-white">
                    Monthly Reports
                  </h3>
                  <p className="mt-2.5 max-w-2xl text-sm leading-relaxed text-[#94A3B8]">
                    Generate clean month-by-month summaries of your total inflows, expenses, and net
                    balance. Export statements directly to PDF or CSV whenever you want an offline
                    copy.
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-3 lg:col-span-5">
                  <div className="rounded-xl border border-white/[0.06] bg-[#0B0F18] p-4">
                    <p className="text-xs text-[#94A3B8]">Statement Formats</p>
                    <p className="mt-1.5 font-mono text-sm font-semibold text-white">PDF &amp; CSV</p>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-[#0B0F18] p-4">
                    <p className="text-xs text-[#94A3B8]">Summary Scope</p>
                    <p className="mt-1.5 font-mono text-sm font-semibold text-white">
                      Monthly breakdown
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* HOW IT WORKS SECTION */}
        <section
          id="how-it-works"
          className="border-t border-white/[0.07] py-20 sm:py-28"
        >
          <div className="mx-auto max-w-7xl px-5 sm:px-8">
            <div className="max-w-2xl">
              <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#60A5FA]">
                How It Works
              </p>
              <h2 className="mt-3 text-3xl font-bold tracking-[-0.025em] text-white sm:text-4xl [text-wrap:balance]">
                Start tracking your finances in three simple steps
              </h2>
            </div>

            <div className="mt-14 grid grid-cols-1 gap-6 md:grid-cols-3">
              {HOW_IT_WORKS_STEPS.map((step) => (
                <div
                  key={step.number}
                  className="rounded-2xl border border-white/[0.08] bg-[#101520] p-6 sm:p-7"
                >
                  <span className="font-mono text-sm font-semibold text-[#60A5FA]">
                    {step.number}
                  </span>
                  <h3 className="mt-4 text-lg font-semibold tracking-tight text-white">
                    {step.title}
                  </h3>
                  <p className="mt-2.5 text-sm leading-relaxed text-[#94A3B8]">
                    {step.description}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* FAQ SECTION */}
        <section
          id="faq"
          className="border-t border-white/[0.07] bg-[#0B0F17] py-20 sm:py-28"
        >
          <div className="mx-auto max-w-7xl px-5 sm:px-8">
            <div className="grid grid-cols-1 gap-12 lg:grid-cols-12">
              <div className="lg:col-span-4">
                <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#60A5FA]">
                  Questions &amp; Answers
                </p>
                <h2 className="mt-3 text-3xl font-bold tracking-[-0.025em] text-white sm:text-4xl [text-wrap:balance]">
                  Frequently asked questions
                </h2>
                <p className="mt-4 text-sm leading-relaxed text-[#94A3B8]">
                  Straightforward details on how Smart Ledger works for managing your personal
                  money.
                </p>
              </div>

              <div className="divide-y divide-white/[0.08] rounded-2xl border border-white/[0.08] bg-[#111622] lg:col-span-8">
                {FAQ_ITEMS.map((item, index) => {
                  const isOpen = openFaqIndex === index;
                  return (
                    <div key={item.question} className="px-6 py-5">
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => setOpenFaqIndex(isOpen ? null : index)}
                        className="flex w-full items-center justify-between gap-4 text-left focus:outline-none"
                      >
                        <span className="text-base font-semibold text-white">
                          {item.question}
                        </span>
                        <ChevronDown
                          className={`h-5 w-5 shrink-0 text-[#94A3B8] transition-transform duration-200 ${
                            isOpen ? 'rotate-180 text-[#60A5FA]' : ''
                          }`}
                        />
                      </button>

                      <AnimatePresence initial={false}>
                        {isOpen && (
                          <motion.div
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: 'auto', opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            transition={{ duration: 0.22 }}
                            className="overflow-hidden"
                          >
                            <p className="pt-3 pr-8 text-sm leading-relaxed text-[#94A3B8]">
                              {item.answer}
                            </p>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        {/* FINAL CTA BANNER */}
        <section className="border-t border-white/[0.07] py-20 sm:py-24">
          <div className="mx-auto max-w-7xl px-5 sm:px-8">
            <div className="flex flex-col items-start justify-between gap-8 rounded-2xl border border-white/[0.1] bg-[#101624] p-8 sm:p-12 lg:flex-row lg:items-center">
              <div className="max-w-xl">
                <h2 className="text-2xl font-bold tracking-[-0.02em] text-white sm:text-3xl [text-wrap:balance]">
                  Ready to simplify how you track your money?
                </h2>
                <p className="mt-3 text-sm leading-relaxed text-[#94A3B8] sm:text-base">
                  Create your free account or sign in to access your Smart Ledger workspace.
                </p>
              </div>
              <div className="flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
                <button
                  type="button"
                  onClick={() => handlePrimaryAuthNav('signup')}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#2563EB] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
                >
                  <span>Get Started Free</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => handlePrimaryAuthNav('signin')}
                  className="inline-flex items-center justify-center rounded-xl border border-white/15 bg-white/[0.03] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-white/[0.08]"
                >
                  Sign In
                </button>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* QUIET FOOTER — Grounded strictly in existing app details */}
      <footer
        id="about"
        className="border-t border-white/[0.08] bg-[#070A0F] py-14 text-sm text-[#94A3B8]"
      >
        <div className="mx-auto max-w-7xl px-5 sm:px-8">
          <div className="grid grid-cols-1 gap-10 md:grid-cols-12">
            {/* About Smart Ledger */}
            <div className="md:col-span-6">
              <div className="flex items-center gap-2.5 text-white">
                <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#2563EB] text-white">
                  <Wallet className="h-4 w-4" strokeWidth={2.2} />
                </span>
                <span className="text-base font-bold tracking-[-0.02em]">Smart Ledger</span>
              </div>
              <p className="mt-4 max-w-md text-sm leading-relaxed text-[#94A3B8]">
                A personal finance ledger built by Souvik Dash to help individuals track income,
                manage expenses, follow pending dues, and review monthly reports in one organized
                workspace.
              </p>
            </div>

            {/* Product Links */}
            <div className="md:col-span-3">
              <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#CBD5E1]">
                Platform
              </h3>
              <ul className="mt-4 space-y-2.5">
                <li>
                  <a href="#features" className="transition-colors hover:text-white">
                    Features
                  </a>
                </li>
                <li>
                  <a href="#how-it-works" className="transition-colors hover:text-white">
                    How It Works
                  </a>
                </li>
                <li>
                  <a href="#faq" className="transition-colors hover:text-white">
                    FAQ
                  </a>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => handlePrimaryAuthNav('signin')}
                    className="transition-colors hover:text-white"
                  >
                    Sign In
                  </button>
                </li>
              </ul>
            </div>

            {/* Required Footer Links: About, Contact, Privacy Policy */}
            <div className="md:col-span-3">
              <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#CBD5E1]">
                Information
              </h3>
              <ul className="mt-4 space-y-2.5">
                <li>
                  <a href="#about" className="transition-colors hover:text-white">
                    About
                  </a>
                </li>
                <li>
                  <a
                    href="mailto:souvikbbsr811@gmail.com"
                    className="inline-flex items-center gap-1.5 transition-colors hover:text-white"
                  >
                    <Mail className="h-3.5 w-3.5 text-[#60A5FA]" />
                    <span>Contact</span>
                  </a>
                </li>
                <li>
                  <Link to="/privacy" className="transition-colors hover:text-white">
                    Privacy Policy
                  </Link>
                </li>
              </ul>
            </div>
          </div>

          <div className="mt-12 flex flex-col items-start justify-between gap-3 border-t border-white/[0.07] pt-6 text-xs text-[#64748B] sm:flex-row sm:items-center">
            <p>&copy; {new Date().getFullYear()} Smart Ledger. Personal Finance Platform.</p>
            <p>
              Contact:{' '}
              <a
                href="mailto:souvikbbsr811@gmail.com"
                className="text-[#94A3B8] transition-colors hover:text-white"
              >
                souvikbbsr811@gmail.com
              </a>
            </p>
          </div>
        </div>
      </footer>
    </div>
  );
}
