/**
 * QuickBooks Online write tool definitions for the Jobber MCP.
 * Preview is the default. confirm:true posts to whatever environment the env vars select.
 */
import type { McpToolDefinition, McpToolResult } from './protocol.ts';
import { runRelinkDeposit } from '../quickbooks/deposit-relink.ts';
import { runDepositRetag } from '../quickbooks/deposit-retag.ts';
import { runQboWrite, writeRealmQuery, type QboWriteDeps } from '../quickbooks/durable-write.ts';
import { checkForceTaxableLines, checkInvoiceLineUpdate, checkInvoiceRetax, checkSetLineTax, readLiveInvoice } from '../quickbooks/invoice-retax.ts';
import { checkItemTaxCategory } from '../quickbooks/item-tax-category.ts';
import { runJobberInvoiceImport } from '../quickbooks/jobber-invoice-import.ts';
import { runBatchRevert } from '../quickbooks/revert-batch.ts';
import { isQboWriteTool } from '../quickbooks/write-payloads.ts';

const confirm = {
  type: 'boolean',
  description: 'Default false (preview). true posts to whatever environment the env vars select. dryRun:false does not post. Do not set confirm and dryRun together.',
};
const requestId = {
  type: 'string',
  description: 'Idempotency key sent as Intuit requestid. Reuse it on retry. If omitted, the key is a hash of the tool and payload so an identical retry does not double-post.',
};
const batchId = {
  type: 'string',
  description: 'Groups this write so qbo_revert_batch can undo it. Required on confirm for an import.',
};

const writeProps = { confirm, requestId, batchId };

/** qbo_relink_deposit builds its own per-line keys and refuses a caller requestId. */
const NO_REQUEST_ID = new Set(['qbo_relink_deposit']);

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[]): McpToolDefinition {
  const shared: Record<string, unknown> = NO_REQUEST_ID.has(name) ? { confirm, batchId } : writeProps;
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required,
      properties: { ...properties, ...shared },
    },
  };
}

export const QBO_WRITE_MCP_TOOLS: McpToolDefinition[] = [
  tool(
    'qbo_journal_entry',
    'Create or update a QuickBooks journal entry. Preview is the default and returns the exact JournalEntry body. confirm:true posts to whatever environment the env vars select. Lines must balance. Pass id to update. Nothing is deleted; reverse a journal with another entry. Does not email.',
    {
      txnDate: { type: 'string', description: 'YYYY-MM-DD' },
      docNumber: { type: 'string' },
      privateNote: { type: 'string' },
      id: { type: 'string', description: 'Set to update an existing journal entry.' },
      syncToken: { type: 'string', description: 'Required for an exact update preview. confirm reads it when omitted.' },
      lines: {
        type: 'array',
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['postingType', 'amount', 'accountId'],
          properties: {
            postingType: { type: 'string', enum: ['Debit', 'Credit'] },
            amount: { type: 'number' },
            accountId: { type: 'string' },
            description: { type: 'string' },
            entityType: { type: 'string' },
            entityId: { type: 'string' },
          },
        },
      },
    },
    ['lines']
  ),
  tool(
    'qbo_deposit',
    'Create a QuickBooks deposit into a bank account. A line is either an account amount or an existing payment (paymentId) being deposited. A negative account amount is a fee line, such as a Jobber card or ACH fee, so the deposit total can match a net payout. A fee line entity is DepositLineDetail.Entity {value, name, type} with type CUSTOMER or VENDOR, matching deposit 38538. Omit entityType or entityName and the tool looks the id up. Preview shows that exact payload. Confirm re-reads each payment and refuses when it is not in Undeposited Funds, already linked to a deposit, its amount changed, or its unapplied amount is not the line allowUnapplied (0 when that is omitted). allowUnapplied is only on a payment line and must match UnappliedAmt to the cent. Payment 39649 uses 200. After the write, a sent entity that is missing from the saved line fails the check. confirm:true posts to whatever environment the env vars select. Does not delete.',
    {
      depositToAccountId: { type: 'string' },
      txnDate: { type: 'string' },
      privateNote: { type: 'string' },
      lines: {
        type: 'array',
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['amount'],
          properties: {
            amount: { type: 'number' },
            accountId: { type: 'string', description: 'Income or expense account when not depositing a payment.' },
            paymentId: { type: 'string', description: 'Existing payment to move out of Undeposited Funds.' },
            allowUnapplied: { type: 'number', description: 'Payment lines only. A money amount greater than 0, less than the line amount, with at most 2 decimal places. The live UnappliedAmt must equal it to the cent. Omit it and any unapplied amount is refused. Payment 39649 (Freville, 2835.81) uses 200. It is part of the request id.' },
            description: { type: 'string' },
            entityType: { type: 'string', description: 'CUSTOMER or VENDOR. Omit to look the entityId up.' },
            entityId: { type: 'string', description: 'Customer or vendor on a non-payment line, such as Jobber 2385 on the fee line.' },
            entityName: { type: 'string', description: 'Display name on Entity, such as Jobber. Omit to look it up.' },
          },
        },
      },
    },
    ['depositToAccountId', 'lines']
  ),
  tool(
    'qbo_payment',
    'Create a QuickBooks payment and apply it to one or more invoices. Preview is the default. confirm:true posts to whatever environment the env vars select. Pass txnDate for the payment date. totalAmt must equal the applications unless allowUnapplied is true. unappliedOnly:true with a customerId and no invoice lines creates a fully unapplied payment in Undeposited Funds (account 36). Does not email, and does not record a Jobber payment.',
    {
      customerId: { type: 'string' },
      totalAmt: { type: 'number' },
      txnDate: { type: 'string' },
      privateNote: { type: 'string' },
      paymentRefNum: { type: 'string' },
      depositToAccountId: { type: 'string', description: 'Omit to leave the payment in Undeposited Funds.' },
      allowUnapplied: { type: 'boolean' },
      unappliedOnly: { type: 'boolean', description: 'Create a payment with no invoice lines. Requires customerId and totalAmt. The payment is deposited to Undeposited Funds, account 36.' },
      applications: {
        type: 'array',
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['invoiceId', 'amount'],
          properties: { invoiceId: { type: 'string' }, amount: { type: 'number' } },
        },
      },
    },
    ['customerId', 'totalAmt']
  ),
  tool(
    'qbo_invoice',
    'Create or update a QuickBooks invoice, including a DocNumber backfill when Jobber sync missed one. Preview is the default and returns the exact Invoice body. confirm:true posts to whatever environment the env vars select. Never sets EmailStatus and never sends the invoice. Pass id to update. A TxnDate-only update sends Id, SyncToken, and TxnDate and does not send TxnTaxDetail or TxnTaxCodeRef. expectedTotal and expectedTotalTax must match TotalAmt and TotalTax before the write, are stored on the request id, and the saved total, tax, and LinkedTxn must stay the same. Line amounts may be negative for a discount or credit, on create and on update. A line update stays sparse, keeps the saved tax code and UseAutomatedSalesTax, and requires syncToken, expectedTotal, and expectedTotalTax. Confirm checks the saved tax and total and audits the write. totalTax with txnTaxCodeId and syncToken (update only, no lines) sparse-sets a tax override on TxnTaxDetail; confirm reads the invoice first so prior_state is audited and qbo_revert_batch restores the old tax, and refuses when the live SyncToken is not the one passed. retaxLineIds re-saves the live lines so QuickBooks recomputes tax with no override. setLineTaxCodes is a sparse update of an existing invoice: the full Line array is resent with TaxCodeRef changed only on the named lines, TxnTaxCodeRef stays, UseAutomatedSalesTax false stays when the invoice was saved that way, and BillAddr, ShipAddr, the customer, dates, and amounts stay. expectedTotalTax is the TotalTax to verify after the save and may be 0. Preview refuses a line id that is not on the invoice. After the write, a changed tax code, AST_TAX_OVERRIDE, a changed line amount or item, a missing requested tax code, or a TotalTax that is not the expected value returns ok:false and an audit row. After a totalTax or retaxLineIds write the saved invoice is checked: header TxnTaxCodeRef, the county rate that code must carry (4 San Diego, 25 Riverside, the other absent), and for retax NetAmountTaxable equal to the TAX lines. A difference returns ok:false with status tax_code_changed and taxCodeChanged reasons (the write did happen; read it back), and the audit row gets status tax_code_changed (still revertible). retaxLineIds refuses an invoice with any line other than sales and subtotal lines. cdtfaVerified with shipAddr and/or shipFromAddr (full postal address, no coordinates in the lines), or with reuseLiveAddress: true, sets TxnTaxDetail.UseAutomatedSalesTax false plus TxnTaxCodeRef to expectedTaxCodeId, so a Temecula mailing city cannot replace unincorporated Riverside code 23 with city code 29. reuseLiveAddress resends ShipAddr and ShipFromAddr exactly as read, so the address the customer sees does not change. Lines are not sent. Optional totalTax is an explicit amount on that same payload. The saved invoice must have that code, expectedTaxRateIds and no others, expectedTotalTax, no AST_TAX_OVERRIDE, and the same lines, or the result is ok:false with status tax_code_changed or tax_mismatch. Does not delete.',
    {
      customerId: { type: 'string' },
      txnDate: { type: 'string' },
      dueDate: { type: 'string' },
      docNumber: { type: 'string', description: 'Jobber invoice number to store as DocNumber.' },
      privateNote: { type: 'string' },
      customerMemo: { type: 'string', description: 'Customer-facing memo. This does not email the customer.' },
      id: { type: 'string' },
      syncToken: { type: 'string' },
      setLineTaxCodes: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['lineId', 'taxCode'],
          properties: {
            lineId: { type: 'string' },
            taxCode: { type: 'string', enum: ['TAX', 'NON'] },
          },
        },
        description: 'Update only, with syncToken and expectedTotalTax, without lines, totalTax, retaxLineIds, or a ship-address update. Sparse-resends the live Line array and sets TaxCodeRef on these lines. Keeps the saved TxnTaxCodeRef. Keeps UseAutomatedSalesTax false when the invoice was saved with it off. Resends BillAddr, ShipAddr, ShipFromAddr, the customer, and the dates as read. expectedTotalTax may be 0. Preview refuses a lineId that is not on the invoice. Confirm checks the saved code, AST_TAX_OVERRIDE, line amounts and items, the requested tax codes, and TotalTax.',
      },
      retaxLineIds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Update only, with syncToken and txnTaxCodeId, without lines, totalTax or other fields. Re-saves the invoice so QuickBooks computes the tax itself (no override): resends the live Line array sparse with these line ids set TAX (their TaxClassificationRef is dropped, a harmless defensive step since QuickBooks takes the class from the item), plus the live ShipAddr/ShipFromAddr and TxnTaxCodeRef. Refused when a listed line item is not Taxable, the SyncToken changed, the invoice has no ShipFromAddr, or it has any line other than sales and subtotal lines (a sparse Line array would delete discount, description-only or group lines). If the saved code, county rate or NetAmountTaxable is not what was asked, the result is ok:false with status tax_code_changed.',
      },
      totalTax: { type: 'number', description: 'Under Automated Sales Tax QuickBooks prorates this over the code it assigns and may replace TxnTaxCodeRef (saved code is checked and flagged as taxCodeChanged); prefer retaxLineIds. Update only, without lines or privateNote, and requires syncToken. Sparse-sets TxnTaxDetail.TotalTax (a tax override) so the saved tax matches the billed tax. Confirm refuses when the live SyncToken differs. Lines and addresses stay as saved. On a cdtfaVerified ship-address update this is optional: it sets TotalTax on the partner tax code. Omit it so QuickBooks applies that code\'s rates. A TotalTax-only payload leaves AST_TAX_OVERRIDE and fails the ship-address post-check.' },
      txnTaxCodeId: { type: 'string', description: 'Required with totalTax or restoreTaxCode: the TaxCode id to keep on TxnTaxDetail, for example 3.' },
      restoreTaxCode: { type: 'boolean', description: 'Tax-only update. Sends UseAutomatedSalesTax false, TxnTaxCodeRef, and the live ShipAddr and ShipFromAddr. Does not send lines or TotalTax. Requires syncToken, txnTaxCodeId, expectedTaxRateIds, and expectedTotalTax. Confirm fails when the saved code, TaxRateRef list, or TotalTax differs. Use this to put invoice 39425 back on code 3 with rates 3, 4 and 5.' },
      forceTaxableLineIds: { type: 'array', items: { type: 'string' }, description: 'On create, 0-based indexes of lines to send as TAX. On update, those indexes or line ids. Marks the line TAX even when the QuickBooks item is Taxable false. An exempt tax category still refuses the write. Invoice 5886 uses index 0 for a $71 contactor plus an absorb line on item 1715.' },
      cdtfaVerified: { type: 'boolean', description: 'Required to pin expectedTaxCodeId with UseAutomatedSalesTax false. The caller has checked CDTFA that this jobsite is unincorporated even though the mailing city is a city QuickBooks geocodes inside city limits (Temecula). Pass shipAddr and/or shipFromAddr, or reuseLiveAddress.' },
      reuseLiveAddress: { type: 'boolean', description: 'With cdtfaVerified, resend ShipAddr and ShipFromAddr exactly as they were read. Do not pass shipAddr or shipFromAddr. The customer-visible address stays as it is; only the tax hold is applied.' },
      shipAddr: {
        type: 'object',
        additionalProperties: false,
        description: 'Ship-to postal address to resend in full. Line1, City, CountrySubDivisionCode, and PostalCode are required. No coordinates in the lines.',
        properties: {
          Line1: { type: 'string' },
          Line2: { type: 'string' },
          Line3: { type: 'string' },
          Line4: { type: 'string' },
          Line5: { type: 'string' },
          City: { type: 'string' },
          Country: { type: 'string' },
          CountrySubDivisionCode: { type: 'string' },
          PostalCode: { type: 'string' },
        },
      },
      shipFromAddr: {
        type: 'object',
        additionalProperties: false,
        description: 'Ship-from postal address, same shape as shipAddr. California district tax follows the ship-to address, so this alone does not remove a Temecula city rate.',
        properties: {
          Line1: { type: 'string' },
          Line2: { type: 'string' },
          Line3: { type: 'string' },
          Line4: { type: 'string' },
          Line5: { type: 'string' },
          City: { type: 'string' },
          Country: { type: 'string' },
          CountrySubDivisionCode: { type: 'string' },
          PostalCode: { type: 'string' },
        },
      },
      expectedTaxCodeId: { type: 'string', description: 'TaxCode the saved invoice must keep, for example 23 for unincorporated Riverside. Required with cdtfaVerified.' },
      expectedTaxRateIds: { type: 'array', items: { type: 'string' }, description: 'TaxRate ids that must be on the saved invoice and no others. Unincorporated Riverside is ["3","25","9"]. Rate 13 (Temecula city) fails the check.' },
      expectedTotal: { type: 'number', description: 'Invoice TotalAmt the saved line update must match, within one cent. The sales line sum plus expectedTotalTax must equal this. On a TxnDate-only update it must equal the TotalAmt already on the invoice, and the saved total must stay the same.' },
      expectedTotalTax: { type: 'number', description: 'TotalTax the saved invoice must match, within one cent. 0 is allowed on setLineTaxCodes and on a line update. 193.75 is 7.75 percent of a 2500 taxable amount (invoice total 34693.75 when the pre-tax total is 34500). On a TxnDate-only update it must equal TxnTaxDetail.TotalTax before the write, and the saved tax must stay the same.' },
      lines: {
        type: 'array',
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['amount', 'itemId'],
          properties: {
            amount: { type: 'number', description: 'May be negative for a discount or credit line.' },
            itemId: { type: 'string' },
            description: { type: 'string' },
            quantity: { type: 'number' },
            unitPrice: { type: 'number' },
            lineId: { type: 'string', description: 'On an update, the existing sales line to change. Omit to add a line.' },
            taxCode: { type: 'string', enum: ['TAX', 'NON'] },
          },
        },
      },
    },
    []
  ),
  tool(
    'qbo_categorize_purchase',
    'Set the expense account on an existing QuickBooks purchase. Preview is the default and returns the line account changes. confirm:true reads the purchase and posts those AccountRef values to whatever environment the env vars select. Pass accountId for every account-based line, or lines: [{ lineId, accountId }]. Does not create or delete a purchase.',
    {
      id: { type: 'string' },
      accountId: { type: 'string' },
      privateNote: { type: 'string' },
      lines: {
        type: 'array',
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['lineId', 'accountId'],
          properties: { lineId: { type: 'string' }, accountId: { type: 'string' } },
        },
      },
    },
    ['id']
  ),
  tool(
    'qbo_bill',
    'Create or update a QuickBooks bill. Preview is the default. confirm:true posts to whatever environment the env vars select. Pass id to update. Does not delete or pay the bill (use qbo_bill_payment to pay).',
    {
      vendorId: { type: 'string' },
      txnDate: { type: 'string' },
      dueDate: { type: 'string' },
      docNumber: { type: 'string' },
      privateNote: { type: 'string' },
      id: { type: 'string' },
      syncToken: { type: 'string' },
      lines: {
        type: 'array',
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['amount', 'accountId'],
          properties: {
            amount: { type: 'number' },
            accountId: { type: 'string' },
            description: { type: 'string' },
            customerId: { type: 'string' },
          },
        },
      },
    },
    []
  ),
  tool(
    'qbo_bill_payment',
    'Create a QuickBooks bill payment (check or credit card) and apply it to bills. Preview is the default. confirm:true posts to whatever environment the env vars select. totalAmt must equal the applications. Does not delete.',
    {
      vendorId: { type: 'string' },
      totalAmt: { type: 'number' },
      payType: { type: 'string', enum: ['Check', 'CreditCard'] },
      bankAccountId: { type: 'string', description: 'Required when payType is Check.' },
      creditCardAccountId: { type: 'string', description: 'Required when payType is CreditCard.' },
      txnDate: { type: 'string' },
      privateNote: { type: 'string' },
      applications: {
        type: 'array',
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['billId', 'amount'],
          properties: { billId: { type: 'string' }, amount: { type: 'number' } },
        },
      },
    },
    ['vendorId', 'totalAmt', 'payType', 'applications']
  ),
  tool(
    'qbo_attach_note',
    'Attach a memo or note to a QuickBooks transaction. mode private_note (default) sets PrivateNote. mode customer_memo sets Invoice CustomerMemo and does not email. On an Invoice, both modes read the invoice and resend UseAutomatedSalesTax false, the held TxnTaxCodeRef, and the ship addresses. Confirm fails when the saved code or rate ids differ, and writes that on the audit row. A Bill sparse update is rejected unless VendorRef is sent, so confirm reads the bill and resends that ref with the note. Purchase resends PaymentType and AccountRef, BillPayment resends VendorRef, PayType, and the check or card account, Deposit resends DepositToAccountRef, and Payment, CreditMemo, and SalesReceipt resend CustomerRef. Lines, amounts, and every other field stay as they are. mode attachable creates an Attachable note with IncludeOnSend false. Preview is the default. confirm:true posts to whatever environment the env vars select.',
    {
      entityType: { type: 'string' },
      entityId: { type: 'string' },
      note: { type: 'string' },
      mode: { type: 'string', enum: ['private_note', 'attachable', 'customer_memo'] },
      syncToken: { type: 'string' },
    },
    ['entityType', 'entityId', 'note']
  ),
  tool(
    'qbo_closing_date',
    'Set QuickBooks AccountingInfoPrefs.BookCloseDate (the books close date). Preview shows the sparse Preferences update. confirm:true reads Preferences and posts BookCloseDate to whatever environment the env vars select. Intuit may reject the write; the error is returned and nothing else is changed. Does not close a period by deleting transactions.',
    { closeDate: { type: 'string', description: 'YYYY-MM-DD. The books are closed through this date.' } },
    ['closeDate']
  ),
  tool(
    'qbo_item_tax_category',
    'Set the sales tax category (TaxClassificationRef) and optionally the Taxable flag on one QuickBooks item. Sparse update; name, price, accounts and type are unchanged. Preview and confirm both refuse unless the class is on the QuickBooks TaxClassification list, the item Type is one the class applies to (Service classes such as EUC-99990202 for Service items, goods classes such as EUC-09020802 only for Inventory/NonInventory), and syncToken is the live one. confirm:true reads the item again (audited as prior_state, so qbo_revert_batch can restore it), refuses if the SyncToken or Type changed, and posts to whatever environment the env vars select. Affects new and resaved transactions that use the item.',
    {
      itemId: { type: 'string' },
      taxClassificationId: { type: 'string', description: 'Tax category id, for example EUC-99990202-V1-00020000 (Service marked taxable).' },
      taxable: { type: 'boolean' },
      syncToken: { type: 'string', description: 'The item SyncToken you read. Refused when QuickBooks has a different one.' },
    },
    ['itemId', 'taxClassificationId', 'syncToken']
  ),
  tool(
    'qbo_void',
    'Void a QuickBooks Invoice or Payment. Preview is the default. confirm:true posts operation=void to whatever environment the env vars select. This is not a delete. Journal entries are reversed with qbo_journal_entry, not voided. reason is stored in the audit log.',
    {
      entityType: { type: 'string', enum: ['Invoice', 'Payment'] },
      entityId: { type: 'string' },
      syncToken: { type: 'string' },
      reason: { type: 'string' },
    },
    ['entityType', 'entityId', 'reason']
  ),
  tool(
    'qbo_import_jobber_invoices',
    'Import Jobber invoices into QuickBooks one at a time. DocNumber is the invoice number. Customer and item match an explicit customerIds or itemIds entry, otherwise one exact DisplayName or Name. More than one match blocks that invoice. createCustomers:true creates a missing customer. Discounts become a negative line. Payment date and amount come from the Jobber payment record when one exists. payments: payout groups those payments into a new deposit with an optional fee line (feeAmount, feeAccountId, depositToAccountId). taxOverride:true sets TotalTax to the Jobber tax. A negative line Jobber taxed, such as a warranty credit, stays TAX when that matches Jobber tax within $0.01 (invoice 6030). It is sent NON when taxable would not match, including a negative taxable sum or a Jobber tax of $0 (invoice 5898, a $200 untaxed line and a taxable -$50 line). negativeLinesNonTaxable forces those lines NON on one invoice. forceNonTaxableLineIds sends those Jobber lines as NON on one invoice and refuses the invoice when the computed tax then differs from the Jobber tax. A TAX line on an item marked Taxable false is a warning, not a refusal, and that amount stays in the taxable base. allowTaxOnNonTaxableItems is not required for that case and does not lift an exempt-category block. Exempt categories such as EUC-99990101 still block the invoice, and the computed-tax check still runs. The flag and reason are on the preview and the write audit. A discount is TAX or NON depending on which one makes the tax match Jobber within $0.01. Invoice 6007 is a $500 discount on $6,356 at 7.75 percent: Jobber tax is $453.84, so the discount is TAX. A non-taxable discount on that invoice would be $492.59 and is not what is sent. Invoice 6072 is a $1,000 discount on $21,742.52 at 7.75 percent: Jobber tax is $1,685.05, so the discount stays NON. A taxable discount there would be $1,607.55. Pass discountTaxable to force one side. If neither computed tax is within $0.01, that invoice is refused. A discount on an invoice with no tax stays NON. absorbTaxShortfall posts the CDTFA tax and a negative non-taxable Sales tax absorbed by SCWS line so the invoice total equals the Jobber total. The item id is looked up and must already be active, non-taxable, and posted to income account 18 (Taxes). Invoice lines post to the income account, so an expense account of 18 is not enough. Item 526 discount, which posts to Sales, is refused. The item is not created. absorbTaxShortfall cannot be combined with taxOverride. Confirm still checks tax within $0.01, and with absorbTaxShortfall also checks the total and that absorbed line. Item names match itemIds without regard to case, then an exact QuickBooks item name. The Jobber name Service Call is item 1010000962 even when QuickBooks has an item of that name with id 3, because item 3 posts to expense account 16. An item whose income account is an expense account is refused on every invoice line, except item 1715 on a negative line. Only if both miss, a name containing hoist maps to 1519, parts to 391, and labor to 30, without regard to case. Parts is used before labor, and hoist before both. The preview reports discountTax (the side picked, the tax both ways, and bothMatch when both are within $0.01), fallbackItemUsed, itemTaxCategory, and expectedTaxableAmount on each line. Before any write, the QuickBooks item on each TAX line is read. An exempt tax category such as EUC-99990101 blocks that invoice. An item marked Taxable false does not: QuickBooks still taxes a TAX line on it, so the amount stays in the taxable base and the preview warns. A missing tax rate sets taxRateWarning and confirm will not post that invoice. The tax computed from the line flags and the tax code rate must be within $0.01 of Jobber or the invoice is refused. Confirm runs those checks before creating the invoice. taxOverride still sets TotalTax to the Jobber tax and does not skip the exempt-item check. discountTaxable, taxRate, and negativeLinesNonTaxable apply to one invoice only. An exact item named Hoist cable 1/4 in is not replaced by the hoist rule. Thousand Palms and Homeland are Riverside unincorporated (23). Upland, Highland, and Twentynine Palms use San Bernardino County code 31. Joshua Tree is San Bernardino County unincorporated (31). Caliente Springs is Riverside County unincorporated (23), not the Desert Hot Springs city code. A city that is still not on the map blocks on the county rate unless it is also in cdtfaVerifiedCities and the caller passes taxCodeByCity or txnTaxCodeId for a tax code whose county is already known. The county then comes from that code. A tax code alone, or a CDTFA city alone, still blocks. A saved invoice that carries another county rate is still refused. A TaxCode id that is not already in QuickBooks is refused. The import does not create tax codes. The preview reports CustomerMemo length and whether it was cut at 1,000 characters. Queries run sequentially and back off on HTTP 429. Header tax is a TaxCode id (San Diego County 3, Menifee 30, Murrieta 25, La Quinta 59, Desert Hot Springs 34, Indio 35, other Riverside County places 23, San Bernardino County unincorporated 31, Yucaipa 46, San Bernardino city 55). A Temecula mailing address is geocoded to city code 29 (rate 13) even with a house number; Murrieta and Hemet unincorporated addresses stay on 23. cdtfaVerifiedCities sets UseAutomatedSalesTax false so the requested code and its rates are kept. A taxCodeByCity entry only overrides the code and leaves Automated Sales Tax on. The saved invoice for a CDTFA-verified city must then match that code, the rate set for that code (23 is 3/9/25 and not 13), Jobber TotalTax, and must not be AST_TAX_OVERRIDE. ShipAddr and ShipFromAddr are the Jobber property address (structured, FreeFormAddress false) so Automated Sales Tax uses the jobsite instead of the company address. An invoice with no job uses one client property (addressSource client_property) or the billing address. Several different client properties set addressSource client_property_ambiguous, list those properties on addressWarning, and block confirm until jobsitePropertyId or jobsiteOverrideReason is passed. An invoice with no property street, city, and postal code is blocked, and so is an invoice whose jobs use different properties. A missing tax rate is reported as taxRateWarning instead of skipping the check quietly. An invoice whose total or taxable subtotal is negative is refused. A smaller discount is still allowed. PrivateNote on a create includes [batch:<batchId>] once when batchId is set. County rates are fixed ids, 4 for San Diego County, 25 for Riverside County and 26 for San Bernardino County, because TaxRate names are hashes. Preview blocks with ok false when those ids cannot be checked against TaxCode 3, 23 and 31, and nothing is posted. Confirm requires the jobsite county rate (4, 25 or 26) on the saved tax lines and the other county ids to be absent, and TotalTax within $0.01 of the Jobber tax. A mismatch stops the chunk before payments and writes audit status tax_mismatch. Each call processes at most 10 invoices and returns nextCursor. Skips a DocNumber that already exists. confirm:true posts the chunk to whatever environment the env vars select (the configured write target, production when QBO_WRITE_ENVIRONMENT=production) and requires batchId. Does not email.',
    {
      invoiceNumbers: { type: 'array', items: { type: 'string' }, maxItems: 500 },
      fromInvoice: { type: 'integer' },
      toInvoice: { type: 'integer' },
      cursor: { type: 'string', description: 'nextCursor from the previous chunk. Inclusive invoice number to start at.' },
      limit: { type: 'integer', description: 'Invoices to process this call. Default 8, max 10.' },
      payments: { type: 'string', enum: ['none', 'undeposited', 'deposit', 'payout'] },
      depositId: { type: 'string', description: 'Existing QBO deposit to attach new payments to. Required when payments is deposit. Use qbo_relink_deposit when that deposit already credits 4010 Sales.' },
      depositToAccountId: { type: 'string', description: 'Bank account for payments: payout.' },
      payoutDate: { type: 'string', description: 'YYYY-MM-DD for the payout deposit. Defaults to the latest payment date in the chunk.' },
      feeAmount: { type: 'number', description: 'Jobber card or ACH fee subtracted on the payout deposit. Requires feeAccountId.' },
      feeAccountId: { type: 'string', description: 'Expense account for the payout fee line.' },
      taxOverride: { type: 'boolean', description: 'Set TxnTaxDetail.TotalTax to the Jobber tax amount so the tax matches to the cent.' },
      createCustomers: { type: 'boolean', description: 'Create a QuickBooks customer when the exact DisplayName is missing. Does not guess among several matches.' },
      customerIds: { type: 'object', additionalProperties: { type: 'string' }, description: 'Jobber client name to QuickBooks customer id. Skips the name lookup for those clients.' },
      itemIds: { type: 'object', additionalProperties: { type: 'string' }, description: 'Jobber line name to QuickBooks item id. Matching ignores case and skips the name lookup. Service Call maps to 1010000962 unless this map sets it. Fallback rules (hoist 1519, parts 391, labor 30) run only when this map and an exact QuickBooks name both miss. The preview line fallbackItemUsed is true when a fallback id was used.' },
      discountTaxable: { type: 'boolean', description: 'Force the Jobber discount line to TAX (true) or NON (false). One invoice only. When omitted, the import computes tax both ways and keeps the closer side within $0.01 of the Jobber tax. A tie stays NON. If neither fits, that invoice is refused. The preview discountTax reports the side, the tax both ways, and bothMatch.' },
      negativeLinesNonTaxable: { type: 'boolean', description: 'Force every negative Jobber line item to NON. One invoice only. When omitted, a negative line Jobber marked taxable stays TAX when that matches Jobber tax within $0.01 (a warranty credit) and is sent NON when taxable would not match, including a negative taxable sum or a Jobber tax of $0.' },
      forceTaxableLineIds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Jobber line ids, or 0-based line indexes, to send as TAX even when Jobber marks the line non-taxable or the QuickBooks item is Taxable false. One invoice only. An exempt tax category still refuses the invoice. Invoice 5886 forces the $71 contactor line TAX so the tax is $5.50, with an absorb line on item 1715.',
      },
      forceNonTaxableLineIds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Jobber line ids, or 0-based line indexes, to send as NON even when Jobber marks the line taxable. One invoice only. Use when the invoice tax is 0 but stale line flags still say taxable. The invoice is refused when the tax computed after that change differs from the Jobber tax.',
      },
      allowTaxOnNonTaxableItems: { type: 'boolean', description: 'No longer required for an item marked Taxable false. That case warns and the amount stays in the taxable base. Exempt categories such as EUC-99990101 still refuse the invoice, and this flag does not lift that block. If passed, reason is required and both are stored on the write audit.' },
      reason: { type: 'string', description: 'Required only when allowTaxOnNonTaxableItems is true. Stored on the write audit. It does not change the Taxable false warning.' },
      taxRate: { type: 'number', description: 'Combined tax rate used to choose whether a discount is taxable. Pass 0.0775 or 7.75. One invoice only. When omitted, the rate is the sum of that TaxCode rate percents from QuickBooks. When that rate cannot be read, the preview sets taxRateWarning and confirm will not post that invoice.' },
      jobsitePropertyId: { type: 'string', description: 'Client property id to use as the jobsite when the invoice has no job and the client has several properties. One invoice only. addressSource becomes client_property.' },
      jobsiteOverrideReason: { type: 'string', description: 'Use the single billing-flagged property when several client properties differ and no jobsitePropertyId is passed. One invoice only. The reason is included in addressWarning. addressSource stays client_property_ambiguous.' },
      discountItemId: { type: 'string', description: 'QuickBooks item for the Jobber discount line. Defaults to the one active item named Discount (any case), then the first positive line item.' },
      txnTaxCodeId: { type: 'string', description: 'TaxCode id applied to every invoice in this call, for example 3. Looked up by id, not by name.' },
      taxCodeByCity: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'City to TaxCode id overrides, for example {"Anza":"23","San Marcos":"40","Wildomar":"33"}. This only changes the header code that is sent. Automated Sales Tax stays on, so an already-working preview is unchanged. To keep the code against AST, pass the city in cdtfaVerifiedCities.',
      },
      cdtfaVerifiedCities: {
        type: 'array',
        items: { type: 'string' },
        description: 'Mailing cities verified with CDTFA as unincorporated. Those invoices are created with UseAutomatedSalesTax false and the city tax code (taxCodeByCity or the default map). Temecula needs this. Murrieta and Hemet unincorporated addresses do not. When the city is not on the county map, listing it here and also passing taxCodeByCity or txnTaxCodeId for a tax code whose county is known resolves the county from that code. Either one alone does not.',
      },
      absorbTaxShortfall: {
        type: 'object',
        additionalProperties: false,
        description: 'Opt in for one invoice. Posts CDTFA tax (expectedQboTax) and a negative non-taxable Sales tax absorbed by SCWS line so the invoice total stays the Jobber total. itemId is looked up and must be an active non-taxable item whose income account is 18 (Taxes). Invoice lines post to the income account, so an expense account of 18 is not enough. Item 526 discount is refused. The item is not created. Cannot be combined with taxOverride.',
        required: ['expectedQboTax', 'jobberTax', 'expenseAccountId', 'itemId'],
        properties: {
          expectedQboTax: { type: 'number' },
          jobberTax: { type: 'number' },
          expenseAccountId: { type: 'string', enum: ['18'] },
          itemId: { type: 'string' },
        },
      },
    },
    []
  ),
  tool(
    'qbo_relink_deposit',
    'Replace one deposit line that posts to an income account with a payment of the same amount, then link that payment on the deposit. The deposit total does not change. Pass existingPaymentId to use a payment that already exists (nothing is created and nothing is deleted). A fully unapplied payment (unapplied amount equals its total) can replace a non-linked 4010 Sales line (account 25). When that payment customer differs from the line customer, pass expectedOldCustomerId for the customer on the line. Preview and confirm read TransactionList is_cleared and refuse R or a missing row. The amount, unapplied amount, and customer ids are on the preview and the request id. Otherwise it creates a ReceivePayment applied to the invoice. That payment must be in Undeposited Funds, with no deposit link and unapplied 0. Its customer and amount must match the deposit line, or the customer must be listed in customerAliasIds. Preview is the default and does not read QuickBooks for a newly created payment. confirm:true posts to whatever environment the env vars select and requires batchId. qbo_revert_batch restores the deposit, then deletes a payment this call created. It does not delete an existingPaymentId. salesAccountId is the QuickBooks account id. Pass lineId when more than one line has that amount. Each relink gets its own Intuit requestid. requestId is not accepted. Retries must pass identical arguments. Before creating a payment it refuses when the invoice already has an unlinked payment for that amount and customer. After the write, the saved deposit must have a higher SyncToken, link the payment, and keep the same total, or the call throws. A fully unapplied replacement also checks that every other line, TxnDate, PrivateNote, CurrencyRef, and DepositToAccountRef stayed the same.',
    {
      depositId: { type: 'string' },
      lineId: { type: 'string', description: 'Deposit line id to remove. Optional when amount and salesAccountId match one line.' },
      salesAccountId: { type: 'string', description: 'QuickBooks account id of the income line to remove, such as 4010 Sales.' },
      amount: { type: 'number' },
      invoiceId: { type: 'string' },
      customerId: { type: 'string' },
      txnDate: { type: 'string', description: 'YYYY-MM-DD payment date.' },
      paymentRefNum: { type: 'string' },
      privateNote: { type: 'string' },
      existingPaymentId: { type: 'string', description: 'Link this existing payment instead of creating one. salesAccountId is required. The payment must be in Undeposited Funds (account id, not the account name), with no deposit link and unapplied 0. Preview reads the deposit and payment and shows the line customer, payment customer, invoice DocNumber, and line description. An alias is accepted only when that DocNumber or PaymentRefNum appears on the line, such as Invoice #5977 for DocNumber 5977.' },
      customerAliasIds: { type: 'array', items: { type: 'string' }, description: 'Other customer ids for the same person as the deposit line. Used only when the payment customer differs, and only if the line text contains the payment invoice DocNumber or PaymentRefNum.' },
      expectedOldCustomerId: { type: 'string', description: 'Required when a fully unapplied payment customer differs from the 4010 line customer. Must be the customer currently on that line. Gary Steele is 16505 when the payment is William Moran 16472.' },
    },
    ['depositId', 'amount']
  ),
  tool(
    'qbo_deposit_retag_line',
    'Change the customer on one existing deposit line. Preview and confirm both read the deposit and TransactionList is_cleared for that deposit id. is_cleared R, or a missing row, is refused. confirm:true posts to whatever environment the env vars select and requires batchId. Only Entity changes, and only on a line with no LinkedTxn, amount greater than 0, and account 25 (4010 Sales). newCustomerId must differ from expectedOldCustomerId. Amount, account, TxnDate, PrivateNote, CurrencyRef, DepositToAccountRef, the deposit total, and every other line stay as read. Old and new customer ids are on the preview, the audit row, and the request id. After the write, the saved deposit is checked, including that SyncToken went up, and the call fails if anything besides that Entity changed. Deposit 39106 line of 15200 on account 25 moves from Gary Steele 16505 to William Moran 16472. qbo_revert_batch can restore the deposit. Does not email.',
    {
      depositId: { type: 'string' },
      lineId: { type: 'string' },
      expectedOldCustomerId: { type: 'string', description: 'Customer id currently on the line. The write is refused when it does not match. Gary Steele is 16505.' },
      newCustomerId: { type: 'string', description: 'Customer id to set on Entity. William Moran is 16472.' },
      description: { type: 'string', description: 'Optional note stored on the audit row. It is not written onto the deposit.' },
    },
    ['depositId', 'lineId', 'expectedOldCustomerId', 'newCustomerId']
  ),
  tool(
    'qbo_revert_batch',
    'Undo one batchId. Preview lists the steps. confirm:true posts those undos to whatever environment the env vars select. It restores modified entities from the audited prior state, then deletes payments this batch created, then deletes the other created entities. It uses the ok audit rows for that batch. A pending row is the pre-write intent, not a second write, and a refused row did not post. It does not delete anything the batch did not create. It skips voids and transactions on or before the books close date, and reports those in couldNot. A transaction row with no TxnDate is dated from the live entity before that check. Items and other non-transaction entities are not refused for a missing date. When two ok rows created the same QuickBooks id (a replayed response), it deletes that entity once and lists the extra row in duplicates. A row with status unknown (the post was sent, no response came back) may have posted and is reported in couldNot, never treated as failed.',
    {},
    ['batchId']
  ),
];

function partyName(row: unknown): string {
  if (!row || typeof row !== 'object') return '';
  const record = row as { DisplayName?: unknown; Name?: unknown };
  const display = typeof record.DisplayName === 'string' ? record.DisplayName.trim() : '';
  if (display) return display;
  return typeof record.Name === 'string' ? record.Name.trim() : '';
}

async function resolveDepositEntities(lines: Record<string, unknown>[], deps?: QboWriteDeps): Promise<Record<string, unknown>[]> {
  const query = deps?.qboQuery || ((sql: string) => writeRealmQuery(sql, deps || {}));
  const next: Record<string, unknown>[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line || typeof line !== 'object' || line.entityId === undefined || line.entityId === '') {
      next.push(line);
      continue;
    }
    const givenType = typeof line.entityType === 'string' ? line.entityType.trim().toUpperCase() : '';
    const givenName = typeof line.entityName === 'string' ? line.entityName.trim() : '';
    if (givenType && givenName) {
      next.push(line);
      continue;
    }
    const id = String(line.entityId).trim();
    if (!/^\d{1,20}$/.test(id)) throw new Error(`lines[${index}].entityId must be a QuickBooks id.`);
    const rows = (json: unknown, key: string) => {
      const list = (json as { QueryResponse?: Record<string, unknown> })?.QueryResponse?.[key];
      return Array.isArray(list) ? list : [];
    };
    const wantCustomer = givenType !== 'VENDOR';
    const wantVendor = givenType !== 'CUSTOMER';
    const customers = wantCustomer ? rows(await query(`select Id, DisplayName from Customer where Id = '${id}'`), 'Customer') : [];
    const vendors = wantVendor ? rows(await query(`select Id, DisplayName from Vendor where Id = '${id}'`), 'Vendor') : [];
    const customer = customers.find((row) => String((row as { Id?: unknown }).Id) === id);
    const vendor = vendors.find((row) => String((row as { Id?: unknown }).Id) === id);
    if (!givenType && customer && vendor) throw new Error(`entityId ${id} is both a Customer and a Vendor. Pass entityType.`);
    if (!customer && !vendor) throw new Error(`entityId ${id} is not a Customer or a Vendor.`);
    const entityType = givenType || (customer ? 'CUSTOMER' : 'VENDOR');
    const entityName = givenName || partyName(entityType === 'CUSTOMER' ? customer : vendor);
    if (!entityName) throw new Error(`entityId ${id} has no DisplayName.`);
    next.push({ ...line, entityType, entityName });
  }
  return next;
}

export async function callQboWriteTool(
  name: string,
  args: Record<string, unknown>,
  deps?: QboWriteDeps
): Promise<McpToolResult> {
  if (!isQboWriteTool(name)) {
    return { content: [{ type: 'text', text: JSON.stringify({ error: `Unknown QuickBooks tool: ${name}` }) }], isError: true };
  }
  if (name === 'qbo_revert_batch') {
    const result = await runBatchRevert(args, deps);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: result.ok === false };
  }
  if (name === 'qbo_deposit' && Array.isArray(args.lines)) {
    try {
      args = { ...args, lines: await resolveDepositEntities(args.lines as Record<string, unknown>[], deps) };
    } catch (error) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: error instanceof Error ? error.message : String(error) };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
  }
  if (name === 'qbo_import_jobber_invoices') {
    const result = await runJobberInvoiceImport(args, deps);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: result.ok === false };
  }
  if (name === 'qbo_relink_deposit') {
    const result = await runRelinkDeposit(args, deps);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: result.ok === false };
  }
  if (name === 'qbo_deposit_retag_line') {
    const result = await runDepositRetag(args, deps);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: result.ok === false };
  }
  if (name === 'qbo_invoice' && (args.reuseLiveAddress === true || (typeof args.reuseLiveAddress === 'string' && args.reuseLiveAddress.trim().toLowerCase() === 'true'))) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!/^\d+$/.test(id)) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: 'id must be a QuickBooks invoice id.' };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
    const query = deps?.qboQuery || ((sql: string) => writeRealmQuery(sql, deps || {}));
    const json = (await query(`select * from Invoice where Id = '${id}'`)) as { QueryResponse?: { Invoice?: unknown } };
    const list = json?.QueryResponse?.Invoice;
    const rows = Array.isArray(list) ? list : list ? [list] : [];
    const invoice = rows.find((row) => String((row as { Id?: unknown })?.Id) === id) as Record<string, unknown> | undefined;
    if (!invoice) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: `Invoice ${id} was not found in QuickBooks.` };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
    args = { ...args, liveInvoice: invoice };
  }
  const restoreTaxCode = args.restoreTaxCode === true || (typeof args.restoreTaxCode === 'string' && args.restoreTaxCode.trim().toLowerCase() === 'true');
  if (name === 'qbo_invoice' && args.id && (restoreTaxCode || (args.totalTax !== undefined && args.totalTax !== null && args.totalTax !== ''))) {
    const loaded = await readLiveInvoice(String(args.id), deps);
    if (!loaded.ok) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: loaded.error };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
    args = { ...args, liveInvoice: loaded.invoice };
  }
  if (name === 'qbo_invoice' && Array.isArray(args.forceTaxableLineIds) && args.forceTaxableLineIds.length) {
    const checked = await checkForceTaxableLines(args, deps);
    if (!checked.ok) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: checked.error };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
  }
  if (name === 'qbo_invoice' && args.id && Array.isArray(args.lines) && args.lines.length && !Array.isArray(args.setLineTaxCodes) && !Array.isArray(args.retaxLineIds)) {
    const checked = await checkInvoiceLineUpdate(args, deps);
    if (!checked.ok) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: checked.error };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
    args = { ...args, liveInvoice: checked.invoice };
  }
  if (name === 'qbo_invoice' && Array.isArray(args.setLineTaxCodes)) {
    const checked = await checkSetLineTax(args, deps);
    if (!checked.ok) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: checked.error };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
    args = { ...args, liveInvoice: checked.invoice };
  }
  if (name === 'qbo_invoice' && args.id && !args.liveInvoice) {
    const loaded = await readLiveInvoice(String(args.id), deps);
    if (!loaded.ok) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: loaded.error };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
    args = { ...args, liveInvoice: loaded.invoice };
  }
  if (name === 'qbo_invoice' && Array.isArray(args.retaxLineIds)) {
    // The body is built from the live invoice, so the preview shows exactly what confirm will send.
    const checked = await checkInvoiceRetax(args, deps);
    if (!checked.ok) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: checked.error };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
    args = { ...args, liveInvoice: checked.invoice };
  }
  const attachMode = typeof args.mode === 'string' ? args.mode.trim() : 'private_note';
  if (name === 'qbo_attach_note' && args.entityType === 'Invoice' && (attachMode === 'private_note' || attachMode === 'customer_memo') && !args.liveInvoice) {
    const loaded = await readLiveInvoice(String(args.entityId ?? ''), deps);
    if (!loaded.ok) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: loaded.error };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
    args = { ...args, liveInvoice: loaded.invoice };
  }
  if (name === 'qbo_item_tax_category') {
    // Checked against the live TaxClassification list and item Type on preview and confirm.
    const checked = await checkItemTaxCategory(args, deps);
    if (!checked.ok) {
      const refused = { ok: false, dryRun: true, wrote: false, refused: true, error: checked.error };
      return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
    }
    args = { ...args, applicableTo: checked.applicableTo };
  }
  const result = await runQboWrite(name, args, deps);
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    isError: result.ok ? undefined : true,
  };
}
