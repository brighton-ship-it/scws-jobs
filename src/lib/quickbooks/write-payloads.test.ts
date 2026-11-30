import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyRead,
  applyPurchaseAccounts,
  buildDeposit,
  buildInvoice,
  buildItemTaxCategory,
  buildJournalEntry,
  buildQboPlan,
  buildVoid,
  preferencesCloseDateBody,
  replaceDepositSalesLine,
  resolveRequestId,
  idempotencyPayload,
  retaxInvoiceBody,
  savedTaxCode,
  inspectSavedInvoiceTax,
  inspectSavedInvoiceTotals,
  inspectSavedDeposit,
  depositPaymentProblem,
  inspectSavedLineTax,
  buildAttachNote,
  buildPayment,
} from './write-payloads.ts';

const lines = [
  { postingType: 'Debit', amount: 12.5, accountId: '80', description: 'Supplies' },
  { postingType: 'Credit', amount: 12.5, accountId: '35' },
];

test('journal preview body balances and has no delete operation', () => {
  const plan = buildJournalEntry({ lines, txnDate: '2026-10-31', privateNote: 'month-end', docNumber: 'JE-1' });
  assert.equal(plan.action, 'create');
  assert.equal(plan.path, '/journalentry');
  assert.equal(plan.operation, undefined);
  assert.deepEqual(plan.body, {
    TxnDate: '2026-10-31',
    PrivateNote: 'month-end',
    DocNumber: 'JE-1',
    Line: [
      {
        Description: 'Supplies',
        Amount: 12.5,
        DetailType: 'JournalEntryLineDetail',
        JournalEntryLineDetail: { PostingType: 'Debit', AccountRef: { value: '80' } },
      },
      {
        Amount: 12.5,
        DetailType: 'JournalEntryLineDetail',
        JournalEntryLineDetail: { PostingType: 'Credit', AccountRef: { value: '35' } },
      },
    ],
  });
  assert.throws(() => buildJournalEntry({ lines: [{ postingType: 'Debit', amount: 1, accountId: '1' }] }), /balance/);
});

test('identical payloads share a request id and a different amount does not', () => {
  const plan = buildJournalEntry({ lines, txnDate: '2026-10-31' });
  const again = buildJournalEntry({ lines, txnDate: '2026-10-31' });
  const other = buildJournalEntry({
    lines: [
      { postingType: 'Debit', amount: 12.51, accountId: '80' },
      { postingType: 'Credit', amount: 12.51, accountId: '35' },
    ],
    txnDate: '2026-10-31',
  });
  assert.equal(resolveRequestId('qbo_journal_entry', plan.body), resolveRequestId('qbo_journal_entry', again.body));
  assert.notEqual(resolveRequestId('qbo_journal_entry', plan.body), resolveRequestId('qbo_journal_entry', other.body));
  assert.equal(resolveRequestId('qbo_journal_entry', plan.body, 'retry-key-1'), 'retry-key-1');
});

test('invoice body never asks QuickBooks to email', () => {
  const plan = buildInvoice({
    customerId: '10',
    docNumber: '5830',
    txnDate: '2026-10-01',
    lines: [{ amount: 40, itemId: '3', description: 'Service', quantity: 1, unitPrice: 40 }],
  });
  const body = plan.body || {};
  assert.equal(body.DocNumber, '5830');
  assert.equal('EmailStatus' in body, false);
  assert.equal('BillEmail' in body, false);
  const stamped = buildInvoice({
    customerId: '10',
    docNumber: '5831',
    privateNote: 'shop copy',
    batchId: 'oct-2026',
    lines: [{ amount: 40, itemId: '3', quantity: 1, unitPrice: 40 }],
  });
  assert.equal(stamped.body?.PrivateNote, 'shop copy [batch:oct-2026]');
  const again = buildInvoice({
    customerId: '10',
    docNumber: '5831',
    privateNote: 'shop copy [batch:oct-2026]',
    batchId: 'oct-2026',
    lines: [{ amount: 40, itemId: '3', quantity: 1, unitPrice: 40 }],
  });
  assert.equal(again.body?.PrivateNote, 'shop copy [batch:oct-2026]');
  const update = buildInvoice({ id: '44', syncToken: '2', privateNote: 'follow up', batchId: 'oct-2026' });
  assert.equal(update.read?.apply, 'appendPrivateNote');
  assert.equal('PrivateNote' in (update.body || {}), false);
  const untouched = buildInvoice({ id: '44', syncToken: '2', txnDate: '2026-10-02', batchId: 'oct-2026', expectedTotal: 40, expectedTotalTax: 0 });
  assert.equal(untouched.read?.apply, 'syncToken');
  assert.equal('PrivateNote' in (untouched.body || {}), false);
  const appended = applyRead(update, { Invoice: { Id: '44', SyncToken: '9', PrivateNote: 'shop copy [batch:oct-2026]' } });
  assert.equal(appended.PrivateNote, 'shop copy [batch:oct-2026]\nfollow up');
  const appendedAgain = applyRead(update, { Invoice: { Id: '44', SyncToken: '9', PrivateNote: appended.PrivateNote } });
  assert.equal(appendedAgain.PrivateNote, appended.PrivateNote);
});

test('purchase account update and books close date are exact', () => {
  const updated = applyPurchaseAccounts(
    {
      Id: '5',
      SyncToken: '3',
      MetaData: { CreateTime: 'x' },
      Line: [
        {
          Id: '1',
          Amount: 10,
          AccountBasedExpenseLineDetail: { AccountRef: { value: '9' }, BillableStatus: 'NotBillable' },
        },
      ],
    },
    [{ lineId: '1', accountId: '80' }],
    'coded'
  );
  assert.equal(updated.SyncToken, '3');
  assert.equal((updated.MetaData as unknown) ?? null, null);
  const line = (updated.Line as Record<string, unknown>[])[0];
  const detail = line.AccountBasedExpenseLineDetail as { AccountRef: { value: string } };
  assert.equal(detail.AccountRef.value, '80');
  assert.equal(updated.PrivateNote, 'coded');

  const prefs = preferencesCloseDateBody({ Id: '1', SyncToken: '4' }, '2026-10-31');
  assert.deepEqual(prefs, {
    Id: '1',
    SyncToken: '4',
    sparse: true,
    AccountingInfoPrefs: { BookCloseDate: '2026-10-31' },
  });
  assert.equal(JSON.stringify(prefs).includes('password'), false);
});

test('void is operation=void for an invoice or payment only', () => {
  const plan = buildVoid({ entityType: 'Invoice', entityId: '44', syncToken: '2', reason: 'duplicate backfill' });
  assert.equal(plan.operation, 'void');
  assert.equal(plan.path, '/invoice');
  assert.deepEqual(plan.body, { Id: '44', SyncToken: '2', sparse: true });
  assert.throws(() => buildQboPlan('qbo_void', { entityType: 'JournalEntry', entityId: '1', reason: 'nope' }), /only voids/);
  assert.throws(() => buildQboPlan('qbo_delete_invoice', {}), /Unknown QuickBooks write tool/);
});

test('a deposit fee line is negative and a sales line relinks to a payment of the same amount', () => {
  const deposit = buildDeposit({
    depositToAccountId: '90',
    txnDate: '2026-10-02',
    lines: [
      { amount: 100, paymentId: '50' },
      { amount: -2.5, accountId: '81', description: 'Jobber fee' },
    ],
  });
  const lines = (deposit.body?.Line || []) as Array<{ Amount: number }>;
  assert.equal(lines[1].Amount, -2.5);
  assert.equal(lines.reduce((sum, line) => sum + line.Amount, 0), 97.5);
  assert.throws(() => buildDeposit({ depositToAccountId: '90', lines: [{ amount: -1, paymentId: '50' }] }), /greater than 0/);

  const updated = replaceDepositSalesLine(
    {
      Id: '9',
      SyncToken: '2',
      Line: [
        { Id: '1', Amount: 100, DepositLineDetail: { AccountRef: { value: '35', name: '4010 Sales' } } },
        { Id: '2', Amount: 10, DepositLineDetail: { AccountRef: { value: '80' } } },
      ],
    },
    { amount: 100, salesAccountId: '35', paymentId: '50' }
  );
  const next = updated.Line as Array<{ Amount: number; DepositLineDetail?: unknown; LinkedTxn?: Array<{ TxnId: string }> }>;
  assert.equal(next.some((line) => line.DepositLineDetail && (line.DepositLineDetail as { AccountRef: { value: string } }).AccountRef.value === '35'), false);
  assert.equal(next.find((line) => line.LinkedTxn)?.LinkedTxn?.[0].TxnId, '50');
  assert.equal(next.reduce((sum, line) => sum + line.Amount, 0), 110);
});

test('a Jobber fee line matches deposit 38538: Entity is {value, name, type} on account 128', () => {
  const plan = buildDeposit({
    depositToAccountId: '29',
    txnDate: '2026-10-30',
    lines: [
      { amount: 393.4, paymentId: '38606' },
      { amount: -106.95, accountId: '128', description: 'Payment fees', entityId: '2385', entityType: 'Customer', entityName: 'Jobber' },
    ],
  });
  const fee = (plan.body?.Line as Array<Record<string, any>>)[1];
  assert.equal(fee.Amount, -106.95);
  assert.equal(fee.Description, 'Payment fees');
  assert.deepEqual(fee.DepositLineDetail, {
    AccountRef: { value: '128' },
    Entity: { value: '2385', name: 'Jobber', type: 'CUSTOMER' },
  });
  assert.deepEqual(plan.expectDepositEntities, [{ value: '2385', name: 'Jobber', type: 'CUSTOMER' }]);
  const saved = inspectSavedDeposit({
    Deposit: {
      Id: '38538',
      Line: [{
        Amount: -106.95,
        Description: 'Payment fees',
        DetailType: 'DepositLineDetail',
        DepositLineDetail: {
          Entity: { value: '2385', name: 'Jobber', type: 'CUSTOMER' },
          AccountRef: { value: '128', name: '6152 Bank & Merchant  Fees:Jobber Payment Fees' },
        },
      }],
    },
  }, plan.expectDepositEntities || []);
  assert.equal(saved.ok, true, saved.reasons.join(' '));
  const dropped = inspectSavedDeposit({
    Deposit: { Line: [{ Amount: -106.95, DepositLineDetail: { AccountRef: { value: '128' } } }] },
  }, plan.expectDepositEntities || []);
  assert.equal(dropped.ok, false);
  assert.match(dropped.reasons.join(' '), /2385 was dropped/);
});

test('a deposit payment is refused unless it is still the same amount in Undeposited Funds', () => {
  const ready = { Id: '38606', TotalAmt: 393.4, UnappliedAmt: 0, DepositToAccountRef: { value: '36', name: 'Undeposited Funds' } };
  assert.equal(depositPaymentProblem(ready, 393.4, '36'), null);
  assert.match(depositPaymentProblem({ ...ready, DepositToAccountRef: { value: '29', name: 'Checking' } }, 393.4, '36') || '', /Undeposited Funds/);
  assert.match(depositPaymentProblem({ ...ready, DepositToAccountRef: { value: '99', name: 'Undeposited Funds' } }, 393.4, '36') || '', /account 99/);
  assert.throws(
    () => buildDeposit({ depositToAccountId: '29', lines: [{ amount: 5, paymentId: '39515' }, { amount: 5, paymentId: '39515' }] }),
    /39515 is on more than one deposit line/
  );
  assert.match(depositPaymentProblem({ ...ready, LinkedTxn: [{ TxnType: 'Deposit' }] }, 393.4, '36') || '', /already linked/);
  assert.match(depositPaymentProblem({ ...ready, UnappliedAmt: 10 }, 393.4, '36') || '', /unapplied/);
  assert.match(depositPaymentProblem({ ...ready, TotalAmt: 100 }, 393.4, '36') || '', /amount changed/);
});

test('unappliedOnly creates a customer payment with no invoice lines in account 36', () => {
  const plan = buildPayment({ customerId: '16472', totalAmt: 15200, txnDate: '2026-11-20', unappliedOnly: true });
  assert.equal(plan.body?.Line, undefined);
  assert.deepEqual(plan.body?.DepositToAccountRef, { value: '36' });
  assert.deepEqual(plan.body?.CustomerRef, { value: '16472' });
  assert.equal(plan.body?.TotalAmt, 15200);
  assert.deepEqual(plan.changes, { unappliedOnly: true, customerId: '16472', totalAmt: 15200, depositToAccountId: '36' });
  assert.throws(() => buildPayment({ customerId: '16472', totalAmt: 15200 }), /applications must be a non-empty array/);
  assert.throws(() => buildPayment({ customerId: '16472', totalAmt: 15200, unappliedOnly: true, applications: [{ invoiceId: '1', amount: 15200 }] }), /cannot be combined/);
  assert.throws(() => buildPayment({ totalAmt: 15200, unappliedOnly: true }), /customerId/);
  assert.throws(() => buildPayment({ customerId: '16472', totalAmt: 15200, unappliedOnly: true, depositToAccountId: '29' }), /account 36/);
});

test('allowUnapplied matches payment 39649 only to the cent', () => {
  const freville = { Id: '39649', TotalAmt: 2835.81, UnappliedAmt: 200, DepositToAccountRef: { value: '36' } };
  assert.equal(depositPaymentProblem(freville, 2835.81, '36', 200), null);
  assert.match(depositPaymentProblem(freville, 2835.81, '36', 199) || '', /unapplied amount is 200, expected 199/);
  assert.match(depositPaymentProblem(freville, 2835.81, '36', 200.01) || '', /expected 200.01/);
  assert.match(depositPaymentProblem(freville, 2835.81, '36') || '', /unapplied amount is 200/);
  assert.doesNotMatch(depositPaymentProblem(freville, 2835.81, '36') || '', /expected/);
  assert.throws(
    () => buildDeposit({ depositToAccountId: '29', lines: [{ amount: -10, accountId: '128', allowUnapplied: 200 }] }),
    /allowUnapplied is only for a payment line/
  );
  const plan = buildDeposit({
    depositToAccountId: '29',
    txnDate: '2026-11-23',
    lines: [{ amount: 2835.81, paymentId: '39649', allowUnapplied: 200 }],
  });
  assert.equal('allowUnapplied' in ((plan.body?.Line as object[])[0] as object), false);
  assert.deepEqual(plan.expectDepositUnapplied, { '39649': 200 });
  assert.deepEqual(plan.changes, { expectDepositUnapplied: { '39649': 200 } });
  const requestId = (allow?: number) => {
    const built = buildDeposit({
      depositToAccountId: '29',
      txnDate: '2026-11-23',
      lines: [{ amount: 2835.81, paymentId: '39649', ...(allow === undefined ? {} : { allowUnapplied: allow }) }],
    });
    return resolveRequestId('qbo_deposit', idempotencyPayload(built));
  };
  const none = requestId();
  const twoHundred = requestId(200);
  const oneFifty = requestId(150);
  assert.notEqual(none, twoHundred);
  assert.notEqual(twoHundred, oneFifty);
  assert.notEqual(none, oneFifty);
  assert.throws(() => buildDeposit({ depositToAccountId: '29', lines: [{ amount: 2835.81, paymentId: '39649', allowUnapplied: true }] }), /must be a money amount/);
  assert.throws(() => buildDeposit({ depositToAccountId: '29', lines: [{ amount: 2835.81, paymentId: '39649', allowUnapplied: [200] }] }), /must be a money amount/);
  assert.throws(() => buildDeposit({ depositToAccountId: '29', lines: [{ amount: 2835.81, paymentId: '39649', allowUnapplied: '200 dollars' }] }), /must be a money amount/);
  assert.throws(() => buildDeposit({ depositToAccountId: '29', lines: [{ amount: 2835.81, paymentId: '39649', allowUnapplied: 200.004 }] }), /at most 2 decimal places/);
  assert.throws(() => buildDeposit({ depositToAccountId: '29', lines: [{ amount: 2835.81, paymentId: '39649', allowUnapplied: 0 }] }), /greater than 0/);
  assert.throws(() => buildDeposit({ depositToAccountId: '29', lines: [{ amount: 2835.81, paymentId: '39649', allowUnapplied: 2835.81 }] }), /less than the line amount/);
});

test('qbo_invoice totalTax sparse-sets a tax override on an existing invoice only', () => {
  const plan = buildInvoice({ id: '39144', syncToken: '0', totalTax: 413.15, txnTaxCodeId: '3' });
  assert.deepEqual(plan.body, { TxnTaxDetail: { UseAutomatedSalesTax: false, TxnTaxCodeRef: { value: '3' }, TotalTax: 413.15 }, Id: '39144', sparse: true, SyncToken: '0' });
  assert.deepEqual(plan.read, { path: '/invoice/39144', apply: 'syncToken' }, 'a tax override always reads the invoice first so prior_state is audited for revert');
  assert.deepEqual(plan.changes, { expectedSyncToken: '0', totalTax: 413.15, txnTaxCodeId: '3' });
  assert.equal(plan.expectTaxCode, '3', 'the saved code is compared after the write');
  assert.throws(() => buildInvoice({ customerId: '1', lines: [{ amount: 1, itemId: '23' }], totalTax: 1, txnTaxCodeId: '3' }), /only for an invoice update/);
  assert.throws(() => buildInvoice({ id: '39144', lines: [{ amount: 1, itemId: '23' }], totalTax: 1, txnTaxCodeId: '3' }), /cannot be combined with lines/);
  assert.throws(() => buildInvoice({ id: '39144', syncToken: '0', totalTax: 1 }), /txnTaxCodeId/);
  assert.throws(() => buildInvoice({ id: '39144', totalTax: 1, txnTaxCodeId: '3' }), /needs syncToken/);
  assert.throws(() => buildInvoice({ id: '39144', syncToken: '0', totalTax: 1, txnTaxCodeId: '3', privateNote: 'x' }), /privateNote/);
});

test('qbo_invoice totalTax confirm refuses when the live SyncToken is not the one passed', () => {
  const plan = buildInvoice({ id: '39144', syncToken: '0', totalTax: 413.15, txnTaxCodeId: '3' });
  assert.throws(() => applyRead(plan, { Invoice: { Id: '39144', SyncToken: '1' } }), /SyncToken 1 in QuickBooks, not 0/);
  const body = applyRead(plan, { Invoice: { Id: '39144', SyncToken: '0' } });
  assert.equal(body.SyncToken, '0');
  assert.deepEqual(body.TxnTaxDetail, { UseAutomatedSalesTax: false, TxnTaxCodeRef: { value: '3' }, TotalTax: 413.15 });
});

test('qbo_item_tax_category is a sparse Item update that reads prior state first', () => {
  const plan = buildItemTaxCategory({ itemId: '1010000474', taxClassificationId: 'EUC-99990202-V1-00020000', taxable: true, syncToken: '1', applicableTo: ['Service'] });
  assert.equal(plan.entity, 'Item');
  assert.equal(plan.action, 'update');
  assert.deepEqual(plan.body, { Id: '1010000474', SyncToken: '1', sparse: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000' }, Taxable: true });
  assert.deepEqual(plan.read, { path: '/item/1010000474', apply: 'itemTaxCategory' });
  assert.throws(() => buildItemTaxCategory({ itemId: '1', taxClassificationId: 'goods', syncToken: '1', applicableTo: ['Service'] }), /taxClassificationId/);
  assert.throws(() => buildItemTaxCategory({ itemId: '1', taxClassificationId: 'EUC-99990202-V1-00020000', applicableTo: ['Service'] }), /syncToken is required/);
  assert.throws(() => buildItemTaxCategory({ itemId: '1', taxClassificationId: 'EUC-99990202-V1-00020000', syncToken: '1' }), /TaxClassification list/);
  assert.equal(buildQboPlan('qbo_item_tax_category', { itemId: '1', taxClassificationId: 'EUC-99990202-V1-00020000', syncToken: '1', applicableTo: ['Service'] }).tool, 'qbo_item_tax_category');
});

test('qbo_item_tax_category confirm refuses a changed SyncToken or an item type the class does not apply to', () => {
  const plan = buildItemTaxCategory({ itemId: '1010000474', taxClassificationId: 'EUC-99990202-V1-00020000', taxable: true, syncToken: '1', applicableTo: ['Service'] });
  assert.throws(() => applyRead(plan, { Item: { Id: '1010000474', SyncToken: '2', Type: 'Service' } }), /SyncToken 2 in QuickBooks, not 1/);
  assert.throws(() => applyRead(plan, { Item: { Id: '1010000474', SyncToken: '1', Type: 'NonInventory' } }), /type NonInventory/);
  const body = applyRead(plan, { Item: { Id: '1010000474', SyncToken: '1', Type: 'Service' } });
  assert.deepEqual(body, { Id: '1010000474', SyncToken: '1', sparse: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000' }, Taxable: true });
});

const alpine = { Id: '46096', Line1: '8770 Harbison Canyon Road', City: 'Alpine', Country: 'United States', CountrySubDivisionCode: 'CA', PostalCode: '91901' };
const live39144 = {
  Id: '39144',
  SyncToken: '1',
  CustomerMemo: { value: 'memo' },
  PrivateNote: '[batch:imp-A-01]',
  ShipAddr: alpine,
  ShipFromAddr: { ...alpine, Id: '46097' },
  TxnTaxDetail: { TxnTaxCodeRef: { value: '24' }, TotalTax: 413.15, TaxReviewStatus: 'AST_TAX_OVERRIDE' },
  Line: [
    { Id: '1', LineNum: 1, Description: 'VFD', Amount: 4981, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '334' }, UnitPrice: 4981, Qty: 1, ItemAccountRef: { value: '25' }, TaxCodeRef: { value: 'TAX' }, TaxClassificationRef: { value: 'EUC-09020802-V1-00120000' } } },
    { Id: '3', LineNum: 3, Description: 'Lumber & Materials', Amount: 150, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '1010000474' }, UnitPrice: 150, Qty: 1, ItemAccountRef: { value: '25' }, TaxCodeRef: { value: 'TAX' }, TaxClassificationRef: { value: 'EUC-99990201-V1-00020000' } } },
    { Id: '4', LineNum: 4, Description: 'Labor', Amount: 1400, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '30' }, UnitPrice: 1400, Qty: 1, ItemAccountRef: { value: '25' }, TaxCodeRef: { value: 'NON' }, TaxClassificationRef: {} } },
    { Amount: 6531, DetailType: 'SubTotalLineDetail', SubTotalLineDetail: {} },
  ],
};

test('qbo_invoice retaxLineIds plans a no-override re-save that is rebuilt from the confirm read', () => {
  const plan = buildInvoice({ id: '39144', syncToken: '1', txnTaxCodeId: '3', retaxLineIds: ['3'] });
  assert.equal(plan.body, null, 'without a live read the body is built on confirm');
  assert.deepEqual(plan.read, { path: '/invoice/39144', apply: 'retaxLines' });
  assert.deepEqual(plan.changes, { expectedSyncToken: '1', retaxLineIds: ['3'], txnTaxCodeId: '3' });
  assert.equal(plan.expectTaxCode, '3');
  assert.throws(() => applyRead(plan, { Invoice: { ...live39144, SyncToken: '2' } }), /SyncToken 2 in QuickBooks, not 1/);
  const body = applyRead(plan, { Invoice: live39144 });
  assert.equal(body.SyncToken, '1');
  assert.deepEqual(body.TxnTaxDetail, { UseAutomatedSalesTax: false, TxnTaxCodeRef: { value: '3' } }, 'no TotalTax, so QuickBooks computes the tax');
  for (const bad of [
    { id: '39144', txnTaxCodeId: '3', retaxLineIds: ['3'] },
    { id: '39144', syncToken: '1', retaxLineIds: ['3'] },
    { id: '39144', syncToken: '1', txnTaxCodeId: '3', retaxLineIds: ['3'], totalTax: 413.15 },
    { id: '39144', syncToken: '1', txnTaxCodeId: '3', retaxLineIds: ['3'], privateNote: 'x' },
    { id: '39144', syncToken: '1', txnTaxCodeId: '3', retaxLineIds: ['3'], lines: [{ amount: 1, itemId: '23' }] },
    { id: '39144', syncToken: '1', txnTaxCodeId: '3', retaxLineIds: [] },
    { customerId: '1', lines: [{ amount: 1, itemId: '23' }], syncToken: '1', txnTaxCodeId: '3', retaxLineIds: ['3'] },
  ]) assert.throws(() => buildInvoice(bad));
});

test('retaxInvoiceBody resends every sales line, clears the class only on retaxed lines, and keeps the addresses', () => {
  const body = retaxInvoiceBody(live39144, ['3'], '3') as any;
  assert.equal(body.sparse, true);
  assert.equal(body.Line.length, 3, 'the subtotal line is dropped');
  assert.deepEqual(body.Line.map((line: any) => line.Id), ['1', '3', '4']);
  assert.equal(body.Line[0].SalesItemLineDetail.TaxClassificationRef.value, 'EUC-09020802-V1-00120000');
  assert.equal(body.Line[1].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
  assert.equal('TaxClassificationRef' in body.Line[1].SalesItemLineDetail, false);
  assert.equal('TaxClassificationRef' in body.Line[2].SalesItemLineDetail, false, 'an empty class is not resent');
  assert.equal(body.Line[2].SalesItemLineDetail.TaxCodeRef.value, 'NON');
  assert.deepEqual(body.ShipAddr, alpine);
  assert.equal(body.ShipFromAddr.Id, '46097');
  assert.equal('CustomerMemo' in body, false);
  assert.equal('PrivateNote' in body, false);
  assert.throws(() => retaxInvoiceBody(live39144, ['9'], '3'), /no sales line 9/);
  assert.throws(() => retaxInvoiceBody({ ...live39144, ShipFromAddr: undefined }, ['3'], '3'), /no ShipFromAddr/);
  assert.equal(savedTaxCode({ Invoice: live39144 }), '24');
  assert.deepEqual(body.Line.map((line: any) => line.Description), ['VFD', 'Lumber & Materials', 'Labor'], 'descriptions are resent as read');
  for (const DetailType of ['DiscountLineDetail', 'DescriptionOnly', 'GroupLineDetail']) {
    assert.throws(() => retaxInvoiceBody({ ...live39144, Line: [...live39144.Line, { Id: '9', DetailType, Amount: 0 }] }, ['3'], '3'), new RegExp(`${DetailType} lines.*would delete them`));
  }
});

const remuda = {
  Line1: '123 Test St',
  City: 'Testville',
  CountrySubDivisionCode: 'CA',
  PostalCode: '00000',
  Country: 'United States',
};

test('cdtfaVerified resends the full postal address and pins the tax code without lines or coordinates', () => {
  const plan = buildInvoice({
    id: '39170',
    syncToken: '0',
    cdtfaVerified: true,
    shipAddr: remuda,
    shipFromAddr: { ...remuda, Line2: 'gate code 1234' },
    expectedTaxCodeId: '23',
    expectedTaxRateIds: ['3', '25', '9'],
    expectedTotalTax: 193.75,
  });
  assert.equal(plan.body && 'Line' in plan.body, false);
  assert.deepEqual(plan.body, {
    Id: '39170',
    SyncToken: '0',
    sparse: true,
    FreeFormAddress: false,
    ShipAddr: remuda,
    ShipFromAddr: { ...remuda, Line2: 'gate code 1234' },
    TxnTaxDetail: { UseAutomatedSalesTax: false, TxnTaxCodeRef: { value: '23' } },
  });
  assert.deepEqual(plan.expectSavedTax, { taxCodeId: '23', rateIds: ['3', '25', '9'], totalTax: 193.75 });
  assert.equal('TotalTax' in (plan.body?.TxnTaxDetail as object), false);
  const reset = buildInvoice({
    id: '39170',
    syncToken: '0',
    cdtfaVerified: true,
    shipAddr: remuda,
    expectedTaxCodeId: '23',
    expectedTaxRateIds: ['3', '9', '25'],
    expectedTotalTax: 193.75,
    totalTax: 193.75,
  });
  assert.equal((reset.body?.TxnTaxDetail as { TotalTax: number }).TotalTax, 193.75);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '0', shipAddr: remuda, expectedTaxCodeId: '23', expectedTaxRateIds: ['3'], expectedTotalTax: 1 }), /cdtfaVerified/);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '0', cdtfaVerified: true, expectedTaxCodeId: '23', expectedTaxRateIds: ['3'], expectedTotalTax: 1 }), /shipAddr/);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '0', cdtfaVerified: true, shipAddr: { ...remuda, Line2: '33.4936, -117.1484' }, expectedTaxCodeId: '23', expectedTaxRateIds: ['3', '25', '9'], expectedTotalTax: 1 }), /Coordinates/);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '0', cdtfaVerified: true, shipAddr: { ...remuda, Lat: '33.49', Long: '-117.14' }, expectedTaxCodeId: '23', expectedTaxRateIds: ['3', '25', '9'], expectedTotalTax: 1 }), /Lat/);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '0', cdtfaVerified: true, shipAddr: { Line1: '123 Test St', City: 'Testville' }, expectedTaxCodeId: '23', expectedTaxRateIds: ['3', '25', '9'], expectedTotalTax: 1 }), /full postal address/);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '0', cdtfaVerified: true, shipAddr: remuda, expectedTaxCodeId: '23', expectedTaxRateIds: ['3', '25', '9'], expectedTotalTax: 1, lines: [{ amount: 1, itemId: '23' }] }), /lines/);
  const live = {
    Id: '39170',
    SyncToken: '0',
    ShipAddr: { Id: '501', Line1: '123 Test St', City: 'Testville', CountrySubDivisionCode: 'CA', PostalCode: '00000', Country: 'United States', Lat: '33.1000', Long: '-117.1000' },
    ShipFromAddr: { Id: '502', Line1: '123 Test St', City: 'Testville', CountrySubDivisionCode: 'CA', PostalCode: '00000' },
  };
  const reused = buildInvoice({
    id: '39170',
    syncToken: '0',
    cdtfaVerified: true,
    reuseLiveAddress: true,
    liveInvoice: live,
    expectedTaxCodeId: '23',
    expectedTaxRateIds: ['3', '25', '9'],
    expectedTotalTax: 193.75,
  });
  assert.deepEqual(reused.body?.ShipAddr, live.ShipAddr);
  assert.deepEqual(reused.body?.ShipFromAddr, live.ShipFromAddr);
  assert.equal(reused.body && 'Line' in reused.body, false);
  assert.equal((reused.body?.TxnTaxDetail as { UseAutomatedSalesTax: boolean }).UseAutomatedSalesTax, false);
  const pending = buildInvoice({
    id: '39170',
    syncToken: '0',
    cdtfaVerified: true,
    reuseLiveAddress: true,
    expectedTaxCodeId: '23',
    expectedTaxRateIds: ['3', '25', '9'],
    expectedTotalTax: 193.75,
  });
  assert.equal(pending.body && 'ShipAddr' in pending.body, false);
  const applied = applyRead(pending, { Invoice: live });
  assert.deepEqual(applied.ShipAddr, live.ShipAddr);
  assert.deepEqual(applied.ShipFromAddr, live.ShipFromAddr);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '0', cdtfaVerified: true, reuseLiveAddress: true, shipAddr: remuda, expectedTaxCodeId: '23', expectedTaxRateIds: ['3', '25', '9'], expectedTotalTax: 1 }), /cannot be combined/);
  assert.throws(() => applyRead(pending, { Invoice: { Id: '39170', SyncToken: '0' } }), /no ShipAddr or ShipFromAddr/);
});

test('the ship-address post-check requires code 23, rates 3/25/9 only, the tax amount, no override, and the same lines', () => {
  const line = { Id: '1', Amount: 34500, Description: 'Well service', DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, Qty: 1, TaxCodeRef: { value: 'TAX' } } };
  const prior = { Id: '39170', SyncToken: '0', TxnDate: '2026-10-01', Line: [line] };
  const expected = { taxCodeId: '23', rateIds: ['3', '25', '9'], totalTax: 193.75 };
  const saved = (patch: Record<string, unknown>) => ({
    Invoice: {
      ...prior,
      SyncToken: '1',
      TxnTaxDetail: {
        TxnTaxCodeRef: { value: '23' },
        TotalTax: 193.75,
        TaxLine: ['3', '25', '9'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })),
      },
      ...patch,
    },
  });
  assert.equal(inspectSavedInvoiceTax(saved({}), expected, prior).ok, true);
  const city = inspectSavedInvoiceTax(saved({
    TxnTaxDetail: {
      TxnTaxCodeRef: { value: '29' },
      TotalTax: 193.75,
      TaxLine: ['3', '9', '13', '25'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })),
    },
  }), expected, prior);
  assert.equal(city.ok, false);
  assert.equal(city.status, 'tax_code_changed');
  assert.match(city.reasons.join(' '), /29/);
  assert.match(city.reasons.join(' '), /13/);
  const amount = inspectSavedInvoiceTax(saved({ TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, TotalTax: 200, TaxLine: ['3', '9', '25'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })) } }), expected, prior);
  assert.equal(amount.status, 'tax_mismatch');
  const override = inspectSavedInvoiceTax(saved({ TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, TotalTax: 193.75, TaxReviewStatus: 'AST_TAX_OVERRIDE', TaxLine: ['3', '9', '25'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })) } }), expected, prior);
  assert.equal(override.status, 'tax_code_changed');
  assert.match(override.reasons.join(' '), /AST_TAX_OVERRIDE/);
  const changed = inspectSavedInvoiceTax(saved({ Line: [{ ...line, Amount: 1 }] }), expected, prior);
  assert.equal(changed.linesUnchanged, false);
  assert.match(changed.reasons.join(' '), /lines changed/i);
});

const invoice39354 = {
  Id: '39354',
  SyncToken: '4',
  CustomerRef: { value: '88', name: 'Example' },
  TxnDate: '2026-11-01',
  DueDate: '2026-11-15',
  BillAddr: { Id: '10', Line1: '1 Bill St', City: 'Anza', CountrySubDivisionCode: 'CA', PostalCode: '92539' },
  ShipAddr: { Id: '11', Line1: '1 Job St', City: 'Anza', CountrySubDivisionCode: 'CA', PostalCode: '92539' },
  ShipFromAddr: { Id: '12', Line1: '1 Job St', City: 'Anza', CountrySubDivisionCode: 'CA', PostalCode: '92539' },
  TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 4192.75 },
  Line: [
    { Id: '1', LineNum: 1, Description: 'Mobilization', Amount: 14100, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '436' }, Qty: 1, UnitPrice: 14100, TaxCodeRef: { value: 'TAX' }, TaxClassificationRef: { value: 'EUC-99990201-V1-00020000' } } },
    { Id: '3', LineNum: 3, Description: 'Equipment', Amount: 40000, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '844' }, Qty: 1, UnitPrice: 40000, TaxCodeRef: { value: 'TAX' }, TaxClassificationRef: { value: 'EUC-99990101-V1-00020000' } } },
    { Id: '4', LineNum: 4, Amount: 54100, DetailType: 'SubTotalLineDetail', SubTotalLineDetail: {} },
  ],
};

test('setLineTaxCodes resends invoice 39354 with lines 1 and 3 NON, code 23, and AST off', () => {
  const plan = buildInvoice({
    id: '39354',
    syncToken: '4',
    setLineTaxCodes: [{ lineId: '1', taxCode: 'NON' }, { lineId: '3', taxCode: 'NON' }],
    expectedTotalTax: 0,
    liveInvoice: invoice39354,
  });
  const body = plan.body as any;
  assert.equal(body.sparse, true);
  assert.equal(body.SyncToken, '4');
  assert.equal('TotalTax' in body.TxnTaxDetail, false);
  assert.deepEqual(body.TxnTaxDetail, { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false });
  assert.equal(body.CustomerRef.value, '88');
  assert.equal(body.TxnDate, '2026-11-01');
  assert.equal(body.DueDate, '2026-11-15');
  assert.equal(body.BillAddr.Line1, '1 Bill St');
  assert.equal(body.ShipAddr.Line1, '1 Job St');
  assert.equal(body.ShipFromAddr.Id, '12');
  assert.deepEqual(body.Line.map((line: any) => [line.Id, line.Amount, line.SalesItemLineDetail?.ItemRef?.value, line.SalesItemLineDetail?.TaxCodeRef?.value]), [
    ['1', 14100, '436', 'NON'],
    ['3', 40000, '844', 'NON'],
    ['4', 54100, undefined, undefined],
  ]);
  assert.equal(body.Line[0].SalesItemLineDetail.TaxClassificationRef.value, 'EUC-99990201-V1-00020000');
  assert.equal(body.Line[2].DetailType, 'SubTotalLineDetail');
  assert.equal(plan.expectLineTax?.totalTax, 0);
  assert.throws(() => buildInvoice({ id: '39354', syncToken: '4', setLineTaxCodes: [{ lineId: '9', taxCode: 'NON' }], expectedTotalTax: 0, liveInvoice: invoice39354 }), /no line 9/);
  assert.throws(() => buildInvoice({ id: '39354', syncToken: '4', setLineTaxCodes: [{ lineId: '1', taxCode: 'NON' }] }), /expectedTotalTax/);
  const prior = invoice39354;
  const savedLines = prior.Line.map((line) => line.DetailType === 'SalesItemLineDetail'
    ? { ...line, SalesItemLineDetail: { ...line.SalesItemLineDetail, TaxCodeRef: { value: 'NON' } } }
    : line);
  const ok = inspectSavedLineTax({
    Invoice: { ...prior, SyncToken: '5', TotalAmt: 54100, Line: savedLines, TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 0 } },
  }, { totalTax: 0, lines: [{ lineId: '1', taxCode: 'NON' }, { lineId: '3', taxCode: 'NON' }] }, prior);
  assert.equal(ok.ok, true, ok.reasons.join(' '));
  const missedTax = inspectSavedLineTax({
    Invoice: { ...prior, SyncToken: '5', Line: savedLines, TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, TotalTax: 193.75, TaxReviewStatus: 'AST_TAX_OVERRIDE' } },
  }, { totalTax: 0, lines: [{ lineId: '1', taxCode: 'NON' }, { lineId: '3', taxCode: 'NON' }] }, prior);
  assert.equal(missedTax.ok, false);
  assert.match(missedTax.reasons.join(' '), /AST_TAX_OVERRIDE/);
  assert.match(missedTax.reasons.join(' '), /193\.75/);

  const created = buildInvoice({
    customerId: '15',
    lines: [
      { amount: 200, itemId: '23', description: 'Service' },
      { amount: -50, itemId: '526', description: 'Sales Discount' },
    ],
  });
  const createdLines = created.body?.Line as Array<{ Amount: number }>;
  assert.equal(createdLines[1].Amount, -50);
  assert.equal(created.action, 'create');
});

const invoice35369 = {
  Id: '35369',
  SyncToken: '2',
  TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 0 },
  Line: [
    { Id: '1', LineNum: 1, Description: 'Splice', Amount: 1200, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '30' }, Qty: 1, UnitPrice: 1200, TaxCodeRef: { value: 'NON' } } },
    { Id: '2', LineNum: 2, Description: 'Other', Amount: 2011.51, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, Qty: 1, UnitPrice: 2011.51, TaxCodeRef: { value: 'NON' } } },
  ],
};

const invoice35543 = {
  Id: '35543',
  SyncToken: '1',
  TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, UseAutomatedSalesTax: false, TotalTax: 0 },
  Line: [
    { Id: '1', LineNum: 1, Description: 'Service', Amount: 1315.06, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, Qty: 1, UnitPrice: 1315.06, TaxCodeRef: { value: 'TAX' } } },
  ],
};

test('invoice 35369 changes the splice line and adds a Sales Discount, totaling 1085.78', () => {
  const plan = buildInvoice({
    id: '35369',
    syncToken: '2',
    liveInvoice: invoice35369,
    expectedTotal: 1085.78,
    expectedTotalTax: 0,
    lines: [
      { lineId: '1', amount: 148.54, itemId: '30', description: 'Splice' },
      { amount: -1074.27, itemId: '526', description: 'Sales Discount', taxCode: 'NON' },
    ],
  });
  const body = plan.body as any;
  assert.equal(body.sparse, true);
  assert.equal(body.SyncToken, '2');
  assert.deepEqual(body.TxnTaxDetail, { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false });
  assert.deepEqual(body.Line.map((line: any) => [line.Description, line.Amount]), [
    ['Splice', 148.54],
    ['Other', 2011.51],
    ['Sales Discount', -1074.27],
  ]);
  assert.equal(Math.round(body.Line.reduce((sum: number, line: { Amount: number }) => sum + line.Amount, 0) * 100) / 100, 1085.78);
  assert.deepEqual(plan.expectInvoiceTotals, { totalTax: 0, totalAmt: 1085.78 });
  const saved = inspectSavedInvoiceTotals({
    Invoice: { ...invoice35369, SyncToken: '3', TotalAmt: 1085.78, TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 0 } },
  }, { totalTax: 0, totalAmt: 1085.78 }, invoice35369);
  assert.equal(saved.ok, true, saved.reasons.join(' '));
});

test('invoice 35543 adds a taxable MISC credit and a Sales Discount, totaling 682.06', () => {
  const plan = buildInvoice({
    id: '35543',
    syncToken: '1',
    liveInvoice: invoice35543,
    expectedTotal: 682.06,
    expectedTotalTax: 0,
    lines: [
      { amount: -433, itemId: '5', description: 'MISC', taxCode: 'TAX' },
      { amount: -200, itemId: '526', description: 'Sales Discount', taxCode: 'NON' },
    ],
  });
  const body = plan.body as any;
  assert.equal(body.sparse, true);
  assert.equal(body.SyncToken, '1');
  assert.equal(body.TxnTaxDetail.TxnTaxCodeRef.value, '3');
  assert.equal(body.TxnTaxDetail.UseAutomatedSalesTax, false);
  assert.deepEqual(body.Line.map((line: any) => [line.Description, line.Amount, line.SalesItemLineDetail?.TaxCodeRef?.value]), [
    ['Service', 1315.06, 'TAX'],
    ['MISC', -433, 'TAX'],
    ['Sales Discount', -200, 'NON'],
  ]);
  assert.equal(Math.round(body.Line.reduce((sum: number, line: { Amount: number }) => sum + line.Amount, 0) * 100) / 100, 682.06);
  const missed = inspectSavedInvoiceTotals({
    Invoice: { ...invoice35543, TotalAmt: 700, TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, TotalTax: 0 } },
  }, { totalTax: 0, totalAmt: 682.06 }, invoice35543);
  assert.equal(missed.ok, false);
  assert.equal(missed.status, 'tax_mismatch');
  assert.match(missed.reasons.join(' '), /682\.06/);
});

test('a sparse line update keeps description, discount, and group lines, and a dropped line fails the post-save check', () => {
  const live = {
    Id: '5923',
    SyncToken: '4',
    TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 0 },
    Line: [
      { Id: '1', LineNum: 1, Description: 'Splice', Amount: 200, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '30' }, Qty: 1, UnitPrice: 200, TaxCodeRef: { value: 'NON' } } },
      { Id: '2', LineNum: 2, Description: 'Crew note', DetailType: 'DescriptionOnly' },
      { Id: '3', LineNum: 3, Description: 'Prior discount', Amount: -20, DetailType: 'DiscountLineDetail', DiscountLineDetail: { PercentBased: false } },
      { Id: '4', LineNum: 4, Description: 'Group', Amount: 50, DetailType: 'GroupLineDetail', GroupLineDetail: { GroupItemRef: { value: '9' } } },
      { Id: '5', LineNum: 5, Amount: 180, DetailType: 'SubTotalLineDetail', SubTotalLineDetail: {} },
    ],
  };
  const plan = buildInvoice({
    id: '5923',
    syncToken: '4',
    liveInvoice: live,
    expectedTotal: 180,
    expectedTotalTax: 0,
    lines: [{ lineId: '1', amount: 150, itemId: '30', description: 'Splice' }],
  });
  const body = plan.body as any;
  assert.deepEqual(body.Line.map((line: { DetailType: string }) => line.DetailType), [
    'SalesItemLineDetail',
    'DescriptionOnly',
    'DiscountLineDetail',
    'GroupLineDetail',
    'SubTotalLineDetail',
  ]);
  assert.equal(body.Line[0].Amount, 150);
  assert.equal(body.Line[1].Description, 'Crew note');
  assert.equal(body.Line[1].Id, '2');
  assert.equal(body.Line[2].Amount, -20);
  assert.equal(body.Line[3].GroupLineDetail.GroupItemRef.value, '9');
  assert.equal(body.Line[4].Amount, 180);
  const kept = inspectSavedInvoiceTotals({
    Invoice: { ...live, TotalAmt: 180, Line: body.Line, TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 0 } },
  }, { totalTax: 0, totalAmt: 180 }, live);
  assert.equal(kept.ok, true, kept.reasons.join(' '));
  const dropped = inspectSavedInvoiceTotals({
    Invoice: {
      ...live,
      TotalAmt: 180,
      Line: [body.Line[0], body.Line[3], body.Line[4]],
      TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 0 },
    },
  }, { totalTax: 0, totalAmt: 180 }, live);
  assert.equal(dropped.ok, false);
  assert.match(dropped.reasons.join(' '), /DescriptionOnly/);
  assert.match(dropped.reasons.join(' '), /DiscountLineDetail/);
  assert.match(dropped.reasons.join(' '), /disappeared/);
});

test('a line update subtracts a positive DiscountLineDetail and includes the GroupLineDetail amount', () => {
  const live = {
    Id: '5924',
    SyncToken: '1',
    TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, UseAutomatedSalesTax: false, TotalTax: 0 },
    Line: [
      { Id: '1', LineNum: 1, Description: 'Service', Amount: 200, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, Qty: 1, UnitPrice: 200, TaxCodeRef: { value: 'NON' } } },
      { Id: '2', LineNum: 2, Description: 'Discount', Amount: 30, DetailType: 'DiscountLineDetail', DiscountLineDetail: { PercentBased: false } },
      { Id: '3', LineNum: 3, Description: 'Group', Amount: 40, DetailType: 'GroupLineDetail', GroupLineDetail: { GroupItemRef: { value: '9' } } },
      { Id: '4', LineNum: 4, Amount: 170, DetailType: 'SubTotalLineDetail', SubTotalLineDetail: {} },
    ],
  };
  const plan = buildInvoice({
    id: '5924',
    syncToken: '1',
    liveInvoice: live,
    expectedTotal: 110,
    expectedTotalTax: 0,
    lines: [{ lineId: '1', amount: 100, itemId: '23', description: 'Service' }],
  });
  const body = plan.body as { Line: Array<{ Amount?: number; DetailType: string }> };
  assert.equal(body.Line.find((line) => line.DetailType === 'DiscountLineDetail')?.Amount, 30);
  assert.equal(body.Line.find((line) => line.DetailType === 'GroupLineDetail')?.Amount, 40);
  assert.equal(body.Line.find((line) => line.DetailType === 'SubTotalLineDetail')?.Amount, 110);
  assert.equal(plan.expectInvoiceTotals?.totalAmt, 110);
});

test('a create or update whose total or taxable subtotal is negative is refused, and a smaller discount is kept', () => {
  assert.throws(
    () => buildInvoice({
      customerId: '15',
      lines: [
        { amount: 100, itemId: '23', description: 'Service' },
        { amount: -300, itemId: '526', description: 'Sales Discount' },
      ],
    }),
    /Invoice total -200 is negative/
  );
  assert.throws(
    () => buildInvoice({
      customerId: '15',
      lines: [
        { amount: 500, itemId: '23', description: 'Service', taxCode: 'NON' },
        { amount: -100, itemId: '5', description: 'Credit', taxCode: 'TAX' },
      ],
    }),
    /Taxable subtotal -100 is negative/
  );
  const kept = buildInvoice({
    customerId: '15',
    lines: [
      { amount: 200, itemId: '23', description: 'Service', taxCode: 'TAX' },
      { amount: -50, itemId: '526', description: 'Sales Discount', taxCode: 'TAX' },
    ],
  });
  const lines = kept.body?.Line as Array<{ Amount: number; SalesItemLineDetail: { TaxCodeRef: { value: string } } }>;
  assert.equal(lines[0].Amount + lines[1].Amount, 150);
  assert.equal(lines[1].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
});

test('restoreTaxCode puts invoice 39425 back on code 3 with AST off and the live ship address', () => {
  const ship = { Line1: '420 Pile Street', City: 'Ramona', CountrySubDivisionCode: 'CA', PostalCode: '92065' };
  const live = {
    Id: '39425',
    SyncToken: '4',
    ShipAddr: ship,
    ShipFromAddr: ship,
    TxnTaxDetail: { TxnTaxCodeRef: { value: '24' } },
  };
  const plan = buildInvoice({
    id: '39425',
    syncToken: '4',
    restoreTaxCode: true,
    txnTaxCodeId: '3',
    expectedTaxRateIds: ['3', '4', '5'],
    expectedTotalTax: 94.67,
    liveInvoice: live,
  });
  const body = plan.body as any;
  assert.equal(body.sparse, true);
  assert.equal('Line' in body, false);
  assert.equal('TotalTax' in body.TxnTaxDetail, false);
  assert.deepEqual(body.TxnTaxDetail, { UseAutomatedSalesTax: false, TxnTaxCodeRef: { value: '3' } });
  assert.equal(body.ShipAddr.City, 'Ramona');
  assert.equal(body.ShipFromAddr.Line1, '420 Pile Street');
  const rates = (ids: string[]) => ids.map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } }));
  assert.equal(plan.expectSavedTax?.totalTax, 94.67);
  assert.throws(() => buildInvoice({ id: '39425', syncToken: '4', restoreTaxCode: true, txnTaxCodeId: '3', expectedTaxRateIds: ['3', '4', '5'], liveInvoice: live }), /expectedTotalTax/);
  const drifted = inspectSavedInvoiceTax({
    Invoice: { Id: '39425', TxnTaxDetail: { TxnTaxCodeRef: { value: '24' }, UseAutomatedSalesTax: true, TaxLine: rates(['3', '5', '25']), TotalTax: 94.67 } },
  }, { taxCodeId: '3', rateIds: ['3', '4', '5'], totalTax: 94.67 }, live);
  assert.equal(drifted.ok, false);
  assert.equal(drifted.status, 'tax_code_changed');
  assert.match(drifted.reasons.join(' '), /24/);
  assert.match(drifted.reasons.join(' '), /3, 5, 25/);
  const wrongTotal = inspectSavedInvoiceTax({
    Invoice: { Id: '39425', TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, UseAutomatedSalesTax: false, TaxLine: rates(['3', '4', '5']), TotalTax: 90 } },
  }, { taxCodeId: '3', rateIds: ['3', '4', '5'], totalTax: 94.67 }, live);
  assert.equal(wrongTotal.ok, false);
  assert.match(wrongTotal.reasons.join(' '), /94\.67/);
  const kept = inspectSavedInvoiceTax({
    Invoice: { Id: '39425', TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, UseAutomatedSalesTax: false, TaxLine: rates(['3', '4', '5']), TotalTax: 94.67 } },
  }, { taxCodeId: '3', rateIds: ['3', '4', '5'], totalTax: 94.67 }, live);
  assert.equal(kept.ok, true, kept.reasons.join(' '));
});

test('forceTaxableLineIds marks the 5886 contactor TAX and leaves the 1715 absorb line NON', () => {
  const created = buildInvoice({
    customerId: '15',
    forceTaxableLineIds: ['0'],
    lines: [
      { amount: 71, itemId: '88', description: 'Contactor', taxCode: 'NON' },
      { amount: -5.5, itemId: '1715', description: 'Sales tax absorbed by SCWS', taxCode: 'NON' },
    ],
  });
  const lines = created.body?.Line as Array<{ Amount: number; SalesItemLineDetail: { ItemRef: { value: string }; TaxCodeRef: { value: string } } }>;
  assert.equal(lines[0].Amount, 71);
  assert.equal(lines[0].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
  assert.equal(lines[1].Amount, -5.5);
  assert.equal(lines[1].SalesItemLineDetail.ItemRef.value, '1715');
  assert.equal(lines[1].SalesItemLineDetail.TaxCodeRef.value, 'NON');
  const live = {
    Id: '5886',
    SyncToken: '1',
    ShipAddr: { Line1: '420 Pile Street', City: 'Ramona', PostalCode: '92065' },
    ShipFromAddr: { Line1: '420 Pile Street', City: 'Ramona', PostalCode: '92065' },
    TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, UseAutomatedSalesTax: false, TotalTax: 0 },
    Line: [
      { Id: '1', Amount: 71, Description: 'Contactor', DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '88' }, Qty: 1, UnitPrice: 71, TaxCodeRef: { value: 'NON' } } },
    ],
  };
  const updated = buildInvoice({
    id: '5886',
    syncToken: '1',
    liveInvoice: live,
    expectedTotal: 71,
    expectedTotalTax: 0,
    forceTaxableLineIds: ['1'],
    lines: [{ lineId: '1', amount: 71, itemId: '88', description: 'Contactor', taxCode: 'NON' }],
  });
  const updatedLine = (updated.body as any).Line[0];
  assert.equal(updatedLine.SalesItemLineDetail.TaxCodeRef.value, 'TAX');
  assert.equal((updated.body as any).TxnTaxDetail.UseAutomatedSalesTax, false);
  assert.equal((updated.body as any).ShipAddr.City, 'Ramona');
  assert.equal((updated.body as any).ShipFromAddr.PostalCode, '92065');
});

test('changing a line item drops ItemAccountRef and the post-save check requires the new item and account', () => {
  const live = {
    Id: '70',
    SyncToken: '1',
    TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, UseAutomatedSalesTax: false, TotalTax: 0 },
    Line: [
      { Id: '1', Amount: 100, Description: 'Contactor', DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '30' }, ItemAccountRef: { value: '16' }, Qty: 1, UnitPrice: 100, TaxCodeRef: { value: 'NON' } } },
    ],
  };
  const plan = buildInvoice({
    id: '70',
    syncToken: '1',
    liveInvoice: live,
    expectedTotal: 100,
    expectedTotalTax: 0,
    lines: [{ lineId: '1', amount: 100, itemId: '23', description: 'Contactor' }],
  });
  const detail = (plan.body as any).Line[0].SalesItemLineDetail;
  assert.equal(detail.ItemRef.value, '23');
  assert.equal('ItemAccountRef' in detail, false);
  assert.deepEqual(plan.expectInvoiceTotals?.itemChanges, [{ lineId: '1', itemId: '23', previousAccountId: '16' }]);
  const savedLine = (account: string) => ({
    Invoice: {
      ...live,
      TotalAmt: 100,
      Line: [{ Id: '1', Amount: 100, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, ItemAccountRef: { value: account }, TaxCodeRef: { value: 'NON' } } }],
      TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, UseAutomatedSalesTax: false, TotalTax: 0 },
    },
  });
  const kept = inspectSavedInvoiceTotals(savedLine('35'), plan.expectInvoiceTotals!, live);
  assert.equal(kept.ok, true, kept.reasons.join(' '));
  const stuck = inspectSavedInvoiceTotals(savedLine('16'), plan.expectInvoiceTotals!, live);
  assert.equal(stuck.ok, false);
  assert.match(stuck.reasons.join(' '), /account 16/);
});

test('a description line with no amount does not audit as undefined to undefined', () => {
  const prior = {
    Id: '9',
    SyncToken: '1',
    TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 0 },
    Line: [
      { Id: '1', Amount: 10, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, TaxCodeRef: { value: 'NON' } } },
      { Id: '2', Description: 'Crew note', DetailType: 'DescriptionOnly' },
    ],
  };
  const same = inspectSavedLineTax({
    Invoice: { ...prior, TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, TotalTax: 0 } },
  }, { totalTax: 0, lines: [] }, prior);
  assert.equal(same.ok, true, same.reasons.join(' '));
  assert.doesNotMatch(same.reasons.join(' '), /undefined/);
  const gained = inspectSavedLineTax({
    Invoice: {
      ...prior,
      Line: [prior.Line[0], { Id: '2', Description: 'Crew note', DetailType: 'DescriptionOnly', Amount: 5 }],
      TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, TotalTax: 0 },
    },
  }, { totalTax: 0, lines: [] }, prior);
  assert.match(gained.reasons.join(' '), /DescriptionOnly/);
  assert.match(gained.reasons.join(' '), /none to 5/);
  assert.doesNotMatch(gained.reasons.join(' '), /undefined/);
});

test('invoice 39425 line 1 refuses an amount that is not qty times unit price', () => {
  const live = {
    Id: '39425',
    SyncToken: '1',
    ShipAddr: { Line1: '19584 Paradise Mountain Road', City: 'Valley Center', CountrySubDivisionCode: 'CA', PostalCode: '92082' },
    ShipFromAddr: { Line1: '19584 Paradise Mountain Road', City: 'Valley Center', CountrySubDivisionCode: 'CA', PostalCode: '92082' },
    TxnTaxDetail: {
      TxnTaxCodeRef: { value: '3' },
      UseAutomatedSalesTax: false,
      TotalTax: 0,
      TaxLine: ['3', '4', '5'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })),
    },
    Line: [
      { Id: '1', Amount: 800, Description: 'Service call', DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '1010000962' }, Qty: 4, UnitPrice: 200, TaxCodeRef: { value: 'NON' } } },
    ],
  };
  const plan = buildInvoice({
    id: '39425',
    syncToken: '1',
    liveInvoice: live,
    expectedTotal: 800,
    expectedTotalTax: 0,
    lines: [{ lineId: '1', amount: 800, itemId: '1010000962', description: 'Service call', quantity: 4, unitPrice: 200 }],
  });
  const detail = (plan.body as { Line: Array<{ Amount: number; SalesItemLineDetail: { Qty: number; UnitPrice: number } }> }).Line[0];
  assert.equal(detail.Amount, 800);
  assert.equal(detail.SalesItemLineDetail.Qty, 4);
  assert.equal(detail.SalesItemLineDetail.UnitPrice, 200);
  const kept = buildInvoice({
    id: '39425',
    syncToken: '1',
    liveInvoice: live,
    expectedTotal: 800,
    expectedTotalTax: 0,
    lines: [{ lineId: '1', amount: 800, itemId: '1010000962', description: 'Service call' }],
  });
  const keptDetail = (kept.body as { Line: Array<{ SalesItemLineDetail: { Qty: number; UnitPrice: number } }> }).Line[0].SalesItemLineDetail;
  assert.equal(keptDetail.Qty, 4);
  assert.equal(keptDetail.UnitPrice, 200);
  assert.throws(
    () => buildInvoice({
      id: '39425',
      syncToken: '1',
      liveInvoice: live,
      expectedTotal: 100,
      expectedTotalTax: 0,
      lines: [{ lineId: '1', amount: 100, itemId: '1010000962', quantity: 4, unitPrice: 200 }],
    }),
    /qty 4 times unit price 200/
  );
});

test('a line update and setLineTax fail as tax_code_changed when the rate ids change', () => {
  const prior = {
    Id: '9',
    TxnTaxDetail: {
      TxnTaxCodeRef: { value: '3' },
      UseAutomatedSalesTax: false,
      TotalTax: 0,
      TaxLine: ['3', '4', '5'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })),
    },
    Line: [{ Id: '1', Amount: 10, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, TaxCodeRef: { value: 'NON' } } }],
  };
  const saved = {
    Invoice: {
      ...prior,
      TotalAmt: 10,
      TxnTaxDetail: {
        TxnTaxCodeRef: { value: '3' },
        UseAutomatedSalesTax: false,
        TotalTax: 0,
        TaxLine: ['3', '5', '25'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })),
      },
    },
  };
  const totals = inspectSavedInvoiceTotals(saved, { totalTax: 0, totalAmt: 10 }, prior);
  assert.equal(totals.ok, false);
  assert.equal(totals.status, 'tax_code_changed');
  assert.match(totals.reasons.join(' '), /3, 5, 25/);
  const lines = inspectSavedLineTax(saved, { totalTax: 0, lines: [] }, prior);
  assert.equal(lines.status, 'tax_code_changed');
  assert.match(lines.reasons.join(' '), /expected 3, 4, 5/);
});

test('an invoice create keeps a unit price of 4.288 so QuickBooks can multiply it', () => {
  const plan = buildInvoice({
    customerId: '15',
    lines: [{ amount: 1157.76, itemId: '23', description: '10/3 Sub-Cable with Ground', quantity: 270, unitPrice: 4.288 }],
  });
  const line = (plan.body?.Line as Array<{ Amount: number; SalesItemLineDetail: { Qty: number; UnitPrice: number } }>)[0];
  assert.equal(line.Amount, 1157.76);
  assert.equal(line.SalesItemLineDetail.Qty, 270);
  assert.equal(line.SalesItemLineDetail.UnitPrice, 4.288);
  assert.throws(
    () => buildInvoice({
      customerId: '15',
      lines: [{ amount: 1157.76, itemId: '23', quantity: 270, unitPrice: 4.29 }],
    }),
    /qty 270 times unit price 4.29/
  );
});

test('an invoice note with a syncToken resends the held tax code and ship addresses', () => {
  const ship = { Line1: '420 Pile Street', City: 'Ramona', CountrySubDivisionCode: 'CA', PostalCode: '92065' };
  const live = {
    Id: '44',
    SyncToken: '2',
    PrivateNote: 'old',
    ShipAddr: ship,
    ShipFromAddr: ship,
    TxnTaxDetail: {
      TxnTaxCodeRef: { value: '3' },
      TaxLine: ['3', '4', '5'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })),
    },
  };
  for (const mode of ['private_note', 'customer_memo'] as const) {
    const plan = buildAttachNote({ entityType: 'Invoice', entityId: '44', syncToken: '2', note: 'shop copy', mode, liveInvoice: live });
    const body = plan.body as { TxnTaxDetail: { UseAutomatedSalesTax: boolean; TxnTaxCodeRef: { value: string } }; ShipAddr: { Line1: string }; PrivateNote?: string; CustomerMemo?: { value: string } };
    assert.equal(body.TxnTaxDetail.UseAutomatedSalesTax, false);
    assert.equal(body.TxnTaxDetail.TxnTaxCodeRef.value, '3');
    assert.equal(body.ShipAddr.Line1, '420 Pile Street');
    assert.deepEqual(plan.expectTaxRateIds, ['3', '4', '5']);
    const posted = applyRead(plan, { Invoice: { ...live, SyncToken: '2' } });
    assert.equal((posted.TxnTaxDetail as { TxnTaxCodeRef: { value: string } }).TxnTaxCodeRef.value, '3');
    assert.equal((posted.ShipFromAddr as { City: string }).City, 'Ramona');
    if (mode === 'private_note') assert.equal(posted.PrivateNote, 'shop copy');
    else assert.equal((posted.CustomerMemo as { value: string }).value, 'shop copy');
  }
});

test('a note on a Bill resends VendorRef, and other sparse updates resend only their required refs', () => {
  const bill = buildAttachNote({ entityType: 'Bill', entityId: '88', syncToken: '4', note: 'shop copy' });
  assert.equal(bill.read?.apply, 'privateNote');
  assert.equal(bill.read?.path, '/bill/88');
  assert.deepEqual(bill.body, { Id: '88', SyncToken: '4', sparse: true, PrivateNote: 'shop copy' });
  const postedBill = applyRead(bill, {
    Bill: {
      Id: '88',
      SyncToken: '4',
      VendorRef: { value: '56', name: 'Home Depot' },
      APAccountRef: { value: '33' },
      TotalAmt: 40,
      Line: [{ Id: '1', Amount: 40, DetailType: 'AccountBasedExpenseLineDetail' }],
      PrivateNote: 'old',
    },
  });
  assert.deepEqual(postedBill, {
    Id: '88',
    SyncToken: '4',
    sparse: true,
    PrivateNote: 'shop copy',
    VendorRef: { value: '56', name: 'Home Depot' },
  });

  const purchase = buildAttachNote({ entityType: 'Purchase', entityId: '12', syncToken: '1', note: 'coded' });
  const postedPurchase = applyRead(purchase, {
    Purchase: {
      Id: '12',
      SyncToken: '1',
      PaymentType: 'CreditCard',
      AccountRef: { value: '35', name: 'Visa' },
      EntityRef: { value: '56', name: 'Home Depot' },
      Credit: true,
      TotalAmt: 10,
      Line: [{ Amount: 10 }],
    },
  });
  assert.deepEqual(postedPurchase, {
    Id: '12',
    SyncToken: '1',
    sparse: true,
    PrivateNote: 'coded',
    PaymentType: 'CreditCard',
    AccountRef: { value: '35', name: 'Visa' },
  });

  const billPayment = buildAttachNote({ entityType: 'BillPayment', entityId: '70', syncToken: '2', note: 'paid' });
  const postedPayment = applyRead(billPayment, {
    BillPayment: {
      Id: '70',
      SyncToken: '2',
      VendorRef: { value: '56' },
      PayType: 'Check',
      CheckPayment: { BankAccountRef: { value: '35' }, PrintStatus: 'PrintComplete' },
      TotalAmt: 40,
      Line: [{ Amount: 40 }],
    },
  });
  assert.deepEqual(postedPayment, {
    Id: '70',
    SyncToken: '2',
    sparse: true,
    PrivateNote: 'paid',
    VendorRef: { value: '56' },
    PayType: 'Check',
    CheckPayment: { BankAccountRef: { value: '35' }, PrintStatus: 'PrintComplete' },
  });

  const cardPayment = buildAttachNote({ entityType: 'BillPayment', entityId: '71', syncToken: '0', note: 'card' });
  const postedCard = applyRead(cardPayment, {
    BillPayment: {
      Id: '71',
      SyncToken: '3',
      VendorRef: { value: '56' },
      PayType: 'CreditCard',
      CreditCardPayment: { CCAccountRef: { value: '41' } },
      TotalAmt: 15,
      Line: [{ Amount: 15 }],
    },
  });
  assert.equal((postedCard.CreditCardPayment as { CCAccountRef: { value: string } }).CCAccountRef.value, '41');
  assert.equal('CheckPayment' in postedCard, false);
  assert.equal('Line' in postedCard, false);
  assert.equal('TotalAmt' in postedCard, false);

  const deposit = buildAttachNote({ entityType: 'Deposit', entityId: '9', syncToken: '1', note: 'dep' });
  const postedDeposit = applyRead(deposit, {
    Deposit: { Id: '9', SyncToken: '1', DepositToAccountRef: { value: '35' }, TotalAmt: 10, Line: [{ Amount: 10 }] },
  });
  assert.deepEqual((postedDeposit.DepositToAccountRef as { value: string }).value, '35');
  assert.equal('Line' in postedDeposit, false);

  for (const entityType of ['Payment', 'CreditMemo', 'SalesReceipt'] as const) {
    const plan = buildAttachNote({ entityType, entityId: '4', syncToken: '1', note: 'cust' });
    const posted = applyRead(plan, { [entityType]: { Id: '4', SyncToken: '1', CustomerRef: { value: '15', name: 'Ada' }, TotalAmt: 10, Line: [{ Amount: 10 }] } });
    assert.deepEqual(posted.CustomerRef, { value: '15', name: 'Ada' });
    assert.equal(posted.PrivateNote, 'cust');
    assert.equal('Line' in posted, false);
    assert.equal('TotalAmt' in posted, false);
  }

  const journal = buildAttachNote({ entityType: 'JournalEntry', entityId: '9', syncToken: '1', note: 'memo' });
  assert.equal(journal.read, undefined);
  assert.deepEqual(journal.body, { Id: '9', SyncToken: '1', sparse: true, PrivateNote: 'memo' });

  const ship = { Line1: '420 Pile Street', City: 'Ramona', CountrySubDivisionCode: 'CA', PostalCode: '92065' };
  const live = {
    Id: '44',
    SyncToken: '2',
    CustomerRef: { value: '15' },
    PrivateNote: 'old',
    ShipAddr: ship,
    ShipFromAddr: ship,
    TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, TaxLine: ['3', '4', '5'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })) },
  };
  const invoiceNote = buildAttachNote({ entityType: 'Invoice', entityId: '44', syncToken: '2', note: 'shop copy', liveInvoice: live });
  const postedInvoice = applyRead(invoiceNote, { Invoice: live });
  assert.equal(postedInvoice.PrivateNote, 'shop copy');
  assert.equal('CustomerRef' in postedInvoice, false);
});

test('a TxnDate-only update sends no tax detail and binds the expected totals', () => {
  const live = {
    Id: '39170',
    SyncToken: '4',
    TotalAmt: 108.75,
    TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, TotalTax: 8.75 },
    ShipAddr: { Line1: '1 Main', City: 'Ramona', PostalCode: '92065' },
  };
  const plan = buildInvoice({ id: '39170', syncToken: '4', txnDate: '2026-11-02', expectedTotal: 108.75, expectedTotalTax: 8.75, liveInvoice: live });
  assert.deepEqual(plan.body, { Id: '39170', SyncToken: '4', sparse: true, TxnDate: '2026-11-02' });
  assert.equal(plan.body?.TxnTaxDetail, undefined);
  assert.deepEqual(plan.changes, { expectedSyncToken: '4', txnDate: '2026-11-02', expectedTotal: 108.75, expectedTotalTax: 8.75, txnDateOnly: true });
  const other = buildInvoice({ id: '39170', syncToken: '4', txnDate: '2026-11-02', expectedTotal: 100, expectedTotalTax: 8.75 });
  assert.notEqual(resolveRequestId('qbo_invoice', idempotencyPayload(plan)), resolveRequestId('qbo_invoice', idempotencyPayload(other)));
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '4', txnDate: '2026-11-02', expectedTotal: 100, expectedTotalTax: 8.75, liveInvoice: live }), /TotalAmt is 108.75/);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '4', txnDate: '2026-11-02', expectedTotal: 108.75, expectedTotalTax: 0, liveInvoice: live }), /TotalTax is 8.75/);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '4', txnDate: '2026-11-02' }), /expectedTotal is required/);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '4', txnDate: '2026-13-01', expectedTotal: 108.75, expectedTotalTax: 8.75 }), /2026-13-01 is not a real calendar date/);
  assert.throws(() => buildInvoice({ id: '39170', syncToken: '4', txnDate: '2026-02-30', expectedTotal: 108.75, expectedTotalTax: 8.75 }), /2026-02-30 is not a real calendar date/);
  const withDue = buildInvoice({ id: '39170', syncToken: '4', txnDate: '2026-11-02', dueDate: '2026-12-02', liveInvoice: live });
  assert.equal((withDue.body?.TxnTaxDetail as { TxnTaxCodeRef: { value: string } }).TxnTaxCodeRef.value, '3');
});
