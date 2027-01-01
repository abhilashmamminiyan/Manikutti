'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useSession, signIn } from 'next-auth/react';
import Link from 'next/link';
import {
  ArrowLeft,
  ArrowUpDown,
  Bell,
  CalendarPlus,
  Check,
  CheckCircle2,
  CloudCheck,
  CloudUpload,
  Flame,
  Lightbulb,
  Rocket,
  Share2,
  Sparkles,
  Target,
  Trophy,
  Wallet,
  X,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  SAVING_365_HIGH_THRESHOLD,
  SAVING_365_MONTHLY_TARGET,
  SAVING_365_SALARY_WINDOW_DAYS,
  SAVING_365_TOTAL_DAYS,
  SAVING_365_TOTAL_TARGET,
  SAVING_365_YEAR,
  buildDailyReminderIcs,
  computeSuggestion,
  computeSummary,
  formatRupees,
  makeTickId,
  type Saving365Tick,
} from '@/lib/saving365';

type FilterKey = 'all' | 'remaining' | 'saved' | 'high';
type SortOrder = 'asc' | 'desc';

const LOCAL_STORAGE_KEY = 'manikutti_saving_365_2027_v1';
const REMINDER_KEY = 'manikutti_saving_365_reminder_v1';

interface StoredLocalState {
  playerName: string;
  salaryDay: number;
  availableBalance: number;
  ticks: Record<number, Saving365Tick>;
}

interface ReminderPrefs {
  enabled: boolean;
  timeHHMM: string;
  lastNotifiedDate: string;
}

export default function Saving365View() {
  const { data: session, status } = useSession();
  const isSignedIn = status === 'authenticated';

  const [mounted, setMounted] = useState(false);
  const [ticks, setTicks] = useState<Record<number, Saving365Tick>>({});
  const [playerName, setPlayerName] = useState('');
  const [salaryDay, setSalaryDay] = useState(1);
  const [availableBalance, setAvailableBalance] = useState(15000);
  const [balanceInput, setBalanceInput] = useState('15000');

  const [filter, setFilter] = useState<FilterKey>('all');
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc'); // Classic 1 -> 365
  const [rangeStart, setRangeStart] = useState<number | null>(null);
  const [highlighted, setHighlighted] = useState<number | null>(null);
  const [showMonthlyChart, setShowMonthlyChart] = useState(false);
  const [selectedBox, setSelectedBox] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState('');

  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; undo?: () => void } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);

  // Reminder settings
  const [showReminderPanel, setShowReminderPanel] = useState(false);
  const [reminder, setReminder] = useState<ReminderPrefs>({
    enabled: false,
    timeHHMM: '20:00',
    lastNotifiedDate: '',
  });
  const [notifPermission, setNotifPermission] = useState<string>('default');

  const showToast = (text: string, undo?: () => void) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    setToast({ text, undo });
    toastTimerRef.current = window.setTimeout(() => setToast(null), 4500);
  };

  // Load local state
  useEffect(() => {
    setMounted(true);
    if (typeof window === 'undefined') return;

    try {
      const raw = window.localStorage.getItem(LOCAL_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredLocalState>;
        if (parsed.ticks && typeof parsed.ticks === 'object') setTicks(parsed.ticks);
        if (typeof parsed.playerName === 'string') setPlayerName(parsed.playerName);
        if (typeof parsed.salaryDay === 'number') setSalaryDay(Math.min(28, Math.max(1, parsed.salaryDay)));
        if (typeof parsed.availableBalance === 'number') {
          setAvailableBalance(parsed.availableBalance);
          setBalanceInput(String(parsed.availableBalance));
        }
      }
      const rawRem = window.localStorage.getItem(REMINDER_KEY);
      if (rawRem) {
        const parsedRem = JSON.parse(rawRem) as Partial<ReminderPrefs>;
        setReminder((prev) => ({ ...prev, ...parsedRem }));
      }
      if ('Notification' in window) {
        setNotifPermission(Notification.permission);
      }
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
      }
    } catch {
      // Ignore corrupt local storage
    }
  }, []);

  // Persist local state
  useEffect(() => {
    if (!mounted) return;
    try {
      const payload: StoredLocalState = { playerName, salaryDay, availableBalance, ticks };
      window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore quota errors
    }
  }, [mounted, playerName, salaryDay, availableBalance, ticks]);

  // Persist reminder prefs
  useEffect(() => {
    if (!mounted) return;
    try {
      window.localStorage.setItem(REMINDER_KEY, JSON.stringify(reminder));
    } catch {
      // Ignore quota errors
    }
  }, [mounted, reminder]);

  // Sync pull when signed in
  useEffect(() => {
    if (!mounted || !isSignedIn) return;
    let cancelled = false;

    const pullRemote = async () => {
      setSyncing(true);
      try {
        const res = await fetch('/api/sheets/v1-sync');
        if (!res.ok) return;
        const data = await res.json();
        const remoteList: Saving365Tick[] = Array.isArray(data?.saving365) ? data.saving365 : [];
        if (cancelled) return;
        setTicks((prev) => {
          const next = { ...prev };
          for (const item of remoteList) {
            if (item.year === SAVING_365_YEAR && item.amount >= 1 && item.amount <= 365) {
              const local = next[item.amount];
              if (!local || local.synced !== false) {
                next[item.amount] = { ...item, synced: true };
              }
            }
          }
          return next;
        });
        setSyncMessage('Synced with Google Sheet');
      } catch {
        setSyncMessage('Offline — saved on device');
      } finally {
        if (!cancelled) setSyncing(false);
      }
    };

    pullRemote();
    return () => {
      cancelled = true;
    };
  }, [mounted, isSignedIn]);

  const showBrowserNotification = async (title: string, body: string) => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.ready;
        await reg.showNotification(title, {
          body,
          icon: '/favicon.png',
          badge: '/favicon.png',
          data: { url: '/saving-365' },
        });
        return;
      }
    } catch {
      // Fallback below
    }
    try {
      new Notification(title, { body, icon: '/favicon.png' });
    } catch {
      // Some mobile browsers require Service Worker notifications
    }
  };

  // Browser reminder polling (fires while tab/PWA is open)
  useEffect(() => {
    if (!mounted || !reminder.enabled) return;
    if (typeof window === 'undefined' || !('Notification' in window)) return;

    const check = () => {
      if (Notification.permission !== 'granted') return;
      const now = new Date();
      const todayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
      if (reminder.lastNotifiedDate === todayKey) return;
      const [targetH, targetM] = reminder.timeHHMM.split(':').map(Number);
      if (now.getHours() === targetH && now.getMinutes() >= targetM) {
        const currentSummary = computeSummary(ticks);
        void showBrowserNotification(
          'Saving 365 Reminder',
          `You have ${currentSummary.remainingCount} boxes left (${formatRupees(currentSummary.savedAmount)} saved). Tap to tick today's box!`
        );
        setReminder((prev) => ({ ...prev, lastNotifiedDate: todayKey }));
      }
    };

    check();
    const id = window.setInterval(check, 30_000);
    return () => window.clearInterval(id);
  }, [mounted, reminder, ticks]);

  const summary = useMemo(() => computeSummary(ticks), [ticks]);
  const suggestion = useMemo(
    () => computeSuggestion(ticks, availableBalance, salaryDay),
    [ticks, availableBalance, salaryDay]
  );

  const visibleAmounts = useMemo(() => {
    const start = rangeStart ?? 1;
    const end = rangeStart === null ? SAVING_365_TOTAL_DAYS : rangeStart === 301 ? 365 : rangeStart + 99;
    const list: number[] = [];
    for (let amt = start; amt <= end; amt++) {
      const ticked = Boolean(ticks[amt]);
      if (filter === 'remaining' && ticked) continue;
      if (filter === 'saved' && !ticked) continue;
      if (filter === 'high' && amt < SAVING_365_HIGH_THRESHOLD) continue;
      list.push(amt);
    }
    return sortOrder === 'desc' ? list.reverse() : list;
  }, [ticks, filter, sortOrder, rangeStart]);

  const unsyncedCount = useMemo(
    () => Object.values(ticks).filter((t) => t.synced === false).length,
    [ticks]
  );

  const pushTickRemote = async (tick: Saving365Tick) => {
    if (!isSignedIn) return;
    setSyncing(true);
    try {
      const res = await fetch('/api/sheets/v1-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          saving365: [
            {
              id: tick.id,
              year: tick.year,
              amount: tick.amount,
              savedDateUtc: tick.savedDateUtc,
              note: tick.note ?? '',
            },
          ],
        }),
      });
      if (res.ok) {
        setTicks((prev) =>
          prev[tick.amount] ? { ...prev, [tick.amount]: { ...prev[tick.amount], synced: true } } : prev
        );
        setSyncMessage('Synced with Google Sheet');
      }
    } catch {
      setSyncMessage('Saved locally (sync pending)');
    } finally {
      setSyncing(false);
    }
  };

  const deleteTickRemote = async (id: string) => {
    if (!isSignedIn) return;
    setSyncing(true);
    try {
      await fetch('/api/sheets/v1-sync', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ table: 'saving365', id }),
      });
    } catch {
      // Safe offline; user can re-sync later
    } finally {
      setSyncing(false);
    }
  };

  const syncAllPending = async () => {
    if (!isSignedIn) {
      signIn();
      return;
    }
    setSyncing(true);
    try {
      const unsynced = Object.values(ticks).filter((t) => t.synced === false);
      const res = await fetch('/api/sheets/v1-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          saving365: unsynced.map((t) => ({
            id: t.id,
            year: t.year,
            amount: t.amount,
            savedDateUtc: t.savedDateUtc,
            note: t.note ?? '',
          })),
        }),
      });
      if (!res.ok) throw new Error('Sync failed');
      const data = await res.json();
      const remoteList: Saving365Tick[] = Array.isArray(data?.saving365) ? data.saving365 : [];
      const next: Record<number, Saving365Tick> = {};
      for (const item of remoteList) {
        if (item.year === SAVING_365_YEAR && item.amount >= 1 && item.amount <= 365) {
          next[item.amount] = { ...item, synced: true };
        }
      }
      setTicks(next);
      setSyncMessage('Synced with Google Sheet');
      showToast('Synced with Saving_365_2027!');
    } catch {
      showToast('Could not sync right now. Local data is safe.');
    } finally {
      setSyncing(false);
    }
  };

  const toggleAmount = (amount: number) => {
    const existing = ticks[amount];
    if (existing) {
      setTicks((prev) => {
        const next = { ...prev };
        delete next[amount];
        return next;
      });
      void deleteTickRemote(existing.id);
      showToast(`Unticked ₹${amount}`, () => {
        const restored = { ...existing, synced: false };
        setTicks((prev) => ({ ...prev, [amount]: restored }));
        void pushTickRemote(restored);
      });
    } else {
      const newTick: Saving365Tick = {
        id: makeTickId(SAVING_365_YEAR, amount),
        year: SAVING_365_YEAR,
        amount,
        savedDateUtc: new Date().toISOString(),
        note: '',
        synced: false,
      };
      setTicks((prev) => ({ ...prev, [amount]: newTick }));
      if (highlighted === amount) setHighlighted(null);
      void pushTickRemote(newTick);
      showToast(`Saved ₹${amount}! Great job!`, () => {
        setTicks((prev) => {
          const next = { ...prev };
          delete next[amount];
          return next;
        });
        void deleteTickRemote(newTick.id);
      });
    }
  };

  const saveBoxNote = () => {
    if (selectedBox === null || !ticks[selectedBox]) return;
    const updated: Saving365Tick = {
      ...ticks[selectedBox],
      note: noteDraft.trim(),
      synced: false,
    };
    setTicks((prev) => ({ ...prev, [selectedBox]: updated }));
    void pushTickRemote(updated);
    setSelectedBox(null);
    showToast(`Saved note for ₹${selectedBox}`);
  };

  const findAmount = (amount: number) => {
    setFilter('all');
    if (amount <= 100) setRangeStart(1);
    else if (amount <= 200) setRangeStart(101);
    else if (amount <= 300) setRangeStart(201);
    else setRangeStart(301);
    setHighlighted(amount);
    window.setTimeout(() => {
      gridRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  };

  const handleShareWhatsApp = () => {
    const shareUrl = typeof window !== 'undefined' ? window.location.href : '';
    const who = playerName.trim() ? `${playerName.trim()} here! ` : '';
    const text =
      `${who}I'm doing the Saving 365 Challenge (${SAVING_365_YEAR}) 💰\n` +
      `Saved: ${formatRupees(summary.savedAmount)} / ₹66,795 (${summary.savedCount}/365 days)\n` +
      `₹300+ boxes left: ${summary.highTierRemainingCount}\n` +
      `Join & track yours daily here:\n${shareUrl}`;
    const waUrl = `https://wa.me/?text=${encodeURIComponent(text)}`;
    window.open(waUrl, '_blank', 'noopener,noreferrer');
  };

  const handleEnableBrowserReminder = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      showToast('Browser notifications are not supported here. Use the Calendar Alarm (.ics) below!');
      return;
    }
    const perm = await Notification.requestPermission();
    setNotifPermission(perm);
    if (perm === 'granted') {
      setReminder((prev) => ({ ...prev, enabled: true }));
      showToast(`Daily reminder set for ${reminder.timeHHMM}`);
    } else {
      showToast('Notification permission blocked. Download the Calendar Alarm (.ics) instead!');
    }
  };

  const handleTestNotification = () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') {
      void handleEnableBrowserReminder();
      return;
    }
    void showBrowserNotification(
      'Saving 365 Reminder',
      `Test reminder: ${summary.remainingCount} days left. Tip: ${suggestion.headline}`
    );
  };

  const handleDownloadIcs = () => {
    const url = typeof window !== 'undefined' ? window.location.href : 'https://manikutti.app/saving-365';
    const ics = buildDailyReminderIcs(reminder.timeHHMM, url);
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'saving-365-daily-reminder.ics';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(link.href);
    showToast('Downloaded daily alarm! Open it to add to your phone calendar.');
  };

  const pct = Math.min(100, Math.round(summary.progressRatio * 100));
  const accentClasses =
    suggestion.tone === 'salaryBoost'
      ? 'bg-amber-50/90 dark:bg-amber-950/30 border-amber-300/70 dark:border-amber-700/50 text-amber-800 dark:text-amber-300'
      : suggestion.tone === 'gentle'
        ? 'bg-sky-50/90 dark:bg-sky-950/30 border-sky-300/70 dark:border-sky-700/50 text-sky-800 dark:text-sky-300'
        : suggestion.tone === 'complete'
          ? 'bg-emerald-50/90 dark:bg-emerald-950/30 border-emerald-300/70 dark:border-emerald-700/50 text-emerald-800 dark:text-emerald-300'
          : 'bg-teal-50/90 dark:bg-teal-950/30 border-teal-300/70 dark:border-teal-700/50 text-teal-800 dark:text-teal-300';

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 pb-20">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 backdrop-blur-lg bg-white/85 dark:bg-slate-900/85 border-b border-slate-200/70 dark:border-slate-800">
        <div className="max-w-4xl mx-auto px-4 py-3 flex items-center gap-3">
          {isSignedIn && (
            <Link
              href="/personal"
              className="p-2 -ml-2 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800"
              aria-label="Back to Personal"
            >
              <ArrowLeft size={20} />
            </Link>
          )}
          <div className="flex-1 min-w-0">
            <h1 className="text-lg font-extrabold tracking-tight flex items-center gap-2 truncate">
              <Sparkles size={18} className="text-amber-500 shrink-0" />
              Saving 365
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
              {isSignedIn
                ? syncMessage || 'Synced with your Manikutti Google Sheet'
                : 'Works without login • Saved on this phone'}
            </p>
          </div>
          <button
            onClick={() => setShowReminderPanel((v) => !v)}
            className="p-2 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200"
            title="Daily Reminders"
            aria-label="Daily Reminders"
          >
            <Bell size={20} />
          </button>
          <button
            onClick={syncAllPending}
            disabled={syncing}
            className="relative p-2 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 text-teal-700 dark:text-teal-300"
            title={isSignedIn ? 'Sync to Google Sheet' : 'Sign in to back up to Google Sheet'}
            aria-label="Sync"
          >
            {unsyncedCount > 0 || !isSignedIn ? <CloudUpload size={20} /> : <CloudCheck size={20} />}
            {unsyncedCount > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-white text-[10px] font-bold flex items-center justify-center">
                {unsyncedCount}
              </span>
            )}
          </button>
          <button
            onClick={handleShareWhatsApp}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm transition"
          >
            <Share2 size={14} />
            <span className="hidden sm:inline">WhatsApp</span>
          </button>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 pt-4 space-y-4">
        {/* Daily Reminder Panel */}
        {showReminderPanel && (
          <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 shadow-sm space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="font-bold text-sm flex items-center gap-2">
                  <Bell size={16} className="text-teal-600" />
                  Daily Saving Reminder
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Choose a time to get reminded every day in {SAVING_365_YEAR}.
                </p>
              </div>
              <button
                onClick={() => setShowReminderPanel(false)}
                className="p-1 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="text-xs font-semibold flex items-center gap-2">
                Time:
                <input
                  type="time"
                  value={reminder.timeHHMM}
                  onChange={(e) => setReminder((prev) => ({ ...prev, timeHHMM: e.target.value }))}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent text-xs font-bold"
                />
              </label>

              <button
                onClick={handleDownloadIcs}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-bold"
              >
                <CalendarPlus size={14} />
                Add Daily Alarm (.ics)
              </button>

              {reminder.enabled && notifPermission === 'granted' ? (
                <button
                  onClick={handleTestNotification}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold"
                >
                  Test Browser Alert
                </button>
              ) : (
                <button
                  onClick={handleEnableBrowserReminder}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-teal-600/40 text-teal-700 dark:text-teal-300 text-xs font-semibold"
                >
                  Enable Browser Alert
                </button>
              )}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Tip: <strong>Add Daily Alarm (.ics)</strong> works even when the browser is completely closed on Android & iPhone.
            </p>
          </section>
        )}

        {/* Guest Name / Backup Strip */}
        {!isSignedIn && (
          <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-4 py-3 flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={playerName}
              onChange={(e) => setPlayerName(e.target.value)}
              placeholder="Your name (e.g. Brother)"
              className="flex-1 min-w-[140px] text-sm font-semibold bg-slate-100 dark:bg-slate-800 rounded-xl px-3 py-1.5 outline-none focus:ring-2 focus:ring-teal-500"
            />
            <button
              onClick={() => signIn()}
              className="text-xs font-bold text-teal-700 dark:text-teal-300 hover:underline whitespace-nowrap"
            >
              Sign in to back up to Google Sheet →
            </button>
          </div>
        )}

        {/* Hero Summary Card */}
        <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 shadow-sm">
          <div className="flex items-center gap-4">
            <div className="relative w-20 h-20 shrink-0">
              <svg viewBox="0 0 36 36" className="w-20 h-20 -rotate-90">
                <circle
                  cx="18"
                  cy="18"
                  r="15.5"
                  fill="none"
                  className="stroke-teal-100 dark:stroke-slate-800"
                  strokeWidth="3.5"
                />
                <circle
                  cx="18"
                  cy="18"
                  r="15.5"
                  fill="none"
                  className={summary.isCompleted ? 'stroke-emerald-500' : 'stroke-teal-600'}
                  strokeWidth="3.5"
                  strokeLinecap="round"
                  strokeDasharray={`${pct}, 100`}
                />
              </svg>
              <div className="absolute inset-0 flex items-center justify-center font-extrabold text-base text-teal-700 dark:text-teal-300">
                {pct}%
              </div>
            </div>

            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-extrabold">
                {playerName.trim() ? `${playerName.trim()}'s ` : ''}
                {SAVING_365_YEAR} Goal
              </h2>
              <p className="text-sm font-bold text-teal-700 dark:text-teal-300">
                {formatRupees(summary.savedAmount)} of {formatRupees(SAVING_365_TOTAL_TARGET)}
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                {summary.savedCount}/365 boxes ticked • {summary.calendarDaysLeft} calendar days left
              </p>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2.5 mt-4">
            <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/30 p-3 text-center">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Saved</div>
              <div className="text-sm sm:text-base font-extrabold text-emerald-700 dark:text-emerald-300 tabular-nums">
                {formatRupees(summary.savedAmount)}
              </div>
            </div>
            <div className="rounded-xl bg-teal-50 dark:bg-teal-950/30 p-3 text-center">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Remaining</div>
              <div className="text-sm sm:text-base font-extrabold text-teal-700 dark:text-teal-300 tabular-nums">
                {formatRupees(summary.remainingAmount)}
              </div>
            </div>
            <div className="rounded-xl bg-amber-50 dark:bg-amber-950/30 p-3 text-center">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Days Left</div>
              <div className="text-sm sm:text-base font-extrabold text-amber-700 dark:text-amber-300 tabular-nums">
                {summary.remainingCount}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-2 mt-3">
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-full ${
                summary.allHighTierCleared
                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300'
                  : 'bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-300'
              }`}
            >
              {summary.allHighTierCleared ? <CheckCircle2 size={13} /> : <Flame size={13} />}
              {summary.allHighTierCleared
                ? 'All ₹300+ days cleared!'
                : `₹300+ left: ${summary.highTierRemainingCount} (${formatRupees(summary.highTierRemainingAmount)})`}
            </span>
            {!summary.isCompleted && (
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-full bg-teal-100 text-teal-800 dark:bg-teal-950/50 dark:text-teal-300">
                <Target size={13} />
                Avg needed: {formatRupees(Math.round(summary.avgNeededPerRemainingDay))}/day
              </span>
            )}
          </div>
        </section>

        {/* Smart Daily Suggestion Card */}
        <section className={`rounded-2xl border p-4 space-y-3 ${accentClasses}`}>
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-white/70 dark:bg-slate-900/50 shrink-0">
              {suggestion.tone === 'salaryBoost' ? (
                <Rocket size={18} />
              ) : suggestion.tone === 'complete' ? (
                <Trophy size={18} />
              ) : (
                <Lightbulb size={18} />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <h3 className="font-extrabold text-sm">{suggestion.headline}</h3>
              <p className="text-xs opacity-85 mt-0.5 leading-relaxed">{suggestion.reason}</p>
            </div>
          </div>

          <div className="grid sm:grid-cols-2 gap-2.5">
            <div className="flex items-center gap-2 bg-white/75 dark:bg-slate-900/50 rounded-xl px-3 py-2">
              <Wallet size={15} className="shrink-0 opacity-75" />
              <span className="text-xs font-semibold shrink-0">Balance ₹</span>
              <input
                type="number"
                value={balanceInput}
                onChange={(e) => {
                  setBalanceInput(e.target.value);
                  const num = Number(e.target.value);
                  if (Number.isFinite(num)) setAvailableBalance(num);
                }}
                className="w-full bg-transparent text-xs font-extrabold outline-none tabular-nums"
              />
            </div>

            <div className="flex items-center gap-2 bg-white/75 dark:bg-slate-900/50 rounded-xl px-3 py-2">
              <span className="text-xs font-semibold shrink-0">Salary window starts day</span>
              <select
                value={salaryDay}
                onChange={(e) => setSalaryDay(Number(e.target.value))}
                className="ml-auto bg-transparent text-xs font-extrabold outline-none"
              >
                {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d} className="text-slate-900">
                    {d} (days {d}–{Math.min(31, d + SAVING_365_SALARY_WINDOW_DAYS - 1)})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {suggestion.suggestedAmount !== null && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => toggleAmount(suggestion.suggestedAmount!)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-xs font-bold shadow-sm transition"
              >
                <Check size={15} />
                Tick ₹{suggestion.suggestedAmount}
              </button>
              <button
                onClick={() => findAmount(suggestion.suggestedAmount!)}
                className="px-3.5 py-2 rounded-xl border border-current/25 bg-white/60 dark:bg-slate-900/40 text-xs font-bold"
              >
                Find in Chart
              </button>
              {suggestion.salaryDayPicks.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap ml-auto">
                  <span className="text-[11px] font-semibold opacity-80">Beat Dec stress:</span>
                  {suggestion.salaryDayPicks.map((amt) => (
                    <button
                      key={amt}
                      onClick={() => toggleAmount(amt)}
                      className="px-2.5 py-1 rounded-full bg-white/80 dark:bg-slate-900/60 border border-current/20 text-[11px] font-extrabold hover:scale-105 transition"
                    >
                      ₹{amt}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Collapsible Monthly Balance Chart */}
        <div>
          <button
            onClick={() => setShowMonthlyChart((v) => !v)}
            className="text-xs font-bold text-teal-700 dark:text-teal-300 hover:underline"
          >
            {showMonthlyChart ? 'Hide Monthly Balance Chart ▲' : 'Show Monthly Balance Chart (Jan–Dec) ▼'}
          </button>

          {showMonthlyChart && (
            <div className="mt-2 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-extrabold">Monthly Saved vs. Target</h3>
                <span className="text-xs font-semibold text-amber-600">
                  Target {formatRupees(SAVING_365_MONTHLY_TARGET)}/mo
                </span>
              </div>
              <div className="h-52 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={summary.monthlyTotals}>
                    <CartesianGrid strokeDasharray="3 3" opacity={0.2} />
                    <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} width={42} />
                    <Tooltip formatter={(val: number) => formatRupees(val)} />
                    <ReferenceLine y={SAVING_365_MONTHLY_TARGET} stroke="#d97706" strokeDasharray="4 4" />
                    <Bar dataKey="amount" radius={[6, 6, 0, 0]}>
                      {summary.monthlyTotals.map((entry) => (
                        <Cell
                          key={entry.month}
                          fill={entry.amount >= SAVING_365_MONTHLY_TARGET ? '#10b981' : '#0f766e'}
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}
        </div>

        {/* Chart Controls */}
        <section ref={gridRef} className="space-y-3 scroll-mt-20">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-extrabold">Challenge Chart (₹1 – ₹365)</h2>
            <button
              onClick={() => setSortOrder((s) => (s === 'asc' ? 'desc' : 'asc'))}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-teal-700 dark:text-teal-300 px-3 py-1.5 rounded-full bg-teal-50 dark:bg-teal-950/40"
            >
              <ArrowUpDown size={14} />
              {sortOrder === 'asc' ? '₹1 → ₹365' : '₹365 → ₹1'}
            </button>
          </div>

          <div className="flex gap-2 overflow-x-auto pb-1">
            {(
              [
                ['all', `All (365)`],
                ['remaining', `Remaining (${summary.remainingCount})`],
                ['saved', `Saved (${summary.savedCount})`],
                ['high', `₹300+ (${summary.highTierRemainingCount} left)`],
              ] as [FilterKey, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setFilter(key)}
                className={`px-3 py-1.5 rounded-full text-xs font-bold whitespace-nowrap transition ${
                  filter === key
                    ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                    : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex gap-1.5 overflow-x-auto pb-1">
            {(
              [
                [null, 'All'],
                [1, '₹1–100'],
                [101, '₹101–200'],
                [201, '₹201–300'],
                [301, '₹301–365'],
              ] as [number | null, string][]
            ).map(([start, label]) => (
              <button
                key={label}
                onClick={() => setRangeStart(start)}
                className={`px-3 py-1 rounded-full text-[11px] font-bold whitespace-nowrap transition ${
                  rangeStart === start
                    ? 'bg-teal-700 text-white'
                    : 'bg-teal-50 dark:bg-teal-950/30 text-teal-800 dark:text-teal-300'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Responsive 1-365 Grid */}
          {visibleAmounts.length === 0 ? (
            <div className="py-12 text-center text-sm text-slate-500">No boxes match this filter.</div>
          ) : (
            <div className="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 lg:grid-cols-10 gap-2">
              {visibleAmounts.map((amount) => {
                const isTicked = Boolean(ticks[amount]);
                const isHighlightedBox =
                  highlighted === amount || (!isTicked && suggestion.suggestedAmount === amount);
                const tierClasses =
                  amount >= 300
                    ? 'border-rose-300/80 text-rose-700 dark:border-rose-800 dark:text-rose-300'
                    : amount >= 201
                      ? 'border-amber-300/80 text-amber-700 dark:border-amber-800 dark:text-amber-300'
                      : amount >= 101
                        ? 'border-sky-300/80 text-sky-700 dark:border-sky-800 dark:text-sky-300'
                        : 'border-teal-300/80 text-teal-700 dark:border-teal-800 dark:text-teal-300';

                return (
                  <button
                    key={amount}
                    onClick={() => toggleAmount(amount)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setSelectedBox(amount);
                      setNoteDraft(ticks[amount]?.note ?? '');
                    }}
                    className={`relative h-14 rounded-xl border font-extrabold text-sm tabular-nums transition active:scale-95 flex items-center justify-center ${
                      isTicked
                        ? 'bg-teal-700 border-teal-700 text-white shadow-sm'
                        : isHighlightedBox
                          ? 'bg-amber-100 border-amber-500 border-2 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200'
                          : `bg-white dark:bg-slate-900 ${tierClasses} hover:shadow-sm`
                    }`}
                  >
                    {amount >= 300 && !isTicked && (
                      <Flame size={11} className="absolute top-1.5 right-1.5 text-rose-500/80" />
                    )}
                    {isTicked && <Check size={13} className="absolute top-1 right-1.5 text-white" />}
                    ₹{amount}
                  </button>
                );
              })}
            </div>
          )}
          <p className="text-[11px] text-slate-400 text-center pt-1">
            Tap any box to tick/untick • Right-click (or long-press) on desktop to add a note.
          </p>
        </section>
      </main>

      {/* Box Note Modal */}
      {selectedBox !== null && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-slate-900 p-5 space-y-3 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-extrabold">₹{selectedBox} Box</h3>
              <button
                onClick={() => setSelectedBox(null)}
                className="p-1 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X size={18} />
              </button>
            </div>
            {ticks[selectedBox] ? (
              <>
                <p className="text-xs text-slate-500">
                  Saved on {new Date(ticks[selectedBox].savedDateUtc).toLocaleDateString('en-IN')}
                </p>
                <input
                  type="text"
                  value={noteDraft}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  placeholder="Optional note (e.g. Salary day cash)"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-transparent text-sm"
                />
                <div className="flex gap-2">
                  <button
                    onClick={() => {
                      toggleAmount(selectedBox);
                      setSelectedBox(null);
                    }}
                    className="flex-1 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-bold"
                  >
                    Untick
                  </button>
                  <button
                    onClick={saveBoxNote}
                    className="flex-1 py-2 rounded-xl bg-teal-700 text-white text-sm font-bold"
                  >
                    Save Note
                  </button>
                </div>
              </>
            ) : (
              <button
                onClick={() => {
                  toggleAmount(selectedBox);
                  setSelectedBox(null);
                }}
                className="w-full py-2.5 rounded-xl bg-teal-700 text-white text-sm font-bold"
              >
                Tick ₹{selectedBox}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Undo Toast */}
      {toast && (
        <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 bg-slate-900 text-white dark:bg-white dark:text-slate-900 px-4 py-2.5 rounded-full shadow-xl flex items-center gap-3 text-xs font-bold whitespace-nowrap">
          <span>{toast.text}</span>
          {toast.undo && (
            <button
              onClick={() => {
                toast.undo?.();
                setToast(null);
              }}
              className="text-amber-400 dark:text-teal-700 underline"
            >
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}
