import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assessSavedTax,
  buildJobberSyncedInvoice,
  shouldHoldAutomatedSalesTax,
  classifyJobberInvoice,
  countyRateIdFor,
  jobberPaymentLines,
  missingJobsiteAddressReason,
  pacificDate,
  qboShipAddress,
  absorbItemProblem,
  chooseDiscountTaxable,
  explicitItemId,
  fallbackItemId,
  qboItemIdForLineName,
  resolveJobProperties,
  assessImportTax,
  taxFromRateComponents,
  taxFromDecimalRate,
  qtyTimesUnitPriceAgrees,
  resolveInvoiceJobsite,
  runJobberInvoiceImport,
  sliceInvoiceChunk,
  verifyCountyRateIds,
  type InvoiceTaxReport,
  type JobberInvoiceForQbo,
} from './jobber-invoice-import.ts';
import { COUNTY_RATE_ID_BY_TAX_CODE, COUNTY_RATE_IDS, countyNameForCity, countyNameForJobsite, countyNameForTaxCode, taxCodeIdForCity } from './tax-codes.ts';
import { privateNoteWithBatch } from './write-payloads.ts';

const HASH = 'a'.repeat(64);
const TAX_RATE_ROWS = [
  { Id: '4', Name: HASH, Description: '', RateValue: 1 },
  { Id: '25', Name: 'b'.repeat(64), Description: '', RateValue: 1 },
  { Id: '5', Name: 'c'.repeat(64), Description: '', RateValue: 0.5 },
  { Id: '3', Name: 'd'.repeat(64), Description: '', RateValue: 6.25 },
];

function taxLines(ids: string[], percents: number[], totalTax: number) {
  return {
    TotalTax: totalTax,
    TxnTaxCodeRef: { value: '3' },
    TaxLine: ids.map((id, index) => ({
      Amount: 1,
      DetailType: 'TaxLineDetail',
      TaxLineDetail: { TaxRateRef: { value: id }, TaxPercent: percents[index], NetAmountTaxable: 100 },
    })),
  };
}

function taxDetail(totalTax: number, countyRateId: string) {
  return {
    TotalTax: totalTax,
    TxnTaxCodeRef: { value: '3' },
    TaxLine: [
      { Amount: 1, DetailType: 'TaxLineDetail', TaxLineDetail: { TaxRateRef: { value: countyRateId }, TaxPercent: 1, NetAmountTaxable: 100 } },
    ],
  };
}

const invoice: JobberInvoiceForQbo = {
  invoiceNumber: '5824',
  issuedDate: '2026-09-30T22:48:04Z',
  dueDate: '2026-09-30T07:00:00Z',
  message: 'On-site, everything is functioning well.',
  clientName: 'Colleen Baker',
  city: 'Ramona',
  address: {
    line1: '420 Pile Street',
    line2: null,
    city: 'Ramona',
    province: 'CA',
    postalCode: '92065',
    country: 'United States',
  },
  lines: [
    { name: '1MS', description: '1 Man service', quantity: 1, unitPrice: 200, taxable: false },
    { name: 'MISC', description: '161-110v Start Capacitor', quantity: 1, unitPrice: 38, taxable: true },
  ],
  total: 240.95,
  taxAmount: 2.95,
  paymentsTotal: 240.95,
};

test('synced invoice body matches the old Jobber sync shape', () => {
  assert.equal(pacificDate('2026-10-20T01:51:32Z'), '2026-10-19');
  const built = buildJobberSyncedInvoice(invoice, '15285', { '1MS': '23', MISC: '5' }, '3');
  const body = built.body || {};
  assert.equal(body.DocNumber, '5824');
  assert.equal((body.CustomerRef as { value: string }).value, '15285');
  assert.equal(body.TxnDate, '2026-09-30');
  assert.equal('EmailStatus' in body, false);
  const lines = body.Line as Array<{ SalesItemLineDetail: { ItemRef: { value: string }; TaxCodeRef: { value: string } } }>;
  assert.equal(lines[0].SalesItemLineDetail.ItemRef.value, '23');
  assert.equal(lines[0].SalesItemLineDetail.TaxCodeRef.value, 'NON');
  assert.equal(lines[1].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
  assert.equal((body.TxnTaxDetail as { TxnTaxCodeRef: { value: string } }).TxnTaxCodeRef.value, '3');
});

test('tax codes resolve by id from the jobsite, and a chunk returns a cursor', () => {
  assert.equal(taxCodeIdForCity('Ramona'), '3');
  assert.equal(taxCodeIdForCity('Menifee'), '30');
  assert.equal(taxCodeIdForCity('Sun City'), '30');
  assert.equal(taxCodeIdForCity('Hemet'), '23');
  assert.equal(taxCodeIdForCity('Murrieta'), '25', 'Murrieta has its own city-district code 25');
  assert.equal(taxCodeIdForCity('Temecula'), '23');
  assert.equal(taxCodeIdForCity('Anza'), '23', 'Riverside County defaults to AST code 23, not manual code 65');
  assert.equal(taxCodeIdForCity('Hemet', { Hemet: '99' }), '99');
  assert.equal(taxCodeIdForCity('Portland'), null);
  const numbers = Array.from({ length: 20 }, (_, i) => String(5826 + i));
  const first = sliceInvoiceChunk(numbers, undefined, 8);
  assert.deepEqual(first.chunk, numbers.slice(0, 8));
  assert.equal(first.nextCursor, '5834');
  const second = sliceInvoiceChunk(numbers, first.nextCursor, 8);
  assert.equal(second.chunk[0], '5834');
  assert.equal(second.nextCursor, '5842');
});

test('an unknown city blocks only that invoice', async () => {
  const known = { ...invoice, invoiceNumber: '5826', city: 'Ramona' };
  const unknown = { ...invoice, invoiceNumber: '5827', city: 'Portland', clientName: 'Ada Example' };
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['5826', '5827'], limit: 8 },
    {
      qboQuery: async (sql: string) => {
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('DisplayName')) {
          return { QueryResponse: { Customer: [{ Id: sql.includes('Ada') ? '2' : '1' }] } };
        }
        if (sql.includes('CustomerRef')) return { QueryResponse: {} };
        if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23', Name: '1MS' }] } };
        if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5', Name: 'MISC' }] } };
        if (sql.includes('TaxCode')) return { QueryResponse: {} };
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [known, unknown],
      fetchImpl: async () => {
        throw new Error('preview posted');
      },
    }
  );
  const rows = result.invoices as Array<{ invoiceNumber: string; status: string; reason: string | null; body: { TxnTaxDetail?: { TxnTaxCodeRef: { value: string } } } | null }>;
  const ramona = rows.find((row) => row.invoiceNumber === '5826');
  const hemet = rows.find((row) => row.invoiceNumber === '5827');
  assert.equal(ramona?.status, 'create');
  assert.equal(ramona?.body?.TxnTaxDetail?.TxnTaxCodeRef.value, '3');
  assert.equal(hemet?.status, 'blocked');
  assert.match(hemet?.reason || '', /Portland/);
  assert.equal(result.nextCursor, null);
  assert.equal(result.ok, true);
});

test('import skips an existing DocNumber and blocks a missing customer', () => {
  const skip = classifyJobberInvoice(invoice, new Set(['5824']), '15285', { '1MS': '23', MISC: '5' }, '3');
  assert.equal(skip.status, 'skip');
  const blocked = classifyJobberInvoice(invoice, new Set(), null, { '1MS': '23', MISC: '5' }, '3');
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason || '', /Colleen Baker/);
});

test('preview does not post, and confirm is idempotent by DocNumber and request id', async () => {
  const posted: string[] = [];
  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  const qboQuery = async (sql: string) => {
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (sql.includes('Customer')) return { QueryResponse: { Customer: [{ Id: '15285', DisplayName: 'Colleen Baker' }] } };
    if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23', Name: '1MS' }] } };
    if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5', Name: 'MISC' }] } };
    return { QueryResponse: { TaxCode: [{ Id: '3', Name: 'CA-San Diego-San Diego' }] } };
  };
  const preview = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824'], batchId: 'oct-2026' },
    { env, qboQuery, loadJobberInvoices: async () => [invoice], fetchImpl: async () => { throw new Error('preview posted'); } }
  );
  assert.equal(preview.dryRun, true);
  assert.equal(preview.create, 1);
  assert.equal(preview.invoiceTotal, 240.95);
  assert.equal((preview.invoices as Array<{ body: { DocNumber: string } }>)[0].body.DocNumber, '5824');

  let existing = false;
  const confirm = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824'], batchId: 'oct-2026', confirm: true, payments: 'undeposited' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      loadJobberInvoices: async () => [invoice],
      qboQuery: async (sql: string) => {
        if (sql.includes('DocNumber')) return existing ? { QueryResponse: { Invoice: [{ Id: '99', DocNumber: '5824' }] } } : { QueryResponse: {} };
        if (sql.includes('Customer')) return { QueryResponse: { Customer: [{ Id: '15285' }] } };
        if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23' }] } };
        if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5' }] } };
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('TaxRate')) return { QueryResponse: { TaxRate: TAX_RATE_ROWS } };
        return { QueryResponse: { TaxCode: [{ Id: '3' }] } };
      },
      fetchImpl: async (url, init) => {
        posted.push(String(url));
        const path = String(url);
        const entity = path.includes('/payment') ? 'Payment' : 'Invoice';
        if (entity === 'Invoice') existing = true;
        const body = JSON.parse(String(init?.body));
        assert.equal('EmailStatus' in body, false);
        const row = entity === 'Invoice'
          ? { Id: '99', SyncToken: '0', DocNumber: '5824', TxnTaxDetail: taxDetail(2.95, '4') }
          : { Id: '50', SyncToken: '0', DocNumber: '5824' };
        return new Response(JSON.stringify({ [entity]: row }), { status: 200 });
      },
    }
  );
  assert.equal(confirm.wrote, true);
  const again = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824'], batchId: 'oct-2026', confirm: true, payments: 'undeposited' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      loadJobberInvoices: async () => [invoice],
      qboQuery: async (sql: string) => {
        if (sql.includes('DocNumber')) return { QueryResponse: { Invoice: [{ Id: '99', DocNumber: '5824' }] } };
        return { QueryResponse: {} };
      },
      fetchImpl: async () => {
        posted.push('again');
        return new Response('{}', { status: 500 });
      },
    }
  );
  assert.equal(again.create, 0);
  assert.equal(again.skip, 1);
  assert.equal(posted.includes('again'), false);
  assert.equal(posted.length, 2);
  assert.equal(posted[0].includes('requestid='), true);
  assert.match(posted[0], /requestid=inv-oct-2026-5824/);
  assert.match(posted[1], /requestid=pay-oct-2026-5824/);
});

test('a Jobber discount stays on the invoice and a long memo is measured', () => {
  const discounted: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '5834',
    message: 'x'.repeat(1001),
    lines: [{ name: '1MS', description: 'Service', quantity: 1, unitPrice: 2000, taxable: false }],
    discountAmount: 275,
    total: 1725,
    taxAmount: 0,
    paymentsTotal: 0,
  };
  const built = buildJobberSyncedInvoice(discounted, '15', { '1MS': '23' }, '3');
  const lines = (built.body?.Line || []) as Array<{ Amount: number; Description?: string; SalesItemLineDetail: { TaxCodeRef: { value: string }; UnitPrice: number } }>;
  assert.equal(lines.reduce((sum, line) => sum + line.Amount, 0), 1725);
  assert.equal(lines[1].Description, 'Jobber discount');
  assert.equal(lines[1].SalesItemLineDetail.UnitPrice, -275);
  assert.equal(lines[1].SalesItemLineDetail.TaxCodeRef.value, 'NON');
  assert.equal(built.memo.length, 1001);
  assert.equal(built.memo.truncated, true);
  assert.equal(built.memo.limit, 1000);
  assert.equal((built.body?.CustomerMemo as { value: string }).value.length, 1000);

  const negative = buildJobberSyncedInvoice(
    { ...invoice, lines: [{ name: 'MISC', description: 'credit', quantity: 1, unitPrice: -40, taxable: true }, { name: '1MS', description: null, quantity: 1, unitPrice: 200, taxable: true }], taxAmount: 12.4 },
    '15',
    { '1MS': '23', MISC: '5' },
    '3',
    { taxOverride: true }
  );
  const taxLines = (negative.body?.Line || []) as Array<{ Amount: number; SalesItemLineDetail: { TaxCodeRef: { value: string } } }>;
  assert.equal(taxLines[0].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
  assert.equal(taxLines[1].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
  assert.equal(negative.negativeTaxableLines, 1);
  assert.equal((negative.body?.TxnTaxDetail as { TotalTax: number }).TotalTax, 12.4);
});

test('payment lines use the Jobber payment date and amount', () => {
  const lines = jobberPaymentLines({
    ...invoice,
    paymentsTotal: 240.95,
    payments: [
      { id: 'p1', amount: 100, entryDate: '2026-10-02', adjustmentType: 'PAYMENT' },
      { id: 'p2', amount: 140.95, entryDate: '2026-10-03T20:00:00Z', adjustmentType: 'DEPOSIT' },
      { id: 'p3', amount: 10, entryDate: '2026-10-04', adjustmentType: 'REFUND' },
    ],
  });
  assert.deepEqual(lines.map((line) => [line.amount, line.txnDate, line.source]), [
    [100, '2026-10-02', 'jobber-payment'],
    [140.95, '2026-10-03', 'jobber-payment'],
  ]);
});

test('explicit customer and item ids skip name lookup, and two customers block the invoice', async () => {
  const queries: string[] = [];
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824'], customerIds: { 'Colleen Baker': '15285' }, itemIds: { '1MS': '23', MISC: '5' } },
    {
      qboQuery: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (/Item where Id/i.test(sql)) {
          const id = sql.match(/Id = '(\d+)'/)?.[1] || '0';
          return { QueryResponse: { Item: [{ Id: id, Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000' } }] } };
        }
        if (sql.includes('DisplayName') || sql.includes('Item')) throw new Error('name lookup');
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [invoice],
    }
  );
  assert.equal((result.invoices as Array<{ status: string }>)[0].status, 'create');
  assert.equal(queries.some((sql) => sql.includes('DisplayName') || /Item where Name/i.test(sql)), false);

  const ambiguous = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824'] },
    {
      qboQuery: async (sql: string) => {
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('DisplayName')) return { QueryResponse: { Customer: [{ Id: '1' }, { Id: '2' }] } };
        return { QueryResponse: { Item: [{ Id: '23' }] } };
      },
      loadJobberInvoices: async () => [invoice],
    }
  );
  const row = (ambiguous.invoices as Array<{ status: string; reason: string | null }>)[0];
  assert.equal(row.status, 'blocked');
  assert.match(row.reason || '', /customerIds/);
});

test('previews retry a QuickBooks 429 sequentially and still plan the invoice', async () => {
  let active = 0;
  let maxActive = 0;
  let failures = 0;
  const delays: number[] = [];
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824', '5825'], limit: 8 },
    {
      sleep: async (ms: number) => {
        delays.push(ms);
      },
      qboQuery: async (sql: string) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active -= 1;
        if (failures < 1) {
          failures += 1;
          throw new Error('QuickBooks query failed (429).');
        }
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('DisplayName')) return { QueryResponse: { Customer: [{ Id: '1' }] } };
        if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23' }] } };
        if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5' }] } };
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [invoice, { ...invoice, invoiceNumber: '5825' }],
    }
  );
  assert.equal(maxActive, 1);
  assert.deepEqual(delays, [400]);
  assert.equal(result.rateLimitRetries, 1);
  assert.equal(result.create, 2);
});

test('payout confirm posts payment dates and a deposit with a fee line', async () => {
  const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
  const paid = {
    ...invoice,
    payments: [{ id: 'p1', amount: 240.95, entryDate: '2026-10-02', adjustmentType: 'PAYMENT' }],
  };
  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  const result = await runJobberInvoiceImport(
    {
      invoiceNumbers: ['5824'],
      batchId: 'oct-2026',
      confirm: true,
      payments: 'payout',
      depositToAccountId: '90',
      feeAmount: 7.25,
      feeAccountId: '81',
    },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      loadJobberInvoices: async () => [paid],
      qboQuery: async (sql: string) => {
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('Customer')) return { QueryResponse: { Customer: [{ Id: '15285' }] } };
        if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23' }] } };
        if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5' }] } };
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('TaxRate')) return { QueryResponse: { TaxRate: TAX_RATE_ROWS } };
        return { QueryResponse: { TaxCode: [{ Id: '3' }] } };
      },
      fetchImpl: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        const path = String(url);
        if ((init?.method || 'GET') === 'GET' && path.includes('/payment/')) {
          return new Response(JSON.stringify({
            Payment: { Id: '50', TotalAmt: 240.95, UnappliedAmt: 0, DepositToAccountRef: { value: '36', name: 'Undeposited Funds' } },
          }), { status: 200 });
        }
        bodies.push({ url: path, body });
        const entity = path.includes('/deposit') ? 'Deposit' : path.includes('/payment') ? 'Payment' : 'Invoice';
        const id = entity === 'Deposit' ? '70' : entity === 'Payment' ? '50' : '99';
        const row = entity === 'Invoice' ? { Id: id, SyncToken: '0', TxnTaxDetail: taxDetail(2.95, '4') } : { Id: id, SyncToken: '0' };
        return new Response(JSON.stringify({ [entity]: row }), { status: 200 });
      },
    }
  );
  assert.equal(result.wrote, true);
  const payment = bodies.find((call) => call.url.includes('/payment'));
  const deposit = bodies.find((call) => call.url.includes('/deposit'));
  assert.equal(payment?.body.TxnDate, '2026-10-02');
  assert.equal(payment?.body.TotalAmt, 240.95);
  const lines = deposit?.body.Line as Array<{ Amount: number; LinkedTxn?: unknown; DepositLineDetail?: { AccountRef: { value: string } } }>;
  assert.equal(lines[0].Amount, 240.95);
  assert.equal(lines[1].Amount, -7.25);
  assert.equal(lines[1].DepositLineDetail?.AccountRef.value, '81');
  assert.equal(lines.reduce((sum, line) => sum + line.Amount, 0), 233.7);
});

test('createCustomers previews a new customer and does not post', async () => {
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824'], createCustomers: true },
    {
      qboQuery: async (sql: string) => {
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('DisplayName')) return { QueryResponse: {} };
        if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23' }] } };
        if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5' }] } };
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [invoice],
      fetchImpl: async () => {
        throw new Error('preview posted');
      },
    }
  );
  const row = (result.invoices as Array<{ status: string; customerCreate: { displayName: string } | null; body: { CustomerRef?: unknown } | null }>)[0];
  assert.equal(result.dryRun, true);
  assert.equal(row.status, 'create');
  assert.equal(row.customerCreate?.displayName, 'Colleen Baker');
  assert.equal(row.body?.CustomerRef, undefined);
});

test('createCustomers confirm posts the customer before the invoice', async () => {
  const order: string[] = [];
  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824'], batchId: 'oct-2026', confirm: true, createCustomers: true, payments: 'none' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      loadJobberInvoices: async () => [invoice],
      qboQuery: async (sql: string) => {
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('DisplayName')) return { QueryResponse: {} };
        if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23' }] } };
        if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5' }] } };
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('TaxRate')) return { QueryResponse: { TaxRate: TAX_RATE_ROWS } };
        return { QueryResponse: {} };
      },
      fetchImpl: async (url, init) => {
        const path = String(url);
        const body = JSON.parse(String(init?.body));
        if (path.includes('/customer')) {
          order.push(`customer:${body.DisplayName}`);
          return new Response(JSON.stringify({ Customer: { Id: '77', SyncToken: '0' } }), { status: 200 });
        }
        order.push(`invoice:${body.CustomerRef.value}`);
        return new Response(JSON.stringify({ Invoice: { Id: '99', SyncToken: '0', TxnTaxDetail: taxDetail(2.95, '4') } }), { status: 200 });
      },
    }
  );
  assert.equal(result.wrote, true);
  assert.deepEqual(order, ['customer:Colleen Baker', 'invoice:77']);
});

const escondido = {
  ...invoice,
  city: 'Escondido',
  address: {
    line1: '15842 Highland Valley Road',
    line2: null,
    city: 'Escondido',
    province: 'California',
    postalCode: '92025',
    country: 'US',
  },
};

test('jobsite address matches the old sync and the batch id stays inside PrivateNote', () => {
  const ship = qboShipAddress({
    line1: '15842 Highland Valley Road',
    line2: 'Unit B',
    city: 'Escondido',
    province: 'CA',
    postalCode: '92025',
    country: null,
  });
  assert.deepEqual(ship, {
    Line1: '15842 Highland Valley Road',
    Line2: 'Unit B',
    City: 'Escondido',
    Country: 'United States',
    CountrySubDivisionCode: 'CA',
    PostalCode: '92025',
  });
  const built = buildJobberSyncedInvoice(escondido, '16110', { '1MS': '23', MISC: '5' }, '3', { batchId: 'oct-2026' });
  assert.equal('BillAddr' in (built.body || {}), false);
  assert.equal(built.body?.FreeFormAddress, false);
  assert.deepEqual(built.body?.ShipAddr, {
    Line1: '15842 Highland Valley Road',
    City: 'Escondido',
    Country: 'United States',
    CountrySubDivisionCode: 'CA',
    PostalCode: '92025',
  });
  assert.deepEqual(built.body?.ShipFromAddr, built.body?.ShipAddr);
  assert.equal(built.body?.PrivateNote, '[batch:oct-2026]');
  const note = privateNoteWithBatch('n'.repeat(3990), 'oct-2026');
  assert.equal(note?.endsWith(' [batch:oct-2026]'), true);
  assert.equal(note?.length, 4000);
});

test('a missing property address is blocked and disagreeing properties are flagged', async () => {
  assert.match(missingJobsiteAddressReason(null) || '', /Anza shop/);
  assert.match(missingJobsiteAddressReason({ line1: null, line2: null, city: 'Escondido', province: 'CA', postalCode: null, country: null }) || '', /street/);
  const conflict = resolveJobProperties([
    escondido.address,
    { line1: '1 State Street', line2: null, city: 'Hemet', province: 'CA', postalCode: '92543', country: 'US' },
  ]);
  assert.match(conflict.conflict || '', /different property addresses/);
  assert.equal(conflict.address, null);
  const bare = { ...invoice, address: null };
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824'] },
    {
      qboQuery: async (sql: string) => {
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('Customer')) return { QueryResponse: { Customer: [{ Id: '15285' }] } };
        if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23' }] } };
        if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5' }] } };
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [bare],
      fetchImpl: async () => { throw new Error('blocked invoice posted'); },
    }
  );
  const row = (result.invoices as Array<{ status: string; reason: string | null; body: unknown }>)[0];
  assert.equal(row.status, 'blocked');
  assert.equal(row.body, null);
  assert.match(row.reason || '', /Anza shop/);
  assert.equal(result.ok, true);
});

test('county rates are fixed ids, and district cities can have more than one 1% line', () => {
  assert.equal(HASH.length, 64);
  assert.equal(countyRateIdFor('San Diego'), '4');
  assert.equal(countyRateIdFor('Riverside'), '25');
  assert.equal(verifyCountyRateIds([
    { id: '3', rateIds: ['3', '4', '5'] },
    { id: '23', rateIds: ['9', '16', '25', '3'] },
  ]).unresolvedReason, null);
  assert.match(verifyCountyRateIds([
    { id: '3', rateIds: ['3', '5'] },
    { id: '23', rateIds: ['25'] },
  ]).unresolvedReason || '', /TaxCode 3/);
  assert.equal(verifyCountyRateIds([{ id: '3', rateIds: null }, { id: '23', rateIds: null }]).unresolvedReason, null);

  const sanDiego = assessSavedTax({
    requestedTxnTaxCodeId: '3',
    city: 'Escondido',
    jobberTax: 2.95,
    qbo: { TxnTaxDetail: taxLines(['3', '4', '5'], [6.25, 1, 0.5], 2.95) },
  });
  assert.equal(sanDiego.taxMismatch, false);
  assert.equal(sanDiego.expectedCountyRateId, '4');
  assert.equal(sanDiego.savedCountyRateId, '4');

  const murrieta = assessSavedTax({
    requestedTxnTaxCodeId: '65',
    city: 'Murrieta',
    jobberTax: 8.75,
    qbo: { TxnTaxDetail: taxLines(['9', '16', '25', '3'], [1, 1, 1, 6.25], 8.75) },
  });
  assert.equal(murrieta.county, 'Riverside');
  assert.equal(murrieta.taxMismatch, false);
  assert.equal(murrieta.savedCountyRateId, '25');

  const menifee = assessSavedTax({
    requestedTxnTaxCodeId: '30',
    city: 'Menifee',
    jobberTax: 8.75,
    qbo: { TxnTaxDetail: taxLines(['14', '9', '25', '3'], [1, 0.5, 1, 6.25], 8.75) },
  });
  assert.equal(menifee.taxMismatch, false);
  assert.equal(menifee.expectedCountyRateId, '25');

  const shopCounty = assessSavedTax({
    requestedTxnTaxCodeId: '3',
    city: 'Escondido',
    jobberTax: 2.95,
    qbo: { TxnTaxDetail: taxLines(['3', '25', '5'], [6.25, 1, 0.5], 2.95) },
  });
  assert.equal(shopCounty.taxMismatch, true);
  assert.match(shopCounty.taxMismatchReasons.join(' '), /do not include San Diego County rate 4/);
  assert.match(shopCounty.taxMismatchReasons.join(' '), /include Riverside County rate 25/);

  const pennyOver = assessSavedTax({
    requestedTxnTaxCodeId: '65',
    city: 'Hemet',
    jobberTax: 8.75,
    qbo: { TxnTaxDetail: taxLines(['9', '25', '3'], [1, 1, 6.25], 8.77) },
  });
  assert.equal(pennyOver.taxMismatch, true);
  assert.match(pennyOver.taxMismatchReasons.join(' '), /within \$0\.01/);
});

test('an unresolved county rate blocks preview and confirm before any post', async () => {
  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  const badCodes = {
    QueryResponse: {
      TaxCode: [
        { Id: '3', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '3' } }, { TaxRateRef: { value: '5' } }] } },
        { Id: '23', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '25' } }] } },
      ],
    },
  };
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return badCodes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (sql.includes('Customer')) return { QueryResponse: { Customer: [{ Id: '15285' }] } };
    if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23' }] } };
    if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5' }] } };
    return { QueryResponse: {} };
  };
  let posts = 0;
  const preview = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824'], batchId: 'rates' },
    { env, qboQuery, loadJobberInvoices: async () => [invoice], fetchImpl: async () => { posts += 1; throw new Error('preview posted'); } }
  );
  assert.equal(preview.ok, false);
  assert.equal(preview.wrote, false);
  assert.equal(preview.countyRateUnresolved, true);
  assert.equal(posts, 0);
  const row = (preview.invoices as Array<{ status: string; reason: string | null; body: unknown; tax: InvoiceTaxReport }>)[0];
  assert.equal(row.status, 'blocked');
  assert.equal(row.body, null);
  assert.equal(row.tax.countyRateUnresolved, true);
  assert.match(row.reason || '', /TaxCode 3/);

  const confirm = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824'], batchId: 'rates', confirm: true, payments: 'undeposited' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      qboQuery,
      loadJobberInvoices: async () => [invoice],
      fetchImpl: async () => { posts += 1; return new Response('{}', { status: 500 }); },
    }
  );
  assert.equal(confirm.ok, false);
  assert.equal(confirm.wrote, false);
  assert.equal(posts, 0);
});

test('confirm stops the chunk on a tax mismatch before payments', async () => {
  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  const next = { ...invoice, invoiceNumber: '5825' };
  const urls: string[] = [];
  const audits: Array<{ status: string }> = [];
  const captured: { body: Record<string, unknown> | null } = { body: null };
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['5824', '5825'], batchId: 'ast-check', confirm: true, payments: 'undeposited' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async (entry) => { audits.push({ status: entry.status }); },
      loadJobberInvoices: async () => [escondido, next],
      qboQuery: async (sql: string) => {
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('Customer')) return { QueryResponse: { Customer: [{ Id: '16110' }] } };
        if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23' }] } };
        if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5' }] } };
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('TaxRate')) return { QueryResponse: { TaxRate: TAX_RATE_ROWS } };
        return { QueryResponse: {} };
      },
      fetchImpl: async (url, init) => {
        urls.push(String(url));
        captured.body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({
          Invoice: { Id: '39108', SyncToken: '0', DocNumber: '5824', TxnTaxDetail: taxDetail(2.95, '25') },
        }), { status: 200 });
      },
    }
  );
  const postedBody = captured.body;
  assert.ok(postedBody);
  assert.equal(postedBody.PrivateNote, '[batch:ast-check]');
  assert.equal((postedBody.ShipAddr as { City: string }).City, 'Escondido');
  assert.equal(result.ok, false);
  assert.equal(result.taxMismatch, true);
  assert.equal(result.stoppedForTax, true);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/invoice/);
  assert.equal(urls.some((url) => url.includes('/payment')), false);
  const tax = (result.posted as Array<{ invoiceNumber: string; tax: InvoiceTaxReport }>)[0];
  assert.equal(tax.invoiceNumber, '5824');
  assert.equal(tax.tax.savedCountyRateId, '25');
  assert.equal(tax.tax.expectedCountyRateId, '4');
  assert.equal(tax.tax.taxMismatch, true);
  assert.equal(audits.some((row) => row.status === 'tax_mismatch'), true);
  assert.equal(audits.some((row) => row.status === 'ok'), true);
});

test('findDiscountItem matches one active item named discount in any case', async () => {
  const { findDiscountItem } = await import('./jobber-invoice-import.ts');
  const seen: string[] = [];
  const one = await findDiscountItem(async (sql) => { seen.push(sql); return { QueryResponse: { Item: [{ Id: '526', Name: 'discount', Active: true }] } }; });
  assert.equal(one, '526');
  assert.match(seen[0], /from Item where Name = 'Discount'/);
  assert.equal(await findDiscountItem(async () => ({ QueryResponse: { Item: [{ Id: '1', Name: 'Discount' }, { Id: '2', Name: 'DISCOUNT' }] } })), null, 'two matches are ambiguous');
  assert.equal(await findDiscountItem(async () => ({ QueryResponse: { Item: [{ Id: '9', Name: 'Discounted pump', Active: true }] } })), null);
  assert.equal(await findDiscountItem(async () => ({ QueryResponse: {} })), null);
});

test('a CDTFA-verified Temecula mailing city pins code 23 and a plain Temecula import does not', () => {
  const temecula: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '5901',
    city: 'Temecula',
    address: { line1: '123 Test St', line2: null, city: 'Testville', province: 'CA', postalCode: '00000', country: 'US' },
    taxAmount: 193.75,
    total: 34693.75,
  };
  const held = buildJobberSyncedInvoice(temecula, '15', { '1MS': '23', MISC: '5' }, '23', { holdTaxCode: true });
  const detail = held.body?.TxnTaxDetail as { UseAutomatedSalesTax?: boolean; TxnTaxCodeRef: { value: string }; TotalTax?: number };
  assert.equal(detail.UseAutomatedSalesTax, false);
  assert.equal(detail.TxnTaxCodeRef.value, '23');
  assert.equal('TotalTax' in detail, false);
  const plain = buildJobberSyncedInvoice(temecula, '15', { '1MS': '23', MISC: '5' }, '23');
  assert.equal('UseAutomatedSalesTax' in (plain.body?.TxnTaxDetail as object), false);
  assert.equal(shouldHoldAutomatedSalesTax('Temecula', ['Temecula']), true);
  assert.equal(shouldHoldAutomatedSalesTax('Murrieta', ['Temecula']), false);
  assert.equal(shouldHoldAutomatedSalesTax('Temecula', []), false);
  assert.equal(shouldHoldAutomatedSalesTax('Anza', []), false);
  const good = assessSavedTax({
    requestedTxnTaxCodeId: '23',
    city: 'Temecula',
    jobberTax: 193.75,
    holdTaxCode: true,
    qbo: { TxnTaxDetail: { ...taxLines(['3', '9', '25'], [6, 0.75, 1], 193.75), TxnTaxCodeRef: { value: '23' } } },
  });
  assert.equal(good.taxMismatch, false);
  const cityRate = assessSavedTax({
    requestedTxnTaxCodeId: '23',
    city: 'Temecula',
    jobberTax: 193.75,
    holdTaxCode: true,
    qbo: { TxnTaxDetail: { ...taxLines(['3', '9', '13', '25'], [6, 0.75, 1, 1], 250), TxnTaxCodeRef: { value: '29' }, TaxReviewStatus: 'AST_TAX_OVERRIDE' } },
  });
  assert.equal(cityRate.taxMismatch, true);
  assert.match(cityRate.taxMismatchReasons.join(' '), /13/);
  assert.match(cityRate.taxMismatchReasons.join(' '), /AST_TAX_OVERRIDE/);
  const ignored = assessSavedTax({
    requestedTxnTaxCodeId: '23',
    city: 'Temecula',
    jobberTax: 193.75,
    qbo: { TxnTaxDetail: taxLines(['3', '9', '25'], [6, 0.75, 1], 193.75) },
  });
  assert.equal(ignored.taxMismatch, false);
});

test('a taxCodeByCity override leaves the invoice payload unchanged when the code matches', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '5902',
    city: 'Temecula',
    address: { line1: '123 Test St', line2: null, city: 'Temecula', province: 'CA', postalCode: '00000', country: 'US' },
  };
  const qboQuery = async (sql: string) => {
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (sql.includes('DisplayName')) return { QueryResponse: { Customer: [{ Id: '15' }] } };
    if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23', Name: '1MS' }] } };
    if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5', Name: 'MISC' }] } };
    if (sql.includes('TaxCode')) return { QueryResponse: {} };
    return { QueryResponse: {} };
  };
  const deps = { qboQuery, loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('preview posted'); } };
  const plain = await runJobberInvoiceImport({ invoiceNumbers: ['5902'] }, deps);
  const overridden = await runJobberInvoiceImport(
    { invoiceNumbers: ['5902'], taxCodeByCity: { Temecula: '23', 'San Marcos': '40', Wildomar: '33', Anza: '23', Murrieta: '25', Hemet: '23' } },
    deps
  );
  const plainRow = (plain.invoices as Array<{ status: string; body: Record<string, unknown> }>)[0];
  const overRow = (overridden.invoices as Array<{ status: string; body: Record<string, unknown> }>)[0];
  assert.equal(plainRow.status, 'create');
  assert.deepEqual(overRow.body, plainRow.body);
  assert.equal('UseAutomatedSalesTax' in (overRow.body.TxnTaxDetail as object), false);
});

test('out-of-county map: Riverside desert cities and San Bernardino County resolve to existing codes', () => {
  assert.equal(taxCodeIdForCity('La Quinta'), '59');
  assert.equal(taxCodeIdForCity('Desert Hot Springs'), '34');
  assert.equal(taxCodeIdForCity('Indio'), '35');
  assert.equal(taxCodeIdForCity('Idyllwild-Pine Cove'), '23');
  assert.equal(taxCodeIdForCity('Idyllwild'), '23');
  assert.equal(taxCodeIdForCity('Yucaipa'), '46');
  assert.equal(taxCodeIdForCity('San Bernardino'), '55');
  assert.equal(taxCodeIdForCity('Fawnskin'), '31');
  assert.equal(taxCodeIdForCity('Oak Glen'), '31');
  assert.equal(taxCodeIdForCity('Lake Arrowhead'), '31');
  // taxCodeByCity still wins, e.g. a Desert Hot Springs address outside city limits.
  assert.equal(taxCodeIdForCity('Desert Hot Springs', { 'Desert Hot Springs': '23' }), '23');
  for (const city of ['La Quinta', 'Desert Hot Springs', 'Indio', 'Idyllwild-Pine Cove']) {
    assert.equal(countyNameForCity(city), 'Riverside', city);
  }
  for (const city of ['Yucaipa', 'San Bernardino', 'Fawnskin', 'Oak Glen', 'Lake Arrowhead']) {
    assert.equal(countyNameForCity(city), 'San Bernardino', city);
  }
  assert.equal(countyNameForCity('Las Vegas'), null);
  assert.equal(countyRateIdFor('San Bernardino'), '26');
  for (const code of ['59', '34', '35']) assert.equal(COUNTY_RATE_ID_BY_TAX_CODE[code], '25');
  for (const code of ['31', '46', '55']) assert.equal(COUNTY_RATE_ID_BY_TAX_CODE[code], '26');
  assert.ok(COUNTY_RATE_IDS.includes('26'));
});

test('TaxCode 31 must carry San Bernardino County rate 26 when QuickBooks returns its list', () => {
  const good = [
    { id: '3', rateIds: ['3', '4', '5'] },
    { id: '23', rateIds: ['3', '9', '25'] },
  ];
  assert.equal(verifyCountyRateIds([...good, { id: '31', rateIds: ['3', '7', '26'] }]).unresolvedReason, null);
  assert.equal(verifyCountyRateIds([...good, { id: '31', rateIds: null }]).unresolvedReason, null);
  const bad = verifyCountyRateIds([...good, { id: '31', rateIds: ['3', '7'] }]);
  assert.match(bad.unresolvedReason || '', /TaxCode 31 does not include San Bernardino County rate 26/);
  assert.equal(countyRateIdFor('San Bernardino', bad), null);
});

test('saved tax check: San Bernardino needs rate 26 and no other county rate', () => {
  const yucaipa = assessSavedTax({
    requestedTxnTaxCodeId: '46',
    city: 'Yucaipa',
    jobberTax: 8.75,
    qbo: { TxnTaxDetail: taxLines(['3', '7', '26', '40'], [6, 0.75, 1, 1], 8.75) },
  });
  assert.equal(yucaipa.county, 'San Bernardino');
  assert.equal(yucaipa.expectedCountyRateId, '26');
  assert.equal(yucaipa.savedCountyRateId, '26');
  assert.equal(yucaipa.taxMismatch, false);

  const fawnskinShop = assessSavedTax({
    requestedTxnTaxCodeId: '31',
    city: 'Fawnskin',
    jobberTax: 7.75,
    qbo: { TxnTaxDetail: taxLines(['3', '9', '25'], [6.25, 0.5, 1], 7.75) },
  });
  assert.equal(fawnskinShop.taxMismatch, true);
  assert.equal(fawnskinShop.savedCountyRateId, '25');
  assert.match(fawnskinShop.taxMismatchReasons.join(' '), /do not include San Bernardino County rate 26/);
  assert.match(fawnskinShop.taxMismatchReasons.join(' '), /include Riverside County rate 25/);

  const laQuinta = assessSavedTax({
    requestedTxnTaxCodeId: '59',
    city: 'La Quinta',
    jobberTax: 8.75,
    qbo: { TxnTaxDetail: taxLines(['3', '9', '25', '49'], [6.25, 0.5, 1, 1], 8.75) },
  });
  assert.equal(laQuinta.county, 'Riverside');
  assert.equal(laQuinta.taxMismatch, false);

  const riversideWithSb = assessSavedTax({
    requestedTxnTaxCodeId: '23',
    city: 'Indio',
    jobberTax: 7.75,
    qbo: { TxnTaxDetail: taxLines(['3', '25', '26'], [6.25, 1, 0.5], 7.75) },
  });
  assert.equal(riversideWithSb.taxMismatch, true);
  assert.match(riversideWithSb.taxMismatchReasons.join(' '), /include San Bernardino County rate 26/);
});

test('preview no longer blocks a Yucaipa or La Quinta jobsite on the county map', async () => {
  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  const codes = {
    QueryResponse: {
      TaxCode: [
        { Id: '3', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '3' } }, { TaxRateRef: { value: '4' } }, { TaxRateRef: { value: '5' } }] } },
        { Id: '23', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '3' } }, { TaxRateRef: { value: '9' } }, { TaxRateRef: { value: '25' } }] } },
        { Id: '31', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '3' } }, { TaxRateRef: { value: '7' } }, { TaxRateRef: { value: '26' } }] } },
      ],
    },
  };
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return codes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (sql.includes('Customer')) return { QueryResponse: { Customer: [{ Id: '15285' }] } };
    if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23' }] } };
    if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5' }] } };
    return { QueryResponse: {} };
  };
  const yucaipa: JobberInvoiceForQbo = { ...invoice, invoiceNumber: '5832', city: 'Yucaipa', address: { ...invoice.address!, city: 'Yucaipa', postalCode: '92399' } };
  const laQuinta: JobberInvoiceForQbo = { ...invoice, invoiceNumber: '5843', city: 'La Quinta', address: { ...invoice.address!, city: 'La Quinta', postalCode: '92253' } };
  let posts = 0;
  const preview = await runJobberInvoiceImport(
    { invoiceNumbers: ['5832', '5843'], batchId: 'ooc' },
    { env, qboQuery, loadJobberInvoices: async () => [yucaipa, laQuinta], fetchImpl: async () => { posts += 1; throw new Error('preview posted'); } }
  );
  assert.equal(posts, 0);
  assert.equal(preview.ok, true);
  assert.equal(preview.countyRateUnresolved, false);
  const rows = preview.invoices as Array<{ invoiceNumber: string; status: string; reason: string | null; body: any; tax: InvoiceTaxReport }>;
  const y = rows.find((row) => row.invoiceNumber === '5832')!;
  assert.equal(y.status, 'create', y.reason || '');
  assert.equal(y.body.TxnTaxDetail.TxnTaxCodeRef.value, '46');
  assert.equal(y.tax.county, 'San Bernardino');
  assert.equal(y.tax.expectedCountyRateId, '26');
  const q = rows.find((row) => row.invoiceNumber === '5843')!;
  assert.equal(q.status, 'create', q.reason || '');
  assert.equal(q.body.TxnTaxDetail.TxnTaxCodeRef.value, '59');
  assert.equal(q.tax.expectedCountyRateId, '25');
});

test('Joshua Tree and Caliente Springs resolve to their counties and tie tax to the cent', async () => {
  assert.equal(countyNameForCity('Joshua Tree'), 'San Bernardino');
  assert.equal(taxCodeIdForCity('Joshua Tree'), '31');
  assert.equal(countyNameForCity('Caliente Springs'), 'Riverside');
  assert.equal(taxCodeIdForCity('Caliente Springs'), '23');
  assert.notEqual(taxCodeIdForCity('Caliente Springs'), '34');
  assert.equal(countyNameForTaxCode('31'), 'San Bernardino');
  assert.equal(countyNameForTaxCode('23'), 'Riverside');
  assert.equal(countyNameForTaxCode('3'), 'San Diego');
  assert.equal(countyNameForTaxCode('34'), 'Riverside');
  assert.equal(countyNameForTaxCode('999'), null);
  // A mapped city keeps its county when the explicit code is a different county.
  assert.equal(countyNameForJobsite('Joshua Tree', { cdtfaVerified: true, explicitTaxCodeId: '23' }), 'San Bernardino');
  assert.equal(countyNameForJobsite('Pinto Basin', { cdtfaVerified: true, explicitTaxCodeId: '31' }), 'San Bernardino');
  assert.equal(countyNameForJobsite('Pinto Basin', { cdtfaVerified: true, explicitTaxCodeId: '23' }), 'Riverside');
  assert.equal(countyNameForJobsite('Pinto Basin', { cdtfaVerified: false, explicitTaxCodeId: '31' }), null);
  assert.equal(countyNameForJobsite('Pinto Basin', { cdtfaVerified: true }), null);
  assert.equal(countyNameForJobsite('Pinto Basin', { cdtfaVerified: true, explicitTaxCodeId: '40' }), null);

  const joshuaTreeWrongCounty = assessSavedTax({
    requestedTxnTaxCodeId: '31',
    city: 'Joshua Tree',
    jobberTax: 30.57,
    qbo: { TxnTaxDetail: taxLines(['3', '9', '25'], [6.25, 0.5, 1], 30.57) },
  });
  assert.equal(joshuaTreeWrongCounty.county, 'San Bernardino');
  assert.equal(joshuaTreeWrongCounty.expectedCountyRateId, '26');
  assert.equal(joshuaTreeWrongCounty.taxMismatch, true);
  assert.match(joshuaTreeWrongCounty.taxMismatchReasons.join(' '), /do not include San Bernardino County rate 26/);
  assert.match(joshuaTreeWrongCounty.taxMismatchReasons.join(' '), /include Riverside County rate 25/);

  const fromCodeWrongCounty = assessSavedTax({
    requestedTxnTaxCodeId: '23',
    city: 'Pinto Basin',
    jobberTax: 0,
    holdTaxCode: true,
    explicitTaxCodeId: '23',
    qbo: { TxnTaxDetail: taxLines(['3', '7', '26'], [6.25, 0.5, 1], 0) },
  });
  assert.equal(fromCodeWrongCounty.county, 'Riverside');
  assert.equal(fromCodeWrongCounty.expectedCountyRateId, '25');
  assert.equal(fromCodeWrongCounty.taxMismatch, true);
  assert.match(fromCodeWrongCounty.taxMismatchReasons.join(' '), /include San Bernardino County rate 26/);

  const joshuaTree = {
    invoiceNumber: '6147',
    issuedDate: '2026-12-03T18:00:00Z',
    dueDate: '2026-12-03T18:00:00Z',
    message: null,
    clientName: 'Al Sanderson',
    city: 'Joshua Tree',
    address: { line1: '5925 Wilson Dr', line2: null, city: 'Joshua Tree', province: 'CA', postalCode: '92252', country: 'US' },
    lines: [
      { name: 'Labor', description: 'labor', quantity: 1, unitPrice: 600, taxable: false },
      { name: '231IN', description: '231IN', quantity: 1, unitPrice: 356.38, taxable: true },
      { name: 'Pressure Switch', description: 'Pressure Switch', quantity: 1, unitPrice: 38.11, taxable: true },
    ],
    total: 1025.06,
    taxAmount: 30.57,
    paymentsTotal: 1025.06,
  } satisfies JobberInvoiceForQbo;
  const caliente = {
    invoiceNumber: '6148',
    issuedDate: '2026-12-07T18:00:00Z',
    dueDate: '2026-12-07T18:00:00Z',
    message: null,
    clientName: 'Sky Valley Resort',
    city: 'Caliente Springs',
    address: { line1: '74711 Dillon Rd', line2: null, city: 'Caliente Springs', province: 'CA', postalCode: '92241', country: 'US' },
    lines: [{ name: 'Labor', description: 'labor', quantity: 1, unitPrice: 1200, taxable: false }],
    total: 1200,
    taxAmount: 0,
    paymentsTotal: 1200,
  } satisfies JobberInvoiceForQbo;
  const rateValues: Record<string, number> = { '3': 6.25, '4': 1, '5': 0.5, '7': 0.5, '9': 0.5, '25': 1, '26': 1 };
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) {
      return {
        QueryResponse: {
          TaxCode: [
            { Id: '3', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '3' } }, { TaxRateRef: { value: '4' } }, { TaxRateRef: { value: '5' } }] } },
            { Id: '23', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '3' } }, { TaxRateRef: { value: '9' } }, { TaxRateRef: { value: '25' } }] } },
            { Id: '31', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '3' } }, { TaxRateRef: { value: '7' } }, { TaxRateRef: { value: '26' } }] } },
          ],
        },
      };
    }
    if (sql.includes('TaxRate where Id')) {
      const id = sql.match(/Id = '(\d+)'/)?.[1] || '';
      return { QueryResponse: { TaxRate: [{ Id: id, RateValue: rateValues[id] }] } };
    }
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (sql.includes('Al Sanderson')) return { QueryResponse: {} };
    if (sql.includes('Sky Valley Resort')) return { QueryResponse: { Customer: [{ Id: '2271', DisplayName: 'Sky Valley Resort' }] } };
    if (sql.includes('Item where Id')) {
      const id = sql.match(/Id = '(\d+)'/)?.[1] || '';
      return { QueryResponse: { Item: [{ Id: id, Name: 'item', Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000', name: 'Taxable service' } }] } };
    }
    return { QueryResponse: {} };
  };
  let posts = 0;
  const preview = await runJobberInvoiceImport(
    {
      invoiceNumbers: ['6147', '6148'],
      payments: 'undeposited',
      batchId: 'imp-1208-daily-f',
      limit: 10,
      createCustomers: true,
      taxCodeByCity: { 'Joshua Tree': '31', 'Caliente Springs': '23' },
      cdtfaVerifiedCities: ['Joshua Tree', 'Caliente Springs'],
      itemIds: { Labor: '30', '231IN': '231', 'Pressure Switch': '38' },
    },
    { qboQuery, loadJobberInvoices: async () => [joshuaTree, caliente], fetchImpl: async () => { posts += 1; throw new Error('preview posted'); } }
  );
  assert.equal(posts, 0);
  assert.equal(preview.ok, true);
  assert.equal(preview.countyRateUnresolved, false);
  assert.equal(preview.create, 2);
  const rows = preview.invoices as Array<{
    invoiceNumber: string;
    status: string;
    reason: string | null;
    customerId: string | null;
    customerCreate: { displayName: string } | null;
    total: number;
    taxAmount: number;
    expectedTax: number | null;
    expectedTaxableAmount: number;
    tax: InvoiceTaxReport;
    body: {
      TxnTaxDetail: { UseAutomatedSalesTax?: boolean; TxnTaxCodeRef: { value: string }; TotalTax?: number };
      ShipAddr: { Line1: string; City: string; PostalCode: string };
      Line: Array<{ Amount: number; SalesItemLineDetail: { TaxCodeRef: { value: string } } }>;
    };
  }>;
  const sanderson = rows.find((row) => row.invoiceNumber === '6147')!;
  assert.equal(sanderson.status, 'create', sanderson.reason || '');
  assert.equal(sanderson.customerId, null);
  assert.deepEqual(sanderson.customerCreate, { displayName: 'Al Sanderson' });
  assert.equal(sanderson.total, 1025.06);
  assert.equal(sanderson.taxAmount, 30.57);
  assert.equal(sanderson.expectedTaxableAmount, 394.49);
  assert.equal(sanderson.expectedTax, 30.57);
  assert.equal(sanderson.tax.county, 'San Bernardino');
  assert.equal(sanderson.tax.expectedCountyRateId, '26');
  assert.equal(sanderson.tax.countyRateUnresolved, false);
  assert.equal(sanderson.body.TxnTaxDetail.TxnTaxCodeRef.value, '31');
  assert.equal(sanderson.body.TxnTaxDetail.UseAutomatedSalesTax, false);
  assert.equal('TotalTax' in sanderson.body.TxnTaxDetail, false);
  assert.equal(sanderson.body.ShipAddr.Line1, '5925 Wilson Dr');
  assert.equal(sanderson.body.ShipAddr.City, 'Joshua Tree');
  assert.equal(sanderson.body.ShipAddr.PostalCode, '92252');
  assert.deepEqual(sanderson.body.Line.map((line) => [line.Amount, line.SalesItemLineDetail.TaxCodeRef.value]), [
    [600, 'NON'],
    [356.38, 'TAX'],
    [38.11, 'TAX'],
  ]);
  const resort = rows.find((row) => row.invoiceNumber === '6148')!;
  assert.equal(resort.status, 'create', resort.reason || '');
  assert.equal(resort.customerId, '2271');
  assert.equal(resort.customerCreate, null);
  assert.equal(resort.total, 1200);
  assert.equal(resort.taxAmount, 0);
  assert.equal(resort.expectedTaxableAmount, 0);
  assert.equal(resort.expectedTax, 0);
  assert.equal(resort.tax.county, 'Riverside');
  assert.equal(resort.tax.expectedCountyRateId, '25');
  assert.equal(resort.body.TxnTaxDetail.TxnTaxCodeRef.value, '23');
  assert.equal(resort.body.TxnTaxDetail.UseAutomatedSalesTax, false);
  assert.equal(resort.body.Line[0].SalesItemLineDetail.TaxCodeRef.value, 'NON');
  assert.equal(resort.body.ShipAddr.Line1, '74711 Dillon Rd');
  assert.equal(resort.body.ShipAddr.City, 'Caliente Springs');
});

test('an unmapped city resolves its county only from a CDTFA check plus an explicit tax code', async () => {
  const job = (number: string): JobberInvoiceForQbo => ({
    ...invoice,
    invoiceNumber: number,
    clientName: 'Test Client',
    city: 'Pinto Basin',
    address: { line1: '1 Basin Rd', line2: null, city: 'Pinto Basin', province: 'CA', postalCode: '92277', country: 'US' },
    lines: [{ name: 'Labor', description: 'labor', quantity: 1, unitPrice: 100, taxable: false }],
    total: 100,
    taxAmount: 0,
    paymentsTotal: 0,
  });
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) {
      return {
        QueryResponse: {
          TaxCode: [
            { Id: '3', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '4' } }] } },
            { Id: '23', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '25' } }] } },
            { Id: '31', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '26' } }] } },
            { Id: '40', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '13' } }] } },
          ],
        },
      };
    }
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (sql.includes('CustomerRef')) {
      return { QueryResponse: { Invoice: [{ TxnTaxDetail: { TxnTaxCodeRef: { value: '31' } } }] } };
    }
    if (sql.includes("Id = '31'") || sql.includes("Id = '23'") || sql.includes("Id = '40'")) {
      const id = sql.match(/Id = '(\d+)'/)?.[1];
      return { QueryResponse: { TaxCode: [{ Id: id }] } };
    }
    if (sql.includes('DisplayName')) return { QueryResponse: {} };
    return { QueryResponse: {} };
  };
  const run = (number: string, args: Record<string, unknown>) => runJobberInvoiceImport(
    { invoiceNumbers: [number], createCustomers: true, ...args },
    { qboQuery, loadJobberInvoices: async () => [job(number)], fetchImpl: async () => { throw new Error('preview posted'); } }
  );
  const codeOnly = await run('7001', { taxCodeByCity: { 'Pinto Basin': '31' } });
  const codeRow = (codeOnly.invoices as Array<{ status: string; reason: string | null; tax: InvoiceTaxReport }>)[0];
  assert.equal(codeOnly.countyRateUnresolved, true);
  assert.equal(codeRow.status, 'blocked');
  assert.equal(codeRow.tax.countyRateUnresolved, true);
  assert.match(codeRow.reason || '', /Pinto Basin/);

  const txnOnly = await run('7002', { txnTaxCodeId: '31' });
  const txnRow = (txnOnly.invoices as Array<{ status: string; reason: string | null; tax: InvoiceTaxReport }>)[0];
  assert.equal(txnOnly.countyRateUnresolved, true);
  assert.equal(txnRow.status, 'blocked');
  assert.match(txnRow.reason || '', /county rate/);

  const cdtfaOnly = await run('7003', { cdtfaVerifiedCities: ['Pinto Basin'] });
  const cdtfaRow = (cdtfaOnly.invoices as Array<{ status: string; reason: string | null; body: unknown }>)[0];
  assert.equal(cdtfaRow.status, 'blocked');
  assert.equal(cdtfaRow.body, null);
  assert.match(cdtfaRow.reason || '', /No QuickBooks tax code/);

  const priorCode = await run('7004', { cdtfaVerifiedCities: ['Pinto Basin'], customerIds: { 'Test Client': '15' } });
  const priorRow = (priorCode.invoices as Array<{ status: string; reason: string | null; tax: InvoiceTaxReport }>)[0];
  assert.equal(priorCode.countyRateUnresolved, true);
  assert.equal(priorRow.status, 'blocked');
  assert.match(priorRow.reason || '', /county rate/);

  const unknownCounty = await run('7005', { cdtfaVerifiedCities: ['Pinto Basin'], taxCodeByCity: { 'Pinto Basin': '40' } });
  const unknownRow = (unknownCounty.invoices as Array<{ status: string; reason: string | null }>)[0];
  assert.equal(unknownCounty.countyRateUnresolved, true);
  assert.equal(unknownRow.status, 'blocked');

  const held = await run('7006', { cdtfaVerifiedCities: ['Pinto Basin'], taxCodeByCity: { 'Pinto Basin': '31' } });
  const heldRow = (held.invoices as Array<{ status: string; reason: string | null; tax: InvoiceTaxReport; body: { TxnTaxDetail: { UseAutomatedSalesTax?: boolean; TxnTaxCodeRef: { value: string } } } }>)[0];
  assert.equal(held.ok, true);
  assert.equal(held.countyRateUnresolved, false);
  assert.equal(heldRow.status, 'create', heldRow.reason || '');
  assert.equal(heldRow.tax.county, 'San Bernardino');
  assert.equal(heldRow.tax.expectedCountyRateId, '26');
  assert.equal(heldRow.body.TxnTaxDetail.TxnTaxCodeRef.value, '31');
  assert.equal(heldRow.body.TxnTaxDetail.UseAutomatedSalesTax, false);

  const byTxn = await run('7007', { cdtfaVerifiedCities: ['Pinto Basin'], txnTaxCodeId: '23' });
  const byTxnRow = (byTxn.invoices as Array<{ status: string; reason: string | null; tax: InvoiceTaxReport; body: { TxnTaxDetail: { TxnTaxCodeRef: { value: string } } } }>)[0];
  assert.equal(byTxn.countyRateUnresolved, false);
  assert.equal(byTxnRow.status, 'create', byTxnRow.reason || '');
  assert.equal(byTxnRow.tax.county, 'Riverside');
  assert.equal(byTxnRow.tax.expectedCountyRateId, '25');
  assert.equal(byTxnRow.body.TxnTaxDetail.TxnTaxCodeRef.value, '23');
});

const testStreet = { line1: '123 Test St', line2: null, city: 'Testville', province: 'CA', postalCode: '00000', country: 'US' };

test('county map uses existing codes for the new cities and refuses an unknown tax code', async () => {
  assert.equal(taxCodeIdForCity('Thousand Palms'), '23');
  assert.equal(taxCodeIdForCity('Homeland'), '23');
  assert.equal(countyNameForCity('Thousand Palms'), 'Riverside');
  assert.equal(countyNameForCity('Homeland'), 'Riverside');
  for (const city of ['Upland', 'Highland', 'Twentynine Palms']) {
    assert.equal(countyNameForCity(city), 'San Bernardino', city);
    assert.equal(taxCodeIdForCity(city), '31', city);
  }
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6101',
    city: 'Testville',
    address: testStreet,
    clientName: 'Test Client',
  };
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['6101'], taxCodeByCity: { Testville: '999' } },
    {
      qboQuery: async (sql: string) => {
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('DisplayName')) return { QueryResponse: { Customer: [{ Id: '15' }] } };
        if (sql.includes("Id = '999'")) return { QueryResponse: {} };
        if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23', Name: '1MS' }] } };
        if (sql.includes('MISC')) return { QueryResponse: { Item: [{ Id: '5', Name: 'MISC' }] } };
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const row = (result.invoices as Array<{ status: string; reason: string | null }>)[0];
  assert.equal(row.status, 'blocked');
  assert.match(row.reason || '', /Refusing to create a tax code/);
  assert.match(row.reason || '', /999/);
});

test('a taxed negative warranty line is TAX, and a discount is chosen per invoice', () => {
  const warranty = buildJobberSyncedInvoice(
    {
      ...invoice,
      invoiceNumber: '6030',
      city: 'Testville',
      address: testStreet,
      lines: [
        { name: '1MS', description: 'Service', quantity: 1, unitPrice: 2500, taxable: true },
        { name: 'Warranty', description: 'warranty credit', quantity: 1, unitPrice: -2314, taxable: true },
      ],
      taxAmount: 2.71,
      total: 188.71,
    },
    '15',
    { '1MS': '23', Warranty: '5' },
    '23'
  );
  const warrantyLines = (warranty.body?.Line || []) as Array<{ Amount: number; SalesItemLineDetail: { TaxCodeRef: { value: string } } }>;
  assert.equal(warrantyLines[1].Amount, -2314);
  assert.equal(warrantyLines[1].SalesItemLineDetail.TaxCodeRef.value, 'TAX');

  // Same credit with the 7.75% rate: taxable base is $186 and Jobber tax is $14.42. NON would be $193.75.
  const ratedWarranty = buildJobberSyncedInvoice(
    {
      ...invoice,
      invoiceNumber: '6030',
      city: 'Testville',
      address: testStreet,
      lines: [
        { name: '1MS', description: 'Service', quantity: 1, unitPrice: 2500, taxable: true },
        { name: 'Warranty', description: 'warranty credit', quantity: 1, unitPrice: -2314, taxable: true },
      ],
      taxAmount: 14.42,
      total: 200.42,
    },
    '15',
    { '1MS': '23', Warranty: '5' },
    '23',
    { taxRate: 0.0775 }
  );
  const ratedLines = (ratedWarranty.body?.Line || []) as Array<{ SalesItemLineDetail: { TaxCodeRef: { value: string } } }>;
  assert.equal(ratedWarranty.negativeLineTax?.taxCode, 'TAX');
  assert.equal(ratedLines[1].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
  const forcedWarranty = buildJobberSyncedInvoice(
    {
      ...invoice,
      invoiceNumber: '6030',
      city: 'Testville',
      address: testStreet,
      lines: [
        { name: '1MS', description: 'Service', quantity: 1, unitPrice: 2500, taxable: true },
        { name: 'Warranty', description: 'warranty credit', quantity: 1, unitPrice: -2314, taxable: true },
      ],
      taxAmount: 14.42,
      total: 200.42,
    },
    '15',
    { '1MS': '23', Warranty: '5' },
    '23',
    { taxRate: 0.0775, negativeLinesNonTaxable: true }
  );
  const forcedWarrantyLine = (forcedWarranty.body?.Line || []) as Array<{ SalesItemLineDetail: { TaxCodeRef: { value: string } } }>;
  assert.equal(forcedWarranty.negativeLineTax?.forced, true);
  assert.equal(forcedWarrantyLine[1].SalesItemLineDetail.TaxCodeRef.value, 'NON');

  // #6007: $6,356 taxable, $500 discount, 7.75%. NON would be $492.59. Jobber taxed $453.84, so the discount is TAX.
  const beforeTax = chooseDiscountTaxable({ taxableBase: 6356, discount: 500, jobberTax: 453.84, rate: 0.0775 });
  assert.equal('taxable' in beforeTax && beforeTax.taxable, true);
  assert.equal('taxIfNon' in beforeTax && beforeTax.taxIfNon, 492.59);
  assert.equal('taxIfTaxable' in beforeTax && beforeTax.taxIfTaxable, 453.84);
  const discount = buildJobberSyncedInvoice(
    {
      ...invoice,
      invoiceNumber: '6007',
      city: 'Testville',
      address: testStreet,
      lines: [{ name: '1MS', description: 'Service', quantity: 1, unitPrice: 6356, taxable: true }],
      discountAmount: 500,
      taxAmount: 453.84,
      total: 6313.07,
    },
    '15',
    { '1MS': '23', Discount: '526' },
    '23',
    { taxRate: 0.0775 }
  );
  const discountLine = ((discount.body?.Line || []) as Array<{ Description?: string; Amount: number; SalesItemLineDetail: { TaxCodeRef: { value: string } } }>).find((line) => line.Description === 'Jobber discount');
  assert.equal(discountLine?.Amount, -500);
  assert.equal(discountLine?.SalesItemLineDetail.TaxCodeRef.value, 'TAX');

  // #6072: $21,742.52 with a $1,000 discount. Jobber taxed $1,685.05. A taxable discount would be $1,607.55.
  const afterTax = chooseDiscountTaxable({ taxableBase: 21742.52, discount: 1000, jobberTax: 1685.05, rate: 0.0775 });
  assert.equal('taxable' in afterTax && afterTax.taxable, false);
  assert.equal('taxIfNon' in afterTax && afterTax.taxIfNon, 1685.05);
  assert.equal('taxIfTaxable' in afterTax && afterTax.taxIfTaxable, 1607.55);
  const kept = buildJobberSyncedInvoice(
    {
      ...invoice,
      invoiceNumber: '6072',
      city: 'Testville',
      address: testStreet,
      lines: [{ name: '1MS', description: 'Service', quantity: 1, unitPrice: 21742.52, taxable: true }],
      discountAmount: 1000,
      taxAmount: 1685.05,
      total: 21742.52,
    },
    '15',
    { '1MS': '23', Discount: '526' },
    '23',
    { taxRate: 7.75 }
  );
  const keptLine = ((kept.body?.Line || []) as Array<{ Description?: string; Amount: number; SalesItemLineDetail: { TaxCodeRef: { value: string } } }>).find((line) => line.Description === 'Jobber discount');
  assert.equal(kept.error, undefined);
  assert.equal(keptLine?.SalesItemLineDetail.TaxCodeRef.value, 'NON');
  assert.equal(keptLine?.Amount, -1000);
  const taxableBase = 21742.52;
  assert.equal(Math.round(taxableBase * 0.0775 * 100) / 100, 1685.05);

  const neither = buildJobberSyncedInvoice(
    {
      ...invoice,
      invoiceNumber: '6073',
      city: 'Testville',
      address: testStreet,
      lines: [{ name: '1MS', description: 'Service', quantity: 1, unitPrice: 1000, taxable: true }],
      discountAmount: 100,
      taxAmount: 50,
      total: 950,
    },
    '15',
    { '1MS': '23', Discount: '526' },
    '23',
    { taxRate: 0.0775 }
  );
  assert.equal(neither.body, null);
  assert.match(neither.error || '', /Neither a taxable nor a non-taxable discount/);

  const forced = buildJobberSyncedInvoice(
    {
      ...invoice,
      invoiceNumber: '6073',
      city: 'Testville',
      address: testStreet,
      lines: [{ name: '1MS', description: 'Service', quantity: 1, unitPrice: 1000, taxable: true }],
      discountAmount: 100,
      taxAmount: 50,
      total: 950,
    },
    '15',
    { '1MS': '23', Discount: '526' },
    '23',
    { discountTaxable: false }
  );
  const forcedLine = ((forced.body?.Line || []) as Array<{ SalesItemLineDetail: { TaxCodeRef: { value: string } } }>).at(-1);
  assert.equal(forcedLine?.SalesItemLineDetail.TaxCodeRef.value, 'NON');
});

test('absorbTaxShortfall adds a non-taxable line and the confirm check matches total, tax, and the shortfall', () => {
  const built = buildJobberSyncedInvoice(
    {
      ...invoice,
      invoiceNumber: '6108',
      city: 'Testville',
      address: testStreet,
      lines: [{ name: '1MS', description: 'Service', quantity: 1, unitPrice: 5860, taxable: true }],
      taxAmount: 453.84,
      total: 6313.84,
      discountAmount: 0,
    },
    '15',
    { '1MS': '23' },
    '23',
    { absorb: { expectedQboTax: 492.59, jobberTax: 453.84, expenseAccountId: '18', itemId: '9001' } }
  );
  const lines = (built.body?.Line || []) as Array<{ Description?: string; Amount: number; SalesItemLineDetail: { ItemRef: { value: string }; TaxCodeRef: { value: string } } }>;
  const absorbed = lines.find((line) => line.Description === 'Sales tax absorbed by SCWS');
  assert.equal(absorbed?.Amount, -38.75);
  assert.equal(absorbed?.SalesItemLineDetail.TaxCodeRef.value, 'NON');
  assert.equal(absorbed?.SalesItemLineDetail.ItemRef.value, '9001');
  const ok = assessSavedTax({
    requestedTxnTaxCodeId: '23',
    city: 'Homeland',
    jobberTax: 453.84,
    absorb: { expectedQboTax: 492.59, jobberTax: 453.84, jobberTotal: 6313.84 },
    qbo: {
      TotalAmt: 6313.84,
      Line: [{ Description: 'Sales tax absorbed by SCWS', Amount: -38.75, DetailType: 'SalesItemLineDetail' }],
      TxnTaxDetail: { ...taxLines(['3', '9', '25'], [6, 0.75, 1], 492.59), TxnTaxCodeRef: { value: '23' } },
    },
  });
  assert.equal(ok.taxMismatch, false, ok.taxMismatchReasons.join(' '));
  const bad = assessSavedTax({
    requestedTxnTaxCodeId: '23',
    city: 'Homeland',
    jobberTax: 453.84,
    absorb: { expectedQboTax: 492.59, jobberTax: 453.84, jobberTotal: 6313.84 },
    qbo: {
      TotalAmt: 6352.59,
      Line: [],
      TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, TotalTax: 492.59, TaxLine: [] },
    },
  });
  assert.equal(bad.taxMismatch, true);
  assert.match(bad.taxMismatchReasons.join(' '), /Jobber total/);
  assert.match(bad.taxMismatchReasons.join(' '), /Absorbed line/);
});

test('6T pump Hoist matches the hoist item without regard to case', () => {
  assert.equal(explicitItemId('6T pump Hoist', { '6t pump hoist': '42' }), '42');
  assert.equal(fallbackItemId('6T pump Hoist'), '1519');
  assert.equal(fallbackItemId('6T PUMP HOIST'), '1519');
  assert.equal(fallbackItemId('Parts'), '391');
  assert.equal(fallbackItemId('LABOR'), '30');
  assert.equal(qboItemIdForLineName('6T pump Hoist'), '1519');
  assert.equal(qboItemIdForLineName('6T PUMP HOIST'), '1519');
  assert.equal(qboItemIdForLineName('6T pump Hoist', { '6t pump hoist': '42' }), '42');
  assert.equal(qboItemIdForLineName('Hoist cable 1/4"', { 'Hoist cable 1/4"': '4242' }), '4242');
  assert.equal(qboItemIdForLineName('pump parts'), '391');
  assert.equal(qboItemIdForLineName('Labor'), '30');
  const built = buildJobberSyncedInvoice(
    {
      ...invoice,
      invoiceNumber: '6102',
      city: 'Testville',
      address: testStreet,
      lines: [{ name: '6T pump Hoist', description: 'Hoist', quantity: 1, unitPrice: 1000, taxable: true }],
      taxAmount: 77.5,
      total: 1077.5,
    },
    '15',
    {},
    '23'
  );
  const line = (built.body?.Line as Array<{ SalesItemLineDetail: { ItemRef: { value: string } } }>)[0];
  assert.equal(line.SalesItemLineDetail.ItemRef.value, '1519');
  assert.equal(built.missingItems.length, 0);
});

const countyCodes = {
  QueryResponse: {
    TaxCode: [
      { Id: '3', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '3' } }, { TaxRateRef: { value: '4' } }, { TaxRateRef: { value: '5' } }] } },
      { Id: '23', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '3' } }, { TaxRateRef: { value: '9' } }, { TaxRateRef: { value: '25' } }] } },
      { Id: '31', SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: '3' } }, { TaxRateRef: { value: '7' } }, { TaxRateRef: { value: '26' } }] } },
    ],
  },
};

test('exact item names win over hoist, parts, and labor fallbacks', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6104',
    lines: [
      { name: 'Hoist cable 1/4"', description: 'cable', quantity: 1, unitPrice: 40, taxable: true },
      { name: '6T pump Hoist', description: 'hoist', quantity: 1, unitPrice: 1000, taxable: true },
      { name: 'Parts', description: 'parts', quantity: 1, unitPrice: 20, taxable: true },
      { name: 'LABOR', description: 'labor', quantity: 1, unitPrice: 80, taxable: false },
    ],
    taxAmount: 10,
    total: 1150,
    paymentsTotal: 0,
  };
  const queried: string[] = [];
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['6104'] },
    {
      qboQuery: async (sql: string) => {
        queried.push(sql);
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('DisplayName')) return { QueryResponse: { Customer: [{ Id: '15' }] } };
        if (sql.includes('Hoist cable')) return { QueryResponse: { Item: [{ Id: '4242', Name: 'Hoist cable 1/4"' }] } };
        if (sql.includes('6T pump Hoist') || sql.includes('Parts') || sql.includes('LABOR')) return { QueryResponse: {} };
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const row = (result.invoices as Array<{
    status: string;
    reason: string | null;
    body: { Line: Array<{ SalesItemLineDetail: { ItemRef: { value: string } } }> };
    lines: Array<{ name: string; itemId: string | null; fallbackItemUsed: boolean }>;
  }>)[0];
  assert.equal(row.status, 'create', row.reason || '');
  const ids = row.body.Line.map((line) => line.SalesItemLineDetail.ItemRef.value);
  assert.deepEqual(ids, ['4242', '1519', '391', '30']);
  const previewLines = row.lines;
  assert.deepEqual(previewLines.map((line) => [line.name, line.itemId, line.fallbackItemUsed]), [
    ['Hoist cable 1/4"', '4242', false],
    ['6T pump Hoist', '1519', true],
    ['Parts', '391', true],
    ['LABOR', '30', true],
  ]);
  assert.equal(queried.some((sql) => sql.includes('Hoist cable')), true);
  const hoistItemReads = queried.filter((sql) => sql.includes("Id = '1519'"));
  assert.deepEqual(hoistItemReads, ["select * from Item where Id = '1519'"]);
});

test('an explicit item map is used before the exact-name lookup and the fallback', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6105',
    lines: [{ name: 'Hoist cable 1/4"', description: 'cable', quantity: 1, unitPrice: 40, taxable: true }],
    taxAmount: 3,
    total: 43,
    paymentsTotal: 0,
  };
  const queried: string[] = [];
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['6105'], itemIds: { 'hoist cable 1/4"': '77' } },
    {
      qboQuery: async (sql: string) => {
        queried.push(sql);
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('DisplayName')) return { QueryResponse: { Customer: [{ Id: '15' }] } };
        if (sql.includes('Hoist cable')) return { QueryResponse: { Item: [{ Id: '4242', Name: 'Hoist cable 1/4"' }] } };
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const row = (result.invoices as Array<{ status: string; reason: string | null; body: { Line: Array<{ SalesItemLineDetail: { ItemRef: { value: string } } }> } }>)[0];
  assert.equal(row.status, 'create', row.reason || '');
  assert.equal(row.body.Line[0].SalesItemLineDetail.ItemRef.value, '77');
  assert.equal(queried.some((sql) => sql.includes('Hoist cable')), false);
});

test('absorbTaxShortfall combined with taxOverride is refused', async () => {
  await assert.rejects(
    () => runJobberInvoiceImport(
      {
        invoiceNumbers: ['6106'],
        taxOverride: true,
        absorbTaxShortfall: { expectedQboTax: 80, jobberTax: 70, expenseAccountId: '18', itemId: '9001' },
      },
      {
        loadJobberInvoices: async () => { throw new Error('should not load'); },
        qboQuery: async () => { throw new Error('should not query'); },
      }
    ),
    /cannot be combined with taxOverride/
  );
});

test('absorb item 526 discount is refused because it posts to Sales', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6106',
    lines: [{ name: '1MS', description: 'Service', quantity: 1, unitPrice: 1000, taxable: true }],
    taxAmount: 77.5,
    total: 1077.5,
    paymentsTotal: 0,
  };
  const absorb = { expectedQboTax: 80, jobberTax: 77.5, expenseAccountId: '18', itemId: '526' };
  await assert.rejects(
    () => runJobberInvoiceImport(
      { invoiceNumbers: ['6106'], absorbTaxShortfall: absorb },
      {
        qboQuery: async (sql: string) => {
          if (sql.includes('SalesTaxRateList')) return countyCodes;
          if (sql.includes("Id = '526'")) {
            return { QueryResponse: { Item: [{ Id: '526', Name: 'discount', Active: true, Taxable: false, IncomeAccountRef: { value: '35', name: 'Sales' } }] } };
          }
          return { QueryResponse: {} };
        },
        loadJobberInvoices: async () => [job],
      }
    ),
    /income account 35, not 18/
  );

  const ok = await runJobberInvoiceImport(
    { invoiceNumbers: ['6106'], absorbTaxShortfall: { ...absorb, itemId: '9001' } },
    {
      qboQuery: async (sql: string) => {
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('DisplayName')) return { QueryResponse: { Customer: [{ Id: '15' }] } };
        if (sql.includes('1MS')) return { QueryResponse: { Item: [{ Id: '23', Name: '1MS' }] } };
        if (sql.includes("Id = '9001'")) {
          return { QueryResponse: { Item: [{ Id: '9001', Name: 'Taxes', Active: true, Taxable: false, IncomeAccountRef: { value: '18', name: 'Taxes' } }] } };
        }
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const row = (ok.invoices as Array<{ status: string; reason: string | null; body: { Line: Array<{ Description?: string; Amount: number; SalesItemLineDetail: { ItemRef: { value: string }; TaxCodeRef: { value: string } } }> } }>)[0];
  assert.equal(row.status, 'create', row.reason || '');
  const absorbed = row.body.Line.find((line) => line.Description === 'Sales tax absorbed by SCWS');
  assert.equal(absorbed?.Amount, -2.5);
  assert.equal(absorbed?.SalesItemLineDetail.ItemRef.value, '9001');
  assert.equal(absorbed?.SalesItemLineDetail.TaxCodeRef.value, 'NON');
});

test('an absorb item with income account 25 and expense account 18 is refused', async () => {
  const problem = await absorbItemProblem('9002', async () => ({
    QueryResponse: {
      Item: [{
        Id: '9002',
        Name: 'Taxes',
        Active: true,
        Taxable: false,
        IncomeAccountRef: { value: '25', name: 'Sales' },
        ExpenseAccountRef: { value: '18', name: 'Taxes' },
      }],
    },
  }));
  assert.match(problem || '', /income account 25, not 18/);
  assert.match(problem || '', /Expense account 18/);
  const accepted = await absorbItemProblem('9001', async () => ({
    QueryResponse: {
      Item: [{ Id: '9001', Name: 'Taxes', Active: true, Taxable: false, IncomeAccountRef: { value: '18', name: 'Taxes' } }],
    },
  }));
  assert.equal(accepted, null);
});

test('a small discount flags both tax treatments and a tie stays non-taxable', () => {
  const boundary = chooseDiscountTaxable({ taxableBase: 100, discount: 0.26, jobberTax: 7.74, rate: 0.0775 });
  assert.equal('bothMatch' in boundary && boundary.bothMatch, true);
  assert.equal('taxable' in boundary && boundary.taxable, false);
  assert.equal('taxIfNon' in boundary && boundary.taxIfNon, 7.75);
  assert.equal('taxIfTaxable' in boundary && boundary.taxIfTaxable, 7.73);

  const closerTaxable = chooseDiscountTaxable({ taxableBase: 1000, discount: 1, jobberTax: 9.992, rate: 0.01 });
  assert.equal('bothMatch' in closerTaxable && closerTaxable.bothMatch, true);
  assert.equal('taxable' in closerTaxable && closerTaxable.taxable, true);

  const tie = chooseDiscountTaxable({ taxableBase: 1000, discount: 1, jobberTax: 9.995, rate: 0.01 });
  assert.equal('bothMatch' in tie && tie.bothMatch, true);
  assert.equal('taxable' in tie && tie.taxable, false);

  const built = buildJobberSyncedInvoice(
    {
      ...invoice,
      invoiceNumber: '6074',
      city: 'Testville',
      address: testStreet,
      lines: [{ name: '1MS', description: 'Service', quantity: 1, unitPrice: 100, taxable: true }],
      discountAmount: 0.26,
      taxAmount: 7.74,
      total: 107.48,
    },
    '15',
    { '1MS': '23', Discount: '526' },
    '23',
    { taxRate: 0.0775 }
  );
  assert.equal(built.discountTax?.bothMatch, true);
  assert.equal(built.discountTax?.taxable, false);
  assert.equal(built.discountTax?.taxCode, 'NON');
  assert.equal(built.discountTax?.taxIfNon, 7.75);
  assert.equal(built.discountTax?.taxIfTaxable, 7.73);
  const line = ((built.body?.Line || []) as Array<{ SalesItemLineDetail: { TaxCodeRef: { value: string } } }>).at(-1);
  assert.equal(line?.SalesItemLineDetail.TaxCodeRef.value, 'NON');
});

test('discountTaxable and taxRate are refused on a multi-invoice run', async () => {
  const deps = {
    loadJobberInvoices: async () => { throw new Error('should not load'); },
    qboQuery: async () => { throw new Error('should not query'); },
  };
  await assert.rejects(
    () => runJobberInvoiceImport({ invoiceNumbers: ['6072', '6007'], taxRate: 0.0775 }, deps),
    /apply to one invoice/
  );
  await assert.rejects(
    () => runJobberInvoiceImport({ invoiceNumbers: ['6072', '6007'], discountTaxable: true }, deps),
    /apply to one invoice/
  );
  await assert.rejects(
    () => runJobberInvoiceImport({ invoiceNumbers: ['6072', '6007'], negativeLinesNonTaxable: true }, deps),
    /apply to one invoice/
  );
});

test('preview shows the discount choice and fallback lines', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6072',
    city: 'Ramona',
    address: { line1: '123 Test St', line2: null, city: 'Ramona', province: 'CA', postalCode: '92065', country: 'US' },
    lines: [
      { name: 'Labor and materials to date', description: 'labor', quantity: 1, unitPrice: 21742.52, taxable: true },
      { name: 'Labor & parts', description: 'parts', quantity: 1, unitPrice: 0, taxable: false },
      { name: 'Pump labor (hoist)', description: 'hoist', quantity: 1, unitPrice: 0, taxable: false },
    ],
    discountAmount: 1000,
    taxAmount: 1685.05,
    total: 21742.52,
    paymentsTotal: 0,
  };
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['6072'], taxRate: 0.0775, discountItemId: '526' },
    {
      qboQuery: async (sql: string) => {
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('DisplayName')) return { QueryResponse: { Customer: [{ Id: '15' }] } };
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const row = (result.invoices as Array<{
    status: string;
    reason: string | null;
    discountTax: { taxable: boolean; taxCode: string; taxIfNon: number; taxIfTaxable: number; bothMatch: boolean } | null;
    lines: Array<{ name: string; itemId: string | null; fallbackItemUsed: boolean }>;
    body: { Line: Array<{ Description?: string; SalesItemLineDetail: { TaxCodeRef: { value: string }; ItemRef: { value: string } } }> };
  }>)[0];
  assert.equal(row.status, 'create', row.reason || '');
  assert.equal(row.discountTax?.taxable, false);
  assert.equal(row.discountTax?.taxCode, 'NON');
  assert.equal(row.discountTax?.taxIfNon, 1685.05);
  assert.equal(row.discountTax?.taxIfTaxable, 1607.55);
  assert.equal(row.discountTax?.bothMatch, false);
  assert.deepEqual(row.lines.map((line) => [line.name, line.itemId, line.fallbackItemUsed]), [
    ['Labor and materials to date', '30', true],
    ['Labor & parts', '391', true],
    ['Pump labor (hoist)', '1519', true],
  ]);
  const discount = row.body.Line.find((line) => line.Description === 'Jobber discount');
  assert.equal(discount?.SalesItemLineDetail.TaxCodeRef.value, 'NON');
});

test('invoice 5898 sends the taxable -$50 discount line as non-taxable and tax 0', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '5898',
    lines: [
      { name: '1MS', description: 'service', quantity: 1, unitPrice: 200, taxable: false },
      { name: 'DISCOUNT', description: 'DISCOUNT', quantity: 1, unitPrice: -50, taxable: true },
    ],
    discountAmount: 0,
    taxAmount: 0,
    total: 150,
    paymentsTotal: 0,
  };
  const built = buildJobberSyncedInvoice(job, '15', { '1MS': '23', DISCOUNT: '5' }, '3', { taxRate: 0.0775 });
  const builtLines = (built.body?.Line || []) as Array<{ Amount: number; SalesItemLineDetail: { TaxCodeRef: { value: string } } }>;
  assert.equal(builtLines[1].Amount, -50);
  assert.equal(builtLines[1].SalesItemLineDetail.TaxCodeRef.value, 'NON');
  assert.equal(built.negativeLineTax?.taxCode, 'NON');
  assert.equal(built.negativeLineTax?.forced, false);
  assert.equal(built.negativeTaxableLines, 1);

  const taxableCategory = 'EUC-99990202-V1-00020000';
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return countyCodes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (/Item where Id = '23'/.test(sql)) {
      return { QueryResponse: { Item: [{ Id: '23', Name: '1MS', Taxable: true, TaxClassificationRef: { value: taxableCategory, name: 'Taxable service' } }] } };
    }
    if (/Item where Id = '5'/.test(sql)) {
      return { QueryResponse: { Item: [{ Id: '5', Name: 'MISC', Taxable: true, TaxClassificationRef: { value: taxableCategory, name: 'Taxable service' } }] } };
    }
    return { QueryResponse: {} };
  };
  const preview = await runJobberInvoiceImport(
    { invoiceNumbers: ['5898'], taxRate: 0.0775, customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23', DISCOUNT: '5' } },
    { qboQuery, loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('preview posted'); } }
  );
  const row = (preview.invoices as Array<{
    status: string;
    reason: string | null;
    expectedTax: number | null;
    expectedTaxableAmount: number;
    negativeLineTax: { taxCode: string } | null;
    lines: Array<{ name: string; itemTaxCategory: string | null; expectedTaxableAmount: number }>;
    body: { Line: Array<{ Amount: number; SalesItemLineDetail: { TaxCodeRef: { value: string } } }> };
  }>)[0];
  assert.equal(row.status, 'create', row.reason || '');
  assert.equal(row.negativeLineTax?.taxCode, 'NON');
  assert.equal(row.expectedTaxableAmount, 0);
  assert.equal(row.expectedTax, 0);
  assert.deepEqual(row.lines.map((line) => [line.name, line.itemTaxCategory, line.expectedTaxableAmount]), [
    ['1MS', taxableCategory, 0],
    ['DISCOUNT', taxableCategory, 0],
  ]);
  assert.equal(row.body.Line[1].SalesItemLineDetail.TaxCodeRef.value, 'NON');

  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  let posted: Record<string, unknown> | null = null;
  const confirm = await runJobberInvoiceImport(
    { invoiceNumbers: ['5898'], taxRate: 0.0775, customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23', DISCOUNT: '5' }, confirm: true, batchId: 'tax-5898', payments: 'none' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      qboQuery,
      loadJobberInvoices: async () => [job],
      fetchImpl: async (_url, init) => {
        posted = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ Invoice: { Id: '1', SyncToken: '0', DocNumber: '5898', TxnTaxDetail: taxDetail(0, '4') } }), { status: 200 });
      },
    }
  );
  assert.equal(confirm.wrote, true);
  const sent = (posted as { Line?: Array<{ Amount: number; SalesItemLineDetail: { TaxCodeRef: { value: string } } }> } | null)?.Line || [];
  assert.equal(sent[1].Amount, -50);
  assert.equal(sent[1].SalesItemLineDetail.TaxCodeRef.value, 'NON');
});

test('an exempt tax category on a TAX line is refused before any write', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6038',
    lines: [
      { name: '1MS', description: 'service', quantity: 1, unitPrice: 2500, taxable: true },
      { name: 'Equipment', description: 'pump', quantity: 1, unitPrice: 40000, taxable: true },
    ],
    taxAmount: 3293.75,
    total: 45793.75,
    paymentsTotal: 0,
  };
  const exempt = 'EUC-99990101-V1-00020000';
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return countyCodes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (/Item where Id = '844'/.test(sql)) {
      return { QueryResponse: { Item: [{ Id: '844', Name: 'Equipment', Taxable: true, TaxClassificationRef: { value: exempt, name: 'Seller-exempt product' } }] } };
    }
    if (/Item where Id = '23'/.test(sql)) {
      return { QueryResponse: { Item: [{ Id: '23', Name: '1MS', Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000', name: 'Taxable service' } }] } };
    }
    return { QueryResponse: {} };
  };
  const args = {
    invoiceNumbers: ['6038'],
    taxRate: 0.0775,
    customerIds: { 'Colleen Baker': '15' },
    itemIds: { '1MS': '23', Equipment: '844' },
  };
  let posts = 0;
  const preview = await runJobberInvoiceImport(args, {
    qboQuery,
    loadJobberInvoices: async () => [job],
    fetchImpl: async () => { posts += 1; throw new Error('preview posted'); },
  });
  const row = (preview.invoices as Array<{
    status: string;
    reason: string | null;
    body: unknown;
    expectedTax: number | null;
    expectedTaxableAmount: number;
    lines: Array<{ name: string; itemTaxCategory: string | null; expectedTaxableAmount: number }>;
  }>)[0];
  assert.equal(posts, 0);
  assert.equal(row.status, 'blocked');
  assert.equal(row.body, null);
  assert.match(row.reason || '', /EUC-99990101/);
  assert.match(row.reason || '', /3293\.75/);
  assert.equal(row.expectedTaxableAmount, 2500);
  assert.equal(row.expectedTax, 193.75);
  assert.deepEqual(row.lines.map((line) => [line.name, line.itemTaxCategory, line.expectedTaxableAmount]), [
    ['1MS', 'EUC-99990202-V1-00020000', 2500],
    ['Equipment', exempt, 0],
  ]);

  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  const confirm = await runJobberInvoiceImport(
    { ...args, confirm: true, batchId: 'tax-6038', payments: 'none' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      qboQuery,
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { posts += 1; return new Response('{}', { status: 500 }); },
    }
  );
  assert.equal(posts, 0);
  assert.equal(confirm.wrote, false);
  assert.equal(confirm.ok, false);
  assert.equal((confirm.invoices as Array<{ status: string }>)[0].status, 'blocked');
});

test('a Taxable false item on a TAX line warns and stays in the taxable base', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6039',
    lines: [{ name: 'Equipment', description: 'pump', quantity: 1, unitPrice: 1000, taxable: true }],
    taxAmount: 77.5,
    total: 1077.5,
    paymentsTotal: 0,
  };
  let posts = 0;
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['6039'], taxRate: 0.0775, customerIds: { 'Colleen Baker': '15' }, itemIds: { Equipment: '844' } },
    {
      qboQuery: async (sql: string) => {
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (/Item where Id = '844'/.test(sql)) {
          return { QueryResponse: { Item: [{ Id: '844', Name: 'Equipment', Taxable: false, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000', name: 'Service' } }] } };
        }
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { posts += 1; throw new Error('preview posted'); },
    }
  );
  const row = (result.invoices as Array<{ status: string; reason: string | null; nonTaxableItemWarning: string | null; expectedTax: number | null; expectedTaxableAmount: number; body: unknown; lines: Array<{ itemTaxCategory: string | null; expectedTaxableAmount: number }> }>)[0];
  assert.equal(posts, 0);
  assert.equal(row.status, 'create', row.reason || '');
  assert.equal(row.reason, null);
  assert.match(row.nonTaxableItemWarning || '', /844/);
  assert.match(row.nonTaxableItemWarning || '', /Taxable false/);
  assert.equal(row.expectedTaxableAmount, 1000);
  assert.equal(row.expectedTax, 77.5);
  assert.equal(row.lines[0].itemTaxCategory, 'EUC-99990202-V1-00020000');
  assert.equal(row.lines[0].expectedTaxableAmount, 1000);
});

test('forceNonTaxableLineIds sends stale taxable lines as NON and refuses a tax that still differs', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '5899',
    lines: [
      { id: 'li-svc', name: '1MS', description: 'service', quantity: 1, unitPrice: 200, taxable: true },
      { id: 'li-part', name: 'MISC', description: 'part', quantity: 1, unitPrice: 50, taxable: true },
    ],
    taxAmount: 0,
    total: 250,
    paymentsTotal: 0,
  };
  const args = { invoiceNumbers: ['5899'], taxRate: 0.0775, customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23', MISC: '5' } };
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return countyCodes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (/Item where Id/.test(sql)) {
      const id = sql.match(/Id = '(\d+)'/)?.[1] || '0';
      return { QueryResponse: { Item: [{ Id: id, Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000' } }] } };
    }
    return { QueryResponse: {} };
  };
  const open = await runJobberInvoiceImport(args, { qboQuery, loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('posted'); } });
  const openRow = (open.invoices as Array<{ status: string; reason: string | null }>)[0];
  assert.equal(openRow.status, 'blocked');
  assert.match(openRow.reason || '', /19\.38/);
  const forced = await runJobberInvoiceImport(
    { ...args, forceNonTaxableLineIds: ['li-svc', '1'] },
    { qboQuery, loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('posted'); } }
  );
  const row = (forced.invoices as Array<{ status: string; reason: string | null; expectedTax: number | null; body: { Line: Array<{ SalesItemLineDetail: { TaxCodeRef: { value: string } } }> } }>)[0];
  assert.equal(row.status, 'create', row.reason || '');
  assert.equal(row.expectedTax, 0);
  assert.deepEqual(row.body.Line.map((line) => line.SalesItemLineDetail.TaxCodeRef.value), ['NON', 'NON']);
  const partial = await runJobberInvoiceImport(
    { ...args, forceNonTaxableLineIds: ['li-part'] },
    { qboQuery, loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('posted'); } }
  );
  const partialRow = (partial.invoices as Array<{ status: string; reason: string | null }>)[0];
  assert.equal(partialRow.status, 'blocked');
  assert.match(partialRow.reason || '', /15\.5/);
  await assert.rejects(
    () => runJobberInvoiceImport({ ...args, invoiceNumbers: ['5899', '5900'], forceNonTaxableLineIds: ['0'] }, { loadJobberInvoices: async () => { throw new Error('should not load'); }, qboQuery: async () => { throw new Error('should not query'); } }),
    /apply to one invoice/
  );
});

test('invoice 6110 taxes Mobilization item 436 without allowTaxOnNonTaxableItems, and an exempt category still blocks', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6110',
    lines: [
      { name: 'Mobilization', description: 'Mobilization', quantity: 1, unitPrice: 2500, taxable: true },
      { name: 'Drilling', description: 'drilling', quantity: 1, unitPrice: 10000, taxable: false },
    ],
    taxAmount: 193.75,
    total: 12693.75,
    paymentsTotal: 0,
  };
  const reason = 'Jobber 6110 collected mobilization tax and it will be remitted.';
  const item = (taxable: boolean, category: string) => ({ Id: '436', Name: 'Mobilization', Taxable: taxable, TaxClassificationRef: { value: category, name: 'Service' } });
  const qboQuery = (category: string) => async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return countyCodes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (/Item where Id = '436'/.test(sql)) return { QueryResponse: { Item: [item(false, category)] } };
    if (/Item where Id = '30'/.test(sql)) return { QueryResponse: { Item: [{ Id: '30', Name: 'Drilling', Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000', name: 'Service' } }] } };
    return { QueryResponse: {} };
  };
  const baseArgs = { invoiceNumbers: ['6110'], taxRate: 0.0775, customerIds: { 'Colleen Baker': '15' }, itemIds: { Mobilization: '436', Drilling: '30' } };
  let posts = 0;
  const warned = await runJobberInvoiceImport(baseArgs, {
    qboQuery: qboQuery('EUC-99990202-V1-00020000'),
    loadJobberInvoices: async () => [job],
    fetchImpl: async () => { posts += 1; throw new Error('posted'); },
  });
  const warnedRow = (warned.invoices as Array<{ status: string; reason: string | null; nonTaxableItemWarning: string | null; expectedTax: number | null; body: { Line: Array<{ SalesItemLineDetail: { TaxCodeRef: { value: string } } }> } }>)[0];
  assert.equal(posts, 0);
  assert.equal(warnedRow.status, 'create', warnedRow.reason || '');
  assert.equal(warnedRow.expectedTax, 193.75);
  assert.match(warnedRow.nonTaxableItemWarning || '', /436/);
  assert.equal(warnedRow.body.Line[0].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
  const exempt = await runJobberInvoiceImport(
    { ...baseArgs, allowTaxOnNonTaxableItems: true, reason },
    { qboQuery: qboQuery('EUC-99990101-V1-00020000'), loadJobberInvoices: async () => [job], fetchImpl: async () => { posts += 1; throw new Error('posted'); } }
  );
  const exemptRow = (exempt.invoices as Array<{ status: string; reason: string | null }>)[0];
  assert.equal(exemptRow.status, 'blocked');
  assert.match(exemptRow.reason || '', /EUC-99990101/);
  const allowed = await runJobberInvoiceImport(
    { ...baseArgs, allowTaxOnNonTaxableItems: true, reason },
    { qboQuery: qboQuery('EUC-99990202-V1-00020000'), loadJobberInvoices: async () => [job], fetchImpl: async () => { posts += 1; throw new Error('posted'); } }
  );
  const row = (allowed.invoices as Array<{
    status: string;
    reason: string | null;
    expectedTax: number | null;
    allowTaxOnNonTaxableItems: { allowed: boolean; reason: string } | null;
    body: { Line: Array<{ SalesItemLineDetail: { ItemRef: { value: string }; TaxCodeRef: { value: string } } }> };
    lines: Array<{ name: string; expectedTaxableAmount: number }>;
  }>)[0];
  assert.equal(posts, 0);
  assert.equal(row.status, 'create', row.reason || '');
  assert.equal(row.expectedTax, 193.75);
  assert.equal(row.allowTaxOnNonTaxableItems?.reason, reason);
  assert.equal(row.body.Line[0].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
  assert.equal(row.body.Line[0].SalesItemLineDetail.ItemRef.value, '436');
  assert.equal(row.body.Line[1].SalesItemLineDetail.TaxCodeRef.value, 'NON');
  assert.equal(row.lines[0].expectedTaxableAmount, 2500);
  assert.equal(row.lines[1].expectedTaxableAmount, 0);
  await assert.rejects(
    () => runJobberInvoiceImport({ ...baseArgs, allowTaxOnNonTaxableItems: true }, { loadJobberInvoices: async () => { throw new Error('should not load'); }, qboQuery: async () => ({}) }),
    /requires a reason/
  );

  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  const audits: Array<{ status: string; reason: string | null; payload: any }> = [];
  const confirm = await runJobberInvoiceImport(
    { ...baseArgs, confirm: true, batchId: 'tax-6110', payments: 'none' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async (entry) => { audits.push({ status: entry.status, reason: entry.reason, payload: entry.payload }); },
      qboQuery: qboQuery('EUC-99990202-V1-00020000'),
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => new Response(JSON.stringify({
        Invoice: { Id: '9', SyncToken: '0', DocNumber: '6110', TxnTaxDetail: taxDetail(193.75, '4') },
      }), { status: 200 }),
    }
  );
  assert.equal(confirm.wrote, true, JSON.stringify(confirm.invoices));
  const pending = audits.find((entry) => entry.status === 'pending');
  assert.equal(pending?.payload?.changes?.allowTaxOnNonTaxableItems, undefined);
});

test('confirm refuses a computed tax mismatch before creating the invoice', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6201',
    lines: [{ name: '1MS', description: 'service', quantity: 1, unitPrice: 1000, taxable: true }],
    taxAmount: 50,
    total: 1050,
    paymentsTotal: 0,
  };
  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  let posts = 0;
  const result = await runJobberInvoiceImport(
    {
      invoiceNumbers: ['6201'],
      taxRate: 0.0775,
      confirm: true,
      batchId: 'tax-before-create',
      payments: 'none',
      customerIds: { 'Colleen Baker': '15' },
      itemIds: { '1MS': '23' },
    },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      qboQuery: async (sql: string) => {
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (/Item where Id = '23'/.test(sql)) {
          return { QueryResponse: { Item: [{ Id: '23', Name: '1MS', Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000', name: 'Service' } }] } };
        }
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { posts += 1; throw new Error('invoice was created'); },
    }
  );
  const row = (result.invoices as Array<{ status: string; reason: string | null; body: unknown; expectedTax: number | null }>)[0];
  assert.equal(posts, 0);
  assert.equal(result.wrote, false);
  assert.equal(result.ok, false);
  assert.equal(row.status, 'blocked');
  assert.equal(row.body, null);
  assert.equal(row.expectedTax, 77.5);
  assert.match(row.reason || '', /77\.5/);
  assert.match(row.reason || '', /50/);
});

test('invoices 5973, 6014, and 6104 use a client property or billing address when no job is attached', async () => {
  const ramona = { line1: '420 Pile Street', line2: null, city: 'Ramona', province: 'CA', postalCode: '92065', country: 'US' };
  const hemet = { line1: '100 Main St', line2: null, city: 'Hemet', province: 'CA', postalCode: '92543', country: 'US' };
  const jobSite = { line1: '9 Job St', line2: null, city: 'Anza', province: 'CA', postalCode: '92539', country: 'US' };
  const propertyOnly = resolveInvoiceJobsite({ jobAddresses: [], clientProperties: [{ address: ramona }] });
  assert.equal(propertyOnly.source, 'client_property');
  assert.equal(propertyOnly.address?.city, 'Ramona');
  const billingOnly = resolveInvoiceJobsite({ jobAddresses: [], clientProperties: [], billingAddress: hemet });
  assert.equal(billingOnly.source, 'billing');
  assert.equal(billingOnly.address?.city, 'Hemet');
  const fromJob = resolveInvoiceJobsite({ jobAddresses: [jobSite], clientProperties: [{ address: ramona }], billingAddress: hemet });
  assert.equal(fromJob.source, 'job');
  assert.equal(fromJob.address?.city, 'Anza');

  const cases = [
    { number: '5973', address: ramona, addressSource: 'client_property' as const, city: 'Ramona', taxCode: '3' },
    { number: '6014', address: hemet, addressSource: 'billing' as const, city: 'Hemet', taxCode: '23' },
    { number: '6104', address: jobSite, addressSource: 'job' as const, city: 'Anza', taxCode: '23' },
  ];
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: cases.map((row) => row.number), customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23', MISC: '5' } },
    {
      qboQuery: async (sql: string) => {
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (/Item where Id/.test(sql)) {
          const id = sql.match(/Id = '(\d+)'/)?.[1] || '0';
          return { QueryResponse: { Item: [{ Id: id, Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000' } }] } };
        }
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => cases.map((row) => ({
        ...invoice,
        invoiceNumber: row.number,
        city: row.city,
        address: row.address,
        addressSource: row.addressSource,
        taxAmount: 2.95,
        paymentsTotal: 0,
      })),
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const rows = result.invoices as Array<{ invoiceNumber: string; status: string; reason: string | null; addressSource: string | null; body: { ShipAddr: { City: string }; TxnTaxDetail: { TxnTaxCodeRef: { value: string } } } }>;
  for (const expected of cases) {
    const row = rows.find((item) => item.invoiceNumber === expected.number);
    assert.equal(row?.status, 'create', row?.reason || expected.number);
    assert.equal(row?.addressSource, expected.addressSource);
    assert.equal(row?.body.ShipAddr.City, expected.city);
    assert.equal(row?.body.TxnTaxDetail.TxnTaxCodeRef.value, expected.taxCode);
  }
});

test('several client properties stay unresolved until a property id or an override reason is passed', async () => {
  const ramona = { line1: '420 Pile Street', line2: null, city: 'Ramona', province: 'CA', postalCode: '92065', country: 'US' };
  const hemet = { line1: '100 Main St', line2: null, city: 'Hemet', province: 'CA', postalCode: '92543', country: 'US' };
  const unresolved = resolveInvoiceJobsite({
    jobAddresses: [],
    clientProperties: [
      { id: 'p1', address: ramona, billing: false },
      { id: 'p2', address: hemet, billing: true },
    ],
  });
  assert.equal(unresolved.source, 'client_property_ambiguous');
  assert.equal(unresolved.address, null);
  assert.match(unresolved.warning || '', /420 Pile Street/);
  assert.match(unresolved.warning || '', /100 Main St/);
  assert.match(unresolved.conflict || '', /jobsitePropertyId/);
  const picked = resolveInvoiceJobsite({
    jobAddresses: [],
    clientProperties: [
      { id: 'p1', address: ramona, billing: false },
      { id: 'p2', address: hemet, billing: true },
    ],
    propertyId: 'p1',
  });
  assert.equal(picked.source, 'client_property');
  assert.equal(picked.address?.city, 'Ramona');
  assert.equal(picked.conflict, null);
  const overridden = resolveInvoiceJobsite({
    jobAddresses: [],
    clientProperties: [
      { id: 'p1', address: ramona, billing: false },
      { id: 'p2', address: hemet, billing: true },
    ],
    overrideReason: 'billing is the jobsite',
  });
  assert.equal(overridden.source, 'client_property_ambiguous');
  assert.equal(overridden.address?.city, 'Hemet');
  assert.match(overridden.warning || '', /billing is the jobsite/);

  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '5973',
    city: null,
    address: null,
    paymentsTotal: 0,
    jobsiteChoices: {
      jobAddresses: [],
      clientProperties: [
        { id: 'p1', address: ramona, billing: false },
        { id: 'p2', address: hemet, billing: true },
      ],
      billingAddress: null,
    },
  };
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return countyCodes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (/Item where Id/.test(sql)) {
      const id = sql.match(/Id = '(\d+)'/)?.[1] || '0';
      return { QueryResponse: { Item: [{ Id: id, Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000' } }] } };
    }
    return { QueryResponse: {} };
  };
  const blocked = await runJobberInvoiceImport(
    { invoiceNumbers: ['5973'], customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23', MISC: '5' } },
    { qboQuery, loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('preview posted'); } }
  );
  const blockedRow = (blocked.invoices as Array<{ status: string; reason: string | null; addressSource: string | null; addressWarning: string | null; body: unknown }>)[0];
  assert.equal(blockedRow.status, 'blocked');
  assert.equal(blockedRow.body, null);
  assert.equal(blockedRow.addressSource, 'client_property_ambiguous');
  assert.match(blockedRow.addressWarning || '', /p1/);
  assert.match(blockedRow.reason || '', /several properties/);

  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  let posts = 0;
  const confirm = await runJobberInvoiceImport(
    { invoiceNumbers: ['5973'], customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23', MISC: '5' }, confirm: true, batchId: 'addr-5973', payments: 'none' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      qboQuery,
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { posts += 1; throw new Error('invoice was created'); },
    }
  );
  assert.equal(posts, 0);
  assert.equal(confirm.wrote, false);
  assert.equal((confirm.invoices as Array<{ status: string }>)[0].status, 'blocked');

  const chosen = await runJobberInvoiceImport(
    { invoiceNumbers: ['5973'], customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23', MISC: '5' }, jobsitePropertyId: 'p1' },
    { qboQuery, loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('preview posted'); } }
  );
  const chosenRow = (chosen.invoices as Array<{ status: string; reason: string | null; addressSource: string | null; body: { ShipAddr: { City: string } } }>)[0];
  assert.equal(chosenRow.status, 'create', chosenRow.reason || '');
  assert.equal(chosenRow.addressSource, 'client_property');
  assert.equal(chosenRow.body.ShipAddr.City, 'Ramona');
});

test('the Jobber tax check includes a negative taxable line, and a negative total is refused', () => {
  const net = assessImportTax({
    invoiceLines: [
      { name: 'Service', amount: 200, itemId: '23', fallbackItemUsed: false },
      { name: 'Credit', amount: -50, itemId: '5', fallbackItemUsed: false },
    ],
    bodyLines: [
      { amount: 200, taxCode: 'TAX', itemId: '23' },
      { amount: -50, taxCode: 'TAX', itemId: '5' },
    ],
    items: new Map(),
    jobberTax: 15,
    rate: 0.1,
    taxOverride: false,
    absorbExpectedTax: null,
  });
  assert.equal(net.expectedTaxableAmount, 150);
  assert.equal(net.lines[1].expectedTaxableAmount, -50);
  assert.equal(net.expectedTax, 15);
  assert.equal(net.reason, null);

  const skipped = assessImportTax({
    invoiceLines: [
      { name: 'Service', amount: 200, itemId: '23', fallbackItemUsed: false },
      { name: 'Credit', amount: -50, itemId: '5', fallbackItemUsed: false },
    ],
    bodyLines: [
      { amount: 200, taxCode: 'TAX', itemId: '23' },
      { amount: -50, taxCode: 'TAX', itemId: '5' },
    ],
    items: new Map(),
    jobberTax: 20,
    rate: 0.1,
    taxOverride: false,
    absorbExpectedTax: null,
  });
  assert.equal(skipped.expectedTaxableAmount, 150);
  assert.match(skipped.reason || '', /15/);
  assert.match(skipped.reason || '', /20/);

  const negative = buildJobberSyncedInvoice({
    ...invoice,
    lines: [
      { name: '1MS', description: null, quantity: 1, unitPrice: 100, taxable: true },
      { name: 'MISC', description: null, quantity: 1, unitPrice: -300, taxable: true },
    ],
    taxAmount: 0,
    total: -200,
    paymentsTotal: 0,
  }, '15', { '1MS': '23', MISC: '5' }, '3', { taxRate: 0.0775 });
  assert.equal(negative.body, null);
  assert.match(negative.error || '', /negative/);

  const allowed = buildJobberSyncedInvoice({
    ...invoice,
    lines: [
      { name: '1MS', description: null, quantity: 1, unitPrice: 200, taxable: true },
      { name: 'MISC', description: 'credit', quantity: 1, unitPrice: -50, taxable: true },
    ],
    taxAmount: 15,
    total: 165,
    paymentsTotal: 0,
  }, '15', { '1MS': '23', MISC: '5' }, '3', { taxRate: 0.1 });
  assert.equal(allowed.error, undefined);
  const sent = (allowed.body?.Line || []) as Array<{ Amount: number; SalesItemLineDetail: { TaxCodeRef: { value: string } } }>;
  assert.equal(sent[1].Amount, -50);
  assert.equal(sent[1].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
});

test('a missing tax rate warns instead of skipping the pre-create check quietly', () => {
  const checked = assessImportTax({
    invoiceLines: [{ name: 'Service', amount: 200, itemId: '23', fallbackItemUsed: false }],
    bodyLines: [{ amount: 200, taxCode: 'TAX', itemId: '23' }],
    items: new Map(),
    jobberTax: 15.5,
    rate: null,
    taxOverride: false,
    absorbExpectedTax: null,
  });
  assert.equal(checked.expectedTax, null);
  assert.equal(checked.reason, null);
  assert.match(checked.taxRateWarning || '', /could not be read/);
  assert.match(checked.taxRateWarning || '', /200/);
  assert.match(checked.taxRateWarning || '', /15\.5/);
});

test('Service Call lines use item 1010000962 instead of QuickBooks item 3', async () => {
  assert.equal(qboItemIdForLineName('Service Call'), '1010000962');
  assert.equal(qboItemIdForLineName('service call'), '1010000962');
  assert.equal(qboItemIdForLineName('Service Call', { 'Service Call': '3' }), '3');
  assert.equal(qboItemIdForLineName('Service Call fee'), null);
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6203',
    lines: [{ name: 'Service Call', description: 'trip', quantity: 1, unitPrice: 95, taxable: false }],
    taxAmount: 0,
    total: 95,
    paymentsTotal: 0,
  };
  const queried: string[] = [];
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['6203'], customerIds: { 'Colleen Baker': '15' } },
    {
      qboQuery: async (sql: string) => {
        queried.push(sql);
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes('Service Call')) return { QueryResponse: { Item: [{ Id: '3', Name: 'Service Call', IncomeAccountRef: { value: '16' } }] } };
        if (/Item where Id = '1010000962'/.test(sql)) {
          return { QueryResponse: { Item: [{ Id: '1010000962', Name: 'Service Call', Taxable: false, IncomeAccountRef: { value: '35' } }] } };
        }
        if (/Account where Id = '35'/.test(sql)) {
          return { QueryResponse: { Account: [{ Id: '35', Name: 'Sales', AccountType: 'Income', Classification: 'Revenue' }] } };
        }
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const row = (result.invoices as Array<{ status: string; reason: string | null; body: { Line: Array<{ SalesItemLineDetail: { ItemRef: { value: string } } }> }; lines: Array<{ fallbackItemUsed: boolean }> }>)[0];
  assert.equal(row.status, 'create', row.reason || '');
  assert.equal(row.body.Line[0].SalesItemLineDetail.ItemRef.value, '1010000962');
  assert.equal(row.lines[0].fallbackItemUsed, true);
  assert.equal(queried.some((sql) => sql.includes("Name = 'Service Call'")), false);
  assert.equal(queried.some((sql) => /Item where Id = '3'/.test(sql)), false);
});

test('an expense income account is refused except absorb item 1715 on a negative line', async () => {
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return countyCodes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (/Item where Id = '3'/.test(sql)) {
      return { QueryResponse: { Item: [{ Id: '3', Name: 'Shop Supplies', IncomeAccountRef: { value: '16' } }] } };
    }
    if (/Item where Id = '23'/.test(sql)) {
      return { QueryResponse: { Item: [{ Id: '23', Name: '1MS', Taxable: true, IncomeAccountRef: { value: '35' } }] } };
    }
    if (/Item where Id = '1715'/.test(sql)) {
      return { QueryResponse: { Item: [{ Id: '1715', Name: 'Sales tax absorbed by SCWS', Taxable: false, IncomeAccountRef: { value: '16' } }] } };
    }
    if (/Account where Id = '16'/.test(sql)) {
      return { QueryResponse: { Account: [{ Id: '16', Name: 'Job Expenses', AccountType: 'Expense', Classification: 'Expense' }] } };
    }
    if (/Account where Id = '35'/.test(sql)) {
      return { QueryResponse: { Account: [{ Id: '35', Name: 'Sales', AccountType: 'Income', Classification: 'Revenue' }] } };
    }
    return { QueryResponse: {} };
  };
  const blocked = await runJobberInvoiceImport(
    { invoiceNumbers: ['6204'], customerIds: { 'Colleen Baker': '15' }, itemIds: { 'Shop Supplies': '3' } },
    {
      qboQuery,
      loadJobberInvoices: async () => [{
        ...invoice,
        invoiceNumber: '6204',
        lines: [{ name: 'Shop Supplies', description: null, quantity: 1, unitPrice: 40, taxable: false }],
        taxAmount: 0,
        total: 40,
        paymentsTotal: 0,
      }],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const blockedRow = (blocked.invoices as Array<{ status: string; reason: string | null; body: unknown }>)[0];
  assert.equal(blockedRow.status, 'blocked');
  assert.equal(blockedRow.body, null);
  assert.match(blockedRow.reason || '', /item 3/);
  assert.match(blockedRow.reason || '', /expense account 16/);
  assert.match(blockedRow.reason || '', /1715/);

  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  let posts = 0;
  const confirm = await runJobberInvoiceImport(
    { invoiceNumbers: ['6204'], customerIds: { 'Colleen Baker': '15' }, itemIds: { 'Shop Supplies': '3' }, confirm: true, batchId: 'expense-6204', payments: 'none' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      qboQuery,
      loadJobberInvoices: async () => [{
        ...invoice,
        invoiceNumber: '6204',
        lines: [{ name: 'Shop Supplies', description: null, quantity: 1, unitPrice: 40, taxable: false }],
        taxAmount: 0,
        total: 40,
        paymentsTotal: 0,
      }],
      fetchImpl: async () => { posts += 1; throw new Error('invoice was created'); },
    }
  );
  assert.equal(posts, 0);
  assert.equal(confirm.wrote, false);

  const allowed = await runJobberInvoiceImport(
    { invoiceNumbers: ['6205'], customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23', Absorb: '1715' } },
    {
      qboQuery,
      loadJobberInvoices: async () => [{
        ...invoice,
        invoiceNumber: '6205',
        lines: [
          { name: '1MS', description: 'service', quantity: 1, unitPrice: 200, taxable: false },
          { name: 'Absorb', description: 'credit', quantity: 1, unitPrice: -10, taxable: false },
        ],
        taxAmount: 0,
        total: 190,
        paymentsTotal: 0,
      }],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const allowedRow = (allowed.invoices as Array<{ status: string; reason: string | null; body: { Line: Array<{ Amount: number; SalesItemLineDetail: { ItemRef: { value: string } } }> } }>)[0];
  assert.equal(allowedRow.status, 'create', allowedRow.reason || '');
  assert.equal(allowedRow.body.Line[1].SalesItemLineDetail.ItemRef.value, '1715');
  assert.equal(allowedRow.body.Line[1].Amount, -10);

  const positive = await runJobberInvoiceImport(
    { invoiceNumbers: ['6206'], customerIds: { 'Colleen Baker': '15' }, itemIds: { Absorb: '1715' } },
    {
      qboQuery,
      loadJobberInvoices: async () => [{
        ...invoice,
        invoiceNumber: '6206',
        lines: [{ name: 'Absorb', description: null, quantity: 1, unitPrice: 10, taxable: false }],
        taxAmount: 0,
        total: 10,
        paymentsTotal: 0,
      }],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const positiveRow = (positive.invoices as Array<{ status: string; reason: string | null; body: unknown }>)[0];
  assert.equal(positiveRow.status, 'blocked');
  assert.equal(positiveRow.body, null);
  assert.match(positiveRow.reason || '', /1715/);
  assert.match(positiveRow.reason || '', /negative line/);
});

test('Taxable false lines from 39388, 39389, 39391, 39387, and 39385 stay in the taxable base', async () => {
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return countyCodes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (/Item where Id = '23'/.test(sql)) {
      return { QueryResponse: { Item: [{ Id: '23', Name: '1MS', Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000' } }] } };
    }
    if (/Item where Id = '(\d+)'/.test(sql)) {
      const id = sql.match(/Id = '(\d+)'/)?.[1] || '0';
      return { QueryResponse: { Item: [{ Id: id, Name: `Item ${id}`, Taxable: false, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000' } }] } };
    }
    return { QueryResponse: {} };
  };
  const discount = await runJobberInvoiceImport(
    { invoiceNumbers: ['39388'], taxRate: 0.0775, customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23', Discount: '526' } },
    {
      qboQuery,
      loadJobberInvoices: async () => [{
        ...invoice,
        invoiceNumber: '39388',
        lines: [{ name: '1MS', description: 'Service', quantity: 1, unitPrice: 6356, taxable: true }],
        discountAmount: 500,
        taxAmount: 453.84,
        total: 6309.84,
        paymentsTotal: 0,
      }],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const discountRow = (discount.invoices as Array<{ status: string; reason: string | null; nonTaxableItemWarning: string | null; expectedTax: number | null; expectedTaxableAmount: number; body: { Line: Array<{ Amount: number; Description?: string; SalesItemLineDetail: { ItemRef: { value: string }; TaxCodeRef: { value: string } } }> } }>)[0];
  assert.equal(discountRow.status, 'create', discountRow.reason || '');
  assert.match(discountRow.nonTaxableItemWarning || '', /526/);
  assert.equal(discountRow.expectedTaxableAmount, 5856);
  assert.equal(discountRow.expectedTax, 453.84);
  const discountLine = discountRow.body.Line.find((line) => line.Description === 'Jobber discount');
  assert.equal(discountLine?.Amount, -500);
  assert.equal(discountLine?.SalesItemLineDetail.ItemRef.value, '526');
  assert.equal(discountLine?.SalesItemLineDetail.TaxCodeRef.value, 'TAX');

  const cases = [
    { number: '39389', lines: [{ name: 'Pump', itemId: '15', amount: 100 }, { name: 'Motor', itemId: '21', amount: 40 }], tax: 10.85, ids: ['15', '21'] },
    { number: '39391', lines: [{ name: 'Trip', itemId: '9', amount: 80 }], tax: 6.2, ids: ['9'] },
    { number: '39387', lines: [{ name: 'Pump', itemId: '15', amount: 200 }], tax: 15.5, ids: ['15'] },
    { number: '39385', lines: [{ name: 'Labor line', itemId: '30', amount: 100 }], tax: 7.75, ids: ['30'] },
  ];
  for (const row of cases) {
    const itemIds = Object.fromEntries(row.lines.map((line) => [line.name, line.itemId]));
    const result = await runJobberInvoiceImport(
      { invoiceNumbers: [row.number], taxRate: 0.0775, customerIds: { 'Colleen Baker': '15' }, itemIds },
      {
        qboQuery,
        loadJobberInvoices: async () => [{
          ...invoice,
          invoiceNumber: row.number,
          lines: row.lines.map((line) => ({ name: line.name, description: null, quantity: 1, unitPrice: line.amount, taxable: true })),
          taxAmount: row.tax,
          total: Math.round((row.lines.reduce((sum, line) => sum + line.amount, 0) + row.tax) * 100) / 100,
          paymentsTotal: 0,
        }],
        fetchImpl: async () => { throw new Error('preview posted'); },
      }
    );
    const planned = (result.invoices as Array<{ status: string; reason: string | null; nonTaxableItemWarning: string | null; expectedTax: number | null; expectedTaxableAmount: number; lines: Array<{ expectedTaxableAmount: number }> }>)[0];
    assert.equal(planned.status, 'create', `${row.number} ${planned.reason || ''}`);
    assert.equal(planned.expectedTax, row.tax, row.number);
    assert.equal(planned.expectedTaxableAmount, row.lines.reduce((sum, line) => sum + line.amount, 0), row.number);
    for (const id of row.ids) assert.match(planned.nonTaxableItemWarning || '', new RegExp(id), row.number);
    assert.deepEqual(planned.lines.map((line) => line.expectedTaxableAmount), row.lines.map((line) => line.amount));
  }
});

test('confirm refuses an invoice whose tax rate could not be read', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '6207',
    lines: [{ name: '1MS', description: 'service', quantity: 1, unitPrice: 200, taxable: true }],
    taxAmount: 15.5,
    total: 215.5,
    paymentsTotal: 0,
  };
  const qboQuery = async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return countyCodes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (/Item where Id/.test(sql)) return { QueryResponse: { Item: [{ Id: '23', Name: '1MS', Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000' } }] } };
    return { QueryResponse: {} };
  };
  const preview = await runJobberInvoiceImport(
    { invoiceNumbers: ['6207'], customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23' } },
    { qboQuery, loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('preview posted'); } }
  );
  const previewRow = (preview.invoices as Array<{ status: string; taxRateWarning: string | null }>)[0];
  assert.equal(previewRow.status, 'create');
  assert.match(previewRow.taxRateWarning || '', /could not be read/);
  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  let posts = 0;
  const confirm = await runJobberInvoiceImport(
    { invoiceNumbers: ['6207'], customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23' }, confirm: true, batchId: 'rate-6207', payments: 'none' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
      qboQuery,
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => { posts += 1; throw new Error('invoice was created'); },
    }
  );
  assert.equal(posts, 0);
  assert.equal(confirm.wrote, false);
  const posted = (confirm.posted as Array<{ invoice: { wrote: boolean; error: string | null } }>)[0];
  assert.equal(posted.invoice.wrote, false);
  assert.match(posted.invoice.error || '', /could not be read/);
});

test('confirm writes the address warning and override reason on the audit row', async () => {
  const ramona = { line1: '420 Pile Street', line2: null, city: 'Ramona', province: 'CA', postalCode: '92065', country: 'US' };
  const hemet = { line1: '100 Main St', line2: null, city: 'Hemet', province: 'CA', postalCode: '92543', country: 'US' };
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '5974',
    lines: [{ name: '1MS', description: 'service', quantity: 1, unitPrice: 100, taxable: false }],
    taxAmount: 0,
    total: 100,
    paymentsTotal: 0,
    city: null,
    address: null,
    jobsiteChoices: {
      jobAddresses: [],
      clientProperties: [
        { id: 'p1', address: ramona, billing: false },
        { id: 'p2', address: hemet, billing: true },
      ],
    },
  };
  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_REALM_ID: '2222222222222222',
    QBO_PRODUCTION_REALM_ID: '9130349321543166',
  };
  const audits: Array<{ status: string; payload: { changes?: Record<string, unknown> } }> = [];
  const confirm = await runJobberInvoiceImport(
    { invoiceNumbers: ['5974'], customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23' }, jobsiteOverrideReason: 'billing is the jobsite', confirm: true, batchId: 'addr-5974', payments: 'none' },
    {
      env,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async (entry) => { audits.push({ status: entry.status, payload: entry.payload as { changes?: Record<string, unknown> } }); },
      qboQuery: async (sql: string) => {
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (/Item where Id/.test(sql)) return { QueryResponse: { Item: [{ Id: '23', Name: '1MS', Taxable: true }] } };
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [job],
      fetchImpl: async () => new Response(JSON.stringify({ Invoice: { Id: '5974', SyncToken: '0', DocNumber: '5974', TotalAmt: 100, TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, TotalTax: 0 } } }), { status: 200 }),
    }
  );
  assert.equal(confirm.wrote, true, JSON.stringify(confirm.posted));
  const pending = audits.find((entry) => entry.status === 'pending');
  assert.equal(pending?.payload.changes?.addressSource, 'client_property_ambiguous');
  assert.match(String(pending?.payload.changes?.addressWarning || ''), /420 Pile Street/);
  assert.match(String(pending?.payload.changes?.addressWarning || ''), /100 Main St/);
  assert.match(String(pending?.payload.changes?.addressWarning || ''), /p1/);
  assert.match(String(pending?.payload.changes?.addressWarning || ''), /p2/);
  assert.equal(pending?.payload.changes?.jobsiteOverrideReason, 'billing is the jobsite');
});

test('combined tax is basis points times cents, half away from zero', () => {
  assert.equal(taxFromRateComponents(5484.4, [6.25, 1, 0.5, 1]), 479.89);
  assert.equal(taxFromRateComponents(1221.58, [6.25, 0.5, 1]), 94.67);
  assert.equal(taxFromRateComponents(71, [6.25, 1, 0.5]), 5.5);
  assert.equal(taxFromRateComponents(3522.5, [6.25, 1, 0.5]), 272.99);
  assert.equal(taxFromRateComponents(-50, [6.25, 1, 0.5]), -3.88);
  assert.equal(taxFromRateComponents(1370, [6.25, 0.5, 1, 1]), 119.88);
  assert.equal(taxFromRateComponents(100, [0.125]), 0.13);
  assert.equal(taxFromDecimalRate(71, 0.0775), 5.5);
  assert.equal(taxFromDecimalRate(-50, 0.0775), -3.88);
  assert.notEqual(taxFromRateComponents(1370, [6.25, 0.5, 1, 1]), Math.round(1370 * 0.0875 * 100) / 100);
});

test('invoice 5985 Wildomar code 33 uses the combined rate', async () => {
  assert.equal(taxFromRateComponents(1370, [6.25, 0.5, 1, 1]), 119.88);
  const wildomar = { line1: '1 Inland', line2: null, city: 'Wildomar', province: 'CA', postalCode: '92595', country: 'US' };
  const result = await runJobberInvoiceImport(
    { invoiceNumbers: ['5985'], customerIds: { 'Colleen Baker': '15' }, itemIds: { '1MS': '23' }, taxCodeByCity: { Wildomar: '33' } },
    {
      qboQuery: async (sql: string) => {
        if (sql.includes("Id = '33'") && sql.includes('SalesTaxRateList')) {
          return { QueryResponse: { TaxCode: [{ Id: '33', SalesTaxRateList: { TaxRateDetail: ['3', '9', '23', '25'].map((id) => ({ TaxRateRef: { value: id } })) } }] } };
        }
        if (sql.includes('SalesTaxRateList')) return countyCodes;
        if (sql.includes('DocNumber')) return { QueryResponse: {} };
        if (sql.includes("Id = '33'")) return { QueryResponse: { TaxCode: [{ Id: '33' }] } };
        if (sql.includes('TaxRate')) {
          return { QueryResponse: { TaxRate: [
            { Id: '3', RateValue: 6.25 },
            { Id: '9', RateValue: 0.5 },
            { Id: '23', RateValue: 1 },
            { Id: '25', RateValue: 1 },
          ] } };
        }
        if (/Item where Id/.test(sql)) return { QueryResponse: { Item: [{ Id: '23', Name: '1MS', Taxable: true, TaxClassificationRef: { value: 'EUC-99990202-V1-00020000' } }] } };
        return { QueryResponse: {} };
      },
      loadJobberInvoices: async () => [{
        ...invoice,
        invoiceNumber: '5985',
        city: 'Wildomar',
        address: wildomar,
        lines: [{ name: '1MS', description: 'work', quantity: 1, unitPrice: 1370, taxable: true }],
        taxAmount: 119.88,
        total: 1489.88,
        paymentsTotal: 0,
      }],
      fetchImpl: async () => { throw new Error('preview posted'); },
    }
  );
  const row = (result.invoices as Array<{ status: string; reason: string | null; expectedTax: number | null }>)[0];
  assert.equal(row.status, 'create', row.reason || '');
  assert.equal(row.expectedTax, 119.88);
});

test('invoice 5973 sends the full unit price so qty times price matches the Jobber amount', () => {
  const built = buildJobberSyncedInvoice({
    ...invoice,
    invoiceNumber: '5973',
    lines: [{ name: '1MS', description: '10/3 Sub-Cable with Ground', quantity: 270, unitPrice: 4.288, taxable: true }],
    taxAmount: 0,
    total: 1157.76,
    discountAmount: 0,
    paymentsTotal: 0,
  }, '15', { '1MS': '23' }, '3');
  assert.equal(built.error, undefined);
  const line = (built.body?.Line as Array<{ Amount: number; Description: string; SalesItemLineDetail: { Qty: number; UnitPrice: number } }>)[0];
  assert.equal(line.Description, '10/3 Sub-Cable with Ground');
  assert.equal(line.Amount, 1157.76);
  assert.equal(line.SalesItemLineDetail.Qty, 270);
  assert.equal(line.SalesItemLineDetail.UnitPrice, 4.288);
  assert.equal(qtyTimesUnitPriceAgrees(270, 4.288, 1157.76), true);
  assert.equal(qtyTimesUnitPriceAgrees(270, 4.29, 1157.76), false);
});

test('invoice 5886 forces the contactor line TAX for 5.50 of tax and keeps the 1715 absorb line', async () => {
  const job: JobberInvoiceForQbo = {
    ...invoice,
    invoiceNumber: '5886',
    lines: [{ name: 'Contactor', description: 'contactor', quantity: 1, unitPrice: 71, taxable: false }],
    taxAmount: 0,
    total: 71,
    paymentsTotal: 0,
  };
  const absorb = { expectedQboTax: 5.5, jobberTax: 0, expenseAccountId: '18', itemId: '1715' };
  const qboQuery = (category: string) => async (sql: string) => {
    if (sql.includes('SalesTaxRateList')) return countyCodes;
    if (sql.includes('DocNumber')) return { QueryResponse: {} };
    if (/Item where Id = '88'/.test(sql) || sql.includes('Contactor')) {
      return { QueryResponse: { Item: [{ Id: '88', Name: 'Contactor', Active: true, Taxable: false, TaxClassificationRef: { value: category, name: 'Goods' } }] } };
    }
    if (/Item where Id = '1715'/.test(sql)) {
      return { QueryResponse: { Item: [{ Id: '1715', Name: 'Sales tax absorbed by SCWS', Active: true, Taxable: false, IncomeAccountRef: { value: '18', name: 'Taxes' } }] } };
    }
    return { QueryResponse: {} };
  };
  const blocked = await runJobberInvoiceImport(
    { invoiceNumbers: ['5886'], taxRate: 0.0775, customerIds: { 'Colleen Baker': '15' }, itemIds: { Contactor: '88' }, absorbTaxShortfall: absorb },
    { qboQuery: qboQuery('EUC-09020802-V1-00120000'), loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('posted'); } }
  );
  const blockedRow = (blocked.invoices as Array<{ status: string; reason: string | null }>)[0];
  assert.equal(blockedRow.status, 'blocked');
  assert.match(blockedRow.reason || '', /5\.5/);
  const forced = await runJobberInvoiceImport(
    { invoiceNumbers: ['5886'], taxRate: 0.0775, customerIds: { 'Colleen Baker': '15' }, itemIds: { Contactor: '88' }, absorbTaxShortfall: absorb, forceTaxableLineIds: ['0'] },
    { qboQuery: qboQuery('EUC-09020802-V1-00120000'), loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('posted'); } }
  );
  const row = (forced.invoices as Array<{ status: string; reason: string | null; expectedTax: number | null; body: { Line: Array<{ Amount: number; Description?: string; SalesItemLineDetail: { ItemRef: { value: string }; TaxCodeRef: { value: string } } }> } }>)[0];
  assert.equal(row.status, 'create', row.reason || '');
  assert.equal(row.expectedTax, 5.5);
  assert.equal(row.body.Line[0].SalesItemLineDetail.TaxCodeRef.value, 'TAX');
  assert.equal(row.body.Line[0].Amount, 71);
  const absorbed = row.body.Line.find((line) => line.SalesItemLineDetail.ItemRef.value === '1715');
  assert.equal(absorbed?.Amount, -5.5);
  assert.equal(absorbed?.SalesItemLineDetail.TaxCodeRef.value, 'NON');
  const exempt = await runJobberInvoiceImport(
    { invoiceNumbers: ['5886'], taxRate: 0.0775, customerIds: { 'Colleen Baker': '15' }, itemIds: { Contactor: '88' }, absorbTaxShortfall: absorb, forceTaxableLineIds: ['0'] },
    { qboQuery: qboQuery('EUC-99990101-V1-00020000'), loadJobberInvoices: async () => [job], fetchImpl: async () => { throw new Error('posted'); } }
  );
  const exemptRow = (exempt.invoices as Array<{ status: string; reason: string | null }>)[0];
  assert.equal(exemptRow.status, 'blocked');
  assert.match(exemptRow.reason || '', /EUC-99990101/);
});
