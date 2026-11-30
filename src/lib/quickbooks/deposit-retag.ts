/**
 * Change the customer on one account line of an existing deposit.
 * Preview reads the deposit and does not post. confirm posts that one Entity change.
 */
import { readDepositClearedStatus, refuseReconciledDeposit } from './deposit-cleared.ts';
import { readWriteRealm, runQboPlan, writeRealmQuery, type QboWriteDeps } from './durable-write.ts';
import { withQboBackoff } from './qbo-backoff.ts';
import { parseBatchId, retagDepositLineBody, type QboPlan } from './write-payloads.ts';

function qboId(value: unknown, field: string): string {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  if (!/^\d{1,20}$/.test(text)) throw new Error(`${field} must be a QuickBooks id`);
  return text;
}

function descriptionOf(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new Error('description must be text.');
  const text = value.trim();
  if (!text) return null;
  if (text.length > 500) throw new Error('description must be 500 characters or fewer.');
  return text;
}

async function customerDisplayName(id: string, deps: QboWriteDeps): Promise<string> {
  const query = deps.qboQuery || ((sql: string) => writeRealmQuery(sql, deps));
  const json = await withQboBackoff(() => query(`select Id, DisplayName from Customer where Id = '${id}'`), { sleep: deps.sleep });
  const list = (json as { QueryResponse?: { Customer?: unknown } })?.QueryResponse?.Customer;
  const rows = Array.isArray(list) ? list : list ? [list] : [];
  const row = rows.find((item) => String((item as { Id?: unknown })?.Id ?? '') === id) as { DisplayName?: unknown } | undefined;
  const name = typeof row?.DisplayName === 'string' ? row.DisplayName.trim() : '';
  if (!name) throw new Error(`Customer ${id} was not found.`);
  return name;
}

export async function runDepositRetag(args: Record<string, unknown>, deps: QboWriteDeps = {}): Promise<Record<string, unknown>> {
  const confirm = args.confirm === true || (typeof args.confirm === 'string' && args.confirm.trim().toLowerCase() === 'true');
  const batchId = parseBatchId(args.batchId, confirm);
  const depositId = qboId(args.depositId, 'depositId');
  const lineId = qboId(args.lineId, 'lineId');
  const expectedOldCustomerId = qboId(args.expectedOldCustomerId, 'expectedOldCustomerId');
  const newCustomerId = qboId(args.newCustomerId, 'newCustomerId');
  const description = descriptionOf(args.description);
  let deposit: Record<string, unknown>;
  let newCustomerName: string;
  try {
    const loaded = await withQboBackoff(() => readWriteRealm(`/deposit/${depositId}`, deps), { sleep: deps.sleep });
    deposit = ((loaded as { Deposit?: Record<string, unknown> })?.Deposit || loaded) as Record<string, unknown>;
    const txnDate = typeof deposit.TxnDate === 'string' ? deposit.TxnDate : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(txnDate)) throw new Error(`Deposit ${depositId} has no TxnDate, so its cleared status cannot be read.`);
    const cleared = await readDepositClearedStatus(depositId, txnDate, deps);
    refuseReconciledDeposit(cleared, depositId);
    newCustomerName = await customerDisplayName(newCustomerId, deps);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, dryRun: !confirm, wrote: false, refused: true, batchId, error: message.endsWith('Nothing was posted.') ? message : `${message} Nothing was posted.` };
  }
  const change = { lineId, expectedOldCustomerId, newCustomerId, newCustomerName };
  let body: Record<string, unknown>;
  try {
    body = retagDepositLineBody(deposit, change);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, dryRun: !confirm, wrote: false, refused: true, batchId, error: message };
  }
  const changes = {
    depositId,
    lineId,
    expectedOldCustomerId,
    newCustomerId,
    newCustomerName,
    ...(description ? { description } : {}),
  };
  const plan: QboPlan = {
    tool: 'qbo_deposit_retag_line',
    entity: 'Deposit',
    action: 'update',
    path: '/deposit',
    body,
    read: { path: `/deposit/${depositId}`, apply: 'retagDepositLine' },
    changes,
    expectDepositRetag: { lineId, oldCustomerId: expectedOldCustomerId, newCustomerId },
    reason: description || `retag deposit ${depositId} line ${lineId} from ${expectedOldCustomerId} to ${newCustomerId}`,
  };
  return runQboPlan(plan, { ...args, confirm, ...(batchId ? { batchId } : {}) }, deps);
}
