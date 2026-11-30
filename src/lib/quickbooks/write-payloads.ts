/**
 * Pure QuickBooks write payloads. No network. Preview returns these bodies.
 */
import { createHash } from 'node:crypto';

export const QBO_WRITE_TOOLS = [
  'qbo_journal_entry',
  'qbo_deposit',
  'qbo_payment',
  'qbo_invoice',
  'qbo_categorize_purchase',
  'qbo_bill',
  'qbo_bill_payment',
  'qbo_attach_note',
  'qbo_closing_date',
  'qbo_void',
  'qbo_item_tax_category',
  'qbo_import_jobber_invoices',
  'qbo_relink_deposit',
  'qbo_deposit_retag_line',
  'qbo_revert_batch',
] as const;

export type QboWriteTool = (typeof QBO_WRITE_TOOLS)[number];

const PRIVATE_NOTE_ENTITIES = [
  'Invoice',
  'Payment',
  'JournalEntry',
  'Purchase',
  'Bill',
  'BillPayment',
  'Deposit',
  'CreditMemo',
  'SalesReceipt',
] as const;

const ATTACHABLE_ENTITIES = [...PRIVATE_NOTE_ENTITIES, 'Customer', 'Vendor'] as const;

/**
 * QuickBooks rejects a sparse update that omits these, with
 * "Required parameter <field> is missing", even when the only change is PrivateNote.
 * Confirm copies them from the live transaction. Lines, amounts, and every other field stay put.
 * Invoice is handled separately so the tax hold is resent and CustomerRef is not.
 */
const SPARSE_NOTE_REQUIRED_FIELDS: Record<string, readonly string[]> = {
  Bill: ['VendorRef'],
  Purchase: ['PaymentType', 'AccountRef'],
  BillPayment: ['VendorRef', 'PayType', 'CheckPayment', 'CreditCardPayment'],
  Deposit: ['DepositToAccountRef'],
  Payment: ['CustomerRef'],
  CreditMemo: ['CustomerRef'],
  SalesReceipt: ['CustomerRef'],
};

const ENTITY_PATH: Record<string, string> = {
  Invoice: 'invoice',
  Payment: 'payment',
  JournalEntry: 'journalentry',
  Purchase: 'purchase',
  Bill: 'bill',
  BillPayment: 'billpayment',
  Deposit: 'deposit',
  CreditMemo: 'creditmemo',
  SalesReceipt: 'salesreceipt',
  Customer: 'customer',
  Vendor: 'vendor',
};

export type QboReadApply = 'syncToken' | 'purchaseAccounts' | 'closeDate' | 'privateNote' | 'customerMemo' | 'void' | 'linkPayment' | 'relinkSalesLine' | 'appendPrivateNote' | 'itemTaxCategory' | 'retaxLines' | 'setLineTax' | 'invoiceLines' | 'restoreTaxCode' | 'retagDepositLine';

export type QboPlan = {
  tool: QboWriteTool;
  entity: string;
  action: 'create' | 'update' | 'void' | 'attach' | 'close' | 'delete';
  path: string;
  operation?: 'update' | 'void' | 'delete';
  /** Exact POST body when no read is required. Null when confirm must GET first. */
  body: Record<string, unknown> | null;
  read?: { path: string; apply: QboReadApply };
  changes?: unknown;
  reason?: string;
  /** Invoice writes: the TxnTaxCodeRef that must still be on the saved invoice. A different saved code is flagged as taxCodeChanged. */
  expectTaxCode?: string;
  /** With expectTaxCode: the NetAmountTaxable every saved TaxLine must carry. 'body' sums the posted TAX lines. */
  expectNetAmountTaxable?: number | 'body';
  /** With expectTaxCode: the saved TaxRateRef list must be exactly these ids. */
  expectTaxRateIds?: string[];
  /**
   * CDTFA ship-address update: the saved invoice must have this code, this rate
   * set and no others, this TotalTax, no AST_TAX_OVERRIDE, and the same lines.
   */
  /** totalTax null checks the code and rate list only. */
  expectSavedTax?: { taxCodeId: string; rateIds: string[]; totalTax: number | null };
  /**
   * setLineTaxCodes update: header code stays, no AST_TAX_OVERRIDE, line amounts and
   * items stay, the named lines have these tax codes, and TotalTax matches (0 allowed).
   */
  expectLineTax?: { totalTax: number; lines: LineTaxCodeChange[] };
  /** Line update, or a TxnDate-only update: saved TotalTax and TotalAmt must match. totalTax may be 0. */
  expectInvoiceTotals?: {
    totalTax: number;
    totalAmt: number;
    /** Lines whose item was changed. The saved item must match, and the old income account must not remain. */
    itemChanges?: { lineId: string; itemId: string; previousAccountId: string | null }[];
    /** TxnDate-only update: TotalAmt and TotalTax must not change, LinkedTxn must stay as read, and the saved TxnDate must be this date. */
    keepLinkedTxn?: boolean;
    txnDate?: string;
  };
  /** Deposit creates: entity references that must still be on the saved lines. */
  expectDepositEntities?: { value: string; type: string }[];
  /** Payment lines whose live UnappliedAmt must equal this amount to the cent, keyed by payment id. Omitted payments must be fully applied. */
  expectDepositUnapplied?: Record<string, number>;
  /** After a deposit line retag, only that line's Entity may differ from the deposit that was read. */
  expectDepositRetag?: { lineId: string; oldCustomerId: string; newCustomerId: string };
};

export type LineTaxCodeChange = { lineId: string; taxCode: 'TAX' | 'NON' };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^\d{1,20}$/;

export function isQboWriteTool(name: string): name is QboWriteTool {
  return (QBO_WRITE_TOOLS as readonly string[]).includes(name);
}

export function confirmRequested(args: Record<string, unknown>): boolean {
  if (args.confirm === true && args.dryRun === true) {
    throw new Error('Pass confirm:true to post, or omit confirm to preview. Do not set both confirm and dryRun.');
  }
  if (args.confirm === true) return true;
  if (typeof args.confirm === 'string' && args.confirm.trim().toLowerCase() === 'true') {
    if (args.dryRun === true) throw new Error('Pass confirm:true to post, or omit confirm to preview. Do not set both confirm and dryRun.');
    return true;
  }
  return false;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
    .join(',')}}`;
}

export function parseBatchId(value: unknown, required = false): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error('batchId is required so the batch can be reverted.');
    return null;
  }
  const id = String(value).trim();
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(id)) {
    throw new Error('batchId must be 1–80 characters of letters, numbers, "_", ".", ":", or "-".');
  }
  return id;
}

export function explicitRequestId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  if (!id) return undefined;
  if (!/^[A-Za-z0-9_-]{8,50}$/.test(id)) {
    throw new Error('requestId must be 8–50 characters of letters, numbers, "_" or "-".');
  }
  return id;
}

/** Stable Intuit requestid. Same tool + payload retries hit the same key. */
export function resolveRequestId(tool: string, payload: unknown, given?: string): string {
  const explicit = explicitRequestId(given);
  if (explicit) return explicit;
  return createHash('sha256').update(`${tool}\n${canonicalJson(payload)}`).digest('hex').slice(0, 32);
}

function money(value: unknown, field: string): number {
  return roundedMoney(value, field, false);
}

/** expectedTotalTax on a line-tax update. Zero is a real total, not a missing value. */
function moneyAllowZero(value: unknown, field: string): number {
  if (value === undefined || value === null || value === '') throw new Error(`${field} is required.`);
  const n = typeof value === 'number' ? value : typeof value === 'string' && String(value).trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${field} must be a number`);
  const cents = Math.round(n * 100);
  if (Math.abs(n * 100 - cents) > 1e-6) throw new Error(`${field} must have at most 2 decimal places`);
  if (cents < 0) throw new Error(`${field} must be 0 or greater`);
  return cents / 100;
}

/** Deposit fee lines are negative. Zero is refused. Payment lines stay positive. */
function signedMoney(value: unknown, field: string): number {
  return roundedMoney(value, field, true);
}

function roundedMoney(value: unknown, field: string, allowNegative: boolean): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${field} must be a number`);
  const cents = Math.round(n * 100);
  if (Math.abs(n * 100 - cents) > 1e-6) throw new Error(`${field} must have at most 2 decimal places`);
  if (cents === 0 || (!allowNegative && cents < 0)) throw new Error(`${field} must be greater than 0`);
  return cents / 100;
}

function cents(value: number): number {
  return Math.round(value * 100);
}

function qboId(value: unknown, field: string): string {
  const s = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  if (!ID_RE.test(s)) throw new Error(`${field} must be a QuickBooks id`);
  return s;
}

function dateField(value: unknown, field: string, required: boolean): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`${field} is required (YYYY-MM-DD)`);
    return undefined;
  }
  const s = String(value).trim();
  if (!DATE_RE.test(s)) throw new Error(`${field} must be YYYY-MM-DD`);
  return s;
}

/** YYYY-MM-DD that is a real day. 2026-13-01 and 2026-02-30 are refused. */
function assertCalendarDate(value: string, field: string): void {
  if (!DATE_RE.test(value)) throw new Error(`${field} must be YYYY-MM-DD`);
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`${field} ${value} is not a real calendar date.`);
  }
}

export const QBO_PRIVATE_NOTE_MAX = 4000;

function note(value: unknown, field: string, max = QBO_PRIVATE_NOTE_MAX): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const s = value.trim();
  if (!s) return undefined;
  if (s.length > max) throw new Error(`${field} is longer than ${max} characters`);
  return s;
}

export function batchNoteTag(batchId: string): string {
  return `[batch:${batchId}]`;
}

/**
 * Append ` [batch:<id>]` unless that tag is already in the note.
 * A second call with the same id does not add another tag.
 */
export function privateNoteWithBatch(value: string | null | undefined, batchId: string | null | undefined): string | undefined {
  const id = batchId?.trim();
  const base = (value || '').trim();
  if (!id) return base || undefined;
  const tag = batchNoteTag(id);
  if (base.includes(tag)) return base;
  const suffix = ` ${tag}`;
  if (!base) return tag;
  if (base.length + suffix.length <= QBO_PRIVATE_NOTE_MAX) return base + suffix;
  const keep = QBO_PRIVATE_NOTE_MAX - suffix.length;
  if (keep <= 0) return tag.slice(0, QBO_PRIVATE_NOTE_MAX);
  return `${base.slice(0, keep).trimEnd()}${suffix}`;
}

/** Keep the note already on the invoice, append new text once, then the batch tag once. */
export function appendPrivateNote(existing: string | null | undefined, addition: string | null | undefined, batchId: string | null | undefined): string | undefined {
  const current = (existing || '').trim();
  const extra = (addition || '').trim();
  const combined = extra && !current.includes(extra) ? (current ? `${current}\n${extra}` : extra) : current;
  return privateNoteWithBatch(combined, batchId);
}

function requiredNote(value: unknown, field: string): string {
  const s = note(value, field);
  if (!s) throw new Error(`${field} is required`);
  return s;
}

function docNumber(value: unknown): string | undefined {
  const s = note(value, 'docNumber', 21);
  return s;
}

function rows(value: unknown, field: string): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${field} must be a non-empty array`);
  if (value.length > 50) throw new Error(`${field} is limited to 50 lines`);
  return value.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`${field}[${index}] must be an object`);
    return row as Record<string, unknown>;
  });
}

function optString(row: Record<string, unknown>, key: string): string | undefined {
  const value = row[key];
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  return s || undefined;
}

function accountRef(id: string): { value: string } {
  return { value: id };
}

function entityRef(row: Record<string, unknown>, index: number, field: string): Record<string, unknown> | undefined {
  const entityId = row.entityId;
  const entityType = optString(row, 'entityType');
  if (entityId === undefined && !entityType) return undefined;
  if (!entityType || entityId === undefined) throw new Error(`${field}[${index}] entityType and entityId must be set together`);
  return { Type: entityType, EntityRef: { value: qboId(entityId, `${field}[${index}].entityId`) } };
}

/** DepositLineDetail.Entity is {value, name, type}, matching deposit 38538. Not the journal-entry {Type, EntityRef} shape. */
export function depositEntity(
  entityId: unknown,
  entityType: unknown,
  field: string,
  entityName?: unknown,
): { value: string; name: string; type: 'CUSTOMER' | 'VENDOR' } {
  const type = String(entityType ?? '').trim().toUpperCase();
  if (type !== 'CUSTOMER' && type !== 'VENDOR') {
    throw new Error(`${field} entityType must be CUSTOMER or VENDOR. Pass it, or omit it so the deposit tool can look the id up.`);
  }
  const name = typeof entityName === 'string' ? entityName.trim() : '';
  if (!name) throw new Error(`${field} needs the customer or vendor name so Entity is {value, name, type}.`);
  return { value: qboId(entityId, field), name, type };
}

export function buildJournalEntry(args: Record<string, unknown>): QboPlan {
  const lineRows = rows(args.lines, 'lines');
  let debit = 0;
  let credit = 0;
  const line = lineRows.map((row, index) => {
    const postingType = optString(row, 'postingType');
    if (postingType !== 'Debit' && postingType !== 'Credit') {
      throw new Error(`lines[${index}].postingType must be Debit or Credit`);
    }
    const amount = money(row.amount, `lines[${index}].amount`);
    if (postingType === 'Debit') debit += cents(amount);
    else credit += cents(amount);
    const detail: Record<string, unknown> = {
      PostingType: postingType,
      AccountRef: accountRef(qboId(row.accountId, `lines[${index}].accountId`)),
    };
    const entity = entityRef(row, index, 'lines');
    if (entity) detail.Entity = entity;
    const description = note(row.description, `lines[${index}].description`);
    return {
      ...(description ? { Description: description } : {}),
      Amount: amount,
      DetailType: 'JournalEntryLineDetail',
      JournalEntryLineDetail: detail,
    };
  });
  if (debit !== credit) throw new Error('Journal entry lines must balance (debits equal credits).');
  if (debit === 0 || credit === 0) throw new Error('Journal entry needs at least one debit and one credit.');
  const id = args.id === undefined || args.id === null || args.id === '' ? undefined : qboId(args.id, 'id');
  const syncToken = optString(args, 'syncToken');
  const body: Record<string, unknown> = {
    ...(id ? { Id: id, sparse: false } : {}),
    ...(id && syncToken ? { SyncToken: syncToken } : {}),
    Line: line,
  };
  const txnDate = dateField(args.txnDate, 'txnDate', false);
  const privateNote = note(args.privateNote, 'privateNote');
  const number = docNumber(args.docNumber);
  if (txnDate) body.TxnDate = txnDate;
  if (privateNote) body.PrivateNote = privateNote;
  if (number) body.DocNumber = number;
  const plan: QboPlan = { tool: 'qbo_journal_entry', entity: 'JournalEntry', action: id ? 'update' : 'create', path: '/journalentry', body };
  if (id && !syncToken) plan.read = { path: `/journalentry/${id}`, apply: 'syncToken' };
  return plan;
}

export function buildDeposit(args: Record<string, unknown>): QboPlan {
  const depositToAccountId = qboId(args.depositToAccountId, 'depositToAccountId');
  const lineRows = rows(args.lines, 'lines');
  const line = lineRows.map((row, index) => {
    const paymentId = row.paymentId === undefined || row.paymentId === '' ? undefined : qboId(row.paymentId, `lines[${index}].paymentId`);
    const amount = paymentId ? money(row.amount, `lines[${index}].amount`) : signedMoney(row.amount, `lines[${index}].amount`);
    if (paymentId && row.accountId !== undefined && row.accountId !== '') {
      throw new Error(`lines[${index}] sets both paymentId and accountId. Use one.`);
    }
    allowUnappliedAmount(row.allowUnapplied, `lines[${index}].allowUnapplied`, paymentId ? amount : null);
    if (paymentId) {
      return {
        Amount: amount,
        LinkedTxn: [{ TxnId: paymentId, TxnLineId: '0', TxnType: 'Payment' }],
      };
    }
    const accountId = qboId(row.accountId, `lines[${index}].accountId`);
    const detail: Record<string, unknown> = { AccountRef: accountRef(accountId) };
    if (row.entityId !== undefined || optString(row, 'entityType') || optString(row, 'entityName')) {
      detail.Entity = depositEntity(row.entityId, row.entityType, `lines[${index}].entityId`, row.entityName);
    }
    const description = note(row.description, `lines[${index}].description`);
    return {
      Amount: amount,
      DetailType: 'DepositLineDetail',
      DepositLineDetail: detail,
      ...(description ? { Description: description } : {}),
    };
  });
  const body: Record<string, unknown> = {
    DepositToAccountRef: accountRef(depositToAccountId),
    Line: line,
  };
  const txnDate = dateField(args.txnDate, 'txnDate', false);
  const privateNote = note(args.privateNote, 'privateNote');
  if (txnDate) body.TxnDate = txnDate;
  if (privateNote) body.PrivateNote = privateNote;
  const paymentIds = line.flatMap((row) => {
    const linked = (row as { LinkedTxn?: Array<{ TxnId?: string; TxnType?: string }> }).LinkedTxn || [];
    return linked.filter((item) => item.TxnType === 'Payment' && item.TxnId).map((item) => String(item.TxnId));
  });
  const duplicatePayment = paymentIds.find((id, index) => paymentIds.indexOf(id) !== index);
  if (duplicatePayment) throw new Error(`Payment ${duplicatePayment} is on more than one deposit line.`);
  const expectDepositUnapplied: Record<string, number> = {};
  lineRows.forEach((row, index) => {
    const paymentId = row.paymentId === undefined || row.paymentId === '' ? '' : String(row.paymentId).trim();
    if (!paymentId) return;
    const amount = money(row.amount, `lines[${index}].amount`);
    const allowed = allowUnappliedAmount(row.allowUnapplied, `lines[${index}].allowUnapplied`, amount);
    if (allowed != null) expectDepositUnapplied[paymentId] = allowed;
  });
  const expectDepositEntities = line.flatMap((row) => {
    const entity = (row as { DepositLineDetail?: { Entity?: { value?: string; name?: string; type?: string } } }).DepositLineDetail?.Entity;
    return entity?.value ? [{ value: String(entity.value), name: String(entity.name || ''), type: String(entity.type || '') }] : [];
  });
  return {
    tool: 'qbo_deposit',
    entity: 'Deposit',
    action: 'create',
    path: '/deposit',
    body,
    ...(expectDepositEntities.length ? { expectDepositEntities } : {}),
    ...(Object.keys(expectDepositUnapplied).length ? { expectDepositUnapplied, changes: { expectDepositUnapplied } } : {}),
  };
}

/** Payment-line allowUnapplied. Null when omitted. Strict 2-decimal money, greater than 0 and less than the line amount. */
function allowUnappliedAmount(value: unknown, field: string, lineAmount: number | null): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (lineAmount == null) throw new Error(`${field} is only for a payment line.`);
  if (typeof value === 'boolean' || Array.isArray(value) || typeof value === 'object') {
    throw new Error(`${field} must be a money amount.`);
  }
  if (typeof value === 'string' && !/^\d+(\.\d{1,2})?$/.test(value.trim())) {
    throw new Error(`${field} must be a money amount.`);
  }
  if (typeof value !== 'number' && typeof value !== 'string') throw new Error(`${field} must be a money amount.`);
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) throw new Error(`${field} must be a money amount.`);
  const cents = Math.round(n * 100);
  if (Math.abs(n * 100 - cents) > 1e-6) throw new Error(`${field} must have at most 2 decimal places.`);
  if (cents <= 0) throw new Error(`${field} must be greater than 0.`);
  if (cents >= Math.round(lineAmount * 100)) throw new Error(`${field} must be less than the line amount ${lineAmount}.`);
  return cents / 100;
}

export type DepositEntityRef = { value: string; type: string; name?: string };

/** Fail when a deposit line entity we sent is missing from the saved deposit. */
export function inspectSavedDeposit(json: unknown, expected: DepositEntityRef[]): { ok: boolean; reasons: string[] } {
  const root = (json && typeof json === 'object' ? json : {}) as Record<string, any>;
  const deposit = root.Deposit || root;
  const lines = Array.isArray(deposit?.Line) ? deposit.Line : [];
  const saved = lines
    .map((line: any) => line?.DepositLineDetail?.Entity)
    .filter((entity: any) => entity && entity.value != null)
    .map((entity: any) => ({
      value: String(entity.value),
      name: String(entity.name || ''),
      type: String(entity.type || '').toUpperCase(),
    }));
  const reasons: string[] = [];
  for (const want of expected) {
    const match = saved.find((entity) => entity.value === want.value);
    if (!match) reasons.push(`Deposit line entity ${want.value} was dropped.`);
    else if (want.type && match.type !== want.type) reasons.push(`Deposit line entity ${want.value} type is ${match.type || 'none'}, expected ${want.type}.`);
    else if (want.name && match.name !== want.name) reasons.push(`Deposit line entity ${want.value} name is ${match.name || 'none'}, expected ${want.name}.`);
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * A payment can be deposited only while it sits in Undeposited Funds, is fully
 * applied, is not already on a deposit, and still has the amount on the deposit line.
 */
export function depositPaymentProblem(
  payment: { Id?: unknown; TotalAmt?: unknown; UnappliedAmt?: unknown; DepositToAccountRef?: { value?: unknown; name?: unknown }; LinkedTxn?: Array<{ TxnType?: string }>; Line?: Array<{ LinkedTxn?: Array<{ TxnType?: string }> }> } | null,
  expectedAmount: number,
  undepositedFundsAccountId: string,
  allowUnapplied?: number | null
): string | null {
  if (!payment) return 'Payment was not found.';
  const id = String(payment.Id ?? '');
  const who = `Payment ${id || '(missing id)'}`;
  const linked = (payment.LinkedTxn || []).some((item) => item.TxnType === 'Deposit')
    || (payment.Line || []).some((line) => (line.LinkedTxn || []).some((item) => item.TxnType === 'Deposit'));
  if (linked) return `${who} is already linked to a deposit.`;
  const ref = payment.DepositToAccountRef;
  const account = ref?.value == null ? '' : String(ref.value);
  if (account !== undepositedFundsAccountId) {
    return `${who} is not in Undeposited Funds (account ${account || 'none'}).`;
  }
  const unapplied = Number(payment.UnappliedAmt);
  const unappliedCents = Number.isFinite(unapplied) ? Math.round(unapplied * 100) : null;
  const allowedCents = allowUnapplied == null ? 0 : Math.round(allowUnapplied * 100);
  if (unappliedCents == null || unappliedCents !== allowedCents) {
    const shown = unappliedCents == null ? 'missing' : unappliedCents / 100;
    if (allowedCents === 0) return `${who} unapplied amount is ${shown}.`;
    return `${who} unapplied amount is ${shown}, expected ${allowedCents / 100}.`;
  }
  const total = Number(payment.TotalAmt);
  if (!Number.isFinite(total) || Math.round(total * 100) !== Math.round(expectedAmount * 100)) {
    return `${who} amount changed from ${expectedAmount} to ${Number.isFinite(total) ? total : 'missing'}.`;
  }
  return null;
}

export function buildPayment(args: Record<string, unknown>): QboPlan {
  const unappliedOnly = args.unappliedOnly === true || (typeof args.unappliedOnly === 'string' && args.unappliedOnly.trim().toLowerCase() === 'true');
  if (unappliedOnly) {
    if (Array.isArray(args.applications) && args.applications.length) {
      throw new Error('unappliedOnly cannot be combined with applications. A fully unapplied payment has no invoice lines.');
    }
    const total = money(args.totalAmt, 'totalAmt');
    const customerId = qboId(args.customerId, 'customerId');
    const requestedAccount = args.depositToAccountId === undefined || args.depositToAccountId === '' ? '36' : qboId(args.depositToAccountId, 'depositToAccountId');
    if (requestedAccount !== '36') throw new Error('An unapplied payment must land in Undeposited Funds (account 36).');
    const body: Record<string, unknown> = {
      CustomerRef: accountRef(customerId),
      TotalAmt: total,
      DepositToAccountRef: accountRef('36'),
    };
    const txnDate = dateField(args.txnDate, 'txnDate', false);
    const privateNote = note(args.privateNote, 'privateNote');
    const ref = note(args.paymentRefNum, 'paymentRefNum', 21);
    if (txnDate) body.TxnDate = txnDate;
    if (privateNote) body.PrivateNote = privateNote;
    if (ref) body.PaymentRefNum = ref;
    return {
      tool: 'qbo_payment',
      entity: 'Payment',
      action: 'create',
      path: '/payment',
      body,
      changes: { unappliedOnly: true, customerId, totalAmt: total, depositToAccountId: '36' },
    };
  }
  const applications = rows(args.applications, 'applications').map((row, index) => ({
    Amount: money(row.amount, `applications[${index}].amount`),
    LinkedTxn: [{ TxnId: qboId(row.invoiceId, `applications[${index}].invoiceId`), TxnType: 'Invoice' }],
  }));
  const applied = applications.reduce((sum, row) => sum + cents(row.Amount), 0);
  const total = money(args.totalAmt, 'totalAmt');
  if (args.allowUnapplied !== true && cents(total) !== applied) {
    throw new Error('totalAmt must equal the sum of applications. Pass allowUnapplied:true to leave a credit.');
  }
  if (cents(total) < applied) throw new Error('totalAmt is less than the sum of applications.');
  const body: Record<string, unknown> = {
    CustomerRef: accountRef(qboId(args.customerId, 'customerId')),
    TotalAmt: total,
    Line: applications,
  };
  const txnDate = dateField(args.txnDate, 'txnDate', false);
  const privateNote = note(args.privateNote, 'privateNote');
  const depositTo = args.depositToAccountId === undefined || args.depositToAccountId === '' ? undefined : qboId(args.depositToAccountId, 'depositToAccountId');
  const ref = note(args.paymentRefNum, 'paymentRefNum', 21);
  if (txnDate) body.TxnDate = txnDate;
  if (privateNote) body.PrivateNote = privateNote;
  if (depositTo) body.DepositToAccountRef = accountRef(depositTo);
  if (ref) body.PaymentRefNum = ref;
  return { tool: 'qbo_payment', entity: 'Payment', action: 'create', path: '/payment', body };
}

type ParsedSalesLine = {
  lineId: string | null;
  line: Record<string, unknown>;
  amount: number;
  quantityProvided: boolean;
  unitPriceProvided: boolean;
};

/** Invoice sales lines may be negative (a discount or credit). Zero is still refused. */
function parsedSalesLines(args: Record<string, unknown>): ParsedSalesLine[] {
  return rows(args.lines, 'lines').map((row, index) => {
    const amount = signedMoney(row.amount, `lines[${index}].amount`);
    const itemId = qboId(row.itemId, `lines[${index}].itemId`);
    const quantityProvided = row.quantity !== undefined && row.quantity !== null && row.quantity !== '';
    const unitPriceProvided = row.unitPrice !== undefined && row.unitPrice !== null && row.unitPrice !== '';
    const quantity = quantityProvided ? Number(row.quantity) : 1;
    if (!Number.isFinite(quantity) || quantity <= 0) throw new Error(`lines[${index}].quantity must be greater than 0`);
    const unitPrice = unitPriceProvided ? Number(row.unitPrice) : amount / quantity;
    if (!Number.isFinite(unitPrice)) throw new Error(`lines[${index}].unitPrice must be a number`);
    assertQtyTimesPrice(quantity, unitPrice, amount, String(index));
    const description = note(row.description, `lines[${index}].description`);
    const rawTax = row.taxCode === undefined || row.taxCode === null || row.taxCode === '' ? '' : String(row.taxCode).trim().toUpperCase();
    if (rawTax && rawTax !== 'TAX' && rawTax !== 'NON') throw new Error(`lines[${index}].taxCode must be TAX or NON.`);
    const lineId = row.lineId === undefined || row.lineId === null || row.lineId === '' ? null : qboId(row.lineId, `lines[${index}].lineId`);
    return {
      lineId,
      amount,
      line: {
        Amount: amount,
        DetailType: 'SalesItemLineDetail',
        ...(description ? { Description: description } : {}),
        SalesItemLineDetail: {
          ItemRef: { value: itemId },
          Qty: quantity,
          UnitPrice: unitPrice,
          ...(rawTax ? { TaxCodeRef: { value: rawTax } } : {}),
        },
      },
      quantityProvided,
      unitPriceProvided,
    };
  });
}

function forceTaxableTokens(args: Record<string, unknown>): Set<string> {
  if (!Array.isArray(args.forceTaxableLineIds) || !args.forceTaxableLineIds.length) return new Set();
  return new Set(args.forceTaxableLineIds.map((item, index) => {
    const text = String(item ?? '').trim();
    if (!text) throw new Error(`forceTaxableLineIds[${index}] is empty.`);
    return text;
  }));
}

function lineForcedTaxable(tokens: Set<string>, index: number, lineId: string | null): boolean {
  if (!tokens.size) return false;
  if (lineId && tokens.has(lineId)) return true;
  return tokens.has(String(index));
}

function salesLines(args: Record<string, unknown>): Record<string, unknown>[] {
  const forced = forceTaxableTokens(args);
  return parsedSalesLines(args).map((row, index) => {
    if (!lineForcedTaxable(forced, index, row.lineId)) return row.line;
    const detail = ((row.line.SalesItemLineDetail || {}) as Record<string, unknown>);
    detail.TaxCodeRef = { value: 'TAX' };
    row.line.SalesItemLineDetail = detail;
    return row.line;
  });
}

/** Tax detail that keeps the code. Creates that hold a code send UseAutomatedSalesTax false. */
export function heldTaxDetail(taxCodeId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { UseAutomatedSalesTax: false, TxnTaxCodeRef: { value: taxCodeId }, ...extra };
}

function liveShipFields(invoice: Record<string, unknown> | null): Record<string, unknown> {
  if (!invoice) return {};
  const ship = addressArg(invoice.ShipAddr);
  const shipFrom = addressArg(invoice.ShipFromAddr);
  const out: Record<string, unknown> = {};
  if (ship) out.ShipAddr = ship;
  if (shipFrom) out.ShipFromAddr = shipFrom;
  return out;
}

const TXN_DATE_ONLY_BLOCKERS = ['customerId', 'dueDate', 'privateNote', 'customerMemo', 'docNumber', 'totalTax', 'txnTaxCodeId', 'lines', 'setLineTaxCodes', 'retaxLineIds', 'shipAddr', 'shipFromAddr', 'forceTaxableLineIds'] as const;

function argPresent(value: unknown): boolean {
  if (value === undefined || value === null || value === '' || value === false) return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** A date change and nothing else. Tax, lines, notes, and addresses stay off the body. */
function txnDateOnlyUpdate(args: Record<string, unknown>): boolean {
  if (flagTrue(args.cdtfaVerified) || flagTrue(args.reuseLiveAddress) || flagTrue(args.restoreTaxCode)) return false;
  return TXN_DATE_ONLY_BLOCKERS.every((key) => !argPresent(args[key]));
}

/** Refuse a confirm when the invoice already differs from the totals the caller named. */
function assertPreWriteInvoiceTotals(invoice: Record<string, unknown>, expectedTotal: unknown, expectedTotalTax: unknown): void {
  const id = String(invoice.Id ?? '');
  const totalRaw = Number(invoice.TotalAmt);
  const taxRaw = Number((invoice.TxnTaxDetail as { TotalTax?: unknown } | undefined)?.TotalTax);
  const total = Number.isFinite(totalRaw) ? Math.round(totalRaw * 100) : null;
  const tax = Number.isFinite(taxRaw) ? Math.round(taxRaw * 100) : null;
  const wantTotal = Math.round(Number(expectedTotal) * 100);
  const wantTax = Math.round(Number(expectedTotalTax) * 100);
  if (total == null || total !== wantTotal) {
    throw new Error(`Invoice ${id} TotalAmt is ${total == null ? 'missing' : total / 100}, not expectedTotal ${String(expectedTotal)}. Nothing was posted.`);
  }
  if (tax == null || tax !== wantTax) {
    throw new Error(`Invoice ${id} TotalTax is ${tax == null ? 'missing' : tax / 100}, not expectedTotalTax ${String(expectedTotalTax)}. Nothing was posted.`);
  }
}

function buildInvoiceTxnDate(args: Record<string, unknown>, id: string, syncToken: string | undefined, txnDate: string): QboPlan {
  if (!syncToken) throw new Error('A TxnDate update needs syncToken: the SyncToken you read.');
  assertCalendarDate(txnDate, 'txnDate');
  const expectedTotal = moneyAllowZero(args.expectedTotal, 'expectedTotal');
  const expectedTotalTax = moneyAllowZero(args.expectedTotalTax, 'expectedTotalTax');
  const live = args.liveInvoice && typeof args.liveInvoice === 'object' ? args.liveInvoice as Record<string, unknown> : null;
  if (live) assertPreWriteInvoiceTotals(live, expectedTotal, expectedTotalTax);
  return {
    tool: 'qbo_invoice',
    entity: 'Invoice',
    action: 'update',
    path: '/invoice',
    body: { Id: id, SyncToken: syncToken, sparse: true, TxnDate: txnDate },
    read: { path: `/invoice/${id}`, apply: 'syncToken' },
    changes: { expectedSyncToken: syncToken, txnDate, expectedTotal, expectedTotalTax, txnDateOnly: true },
    expectInvoiceTotals: { totalTax: expectedTotalTax, totalAmt: expectedTotal, keepLinkedTxn: true, txnDate },
  };
}

export function buildInvoice(args: Record<string, unknown>): QboPlan {
  if (flagTrue(args.restoreTaxCode)) return buildInvoiceRestoreTaxCode(args);
  const settingLineTax = Array.isArray(args.setLineTaxCodes);
  if (settingLineTax && (hasShipAddress(args) || flagTrue(args.cdtfaVerified) || flagTrue(args.reuseLiveAddress))) {
    throw new Error('setLineTaxCodes cannot be combined with a ship-address update.');
  }
  if (!settingLineTax && (hasShipAddress(args) || flagTrue(args.cdtfaVerified) || flagTrue(args.reuseLiveAddress))) return buildInvoiceShipHold(args);
  const id = args.id === undefined || args.id === null || args.id === '' ? undefined : qboId(args.id, 'id');
  const syncToken = optString(args, 'syncToken');
  const hasLines = Array.isArray(args.lines) && args.lines.length > 0;
  if (!id && !hasLines) throw new Error('lines are required to create an invoice');
  const body: Record<string, unknown> = {};
  if (!id) body.CustomerRef = accountRef(qboId(args.customerId, 'customerId'));
  else if (args.customerId !== undefined && args.customerId !== '') body.CustomerRef = accountRef(qboId(args.customerId, 'customerId'));
  if (hasLines) {
    body.Line = salesLines(args);
    if (!id) assertInvoiceAmounts(body.Line as Array<Record<string, any>>);
  }
  const txnDate = dateField(args.txnDate, 'txnDate', false);
  const dueDate = dateField(args.dueDate, 'dueDate', false);
  const suppliedNote = note(args.privateNote, 'privateNote');
  const batch = parseBatchId(args.batchId);
  const customerMemo = note(args.customerMemo, 'customerMemo');
  const number = docNumber(args.docNumber);
  if (txnDate) body.TxnDate = txnDate;
  if (dueDate) body.DueDate = dueDate;
  if (!id) {
    const privateNote = privateNoteWithBatch(suppliedNote, batch);
    if (privateNote) body.PrivateNote = privateNote;
  }
  if (customerMemo) body.CustomerMemo = { value: customerMemo };
  if (number) body.DocNumber = number;
  const retax = Array.isArray(args.retaxLineIds) ? args.retaxLineIds : null;
  if (settingLineTax) return buildInvoiceSetLineTax(args, id, syncToken, hasLines, suppliedNote, retax);
  if (retax) return buildInvoiceRetax(args, id, syncToken, hasLines, suppliedNote);
  if (id && hasLines && args.totalTax !== undefined && args.totalTax !== null && args.totalTax !== '') {
    throw new Error('totalTax cannot be combined with lines. A full update would drop the saved addresses and tax detail.');
  }
  if (id && hasLines) return buildInvoiceLineUpdate(args, id, syncToken, suppliedNote);
  if (id && txnDate && txnDateOnlyUpdate(args)) return buildInvoiceTxnDate(args, id, syncToken, txnDate);
  if (args.totalTax !== undefined && args.totalTax !== null && args.totalTax !== '') {
    if (!id) throw new Error('totalTax is only for an invoice update. Use taxOverride on the import for a new invoice.');
    if (hasLines) throw new Error('totalTax cannot be combined with lines. A full update would drop the saved addresses and tax detail.');
    if (!syncToken) throw new Error('totalTax needs syncToken: the SyncToken you read. Confirm refuses when QuickBooks has a different one.');
    if (suppliedNote) throw new Error('totalTax cannot be combined with privateNote. Send the note as its own update.');
    const taxCodeId = qboId(args.txnTaxCodeId, 'txnTaxCodeId');
    const live = args.liveInvoice && typeof args.liveInvoice === 'object' ? (args.liveInvoice as Record<string, unknown>) : null;
    body.TxnTaxDetail = heldTaxDetail(taxCodeId, { TotalTax: money(args.totalTax, 'totalTax') });
    Object.assign(body, liveShipFields(live));

  }
  if (id) {
    body.Id = id;
    body.sparse = !hasLines;
    if (syncToken) body.SyncToken = syncToken;
  }
  const noteOnUpdate = Boolean(id && suppliedNote);
  if (!noteOnUpdate && Object.keys(body).filter((key) => key !== 'Id' && key !== 'sparse' && key !== 'SyncToken').length === 0) {
    throw new Error('Invoice update needs at least one field to change.');
  }
  const plan: QboPlan = {
    tool: 'qbo_invoice',
    entity: 'Invoice',
    action: id ? 'update' : 'create',
    path: '/invoice',
    body,
  };
  if (noteOnUpdate) {
    plan.read = { path: `/invoice/${id}`, apply: 'appendPrivateNote' };
    plan.changes = { privateNote: suppliedNote, batchId: batch };
  } else if (id && body.TxnTaxDetail) {
    // Always read so prior_state is audited, and refuse when the live SyncToken is not the one passed.
    // Under Automated Sales Tax a TotalTax override is prorated over the AST-assigned code and the
    // saved TxnTaxCodeRef is replaced by that code (Intuit AST FAQ), so the saved code is checked.
    const taxCode = ((body.TxnTaxDetail as { TxnTaxCodeRef: { value: string } }).TxnTaxCodeRef).value;
    plan.read = { path: `/invoice/${id}`, apply: 'syncToken' };
    plan.changes = { expectedSyncToken: syncToken, totalTax: (body.TxnTaxDetail as { TotalTax: number }).TotalTax, txnTaxCodeId: taxCode };
    plan.expectTaxCode = taxCode;
  } else if (id) {
    plan.read = { path: `/invoice/${id}`, apply: 'syncToken' };
    if (syncToken) plan.changes = { expectedSyncToken: syncToken };
  }
  const liveForPin = args.liveInvoice && typeof args.liveInvoice === 'object' ? args.liveInvoice as Record<string, unknown> : null;
  if (id && liveForPin && plan.body && (plan.read?.apply === 'syncToken' || plan.read?.apply === 'appendPrivateNote')) {
    holdLiveInvoiceTax(plan, plan.body, liveForPin);
  }
  return plan;
}

export type PurchaseAccountChange = { lineId: string; accountId: string };

export function purchaseAccountChanges(args: Record<string, unknown>): PurchaseAccountChange[] {
  if (Array.isArray(args.lines) && args.lines.length) {
    return rows(args.lines, 'lines').map((row, index) => ({
      lineId: qboId(row.lineId, `lines[${index}].lineId`),
      accountId: qboId(row.accountId, `lines[${index}].accountId`),
    }));
  }
  if (args.accountId !== undefined && args.accountId !== '') {
    return [{ lineId: '*', accountId: qboId(args.accountId, 'accountId') }];
  }
  throw new Error('Pass accountId for every account-based line, or lines: [{ lineId, accountId }].');
}

export function applyPurchaseAccounts(
  purchase: Record<string, unknown>,
  changes: PurchaseAccountChange[],
  privateNoteText?: string
): Record<string, unknown> {
  const id = qboId(purchase.Id, 'Purchase.Id');
  const syncToken = typeof purchase.SyncToken === 'string' ? purchase.SyncToken : '';
  if (!syncToken) throw new Error('Purchase is missing SyncToken.');
  const lines = Array.isArray(purchase.Line) ? (purchase.Line as Record<string, unknown>[]) : [];
  const specific = changes.filter((change) => change.lineId !== '*');
  const blanket = changes.find((change) => change.lineId === '*');
  const seen = new Set<string>();
  const nextLines = lines.map((line) => {
    const detail = line.AccountBasedExpenseLineDetail as Record<string, unknown> | undefined;
    const lineId = typeof line.Id === 'string' ? line.Id : '';
    if (!detail) return line;
    const match = specific.find((change) => change.lineId === lineId);
    const accountId = match?.accountId || blanket?.accountId;
    if (!accountId) return line;
    if (match) seen.add(match.lineId);
    return {
      ...line,
      AccountBasedExpenseLineDetail: { ...detail, AccountRef: { value: accountId } },
    };
  });
  for (const change of specific) {
    if (!seen.has(change.lineId)) throw new Error(`Purchase line ${change.lineId} was not found or is not an account line.`);
  }
  if (blanket && !nextLines.some((line) => (line as Record<string, unknown>).AccountBasedExpenseLineDetail)) {
    throw new Error('Purchase has no account-based lines to categorize.');
  }
  const body: Record<string, unknown> = { ...purchase, Id: id, SyncToken: syncToken, Line: nextLines };
  delete body.MetaData;
  if (privateNoteText) body.PrivateNote = privateNoteText;
  return body;
}

export function buildCategorizePurchase(args: Record<string, unknown>): QboPlan {
  const id = qboId(args.id, 'id');
  const changes = purchaseAccountChanges(args);
  const privateNoteText = note(args.privateNote, 'privateNote');
  const syncToken = optString(args, 'syncToken');
  return {
    tool: 'qbo_categorize_purchase',
    entity: 'Purchase',
    action: 'update',
    path: '/purchase',
    body: null,
    read: { path: `/purchase/${id}`, apply: 'purchaseAccounts' },
    changes: { id, syncToken: syncToken || null, lines: changes, privateNote: privateNoteText || null },
  };
}

function expenseLines(args: Record<string, unknown>): Record<string, unknown>[] {
  return rows(args.lines, 'lines').map((row, index) => {
    const amount = money(row.amount, `lines[${index}].amount`);
    const detail: Record<string, unknown> = {
      AccountRef: accountRef(qboId(row.accountId, `lines[${index}].accountId`)),
    };
    if (row.customerId !== undefined && row.customerId !== '') {
      detail.CustomerRef = accountRef(qboId(row.customerId, `lines[${index}].customerId`));
    }
    const description = note(row.description, `lines[${index}].description`);
    return {
      Amount: amount,
      DetailType: 'AccountBasedExpenseLineDetail',
      AccountBasedExpenseLineDetail: detail,
      ...(description ? { Description: description } : {}),
    };
  });
}

export function buildBill(args: Record<string, unknown>): QboPlan {
  const id = args.id === undefined || args.id === null || args.id === '' ? undefined : qboId(args.id, 'id');
  const syncToken = optString(args, 'syncToken');
  const hasLines = Array.isArray(args.lines) && args.lines.length > 0;
  if (!id && !hasLines) throw new Error('lines are required to create a bill');
  const body: Record<string, unknown> = {};
  if (!id || (args.vendorId !== undefined && args.vendorId !== '')) {
    body.VendorRef = accountRef(qboId(args.vendorId, 'vendorId'));
  }
  if (hasLines) body.Line = expenseLines(args);
  const txnDate = dateField(args.txnDate, 'txnDate', false);
  const dueDate = dateField(args.dueDate, 'dueDate', false);
  const privateNoteText = note(args.privateNote, 'privateNote');
  const number = docNumber(args.docNumber);
  if (txnDate) body.TxnDate = txnDate;
  if (dueDate) body.DueDate = dueDate;
  if (privateNoteText) body.PrivateNote = privateNoteText;
  if (number) body.DocNumber = number;
  if (id) {
    body.Id = id;
    body.sparse = !hasLines;
    if (syncToken) body.SyncToken = syncToken;
  }
  const plan: QboPlan = { tool: 'qbo_bill', entity: 'Bill', action: id ? 'update' : 'create', path: '/bill', body };
  if (id && !syncToken) plan.read = { path: `/bill/${id}`, apply: 'syncToken' };
  return plan;
}

export function buildBillPayment(args: Record<string, unknown>): QboPlan {
  const payType = optString(args, 'payType');
  if (payType !== 'Check' && payType !== 'CreditCard') throw new Error('payType must be Check or CreditCard');
  const applications = rows(args.applications, 'applications').map((row, index) => ({
    Amount: money(row.amount, `applications[${index}].amount`),
    LinkedTxn: [{ TxnId: qboId(row.billId, `applications[${index}].billId`), TxnType: 'Bill' }],
  }));
  const applied = applications.reduce((sum, row) => sum + cents(row.Amount), 0);
  const total = money(args.totalAmt, 'totalAmt');
  if (cents(total) !== applied) throw new Error('totalAmt must equal the sum of bill applications.');
  const body: Record<string, unknown> = {
    VendorRef: accountRef(qboId(args.vendorId, 'vendorId')),
    TotalAmt: total,
    PayType: payType,
    Line: applications,
  };
  if (payType === 'Check') {
    body.CheckPayment = { BankAccountRef: accountRef(qboId(args.bankAccountId, 'bankAccountId')) };
  } else {
    body.CreditCardPayment = { CCAccountRef: accountRef(qboId(args.creditCardAccountId, 'creditCardAccountId')) };
  }
  const txnDate = dateField(args.txnDate, 'txnDate', false);
  const privateNoteText = note(args.privateNote, 'privateNote');
  if (txnDate) body.TxnDate = txnDate;
  if (privateNoteText) body.PrivateNote = privateNoteText;
  return { tool: 'qbo_bill_payment', entity: 'BillPayment', action: 'create', path: '/billpayment', body };
}

export function buildAttachNote(args: Record<string, unknown>): QboPlan {
  const modeRaw = optString(args, 'mode') || 'private_note';
  if (modeRaw !== 'private_note' && modeRaw !== 'attachable' && modeRaw !== 'customer_memo') {
    throw new Error('mode must be private_note, attachable, or customer_memo');
  }
  const entityType = optString(args, 'entityType') || '';
  const entityId = qboId(args.entityId, 'entityId');
  const text = requiredNote(args.note, 'note');
  if (modeRaw === 'attachable') {
    if (!(ATTACHABLE_ENTITIES as readonly string[]).includes(entityType)) {
      throw new Error(`entityType must be one of ${ATTACHABLE_ENTITIES.join(', ')}`);
    }
    return {
      tool: 'qbo_attach_note',
      entity: 'Attachable',
      action: 'attach',
      path: '/attachable',
      body: {
        Note: text,
        AttachableRef: [{ EntityRef: { type: entityType, value: entityId }, IncludeOnSend: false }],
      },
    };
  }
  if (modeRaw === 'customer_memo' && entityType !== 'Invoice') {
    throw new Error('customer_memo is only supported on Invoice. Use private_note or attachable.');
  }
  if (modeRaw === 'private_note' && !(PRIVATE_NOTE_ENTITIES as readonly string[]).includes(entityType)) {
    throw new Error(`private_note entityType must be one of ${PRIVATE_NOTE_ENTITIES.join(', ')}`);
  }
  const pathName = ENTITY_PATH[entityType];
  const syncToken = optString(args, 'syncToken');
  const body: Record<string, unknown> =
    modeRaw === 'customer_memo'
      ? { Id: entityId, sparse: true, CustomerMemo: { value: text } }
      : { Id: entityId, sparse: true, PrivateNote: text };
  if (syncToken) body.SyncToken = syncToken;
  const plan: QboPlan = {
    tool: 'qbo_attach_note',
    entity: entityType,
    action: 'update',
    path: `/${pathName}`,
    body,
  };
  if (entityType === 'Invoice') {
    plan.read = { path: `/invoice/${entityId}`, apply: modeRaw === 'customer_memo' ? 'customerMemo' : 'privateNote' };
    if (syncToken) plan.changes = { expectedSyncToken: syncToken };
    const live = args.liveInvoice && typeof args.liveInvoice === 'object' ? args.liveInvoice as Record<string, unknown> : null;
    if (live) holdLiveInvoiceTax(plan, body, live);
  } else if (!syncToken || SPARSE_NOTE_REQUIRED_FIELDS[entityType]) {
    // A passed syncToken used to skip the read. A Bill then posted without VendorRef and QuickBooks returned 400.
    plan.read = { path: `/${pathName}/${entityId}`, apply: 'privateNote' };
  }
  return plan;
}

function copySparseNoteFields(entityType: string, body: Record<string, unknown>, entity: Record<string, unknown>): void {
  const fields = SPARSE_NOTE_REQUIRED_FIELDS[entityType];
  if (!fields) return;
  for (const field of fields) {
    if (body[field] != null && body[field] !== '') continue;
    const value = entity[field];
    if (value == null || value === '') continue;
    if (typeof value === 'object') {
      if (Array.isArray(value) || Object.keys(value as Record<string, unknown>).length === 0) continue;
      body[field] = { ...(value as Record<string, unknown>) };
    } else {
      body[field] = value;
    }
  }
}

/**
 * Sparse Item update of the sales tax category (TaxClassificationRef) and Taxable flag only.
 * The read captures prior_state for revert. applicableTo is the item types the class allows,
 * from QuickBooks' TaxClassification list (the tool handler reads it; see item-tax-category.ts).
 * Confirm refuses when the live SyncToken differs from the one passed or the item type is not allowed.
 */
export function buildItemTaxCategory(args: Record<string, unknown>): QboPlan {
  const itemId = qboId(args.itemId, 'itemId');
  const raw = typeof args.taxClassificationId === 'string' ? args.taxClassificationId.trim() : '';
  if (!/^EUC-\d{8}-V1-\d{8}$/.test(raw)) throw new Error('taxClassificationId must look like EUC-99990202-V1-00020000.');
  const syncToken = optString(args, 'syncToken');
  if (!syncToken) throw new Error('syncToken is required: the item SyncToken you read. Confirm refuses when QuickBooks has a different one.');
  const applicableTo = Array.isArray(args.applicableTo) ? args.applicableTo.filter((t): t is string => typeof t === 'string' && t.length > 0) : [];
  if (!applicableTo.length) throw new Error('taxClassificationId was not checked against the QuickBooks TaxClassification list.');
  const body: Record<string, unknown> = { Id: itemId, SyncToken: syncToken, sparse: true, TaxClassificationRef: { value: raw } };
  if (args.taxable !== undefined) {
    if (typeof args.taxable !== 'boolean') throw new Error('taxable must be true or false');
    body.Taxable = args.taxable;
  }
  return {
    tool: 'qbo_item_tax_category',
    entity: 'Item',
    action: 'update',
    path: '/item',
    body,
    read: { path: `/item/${itemId}`, apply: 'itemTaxCategory' },
    changes: { expectedSyncToken: syncToken, taxClassificationId: raw, taxable: args.taxable ?? null, applicableTo },
  };
}

export function buildClosingDate(args: Record<string, unknown>): QboPlan {
  const closeDate = dateField(args.closeDate, 'closeDate', true);
  return {
    tool: 'qbo_closing_date',
    entity: 'Preferences',
    action: 'close',
    path: '/preferences',
    operation: 'update',
    body: null,
    read: { path: '/preferences', apply: 'closeDate' },
    changes: { closeDate },
  };
}

export type DepositSalesRelink = {
  lineId?: string | null;
  amount: number;
  salesAccountId?: string | null;
  paymentId: string;
};

function depositLines(deposit: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(deposit.Line) ? (deposit.Line as Record<string, unknown>[]) : [];
}

function lineCents(line: Record<string, unknown>): number {
  return Math.round(Number(line.Amount) * 100);
}

function isPaymentDepositLine(line: Record<string, unknown>): boolean {
  const linked = line.LinkedTxn as Array<{ TxnType?: string }> | undefined;
  return Array.isArray(linked) && linked.some((item) => item.TxnType === 'Payment');
}

/** The 4010 Sales line a payout booked directly to income, matched by id or by amount and account. */
export function findDepositSalesLine(deposit: Record<string, unknown>, change: Pick<DepositSalesRelink, 'lineId' | 'amount' | 'salesAccountId'>): Record<string, unknown> {
  if (!change.lineId && !change.salesAccountId) throw new Error('Pass lineId or salesAccountId so the sales line is explicit.');
  const wanted = Math.round(Number(change.amount) * 100);
  if (!Number.isFinite(wanted) || wanted <= 0) throw new Error('amount must be greater than 0');
  const matches = depositLines(deposit).filter((line) => {
    if (isPaymentDepositLine(line) || !line.DepositLineDetail) return false;
    if (lineCents(line) !== wanted) return false;
    if (change.lineId && String(line.Id) !== String(change.lineId)) return false;
    if (change.salesAccountId) {
      const detail = line.DepositLineDetail as { AccountRef?: { value?: string } };
      if (String(detail.AccountRef?.value || '') !== change.salesAccountId) return false;
    }
    return true;
  });
  if (matches.length !== 1) {
    throw new Error(matches.length === 0 ? 'No deposit sales line matches that amount and account.' : 'More than one deposit line matches. Pass lineId.');
  }
  return matches[0];
}

/**
 * Remove one income line and link a ReceivePayment of the same amount.
 * The deposit total does not change, so the bank reconciliation stays put.
 */
export function replaceDepositSalesLine(deposit: Record<string, unknown>, change: DepositSalesRelink): Record<string, unknown> {
  const lines = depositLines(deposit);
  const match = findDepositSalesLine(deposit, change);
  if (!change.paymentId) throw new Error('paymentId is required to relink the deposit.');
  const next = lines.filter((line) => line !== match);
  const already = next.some((line) => {
    const linked = line.LinkedTxn as Array<{ TxnId?: string; TxnType?: string }> | undefined;
    return (linked || []).some((item) => item.TxnId === change.paymentId && item.TxnType === 'Payment');
  });
  if (!already) {
    next.push({ Amount: Math.round(change.amount * 100) / 100, LinkedTxn: [{ TxnId: change.paymentId, TxnLineId: '0', TxnType: 'Payment' }] });
  }
  const before = lines.reduce((sum, line) => sum + lineCents(line), 0);
  const after = next.reduce((sum, line) => sum + lineCents(line), 0);
  if (before !== after) throw new Error('Deposit total would change. The sales line was not replaced.');
  const syncToken = deposit.SyncToken == null ? '' : String(deposit.SyncToken);
  if (!syncToken) throw new Error('Deposit is missing SyncToken.');
  const body: Record<string, unknown> = { ...deposit, Id: String(deposit.Id), SyncToken: syncToken, Line: next };
  delete body.MetaData;
  return body;
}

export type DepositRetag = {
  lineId: string;
  expectedOldCustomerId: string;
  newCustomerId: string;
  newCustomerName: string;
};

function depositLineCustomerId(line: Record<string, unknown>): string {
  const detail = line.DepositLineDetail as { Entity?: { value?: unknown; type?: unknown; Type?: unknown; EntityRef?: { value?: unknown } } } | undefined;
  const entity = detail?.Entity;
  if (!entity || typeof entity !== 'object') return '';
  const type = String(entity.type || entity.Type || 'CUSTOMER').toUpperCase();
  if (type !== 'CUSTOMER') return '';
  const value = entity.value ?? entity.EntityRef?.value;
  return value == null ? '' : String(value).trim();
}

function depositLineCents(line: Record<string, unknown>): number {
  const amount = Number(line.Amount);
  if (!Number.isFinite(amount)) throw new Error(`Deposit line ${String(line.Id ?? '')} amount is missing.`);
  return Math.round(amount * 100);
}

/** The line sums are the deposit total. A retag that would move them is refused before anything is posted. */
export function assertDepositTotalUnchanged(beforeCents: number, afterCents: number): void {
  if (beforeCents !== afterCents) {
    throw new Error(`Deposit total would change from ${beforeCents / 100} to ${afterCents / 100}. Nothing was posted.`);
  }
}

/**
 * Copy one deposit and change Entity on a single account line.
 * Amount, account, TxnDate, total, and every other line stay as read.
 */
export function retagDepositLineBody(deposit: Record<string, unknown>, change: DepositRetag): Record<string, unknown> {
  const id = String(deposit.Id ?? '');
  if (change.newCustomerId === change.expectedOldCustomerId) {
    throw new Error('newCustomerId must be a different customer from expectedOldCustomerId. Nothing was posted.');
  }
  const lines = depositLines(deposit);
  const index = lines.findIndex((line) => String(line.Id ?? '') === change.lineId);
  if (index < 0) throw new Error(`Deposit ${id} has no line ${change.lineId}.`);
  const line = lines[index];
  const linked = Array.isArray(line.LinkedTxn) ? line.LinkedTxn as Array<{ TxnType?: string }> : [];
  if (linked.length) {
    const payment = linked.some((item) => item?.TxnType === 'Payment');
    throw new Error(payment
      ? `Deposit ${id} line ${change.lineId} is linked to a payment. Nothing was posted.`
      : `Deposit ${id} line ${change.lineId} has a LinkedTxn. Nothing was posted.`);
  }
  if (!line.DepositLineDetail || typeof line.DepositLineDetail !== 'object') {
    throw new Error(`Deposit ${id} line ${change.lineId} is not an account line. Nothing was posted.`);
  }
  const amountCents = depositLineCents(line);
  if (amountCents <= 0) throw new Error(`Deposit ${id} line ${change.lineId} amount must be greater than 0. Nothing was posted.`);
  const accountId = String((line.DepositLineDetail as { AccountRef?: { value?: unknown } }).AccountRef?.value ?? '');
  if (accountId !== '25') throw new Error(`Deposit ${id} line ${change.lineId} account is ${accountId || 'none'}, not 25 (4010 Sales). Nothing was posted.`);
  const current = depositLineCustomerId(line);
  if (current !== change.expectedOldCustomerId) {
    throw new Error(`Deposit ${id} line ${change.lineId} customer is ${current || 'none'}, not ${change.expectedOldCustomerId}. Nothing was posted.`);
  }
  const detail = { ...(line.DepositLineDetail as Record<string, unknown>) };
  detail.Entity = { value: change.newCustomerId, name: change.newCustomerName, type: 'CUSTOMER' };
  const nextLines = lines.map((item, itemIndex) => (itemIndex === index ? { ...line, DepositLineDetail: detail } : item));
  const before = lines.reduce((sum, item) => sum + depositLineCents(item), 0);
  const after = nextLines.reduce((sum, item) => sum + depositLineCents(item), 0);
  assertDepositTotalUnchanged(before, after);
  const syncToken = deposit.SyncToken == null ? '' : String(deposit.SyncToken);
  if (!syncToken) throw new Error(`Deposit ${id} is missing SyncToken.`);
  const body: Record<string, unknown> = { ...deposit, Id: id, SyncToken: syncToken, Line: nextLines };
  delete body.MetaData;
  return body;
}

function depositEntityOf(json: unknown): Record<string, unknown> {
  const root = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const deposit = root.Deposit && typeof root.Deposit === 'object' ? root.Deposit as Record<string, unknown> : root;
  return deposit;
}

/** The saved deposit matches the one that was read, except Entity on the retagged line. */
export function inspectRetaggedDeposit(
  prior: unknown,
  saved: unknown,
  expected: { lineId: string; oldCustomerId: string; newCustomerId: string }
): { ok: boolean; reasons: string[] } {
  const before = depositEntityOf(prior);
  const after = depositEntityOf(saved);
  const reasons: string[] = [];
  const beforeToken = Number(before.SyncToken);
  const afterToken = Number(after.SyncToken);
  if (!Number.isFinite(beforeToken) || !Number.isFinite(afterToken) || afterToken <= beforeToken) {
    reasons.push(`SyncToken ${String(after.SyncToken ?? 'none')} did not go up from ${String(before.SyncToken ?? 'none')}.`);
  }
  for (const field of ['TxnDate', 'PrivateNote', 'DepositToAccountRef', 'CurrencyRef'] as const) {
    if (canonicalJson(before[field] ?? null) !== canonicalJson(after[field] ?? null)) {
      reasons.push(`${field} changed.`);
    }
  }
  const beforeLines = depositLines(before);
  const afterLines = depositLines(after);
  const beforeTotal = before.TotalAmt == null || before.TotalAmt === '' ? null : Math.round(Number(before.TotalAmt) * 100);
  const afterTotal = after.TotalAmt == null || after.TotalAmt === '' ? null : Math.round(Number(after.TotalAmt) * 100);
  if (beforeTotal == null || afterTotal == null || !Number.isFinite(beforeTotal) || beforeTotal !== afterTotal) {
    reasons.push(`Deposit total is ${afterTotal == null || !Number.isFinite(afterTotal) ? 'missing' : afterTotal / 100}, expected ${beforeTotal == null || !Number.isFinite(beforeTotal) ? 'missing' : beforeTotal / 100}.`);
  }
  if (afterLines.length !== beforeLines.length) reasons.push(`Saved deposit has ${afterLines.length} lines; the update started with ${beforeLines.length}.`);
  for (const line of beforeLines) {
    const id = String(line.Id ?? '');
    const savedLine = afterLines.find((item) => String(item.Id ?? '') === id);
    if (!savedLine) {
      reasons.push(`Line ${id || '(missing id)'} is missing after the update.`);
      continue;
    }
    if (id !== expected.lineId) {
      if (canonicalJson(savedLine) !== canonicalJson(line)) reasons.push(`Line ${id} changed.`);
      continue;
    }
    const savedDetail = { ...((savedLine.DepositLineDetail || {}) as Record<string, unknown>) };
    const priorDetail = (line.DepositLineDetail || {}) as Record<string, unknown>;
    const entity = savedDetail.Entity as { value?: unknown; type?: unknown } | undefined;
    const restored = { ...savedLine, DepositLineDetail: { ...savedDetail, Entity: priorDetail.Entity } };
    if (canonicalJson(restored) !== canonicalJson(line)) reasons.push(`Line ${id} changed besides Entity.`);
    if (String(entity?.value ?? '') !== expected.newCustomerId) {
      reasons.push(`Line ${id} customer is ${String(entity?.value ?? 'none')}, expected ${expected.newCustomerId}.`);
    }
    if (String(entity?.type ?? '').toUpperCase() !== 'CUSTOMER') {
      reasons.push(`Line ${id} entity type is ${String(entity?.type ?? 'none')}, expected CUSTOMER.`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** A 4010 line replaced by a fully unapplied payment: only that line becomes the payment link. */
export function inspectUnappliedDepositLink(
  prior: unknown,
  saved: unknown,
  expected: { lineId: string; paymentId: string; amountCents: number }
): { ok: boolean; reasons: string[] } {
  const before = depositEntityOf(prior);
  const after = depositEntityOf(saved);
  const reasons: string[] = [];
  const beforeToken = Number(before.SyncToken);
  const afterToken = Number(after.SyncToken);
  if (!Number.isFinite(beforeToken) || !Number.isFinite(afterToken) || afterToken <= beforeToken) {
    reasons.push(`SyncToken ${String(after.SyncToken ?? 'none')} did not go up from ${String(before.SyncToken ?? 'none')}.`);
  }
  for (const field of ['TxnDate', 'PrivateNote', 'DepositToAccountRef', 'CurrencyRef'] as const) {
    if (canonicalJson(before[field] ?? null) !== canonicalJson(after[field] ?? null)) reasons.push(`${field} changed.`);
  }
  const beforeTotal = before.TotalAmt == null || before.TotalAmt === '' ? null : Math.round(Number(before.TotalAmt) * 100);
  const afterTotal = after.TotalAmt == null || after.TotalAmt === '' ? null : Math.round(Number(after.TotalAmt) * 100);
  if (beforeTotal == null || afterTotal == null || beforeTotal !== afterTotal) {
    reasons.push(`Deposit total is ${afterTotal == null ? 'missing' : afterTotal / 100}, expected ${beforeTotal == null ? 'missing' : beforeTotal / 100}.`);
  }
  const beforeLines = depositLines(before);
  const afterLines = depositLines(after);
  if (afterLines.length !== beforeLines.length) reasons.push(`Saved deposit has ${afterLines.length} lines; the update started with ${beforeLines.length}.`);
  for (const line of beforeLines) {
    const id = String(line.Id ?? '');
    if (id === expected.lineId) {
      if (afterLines.some((item) => String(item.Id ?? '') === id)) reasons.push(`Line ${id} was not replaced.`);
      continue;
    }
    const savedLine = afterLines.find((item) => String(item.Id ?? '') === id);
    if (!savedLine) reasons.push(`Line ${id} is missing after the update.`);
    else if (canonicalJson(savedLine) !== canonicalJson(line)) reasons.push(`Line ${id} changed.`);
  }
  const links = afterLines.filter((line) => {
    const linked = line.LinkedTxn as Array<{ TxnId?: string; TxnType?: string }> | undefined;
    return (linked || []).some((item) => String(item.TxnId) === expected.paymentId && item.TxnType === 'Payment');
  });
  if (links.length !== 1) reasons.push(`Saved deposit does not link payment ${expected.paymentId} once.`);
  else if (Math.round(Number(links[0].Amount) * 100) !== expected.amountCents) {
    reasons.push(`Linked payment amount is ${String(links[0].Amount)}, expected ${expected.amountCents / 100}.`);
  }
  return { ok: reasons.length === 0, reasons };
}

export function linkPaymentOnDeposit(deposit: Record<string, unknown>, paymentId: string, amount: number): Record<string, unknown> {
  const lines = Array.isArray(deposit.Line) ? [...(deposit.Line as Record<string, unknown>[])] : [];
  const already = lines.some((line) => {
    const linked = line.LinkedTxn as Array<{ TxnId?: string; TxnType?: string }> | undefined;
    return (linked || []).some((item) => item.TxnId === paymentId && item.TxnType === 'Payment');
  });
  if (!already) {
    lines.push({ Amount: amount, LinkedTxn: [{ TxnId: paymentId, TxnLineId: '0', TxnType: 'Payment' }] });
  }
  const body: Record<string, unknown> = { ...deposit, Id: String(deposit.Id), SyncToken: String(deposit.SyncToken), Line: lines };
  delete body.MetaData;
  return body;
}

export function preferencesCloseDateBody(preferences: Record<string, unknown>, closeDate: string): Record<string, unknown> {
  const syncToken = typeof preferences.SyncToken === 'string' ? preferences.SyncToken : '';
  if (!syncToken) throw new Error('Preferences is missing SyncToken. The books close date was not changed.');
  const body: Record<string, unknown> = {
    SyncToken: syncToken,
    sparse: true,
    AccountingInfoPrefs: { BookCloseDate: closeDate },
  };
  if (preferences.Id !== undefined && preferences.Id !== null && String(preferences.Id).length) {
    body.Id = String(preferences.Id);
  }
  return body;
}

export function buildVoid(args: Record<string, unknown>): QboPlan {
  const entityType = optString(args, 'entityType');
  if (entityType !== 'Invoice' && entityType !== 'Payment') {
    throw new Error('qbo_void only voids an Invoice or a Payment. Nothing is deleted. Reverse a journal entry with qbo_journal_entry.');
  }
  const entityId = qboId(args.entityId, 'entityId');
  const reason = requiredNote(args.reason, 'reason');
  const syncToken = optString(args, 'syncToken');
  const pathName = ENTITY_PATH[entityType];
  const body: Record<string, unknown> = { Id: entityId, sparse: true };
  if (syncToken) body.SyncToken = syncToken;
  const plan: QboPlan = {
    tool: 'qbo_void',
    entity: entityType,
    action: 'void',
    path: `/${pathName}`,
    operation: 'void',
    body,
    reason,
  };
  if (!syncToken) plan.read = { path: `/${pathName}/${entityId}`, apply: 'void' };
  return plan;
}

export function buildQboPlan(tool: string, args: Record<string, unknown>): QboPlan {
  switch (tool) {
    case 'qbo_journal_entry':
      return buildJournalEntry(args);
    case 'qbo_deposit':
      return buildDeposit(args);
    case 'qbo_payment':
      return buildPayment(args);
    case 'qbo_invoice':
      return buildInvoice(args);
    case 'qbo_categorize_purchase':
      return buildCategorizePurchase(args);
    case 'qbo_bill':
      return buildBill(args);
    case 'qbo_bill_payment':
      return buildBillPayment(args);
    case 'qbo_attach_note':
      return buildAttachNote(args);
    case 'qbo_closing_date':
      return buildClosingDate(args);
    case 'qbo_void':
      return buildVoid(args);
    case 'qbo_item_tax_category':
      return buildItemTaxCategory(args);
    case 'qbo_relink_deposit':
      throw new Error('qbo_relink_deposit has its own preview and confirm path.');
    case 'qbo_deposit_retag_line':
      throw new Error('qbo_deposit_retag_line has its own preview and confirm path.');
    default:
      throw new Error(`Unknown QuickBooks write tool: ${tool}`);
  }
}

export function applyRead(plan: QboPlan, fetched: Record<string, unknown>): Record<string, unknown> {
  const entity = (fetched[plan.entity] as Record<string, unknown> | undefined) || fetched;
  if (plan.read?.apply === 'purchaseAccounts') {
    const changes = plan.changes as { lines: PurchaseAccountChange[]; privateNote?: string | null };
    return applyPurchaseAccounts(entity, changes.lines, changes.privateNote || undefined);
  }
  if (plan.read?.apply === 'closeDate') {
    const changes = plan.changes as { closeDate: string };
    return preferencesCloseDateBody(entity, changes.closeDate);
  }
  if (plan.read?.apply === 'linkPayment') {
    const changes = plan.changes as { paymentId: string; amount: number };
    return linkPaymentOnDeposit(entity, changes.paymentId, changes.amount);
  }
  if (plan.read?.apply === 'relinkSalesLine') {
    return replaceDepositSalesLine(entity, plan.changes as DepositSalesRelink);
  }
  if (plan.read?.apply === 'retagDepositLine') {
    const changes = plan.changes as DepositRetag;
    return retagDepositLineBody(entity, changes);
  }
  if (plan.read?.apply === 'appendPrivateNote') {
    const changes = plan.changes as { privateNote?: string | null; batchId?: string | null };
    const syncToken = typeof entity.SyncToken === 'string' ? entity.SyncToken : '';
    if (!syncToken) throw new Error(`${plan.entity} is missing SyncToken.`);
    const existing = typeof entity.PrivateNote === 'string' ? entity.PrivateNote : '';
    const next = appendPrivateNote(existing, changes.privateNote, changes.batchId);
    const body = { ...(plan.body || {}) };
    body.Id = qboId(entity.Id ?? body.Id, 'Id');
    body.SyncToken = syncToken;
    if (next) body.PrivateNote = next;
    if (plan.entity === 'Invoice') holdLiveInvoiceTax(plan, body, entity);
    return body;
  }
  const syncToken = typeof entity.SyncToken === 'string' ? entity.SyncToken : '';
  if (!syncToken) throw new Error(`${plan.entity} is missing SyncToken.`);
  const expected = (plan.changes as { expectedSyncToken?: unknown } | undefined)?.expectedSyncToken;
  if (typeof expected === 'string' && expected && syncToken !== expected) {
    throw new Error(`${plan.entity} ${String(entity.Id ?? '')} has SyncToken ${syncToken} in QuickBooks, not ${expected}. It changed since it was read. Nothing was posted; re-read and preview again.`);
  }
  if (plan.read?.apply === 'itemTaxCategory') {
    const allowed = (plan.changes as { applicableTo?: string[] }).applicableTo || [];
    const type = typeof entity.Type === 'string' ? entity.Type : '';
    if (!allowed.includes(type)) {
      throw new Error(`Item ${String(entity.Id ?? '')} is type ${type || 'unknown'}; the tax category applies only to ${allowed.join(', ')}. Nothing was posted.`);
    }
  }
  const body = { ...(plan.body || {}) };
  body.Id = qboId(entity.Id ?? body.Id, 'Id');
  body.SyncToken = syncToken;
  const dateOnly = plan.changes as { txnDateOnly?: boolean; expectedTotal?: number; expectedTotalTax?: number } | undefined;
  if (dateOnly?.txnDateOnly) {
    assertPreWriteInvoiceTotals(entity, dateOnly.expectedTotal, dateOnly.expectedTotalTax);
    const txnDate = typeof body.TxnDate === 'string' ? body.TxnDate : '';
    if (!DATE_RE.test(txnDate)) throw new Error('TxnDate must be YYYY-MM-DD. Nothing was posted.');
    return { Id: body.Id, SyncToken: syncToken, sparse: true, TxnDate: txnDate };
  }
  if ((plan.changes as { reuseLiveAddress?: boolean } | undefined)?.reuseLiveAddress) {
    const ship = addressAsRead(entity.ShipAddr);
    const shipFrom = addressAsRead(entity.ShipFromAddr);
    if (!ship && !shipFrom) {
      throw new Error(`${plan.entity} ${String(entity.Id ?? '')} has no ShipAddr or ShipFromAddr to reuse. Nothing was posted.`);
    }
    if (ship) body.ShipAddr = ship;
    if (shipFrom) body.ShipFromAddr = shipFrom;
  }
  if (plan.read?.apply === 'void') body.sparse = true;
  if (plan.read?.apply === 'retaxLines') {
    const changes = plan.changes as { retaxLineIds: string[]; txnTaxCodeId: string };
    return { ...retaxInvoiceBody(entity, changes.retaxLineIds, changes.txnTaxCodeId), SyncToken: syncToken };
  }
  if (plan.read?.apply === 'setLineTax') {
    const changes = plan.changes as { setLineTaxCodes: LineTaxCodeChange[] };
    return { ...setLineTaxInvoiceBody(entity, changes.setLineTaxCodes), SyncToken: syncToken };
  }
  if (plan.read?.apply === 'invoiceLines') {
    const changes = plan.changes as { lines: unknown; expectedTotal: number; expectedTotalTax: number; forceTaxableLineIds?: unknown };
    return { ...invoiceLineUpdateBody({ ...argsFromLineChanges(changes), liveInvoice: entity, forceTaxableLineIds: changes.forceTaxableLineIds }), SyncToken: syncToken };
  }
  if (plan.read?.apply === 'restoreTaxCode') {
    const changes = plan.changes as { txnTaxCodeId: string };
    const ship = addressArg(entity.ShipAddr);
    const shipFrom = addressArg(entity.ShipFromAddr);
    if (!ship && !shipFrom) {
      throw new Error(`${plan.entity} ${String(entity.Id ?? '')} has no ShipAddr or ShipFromAddr. Nothing was posted.`);
    }
    body.TxnTaxDetail = heldTaxDetail(changes.txnTaxCodeId);
    if (ship) body.ShipAddr = ship;
    if (shipFrom) body.ShipFromAddr = shipFrom;
    delete body.Line;
  }
  if (plan.entity === 'Invoice' && plan.action === 'update' && plan.read?.apply !== 'void') {
    holdLiveInvoiceTax(plan, body, entity);
  }
  if (plan.read?.apply === 'privateNote') copySparseNoteFields(plan.entity, body, entity);
  return body;
}

/** Resend the live tax code with Automated Sales Tax off, plus the live ship addresses, on every invoice update. */
function holdLiveInvoiceTax(plan: QboPlan, body: Record<string, unknown>, entity: Record<string, unknown>): void {
  const detail = (entity.TxnTaxDetail || {}) as { TxnTaxCodeRef?: { value?: unknown } };
  const liveCode = detail.TxnTaxCodeRef?.value;
  if (!body.TxnTaxDetail && liveCode != null && String(liveCode).trim()) {
    body.TxnTaxDetail = heldTaxDetail(String(liveCode));
  }
  const ships = liveShipFields(entity);
  if (!body.ShipAddr && ships.ShipAddr) body.ShipAddr = ships.ShipAddr;
  if (!body.ShipFromAddr && ships.ShipFromAddr) body.ShipFromAddr = ships.ShipFromAddr;
  if (plan.expectSavedTax || plan.expectLineTax || plan.expectInvoiceTotals || plan.expectTaxCode) return;
  const sent = (body.TxnTaxDetail as { TxnTaxCodeRef?: { value?: unknown } } | undefined)?.TxnTaxCodeRef?.value;
  if (sent == null || String(sent).trim() === '') return;
  plan.expectTaxCode = String(sent);
  const rates = taxRateIdsOf(entity.TxnTaxDetail);
  if (rates.length) plan.expectTaxRateIds = rates;
}

function taxRateIdsOf(detail: unknown): string[] {
  const lines = Array.isArray((detail as { TaxLine?: unknown } | null)?.TaxLine) ? (detail as { TaxLine: unknown[] }).TaxLine : [];
  return [...new Set(lines.map((line) => String((line as { TaxLineDetail?: { TaxRateRef?: { value?: unknown } } })?.TaxLineDetail?.TaxRateRef?.value ?? '')).filter(Boolean))];
}

function rateDriftReason(priorDetail: unknown, savedDetail: unknown): { reason: string | null; savedRateIds: string[] } {
  const priorIds = taxRateIdsOf(priorDetail);
  const savedRateIds = taxRateIdsOf(savedDetail);
  if (!priorIds.length) return { reason: null, savedRateIds };
  const extra = savedRateIds.filter((id) => !priorIds.includes(id));
  const missing = priorIds.filter((id) => !savedRateIds.includes(id));
  if (!extra.length && !missing.length) return { reason: null, savedRateIds };
  return { reason: `Saved tax rates ${savedRateIds.join(', ') || 'none'}, expected ${priorIds.join(', ')}.`, savedRateIds };
}

function assertQtyTimesPrice(qty: unknown, unitPrice: unknown, amount: unknown, label: string): void {
  const quantity = Number(qty);
  const unit = Number(unitPrice);
  const total = Number(amount);
  if (!Number.isFinite(quantity) || !Number.isFinite(unit) || !Number.isFinite(total)) return;
  if (Math.abs(quantity * unit - total) > 0.005) {
    throw new Error(`Line ${label} amount ${total} is not qty ${quantity} times unit price ${unit}.`);
  }
}

function argsFromLineChanges(changes: { lines: unknown; expectedTotal: number; expectedTotalTax: number }): Record<string, unknown> {
  return { lines: changes.lines, expectedTotal: changes.expectedTotal, expectedTotalTax: changes.expectedTotalTax };
}

function buildInvoiceRestoreTaxCode(args: Record<string, unknown>): QboPlan {
  const id = qboId(args.id, 'id');
  const syncToken = optString(args, 'syncToken');
  if (!syncToken) throw new Error('restoreTaxCode needs syncToken: the SyncToken you read.');
  if (Array.isArray(args.lines) && args.lines.length) throw new Error('restoreTaxCode cannot be combined with lines.');
  if (args.totalTax !== undefined && args.totalTax !== null && args.totalTax !== '') throw new Error('restoreTaxCode cannot be combined with totalTax.');
  if (args.expectedTotalTax === undefined || args.expectedTotalTax === null || args.expectedTotalTax === '') {
    throw new Error('restoreTaxCode needs expectedTotalTax. Confirm fails when the saved TotalTax does not match.');
  }
  const expectedTotalTax = moneyAllowZero(args.expectedTotalTax, 'expectedTotalTax');
  const taxCodeId = qboId(args.txnTaxCodeId, 'txnTaxCodeId');
  const rateIds = rateIdList(args.expectedTaxRateIds);
  const live = args.liveInvoice && typeof args.liveInvoice === 'object' ? (args.liveInvoice as Record<string, unknown>) : null;
  if (!live) throw new Error('restoreTaxCode needs the live invoice so ShipAddr and ShipFromAddr are resent.');
  const ships = liveShipFields(live);
  if (!ships.ShipAddr && !ships.ShipFromAddr) throw new Error(`Invoice ${id} has no ShipAddr or ShipFromAddr. Automated Sales Tax would use the company address.`);
  return {
    tool: 'qbo_invoice',
    entity: 'Invoice',
    action: 'update',
    path: '/invoice',
    body: { Id: id, SyncToken: syncToken, sparse: true, TxnTaxDetail: heldTaxDetail(taxCodeId), ...ships },
    read: { path: `/invoice/${id}`, apply: 'restoreTaxCode' },
    changes: { expectedSyncToken: syncToken, txnTaxCodeId: taxCodeId, rateIds, expectedTotalTax },
    expectSavedTax: { taxCodeId, rateIds, totalTax: expectedTotalTax },
  };
}

/** A structured QuickBooks address object, or null. Keeps the address Id so QuickBooks reuses the saved record. */
export function addressArg(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['Id', 'Line1', 'Line2', 'Line3', 'Line4', 'Line5', 'City', 'Country', 'CountrySubDivisionCode', 'PostalCode', 'Lat', 'Long']) {
    if (typeof src[key] === 'string' && (src[key] as string).length) out[key] = src[key];
  }
  if (!out.Line1 && !out.City && !out.PostalCode) return null;
  return out;
}

/** Sum of TAX sales lines in an invoice body (what NetAmountTaxable should be with no discount lines). */
export function taxableAmountOfBody(body: Record<string, unknown> | null | undefined): number | null {
  const lines = Array.isArray(body?.Line) ? (body!.Line as Record<string, any>[]) : null;
  if (!lines) return null;
  const sum = lines
    .filter((line) => line?.DetailType === 'SalesItemLineDetail' && line?.SalesItemLineDetail?.TaxCodeRef?.value === 'TAX')
    .reduce((total, line) => {
      const amount = Number(line.Amount);
      return Number.isFinite(amount) ? total + amount : total;
    }, 0);
  return Math.round(sum * 100) / 100;
}

const COORD_LINE = /(?:\blat(?:itude)?\b|\blong(?:itude)?\b|\blng\b)|[-+]?\d{1,3}\.\d{2,}\s*,\s*[-+]?\d{1,3}\.\d{2,}|\d+\s*°/i;

function flagTrue(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

function hasShipAddress(args: Record<string, unknown>): boolean {
  return (args.shipAddr != null && args.shipAddr !== '') || (args.shipFromAddr != null && args.shipFromAddr !== '');
}

/**
 * Full postal address for ShipAddr / ShipFromAddr. QuickBooks replaces an
 * address sent without its fields, so every line the caller provided is resent.
 * Coordinates are rejected: the customer sees the address lines, and Automated
 * Sales Tax does not document Lat/Long as a jurisdiction input.
 */
export function postalAddress(value: unknown, label: string): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a postal address object.`);
  const src = value as Record<string, unknown>;
  for (const key of Object.keys(src)) {
    if (/^(lat|long|latitude|longitude)$/i.test(key)) {
      throw new Error(`${label} must not include ${key}. Put the street address in the lines. Coordinates are not a tax input, and the customer sees the address.`);
    }
  }
  const lines = [1, 2, 3, 4, 5].map((n) => (typeof src[`Line${n}`] === 'string' ? String(src[`Line${n}`]).trim() : ''));
  for (const line of lines) {
    if (line && COORD_LINE.test(line)) {
      throw new Error(`${label} lines must be a street address. Coordinates are not allowed because the customer sees them.`);
    }
  }
  const city = typeof src.City === 'string' ? src.City.trim() : '';
  const state = typeof src.CountrySubDivisionCode === 'string' ? src.CountrySubDivisionCode.trim() : '';
  const postal = typeof src.PostalCode === 'string' ? src.PostalCode.trim() : '';
  if (!lines[0] || !city || !state || !postal) {
    throw new Error(`${label} must be a full postal address: Line1, City, CountrySubDivisionCode, and PostalCode.`);
  }
  const out: Record<string, string> = {
    Line1: lines[0],
    City: city,
    CountrySubDivisionCode: state,
    PostalCode: postal,
    Country: typeof src.Country === 'string' && src.Country.trim() ? src.Country.trim() : 'United States',
  };
  for (let n = 2; n <= 5; n += 1) {
    if (lines[n - 1]) out[`Line${n}`] = lines[n - 1];
  }
  return out;
}

/** Shallow copy of a QuickBooks address, including Id, Lat, and Long. Nothing is rewritten. */
export function addressAsRead(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = { ...(value as Record<string, unknown>) };
  return Object.keys(out).length ? out : null;
}

function rateIdList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) throw new Error('expectedTaxRateIds must list the TaxRate ids and no others, for example ["3","25","9"].');
  const ids = value.map((item, index) => {
    const text = String(item ?? '').trim();
    if (!/^\d{1,10}$/.test(text)) throw new Error(`expectedTaxRateIds[${index}] must be a TaxRate id.`);
    return text;
  });
  return [...new Set(ids)];
}

/**
 * Sparse invoice update for a CDTFA-verified jobsite whose mailing city makes
 * Automated Sales Tax pick the wrong code (Temecula city 29 / rate 13, when
 * CDTFA says unincorporated Riverside 23 / rates 3, 9, 25). A real house number
 * does not fix that, and neither does ShipFromAddr: California district tax
 * follows the ship-to address.
 *
 * UseAutomatedSalesTax false plus TxnTaxCodeRef is the documented partner
 * override that keeps the supplied tax code and its rates, when the company
 * allows it. TotalTax is omitted unless the caller passes an explicit reset.
 * A TotalTax-only payload is prorated over the AST-assigned code and leaves
 * TaxReviewStatus AST_TAX_OVERRIDE, which the post-check rejects.
 * Lines are not sent.
 */
function buildInvoiceShipHold(args: Record<string, unknown>): QboPlan {
  const id = args.id === undefined || args.id === null || args.id === '' ? undefined : qboId(args.id, 'id');
  const syncToken = optString(args, 'syncToken');
  if (!id) throw new Error('shipAddr is only for an invoice update.');
  if (!syncToken) throw new Error('shipAddr needs syncToken: the SyncToken you read. Confirm refuses when QuickBooks has a different one.');
  if (!flagTrue(args.cdtfaVerified)) {
    throw new Error('cdtfaVerified: true is required. A Temecula mailing address keeps city code 29 even with a house number, so the tax code is pinned only after a CDTFA check.');
  }
  if (Array.isArray(args.lines) && args.lines.length) throw new Error('shipAddr cannot be combined with lines. The update must not change lines.');
  if (Array.isArray(args.retaxLineIds)) throw new Error('shipAddr cannot be combined with retaxLineIds.');
  if (note(args.privateNote, 'privateNote')) throw new Error('shipAddr cannot be combined with privateNote.');
  for (const key of ['customerId', 'txnDate', 'dueDate', 'customerMemo', 'docNumber']) {
    if (args[key] !== undefined && args[key] !== '') throw new Error(`shipAddr cannot be combined with ${key}.`);
  }
  const reuse = flagTrue(args.reuseLiveAddress);
  if (reuse && hasShipAddress(args)) throw new Error('reuseLiveAddress cannot be combined with shipAddr or shipFromAddr.');
  let ship: Record<string, unknown> | null = !reuse && args.shipAddr != null && args.shipAddr !== '' ? postalAddress(args.shipAddr, 'shipAddr') : null;
  let shipFrom: Record<string, unknown> | null = !reuse && args.shipFromAddr != null && args.shipFromAddr !== '' ? postalAddress(args.shipFromAddr, 'shipFromAddr') : null;
  if (reuse && args.liveInvoice && typeof args.liveInvoice === 'object') {
    const live = args.liveInvoice as Record<string, unknown>;
    ship = addressAsRead(live.ShipAddr);
    shipFrom = addressAsRead(live.ShipFromAddr);
    if (!ship && !shipFrom) throw new Error(`Invoice ${id} has no ShipAddr or ShipFromAddr to reuse.`);
  }
  if (!reuse && !ship && !shipFrom) throw new Error('Pass shipAddr and/or shipFromAddr, or reuseLiveAddress: true to resend the addresses already on the invoice.');
  const taxCodeId = qboId(args.expectedTaxCodeId, 'expectedTaxCodeId');
  const rateIds = rateIdList(args.expectedTaxRateIds);
  const totalTax = money(args.expectedTotalTax, 'expectedTotalTax');
  const explicitTax = args.totalTax !== undefined && args.totalTax !== null && args.totalTax !== '';
  const taxDetail: Record<string, unknown> = {
    UseAutomatedSalesTax: false,
    TxnTaxCodeRef: { value: taxCodeId },
  };
  if (explicitTax) taxDetail.TotalTax = money(args.totalTax, 'totalTax');
  const body: Record<string, unknown> = {
    Id: id,
    SyncToken: syncToken,
    sparse: true,
    FreeFormAddress: false,
    TxnTaxDetail: taxDetail,
  };
  if (ship) body.ShipAddr = ship;
  if (shipFrom) body.ShipFromAddr = shipFrom;
  return {
    tool: 'qbo_invoice',
    entity: 'Invoice',
    action: 'update',
    path: '/invoice',
    body,
    read: { path: `/invoice/${id}`, apply: 'syncToken' },
    changes: { expectedSyncToken: syncToken, holdTaxCode: taxCodeId, shipAddr: ship, shipFromAddr: shipFrom, ...(reuse ? { reuseLiveAddress: true } : {}) },
    expectSavedTax: { taxCodeId, rateIds, totalTax },
  };
}

function invoiceEntity(json: unknown): Record<string, any> | null {
  if (!json || typeof json !== 'object') return null;
  const root = json as Record<string, any>;
  const entity = root.Invoice && typeof root.Invoice === 'object' ? root.Invoice : root;
  return entity && typeof entity === 'object' ? entity : null;
}

function lineFingerprint(line: any): string {
  const detail = line?.SalesItemLineDetail || {};
  return [
    line?.Id ?? '',
    line?.DetailType ?? '',
    line?.Amount ?? '',
    line?.Description ?? '',
    detail?.ItemRef?.value ?? '',
    detail?.Qty ?? '',
    detail?.TaxCodeRef?.value ?? '',
  ].join('|');
}

export type SavedTaxInspection = {
  ok: boolean;
  status: 'ok' | 'tax_code_changed' | 'tax_mismatch';
  reasons: string[];
  savedTaxCodeId: string | null;
  savedRateIds: string[];
  savedTotalTax: number | null;
  taxReviewStatus: string | null;
  linesUnchanged: boolean;
};

/** Post-write check for a CDTFA ship-address update. ok when the saved invoice matches. */
export function inspectSavedInvoiceTax(json: unknown, expected: { taxCodeId: string; rateIds: string[]; totalTax: number }, prior: unknown): SavedTaxInspection {
  const saved = invoiceEntity(json);
  const before = invoiceEntity(prior);
  const detail = saved?.TxnTaxDetail || {};
  const taxLines: any[] = Array.isArray(detail.TaxLine) ? detail.TaxLine : [];
  const savedTaxCodeId = savedTaxCode(json);
  const savedRateIds = [...new Set(taxLines.map((line) => String(line?.TaxLineDetail?.TaxRateRef?.value ?? '')).filter(Boolean))];
  const totalRaw = detail.TotalTax;
  const savedTotalTax = totalRaw == null || totalRaw === '' || !Number.isFinite(Number(totalRaw)) ? null : Math.round(Number(totalRaw) * 100) / 100;
  const taxReviewStatus = typeof detail.TaxReviewStatus === 'string' && detail.TaxReviewStatus ? detail.TaxReviewStatus : null;
  const expectedRates = [...new Set(expected.rateIds)];
  const extra = savedRateIds.filter((id) => !expectedRates.includes(id));
  const missing = expectedRates.filter((id) => !savedRateIds.includes(id));
  const priorLines = Array.isArray(before?.Line) ? before.Line.map(lineFingerprint).sort() : [];
  const savedLines = Array.isArray(saved?.Line) ? saved.Line.map(lineFingerprint).sort() : [];
  const linesUnchanged = priorLines.length === savedLines.length && priorLines.every((value, index) => value === savedLines[index]);
  const codeReasons: string[] = [];
  if (savedTaxCodeId !== expected.taxCodeId) codeReasons.push(`Requested TxnTaxCodeRef ${expected.taxCodeId}, QuickBooks saved ${savedTaxCodeId ?? 'none'}.`);
  if (extra.length || missing.length) {
    codeReasons.push(`Saved tax rates ${savedRateIds.join(', ') || 'none'}, expected only ${expectedRates.join(', ')}.`);
  }
  if (taxReviewStatus === 'AST_TAX_OVERRIDE') codeReasons.push('TaxReviewStatus is AST_TAX_OVERRIDE.');
  if (!linesUnchanged) codeReasons.push('Invoice lines changed.');
  if (detail.UseAutomatedSalesTax === true) codeReasons.push('UseAutomatedSalesTax is on.');
  const amountReasons: string[] = [];
  if (expected.totalTax != null && (savedTotalTax == null || Math.abs(savedTotalTax - expected.totalTax) > 0.01)) {
    amountReasons.push(`Saved TotalTax ${savedTotalTax ?? 'missing'} does not match expected ${expected.totalTax}.`);
  }
  const reasons = [...codeReasons, ...amountReasons];
  const status = !reasons.length ? 'ok' : codeReasons.length ? 'tax_code_changed' : 'tax_mismatch';
  return { ok: status === 'ok', status, reasons, savedTaxCodeId, savedRateIds, savedTotalTax, taxReviewStatus, linesUnchanged };
}

/** Post-write check for setLineTaxCodes. TotalTax may be 0. Line amounts and items must match the invoice that was read. */
export function inspectSavedLineTax(json: unknown, expected: { totalTax: number; lines: LineTaxCodeChange[] }, prior: unknown): SavedTaxInspection {
  const saved = invoiceEntity(json);
  const before = invoiceEntity(prior);
  const detail = saved?.TxnTaxDetail || {};
  const priorDetail = before?.TxnTaxDetail || {};
  const savedTaxCodeId = savedTaxCode(json);
  const priorCodeRaw = priorDetail?.TxnTaxCodeRef?.value;
  const priorTaxCodeId = priorCodeRaw == null || String(priorCodeRaw).trim() === '' ? null : String(priorCodeRaw);
  const totalRaw = detail.TotalTax;
  const savedTotalTax = totalRaw == null || totalRaw === '' || !Number.isFinite(Number(totalRaw)) ? null : Math.round(Number(totalRaw) * 100) / 100;
  const taxReviewStatus = typeof detail.TaxReviewStatus === 'string' && detail.TaxReviewStatus ? detail.TaxReviewStatus : null;
  const codeReasons: string[] = [];
  if (!priorTaxCodeId || savedTaxCodeId !== priorTaxCodeId) {
    codeReasons.push(`TxnTaxCodeRef changed from ${priorTaxCodeId ?? 'none'} to ${savedTaxCodeId ?? 'none'}.`);
  }
  if (taxReviewStatus === 'AST_TAX_OVERRIDE') codeReasons.push('TaxReviewStatus is AST_TAX_OVERRIDE.');
  if (priorDetail.UseAutomatedSalesTax === false && detail.UseAutomatedSalesTax === true) {
    codeReasons.push('UseAutomatedSalesTax was turned on.');
  }
  const rates = rateDriftReason(priorDetail, detail);
  if (rates.reason) codeReasons.push(rates.reason);
  const priorLines: any[] = Array.isArray(before?.Line) ? before.Line : [];
  const savedLines: any[] = Array.isArray(saved?.Line) ? saved.Line : [];
  const savedById = new Map(savedLines.filter((line) => line?.Id != null && String(line.Id) !== '').map((line) => [String(line.Id), line]));
  let linesUnchanged = priorLines.length === savedLines.length;
  for (const line of priorLines) {
    if (line?.Id == null || String(line.Id) === '') continue;
    const id = String(line.Id);
    const after = savedById.get(id);
    if (!after) {
      linesUnchanged = false;
      codeReasons.push(`Line ${id} is missing after the update.`);
      continue;
    }
    const beforeAmount = Number(line.Amount);
    const afterAmount = Number(after.Amount);
    const beforeHasAmount = Number.isFinite(beforeAmount);
    const afterHasAmount = Number.isFinite(afterAmount);
    if (beforeHasAmount || afterHasAmount) {
      if (!beforeHasAmount || !afterHasAmount || Math.abs(beforeAmount - afterAmount) > 0.009) {
        linesUnchanged = false;
        const shown = (value: number, present: boolean) => (present ? String(Math.round(value * 100) / 100) : 'none');
        const kind = String(line.DetailType || after.DetailType || 'line');
        codeReasons.push(`Line ${id} (${kind}) amount changed from ${shown(beforeAmount, beforeHasAmount)} to ${shown(afterAmount, afterHasAmount)}.`);
      }
    }
    const beforeItem = line?.SalesItemLineDetail?.ItemRef?.value;
    const afterItem = after?.SalesItemLineDetail?.ItemRef?.value;
    if (beforeItem != null && String(beforeItem) !== String(afterItem ?? '')) {
      linesUnchanged = false;
      codeReasons.push(`Line ${id} item changed from ${beforeItem} to ${afterItem ?? 'none'}.`);
    }
  }
  for (const change of expected.lines) {
    const after = savedById.get(change.lineId);
    const code = after?.SalesItemLineDetail?.TaxCodeRef?.value;
    if (code !== change.taxCode) codeReasons.push(`Line ${change.lineId} tax code is ${code ?? 'none'}, expected ${change.taxCode}.`);
  }
  const amountReasons: string[] = [];
  if (savedTotalTax == null || Math.abs(savedTotalTax - expected.totalTax) > 0.01) {
    amountReasons.push(`Saved TotalTax ${savedTotalTax ?? 'missing'} does not match expected ${expected.totalTax}.`);
  }
  const reasons = [...codeReasons, ...amountReasons];
  const status = !reasons.length ? 'ok' : codeReasons.length ? 'tax_code_changed' : 'tax_mismatch';
  return { ok: status === 'ok', status, reasons, savedTaxCodeId, savedRateIds: rates.savedRateIds, savedTotalTax, taxReviewStatus, linesUnchanged };
}

function linkedTxnCanon(value: unknown): string {
  const list = Array.isArray(value) ? value : [];
  const sorted = [...list].sort((a, b) => {
    const left = a && typeof a === 'object' ? a as { TxnId?: unknown; TxnType?: unknown } : {};
    const right = b && typeof b === 'object' ? b as { TxnId?: unknown; TxnType?: unknown } : {};
    const leftKey = `${String(left.TxnType ?? '')}\0${String(left.TxnId ?? '')}`;
    const rightKey = `${String(right.TxnType ?? '')}\0${String(right.TxnId ?? '')}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return canonicalJson(sorted);
}

/** Post-write check for an invoice line update. totalTax may be 0. TotalAmt is the invoice total. */
export function inspectSavedInvoiceTotals(json: unknown, expected: { totalTax: number; totalAmt: number; itemChanges?: { lineId: string; itemId: string; previousAccountId: string | null }[]; keepLinkedTxn?: boolean; txnDate?: string }, prior: unknown): SavedTaxInspection {
  const saved = invoiceEntity(json);
  const before = invoiceEntity(prior);
  const detail = saved?.TxnTaxDetail || {};
  const priorDetail = before?.TxnTaxDetail || {};
  const savedTaxCodeId = savedTaxCode(json);
  const priorCodeRaw = priorDetail?.TxnTaxCodeRef?.value;
  const priorTaxCodeId = priorCodeRaw == null || String(priorCodeRaw).trim() === '' ? null : String(priorCodeRaw);
  const totalRaw = detail.TotalTax;
  const savedTotalTax = totalRaw == null || totalRaw === '' || !Number.isFinite(Number(totalRaw)) ? null : Math.round(Number(totalRaw) * 100) / 100;
  const amountRaw = saved?.TotalAmt;
  const savedTotalAmt = amountRaw == null || amountRaw === '' || !Number.isFinite(Number(amountRaw)) ? null : Math.round(Number(amountRaw) * 100) / 100;
  const taxReviewStatus = typeof detail.TaxReviewStatus === 'string' && detail.TaxReviewStatus ? detail.TaxReviewStatus : null;
  const priorReview = typeof priorDetail.TaxReviewStatus === 'string' ? priorDetail.TaxReviewStatus : '';
  const codeReasons: string[] = [];
  if (!priorTaxCodeId || savedTaxCodeId !== priorTaxCodeId) {
    codeReasons.push(`TxnTaxCodeRef changed from ${priorTaxCodeId ?? 'none'} to ${savedTaxCodeId ?? 'none'}.`);
  }
  if (taxReviewStatus === 'AST_TAX_OVERRIDE' && !(expected.keepLinkedTxn && priorReview === 'AST_TAX_OVERRIDE')) {
    codeReasons.push(expected.keepLinkedTxn ? 'TaxReviewStatus became AST_TAX_OVERRIDE.' : 'TaxReviewStatus is AST_TAX_OVERRIDE.');
  }
  if (priorDetail.UseAutomatedSalesTax === false && detail.UseAutomatedSalesTax === true) {
    codeReasons.push('UseAutomatedSalesTax was turned on.');
  }
  const rates = rateDriftReason(priorDetail, detail);
  if (rates.reason) codeReasons.push(rates.reason);
  const priorLines: any[] = Array.isArray(before?.Line) ? before.Line : [];
  const savedLines: any[] = Array.isArray(saved?.Line) ? saved.Line : [];
  const lineReasons = missingInvoiceLines(priorLines, savedLines);
  const savedById = new Map(savedLines.filter((line) => line?.Id != null && String(line.Id) !== '').map((line) => [String(line.Id), line]));
  for (const change of expected.itemChanges || []) {
    const after = savedById.get(change.lineId);
    const item = after?.SalesItemLineDetail?.ItemRef?.value;
    const account = after?.SalesItemLineDetail?.ItemAccountRef?.value;
    if (String(item ?? '') !== change.itemId) lineReasons.push(`Line ${change.lineId} item is ${item ?? 'none'}, expected ${change.itemId}.`);
    if (change.previousAccountId && String(account ?? '') === String(change.previousAccountId)) {
      lineReasons.push(`Line ${change.lineId} still posts to account ${change.previousAccountId}.`);
    }
  }
  const amountReasons: string[] = [];
  if (savedTotalTax == null || Math.abs(savedTotalTax - expected.totalTax) > 0.01) {
    amountReasons.push(`Saved TotalTax ${savedTotalTax ?? 'missing'} does not match expected ${expected.totalTax}.`);
  }
  if (savedTotalAmt == null || Math.abs(savedTotalAmt - expected.totalAmt) > 0.01) {
    amountReasons.push(`Saved total ${savedTotalAmt ?? 'missing'} does not match expected ${expected.totalAmt}.`);
  }
  if (expected.keepLinkedTxn) {
    const priorTaxRaw = priorDetail.TotalTax;
    const priorTax = priorTaxRaw == null || priorTaxRaw === '' || !Number.isFinite(Number(priorTaxRaw)) ? null : Math.round(Number(priorTaxRaw) * 100) / 100;
    const priorAmtRaw = before?.TotalAmt;
    const priorAmt = priorAmtRaw == null || priorAmtRaw === '' || !Number.isFinite(Number(priorAmtRaw)) ? null : Math.round(Number(priorAmtRaw) * 100) / 100;
    if (priorTax == null || savedTotalTax == null || priorTax !== savedTotalTax) {
      amountReasons.push(`TotalTax changed from ${priorTax ?? 'missing'} to ${savedTotalTax ?? 'missing'}.`);
    }
    if (priorAmt == null || savedTotalAmt == null || priorAmt !== savedTotalAmt) {
      amountReasons.push(`TotalAmt changed from ${priorAmt ?? 'missing'} to ${savedTotalAmt ?? 'missing'}.`);
    }
    if (linkedTxnCanon(before?.LinkedTxn) !== linkedTxnCanon(saved?.LinkedTxn)) amountReasons.push('LinkedTxn changed.');
    const savedDate = typeof saved?.TxnDate === 'string' ? saved.TxnDate.slice(0, 10) : '';
    if (!expected.txnDate || savedDate !== expected.txnDate) {
      amountReasons.push(`Saved TxnDate is ${savedDate || 'missing'}, expected ${expected.txnDate || 'missing'}.`);
    }
  }
  const reasons = [...codeReasons, ...lineReasons, ...amountReasons];
  const status = !reasons.length ? 'ok' : codeReasons.length || lineReasons.length ? 'tax_code_changed' : 'tax_mismatch';
  return { ok: status === 'ok', status, reasons, savedTaxCodeId, savedRateIds: rates.savedRateIds, savedTotalTax, taxReviewStatus, linesUnchanged: lineReasons.length === 0 };
}

function lineTypeCounts(lines: any[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const type = String(line?.DetailType || 'unknown');
    counts.set(type, (counts.get(type) || 0) + 1);
  }
  return counts;
}

/** A sparse Line array replaces every line, so a missing id or a dropped type means a line was deleted. */
function missingInvoiceLines(prior: any[], saved: any[]): string[] {
  const reasons: string[] = [];
  if (saved.length < prior.length) {
    reasons.push(`Saved invoice has ${saved.length} lines; the update started with ${prior.length}. A line disappeared.`);
  }
  const before = lineTypeCounts(prior);
  const after = lineTypeCounts(saved);
  for (const [type, count] of before) {
    const kept = after.get(type) || 0;
    if (kept < count) reasons.push(`${type} lines dropped from ${count} to ${kept}.`);
  }
  const savedIds = new Set(saved.filter((line) => line?.Id != null && String(line.Id) !== '').map((line) => String(line.Id)));
  for (const line of prior) {
    if (line?.Id == null || String(line.Id) === '') continue;
    const id = String(line.Id);
    if (!savedIds.has(id)) reasons.push(`Line ${id} (${String(line.DetailType || 'line')}) disappeared.`);
  }
  return reasons;
}

/** Saved header TxnTaxCodeRef on an Invoice response, or null. */
export function savedTaxCode(json: unknown): string | null {
  const root = (json && typeof json === 'object' ? json : {}) as Record<string, any>;
  const entity = root.Invoice || root;
  const value = entity?.TxnTaxDetail?.TxnTaxCodeRef?.value;
  return typeof value === 'string' && value ? value : null;
}

export function parseSetLineTaxCodes(value: unknown): LineTaxCodeChange[] {
  if (!Array.isArray(value) || !value.length) throw new Error('setLineTaxCodes needs at least one line.');
  const seen = new Set<string>();
  return value.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`setLineTaxCodes[${index}] must be { lineId, taxCode }.`);
    const source = row as { lineId?: unknown; taxCode?: unknown };
    const lineId = qboId(source.lineId, `setLineTaxCodes[${index}].lineId`);
    const taxCode = String(source.taxCode ?? '').trim().toUpperCase();
    if (taxCode !== 'TAX' && taxCode !== 'NON') throw new Error(`setLineTaxCodes[${index}].taxCode must be TAX or NON.`);
    if (seen.has(lineId)) throw new Error(`setLineTaxCodes lists line ${lineId} more than once.`);
    seen.add(lineId);
    return { lineId, taxCode };
  });
}

/**
 * Contribution of one line to the invoice total.
 * QuickBooks stores DiscountLineDetail amounts as positive numbers and subtracts them.
 * GroupLineDetail amounts are part of the total.
 */
function chargeContribution(line: Record<string, any>): number {
  const type = String(line?.DetailType || '');
  if (type === 'SubTotalLineDetail' || type === 'DescriptionOnly') return 0;
  const amount = Number(line?.Amount);
  if (!Number.isFinite(amount)) return 0;
  if (type === 'DiscountLineDetail') return -Math.abs(amount);
  if (type === 'SalesItemLineDetail' || type === 'GroupLineDetail') return amount;
  return 0;
}

/** Reject a negative invoice total or a negative taxable subtotal. A smaller discount is allowed. */
export function assertInvoiceAmounts(lines: Array<Record<string, any>>): void {
  let total = 0;
  let taxable = 0;
  let sawTax = false;
  for (const line of lines) {
    total += chargeContribution(line);
    const type = String(line?.DetailType || '');
    if (type === 'SalesItemLineDetail' && line?.SalesItemLineDetail?.TaxCodeRef?.value === 'TAX') {
      const amount = Number(line?.Amount);
      if (Number.isFinite(amount)) {
        sawTax = true;
        taxable += amount;
      }
    }
  }
  total = Math.round(total * 100) / 100;
  taxable = Math.round(taxable * 100) / 100;
  if (total < -0.009) throw new Error(`Invoice total ${total} is negative. A discount must be smaller than the subtotal.`);
  if (sawTax && taxable < -0.009) throw new Error(`Taxable subtotal ${taxable} is negative.`);
}

function invoiceChargeSum(lines: Array<Record<string, any>>): number {
  const sum = lines.reduce((total, line) => total + chargeContribution(line), 0);
  return Math.round(sum * 100) / 100;
}

export function invoiceLineUpdateBody(args: Record<string, unknown>): Record<string, unknown> {
  const invoice = args.liveInvoice && typeof args.liveInvoice === 'object' ? (args.liveInvoice as Record<string, unknown>) : null;
  if (!invoice) throw new Error('Invoice line update needs the live invoice.');
  const edits = parsedSalesLines(args);
  const forced = forceTaxableTokens(args);
  const existing = Array.isArray(invoice.Line) ? (invoice.Line as Record<string, any>[]) : [];
  let salesIndex = -1;
  const used = new Set<string>();
  const additions = edits.filter((row) => !row.lineId).map((row) => row.line);
  const next: Record<string, unknown>[] = [];
  let added = false;
  const pushAdditions = () => {
    if (added) return;
    for (const line of additions) {
      const row = line as { Amount?: unknown; SalesItemLineDetail?: { Qty?: unknown; UnitPrice?: unknown } };
      assertQtyTimesPrice(row.SalesItemLineDetail?.Qty, row.SalesItemLineDetail?.UnitPrice, row.Amount, 'new');
    }
    next.push(...additions);
    added = true;
  };
  for (const line of existing) {
    const type = String(line?.DetailType || '');
    if (type === 'SubTotalLineDetail') {
      pushAdditions();
      next.push(copyInvoiceLine(line, null));
      continue;
    }
    if (type === 'SalesItemLineDetail') {
      salesIndex += 1;
      const id = line?.Id == null ? '' : String(line.Id);
      const edit = id ? edits.find((row) => row.lineId === id) : undefined;
      const forceTax = lineForcedTaxable(forced, salesIndex, id || null);
      if (!edit || !id) {
        next.push(copyInvoiceLine(line, forceTax ? 'TAX' : null));
        continue;
      }
      used.add(id);
      const detail = { ...(line.SalesItemLineDetail || {}) } as Record<string, any>;
      const builtDetail = (edit.line.SalesItemLineDetail || {}) as Record<string, any>;
      const previousItem = detail.ItemRef?.value;
      const nextItem = builtDetail.ItemRef?.value;
      detail.ItemRef = builtDetail.ItemRef;
      if (edit.quantityProvided) detail.Qty = builtDetail.Qty;
      if (edit.unitPriceProvided) detail.UnitPrice = builtDetail.UnitPrice;
      else if (Number(detail.Qty)) detail.UnitPrice = edit.amount / Number(detail.Qty);
      if (previousItem != null && String(previousItem) !== String(nextItem ?? '')) delete detail.ItemAccountRef;
      if (builtDetail.TaxCodeRef) detail.TaxCodeRef = builtDetail.TaxCodeRef;
      if (forceTax) detail.TaxCodeRef = { value: 'TAX' };
      assertQtyTimesPrice(detail.Qty, detail.UnitPrice, edit.amount, id);
      const out: Record<string, unknown> = {
        Id: id,
        Amount: edit.amount,
        DetailType: 'SalesItemLineDetail',
        SalesItemLineDetail: detail,
      };
      if (line.LineNum != null) out.LineNum = line.LineNum;
      const description = typeof edit.line.Description === 'string' ? edit.line.Description : line.Description;
      if (typeof description === 'string') out.Description = description;
      next.push(out);
      continue;
    }
    next.push(copyInvoiceLine(line, null));
  }
  pushAdditions();
  for (const edit of edits) {
    if (edit.lineId && !used.has(edit.lineId)) throw new Error(`Invoice ${String(invoice.Id ?? '')} has no line ${edit.lineId}.`);
  }
  assertInvoiceAmounts(next as Array<Record<string, any>>);
  const lineSum = invoiceChargeSum(next as Array<Record<string, any>>);
  const expectedTotal = moneyAllowZero(args.expectedTotal, 'expectedTotal');
  const expectedTotalTax = moneyAllowZero(args.expectedTotalTax, 'expectedTotalTax');
  if (Math.abs(Math.round((lineSum + expectedTotalTax) * 100) / 100 - expectedTotal) > 0.01) {
    throw new Error(`Line sum ${lineSum} plus tax ${expectedTotalTax} is not expected total ${expectedTotal}.`);
  }
  for (const line of next) {
    if (line.DetailType === 'SubTotalLineDetail') line.Amount = lineSum;
  }
  const detail = (invoice.TxnTaxDetail || {}) as { TxnTaxCodeRef?: { value?: unknown } };
  const taxCodeId = detail.TxnTaxCodeRef?.value;
  if (taxCodeId == null || String(taxCodeId).trim() === '') throw new Error(`Invoice ${String(invoice.Id ?? '')} has no TxnTaxCodeRef to keep.`);
  return {
    Id: qboId(invoice.Id, 'Id'),
    sparse: true,
    Line: next,
    TxnTaxDetail: heldTaxDetail(String(taxCodeId)),
    ...liveShipFields(invoice),
  };
}

function itemChangesFromUpdate(invoice: Record<string, unknown>, body: Record<string, unknown>): { lineId: string; itemId: string; previousAccountId: string | null }[] {
  const prior = new Map((Array.isArray(invoice.Line) ? invoice.Line as Record<string, any>[] : [])
    .filter((line) => line?.DetailType === 'SalesItemLineDetail' && line?.Id != null)
    .map((line) => [String(line.Id), line]));
  const next = Array.isArray(body.Line) ? body.Line as Record<string, any>[] : [];
  const changes: { lineId: string; itemId: string; previousAccountId: string | null }[] = [];
  for (const line of next) {
    if (line?.DetailType !== 'SalesItemLineDetail' || line.Id == null) continue;
    const before = prior.get(String(line.Id));
    if (!before) continue;
    const previousItem = before.SalesItemLineDetail?.ItemRef?.value;
    const nextItem = line.SalesItemLineDetail?.ItemRef?.value;
    if (previousItem == null || String(previousItem) === String(nextItem ?? '')) continue;
    const previousAccount = before.SalesItemLineDetail?.ItemAccountRef?.value;
    changes.push({ lineId: String(line.Id), itemId: String(nextItem ?? ''), previousAccountId: previousAccount == null ? null : String(previousAccount) });
  }
  return changes;
}

function buildInvoiceLineUpdate(args: Record<string, unknown>, id: string, syncToken: string | undefined, noteText: string | undefined): QboPlan {
  if (!syncToken) throw new Error('An invoice line update needs syncToken: the SyncToken you read.');
  if (noteText) throw new Error('An invoice line update cannot be combined with privateNote.');
  if (Array.isArray(args.setLineTaxCodes)) throw new Error('An invoice line update cannot be combined with setLineTaxCodes.');
  if (Array.isArray(args.retaxLineIds)) throw new Error('An invoice line update cannot be combined with retaxLineIds.');
  const expectedTotal = moneyAllowZero(args.expectedTotal, 'expectedTotal');
  const expectedTotalTax = moneyAllowZero(args.expectedTotalTax, 'expectedTotalTax');
  const live = args.liveInvoice && typeof args.liveInvoice === 'object' ? (args.liveInvoice as Record<string, unknown>) : null;
  const built = live ? invoiceLineUpdateBody(args) : null;
  const body = built ? { ...built, SyncToken: syncToken } : null;
  const itemChanges = live && built ? itemChangesFromUpdate(live, built) : [];
  return {
    tool: 'qbo_invoice',
    entity: 'Invoice',
    action: 'update',
    path: '/invoice',
    body,
    read: { path: `/invoice/${id}`, apply: 'invoiceLines' },
    changes: { expectedSyncToken: syncToken, lines: args.lines, expectedTotal, expectedTotalTax, forceTaxableLineIds: args.forceTaxableLineIds },
    expectInvoiceTotals: { totalTax: expectedTotalTax, totalAmt: expectedTotal, ...(itemChanges.length ? { itemChanges } : {}) },
  };
}

/**
 * Sparse update that resends the full Line array and changes only TaxCodeRef on the named lines.
 * TxnTaxCodeRef is the code already on the invoice. UseAutomatedSalesTax false is resent when the
 * invoice was saved that way. BillAddr, ShipAddr, ShipFromAddr, the customer, and the dates are
 * resent as read. TotalTax is not sent; QuickBooks computes it, and 0 is a valid expected total.
 */
export function setLineTaxInvoiceBody(invoice: Record<string, unknown>, changes: LineTaxCodeChange[]): Record<string, unknown> {
  const lines = Array.isArray(invoice.Line) ? (invoice.Line as Record<string, any>[]) : [];
  const wanted = new Map(changes.map((change) => [change.lineId, change.taxCode]));
  const id = String(invoice.Id ?? '');
  for (const lineId of wanted.keys()) {
    const line = lines.find((row) => String(row?.Id ?? '') === lineId);
    if (!line) throw new Error(`Invoice ${id} has no line ${lineId}.`);
    if (line.DetailType !== 'SalesItemLineDetail') throw new Error(`Invoice ${id} line ${lineId} is not a sales line.`);
  }
  const outLines = lines.map((line) => copyInvoiceLine(line, wanted.get(String(line?.Id ?? '')) || null));
  const detail = (invoice.TxnTaxDetail || {}) as { TxnTaxCodeRef?: { value?: unknown }; UseAutomatedSalesTax?: unknown };
  const taxCodeId = detail.TxnTaxCodeRef?.value;
  if (taxCodeId == null || String(taxCodeId).trim() === '') throw new Error(`Invoice ${id} has no TxnTaxCodeRef to keep.`);
  const body: Record<string, unknown> = {
    Id: qboId(invoice.Id, 'Id'),
    sparse: true,
    Line: outLines,
    TxnTaxDetail: heldTaxDetail(String(taxCodeId)),
  };
  if (invoice.CustomerRef && typeof invoice.CustomerRef === 'object') body.CustomerRef = { ...(invoice.CustomerRef as Record<string, unknown>) };
  if (typeof invoice.TxnDate === 'string' && invoice.TxnDate) body.TxnDate = invoice.TxnDate;
  if (typeof invoice.DueDate === 'string' && invoice.DueDate) body.DueDate = invoice.DueDate;
  const bill = addressAsRead(invoice.BillAddr);
  const ship = addressAsRead(invoice.ShipAddr);
  const shipFrom = addressAsRead(invoice.ShipFromAddr);
  if (bill) body.BillAddr = bill;
  if (ship) body.ShipAddr = ship;
  if (shipFrom) body.ShipFromAddr = shipFrom;
  return body;
}

function copyInvoiceLine(line: Record<string, any>, taxCode: 'TAX' | 'NON' | null): Record<string, unknown> {
  const detailName = typeof line.DetailType === 'string' ? line.DetailType : '';
  const source = detailName && line[detailName] && typeof line[detailName] === 'object' ? { ...line[detailName] } : null;
  if (taxCode && source && detailName === 'SalesItemLineDetail') source.TaxCodeRef = { value: taxCode };
  const out: Record<string, unknown> = { DetailType: line.DetailType };
  if (line.Id != null && String(line.Id) !== '') out.Id = String(line.Id);
  if (line.LineNum != null) out.LineNum = line.LineNum;
  if (line.Amount != null) out.Amount = line.Amount;
  if (typeof line.Description === 'string') out.Description = line.Description;
  if (source && detailName) out[detailName] = source;
  return out;
}

function buildInvoiceSetLineTax(
  args: Record<string, unknown>,
  id: string | undefined,
  syncToken: string | undefined,
  hasLines: boolean,
  noteText: string | undefined,
  retax: unknown[] | null
): QboPlan {
  if (!id) throw new Error('setLineTaxCodes is only for an invoice update.');
  if (!syncToken) throw new Error('setLineTaxCodes needs syncToken: the SyncToken you read.');
  if (hasLines) throw new Error('setLineTaxCodes cannot be combined with lines. The lines are resent from the live invoice.');
  if (noteText) throw new Error('setLineTaxCodes cannot be combined with privateNote.');
  if (retax) throw new Error('setLineTaxCodes cannot be combined with retaxLineIds.');
  if (args.totalTax !== undefined && args.totalTax !== null && args.totalTax !== '') {
    throw new Error('setLineTaxCodes cannot be combined with totalTax. Pass expectedTotalTax for the check. 0 is allowed.');
  }
  for (const key of ['customerId', 'txnDate', 'dueDate', 'customerMemo', 'docNumber', 'txnTaxCodeId']) {
    if (args[key] !== undefined && args[key] !== '') throw new Error(`setLineTaxCodes cannot be combined with ${key}. The saved customer, dates, and tax code are kept.`);
  }
  const changes = parseSetLineTaxCodes(args.setLineTaxCodes);
  const totalTax = moneyAllowZero(args.expectedTotalTax, 'expectedTotalTax');
  const live = args.liveInvoice && typeof args.liveInvoice === 'object' ? (args.liveInvoice as Record<string, unknown>) : null;
  const body = live ? { ...setLineTaxInvoiceBody(live, changes), SyncToken: syncToken } : null;
  return {
    tool: 'qbo_invoice',
    entity: 'Invoice',
    action: 'update',
    path: '/invoice',
    body,
    read: { path: `/invoice/${id}`, apply: 'setLineTax' },
    changes: { expectedSyncToken: syncToken, setLineTaxCodes: changes, expectedTotalTax: totalTax },
    expectLineTax: { totalTax, lines: changes },
  };
}

/**
 * qbo_invoice retaxLineIds: re-save an existing invoice so Automated Sales Tax recomputes it on the
 * given header code with NO TotalTax override. Invoice reads show each line's TaxClassificationRef
 * from the item's current class (39144 line 3 read EUC-99990202 right after the item fix, with the
 * invoice unchanged), but the saved TxnTaxDetail (TaxLine amounts, NetAmountTaxable, TotalTax) is not
 * recalculated until the invoice is saved again. This resends the full Line array as read (sparse:true,
 * so addresses, memo and notes stay) with TaxCodeRef TAX on the listed lines. Dropping their
 * TaxClassificationRef is harmless and defensive: QuickBooks takes the class from the item either way,
 * and this avoids resending a stale value. ShipAddr/ShipFromAddr are
 * resent as read. The handler shows the body on preview from a live read; confirm rebuilds it from its
 * own read and refuses a SyncToken change.
 */
function buildInvoiceRetax(args: Record<string, unknown>, id: string | undefined, syncToken: string | undefined, hasLines: boolean, note: string | undefined): QboPlan {
  if (!id) throw new Error('retaxLineIds is only for an invoice update.');
  if (!syncToken) throw new Error('retaxLineIds needs syncToken: the SyncToken you read.');
  if (hasLines) throw new Error('retaxLineIds cannot be combined with lines; the lines are resent from the live invoice.');
  if (note) throw new Error('retaxLineIds cannot be combined with privateNote.');
  if (args.totalTax !== undefined && args.totalTax !== null && args.totalTax !== '') throw new Error('retaxLineIds cannot be combined with totalTax; the point is to let QuickBooks compute the tax.');
  for (const key of ['customerId', 'txnDate', 'dueDate', 'customerMemo', 'docNumber']) {
    if (args[key] !== undefined && args[key] !== '') throw new Error(`retaxLineIds cannot be combined with ${key}.`);
  }
  const lineIds = (args.retaxLineIds as unknown[]).map((value, index) => qboId(value, `retaxLineIds[${index}]`));
  if (!lineIds.length) throw new Error('retaxLineIds needs at least one line id.');
  const txnTaxCodeId = qboId(args.txnTaxCodeId, 'txnTaxCodeId');
  const live = args.liveInvoice && typeof args.liveInvoice === 'object' ? (args.liveInvoice as Record<string, unknown>) : null;
  const body = live ? { ...retaxInvoiceBody(live, lineIds, txnTaxCodeId), SyncToken: syncToken } : null;
  return {
    tool: 'qbo_invoice',
    entity: 'Invoice',
    action: 'update',
    path: '/invoice',
    body,
    read: { path: `/invoice/${id}`, apply: 'retaxLines' },
    changes: { expectedSyncToken: syncToken, retaxLineIds: lineIds, txnTaxCodeId },
    expectTaxCode: txnTaxCodeId,
    expectNetAmountTaxable: 'body',
  };
}

/** Sparse retax body from a live invoice. Throws when a listed line is missing or the invoice has no ShipFromAddr. */
export function retaxInvoiceBody(invoice: Record<string, unknown>, lineIds: string[], txnTaxCodeId: string): Record<string, unknown> {
  const lines = Array.isArray(invoice.Line) ? (invoice.Line as Record<string, any>[]) : [];
  // A sparse Line array replaces every line, so a line type this body does not resend would be deleted.
  const other = lines.filter((line) => line?.DetailType !== 'SalesItemLineDetail' && line?.DetailType !== 'SubTotalLineDetail');
  if (other.length) {
    throw new Error(`Invoice ${String(invoice.Id ?? '')} has ${other.map((line) => line?.DetailType || 'unknown').join(', ')} lines; retax resends only sales lines and would delete them. Nothing was posted.`);
  }
  const sales = lines.filter((line) => line?.DetailType === 'SalesItemLineDetail');
  for (const lineId of lineIds) {
    if (!sales.some((line) => String(line.Id) === lineId)) throw new Error(`Invoice ${String(invoice.Id ?? '')} has no sales line ${lineId}.`);
  }
  const shipFrom = addressArg(invoice.ShipFromAddr);
  if (!shipFrom) throw new Error(`Invoice ${String(invoice.Id ?? '')} has no ShipFromAddr; QuickBooks would source the tax from the company address.`);
  const ship = addressArg(invoice.ShipAddr);
  const outLines = sales.map((line) => {
    const detail = { ...(line.SalesItemLineDetail || {}) } as Record<string, any>;
    const retaxed = lineIds.includes(String(line.Id));
    if (retaxed) {
      detail.TaxCodeRef = { value: 'TAX' };
      delete detail.TaxClassificationRef;
    } else if (!detail.TaxClassificationRef || !detail.TaxClassificationRef.value) {
      delete detail.TaxClassificationRef;
    }
    const out: Record<string, unknown> = { Id: String(line.Id), LineNum: line.LineNum, Amount: line.Amount, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: detail };
    if (typeof line.Description === 'string') out.Description = line.Description;
    return out;
  });
  const body: Record<string, unknown> = {
    Id: qboId(invoice.Id, 'Id'),
    sparse: true,
    Line: outLines,
    TxnTaxDetail: heldTaxDetail(txnTaxCodeId),
    ShipFromAddr: shipFrom,
  };
  if (ship) body.ShipAddr = ship;
  return body;
}

/** Payload that requestid is derived from. Includes the read, so a retry of the same change matches. */
export function idempotencyPayload(plan: QboPlan): unknown {
  return {
    tool: plan.tool,
    path: plan.path,
    operation: plan.operation || null,
    body: plan.body,
    read: plan.read || null,
    changes: plan.changes || null,
  };
}
