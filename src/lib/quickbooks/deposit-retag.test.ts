import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearedStatusForDeposit } from './deposit-cleared.ts';
import { runDepositRetag } from './deposit-retag.ts';
import { assertDepositTotalUnchanged, inspectRetaggedDeposit, retagDepositLineBody } from './write-payloads.ts';

const env = {
  QBO_WRITES_ENABLED: 'true',
  QBO_WRITE_REALM_ID: '2222222222222222',
  QBO_PRODUCTION_REALM_ID: '9130349321543166',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function clearedReport(depositId: string, cleared: string | null) {
  return {
    Columns: { Column: [{ ColType: 'tx_date' }, { ColType: 'txn_type' }, { ColType: 'is_cleared' }] },
    Rows: {
      Row: cleared == null ? [] : [{
        ColData: [
          { value: '2026-11-20' },
          { value: 'Deposit', id: depositId },
          { value: cleared },
        ],
      }],
    },
  };
}

function deposit(extra: Record<string, unknown> = {}) {
  return {
    Id: '39106',
    SyncToken: '3',
    TxnDate: '2026-11-20',
    TotalAmt: 15300,
    PrivateNote: 'quote',
    CurrencyRef: { value: 'USD' },
    DepositToAccountRef: { value: '29' },
    Line: [
      {
        Id: '1',
        Amount: 15200,
        Description: 'Quote deposit',
        DetailType: 'DepositLineDetail',
        DepositLineDetail: {
          AccountRef: { value: '25', name: '4010 Sales' },
          Entity: { value: '16505', name: 'Gary Steele', type: 'CUSTOMER' },
        },
      },
      {
        Id: '2',
        Amount: 100,
        DetailType: 'DepositLineDetail',
        DepositLineDetail: { AccountRef: { value: '80' } },
      },
    ],
    ...extra,
  };
}

const args = {
  depositId: '39106',
  lineId: '1',
  expectedOldCustomerId: '16505',
  newCustomerId: '16472',
  description: 'William Moran quote deposit',
};

test('TransactionList is_cleared is read by column key and deposit id', () => {
  const report = {
    Columns: { Column: [{ MetaData: [{ Name: 'ColKey', Value: 'txn_type' }] }, { MetaData: [{ Name: 'ColKey', Value: 'is_cleared' }] }] },
    Rows: { Row: [{ ColData: [{ value: 'Deposit', id: '39106' }, { value: 'C' }] }] },
  };
  assert.equal(clearedStatusForDeposit(report, '39106'), 'C');
  assert.equal(clearedStatusForDeposit(report, '999'), null);
});

test('retag preview shows both customers and does not post', async () => {
  const posts: string[] = [];
  const result = await runDepositRetag(args, {
    env,
    productionRealmId: '9130349321543166',
    accessToken: 'tok',
    audit: async () => {},
    fetchImpl: async (url, init) => {
      if (init?.body) posts.push(String(url));
      const full = String(url);
      if (full.includes('/query')) return json({ QueryResponse: { Customer: [{ Id: '16472', DisplayName: 'William Moran' }] } });
      if (full.includes('TransactionList')) return json(clearedReport('39106', ''));
      return json({ Deposit: deposit() });
    },
  });
  assert.equal(result.dryRun, true);
  assert.equal(result.wrote, false);
  assert.equal(posts.length, 0);
  const changes = result.changes as { expectedOldCustomerId: string; newCustomerId: string; description: string };
  assert.equal(changes.expectedOldCustomerId, '16505');
  assert.equal(changes.newCustomerId, '16472');
  assert.equal(changes.description, 'William Moran quote deposit');
  const line = ((result.http as { body: { Line: Array<{ DepositLineDetail: { Entity: { value: string; name: string } } }> } }).body.Line)[0];
  assert.equal(line.DepositLineDetail.Entity.value, '16472');
  assert.equal(line.DepositLineDetail.Entity.name, 'William Moran');
  const other = await runDepositRetag({ ...args, newCustomerId: '17000' }, {
    env,
    productionRealmId: '9130349321543166',
    accessToken: 'tok',
    audit: async () => {},
    fetchImpl: async (url) => {
      const full = String(url);
      if (full.includes('/query')) return json({ QueryResponse: { Customer: [{ Id: '17000', DisplayName: 'Other' }] } });
      if (full.includes('TransactionList')) return json(clearedReport('39106', ''));
      return json({ Deposit: deposit() });
    },
  });
  assert.notEqual(result.requestId, other.requestId);
});

test('retag confirm keeps every field except Entity on deposit 39106', async () => {
  const posts: Array<Record<string, unknown>> = [];
  const audits: Array<{ status: string; payload: { changes?: { expectedOldCustomerId?: string; newCustomerId?: string } } }> = [];
  const result = await runDepositRetag({ ...args, confirm: true, batchId: 'retag-39106' }, {
    env,
    productionRealmId: '9130349321543166',
    accessToken: 'tok',
    audit: async (entry) => { audits.push({ status: entry.status, payload: entry.payload as { changes?: { expectedOldCustomerId?: string; newCustomerId?: string } } }); },
    fetchImpl: async (url, init) => {
      const full = String(url);
      if (full.includes('/query')) return json({ QueryResponse: { Customer: [{ Id: '16472', DisplayName: 'William Moran' }] } });
      if (full.includes('TransactionList')) return json(clearedReport('39106', ''));
      if (!init?.body) return json({ Deposit: deposit() });
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push(body);
      return json({ Deposit: { ...body, SyncToken: '4' } });
    },
  });
  assert.equal(result.wrote, true, String(result.error || ''));
  assert.equal(result.ok, true, String(result.error || ''));
  const body = posts[0] as { TxnDate: string; TotalAmt: number; Line: Array<{ Id: string; Amount: number; DepositLineDetail: { AccountRef: { value: string }; Entity?: { value: string } } }> };
  assert.equal(body.TxnDate, '2026-11-20');
  assert.equal(body.TotalAmt, 15300);
  assert.equal(body.Line[0].Amount, 15200);
  assert.equal(body.Line[0].DepositLineDetail.AccountRef.value, '25');
  assert.equal(body.Line[0].DepositLineDetail.Entity?.value, '16472');
  assert.equal(body.Line[1].Amount, 100);
  assert.equal(body.Line[1].DepositLineDetail.AccountRef.value, '80');
  assert.equal(body.Line[1].DepositLineDetail.Entity, undefined);
  const pending = audits.find((entry) => entry.status === 'pending');
  assert.equal(pending?.payload.changes?.expectedOldCustomerId, '16505');
  assert.equal(pending?.payload.changes?.newCustomerId, '16472');
});

test('retag refuses a payment link, a reconciled deposit, the wrong customer, and a total that would change', async () => {
  const linked = deposit();
  (linked.Line[0] as { LinkedTxn?: unknown }).LinkedTxn = [{ TxnId: '50', TxnType: 'Payment' }];
  assert.throws(() => retagDepositLineBody(linked, { lineId: '1', expectedOldCustomerId: '16505', newCustomerId: '16472', newCustomerName: 'William Moran' }), /linked to a payment/);
  assert.throws(() => retagDepositLineBody(deposit(), { lineId: '1', expectedOldCustomerId: '16505', newCustomerId: '16505', newCustomerName: 'Gary Steele' }), /different customer/);
  const zero = deposit();
  (zero.Line[0] as { Amount: number }).Amount = 0;
  assert.throws(() => retagDepositLineBody(zero, { lineId: '1', expectedOldCustomerId: '16505', newCustomerId: '16472', newCustomerName: 'William Moran' }), /greater than 0/);
  const otherAccount = deposit();
  (otherAccount.Line[0] as { DepositLineDetail: { AccountRef: { value: string } } }).DepositLineDetail.AccountRef.value = '80';
  assert.throws(() => retagDepositLineBody(otherAccount, { lineId: '1', expectedOldCustomerId: '16505', newCustomerId: '16472', newCustomerName: 'William Moran' }), /not 25/);
  assert.throws(() => retagDepositLineBody(deposit(), { lineId: '1', expectedOldCustomerId: '111', newCustomerId: '16472', newCustomerName: 'William Moran' }), /customer is 16505, not 111/);
  assert.throws(() => assertDepositTotalUnchanged(1530000, 1520000), /Deposit total would change from 15300 to 15200/);
  const sameToken = deposit();
  const stuck = inspectRetaggedDeposit(deposit(), { Deposit: { ...sameToken, Line: sameToken.Line.map((line, index) => index === 0 ? { ...line, DepositLineDetail: { ...line.DepositLineDetail, Entity: { value: '16472', name: 'William Moran', type: 'CUSTOMER' } } } : line) } }, { lineId: '1', oldCustomerId: '16505', newCustomerId: '16472' });
  assert.match(stuck.reasons.join(' '), /SyncToken/);
  const note = deposit();
  note.PrivateNote = 'changed';
  note.SyncToken = '4';
  assert.match(inspectRetaggedDeposit(deposit(), { Deposit: note }, { lineId: '1', oldCustomerId: '16505', newCustomerId: '16472' }).reasons.join(' '), /PrivateNote/);
  const bank = deposit();
  bank.DepositToAccountRef = { value: '99' };
  bank.SyncToken = '4';
  assert.match(inspectRetaggedDeposit(deposit(), { Deposit: bank }, { lineId: '1', oldCustomerId: '16505', newCustomerId: '16472' }).reasons.join(' '), /DepositToAccountRef/);
  const currency = deposit();
  currency.CurrencyRef = { value: 'CAD' };
  currency.SyncToken = '4';
  assert.match(inspectRetaggedDeposit(deposit(), { Deposit: currency }, { lineId: '1', oldCustomerId: '16505', newCustomerId: '16472' }).reasons.join(' '), /CurrencyRef/);
  const saved = deposit();
  saved.TotalAmt = 100;
  saved.SyncToken = '4';
  const drifted = inspectRetaggedDeposit(deposit(), { Deposit: saved }, { lineId: '1', oldCustomerId: '16505', newCustomerId: '16472' });
  assert.equal(drifted.ok, false);
  assert.match(drifted.reasons.join(' '), /total/);
  const other = deposit();
  other.SyncToken = '4';
  (other.Line[1] as { Amount: number }).Amount = 50;
  (other.Line[0] as { DepositLineDetail: { Entity: { value: string; name: string; type: string } } }).DepositLineDetail.Entity = { value: '16472', name: 'William Moran', type: 'CUSTOMER' };
  const lineChanged = inspectRetaggedDeposit(deposit(), { Deposit: other }, { lineId: '1', oldCustomerId: '16505', newCustomerId: '16472' });
  assert.match(lineChanged.reasons.join(' '), /Line 2 changed/);
  let posts = 0;
  const refused = await runDepositRetag({ ...args, confirm: true, batchId: 'retag-39106' }, {
    env,
    productionRealmId: '9130349321543166',
    accessToken: 'tok',
    audit: async () => {},
    fetchImpl: async (url, init) => {
      if (init?.body) posts += 1;
      const full = String(url);
      if (full.includes('/query')) return json({ QueryResponse: { Customer: [{ Id: '16472', DisplayName: 'William Moran' }] } });
      if (full.includes('TransactionList')) return json(clearedReport('39106', ''));
      return json({ Deposit: linked });
    },
  });
  assert.equal(refused.refused, true);
  assert.equal(refused.wrote, false);
  assert.match(String(refused.error), /linked to a payment/);
  assert.equal(posts, 0);
  const reconciled = await runDepositRetag(args, {
    env,
    productionRealmId: '9130349321543166',
    accessToken: 'tok',
    audit: async () => {},
    fetchImpl: async (url) => String(url).includes('TransactionList') ? json(clearedReport('39106', 'R')) : json({ Deposit: deposit() }),
  });
  assert.match(String(reconciled.error), /is_cleared R/);
  const missing = await runDepositRetag(args, {
    env,
    productionRealmId: '9130349321543166',
    accessToken: 'tok',
    audit: async () => {},
    fetchImpl: async (url) => String(url).includes('TransactionList') ? json(clearedReport('39106', null)) : json({ Deposit: deposit() }),
  });
  assert.match(String(missing.error), /missing from the transaction list/);
});
