import { NextResponse } from 'next/server';
import { getAuthUserEmail } from '@/lib/authHelper';
import { GoogleSheetsService } from '@/lib/googleSheets';

interface V1Transaction {
  id: string;
  dateUtc: string;
  type: 'income' | 'expense';
  incomeKind?: string | null;
  paymentMode: string;
  amount: number;
  category: string;
  note?: string;
  location?: string;
  fixedBillId?: string | null;
}

interface V1FixedBill {
  id: string;
  title: string;
  defaultAmount: number;
  category: string;
  dueDay: number;
  isActive: number | boolean;
}

interface V1DailyLog {
  id: string;
  dateUtc: string;
  activityTitle: string;
  eventType: string;
  location?: string;
  note?: string;
  linkedTransactionId?: string | null;
}

interface V1Saving365Tick {
  id: string;
  year: number;
  amount: number;
  savedDateUtc: string;
  note?: string;
}

const TX_HEADER = ['ID', 'DateUTC', 'Type', 'IncomeKind', 'PaymentMode', 'Amount', 'Category', 'Note', 'Location', 'FixedBillId'];
const BILL_HEADER = ['ID', 'Title', 'DefaultAmount', 'Category', 'DueDay', 'IsActive'];
const LOG_HEADER = ['ID', 'DateUTC', 'ActivityTitle', 'EventType', 'Location', 'Note', 'LinkedTransactionId'];
const SAVING_365_HEADER = ['ID', 'Year', 'Amount', 'SavedDateUTC', 'Note'];

function rowToTransaction(row: unknown[]): V1Transaction | null {
  const id = (row[0] ?? '').toString().trim();
  if (!id) return null;
  const amount = Number(row[5] ?? 0);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return {
    id,
    dateUtc: (row[1] ?? '').toString().trim(),
    type: (row[2] ?? 'expense').toString().trim().toLowerCase() === 'income' ? 'income' : 'expense',
    incomeKind: (row[3] ?? '').toString().trim() || null,
    paymentMode: (row[4] ?? 'Online').toString().trim() || 'Online',
    amount,
    category: (row[6] ?? 'Other').toString().trim() || 'Other',
    note: (row[7] ?? '').toString(),
    location: (row[8] ?? '').toString(),
    fixedBillId: (row[9] ?? '').toString().trim() || null,
  };
}

function transactionToRow(tx: V1Transaction): unknown[] {
  return [
    tx.id.trim(),
    tx.dateUtc,
    tx.type === 'income' ? 'income' : 'expense',
    tx.incomeKind ?? '',
    tx.paymentMode || 'Online',
    Number(tx.amount),
    tx.category || 'Other',
    tx.note ?? '',
    tx.location ?? '',
    tx.fixedBillId ?? '',
  ];
}

function rowToFixedBill(row: unknown[]): V1FixedBill | null {
  const id = (row[0] ?? '').toString().trim();
  if (!id) return null;
  return {
    id,
    title: (row[1] ?? '').toString().trim(),
    defaultAmount: Number(row[2] ?? 0),
    category: (row[3] ?? 'Other').toString().trim() || 'Other',
    dueDay: Number(row[4] ?? 1),
    isActive: row[5]?.toString() === '0' || row[5] === false ? 0 : 1,
  };
}

function fixedBillToRow(bill: V1FixedBill): unknown[] {
  const active = bill.isActive === 0 || bill.isActive === false ? 0 : 1;
  return [
    bill.id.trim(),
    bill.title.trim(),
    Number(bill.defaultAmount),
    bill.category || 'Other',
    Number(bill.dueDay || 1),
    active,
  ];
}

function rowToDailyLog(row: unknown[]): V1DailyLog | null {
  const id = (row[0] ?? '').toString().trim();
  if (!id) return null;
  return {
    id,
    dateUtc: (row[1] ?? '').toString().trim(),
    activityTitle: (row[2] ?? '').toString().trim(),
    eventType: (row[3] ?? 'Personal').toString().trim() || 'Personal',
    location: (row[4] ?? '').toString(),
    note: (row[5] ?? '').toString(),
    linkedTransactionId: (row[6] ?? '').toString().trim() || null,
  };
}

function dailyLogToRow(log: V1DailyLog): unknown[] {
  return [
    log.id.trim(),
    log.dateUtc,
    log.activityTitle.trim(),
    log.eventType || 'Personal',
    log.location ?? '',
    log.note ?? '',
    log.linkedTransactionId ?? '',
  ];
}

function rowToSaving365Tick(row: unknown[]): V1Saving365Tick | null {
  const id = (row[0] ?? '').toString().trim();
  if (!id) return null;
  const year = Number(row[1] ?? 2027);
  const amount = Number(row[2] ?? 0);
  if (!Number.isFinite(year) || !Number.isFinite(amount) || amount < 1 || amount > 365) {
    return null;
  }
  return {
    id,
    year,
    amount,
    savedDateUtc: (row[3] ?? '').toString().trim(),
    note: (row[4] ?? '').toString(),
  };
}

function saving365TickToRow(tick: V1Saving365Tick): unknown[] {
  return [
    tick.id.trim(),
    Number(tick.year),
    Number(tick.amount),
    tick.savedDateUtc,
    tick.note ?? '',
  ];
}

function mergeById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const byId = new Map<string, T>();
  for (const item of existing) {
    byId.set(item.id, item);
  }
  for (const item of incoming) {
    if (item && typeof item.id === 'string' && item.id.trim()) {
      byId.set(item.id.trim(), item);
    }
  }
  return Array.from(byId.values());
}

async function readAll(gs: GoogleSheetsService, spreadsheetId: string) {
  const [txRows, billRows, logRows, saving365Rows] = await Promise.all([
    gs.getSheetData(spreadsheetId, 'Transactions_2027!A2:J'),
    gs.getSheetData(spreadsheetId, 'Fixed_Bills_2027!A2:F'),
    gs.getSheetData(spreadsheetId, 'Daily_Logs_2027!A2:G'),
    gs.getSheetData(spreadsheetId, 'Saving_365_2027!A2:E'),
  ]);

  return {
    transactions: txRows.map(rowToTransaction).filter((x): x is V1Transaction => x !== null),
    fixedBills: billRows.map(rowToFixedBill).filter((x): x is V1FixedBill => x !== null),
    dailyLogs: logRows.map(rowToDailyLog).filter((x): x is V1DailyLog => x !== null),
    saving365: saving365Rows.map(rowToSaving365Tick).filter((x): x is V1Saving365Tick => x !== null),
  };
}

/**
 * GET /api/sheets/v1-sync
 * Returns all 2027 v1 records from the user's existing Personal spreadsheet.
 * Never touches legacy Personal_Expenses or Family_Expenses tabs.
 */
export async function GET(request: Request) {
  try {
    const email = await getAuthUserEmail(request);
    if (!email) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const gs = new GoogleSheetsService(email);
    const spreadsheetId = await gs.findOrCreateSheet('Personal');
    if (!spreadsheetId) {
      return NextResponse.json({ error: 'Failed to resolve Personal spreadsheet' }, { status: 500 });
    }

    const data = await readAll(gs, spreadsheetId);
    return NextResponse.json({
      success: true,
      spreadsheetId,
      ...data,
    });
  } catch (error) {
    console.error('[v1-sync GET] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/sheets/v1-sync
 * Additive upsert-by-ID sync. Never wipes existing records.
 */
export async function POST(request: Request) {
  try {
    const email = await getAuthUserEmail(request);
    if (!email) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const incomingTx: V1Transaction[] = Array.isArray(body?.transactions) ? body.transactions : [];
    const incomingBills: V1FixedBill[] = Array.isArray(body?.fixedBills) ? body.fixedBills : [];
    const incomingLogs: V1DailyLog[] = Array.isArray(body?.dailyLogs) ? body.dailyLogs : [];
    const incomingSaving365: V1Saving365Tick[] = Array.isArray(body?.saving365) ? body.saving365 : [];

    const gs = new GoogleSheetsService(email);
    const spreadsheetId = await gs.findOrCreateSheet('Personal');
    if (!spreadsheetId) {
      return NextResponse.json({ error: 'Failed to resolve Personal spreadsheet' }, { status: 500 });
    }

    const current = await readAll(gs, spreadsheetId);

    const mergedTx = mergeById(
      current.transactions,
      incomingTx.filter((t) => t && t.id && Number(t.amount) > 0)
    );
    const mergedBills = mergeById(
      current.fixedBills,
      incomingBills.filter((b) => b && b.id && b.title)
    );
    const mergedLogs = mergeById(
      current.dailyLogs,
      incomingLogs.filter((l) => l && l.id && l.activityTitle)
    );
    const mergedSaving365 = mergeById(
      current.saving365,
      incomingSaving365.filter(
        (s) => s && s.id && Number(s.year) > 0 && Number(s.amount) >= 1 && Number(s.amount) <= 365
      )
    );

    const writes: Promise<unknown>[] = [];

    if (incomingTx.length > 0) {
      writes.push(
        gs.updateSheetData(spreadsheetId, 'Transactions_2027!A1:J', [
          TX_HEADER,
          ...mergedTx.map(transactionToRow),
        ])
      );
    }
    if (incomingBills.length > 0) {
      writes.push(
        gs.updateSheetData(spreadsheetId, 'Fixed_Bills_2027!A1:F', [
          BILL_HEADER,
          ...mergedBills.map(fixedBillToRow),
        ])
      );
    }
    if (incomingLogs.length > 0) {
      writes.push(
        gs.updateSheetData(spreadsheetId, 'Daily_Logs_2027!A1:G', [
          LOG_HEADER,
          ...mergedLogs.map(dailyLogToRow),
        ])
      );
    }
    if (incomingSaving365.length > 0) {
      writes.push(
        gs.updateSheetData(spreadsheetId, 'Saving_365_2027!A1:E', [
          SAVING_365_HEADER,
          ...mergedSaving365.map(saving365TickToRow),
        ])
      );
    }

    if (writes.length > 0) {
      await Promise.all(writes);
    }

    return NextResponse.json({
      success: true,
      spreadsheetId,
      transactions: mergedTx,
      fixedBills: mergedBills,
      dailyLogs: mergedLogs,
      saving365: mergedSaving365,
      counts: {
        transactions: mergedTx.length,
        fixedBills: mergedBills.length,
        dailyLogs: mergedLogs.length,
        saving365: mergedSaving365.length,
      },
    });
  } catch (error) {
    console.error('[v1-sync POST] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/sheets/v1-sync
 * Deletes a single record by ID from one of the 2027 v1 tabs.
 */
export async function DELETE(request: Request) {
  try {
    const email = await getAuthUserEmail(request);
    if (!email) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const table = (body?.table ?? '').toString();
    const id = (body?.id ?? '').toString().trim();
    if (!id || !['transactions', 'fixedBills', 'dailyLogs', 'saving365'].includes(table)) {
      return NextResponse.json({ error: 'Invalid table or id' }, { status: 400 });
    }

    const gs = new GoogleSheetsService(email);
    const spreadsheetId = await gs.findOrCreateSheet('Personal');
    if (!spreadsheetId) {
      return NextResponse.json({ error: 'Failed to resolve Personal spreadsheet' }, { status: 500 });
    }

    const tabName =
      table === 'transactions'
        ? 'Transactions_2027'
        : table === 'fixedBills'
          ? 'Fixed_Bills_2027'
          : table === 'dailyLogs'
            ? 'Daily_Logs_2027'
            : 'Saving_365_2027';

    const ids = await gs.getSheetData(spreadsheetId, `${tabName}!A:A`);
    const rowIndex = ids.findIndex((row, idx) => idx > 0 && (row[0] ?? '').toString().trim() === id);
    if (rowIndex > 0) {
      await gs.deleteRow(spreadsheetId, tabName, rowIndex + 1);
    }

    return NextResponse.json({ success: true, deleted: rowIndex > 0 });
  } catch (error) {
    console.error('[v1-sync DELETE] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
