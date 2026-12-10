/**
 * Replace one 4010 Sales line on a deposit with a ReceivePayment of the same
 * amount applied to an invoice, then link that payment on the deposit.
 * The deposit total does not change. Income stays on the invoice instead of
 * being recorded twice. Both writes share batchId so qbo_revert_batch can undo them:
 * it restores the deposit first, then deletes the payment.
 */
import { createHash } from 'node:crypto';
import { readDepositClearedStatus, refuseReconciledDeposit } from './deposit-cleared.ts';
import { auditRefusal, readWriteRealm, runQboPlan, writeRealmQuery, type QboWriteDeps } from './durable-write.ts';
import { withQboBackoff } from './qbo-backoff.ts';
import { describeQboWriteGate } from './write-gate.ts';
import { buildPayment, depositPaymentProblem, findDepositSalesLine, inspectUnappliedDepositLink, parseBatchId, type QboPlan } from './write-payloads.ts';

function slug(value: string): string {
  const raw = value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 50);
  return raw.length >= 8 ? raw : `${raw}00000000`.slice(0, 8);
}

function cents(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

export type RelinkKeyParts = {
  batchId: string | null;
  depositId: string;
  lineId: string | null;
  salesAccountId: string | null;
  invoiceId: string;
  customerId: string;
  amountCents: number;
  /** Set only when linking a payment that already exists. Omitted from the key otherwise, so create-path retries keep the same request id. */
  existingPaymentId?: string | null;
  /** Set for a fully unapplied payment. Omitted otherwise so earlier keys stay stable. */
  unappliedCents?: number | null;
  expectedOldCustomerId?: string | null;
};

/**
 * Intuit requestid for one relink step. Each relink on the same deposit must get
 * its own key, or Intuit replays the first relink's response. The key covers the
 * batch, deposit, line id, salesAccountId, invoice, customer and amount, and
 * nothing else. A caller requestId is not accepted, so it cannot bypass dedupe.
 *
 * RETRIES MUST PASS IDENTICAL ARGUMENTS. salesAccountId and lineId are part of the
 * key, so adding, dropping or changing either one on a retry gives a new key and
 * Intuit will not dedupe it. The unlinked-payment check in runRelinkDeposit is the
 * second guard against a double payment.
 */
export function relinkRequestId(step: 'relpay' | 'reldep', parts: RelinkKeyParts): string {
  const canonical = JSON.stringify([
    step,
    parts.batchId || '',
    parts.depositId,
    parts.lineId || '',
    parts.salesAccountId || '',
    parts.invoiceId,
    parts.customerId,
    parts.amountCents,
    ...(parts.existingPaymentId ? [parts.existingPaymentId] : []),
    ...(parts.unappliedCents != null ? [parts.unappliedCents] : []),
    ...(parts.expectedOldCustomerId ? [parts.expectedOldCustomerId] : []),
  ]);
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  const line = parts.lineId ? `L${parts.lineId}` : 'Lacct';
  const readable = slug(`${step}-${parts.depositId}-${line}`).slice(0, 33);
  return `${readable}-${hash}`;
}

type QboPaymentRow = {
  Id?: unknown;
  TotalAmt?: unknown;
  CustomerRef?: { value?: unknown };
  DepositToAccountRef?: { value?: unknown; name?: unknown };
  LinkedTxn?: Array<{ TxnId?: unknown; TxnType?: string }>;
  Line?: Array<{ Amount?: unknown; LinkedTxn?: Array<{ TxnId?: unknown; TxnType?: string }> }>;
};

/** SCWS Undeposited Funds is QuickBooks account 36. Override with QBO_UNDEPOSITED_FUNDS_ACCOUNT_ID. */
export const DEFAULT_UNDEPOSITED_FUNDS_ACCOUNT_ID = '36';

/**
 * Already deposited: linked on a Deposit, or received straight into a bank account
 * (DepositToAccountRef set to anything other than Undeposited Funds).
 */
function alreadyDeposited(payment: QboPaymentRow, undepositedFundsAccountId: string): boolean {
  const top = (payment.LinkedTxn || []).some((item) => item.TxnType === 'Deposit');
  const inLines = (payment.Line || []).some((line) => (line.LinkedTxn || []).some((item) => item.TxnType === 'Deposit'));
  if (top || inLines) return true;
  const ref = payment.DepositToAccountRef;
  const account = ref?.value == null ? '' : String(ref.value);
  if (!account) return false;
  if (account === undepositedFundsAccountId) return false;
  return true;
}

/**
 * Payments for this customer that apply this amount to this invoice and are not on
 * any deposit. One of these means an earlier relink attempt already created the
 * payment, and creating another would pay the invoice twice.
 */
export function unlinkedMatchingPayments(
  payments: QboPaymentRow[],
  want: { invoiceId: string; customerId: string; amountCents: number },
  undepositedFundsAccountId: string = DEFAULT_UNDEPOSITED_FUNDS_ACCOUNT_ID
): string[] {
  return payments
    .filter((payment) => String(payment.CustomerRef?.value ?? '') === want.customerId)
    .filter((payment) =>
      (payment.Line || []).some(
        (line) =>
          cents(line.Amount) === want.amountCents &&
          (line.LinkedTxn || []).some((item) => String(item.TxnId) === want.invoiceId && item.TxnType === 'Invoice')
      ) || (cents(payment.TotalAmt) === want.amountCents && (payment.Line || []).some((line) => (line.LinkedTxn || []).some((item) => String(item.TxnId) === want.invoiceId && item.TxnType === 'Invoice')))
    )
    .filter((payment) => !alreadyDeposited(payment, undepositedFundsAccountId))
    .map((payment) => String(payment.Id));
}

function linksPayment(line: Record<string, unknown>, paymentId: string): boolean {
  const linked = line.LinkedTxn as Array<{ TxnId?: string; TxnType?: string }> | undefined;
  return (linked || []).some((item) => String(item.TxnId) === paymentId && item.TxnType === 'Payment');
}

function lineSumCents(entity: { Line?: unknown }): number | null {
  if (!Array.isArray(entity.Line)) return null;
  return entity.Line.reduce((sum: number, line) => sum + Math.round(Number((line as { Amount?: unknown }).Amount) * 100), 0);
}

function depositLineCustomerId(line: Record<string, unknown>): string | null {
  const detail = line.DepositLineDetail as {
    Entity?: { value?: unknown; type?: unknown; Type?: unknown; EntityRef?: { value?: unknown } };
  } | undefined;
  const entity = detail?.Entity;
  if (!entity || typeof entity !== 'object') return null;
  const type = String(entity.type || entity.Type || 'CUSTOMER').toUpperCase();
  if (type !== 'CUSTOMER') return null;
  const value = entity.value ?? entity.EntityRef?.value;
  const id = value == null ? '' : String(value).trim();
  return id || null;
}

function customerAliasIds(value: unknown): string[] {
  if (value == null || value === '') return [];
  if (!Array.isArray(value)) throw new Error('customerAliasIds must be a list of QuickBooks customer ids.');
  return value.map((item, index) => {
    const id = String(item ?? '').trim();
    if (!/^\d{1,20}$/.test(id)) throw new Error(`customerAliasIds[${index}] must be a QuickBooks customer id.`);
    return id;
  });
}

function savedDepositProblems(
  deposit: Record<string, unknown>,
  saved: { SyncToken?: unknown; TotalAmt?: unknown; Line?: Array<Record<string, unknown>> },
  savedSyncToken: unknown,
  paymentId: string
): string[] {
  const problems: string[] = [];
  const priorSyncToken = Number(deposit.SyncToken);
  const savedToken = Number(saved.SyncToken ?? savedSyncToken);
  if (!Number.isFinite(savedToken) || !Number.isFinite(priorSyncToken) || savedToken <= priorSyncToken) {
    problems.push(`SyncToken ${String(saved.SyncToken ?? savedSyncToken)} did not go up from ${String(deposit.SyncToken)}`);
  }
  if (!Array.isArray(saved.Line) || !saved.Line.some((line) => linksPayment(line, paymentId))) {
    problems.push(`the saved deposit does not link payment ${paymentId}`);
  }
  const priorCents = lineSumCents(deposit);
  const savedCents = lineSumCents(saved);
  if (priorCents == null || savedCents == null || savedCents !== priorCents) {
    problems.push(`deposit total is ${savedCents == null ? 'missing' : savedCents / 100}, expected ${priorCents == null ? 'unknown' : priorCents / 100}`);
  }
  if (saved.TotalAmt != null && saved.TotalAmt !== '' && priorCents != null && Math.round(Number(saved.TotalAmt) * 100) !== priorCents) {
    problems.push(`saved TotalAmt ${String(saved.TotalAmt)} is not ${priorCents / 100}`);
  }
  return problems;
}

export async function runRelinkDeposit(args: Record<string, unknown>, deps: QboWriteDeps = {}): Promise<Record<string, unknown>> {
  if (args.requestId !== undefined && args.requestId !== null && String(args.requestId).trim() !== '') {
    throw new Error('qbo_relink_deposit does not take requestId. Its keys come from the batch, deposit, line, account, invoice, customer and amount, so a retry must pass identical arguments.');
  }
  const existingPaymentId = typeof args.existingPaymentId === 'string' ? args.existingPaymentId.trim() : '';
  if (existingPaymentId && !/^\d{1,20}$/.test(existingPaymentId)) throw new Error('existingPaymentId must be a QuickBooks id');
  const confirm = args.confirm === true || (typeof args.confirm === 'string' && args.confirm.trim().toLowerCase() === 'true');
  if (existingPaymentId) return linkExistingPayment(args, existingPaymentId, confirm, deps);
  const batchId = parseBatchId(args.batchId, confirm);
  const paymentPlan = {
    ...buildPayment({
      customerId: args.customerId,
      totalAmt: args.amount,
      txnDate: args.txnDate,
      paymentRefNum: args.paymentRefNum,
      privateNote: args.privateNote || (args.depositId ? `Replaces a sales line on deposit ${args.depositId}` : undefined),
      applications: [{ invoiceId: args.invoiceId, amount: args.amount }],
    }),
    tool: 'qbo_relink_deposit' as const,
  };
  const depositId = typeof args.depositId === 'string' ? args.depositId.trim() : '';
  if (!/^\d{1,20}$/.test(depositId)) throw new Error('depositId must be a QuickBooks id');
  const lineId = typeof args.lineId === 'string' && args.lineId.trim() ? args.lineId.trim() : null;
  const salesAccountId = typeof args.salesAccountId === 'string' && args.salesAccountId.trim() ? args.salesAccountId.trim() : null;
  const amount = Number(args.amount);
  const keyParts: RelinkKeyParts = {
    batchId,
    depositId,
    lineId,
    salesAccountId,
    invoiceId: String(args.invoiceId ?? '').trim(),
    customerId: String(args.customerId ?? '').trim(),
    amountCents: cents(args.amount),
  };
  const preview = {
    ok: true,
    dryRun: true,
    wrote: false,
    refused: false,
    tool: 'qbo_relink_deposit',
    batchId,
    payment: paymentPlan.body,
    deposit: {
      depositId,
      remove: { lineId, amount, salesAccountId },
      addPaymentAmount: amount,
      totalUnchanged: true,
    },
    requestIds: { payment: relinkRequestId('relpay', keyParts), deposit: relinkRequestId('reldep', keyParts) },
    note: 'The deposit total stays the same. The sales line comes off so the invoice is the only income, and the deposit links the new payment.',
  };
  if (!confirm) return preview;
  const gate = describeQboWriteGate(deps.env || process.env);
  if (!gate.enabled) {
    return { ...preview, ok: false, refused: true, error: gate.blockedReason };
  }
  const loaded = await withQboBackoff(() => readWriteRealm(`/deposit/${depositId}`, deps), { sleep: deps.sleep });
  const deposit = ((loaded as { Deposit?: Record<string, unknown> })?.Deposit || loaded) as Record<string, unknown>;
  findDepositSalesLine(deposit, { lineId, amount, salesAccountId });
  if (!/^\d{1,20}$/.test(keyParts.customerId)) throw new Error('customerId must be a QuickBooks id');
  const found = await withQboBackoff(
    () => writeRealmQuery(`select * from Payment where CustomerRef = '${keyParts.customerId}' maxresults 1000`, deps),
    { sleep: deps.sleep }
  );
  const existing = ((found as { QueryResponse?: { Payment?: QboPaymentRow[] } })?.QueryResponse?.Payment || []) as QboPaymentRow[];
  const undepositedFundsAccountId = String((deps.env || process.env).QBO_UNDEPOSITED_FUNDS_ACCOUNT_ID || DEFAULT_UNDEPOSITED_FUNDS_ACCOUNT_ID).trim();
  const duplicates = unlinkedMatchingPayments(existing, keyParts, undepositedFundsAccountId);
  if (duplicates.length) {
    const message =
      `Refusing to create a payment: invoice ${keyParts.invoiceId} already has payment ${duplicates.join(', ')} for ${args.amount} from customer ${keyParts.customerId} that is not on any deposit. ` +
      'An earlier relink attempt probably created it. Link that payment on the deposit or delete it before relinking. Nothing was posted.';
    // Leave a trace in qbo_write_audit: status refused is not a write, so revert ignores it.
    const audited = await auditRefusal(
      {
        tool: 'qbo_relink_deposit',
        entity: 'Payment',
        requestId: relinkRequestId('relpay', keyParts),
        batchId,
        error: message,
        payload: { payment: paymentPlan.body, deposit: preview.deposit, existingPaymentIds: duplicates },
        reason: `relink deposit ${depositId} line ${lineId ?? 'by account'} refused: unlinked payment exists`,
      },
      deps
    );
    throw new Error(audited.ok ? message : `${message} (The refusal could not be written to the audit log: ${audited.error})`);
  }
  const paymentResult = await runQboPlan(paymentPlan, {
    confirm: true,
    batchId,
    requestId: relinkRequestId('relpay', keyParts),
  }, deps);
  if (!paymentResult.wrote || !paymentResult.ids.id) {
    return {
      ...preview,
      ok: false,
      dryRun: false,
      wrote: false,
      outcomeUnknown: paymentResult.outcomeUnknown || undefined,
      error: paymentResult.outcomeUnknown
        ? `${paymentResult.error} The deposit was not changed. Do not retry under a new key.`
        : paymentResult.error || 'Payment was not created. The deposit was not changed.',
      paymentResult,
    };
  }
  // Replay check: Intuit returns the cached response when a requestid repeats, so the
  // returned payment must be the one requested before the deposit is touched.
  const created = (paymentResult.qbo || {}) as {
    TotalAmt?: unknown;
    CustomerRef?: { value?: unknown };
    Line?: Array<{ LinkedTxn?: Array<{ TxnId?: unknown; TxnType?: string }> }>;
  };
  const createdProblems: string[] = [];
  if (cents(created.TotalAmt) !== keyParts.amountCents) createdProblems.push(`amount ${String(created.TotalAmt)} instead of ${args.amount}`);
  if (String(created.CustomerRef?.value ?? '') !== keyParts.customerId) createdProblems.push(`customer ${String(created.CustomerRef?.value ?? 'missing')} instead of ${keyParts.customerId}`);
  if (!Array.isArray(created.Line) || created.Line.length === 0) {
    createdProblems.push('the response has no Line list, so the invoice it applies to cannot be checked');
  } else {
    const appliesInvoice = created.Line.some((line) => (line.LinkedTxn || []).some((item) => String(item.TxnId) === keyParts.invoiceId && item.TxnType === 'Invoice'));
    if (!appliesInvoice) createdProblems.push(`it is not applied to invoice ${keyParts.invoiceId}`);
  }
  if (createdProblems.length) {
    throw new Error(
      `QuickBooks returned payment ${paymentResult.ids.id}, but it does not match the request (${createdProblems.join('; ')}). ` +
        'This looks like a replayed response. The deposit was not changed. Check that payment before reverting this batch.'
    );
  }
  const update: QboPlan = {
    tool: 'qbo_relink_deposit',
    entity: 'Deposit',
    action: 'update',
    path: '/deposit',
    body: { Id: depositId },
    read: { path: `/deposit/${depositId}`, apply: 'relinkSalesLine' },
    changes: { lineId, amount, salesAccountId, paymentId: paymentResult.ids.id },
    reason: `relink deposit ${depositId}`,
  };
  const depositResult = await runQboPlan(update, {
    confirm: true,
    batchId,
    requestId: relinkRequestId('reldep', keyParts),
  }, deps);
  const wrote = Boolean(depositResult.wrote);
  if (wrote) {
    // The deposit must really have changed: a replayed response carries an old SyncToken
    // and does not link the new payment. The line sum, and TotalAmt when QuickBooks sent it, stay the same.
    const saved = (depositResult.qbo || {}) as { SyncToken?: unknown; TotalAmt?: unknown; Line?: Array<Record<string, unknown>> };
    const problems = savedDepositProblems(deposit, saved, depositResult.ids.syncToken, String(paymentResult.ids.id));
    if (problems.length) {
      throw new Error(
        `Deposit ${depositId} was not confirmed as updated (${problems.join('; ')}). ` +
          `Payment ${paymentResult.ids.id} may be sitting in Undeposited Funds. Read the deposit back before any retry or revert.`
      );
    }
  }
  return {
    ...preview,
    ok: wrote,
    dryRun: false,
    wrote,
    paymentId: paymentResult.ids.id,
    depositId: depositResult.ids.id || depositId,
    outcomeUnknown: depositResult.outcomeUnknown || undefined,
    error: wrote ? undefined : depositResult.outcomeUnknown
      ? `${depositResult.error} Payment ${paymentResult.ids.id} was created; read deposit ${depositId} back before any retry or revert.`
      : depositResult.error || 'Deposit was not updated. Revert this batch to delete the payment.',
  };
}

/**
 * Swap the account line for a payment that already exists. Nothing is created,
 * so a later revert restores the deposit and does not delete that payment.
 */
function textHasToken(text: string, token: string): boolean {
  const value = token.trim();
  if (!value) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^0-9A-Za-z])${escaped}(?:[^0-9A-Za-z]|$)`).test(text);
}

async function paymentInvoiceDocNumbers(
  payment: { Line?: Array<{ LinkedTxn?: Array<{ TxnId?: unknown; TxnType?: string }> }> },
  deps: QboWriteDeps
): Promise<string[]> {
  const ids = new Set<string>();
  for (const line of payment.Line || []) {
    for (const link of line.LinkedTxn || []) {
      if (link.TxnType === 'Invoice' && link.TxnId != null && String(link.TxnId).trim()) ids.add(String(link.TxnId).trim());
    }
  }
  const docs: string[] = [];
  for (const id of ids) {
    const json = await withQboBackoff(() => readWriteRealm(`/invoice/${id}`, deps), { sleep: deps.sleep });
    const invoice = ((json as { Invoice?: { DocNumber?: unknown } }).Invoice || json) as { DocNumber?: unknown };
    const doc = invoice.DocNumber == null ? '' : String(invoice.DocNumber).trim();
    if (doc) docs.push(doc);
  }
  return docs;
}

async function linkExistingPayment(
  args: Record<string, unknown>,
  existingPaymentId: string,
  confirm: boolean,
  deps: QboWriteDeps
): Promise<Record<string, unknown>> {
  const batchId = parseBatchId(args.batchId, confirm);
  const depositId = typeof args.depositId === 'string' ? args.depositId.trim() : '';
  if (!/^\d{1,20}$/.test(depositId)) throw new Error('depositId must be a QuickBooks id');
  const lineId = typeof args.lineId === 'string' && args.lineId.trim() ? args.lineId.trim() : null;
  const salesAccountId = typeof args.salesAccountId === 'string' && args.salesAccountId.trim() ? args.salesAccountId.trim() : null;
  if (!salesAccountId) throw new Error('salesAccountId is required when linking an existing payment.');
  const amount = Number(args.amount);
  const aliases = customerAliasIds(args.customerAliasIds);
  const keyParts: RelinkKeyParts = {
    batchId,
    depositId,
    lineId,
    salesAccountId,
    invoiceId: '',
    customerId: '',
    amountCents: cents(args.amount),
    existingPaymentId,
  };
  const loaded = await withQboBackoff(() => readWriteRealm(`/deposit/${depositId}`, deps), { sleep: deps.sleep });
  const deposit = ((loaded as { Deposit?: Record<string, unknown> })?.Deposit || loaded) as Record<string, unknown>;
  const line = findDepositSalesLine(deposit, { lineId, amount, salesAccountId });
  const lineCustomer = depositLineCustomerId(line);
  const lineDescription = typeof line.Description === 'string' ? line.Description : '';
  if (!lineCustomer) {
    throw new Error(`Deposit ${depositId} line ${String(line.Id ?? lineId ?? '')} has no customer. Nothing was posted.`);
  }
  const paymentJson = await withQboBackoff(() => readWriteRealm(`/payment/${existingPaymentId}`, deps), { sleep: deps.sleep });
  const payment = ((paymentJson as { Payment?: Record<string, unknown> })?.Payment || paymentJson) as {
    Id?: unknown;
    TotalAmt?: unknown;
    UnappliedAmt?: unknown;
    PaymentRefNum?: unknown;
    CustomerRef?: { value?: unknown };
    DepositToAccountRef?: { value?: unknown; name?: unknown };
    LinkedTxn?: Array<{ TxnType?: string }>;
    Line?: Array<{ LinkedTxn?: Array<{ TxnId?: unknown; TxnType?: string }> }>;
  };
  const payCustomer = String(payment?.CustomerRef?.value ?? '');
  const totalCents = Math.round(Number(payment.TotalAmt) * 100);
  const unappliedCents = Number.isFinite(Number(payment.UnappliedAmt)) ? Math.round(Number(payment.UnappliedAmt) * 100) : null;
  const fullyUnapplied = totalCents > 0 && unappliedCents === totalCents;
  const expectedOldCustomerId = args.expectedOldCustomerId === undefined || args.expectedOldCustomerId === null || args.expectedOldCustomerId === ''
    ? null
    : String(args.expectedOldCustomerId).trim();
  if (expectedOldCustomerId && !/^\d{1,20}$/.test(expectedOldCustomerId)) throw new Error('expectedOldCustomerId must be a QuickBooks id');
  const invoiceDocNumbers = fullyUnapplied ? [] : await paymentInvoiceDocNumbers(payment, deps);
  const invoiceDocNumber = invoiceDocNumbers.join(', ');
  const paymentRefNum = payment.PaymentRefNum == null ? '' : String(payment.PaymentRefNum).trim();
  const preview = {
    ok: true,
    dryRun: true,
    wrote: false,
    refused: false,
    tool: 'qbo_relink_deposit',
    batchId,
    payment: null,
    existingPaymentId,
    createdPayment: false,
    lineCustomer,
    paymentCustomer: payCustomer,
    invoiceDocNumber,
    lineDescription,
    deposit: {
      depositId,
      remove: { lineId, amount, salesAccountId },
      addPaymentAmount: amount,
      totalUnchanged: true,
    },
    requestIds: { deposit: relinkRequestId('reldep', keyParts) },
    note: 'The deposit total stays the same. The account line is replaced with the existing payment. No payment is created.',
  };
  const undepositedFundsAccountId = String((deps.env || process.env).QBO_UNDEPOSITED_FUNDS_ACCOUNT_ID || DEFAULT_UNDEPOSITED_FUNDS_ACCOUNT_ID).trim();
  const lineAccount = String((line.DepositLineDetail as { AccountRef?: { value?: unknown } } | undefined)?.AccountRef?.value ?? '');
  const lineLinked = Array.isArray(line.LinkedTxn) ? line.LinkedTxn as unknown[] : [];
  if (fullyUnapplied) {
    if (lineLinked.length) throw new Error(`Deposit ${depositId} line ${String(line.Id ?? '')} is linked to a payment. Nothing was posted.`);
    if (lineAccount !== '25') throw new Error(`Deposit ${depositId} line ${String(line.Id ?? '')} account is ${lineAccount || 'none'}, not 25 (4010 Sales). Nothing was posted.`);
    if (Math.round(amount * 100) !== totalCents) {
      throw new Error(`Payment ${existingPaymentId} amount ${totalCents / 100} is not deposit line ${String(line.Id ?? '')} amount ${amount}. Nothing was posted.`);
    }
    if (payCustomer !== lineCustomer) {
      if (!expectedOldCustomerId) {
        throw new Error(`Payment ${existingPaymentId} customer ${payCustomer} is not deposit line ${String(line.Id ?? '')} customer ${lineCustomer}. Pass expectedOldCustomerId. Nothing was posted.`);
      }
      if (expectedOldCustomerId !== lineCustomer) {
        throw new Error(`expectedOldCustomerId ${expectedOldCustomerId} is not deposit line ${String(line.Id ?? '')} customer ${lineCustomer}. Nothing was posted.`);
      }
    } else if (expectedOldCustomerId && expectedOldCustomerId !== lineCustomer) {
      throw new Error(`expectedOldCustomerId ${expectedOldCustomerId} is not deposit line ${String(line.Id ?? '')} customer ${lineCustomer}. Nothing was posted.`);
    }
    const txnDate = typeof deposit.TxnDate === 'string' ? deposit.TxnDate : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(txnDate)) throw new Error(`Deposit ${depositId} has no TxnDate, so its cleared status cannot be read. Nothing was posted.`);
    refuseReconciledDeposit(await readDepositClearedStatus(depositId, txnDate, deps), depositId);
    keyParts.unappliedCents = totalCents;
    keyParts.expectedOldCustomerId = expectedOldCustomerId;
  }
  const problem = depositPaymentProblem(payment, amount, undepositedFundsAccountId, fullyUnapplied ? totalCents / 100 : null);
  if (problem) throw new Error(`${problem} Nothing was posted.`);
  if (!fullyUnapplied) {
    const aliasUsed = payCustomer !== lineCustomer;
    if (aliasUsed && !aliases.includes(payCustomer)) {
      throw new Error(
        `Payment ${existingPaymentId} customer ${payCustomer || 'none'} is not deposit line ${String(line.Id ?? '')} customer ${lineCustomer}. ` +
          'Pass customerAliasIds when that customer is the same person. Nothing was posted.'
      );
    }
    if (aliasUsed) {
      const tokens = [...invoiceDocNumbers, paymentRefNum].filter(Boolean);
      const matched = tokens.some((token) => textHasToken(lineDescription, token));
      if (!matched) {
        throw new Error(
          `Payment ${existingPaymentId} customer ${payCustomer} is an alias of line customer ${lineCustomer}, ` +
            `but neither invoice DocNumber ${invoiceDocNumber || 'none'} nor PaymentRefNum ${paymentRefNum || 'none'} ` +
            `appears on the line "${lineDescription || '(no description)'}". Nothing was posted.`
        );
      }
    }
  }
  const linkChanges = {
    lineId,
    amount,
    salesAccountId,
    paymentId: existingPaymentId,
    ...(fullyUnapplied ? {
      unappliedAmount: totalCents / 100,
      paymentCustomerId: payCustomer,
      lineCustomerId: lineCustomer,
      ...(expectedOldCustomerId ? { expectedOldCustomerId } : {}),
    } : {}),
  };
  preview.changes = linkChanges;
  preview.requestIds = { deposit: relinkRequestId('reldep', keyParts) };
  if (!confirm) return preview;
  const gate = describeQboWriteGate(deps.env || process.env);
  if (!gate.enabled) return { ...preview, ok: false, refused: true, error: gate.blockedReason };
  const update: QboPlan = {
    tool: 'qbo_relink_deposit',
    entity: 'Deposit',
    action: 'update',
    path: '/deposit',
    body: { Id: depositId },
    read: { path: `/deposit/${depositId}`, apply: 'relinkSalesLine' },
    changes: linkChanges,
    reason: `relink deposit ${depositId} to payment ${existingPaymentId}`,
  };
  const depositResult = await runQboPlan(update, {
    confirm: true,
    batchId,
    requestId: relinkRequestId('reldep', keyParts),
  }, deps);
  const wrote = Boolean(depositResult.wrote);
  if (wrote) {
    const saved = (depositResult.qbo || {}) as { SyncToken?: unknown; TotalAmt?: unknown; Line?: Array<Record<string, unknown>> };
    const problems = savedDepositProblems(deposit, saved, depositResult.ids.syncToken, existingPaymentId);
    if (fullyUnapplied && line.Id != null) {
      const checked = inspectUnappliedDepositLink(deposit, saved, { lineId: String(line.Id), paymentId: existingPaymentId, amountCents: totalCents });
      if (!checked.ok) problems.push(...checked.reasons);
    }
    if (problems.length) {
      throw new Error(
        `Deposit ${depositId} was not confirmed as updated (${problems.join('; ')}). ` +
          `Payment ${existingPaymentId} was not created by this call. Read the deposit back before any retry or revert.`
      );
    }
  }
  return {
    ...preview,
    ok: wrote,
    dryRun: false,
    wrote,
    paymentId: existingPaymentId,
    depositId: depositResult.ids.id || depositId,
    outcomeUnknown: depositResult.outcomeUnknown || undefined,
    error: wrote ? undefined : depositResult.error || `Deposit was not updated. Payment ${existingPaymentId} was not changed.`,
  };
}
