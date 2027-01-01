export interface Saving365Tick {
  id: string;
  year: number;
  amount: number;
  savedDateUtc: string;
  note?: string;
  synced?: boolean;
}

export const SAVING_365_YEAR = 2027;
export const SAVING_365_TOTAL_DAYS = 365;
export const SAVING_365_TOTAL_TARGET = (365 * 366) / 2; // 66,795
export const SAVING_365_MONTHLY_TARGET = SAVING_365_TOTAL_TARGET / 12; // 5,566.25
export const SAVING_365_HIGH_THRESHOLD = 300;
export const SAVING_365_HIGH_TOTAL_COUNT = 66;
export const SAVING_365_HIGH_TOTAL_AMOUNT = ((300 + 365) * 66) / 2; // 21,945
export const SAVING_365_SALARY_WINDOW_DAYS = 7;

export interface Saving365Summary {
  savedCount: number;
  savedAmount: number;
  remainingCount: number;
  remainingAmount: number;
  highTierRemainingCount: number;
  highTierRemainingAmount: number;
  calendarDaysLeft: number;
  progressRatio: number;
  avgNeededPerRemainingDay: number;
  monthlyTotals: { month: string; amount: number }[];
  isCompleted: boolean;
  allHighTierCleared: boolean;
}

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function makeTickId(year: number, amount: number): string {
  return `${year}-${amount}`;
}

export function formatRupees(value: number): string {
  return `₹${Math.round(value).toLocaleString('en-IN')}`;
}

export function computeSummary(
  ticks: Record<number, Saving365Tick>,
  year = SAVING_365_YEAR,
  now = new Date()
): Saving365Summary {
  let savedCount = 0;
  let savedAmount = 0;
  let highSavedCount = 0;
  let highSavedAmount = 0;
  const monthSums = new Array<number>(12).fill(0);

  for (const tick of Object.values(ticks)) {
    if (tick.year !== year) continue;
    if (tick.amount < 1 || tick.amount > SAVING_365_TOTAL_DAYS) continue;
    savedCount++;
    savedAmount += tick.amount;
    if (tick.amount >= SAVING_365_HIGH_THRESHOLD) {
      highSavedCount++;
      highSavedAmount += tick.amount;
    }
    const parsed = new Date(tick.savedDateUtc);
    if (!Number.isNaN(parsed.getTime()) && parsed.getFullYear() === year) {
      monthSums[parsed.getMonth()] += tick.amount;
    }
  }

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const endOfYear = new Date(year, 11, 31);
  let calendarDaysLeft = 0;
  if (today.getFullYear() < year) {
    calendarDaysLeft = SAVING_365_TOTAL_DAYS;
  } else if (today <= endOfYear) {
    const diffMs = endOfYear.getTime() - today.getTime();
    calendarDaysLeft = Math.floor(diffMs / 86_400_000) + 1;
  }

  const remainingCount = SAVING_365_TOTAL_DAYS - savedCount;
  const remainingAmount = SAVING_365_TOTAL_TARGET - savedAmount;

  return {
    savedCount,
    savedAmount,
    remainingCount,
    remainingAmount,
    highTierRemainingCount: SAVING_365_HIGH_TOTAL_COUNT - highSavedCount,
    highTierRemainingAmount: SAVING_365_HIGH_TOTAL_AMOUNT - highSavedAmount,
    calendarDaysLeft,
    progressRatio: savedAmount / SAVING_365_TOTAL_TARGET,
    avgNeededPerRemainingDay: remainingCount === 0 ? 0 : remainingAmount / remainingCount,
    monthlyTotals: MONTH_LABELS.map((month, idx) => ({ month, amount: monthSums[idx] })),
    isCompleted: remainingCount === 0,
    allHighTierCleared: SAVING_365_HIGH_TOTAL_COUNT - highSavedCount === 0,
  };
}

export type SuggestionTone = 'salaryBoost' | 'balanced' | 'gentle' | 'complete';

export interface Saving365Suggestion {
  tone: SuggestionTone;
  headline: string;
  reason: string;
  suggestedAmount: number | null;
  salaryDayPicks: number[];
  isInSalaryWindow: boolean;
  dailyPaceNeeded: number;
}

export function isWithinSalaryWindow(date: Date, salaryDay: number): boolean {
  const start = Math.min(28, Math.max(1, salaryDay));
  const daysInMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  const delta = (date.getDate() - start + daysInMonth) % daysInMonth;
  return delta >= 0 && delta < SAVING_365_SALARY_WINDOW_DAYS;
}

export function computeSuggestion(
  ticks: Record<number, Saving365Tick>,
  availableBalance: number,
  salaryDay: number,
  year = SAVING_365_YEAR,
  now = new Date()
): Saving365Suggestion {
  const remaining: number[] = [];
  for (let amt = 1; amt <= SAVING_365_TOTAL_DAYS; amt++) {
    if (!ticks[amt]) remaining.push(amt);
  }

  const summary = computeSummary(ticks, year, now);
  const dailyPace = remaining.length === 0 ? 0 : summary.remainingAmount / Math.max(1, summary.remainingCount);
  const inSalaryWindow = isWithinSalaryWindow(now, salaryDay);

  if (remaining.length === 0) {
    return {
      tone: 'complete',
      headline: 'Challenge Complete!',
      reason: 'You saved all ₹66,795 across 365 days!',
      suggestedAmount: null,
      salaryDayPicks: [],
      isInSalaryWindow: inSalaryWindow,
      dailyPaceNeeded: 0,
    };
  }

  const highest = remaining[remaining.length - 1];
  const smallest = remaining[0];
  const salaryDayPicks = remaining.slice(-3).reverse();

  if (availableBalance <= 0) {
    return {
      tone: 'gentle',
      headline: `Save ₹${smallest} today (Light Day)`,
      reason: 'Your available balance is tight right now. Ticking a small box keeps your streak alive stress-free.',
      suggestedAmount: smallest,
      salaryDayPicks,
      isInSalaryWindow: inSalaryWindow,
      dailyPaceNeeded: dailyPace,
    };
  }

  if (inSalaryWindow && availableBalance >= highest) {
    const hasHighLeft = highest >= SAVING_365_HIGH_THRESHOLD;
    return {
      tone: 'salaryBoost',
      headline: `Salary Tip: Save ₹${highest} today`,
      reason: hasHighLeft
        ? `Clear ₹300+ boxes early right after salary so December stays stress-free. ${summary.highTierRemainingCount} high boxes left.`
        : `All ₹300+ boxes are cleared! Knock out ₹${highest} while balance is fresh.`,
      suggestedAmount: highest,
      salaryDayPicks,
      isInSalaryWindow: true,
      dailyPaceNeeded: dailyPace,
    };
  }

  const safeSlice = Math.max(
    availableBalance / Math.max(1, Math.min(summary.calendarDaysLeft, 30)),
    dailyPace
  );
  const budgetCap = Math.min(availableBalance, safeSlice);

  let chosen = smallest;
  for (let i = remaining.length - 1; i >= 0; i--) {
    if (remaining[i] <= budgetCap) {
      chosen = remaining[i];
      break;
    }
  }

  const tone: SuggestionTone =
    chosen >= SAVING_365_HIGH_THRESHOLD
      ? 'salaryBoost'
      : chosen <= 50
        ? 'gentle'
        : 'balanced';

  const reason =
    chosen >= SAVING_365_HIGH_THRESHOLD
      ? 'Your balance comfortably covers a ₹300+ box today — clearing big days now reduces December pressure.'
      : `Based on ${summary.remainingCount} days left (avg ₹${Math.round(dailyPace)}/day) and your available balance.`;

  return {
    tone,
    headline: `Suggested today: ₹${chosen}`,
    reason,
    suggestedAmount: chosen,
    salaryDayPicks,
    isInSalaryWindow: inSalaryWindow,
    dailyPaceNeeded: dailyPace,
  };
}

/**
 * Generates a recurring daily calendar reminder (.ics) for 2027 so reminders
 * work reliably on both Android and iPhone even when the browser is closed.
 */
export function buildDailyReminderIcs(timeHHMM: string, pageUrl: string): string {
  const [rawH, rawM] = timeHHMM.split(':');
  const hour = String(Math.min(23, Math.max(0, Number(rawH) || 20))).padStart(2, '0');
  const minute = String(Math.min(59, Math.max(0, Number(rawM) || 0))).padStart(2, '0');
  const nowStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const dtStart = `20270101T${hour}${minute}00`;
  const uid = `saving-365-reminder-2027@manikutti`;

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Manikutti//Saving 365 Challenge//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${nowStamp}`,
    `DTSTART:${dtStart}`,
    `DTEND:20270101T${hour}${minute}00`,
    'RRULE:FREQ=DAILY;UNTIL=20271231T235959Z',
    'SUMMARY:Saving 365 — Tick today\'s box!',
    `DESCRIPTION:Open Saving 365 to tick today\'s saving amount: ${pageUrl}`,
    `URL:${pageUrl}`,
    'BEGIN:VALARM',
    'TRIGGER:PT0M',
    'ACTION:DISPLAY',
    'DESCRIPTION:Time to tick today\'s Saving 365 amount!',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}
