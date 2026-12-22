import { google, sheets_v4, drive_v3 } from 'googleapis';
import { ManikuttiSession } from './types';
import { parsePrivateKey } from './authHelper';
import { getUserRecordFromFirestore, upsertUserRecordInFirestore } from './featurePermissions';

export const PERSONAL_SHEET_NAME = 'Manikutti_v2_Personal';
export const FAMILY_SHEET_PREFIX = 'Manikutti_v2_Family_';

const SHEETS_VERIFY_TTL_MS = 5 * 60 * 1000;
const verifiedSheetsCache = new Map<string, number>();
const inFlightEnsureSheets = new Map<string, Promise<void>>();

export class GoogleSheetsService {
  private userEmail?: string;
  private sheets: sheets_v4.Sheets;
  private drive: drive_v3.Drive;
  private auth: any;

  constructor(userEmail?: string) {
    this.userEmail = userEmail;
    
    const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
    const privateKey = parsePrivateKey(process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY);

    if (!clientEmail || !privateKey) {
      console.error('[GoogleSheetsService] Service Account credentials are not configured in environment variables.');
      throw new Error('Google Service Account credentials missing.');
    }

    this.auth = new google.auth.JWT({
      email: clientEmail,
      key: privateKey,
      scopes: [
        'https://www.googleapis.com/auth/spreadsheets',
        'https://www.googleapis.com/auth/drive'
      ]
    });

    this.sheets = google.sheets({ version: 'v4', auth: this.auth });
    this.drive = google.drive({ version: 'v3', auth: this.auth });
  }

  public async findAllFamilySheets(): Promise<{id: string, name: string}[]> {
    try {
      const adminSheetId = process.env.ADMIN_SPREADSHEET_ID;
      if (!adminSheetId) return [];
      
      const response = await this.drive.files.get({
        auth: this.auth,
        fileId: adminSheetId,
        fields: 'id, name',
      });
      return [{ id: response.data.id!, name: response.data.name! }];
    } catch (error) {
      console.error('[GoogleSheetsService] Error in findAllFamilySheets:', error);
      return [];
    }
  }

  private async checkMembership(spreadsheetId: string, email: string): Promise<boolean> {
    try {
      const rows = await this.getSheetData(spreadsheetId, 'Family_Members!B:B');
      const normalizedEmail = email.trim().toLowerCase();
      const isMember = rows.slice(1).some(r => r[0]?.toString().trim().toLowerCase() === normalizedEmail);
      return isMember;
    } catch (error) {
      console.error(`[GoogleSheetsService] Membership check failed for ${spreadsheetId}:`, error);
      return false;
    }
  }

  public async findOrCreateSheet(type: 'Personal' | 'Family', familyName?: string): Promise<string | null> {
      if (type === 'Family') {
        const familySheetId = process.env.FAMILY_SPREADSHEET_ID;
        if (!familySheetId) {
          console.error('[GoogleSheetsService] FAMILY_SPREADSHEET_ID is missing in environment variables');
          throw new Error('FAMILY_SPREADSHEET_ID not configured.');
        }
        await this.ensureSheetsExist(familySheetId, 'Family');
        return familySheetId;
      }

      // Personal Sheet
      if (!this.userEmail) {
        throw new Error('User email is required for Personal spreadsheet operations.');
      }

      const cleanEmail = this.userEmail.trim().toLowerCase();

      // 1. Primary lookup in Cloud Firestore (`users/{email}.googleDriveId`)
      const fsUser = await getUserRecordFromFirestore(cleanEmail);
      if (fsUser?.googleDriveId) {
        const spreadsheetId = fsUser.googleDriveId.toString().trim();
        await this.ensureSheetsExist(spreadsheetId, 'Personal');
        return spreadsheetId;
      }

      const adminSheetId = process.env.ADMIN_SPREADSHEET_ID;
      if (!adminSheetId) {
        console.error('[GoogleSheetsService] ADMIN_SPREADSHEET_ID is missing in environment variables');
        throw new Error('ADMIN_SPREADSHEET_ID not configured.');
      }

      // Ensure that 'User_Sheets' exists in the Admin Spreadsheet
      await this.ensureSheetsExist(adminSheetId, 'Admin');

      // 2. Fallback lookup in Admin User_Sheets mapping (and migrate to Firestore)
      const userSheetsRows = await this.getSheetData(adminSheetId, 'User_Sheets!A:B');
      
      const userMappingRow = userSheetsRows.slice(1).find(r => r[0]?.toString().trim().toLowerCase() === cleanEmail);

      if (userMappingRow && userMappingRow[1]) {
        const spreadsheetId = userMappingRow[1].toString();
        await upsertUserRecordInFirestore(cleanEmail, { googleDriveId: spreadsheetId });
        await this.ensureSheetsExist(spreadsheetId, 'Personal');
        return spreadsheetId;
      }

      // If not found in Firestore or Admin index, create a new Personal spreadsheet
      const targetName = `Manikutti_Personal_${this.userEmail}`;
      console.log(`[GoogleSheetsService] Mapped sheet not found. Creating new Personal sheet type=Personal userEmail=${this.userEmail}`);
      
      // Create new Personal sheet under service account
      const sheetsConfig = [
        { properties: { title: 'Personal_Expenses' } },
        { properties: { title: 'Personal_Utilities' } },
        { properties: { title: 'Settings' } },
        { properties: { title: 'Goals' } },
      ];

      const spreadsheet = await this.sheets.spreadsheets.create({
        auth: this.auth,
        requestBody: {
          properties: { title: targetName },
          sheets: sheetsConfig,
        },
      });

      const spreadsheetId = spreadsheet.data.spreadsheetId || null;
      if (spreadsheetId) {
        await this.initializeSheets(spreadsheetId, 'Personal');
        await this.shareSheet(spreadsheetId, this.userEmail);

        // Persist in Firestore + Admin spreadsheet backup index
        await upsertUserRecordInFirestore(cleanEmail, { googleDriveId: spreadsheetId });
        await this.appendRow(adminSheetId, 'User_Sheets', [this.userEmail, spreadsheetId]);
      }
      return spreadsheetId;
  }

  public async ensureSheetsExist(spreadsheetId: string, type: 'Personal' | 'Family' | 'Admin') {
    const cacheKey = `${type}:${spreadsheetId}`;
    const lastVerifiedAt = verifiedSheetsCache.get(cacheKey);
    if (lastVerifiedAt && Date.now() - lastVerifiedAt < SHEETS_VERIFY_TTL_MS) {
      return;
    }

    const pending = inFlightEnsureSheets.get(cacheKey);
    if (pending) {
      return pending;
    }

    const verifyPromise = (async () => {
      const spreadsheet = await this.sheets.spreadsheets.get({
        auth: this.auth,
        spreadsheetId
      });
      const existingSheets = spreadsheet.data.sheets?.map(s => s.properties?.title) || [];

      let requiredSheets: string[] = [];
      if (type === 'Personal') {
        requiredSheets = ['Personal_Expenses', 'Personal_Utilities', 'Settings', 'Goals', 'Calculator_History', 'Mobile_Recharges', 'Transactions_2027', 'Fixed_Bills_2027', 'Daily_Logs_2027'];
      } else if (type === 'Family') {
        requiredSheets = ['Family_Expenses', 'Family_Members', 'Monthly_Expenses', 'Invitations', 'Calculator_History', 'Loans', 'Loan_Expenses', 'Loan_Repayments', 'Notifications', 'HomeLoan_Ledger', 'HomeLoan_Config', 'EMI_Monthly_Tracking', 'Mobile_Recharges', 'Family_Goals', 'Roles_Permissions', 'Family_Transfers'];
      } else if (type === 'Admin') {
        requiredSheets = ['User_Sheets', 'Error_Logs'];
      }

      const missingSheets = requiredSheets.filter(s => !existingSheets.includes(s));

      if (missingSheets.length > 0) {
        const requests = missingSheets.map(title => ({
          addSheet: { properties: { title } }
        }));

        await this.sheets.spreadsheets.batchUpdate({
          auth: this.auth,
          spreadsheetId,
          requestBody: { requests }
        });

        await this.initializeSheets(spreadsheetId, type, missingSheets);
      }

      verifiedSheetsCache.set(cacheKey, Date.now());
    })().finally(() => {
      inFlightEnsureSheets.delete(cacheKey);
    });

    inFlightEnsureSheets.set(cacheKey, verifyPromise);
    return verifyPromise;
  }

  private async initializeSheets(spreadsheetId: string, type: 'Personal' | 'Family' | 'Admin', specificSheets?: string[]) {
    const headers: Record<string, string[][]> = {
      'Personal_Expenses': [['Date', 'Amount', 'Category', 'Note', 'isPaid', 'Type', 'Added By', 'Bank Account']],
      'Transactions_2027': [['ID', 'DateUTC', 'Type', 'IncomeKind', 'PaymentMode', 'Amount', 'Category', 'Note', 'Location', 'FixedBillId']],
      'Fixed_Bills_2027': [['ID', 'Title', 'DefaultAmount', 'Category', 'DueDay', 'IsActive']],
      'Daily_Logs_2027': [['ID', 'DateUTC', 'ActivityTitle', 'EventType', 'Location', 'Note', 'LinkedTransactionId']],
      'Personal_Utilities': [['Title', 'Amount', 'Validity', 'Status', 'Last Paid Date', 'Next Due Date', 'Note', 'Log Expense']],
      'Mobile_Recharges': [['Name', 'Phone Number', 'Operator', 'Plan Last Recharged', 'Plan Description', 'Validity Till', 'Last Recharged Date', 'Reminder Days Before', 'Notify Expiry', 'Note', 'Log Expense']],
      'Settings': [['Categories'], ['Food'], ['Housing'], ['Transport'], ['Leisure'], ['Health'], ['Shopping'], ['Investment']],
      'Goals': [['Title', 'Target Amount', 'Current Amount', 'Status', 'Goal Type', 'Target Date', 'Added By', 'Note', 'Created At']],
      'Family_Goals': [['Title', 'Target Amount', 'Current Amount', 'Status', 'Goal Type', 'Target Date', 'Added By', 'Note', 'Created At']],
      'Family_Expenses': [['Date', 'Amount', 'Category', 'Note', 'Added By', 'Family Code']],
      'Family_Members': [['Family Code', 'User Email', 'Role', 'Joined Date', 'Nickname', 'Base Salary', 'Current Salary']],
      'Monthly_Expenses': [['Title', 'Amount', 'Due Day', 'Status', 'Family Code', 'Admin Email', 'Last Paid Date', 'Last Paid By', 'Linked Loan', 'Assigned To', 'Total Months', 'Paid Months']],
      'Family_Transfers': [['Date', 'From Member', 'To Member', 'Amount', 'Note', 'Family Code', 'Added By', 'Status']],
      'Invitations': [['Token', 'Email', 'Family Code', 'Spreadsheet ID', 'Status', 'Expiry Date', 'Role Name']],
      'Calculator_History': [['Date', 'User', 'Expression', 'Result']],
      'Loans': [['Loan Name', 'Principal Amount', 'Monthly EMI', 'Assigned To', 'Family Code', 'Admin Email', 'Status', 'Interest Rate', 'Start Date', 'Balance Remaining', 'Tenure Months', 'Paid Months', 'Payer Name', 'Share Recipient']],
      'Loan_Expenses': [['Date', 'Amount', 'Category', 'Note', 'Loan Name', 'Added By', 'Family Code']],
      'Loan_Repayments': [['Date', 'Amount', 'Loan Name', 'Paid By', 'Family Code']],
      'User_Sheets': [['Email', 'Spreadsheet ID']],
      'Error_Logs': [['Timestamp', 'Source', 'Severity', 'ScreenOrRoute', 'Method', 'HTTPStatus', 'Message', 'StackTrace', 'UserEmail', 'FamilyCode', 'AppVersion', 'DeviceInfo']],
      'Notifications': [['Date', 'Title', 'Message', 'Family Code', 'Type', 'Created By']],
      'HomeLoan_Ledger': [['Date', 'Total Payment', 'Principal', 'Interest', 'Balance', 'Family Code', 'Added By']],
      'HomeLoan_Config': [['Family Code', 'Principal Amount', 'Interest Rate', 'Start Date', 'Balance Remaining', 'Monthly EMI', 'Due Day', 'Payer Name', 'Share Recipient', 'Updated At', 'Updated By']],
      'EMI_Monthly_Tracking': [['Month Key', 'Loan Key', 'Family Code', 'Paid To Payer', 'Paid At', 'Paid By', 'Shared With Recipient', 'Shared At', 'Shared By', 'Auto SMS Detected', 'Note']],
      'Roles_Permissions': [['Role Name', 'Permissions JSON', 'Updated At', 'Description']],
    };

    let defaultSheets: string[] = [];
    if (type === 'Personal') {
      defaultSheets = ['Personal_Expenses', 'Personal_Utilities', 'Settings', 'Goals', 'Calculator_History', 'Mobile_Recharges', 'Transactions_2027', 'Fixed_Bills_2027', 'Daily_Logs_2027'];
    } else if (type === 'Family') {
      defaultSheets = ['Family_Expenses', 'Family_Members', 'Monthly_Expenses', 'Invitations', 'Calculator_History', 'Loans', 'Loan_Expenses', 'Loan_Repayments', 'Notifications', 'HomeLoan_Ledger', 'HomeLoan_Config', 'EMI_Monthly_Tracking', 'Mobile_Recharges', 'Family_Goals', 'Roles_Permissions', 'Family_Transfers'];
    } else if (type === 'Admin') {
      defaultSheets = ['User_Sheets', 'Error_Logs'];
    }

    const sheetsToInit = specificSheets || defaultSheets;

    for (const title of sheetsToInit) {
      if (headers[title]) {
        await this.sheets.spreadsheets.values.update({
          auth: this.auth,
          spreadsheetId,
          range: `${title}!A1`,
          valueInputOption: 'USER_ENTERED',
          requestBody: { values: headers[title] },
        });
      }
    }
  }

  public async getSheetData(spreadsheetId: string, range: string) {
    try {
      const response = await this.sheets.spreadsheets.values.get({ 
        auth: this.auth,
        spreadsheetId, 
        range 
      });
      return response.data.values || [];
    } catch (error) {
      console.error(`Error fetching sheet data for ${spreadsheetId}:`, error);
      return [];
    }
  }

  public async appendRow(spreadsheetId: string, range: string, values: unknown[]) {
    await this.sheets.spreadsheets.values.append({
      auth: this.auth,
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [values] },
    });
  }

  public async appendRows(spreadsheetId: string, range: string, values: unknown[][]) {
    if (!values || values.length === 0) return;
    await this.sheets.spreadsheets.values.append({
      auth: this.auth,
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values },
    });
  }

  public async updateRow(spreadsheetId: string, range: string, values: unknown[]) {
    await this.sheets.spreadsheets.values.update({
      auth: this.auth,
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [values] },
    });
  }

  public async updateSheetData(spreadsheetId: string, range: string, values: unknown[][]) {
    await this.sheets.spreadsheets.values.update({
      auth: this.auth,
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values },
    });
  }

  public async shareSheet(spreadsheetId: string, email: string) {
    try {
      await this.drive.permissions.create({
        auth: this.auth,
        fileId: spreadsheetId,
        requestBody: {
          type: 'user',
          role: 'writer',
          emailAddress: email,
        },
      });
      return true;
    } catch (error) {
      console.error('Error sharing sheet:', error);
      return false;
    }
  }

  public async clearRange(spreadsheetId: string, range: string) {
    await this.sheets.spreadsheets.values.clear({
      auth: this.auth,
      spreadsheetId,
      range,
    });
  }

  public async deleteRow(spreadsheetId: string, sheetName: string, rowIndex: number) {
    const sheetInfo = await this.sheets.spreadsheets.get({
      auth: this.auth,
      spreadsheetId,
    });
    const sheet = sheetInfo.data.sheets?.find(s => s.properties?.title === sheetName);
    if (!sheet) throw new Error(`Sheet ${sheetName} not found`);
    const sheetId = sheet.properties?.sheetId;

    await this.sheets.spreadsheets.batchUpdate({
      auth: this.auth,
      spreadsheetId,
      requestBody: {
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId,
                dimension: 'ROWS',
                startIndex: rowIndex - 1,
                endIndex: rowIndex,
              },
            },
          },
        ],
      },
    });
  }

  public async deleteRows(spreadsheetId: string, sheetName: string, startIndex: number, endIndex: number) {
    if (startIndex >= endIndex) return;
    const sheetInfo = await this.sheets.spreadsheets.get({
      auth: this.auth,
      spreadsheetId,
    });
    const sheet = sheetInfo.data.sheets?.find(s => s.properties?.title === sheetName);
    if (!sheet) throw new Error(`Sheet ${sheetName} not found`);
    const sheetId = sheet.properties?.sheetId;

    await this.sheets.spreadsheets.batchUpdate({
      auth: this.auth,
      spreadsheetId,
      requestBody: {
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId,
                dimension: 'ROWS',
                startIndex,
                endIndex,
              },
            },
          },
        ],
      },
    });
  }
}
