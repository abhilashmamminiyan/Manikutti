import { NextResponse } from 'next/server';
import { GoogleSheetsService, FAMILY_SHEET_PREFIX } from '@/lib/googleSheets';
import { sendInvitationEmail } from '@/lib/email';
import { getAuthUserEmail } from '@/lib/authHelper';
import { getFamilyRolesConfig, resolveEffectivePermissions, upsertUserRecordInFirestore } from '@/lib/featurePermissions';
import jwt from 'jsonwebtoken';

export async function GET(request: Request) {
  try {
    const email = await getAuthUserEmail(request);
    if (!email) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const url = new URL(request.url);
    const code = url.searchParams.get('code');

    const service = new GoogleSheetsService(email);
    const spreadsheetId = await service.findOrCreateSheet('Family');
    if (!spreadsheetId) return NextResponse.json({ family: null });

    const rows = await service.getSheetData(spreadsheetId, 'Family_Members!A:G');
    
    if (code) {
      // Find family by code
      const members = rows.slice(1).filter(r => r[0] === code);
      return NextResponse.json({ members, code });
    }

    // Find family by user email
    const userFamily = rows.slice(1).find(r => r[1]?.toLowerCase() === email.toLowerCase());
    if (!userFamily) return NextResponse.json({ family: null });

    const familyCode = userFamily[0];
    const members = rows.slice(1).filter(r => r[0] === familyCode).map(r => {
      const baseSalary = parseFloat(r[5]) || 0;
      const currentSalary = r[6] !== undefined && r[6] !== '' ? parseFloat(r[6]) : baseSalary;
      return {
        email: r[1],
        role: r[2],
        joinedDate: r[3],
        nickname: r[4] || '',
        baseSalary,
        monthlyIncome: currentSalary,
        currentSalary
      };
    });

    const testRole = url.searchParams.get('role') || url.searchParams.get('testRole');
    const adminEmails = (process.env.ADMIN_EMAILS || '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    const isAdminEnv = adminEmails.includes(email.toLowerCase());
    const storedRole = userFamily[2]?.toString().trim() || '';
    const roleName = testRole || storedRole || (isAdminEnv ? 'Admin' : 'Basic');
    const rolesConfig = await getFamilyRolesConfig(service, spreadsheetId, familyCode);
    const permissions = resolveEffectivePermissions(rolesConfig, roleName);

    return NextResponse.json({
      familyCode,
      members,
      role: roleName,
      aiEnabled: rolesConfig.aiEnabled,
      permissions,
    });

  } catch (error: unknown) {
    console.error('Error in family GET:', error);
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const email = await getAuthUserEmail(request);
    if (!email) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const { action, code, email: targetInviteEmail, name, token, targetEmail, nickname, monthlyIncome, baseSalary, currentSalary, personalSpreadsheetId, roleName: requestedRoleName } = body;
    const service = new GoogleSheetsService(email);

    if (action === 'create') {
      const spreadsheetId = await service.findOrCreateSheet('Family', name);
      if (!spreadsheetId) return NextResponse.json({ error: 'Failed to find family spreadsheet' }, { status: 500 });
      
      const newCode = Math.random().toString(36).substring(2, 8).toUpperCase();
      await service.appendRow(spreadsheetId, 'Family_Members', [newCode, email, 'Admin', new Date().toISOString()]);
      return NextResponse.json({ success: true, familyCode: newCode });
    }

    if (action === 'join' && code) {
      const spreadsheetId = await service.findOrCreateSheet('Family');
      if (!spreadsheetId) return NextResponse.json({ error: 'Family spreadsheet not found' }, { status: 500 });

      const rows = await service.getSheetData(spreadsheetId, 'Family_Members!A:B');
      const codeExists = rows.some(r => r[0] === code);

      if (!codeExists) {
        return NextResponse.json({ error: 'Family code not found in the Admin Spreadsheet' }, { status: 400 });
      }

      await service.appendRow(spreadsheetId, 'Family_Members', [code, email, 'Member', new Date().toISOString()]);
      return NextResponse.json({ success: true });
    }

    if (action === 'invite') {
      if (!targetInviteEmail) return NextResponse.json({ error: 'Email required' }, { status: 400 });
      if (!personalSpreadsheetId) return NextResponse.json({ error: 'Personal Spreadsheet ID is required to invite a member.' }, { status: 400 });
      
      const spreadsheetId = await service.findOrCreateSheet('Family');
      if (!spreadsheetId) return NextResponse.json({ error: 'Family spreadsheet not found' }, { status: 500 });
      
      // Get the family code
      const rows = await service.getSheetData(spreadsheetId, 'Family_Members!A:C');
      const adminRow = rows.slice(1).find(r => r[1]?.toLowerCase() === email.toLowerCase() && r[2] === 'Admin');
      if (!adminRow) return NextResponse.json({ error: 'Only admins can invite members' }, { status: 403 });
      
      const familyCode = adminRow[0];
      const cleanPersonalId = personalSpreadsheetId.trim();
      
      // Retrieve spreadsheet name (mock or fallback since we don't query drive file names on client token)
      const displayName = name || 'Family';
      const assignedRole = (requestedRoleName || 'Member').toString().trim() || 'Member';

      // Share the family spreadsheet and the assigned personal spreadsheet with the invitee
      const sharedFamily = await service.shareSheet(spreadsheetId, targetInviteEmail);
      if (!sharedFamily) return NextResponse.json({ error: 'Failed to share family spreadsheet with invitee' }, { status: 500 });

      const sharedPersonal = await service.shareSheet(cleanPersonalId, targetInviteEmail);
      if (!sharedPersonal) return NextResponse.json({ error: 'Failed to share personal spreadsheet with invitee. Make sure you shared it with the Service Account email first!' }, { status: 500 });

      // Generate token including assigned role
      const token = jwt.sign(
        { spreadsheetId, familyCode, email: targetInviteEmail, personalSpreadsheetId: cleanPersonalId, roleName: assignedRole },
        process.env.NEXTAUTH_SECRET || 'secret',
        { expiresIn: '7d' }
      );

      // Store invitation (Col G = Role Name)
      await service.appendRow(spreadsheetId, 'Invitations', [
        token,
        targetInviteEmail,
        familyCode,
        cleanPersonalId,
        'Pending',
        new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        assignedRole
      ]);

      // Pre-register invitee email + googleDriveId + role in Firestore
      await upsertUserRecordInFirestore(targetInviteEmail, {
        googleDriveId: cleanPersonalId,
        familyCode,
        roleName: assignedRole,
      });

      // Send email
      const inviteLink = `${process.env.NEXTAUTH_URL || 'http://localhost:3000'}/join-family?token=${token}`;
      const emailResult = await sendInvitationEmail(targetInviteEmail, displayName, inviteLink);
      
      if (!emailResult.success) {
        return NextResponse.json({ error: 'Invitation sent but email failed. Please share the link manually: ' + inviteLink }, { status: 200 });
      }

      return NextResponse.json({ success: true });
    }

    if (action === 'accept') {
      if (!token) return NextResponse.json({ error: 'Token required' }, { status: 400 });

      try {
        const decoded = jwt.verify(token, process.env.NEXTAUTH_SECRET || 'secret') as any;
        const { spreadsheetId: inviteSpreadsheetId, familyCode, email: inviteeEmail, personalSpreadsheetId, roleName: tokenRoleName } = decoded;

        if (inviteeEmail?.toLowerCase() !== email.toLowerCase()) {
          return NextResponse.json({ error: 'This invitation was sent to another email address.' }, { status: 403 });
        }

        const spreadsheetId = await service.findOrCreateSheet('Family');
        if (!spreadsheetId) {
          return NextResponse.json({ error: 'Family spreadsheet not found' }, { status: 500 });
        }
        
        // Check if invitation exists and is pending
        const invitations = await service.getSheetData(spreadsheetId, 'Invitations!A:G');
        const inviteIndex = invitations.findIndex(r => r[0] === token && r[4] === 'Pending');
        
        if (inviteIndex === -1) {
          return NextResponse.json({ error: 'Invitation not found or already accepted' }, { status: 400 });
        }

        const acceptedRole = (tokenRoleName || invitations[inviteIndex][6] || 'Member').toString().trim() || 'Member';

        // Add to membership with assigned role
        await service.appendRow(spreadsheetId, 'Family_Members', [familyCode, email, acceptedRole, new Date().toISOString()]);

        // Record mapping in Firestore + Admin spreadsheet backup index
        await upsertUserRecordInFirestore(email, {
          googleDriveId: personalSpreadsheetId || undefined,
          familyCode,
          roleName: acceptedRole,
        });

        const adminSheetId = process.env.ADMIN_SPREADSHEET_ID;
        if (adminSheetId && personalSpreadsheetId) {
          const userSheetsRows = await service.getSheetData(adminSheetId, 'User_Sheets!A:B');
          const mappingExists = userSheetsRows.slice(1).some(r => r[0]?.toString().trim().toLowerCase() === email.toLowerCase());
          if (!mappingExists) {
            await service.appendRow(adminSheetId, 'User_Sheets', [email, personalSpreadsheetId]);
          }
          // Ensure personal sheets exist
          await service.ensureSheetsExist(personalSpreadsheetId, 'Personal');
        }

        // Update invitation status
        invitations[inviteIndex][4] = 'Accepted';
        await service.updateSheetData(spreadsheetId, 'Invitations!A:G', invitations);

        return NextResponse.json({ success: true });

      } catch (err) {
        return NextResponse.json({ error: 'Invalid or expired token' }, { status: 400 });
      }
    }

    if (action === 'updateMember') {
      const spreadsheetId = await service.findOrCreateSheet('Family');
      if (!spreadsheetId) return NextResponse.json({ error: 'Family spreadsheet not found' }, { status: 500 });

      const rows = await service.getSheetData(spreadsheetId, 'Family_Members!A:G');
      const rowIndex = rows.findIndex(r => r[1]?.toLowerCase() === targetEmail?.toLowerCase());
      if (rowIndex === -1) return NextResponse.json({ error: 'Member not found' }, { status: 404 });

      // Check permissions: Admin or user updating their own profile
      const userRow = rows.slice(1).find(r => r[1]?.toLowerCase() === email.toLowerCase());
      const isAdmin = userRow && userRow[2] === 'Admin';
      const isSelf = email.toLowerCase() === targetEmail?.toLowerCase();
      if (!isAdmin && !isSelf) {
        return NextResponse.json({ error: 'Forbidden: You can only edit your own details' }, { status: 403 });
      }

      // Ensure row has enough columns (up to index 6 for Col G)
      while (rows[rowIndex].length < 7) rows[rowIndex].push('');
      
      if (nickname !== undefined) rows[rowIndex][4] = nickname || '';
      if (baseSalary !== undefined) rows[rowIndex][5] = (baseSalary || 0).toString();

      const salaryVal = currentSalary !== undefined ? currentSalary : monthlyIncome;
      if (salaryVal !== undefined) {
        rows[rowIndex][6] = (salaryVal || 0).toString();
        // If Base Salary column was empty or 0, initialize it with salaryVal as baseline
        if (!rows[rowIndex][5] || rows[rowIndex][5] === '0' || rows[rowIndex][5] === '') {
          rows[rowIndex][5] = (salaryVal || 0).toString();
        }
      }

      await service.updateSheetData(spreadsheetId, 'Family_Members!A:G', rows);
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });

  } catch (error: unknown) {
    console.error('Error in family POST:', error);
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Internal server error', details: String(error) }, { status: 500 });
  }
}
