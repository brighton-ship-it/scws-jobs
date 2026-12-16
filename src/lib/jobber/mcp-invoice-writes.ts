/**
 * Invoice writes for the MCP gateway.
 *
 * Schema (do not invent a second shape):
 * - invoiceCreate(input: InvoiceCreateInput!) and
 *   invoiceEdit(invoiceId: EncodedId!, input: InvoiceEditInput!)
 *   were validated against Jobber's live schema on 2026-09-24 at API version
 *   2026-05-12 (getjobber-cli write-redesign). Jobber's changelog between this
 *   app's pin (2025-04-16) and 2026-05-12 is additive enum values only.
 * - invoiceCreate requires clientId, dueDetails, tax.taxCalculationMethod
 *   (EXCLUSIVE | INCLUSIVE), and a non-empty lineItems list (name at minimum).
 *   jobId is an accepted optional argument. issuedDate is omitted so the
 *   create stays unissued.
 * - taxRateId is NOT a field of InvoiceCreateInput. A live create on
 *   2026-12-08 returned: Variable $input of type InvoiceCreateInput! was
 *   provided invalid value for taxRateId (Field is not defined on
 *   InvoiceCreateInput). The rate goes on the nested tax input:
 *   tax: { taxCalculationMethod, taxRateId }. TaxInputType requires
 *   taxCalculationMethod and optionally taxRateId (list_tax_rates id).
 * - Client Hub card and ACH, and allowPartialPayments, are sent on create
 *   when the caller sets them (same names as InvoiceEditInput, except card
 *   and ACH use the allowClientHub* names). If Jobber says one of those
 *   three is not defined on InvoiceCreateInput, that field is removed and
 *   create is retried. issuedDate is still omitted, so the retry cannot
 *   issue the invoice. A follow-up invoiceEdit is not used for this.
 * - invoiceEdit of taxRateId or those payment settings on an invoice with
 *   no issuedDate has issued the draft (issuedDate set, status
 *   awaiting_payment, due the same day): invoices 6039 and 6041 on
 *   2026-11-09, and 6165 on 2026-12-08. Message-only edits did not.
 *   edit_invoice therefore refuses those fields while issuedDate is empty.
 *   The same fields may still be edited after the invoice is already issued.
 * - InvoiceCreationLineItemInput does not define saveToProductsAndServices.
 *   A live invoiceCreate on the 2025-04-16 pin rejects that field
 *   ("Field is not defined on InvoiceCreationLineItemInput"). Quote create
 *   lines (QuoteCreateLineItemAttributes) and job create lines
 *   (JobCreateLineItemAttributes) still require it. Quote edit lines
 *   (QuoteEditLineItemAttributes) do not have it; this gateway adds quote
 *   lines with quoteCreateLineItems, not quoteEditLineItems.
 * - InvoiceEditInput does not take line items. A live invoiceEdit on
 *   2025-04-16 was rejected: lineItemsToEdit is not defined on
 *   InvoiceEditInput. Line adds, edits, and deletes use separate mutations,
 *   confirmed by unauthenticated introspection on 2026-12-16. The input and
 *   payload fields were identical on 2023-11-15, 2025-01-20, 2025-04-16
 *   (this gateway's pin), 2026-05-12, and 2026-11-26:
 *   invoiceCreateLineItems(invoiceId, input: { lineItems }),
 *   invoiceEditLineItems(invoiceId, input: { lineItems }),
 *   invoiceDeleteLineItems(invoiceId, input: { lineItemIds }).
 *   InvoiceCreateLineItemLineItemInput requires name, quantity, unitPrice,
 *   and saveToProductsAndServices (this gateway always sends false).
 *   InvoiceEditLineItemLineItemInput requires lineItemId and has no
 *   saveToProductsAndServices. No real invoice was edited to confirm whether
 *   these mutations set issuedDate. edit_invoice re-reads and fails if the
 *   invoice leaves draft.
 * - taxRateId, allowClientHubCreditCardPayments, allowClientHubAchPayments,
 *   allowPartialPayments, and message are on InvoiceEditInput in that
 *   introspection. edit_invoice maps allowCardPayments, allowAchPayments,
 *   and allowPartialPayments onto those three fields, and passes message
 *   through. They are invoice settings / client copy, not a charge. This
 *   module never records or collects a payment.
 * - create_invoice_draft requires a customer-facing message (same field on
 *   InvoiceCreateInput) so drafts always include a client message.
 * - invoiceMarkAsSent exists and only flags the record, but this module
 *   never calls it. invoiceSend is gone. Nothing here emails or texts.
 */

import {
  assertNoJobberErrors,
  jobberGraphql,
  jobberUserErrors,
} from './client.ts';
import { getInvoice, normalizeInvoiceStatus, type JobberInvoiceSummary } from './mcp-invoices.ts';
import { getJob } from './mcp-jobs.ts';
import type { JobberDeps } from './quotes.ts';
import {
  AIR_ROTARY_FOOTAGE_NAME,
  BT2_LABOR_NAME,
  MOBILIZATION_NAME,
  MUD_ROTARY_FOOTAGE_NAME,
  TANK_SWAP_LABOR_NAME,
} from './shop-book.ts';

export const INVOICE_TAX_METHODS = ['EXCLUSIVE', 'INCLUSIVE'] as const;
export type InvoiceTaxMethod = (typeof INVOICE_TAX_METHODS)[number];

/** Argument names that would send, flag sent, record, or collect. Not settings. */
export const REJECTED_INVOICE_ACTION_FIELDS = [
  'recordPayment',
  'collectPayment',
  'sendInvoice',
  'markInvoiceSent',
  'markAsSent',
  'emailInvoice',
  'textInvoice',
] as const;

const DELIVERY_MUTATION =
  /invoiceMarkAsSent|invoiceSend|sendInvoice|quoteSend|emailCreate|\bsms\b|clientHubMessage|workObjectSend|transitionQuoteTo/i;

/**
 * Payment settings copied onto InvoiceCreateInput. Card and ACH use the
 * InvoiceEditInput names. allowPartialPayments is the same on both inputs
 * in the 2025-01-20 InvoiceEditInput introspection; it is not on the public
 * quote create input. If a live InvoiceCreateInput rejects one of these,
 * create drops that field and retries. taxRateId is not in this list: it
 * belongs inside tax, and dropping it would recreate a $0-tax draft.
 */
export const INVOICE_CREATE_PAYMENT_FIELDS = [
  'allowClientHubCreditCardPayments',
  'allowClientHubAchPayments',
  'allowPartialPayments',
] as const;

export type InvoiceCreatePaymentField = (typeof INVOICE_CREATE_PAYMENT_FIELDS)[number];

const INVOICE_EDIT = `
  mutation McpInvoiceEdit($invoiceId: EncodedId!, $input: InvoiceEditInput!) {
    invoiceEdit(invoiceId: $invoiceId, input: $input) {
      invoice { id invoiceNumber invoiceStatus subject message }
      userErrors { message path }
    }
  }
`;

const INVOICE_CREATE = `
  mutation McpInvoiceCreate($input: InvoiceCreateInput!) {
    invoiceCreate(input: $input) {
      invoice { id invoiceNumber invoiceStatus subject message }
      userErrors { message path }
    }
  }
`;

/**
 * Live schema 2025-04-16 (and the other versions checked on 2026-12-16).
 * input is InvoiceCreateLineItemsLineItemsInput. requireReferralCreditToFit
 * is omitted so the default false is left alone. saveToProductsAndServices
 * is required on each line and is always false.
 */
export const INVOICE_CREATE_LINE_ITEMS = `
  mutation McpInvoiceCreateLineItems($invoiceId: EncodedId!, $input: InvoiceCreateLineItemsLineItemsInput!) {
    invoiceCreateLineItems(invoiceId: $invoiceId, input: $input) {
      createdLineItems { id name }
      userErrors { message path }
    }
  }
`;

/** InvoiceEditLineItemLineItemInput. Only fields the caller passed are sent. */
export const INVOICE_EDIT_LINE_ITEMS = `
  mutation McpInvoiceEditLineItems($invoiceId: EncodedId!, $input: InvoiceEditLineItemsLineItemsInput!) {
    invoiceEditLineItems(invoiceId: $invoiceId, input: $input) {
      modifiedLineItems { id name }
      userErrors { message path }
    }
  }
`;

/** InvoiceDeleteLineItemsInput.lineItemIds. Referral-credit flag is omitted. */
export const INVOICE_DELETE_LINE_ITEMS = `
  mutation McpInvoiceDeleteLineItems($invoiceId: EncodedId!, $input: InvoiceDeleteLineItemsInput!) {
    invoiceDeleteLineItems(invoiceId: $invoiceId, input: $input) {
      deletedLineItems { id name }
      userErrors { message path }
    }
  }
`;

const JOB_LINES = `
  query McpJobLinesForInvoice($id: EncodedId!) {
    job(id: $id) {
      id
      lineItems(first: 80) {
        nodes { name description quantity unitPrice taxable }
      }
    }
  }
`;

const JOB_LINES_NO_TAXABLE = `
  query McpJobLinesForInvoiceNoTaxable($id: EncodedId!) {
    job(id: $id) {
      id
      lineItems(first: 80) {
        nodes { name description quantity unitPrice }
      }
    }
  }
`;

export type InvoiceLineDraft = {
  name: string;
  description?: string;
  quantity: number;
  unitPrice: number;
  taxable: boolean;
  /** Sent only on invoiceCreateLineItems. invoiceCreate still omits it. */
  productOrServiceId?: string;
};

export type InvoiceLineUpdate = {
  lineItemId: string;
  name?: string;
  description?: string;
  quantity?: number;
  unitPrice?: number;
  taxable?: boolean;
};

type JobLineNode = {
  name?: string | null;
  description?: string | null;
  quantity?: number | null;
  unitPrice?: number | null;
  taxable?: boolean | null;
};

function graphql(query: string, variables: Record<string, unknown>, deps?: JobberDeps) {
  assertInvoiceWriteDoesNotDeliver(query);
  return jobberGraphql(query, variables, {
    token: deps?.token,
    fetchImpl: deps?.fetchImpl,
    env: deps?.env,
  });
}

export function assertInvoiceWriteDoesNotDeliver(query: string): void {
  if (DELIVERY_MUTATION.test(query)) {
    throw new Error('Invoice writes cannot send, mark sent, email, or text a client');
  }
}

export function invoiceLineItemsRequested(input: {
  addLineItems?: InvoiceLineDraft[];
  updateLineItems?: InvoiceLineUpdate[];
  removeLineItemIds?: string[];
}): boolean {
  return Boolean(input.addLineItems?.length || input.updateLineItems?.length || input.removeLineItemIds?.length);
}

export function assertNoInvoicePaymentOptions(args: Record<string, unknown>): void {
  const present = REJECTED_INVOICE_ACTION_FIELDS.filter((key) => key in args && args[key] != null);
  if (!present.length) return;
  throw new Error(
    `Unsupported: this gateway cannot send, mark sent, record, or collect a payment (${present.join(', ')}).`
  );
}

function linePayload(line: InvoiceLineDraft): Record<string, unknown> {
  const row: Record<string, unknown> = {
    name: line.name,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
    taxable: line.taxable,
  };
  if (line.description?.trim()) row.description = line.description.trim();
  // productOrServiceId is valid on invoiceCreateLineItems, not on
  // InvoiceCreationLineItemInput. invoiceCreate must not send it.
  return row;
}

export function buildInvoiceEditInput(input: {
  addLineItems?: InvoiceLineDraft[];
  updateLineItems?: InvoiceLineUpdate[];
  removeLineItemIds?: string[];
  message?: string | null;
  taxRateId?: string | null;
  allowCardPayments?: boolean | null;
  allowAchPayments?: boolean | null;
  allowPartialPayments?: boolean | null;
}): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  // InvoiceEditInput fields from the 2025-01-20 introspection, including message.
  if (typeof input.message === 'string') {
    attributes.message = input.message;
  }
  const taxRateId = input.taxRateId?.trim();
  if (taxRateId) attributes.taxRateId = taxRateId;
  if (typeof input.allowCardPayments === 'boolean') {
    attributes.allowClientHubCreditCardPayments = input.allowCardPayments;
  }
  if (typeof input.allowAchPayments === 'boolean') {
    attributes.allowClientHubAchPayments = input.allowAchPayments;
  }
  if (typeof input.allowPartialPayments === 'boolean') {
    attributes.allowPartialPayments = input.allowPartialPayments;
  }
  if ('issuedDate' in attributes) {
    throw new Error('Invoice edits must not set issuedDate');
  }
  if (!Object.keys(attributes).length && !invoiceLineItemsRequested(input)) {
    throw new Error(
      'edit_invoice needs message, taxRateId, allowCardPayments, allowAchPayments, allowPartialPayments, addLineItems, updateLineItems, or removeLineItemIds.'
    );
  }
  return attributes;
}

export function buildUnsentInvoiceCreateInput(input: {
  clientId: string;
  jobId: string;
  subject: string;
  message: string;
  lineItems: InvoiceLineDraft[];
  taxRateId?: string | null;
  taxCalculationMethod?: InvoiceTaxMethod;
  dueDate?: string | null;
  invoiceNet?: number | null;
  allowCardPayments?: boolean | null;
  allowAchPayments?: boolean | null;
  allowPartialPayments?: boolean | null;
}): Record<string, unknown> {
  if (!input.lineItems.length) {
    throw new Error('lineItems is required to create a Jobber invoice draft');
  }
  const message = input.message.trim();
  if (!message) {
    throw new Error('message is required (customer-facing client message on the invoice)');
  }
  const method = input.taxCalculationMethod || 'EXCLUSIVE';
  if (!INVOICE_TAX_METHODS.includes(method)) {
    throw new Error('taxCalculationMethod must be EXCLUSIVE or INCLUSIVE');
  }
  const dueDetails: Record<string, unknown> = {};
  if (input.dueDate?.trim()) dueDetails.dueDate = input.dueDate.trim();
  if (input.invoiceNet != null) dueDetails.invoiceNet = input.invoiceNet;
  const tax: Record<string, unknown> = { taxCalculationMethod: method };
  // TaxInputType.taxRateId. A top-level taxRateId is rejected:
  // "Field is not defined on InvoiceCreateInput".
  const taxRateId = input.taxRateId?.trim();
  if (taxRateId) tax.taxRateId = taxRateId;
  const attributes: Record<string, unknown> = {
    clientId: input.clientId,
    jobId: input.jobId,
    subject: input.subject,
    message,
    dueDetails,
    tax,
    lineItems: input.lineItems.map(linePayload),
  };
  if (typeof input.allowCardPayments === 'boolean') {
    attributes.allowClientHubCreditCardPayments = input.allowCardPayments;
  }
  if (typeof input.allowAchPayments === 'boolean') {
    attributes.allowClientHubAchPayments = input.allowAchPayments;
  }
  if (typeof input.allowPartialPayments === 'boolean') {
    attributes.allowPartialPayments = input.allowPartialPayments;
  }
  // Unissued draft. Never set issuedDate, and never call invoiceMarkAsSent.
  if ('issuedDate' in attributes || 'taxRateId' in attributes) {
    throw new Error('Invoice drafts must not set issuedDate or a top-level taxRateId');
  }
  return attributes;
}

/**
 * GraphQL-Ruby reports the bad key as
 * "invalid value for allowPartialPayments (Field is not defined on InvoiceCreateInput)".
 * Only the three payment fields may be stripped. taxRateId is nested and must not
 * be dropped or the draft is saved with $0 tax.
 */
export function invoiceCreatePaymentFieldRejected(message: string): InvoiceCreatePaymentField | null {
  const named = message.match(/invalid value for ([A-Za-z0-9_.]+)/);
  const field = (named?.[1] || '').split('.').pop() || '';
  if ((INVOICE_CREATE_PAYMENT_FIELDS as readonly string[]).includes(field)) {
    return field as InvoiceCreatePaymentField;
  }
  return null;
}

export function isUnissuedInvoice(invoice: { issuedDate?: string | null }): boolean {
  return !invoice.issuedDate;
}

export function assertInvoiceEditKeepsDraft(
  invoice: { id?: string; invoiceNumber?: string | number | null; issuedDate?: string | null },
  input: {
    taxRateId?: string | null;
    allowCardPayments?: boolean | null;
    allowAchPayments?: boolean | null;
    allowPartialPayments?: boolean | null;
  }
): void {
  if (!isUnissuedInvoice(invoice)) return;
  const financial: string[] = [];
  if (input.taxRateId?.trim()) financial.push('taxRateId');
  if (typeof input.allowCardPayments === 'boolean') financial.push('allowCardPayments');
  if (typeof input.allowAchPayments === 'boolean') financial.push('allowAchPayments');
  if (typeof input.allowPartialPayments === 'boolean') financial.push('allowPartialPayments');
  if (!financial.length) return;
  const label = invoice.invoiceNumber ?? invoice.id ?? 'draft';
  throw new Error(
    `Refusing to change ${financial.join(', ')} on unissued invoice ${label}. invoiceEdit of tax or Client Hub payment settings sets issuedDate and moves the draft to awaiting_payment. Set taxRateId, allowCardPayments, allowAchPayments, and allowPartialPayments on create_invoice_draft. A message-only edit does not issue the draft.`
  );
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

export function parseInvoiceLineDrafts(value: unknown, field: string): InvoiceLineDraft[] {
  if (!Array.isArray(value) || !value.length) {
    throw new Error(`${field} must be a non-empty array`);
  }
  return value.map((item, index) => {
    const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    const quantity = asFiniteNumber(row.quantity);
    const unitPrice = asFiniteNumber(row.unitPrice);
    if (!name) throw new Error(`${field}[${index}].name is required`);
    if (quantity == null || quantity <= 0) {
      throw new Error(`${field}[${index}].quantity must be a positive number`);
    }
    if (unitPrice == null) throw new Error(`${field}[${index}].unitPrice must be a number`);
    assertUnitPriceInCents(unitPrice, `${field}[${index}].unitPrice`);
    if (row.saveToProductsAndServices === true) {
      throw new Error(
        `${field}[${index}].saveToProductsAndServices cannot be true. Invoice lines do not create catalog items.`
      );
    }
    const productOrServiceId =
      typeof row.productOrServiceId === 'string' && row.productOrServiceId.trim()
        ? row.productOrServiceId.trim()
        : undefined;
    return {
      name,
      description: typeof row.description === 'string' ? row.description : undefined,
      quantity,
      unitPrice,
      taxable: row.taxable === false ? false : true,
      productOrServiceId,
    };
  });
}

const INVOICE_LINE_UPDATE_FIELDS = new Set([
  'lineItemId',
  'name',
  'description',
  'quantity',
  'unitPrice',
  'taxable',
]);

export function parseInvoiceLineUpdates(value: unknown): InvoiceLineUpdate[] {
  if (!Array.isArray(value) || !value.length) {
    throw new Error('updateLineItems must be a non-empty array');
  }
  return value.map((item, index) => {
    const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    for (const key of Object.keys(row)) {
      if (!INVOICE_LINE_UPDATE_FIELDS.has(key)) {
        throw new Error(`updateLineItems[${index}].${key} cannot be changed on an invoice line`);
      }
    }
    const lineItemId = typeof row.lineItemId === 'string' ? row.lineItemId.trim() : '';
    if (!lineItemId) throw new Error(`updateLineItems[${index}].lineItemId is required`);
    const update: InvoiceLineUpdate = { lineItemId };
    if (typeof row.name === 'string') {
      const name = row.name.trim();
      if (!name) throw new Error(`updateLineItems[${index}].name cannot be empty`);
      update.name = name;
    }
    if (typeof row.description === 'string') update.description = row.description;
    if ('quantity' in row && row.quantity != null && row.quantity !== '') {
      const quantity = asFiniteNumber(row.quantity);
      if (quantity == null || quantity <= 0) {
        throw new Error(`updateLineItems[${index}].quantity must be a positive number`);
      }
      update.quantity = quantity;
    }
    if ('unitPrice' in row && row.unitPrice != null && row.unitPrice !== '') {
      const unitPrice = asFiniteNumber(row.unitPrice);
      if (unitPrice == null) throw new Error(`updateLineItems[${index}].unitPrice must be a number`);
      assertUnitPriceInCents(unitPrice, `updateLineItems[${index}].unitPrice`);
      update.unitPrice = unitPrice;
    }
    if ('taxable' in row && row.taxable != null && row.taxable !== '') {
      if (typeof row.taxable !== 'boolean') {
        throw new Error(`updateLineItems[${index}].taxable must be a boolean`);
      }
      update.taxable = row.taxable;
    }
    const changes = Object.keys(update).filter((key) => key !== 'lineItemId');
    if (!changes.length) {
      throw new Error(`updateLineItems[${index}] needs name, description, quantity, unitPrice, or taxable`);
    }
    return update;
  });
}

export function parseRemoveLineItemIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) {
    throw new Error('removeLineItemIds must be a non-empty array');
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(`removeLineItemIds[${index}] must be a line item id`);
    }
    return item.trim();
  });
}

export function normalizeInvoiceTaxMethod(value: string | null | undefined): InvoiceTaxMethod {
  const normalized = (value || 'EXCLUSIVE').trim().toUpperCase();
  if (normalized === 'INCLUSIVE' || normalized === 'EXCLUSIVE') return normalized;
  throw new Error('taxCalculationMethod must be EXCLUSIVE or INCLUSIVE');
}

function userErrorText(payload: { userErrors?: Array<{ message?: string }> } | null | undefined): string {
  return jobberUserErrors(payload).join('; ');
}

type InvoiceLineEditRequest = {
  addLineItems?: InvoiceLineDraft[];
  updateLineItems?: InvoiceLineUpdate[];
  removeLineItemIds?: string[];
};

const LINE_NUMBER_EPSILON = 0.0001;

/** get_invoice selects lineItems(first: 40). A full page may hide more lines. */
export const INVOICE_LINE_PAGE_LIMIT = 40;

export const INVOICE_LINE_DO_NOT_RETRY =
  'Do not retry this line edit. The mutations may already be applied, and a retry can add the same lines twice.';

/**
 * Exact line names that may be non-taxable without allowTaxChange.
 * Matched on the name only, after trim and case fold. A description, or a
 * word inside another name, does not qualify. productOrServiceId does not
 * either: a catalog id is not proof the line is labor, footage, or mobilization.
 */
export const UNTAXED_INVOICE_LINE_NAMES = [
  '1MS',
  '1 Man service',
  'Service call',
  'Trip charge',
  BT2_LABOR_NAME,
  TANK_SWAP_LABOR_NAME,
  MOBILIZATION_NAME,
  AIR_ROTARY_FOOTAGE_NAME,
  MUD_ROTARY_FOOTAGE_NAME,
] as const;

function normalizeInvoiceLineName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

const UNTAXED_INVOICE_LINE_NAME_SET = new Set(UNTAXED_INVOICE_LINE_NAMES.map(normalizeInvoiceLineName));

/** Labor, drilling footage, and mobilization names. Parts are taxed. */
export function isIntentionallyUntaxedInvoiceLine(name: string): boolean {
  return UNTAXED_INVOICE_LINE_NAME_SET.has(normalizeInvoiceLineName(name));
}

/** True when the price has a fraction smaller than one cent. */
export function unitPriceHasSubCentFraction(value: number): boolean {
  if (!Number.isFinite(value)) return true;
  const fraction = Math.abs(value).toFixed(8).split('.')[1] ?? '';
  return /[1-9]/.test(fraction.slice(2));
}

export function assertUnitPriceInCents(value: number, label: string): void {
  if (!Number.isFinite(value)) throw new Error(`${label} must be a number`);
  if (unitPriceHasSubCentFraction(value)) {
    throw new Error(`${label} must be in cents (at most 2 decimal places). ${value} was not sent.`);
  }
}

function invoiceLabel(invoice: { id?: string; invoiceNumber?: string | number | null }): string {
  return String(invoice.invoiceNumber ?? invoice.id ?? 'invoice');
}

export function isUnsentDraftInvoice(invoice: {
  issuedDate?: string | null;
  invoiceStatus?: string | null;
}): boolean {
  return isUnissuedInvoice(invoice) && normalizeInvoiceStatus(invoice.invoiceStatus) === 'draft';
}

export function assertInvoiceLineEditsOnDraft(invoice: JobberInvoiceSummary): void {
  if (isUnsentDraftInvoice(invoice)) return;
  throw new Error(
    `Refusing to edit line items on invoice ${invoiceLabel(invoice)}: only an unsent draft can change lines (status=${invoice.invoiceStatus || 'unknown'}, issuedDate=${invoice.issuedDate || 'null'}). Issued, sent, paid, and other non-draft invoices are left untouched.`
  );
}

export function invoiceLineEditIssuedMessage(invoice: JobberInvoiceSummary): string {
  return `Invoice ${invoiceLabel(invoice)} is no longer an unsent draft after a line-item edit (status=${invoice.invoiceStatus || 'unknown'}, issuedDate=${invoice.issuedDate || 'null'}). invoiceMarkAsSent was not called. This gateway will not send, mark sent, or change tax or payment settings to undo it.`;
}

function invoiceLineIds(invoice: JobberInvoiceSummary): string[] {
  return (invoice.lineItems || []).map((line) => (line.id ? String(line.id) : '')).filter(Boolean);
}

/**
 * Line ids must belong to this invoice. Deleting every line is refused.
 * An add in the same call counts as a line that would remain. Adds run
 * before deletes. A line cannot be edited and deleted together.
 */
export function assertDraftInvoiceLineEdits(
  invoice: JobberInvoiceSummary,
  input: { updates?: InvoiceLineUpdate[]; removes?: string[]; addCount?: number }
): void {
  if (!invoice.lineItems) {
    throw new Error(`Invoice ${invoiceLabel(invoice)} did not include line items, so line edits were not sent.`);
  }
  const ids = new Set(invoiceLineIds(invoice));
  const label = invoiceLabel(invoice);
  const updates = input.updates || [];
  const removes = [...new Set(input.removes || [])];
  const removeSet = new Set(removes);
  const seenUpdates = new Set<string>();
  for (const id of removes) {
    if (!ids.has(id)) throw new Error(`Line item ${id} is not on invoice ${label}`);
  }
  for (const line of updates) {
    if (seenUpdates.has(line.lineItemId)) {
      throw new Error(`Line item ${line.lineItemId} is listed more than once in updateLineItems`);
    }
    seenUpdates.add(line.lineItemId);
    if (!ids.has(line.lineItemId)) throw new Error(`Line item ${line.lineItemId} is not on invoice ${label}`);
    if (removeSet.has(line.lineItemId)) {
      throw new Error(`Line item ${line.lineItemId} cannot be edited and deleted in the same update`);
    }
  }
  const remaining = ids.size - removes.length + (input.addCount || 0);
  if (ids.size > 0 && removes.length > 0 && remaining < 1) {
    throw new Error(
      `Refusing to delete every line item on invoice ${label}. Add a replacement line in the same update, or leave at least one line.`
    );
  }
}

const INVOICE_CREATE_LINE_KEYS = new Set([
  'name',
  'description',
  'quantity',
  'unitPrice',
  'taxable',
  'saveToProductsAndServices',
  'productOrServiceId',
]);

/** InvoiceCreateLineItemLineItemInput. saveToProductsAndServices is always false. */
export function toInvoiceCreateLineItems(lines: InvoiceLineDraft[]): Array<Record<string, unknown>> {
  return lines.map((line) => {
    const item: Record<string, unknown> = {
      name: line.name,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      taxable: line.taxable,
      saveToProductsAndServices: false,
    };
    const description = line.description?.trim();
    if (description) item.description = description;
    const productOrServiceId = line.productOrServiceId?.trim();
    if (productOrServiceId) item.productOrServiceId = productOrServiceId;
    for (const key of Object.keys(item)) {
      if (!INVOICE_CREATE_LINE_KEYS.has(key)) throw new Error(`Invoice line create cannot send ${key}`);
    }
    if (item.saveToProductsAndServices !== false) {
      throw new Error('Invoice line create must set saveToProductsAndServices false');
    }
    return item;
  });
}

const INVOICE_EDIT_LINE_KEYS = new Set(['lineItemId', 'name', 'description', 'quantity', 'unitPrice', 'taxable']);

/** Only the fields the caller passed. Never saveToProductsAndServices. */
export function toInvoiceEditLineItems(lines: InvoiceLineUpdate[]): Array<Record<string, unknown>> {
  return lines.map((line) => {
    const item: Record<string, unknown> = { lineItemId: line.lineItemId };
    if (line.name != null) item.name = line.name;
    if (line.description != null) item.description = line.description;
    if (line.quantity != null) item.quantity = line.quantity;
    if (line.unitPrice != null) item.unitPrice = line.unitPrice;
    if (typeof line.taxable === 'boolean') item.taxable = line.taxable;
    for (const key of Object.keys(item)) {
      if (!INVOICE_EDIT_LINE_KEYS.has(key)) throw new Error(`Invoice line edit cannot send ${key}`);
    }
    return item;
  });
}

function sameLineNumber(actual: number | null | undefined, expected: number): boolean {
  return actual != null && Number.isFinite(actual) && Math.abs(actual - expected) <= LINE_NUMBER_EPSILON;
}

function sameLineText(actual: string | null | undefined, expected: string): boolean {
  return (actual ?? '').trim() === expected.trim();
}

export function assertInvoiceLinesMatchRequest(
  before: JobberInvoiceSummary,
  after: JobberInvoiceSummary,
  input: InvoiceLineEditRequest
): void {
  const label = invoiceLabel(after);
  if (!before.lineItems || !after.lineItems) {
    throw new Error(`Invoice ${label} line edit could not be verified because line items were not returned.`);
  }
  const problems: string[] = [];
  const removes = new Set(input.removeLineItemIds || []);
  const updates = new Map((input.updateLineItems || []).map((line) => [line.lineItemId, line]));
  const beforeById = new Map(
    before.lineItems.filter((line) => line.id).map((line) => [String(line.id), line])
  );
  const afterById = new Map(after.lineItems.filter((line) => line.id).map((line) => [String(line.id), line]));

  for (const id of removes) {
    if (afterById.has(id)) problems.push(`line ${id} is still on the invoice`);
  }
  for (const [id, update] of updates) {
    const line = afterById.get(id);
    if (!line) {
      problems.push(`line ${id} is missing after the edit`);
      continue;
    }
    const previous = beforeById.get(id);
    if (update.name != null && !sameLineText(line.name, update.name)) {
      problems.push(`line ${id} name is ${line.name ?? 'blank'}`);
    } else if (update.name == null && previous && !sameLineText(line.name, previous.name || '')) {
      problems.push(`line ${id} name changed`);
    }
    if (update.description != null && !sameLineText(line.description, update.description)) {
      problems.push(`line ${id} description does not match`);
    } else if (update.description == null && previous && !sameLineText(line.description, previous.description || '')) {
      problems.push(`line ${id} description changed`);
    }
    if (update.quantity != null && !sameLineNumber(line.quantity, update.quantity)) {
      problems.push(`line ${id} quantity is ${line.quantity}`);
    } else if (update.quantity == null && previous?.quantity != null && !sameLineNumber(line.quantity, previous.quantity)) {
      problems.push(`line ${id} quantity changed`);
    }
    if (update.unitPrice != null && !sameLineNumber(line.unitPrice, update.unitPrice)) {
      problems.push(`line ${id} unitPrice is ${line.unitPrice}`);
    } else if (update.unitPrice == null && previous?.unitPrice != null && !sameLineNumber(line.unitPrice, previous.unitPrice)) {
      problems.push(`line ${id} unitPrice changed`);
    }
    if (typeof update.taxable === 'boolean' && line.taxable !== update.taxable) {
      problems.push(`line ${id} taxable is ${String(line.taxable)}`);
    } else if (typeof update.taxable !== 'boolean' && typeof previous?.taxable === 'boolean' && line.taxable !== previous.taxable) {
      problems.push(`line ${id} taxable changed`);
    }
  }
  for (const [id, line] of beforeById) {
    if (removes.has(id) || updates.has(id)) continue;
    const found = afterById.get(id);
    if (!found) {
      problems.push(`untouched line ${id} is missing`);
      continue;
    }
    if (!sameLineText(found.name, line.name || '')) problems.push(`untouched line ${id} name changed`);
    if (!sameLineText(found.description, line.description || '')) {
      problems.push(`untouched line ${id} description changed`);
    }
    if (line.quantity != null && !sameLineNumber(found.quantity, line.quantity)) {
      problems.push(`untouched line ${id} quantity changed`);
    }
    if (line.unitPrice != null && !sameLineNumber(found.unitPrice, line.unitPrice)) {
      problems.push(`untouched line ${id} unitPrice changed`);
    }
    if (typeof line.taxable === 'boolean' && found.taxable !== line.taxable) {
      problems.push(`untouched line ${id} taxable changed`);
    }
  }

  const added = input.addLineItems || [];
  const newLines = after.lineItems.filter((line) => !line.id || !beforeById.has(String(line.id)));
  const used = new Set<number>();
  added.forEach((want, index) => {
    const matchAt = newLines.findIndex((line, lineIndex) => {
      if (used.has(lineIndex)) return false;
      if (!sameLineText(line.name, want.name)) return false;
      const wantedDescription = want.description?.trim() || '';
      if (wantedDescription && !sameLineText(line.description, wantedDescription)) return false;
      if (!sameLineNumber(line.quantity, want.quantity)) return false;
      if (!sameLineNumber(line.unitPrice, want.unitPrice)) return false;
      if (line.taxable !== want.taxable) return false;
      return true;
    });
    if (matchAt < 0) {
      problems.push(`added line ${index + 1} (${want.name}) was not on the invoice after the edit`);
      return;
    }
    used.add(matchAt);
  });
  newLines.forEach((line, lineIndex) => {
    if (used.has(lineIndex)) return;
    problems.push(`unexpected line ${line.name || line.id || 'unnamed'} appeared`);
  });

  if (!problems.length) return;
  throw new Error(
    `Invoice ${label} line items do not match the edit: ${problems.join('; ')}. The invoice was re-read after the line-item mutation.`
  );
}

export function assertInvoiceLineEditResult(
  before: JobberInvoiceSummary,
  after: JobberInvoiceSummary,
  input: InvoiceLineEditRequest
): void {
  const problems: string[] = [];
  if (!isUnsentDraftInvoice(after)) problems.push(invoiceLineEditIssuedMessage(after));
  try {
    assertInvoiceLinesMatchRequest(before, after, input);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  if (problems.length) throw new Error(problems.join(' '));
}

export function formatInvoiceLineRead(invoice: JobberInvoiceSummary | null): string {
  const lines = invoice?.lineItems;
  if (!lines) return 'Re-read lines: unavailable.';
  if (!lines.length) return 'Re-read lines: none.';
  const rendered = lines
    .map((line) => {
      const taxFlag =
        line.taxable === true ? 'taxable' : line.taxable === false ? 'non-taxable' : 'taxable unknown';
      return `${line.name ?? 'unnamed'} (${line.id ?? 'no id'}) qty ${line.quantity ?? '?'} @ ${line.unitPrice ?? '?'} ${taxFlag}`;
    })
    .join('; ');
  const taxAmount = invoice?.amounts?.taxAmount;
  return `Re-read lines: ${rendered}. Tax amount: ${taxAmount ?? 'unknown'}.`;
}

export class InvoiceLinePostWriteError extends Error {
  readonly retry = false as const;
  readonly lines: JobberInvoiceSummary['lineItems'] | null;
  readonly taxAmount: number | null;
  readonly invoiceStatus: string | null;
  readonly issuedDate: string | null;

  constructor(reason: string, invoice: JobberInvoiceSummary | null) {
    super(`${reason} ${INVOICE_LINE_DO_NOT_RETRY} ${formatInvoiceLineRead(invoice)}`);
    this.name = 'InvoiceLinePostWriteError';
    this.lines = invoice?.lineItems ?? null;
    this.taxAmount = invoice?.amounts?.taxAmount ?? null;
    this.invoiceStatus = invoice?.invoiceStatus ?? null;
    this.issuedDate = invoice?.issuedDate ?? null;
  }
}

export function assertInvoiceLineEditReadable(invoice: JobberInvoiceSummary): void {
  const label = invoiceLabel(invoice);
  if (!invoice.lineItems) {
    throw new Error(
      `Refusing to edit lines on invoice ${label}: line items were not returned, so the edit was not sent.`
    );
  }
  if (invoice.lineItems.length >= INVOICE_LINE_PAGE_LIMIT) {
    throw new Error(
      `Refusing to edit lines on invoice ${label}: the read returned ${invoice.lineItems.length} lines, the ${INVOICE_LINE_PAGE_LIMIT}-line page limit. Lines past that page would not be checked. Nothing was sent.`
    );
  }
  if (invoice.lineItems.some((line) => line.taxable == null)) {
    throw new Error(
      `Refusing to edit lines on invoice ${label}: the read did not include taxable on every line. A tax check would be incomplete. Nothing was sent.`
    );
  }
  if (invoice.amounts?.taxAmount == null) {
    throw new Error(
      `Refusing to edit lines on invoice ${label}: the read did not include the tax amount. A tax check would be incomplete. Nothing was sent.`
    );
  }
}

export function invoiceHasUsableTaxRate(invoice: JobberInvoiceSummary): boolean {
  const rate = invoice.taxRate?.rate;
  return Boolean(invoice.taxRate?.id) && rate != null && Number.isFinite(rate) && rate > 0;
}

function taxableExtension(lines: Array<{ quantity: number; unitPrice: number; taxable: boolean }>): number {
  return lines.reduce((sum, line) => (line.taxable ? sum + line.quantity * line.unitPrice : sum), 0);
}

function projectInvoiceLines(invoice: JobberInvoiceSummary, input: InvoiceLineEditRequest) {
  const removes = new Set(input.removeLineItemIds || []);
  const updates = new Map((input.updateLineItems || []).map((line) => [line.lineItemId, line]));
  const projected: Array<{ quantity: number; unitPrice: number; taxable: boolean }> = [];
  for (const line of invoice.lineItems || []) {
    const id = line.id ? String(line.id) : '';
    if (id && removes.has(id)) continue;
    const update = id ? updates.get(id) : undefined;
    projected.push({
      quantity: update?.quantity ?? line.quantity ?? 0,
      unitPrice: update?.unitPrice ?? line.unitPrice ?? 0,
      taxable: typeof update?.taxable === 'boolean' ? update.taxable : line.taxable === true,
    });
  }
  for (const add of input.addLineItems || []) {
    projected.push({ quantity: add.quantity, unitPrice: add.unitPrice, taxable: add.taxable });
  }
  return projected;
}

/**
 * Parts are taxed. Labor, drilling footage, and mobilization are not.
 * A line edit must not silently drop or zero the draft's tax. Changing the
 * taxable flag with no tax rate is always refused: taxRateId cannot be set
 * on an unissued draft. Other tax-reducing edits require allowTaxChange.
 */
export function assertInvoiceLineTaxIntent(
  invoice: JobberInvoiceSummary,
  input: InvoiceLineEditRequest & { allowTaxChange?: boolean }
): void {
  const label = invoiceLabel(invoice);
  const allow = input.allowTaxChange === true;
  const hasRate = invoiceHasUsableTaxRate(invoice);
  const absolute: string[] = [];
  const needsFlag: string[] = [];
  const linesById = new Map(
    (invoice.lineItems || []).filter((line) => line.id).map((line) => [String(line.id), line])
  );

  for (const update of input.updateLineItems || []) {
    const existing = linesById.get(update.lineItemId);
    if (!existing) continue;
    const name = update.name ?? existing.name ?? '';
    const unitPrice = update.unitPrice ?? existing.unitPrice ?? 0;
    if (update.unitPrice != null) assertUnitPriceInCents(update.unitPrice, `updateLineItems unitPrice for ${name}`);
    if (typeof update.taxable === 'boolean' && update.taxable !== existing.taxable && !hasRate) {
      absolute.push(
        `line ${update.lineItemId} taxable cannot change while invoice ${label} has no tax rate. taxRateId cannot be set on an unissued draft, so the change would leave tax at $0 or hide which lines should be taxed.`
      );
    } else if (existing.taxable === true && update.taxable === false) {
      needsFlag.push(
        `line ${update.lineItemId} (${name}) would change from taxable to non-taxable and drop tax on that part`
      );
    }
    if (unitPrice < 0 && !isIntentionallyUntaxedInvoiceLine(name)) {
      needsFlag.push(`line ${update.lineItemId} (${name}) would be a negative part line`);
    }
  }

  for (const add of input.addLineItems || []) {
    assertUnitPriceInCents(add.unitPrice, `addLineItems unitPrice for ${add.name}`);
    if (add.taxable && !hasRate) {
      needsFlag.push(
        `taxable line ${add.name} would be added to invoice ${label}, which has no tax rate. Tax would stay $0, and taxRateId cannot be set on an unissued draft.`
      );
    }
    if (!add.taxable && !isIntentionallyUntaxedInvoiceLine(add.name)) {
      needsFlag.push(
        `non-taxable part line ${add.name} would be added. Parts are taxed. Only an exact labor, drilling-footage, or mobilization name can be non-taxable without this flag.`
      );
    }
    if (add.unitPrice < 0 && !isIntentionallyUntaxedInvoiceLine(add.name)) {
      needsFlag.push(`negative part line ${add.name} would be added`);
    }
  }

  if (hasRate) {
    const beforeBase = taxableExtension(
      (invoice.lineItems || []).map((line) => ({
        quantity: line.quantity ?? 0,
        unitPrice: line.unitPrice ?? 0,
        taxable: line.taxable === true,
      }))
    );
    const afterBase = taxableExtension(projectInvoiceLines(invoice, input));
    if (afterBase < beforeBase - 0.009) {
      needsFlag.push(
        `the taxable amount would drop from ${beforeBase.toFixed(2)} to ${afterBase.toFixed(2)}, which drops tax on this draft`
      );
    }
  }

  if (absolute.length) {
    throw new Error(`Refusing the line edit on invoice ${label}. ${absolute.join(' ')} Nothing was sent.`);
  }
  if (needsFlag.length && !allow) {
    throw new Error(
      `Refusing the line edit on invoice ${label}. ${needsFlag.join(' ')} Pass allowTaxChange: true to make this tax change on purpose. Nothing was sent.`
    );
  }
}

export type InvoiceTaxComparison = {
  allowTaxChange: boolean;
  taxBefore: number | null;
  taxAfter: number | null;
  taxDropped: boolean;
  taxCheck: string;
};

function moneyDropped(before: number | null, after: number | null): boolean {
  if (before == null || after == null) return false;
  return after < before - 0.009;
}

/**
 * Always compares tax. A drop fails the call unless allowTaxChange is set.
 * With the flag, the comparison is still returned so the caller can see it.
 */
export function compareInvoiceTax(
  before: JobberInvoiceSummary,
  after: JobberInvoiceSummary,
  input: { allowTaxChange?: boolean }
): InvoiceTaxComparison {
  const allowTaxChange = input.allowTaxChange === true;
  const taxBefore = before.amounts?.taxAmount ?? null;
  const taxAfter = after.amounts?.taxAmount ?? null;
  const problems: string[] = [];
  const taxDropped = moneyDropped(taxBefore, taxAfter);
  if (taxDropped) problems.push(`tax amount dropped from ${taxBefore} to ${taxAfter}`);
  const afterBase = taxableExtension(
    (after.lineItems || []).map((line) => ({
      quantity: line.quantity ?? 0,
      unitPrice: line.unitPrice ?? 0,
      taxable: line.taxable === true,
    }))
  );
  if ((taxBefore ?? 0) > 0.009 && (taxAfter ?? 0) <= 0.009 && afterBase > 0.009) {
    problems.push(`tax amount is ${taxAfter ?? 0} while taxable lines remain`);
  }
  const rate = before.taxRate?.rate;
  if (rate != null && rate > 0 && before.lineItems && after.lineItems) {
    const beforeBase = taxableExtension(
      before.lineItems.map((line) => ({
        quantity: line.quantity ?? 0,
        unitPrice: line.unitPrice ?? 0,
        taxable: line.taxable === true,
      }))
    );
    const growth = afterBase - beforeBase;
    if (growth > 0.009) {
      const minIncrease = (growth * (rate / 100)) / (1 + rate / 100);
      if (minIncrease >= 0.01 && (taxAfter ?? 0) + 0.02 < (taxBefore ?? 0) + minIncrease) {
        problems.push(`tax amount ${taxAfter ?? 0} did not rise with the added taxable amount (rate ${rate}%)`);
      }
    }
  }
  const detail = problems.length
    ? problems.join('; ')
    : `Tax ${taxBefore ?? 'unknown'} before, ${taxAfter ?? 'unknown'} after.`;
  const taxCheck = allowTaxChange && problems.length ? `allowTaxChange was set. ${detail}` : detail;
  if (problems.length && !allowTaxChange) {
    throw new Error(`Invoice ${invoiceLabel(after)} tax check failed after the line edit: ${detail}.`);
  }
  return { allowTaxChange, taxBefore, taxAfter, taxDropped, taxCheck };
}

function assertLineMutationDocument(query: string, operation: string): void {
  assertInvoiceWriteDoesNotDeliver(query);
  if (/invoiceMarkAsSent|\bissuedDate\b|requireReferralCreditToFit/.test(query)) {
    throw new Error(`${operation} must not issue the invoice or set referral credit`);
  }
}

async function runLineMutation(
  query: string,
  variables: Record<string, unknown>,
  operation: string,
  deps?: JobberDeps
): Promise<void> {
  assertLineMutationDocument(query, operation);
  const input = variables.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`${operation} requires an input object`);
  }
  const keys = Object.keys(input as Record<string, unknown>);
  const allowed = operation === 'invoiceDeleteLineItems' ? ['lineItemIds'] : ['lineItems'];
  if (keys.length !== 1 || keys[0] !== allowed[0]) {
    throw new Error(`${operation} cannot send ${keys.join(', ') || 'an empty input'}`);
  }
  const result = await graphql(query, variables, deps);
  assertNoJobberErrors(result, operation);
  const message = userErrorText(result.data?.[operation]);
  if (message) throw new Error(message);
}

async function applyInvoiceLineEdits(
  invoiceId: string,
  input: InvoiceLineEditRequest,
  deps?: JobberDeps
): Promise<void> {
  const adds = input.addLineItems?.length ? toInvoiceCreateLineItems(input.addLineItems) : [];
  const updates = input.updateLineItems?.length ? toInvoiceEditLineItems(input.updateLineItems) : [];
  const removes = input.removeLineItemIds?.length ? [...new Set(input.removeLineItemIds)] : [];
  const steps: Array<{ query: string; variables: Record<string, unknown>; operation: string }> = [];
  if (adds.length) {
    steps.push({
      query: INVOICE_CREATE_LINE_ITEMS,
      variables: { invoiceId, input: { lineItems: adds } },
      operation: 'invoiceCreateLineItems',
    });
  }
  if (updates.length) {
    steps.push({
      query: INVOICE_EDIT_LINE_ITEMS,
      variables: { invoiceId, input: { lineItems: updates } },
      operation: 'invoiceEditLineItems',
    });
  }
  if (removes.length) {
    steps.push({
      query: INVOICE_DELETE_LINE_ITEMS,
      variables: { invoiceId, input: { lineItemIds: removes } },
      operation: 'invoiceDeleteLineItems',
    });
  }
  try {
    for (const step of steps) {
      await runLineMutation(step.query, step.variables, step.operation, deps);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    let after: JobberInvoiceSummary | null = null;
    try {
      after = await getInvoice({ invoiceId, includeLineItems: true }, deps);
    } catch (readError) {
      const readReason = readError instanceof Error ? readError.message : String(readError);
      throw new InvoiceLinePostWriteError(
        `${reason} The invoice could not be re-read after the line edit: ${readReason}`,
        null
      );
    }
    const draftNote = isUnsentDraftInvoice(after)
      ? 'The invoice was re-read and is still an unsent draft.'
      : invoiceLineEditIssuedMessage(after);
    throw new InvoiceLinePostWriteError(`${reason} ${draftNote}`, after);
  }
}

function lineEditRequest(input: InvoiceLineEditRequest, removes: string[]): InvoiceLineEditRequest {
  return {
    addLineItems: input.addLineItems,
    updateLineItems: input.updateLineItems,
    removeLineItemIds: removes,
  };
}

export type InvoiceEditOutcome = InvoiceTaxComparison & {
  invoice: JobberInvoiceSummary;
};

export async function editInvoice(
  input: {
    invoiceId?: string | null;
    invoiceNumber?: string | null;
    addLineItems?: InvoiceLineDraft[];
    updateLineItems?: InvoiceLineUpdate[];
    removeLineItemIds?: string[];
    message?: string | null;
    taxRateId?: string | null;
    allowCardPayments?: boolean | null;
    allowAchPayments?: boolean | null;
    allowPartialPayments?: boolean | null;
    allowTaxChange?: boolean | null;
  },
  deps?: JobberDeps
): Promise<InvoiceEditOutcome> {
  const lineEdit = invoiceLineItemsRequested(input);
  const attributes = buildInvoiceEditInput(input);
  const existing = await getInvoice(
    {
      invoiceId: input.invoiceId,
      invoiceNumber: input.invoiceNumber,
      includeLineItems: true,
    },
    deps
  );
  assertInvoiceEditKeepsDraft(existing, input);
  const removes = input.removeLineItemIds?.length ? [...new Set(input.removeLineItemIds)] : [];
  const requested = lineEditRequest(input, removes);
  if (lineEdit) {
    assertInvoiceLineEditsOnDraft(existing);
    assertDraftInvoiceLineEdits(existing, {
      updates: input.updateLineItems,
      removes,
      addCount: input.addLineItems?.length || 0,
    });
    assertInvoiceLineEditReadable(existing);
    assertInvoiceLineTaxIntent(existing, { ...requested, allowTaxChange: input.allowTaxChange === true });
  }
  if (Object.keys(attributes).length) {
    if ('issuedDate' in attributes) throw new Error('Invoice edits must not set issuedDate');
    const edited = await graphql(INVOICE_EDIT, { invoiceId: existing.id, input: attributes }, deps);
    assertNoJobberErrors(edited, 'invoiceEdit');
    const payload = edited.data?.invoiceEdit;
    const message = userErrorText(payload);
    if (message) throw new Error(message);
    if (!payload?.invoice?.id) throw new Error('Jobber invoiceEdit returned no invoice');
  }
  if (!lineEdit) {
    const updated = await getInvoice({ invoiceId: existing.id, includeLineItems: true }, deps);
    return {
      invoice: updated,
      allowTaxChange: input.allowTaxChange === true,
      taxBefore: existing.amounts?.taxAmount ?? null,
      taxAfter: updated.amounts?.taxAmount ?? null,
      taxDropped: moneyDropped(existing.amounts?.taxAmount ?? null, updated.amounts?.taxAmount ?? null),
      taxCheck: `Tax ${existing.amounts?.taxAmount ?? 'unknown'} before, ${updated.amounts?.taxAmount ?? 'unknown'} after.`,
    };
  }

  let baseline = existing;
  if (Object.keys(attributes).length) {
    baseline = await getInvoice({ invoiceId: existing.id, includeLineItems: true }, deps);
    if (!isUnsentDraftInvoice(baseline)) {
      throw new Error(
        `Refusing to edit line items on invoice ${invoiceLabel(baseline)}: it is no longer an unsent draft after invoiceEdit (status=${baseline.invoiceStatus || 'unknown'}, issuedDate=${baseline.issuedDate || 'null'}). Line-item mutations were not sent.`
      );
    }
    assertDraftInvoiceLineEdits(baseline, {
      updates: input.updateLineItems,
      removes,
      addCount: input.addLineItems?.length || 0,
    });
    assertInvoiceLineEditReadable(baseline);
    assertInvoiceLineTaxIntent(baseline, { ...requested, allowTaxChange: input.allowTaxChange === true });
  }

  await applyInvoiceLineEdits(existing.id, requested, deps);
  let updated: JobberInvoiceSummary;
  try {
    updated = await getInvoice({ invoiceId: existing.id, includeLineItems: true }, deps);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new InvoiceLinePostWriteError(`The invoice could not be re-read after the line edit: ${reason}`, null);
  }
  try {
    assertInvoiceLineEditResult(baseline, updated, requested);
    const tax = compareInvoiceTax(baseline, updated, { allowTaxChange: input.allowTaxChange === true });
    return { invoice: updated, ...tax };
  } catch (error) {
    if (error instanceof InvoiceLinePostWriteError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new InvoiceLinePostWriteError(reason, updated);
  }
}

async function loadJobLineItems(jobId: string, deps?: JobberDeps): Promise<InvoiceLineDraft[]> {
  let result = await graphql(JOB_LINES, { id: jobId }, deps);
  if (result.errors?.length && /taxable/i.test(result.errors.map((error) => error.message || '').join(' '))) {
    result = await graphql(JOB_LINES_NO_TAXABLE, { id: jobId }, deps);
  }
  assertNoJobberErrors(result, 'job line items');
  const nodes = (result.data?.job?.lineItems?.nodes || []) as JobLineNode[];
  const lines: InvoiceLineDraft[] = [];
  for (const node of nodes) {
    const name = node?.name?.trim() || '';
    const quantity = asFiniteNumber(node?.quantity);
    const unitPrice = asFiniteNumber(node?.unitPrice);
    if (!name || quantity == null || quantity <= 0 || unitPrice == null) continue;
    lines.push({
      name,
      description: node.description?.trim() || undefined,
      quantity,
      unitPrice,
      taxable: node.taxable === false ? false : true,
    });
  }
  return lines;
}

export async function createInvoiceDraftFromJob(
  input: {
    jobId?: string | null;
    jobNumber?: string | null;
    subject?: string | null;
    message: string;
    lineItems?: InvoiceLineDraft[];
    taxRateId?: string | null;
    taxCalculationMethod?: InvoiceTaxMethod;
    dueDate?: string | null;
    invoiceNet?: number | null;
    allowCardPayments?: boolean | null;
    allowAchPayments?: boolean | null;
    allowPartialPayments?: boolean | null;
  },
  deps?: JobberDeps
): Promise<{
  invoice: JobberInvoiceSummary;
  invoiceStatus: string | null;
  omittedPaymentFields: InvoiceCreatePaymentField[];
}> {
  const job = await getJob({ jobId: input.jobId, jobNumber: input.jobNumber }, deps);
  const clientId = job.client?.id?.trim();
  if (!clientId) throw new Error(`Job ${job.jobNumber ?? job.id} has no client id`);
  const lineItems = input.lineItems?.length ? input.lineItems : await loadJobLineItems(job.id, deps);
  if (!lineItems.length) {
    throw new Error('Pass lineItems. This job has no line items the API can copy onto an invoice.');
  }
  const subject =
    input.subject?.trim() ||
    (job.title?.trim() ? job.title.trim() : '') ||
    `Invoice for job ${job.jobNumber ?? job.id}`;
  const attributes = buildUnsentInvoiceCreateInput({
    clientId,
    jobId: job.id,
    subject,
    message: input.message,
    lineItems,
    taxRateId: input.taxRateId,
    taxCalculationMethod: input.taxCalculationMethod,
    dueDate: input.dueDate,
    invoiceNet: input.invoiceNet,
    allowCardPayments: input.allowCardPayments,
    allowAchPayments: input.allowAchPayments,
    allowPartialPayments: input.allowPartialPayments,
  });
  const omittedPaymentFields: InvoiceCreatePaymentField[] = [];
  let payloadInput = attributes;
  let created = await graphql(INVOICE_CREATE, { input: payloadInput }, deps);
  for (let attempt = 0; attempt < INVOICE_CREATE_PAYMENT_FIELDS.length && created.errors?.length; attempt += 1) {
    const message = created.errors.map((error) => error.message || '').join(' ');
    const rejected = invoiceCreatePaymentFieldRejected(message);
    if (!rejected || !(rejected in payloadInput) || omittedPaymentFields.includes(rejected)) break;
    omittedPaymentFields.push(rejected);
    const next = { ...payloadInput };
    delete next[rejected];
    payloadInput = next;
    if ('issuedDate' in payloadInput || 'taxRateId' in payloadInput) {
      throw new Error('Invoice drafts must not set issuedDate or a top-level taxRateId');
    }
    created = await graphql(INVOICE_CREATE, { input: payloadInput }, deps);
  }
  assertNoJobberErrors(created, 'invoiceCreate');
  const payload = created.data?.invoiceCreate;
  const message = userErrorText(payload);
  if (message) throw new Error(message);
  const invoiceId = payload?.invoice?.id as string | undefined;
  if (!invoiceId) throw new Error('Jobber invoiceCreate returned no invoice');
  const invoice = await getInvoice({ invoiceId, includeLineItems: true }, deps);
  if (invoice.issuedDate) {
    throw new Error(
      `Jobber invoice ${invoice.invoiceNumber ?? invoiceId} was issued during create (issuedDate ${invoice.issuedDate}, status ${invoice.invoiceStatus ?? 'unknown'}). invoiceMarkAsSent was not called.`
    );
  }
  return { invoice, invoiceStatus: invoice.invoiceStatus, omittedPaymentFields };
}
