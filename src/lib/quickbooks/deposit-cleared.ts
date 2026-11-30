/**
 * Reconciliation is not a field on the Deposit. TransactionList is_cleared is
 * R when the deposit is reconciled, C when it is only cleared, or blank.
 */
import { readWriteRealm, type QboWriteDeps } from './durable-write.ts';

type ReportColumn = { ColType?: string; MetaData?: Array<{ Name?: string; Value?: string }> };
type ReportCell = { value?: string; id?: string };
type ReportRow = { ColData?: ReportCell[]; Rows?: { Row?: ReportRow | ReportRow[] } };

function columnIndex(report: { Columns?: { Column?: ReportColumn[] } }, key: string): number {
  const columns = report.Columns?.Column || [];
  return columns.findIndex((column) => {
    if (column.ColType === key) return true;
    return (column.MetaData || []).some((item) => item.Name === 'ColKey' && item.Value === key);
  });
}

function eachRow(rows: ReportRow[] | undefined, visit: (row: ReportRow) => void): void {
  for (const row of rows || []) {
    if (Array.isArray(row.ColData)) visit(row);
    const nested = row.Rows?.Row;
    if (Array.isArray(nested)) eachRow(nested, visit);
    else if (nested) eachRow([nested], visit);
  }
}

/** is_cleared for this deposit id, or null when TransactionList has no row for it. */
export function clearedStatusForDeposit(report: unknown, depositId: string): string | null {
  const root = (report && typeof report === 'object' ? report : {}) as { Columns?: { Column?: ReportColumn[] }; Rows?: { Row?: ReportRow | ReportRow[] } };
  const clearedIndex = columnIndex(root, 'is_cleared');
  const typeIndex = columnIndex(root, 'txn_type');
  const top = root.Rows?.Row;
  const rows = Array.isArray(top) ? top : top ? [top] : [];
  let found: string | null = null;
  eachRow(rows, (row) => {
    const cells = row.ColData || [];
    const idCell = typeIndex >= 0 ? cells[typeIndex] : cells.find((cell) => String(cell?.id ?? '') === depositId);
    if (String(idCell?.id ?? '') !== depositId) return;
    const value = clearedIndex >= 0 ? String(cells[clearedIndex]?.value ?? '') : '';
    if (value === 'R' || found == null) found = value;
  });
  return found;
}

export function refuseReconciledDeposit(status: string | null, depositId: string): void {
  if (status == null) {
    throw new Error(`Deposit ${depositId} is missing from the transaction list, so its cleared status is unknown. Nothing was posted.`);
  }
  if (status === 'R') throw new Error(`Deposit ${depositId} is reconciled (is_cleared R). Nothing was posted.`);
}

export async function readDepositClearedStatus(depositId: string, txnDate: string, deps: QboWriteDeps = {}): Promise<string | null> {
  const report = await readWriteRealm('/reports/TransactionList', deps, {
    start_date: txnDate,
    end_date: txnDate,
    transaction_type: 'Deposit',
    columns: 'tx_date,txn_type,is_cleared',
  });
  return clearedStatusForDeposit(report, depositId);
}
