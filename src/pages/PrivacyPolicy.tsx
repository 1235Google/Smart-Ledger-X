import React from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Wallet } from 'lucide-react';

export default function PrivacyPolicy() {
  return (
    <div className="min-h-screen bg-[#090C12] text-[#F8FAFC] font-sans antialiased">
      <header className="border-b border-white/[0.08] bg-[#090C12]/90 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-4xl items-center justify-between px-5 sm:px-8">
          <Link
            to="/"
            className="flex items-center gap-2.5 text-white transition-opacity hover:opacity-90"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#2563EB] text-white">
              <Wallet className="h-4 w-4" strokeWidth={2.2} />
            </span>
            <span className="text-base font-bold tracking-[-0.02em]">Smart Ledger</span>
          </Link>

          <Link
            to="/"
            className="inline-flex items-center gap-1.5 text-sm font-medium text-[#94A3B8] transition-colors hover:text-white"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back to Home</span>
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-5 py-14 sm:px-8 sm:py-20">
        <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#60A5FA]">
          Smart Ledger
        </p>
        <h1 className="mt-3 text-3xl font-bold tracking-[-0.025em] text-white sm:text-4xl">
          Privacy Policy
        </h1>
        <p className="mt-4 text-sm leading-relaxed text-[#94A3B8]">
          This page outlines how Smart Ledger handles account authentication and personal finance
          records within the application.
        </p>

        <div className="mt-10 space-y-8 border-t border-white/[0.08] pt-8 text-sm leading-relaxed text-[#CBD5E1]">
          <section>
            <h2 className="text-lg font-semibold text-white">1. Account Authentication</h2>
            <p className="mt-2 text-[#94A3B8]">
              Smart Ledger uses Firebase Authentication to let you sign in with your Google account,
              email and password, or mobile QR approval. Basic profile details such as your email
              address, display name, and profile photo (if provided by your sign-in method) are used
              to identify your workspace.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-semibold text-white">2. Personal Financial Records</h2>
            <p className="mt-2 text-[#94A3B8]">
              Income entries, expenses, pending due money records, balance updates, savings goals,
              and related notes that you add are stored in your account&apos;s Cloud Firestore
              database workspace so they remain available across sessions and devices.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-semibold text-white">3. Local Device Preferences</h2>
            <p className="mt-2 text-[#94A3B8]">
              Your browser&apos;s local storage is used to keep your active session state, theme
              preferences, and optional local security lock settings (such as PIN or device
              biometric unlock status) responsive on your device.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-semibold text-white">4. User Control &amp; Exports</h2>
            <p className="mt-2 text-[#94A3B8]">
              You can review, edit, or delete your ledger entries at any time inside the
              application, and export your own monthly reports in PDF or CSV format.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-semibold text-white">5. Contact</h2>
            <p className="mt-2 text-[#94A3B8]">
              If you have questions about your data or privacy in Smart Ledger, please reach out to
              the developer at{' '}
              <a
                href="mailto:souvikbbsr811@gmail.com"
                className="text-[#60A5FA] underline underline-offset-4 hover:text-[#93C5FD]"
              >
                souvikbbsr811@gmail.com
              </a>
              .
            </p>
          </section>
        </div>
      </main>
    </div>
  );
}
