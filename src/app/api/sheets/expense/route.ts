import { NextResponse } from 'next/server';
import { GoogleSheetsService } from '@/lib/googleSheets';
import { getAuthUserEmail } from '@/lib/authHelper';
import { sendFcmToUsers } from '@/lib/firebaseAdmin';

export async function GET(request: Request) {
  try {
    const email = await getAuthUserEmail(request);
    if (!email) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const url = new URL(request.url);
    const sheetName = url.searchParams.get('sheetName') || 'Personal_Expenses';

    const service = new GoogleSheetsService(email);
    const type = sheetName === 'Family_Expenses' ? 'Family' : 'Personal';
    const spreadsheetId = await service.findOrCreateSheet(type);
    if (!spreadsheetId) return NextResponse.json({ error: 'Spreadsheet not found' }, { status: 500 });

    const range = sheetName === 'Family_Expenses' ? 'A:F' : 'A:H';
    const rows = await service.getSheetData(spreadsheetId, `${sheetName}!${range}`);
    const expenses = rows.slice(1).map((row, index) => {
      if (sheetName === 'Family_Expenses') {
        return {
          date: row[0],
          amount: parseFloat(row[1]) || 0,
          category: row[2],
          note: row[3],
          addedBy: row[4],
          familyCode: row[5],
          id: index + 1
        };
      }
      return {
        date: row[0],
        amount: parseFloat(row[1]) || 0,
        category: row[2],
        note: row[3],
        isPaid: row[4] === 'TRUE' || row[4] === 'true' || row[4] === 'Paid',
        type: row[5] || 'Expense',
        addedBy: row[6] || email,
        bankAccount: row[7] || 'SBI',
        id: index + 1
      };
    });

    return NextResponse.json({ expenses, spreadsheetId });

  } catch (error: any) {
    console.error('Error in expense GET:', error);
    return NextResponse.json({ error: error.message || 'Internal server error' }, { status: 500 });
  }
}

function isAllowedFamilyPaymentCategory(category: unknown, isEmiPayment?: boolean): boolean {
  if (isEmiPayment === true) return true;
  const norm = String(category ?? '').trim().toLowerCase();
  return norm === 'emi' || norm === 'home loan' || norm === 'loan' || norm === 'loan repayment' || norm.includes('emi') || norm.includes('home loan');
}

export async function POST(request: Request) {
  try {
    const email = await getAuthUserEmail(request);
    if (!email) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const { sheetName, expense, expenses, familyCode } = body;
    const service = new GoogleSheetsService(email);
    const type = sheetName === 'Family_Expenses' ? 'Family' : 'Personal';
    const spreadsheetId = await service.findOrCreateSheet(type);
    if (!spreadsheetId) return NextResponse.json({ error: 'Spreadsheet not found' }, { status: 500 });

    // Handle batch insertion
    if (Array.isArray(expenses)) {
      if (sheetName === 'Family_Expenses') {
        const hasDisallowed = expenses.some((exp: any) => !isAllowedFamilyPaymentCategory(exp?.category, exp?.isEmiPayment));
        if (hasDisallowed) {
          return NextResponse.json({ error: 'Family payments are restricted to EMI and Home Loan only.' }, { status: 403 });
        }
        let members = await service.getSheetData(spreadsheetId, 'Family_Members!A:C');
        const userRow = members.slice(1).find(m => m[1]?.toLowerCase() === email.toLowerCase());
        if (!userRow) {
          return NextResponse.json({ error: 'Forbidden: You are not a member of this family group' }, { status: 403 });
        }
        const rows = expenses.map((exp: any) => [
          exp.date || new Date().toISOString(),
          exp.amount,
          exp.category || 'EMI',
          exp.note || '',
          email,
          familyCode || ''
        ]);
        await service.appendRows(spreadsheetId, 'Family_Expenses', rows);
        return NextResponse.json({ success: true, count: rows.length });
      } else {
        const rows = expenses.map((exp: any) => [
          exp.date || new Date().toISOString(),
          exp.amount,
          exp.category || 'General',
          exp.note || '',
          exp.isPaid !== undefined ? exp.isPaid : true,
          exp.type || 'Expense',
          email,
          exp.bankAccount || 'SBI'
        ]);
        await service.appendRows(spreadsheetId, 'Personal_Expenses', rows);
        return NextResponse.json({ success: true, count: rows.length });
      }
    }

    if (sheetName === 'Family_Expenses') {
      if (!isAllowedFamilyPaymentCategory(expense?.category, expense?.isEmiPayment)) {
        return NextResponse.json({ error: 'Family payments are restricted to EMI and Home Loan only. Extra family expenses cannot be added.' }, { status: 403 });
      }
      // Admin Check
      let members = await service.getSheetData(spreadsheetId, 'Family_Members!A:C');
      const isAdminEmail = process.env.ADMIN_EMAILS?.split(',').map(e => e.trim().toLowerCase()).includes(email.toLowerCase());

      if (members.length <= 1 && isAdminEmail) {
        const defaultFamilyCode = `FAM_${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
        const defaultNickname = email.split('@')[0];
        const joinedDate = new Date().toISOString().split('T')[0];
        
        await service.appendRow(spreadsheetId, 'Family_Members', [
          defaultFamilyCode,
          email,
          'Admin',
          joinedDate,
          defaultNickname,
          '0'
        ]);
        
        // Re-fetch members
        members = await service.getSheetData(spreadsheetId, 'Family_Members!A:C');
      }

      const userRow = members.slice(1).find(m => m[1]?.toLowerCase() === email.toLowerCase());
      
      if (!userRow) {
        return NextResponse.json({ error: 'Forbidden: You are not a member of this family group' }, { status: 403 });
      }

      const rowData = [
        expense.date || new Date().toISOString(),
        expense.amount,
        expense.category,
        expense.note || '',
        email,
        familyCode || ''
      ];
      await service.appendRow(spreadsheetId, 'Family_Expenses', rowData);

      // Dispatch FCM notification to other family members
      const activeFamilyCode = (familyCode || userRow[0] || '').toString().trim();
      const otherMemberEmails = members
        .slice(1)
        .filter((m) => m[0]?.toString().trim() === activeFamilyCode)
        .map((m) => m[1]?.toString().trim().toLowerCase())
        .filter((mEmail) => Boolean(mEmail) && mEmail !== email.toLowerCase());

      if (otherMemberEmails.length > 0) {
        const amtDisplay = Number(expense.amount || 0).toLocaleString('en-IN');
        const actorName = email.split('@')[0];
        await sendFcmToUsers(otherMemberEmails, {
          title: `New Family Expense: ₹${amtDisplay}`,
          body: `${actorName} logged ${expense.category || 'General'}${expense.note ? ` — ${expense.note}` : ''}`,
          channelId: 'payment_channel',
          data: {
            type: 'family_expense',
            familyCode: activeFamilyCode,
            category: String(expense.category || ''),
          },
        });
      }
    } else {
      const rowData = [
        expense.date || new Date().toISOString(),
        expense.amount,
        expense.category,
        expense.note || '',
        expense.isPaid !== undefined ? expense.isPaid : true,
        expense.type || 'Expense',
        email,
        expense.bankAccount || 'SBI'
      ];
      await service.appendRow(spreadsheetId, 'Personal_Expenses', rowData);
    }

    return NextResponse.json({ success: true });

  } catch (error: any) {
    console.error('Error in expense POST:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const email = await getAuthUserEmail(request);
    if (!email) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { id, sheetName, isPaid } = await request.json();
    if (id === undefined || !sheetName || isPaid === undefined) return NextResponse.json({ error: 'Invalid parameters' }, { status: 400 });

    const service = new GoogleSheetsService(email);
    const type = sheetName === 'Family_Expenses' ? 'Family' : 'Personal';
    const spreadsheetId = await service.findOrCreateSheet(type);
    if (!spreadsheetId) return NextResponse.json({ error: 'Spreadsheet not found' }, { status: 500 });

    const rowIndex = id + 1; // Row 1 is header, index 0 in GET's slice(1) is row 2
    const range = `${sheetName}!E${rowIndex}`;

    await service.updateRow(spreadsheetId, range, [isPaid]);

    return NextResponse.json({ success: true });

  } catch (error: any) {
    console.error('Error in expense PATCH:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  try {
    const email = await getAuthUserEmail(request);
    if (!email) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const {
      id,
      originalDate,
      sheetName,
      date,
      amount,
      category,
      note,
      isPaid,
      type: txType,
      bankAccount,
    } = await request.json();
    if (!sheetName || !date || amount === undefined || !category) {
      return NextResponse.json({ error: 'Invalid parameters' }, { status: 400 });
    }

    const service = new GoogleSheetsService(email);
    const type = sheetName === 'Family_Expenses' ? 'Family' : 'Personal';
    const spreadsheetId = await service.findOrCreateSheet(type);
    if (!spreadsheetId) return NextResponse.json({ error: 'Spreadsheet not found' }, { status: 500 });

    // Admin Check for Family Expenses
    if (sheetName === 'Family_Expenses') {
      const members = await service.getSheetData(spreadsheetId, 'Family_Members!A:C');
      const memberRow = members.slice(1).find(m => m[1]?.toLowerCase() === email.toLowerCase());
      if (!memberRow || memberRow[2] !== 'Admin') {
        return NextResponse.json({ error: 'Only Admins can update family expenses' }, { status: 403 });
      }
    }

    const rangeEnd = sheetName === 'Family_Expenses' ? 'F' : 'H';
    const rows = await service.getSheetData(spreadsheetId, `${sheetName}!A:${rangeEnd}`);

    let rowIndex = -1;
    let existingRow: string[] | undefined;
    const matchDate = (originalDate || '').toString().trim();
    if (matchDate) {
      const matchedIdx = rows.findIndex((row, idx) => idx > 0 && String(row[0] ?? '').trim() === matchDate);
      if (matchedIdx !== -1) {
        rowIndex = matchedIdx + 1;
        existingRow = rows[matchedIdx];
      }
    }
    if (rowIndex === -1 && id !== undefined && id !== null) {
      const parsedId = Number(id);
      if (!Number.isNaN(parsedId) && parsedId >= 1 && parsedId < rows.length) {
        rowIndex = parsedId + 1;
        existingRow = rows[parsedId];
      }
    }
    if (rowIndex === -1) {
      return NextResponse.json({ error: 'Transaction not found for update' }, { status: 404 });
    }

    if (sheetName === 'Family_Expenses') {
      const rowValues = [
        date,
        amount,
        category,
        note ?? existingRow?.[3] ?? '',
        existingRow?.[4] ?? email,
        existingRow?.[5] ?? '',
      ];
      await service.updateRow(spreadsheetId, `${sheetName}!A${rowIndex}:F${rowIndex}`, rowValues);
    } else {
      const rowValues = [
        date,
        amount,
        category,
        note ?? existingRow?.[3] ?? '',
        isPaid !== undefined ? isPaid : (existingRow?.[4] ?? true),
        txType || existingRow?.[5] || 'Expense',
        existingRow?.[6] || email,
        bankAccount || existingRow?.[7] || 'Canara Bank',
      ];
      await service.updateRow(spreadsheetId, `${sheetName}!A${rowIndex}:H${rowIndex}`, rowValues);
    }

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('Expense PUT Error:', error);
    return NextResponse.json({ error: 'Update failed', details: error.message }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const email = await getAuthUserEmail(request);
    if (!email) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const url = new URL(request.url);
    const action = url.searchParams.get('action');
    const sheetName = url.searchParams.get('sheetName') || 'Personal_Expenses';
    const idStr = url.searchParams.get('id');
    const dateStr = url.searchParams.get('date');

    const service = new GoogleSheetsService(email);
    const type = sheetName === 'Family_Expenses' ? 'Family' : 'Personal';
    const spreadsheetId = await service.findOrCreateSheet(type);
    if (!spreadsheetId) return NextResponse.json({ error: 'Spreadsheet not found' }, { status: 500 });

    // Admin Check for Family Expenses
    if (sheetName === 'Family_Expenses') {
      const members = await service.getSheetData(spreadsheetId, 'Family_Members!A:C');
      const memberRow = members.slice(1).find(m => m[1]?.toLowerCase() === email.toLowerCase());
      if (!memberRow || memberRow[2] !== 'Admin') {
        return NextResponse.json({ error: 'Only Admins can delete family expenses' }, { status: 403 });
      }
    }

    // 1. Delete last N transactions (action=delete_last)
    if (action === 'delete_last') {
      const count = parseInt(url.searchParams.get('count') || '1', 10) || 1;
      const rows = await service.getSheetData(spreadsheetId, `${sheetName}!A:A`);
      if (rows.length <= 1) {
        return NextResponse.json({ success: true, deletedCount: 0, message: 'No transactions found to delete' });
      }
      const actualCount = Math.min(count, rows.length - 1);
      const startIndex = rows.length - actualCount;
      const endIndex = rows.length;
      await service.deleteRows(spreadsheetId, sheetName, startIndex, endIndex);
      return NextResponse.json({ success: true, deletedCount: actualCount });
    }

    // 2. Delete by matching ISO Date
    if (dateStr) {
      const rows = await service.getSheetData(spreadsheetId, `${sheetName}!A:D`);
      const matchedIdx = rows.findIndex((row, idx) => idx > 0 && row[0] === dateStr);
      if (matchedIdx === -1) {
        return NextResponse.json({ error: 'Transaction with specified date not found' }, { status: 404 });
      }
      const rowIndex = matchedIdx + 1; // 1-indexed row in Google Sheets
      await service.deleteRow(spreadsheetId, sheetName, rowIndex);
      return NextResponse.json({ success: true, deletedCount: 1 });
    }

    // 3. Fallback to existing single row ID (id is 1-based index from GET)
    if (!idStr) {
      return NextResponse.json({ error: 'ID, date, or action parameter required' }, { status: 400 });
    }
    const id = parseInt(idStr, 10);
    const rowIndex = id + 1; // row index in sheet is id + 1
    await service.deleteRow(spreadsheetId, sheetName, rowIndex);

    return NextResponse.json({ success: true, deletedCount: 1 });
  } catch (error: any) {
    console.error('Expense DELETE Error:', error);
    return NextResponse.json({ error: 'Delete failed', details: error.message }, { status: 500 });
  }
}
