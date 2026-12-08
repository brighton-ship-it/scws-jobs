import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callJobberMcpTool, jobberMcpHealthBody } from '../mcp/jobber-tools.ts';
import { auditTxnDate, insertQboAudit, isQboTransactionEntity, loadSandboxToken, runQboWrite, saveSandboxToken, type QboAuditEntry, type SbClient } from './durable-write.ts';
import { planBatchRevert, type BatchAuditRow } from './revert-batch.ts';

const SANDBOX = {
  QBO_WRITES_ENABLED: 'true',
  QBO_WRITE_ENVIRONMENT: 'sandbox',
  QBO_WRITE_REALM_ID: '2222222222222222',
  QBO_PRODUCTION_REALM_ID: '9130349321543166',
};

const journal = {
  txnDate: '2026-10-31',
  lines: [
    { postingType: 'Debit', amount: 10, accountId: '80' },
    { postingType: 'Credit', amount: 10, accountId: '35' },
  ],
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

test('preview is the default and does not call QuickBooks', async () => {
  let calls = 0;
  const audits: QboAuditEntry[] = [];
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return json({});
  };
  const result = await runQboWrite('qbo_journal_entry', { ...journal, batchId: 'oct-2026' }, {
    fetchImpl,
    env: SANDBOX,
    productionRealmId: '9130349321543166',
    audit: async (entry) => {
      audits.push(entry);
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.dryRun, true);
  assert.equal(result.wrote, false);
  assert.equal(result.ok, true);
  assert.equal(result.http.body && (result.http.body.Line as unknown[]).length, 2);
  assert.equal(result.http.query.minorversion, '75');
  assert.match(result.requestId, /^[a-f0-9]{32}$/);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].status, 'preview');
  assert.equal(audits[0].ok, true);
  assert.equal(audits[0].txnDate, '2026-10-31');
  assert.equal(audits[0].environment, 'sandbox');
  assert.equal(audits[0].batchId, 'oct-2026');
});

test('confirm is refused when writes are off, even if dryRun is false', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return json({});
  };
  const result = await runQboWrite('qbo_journal_entry', { ...journal, confirm: true, dryRun: false }, { fetchImpl, env: {}, productionRealmId: '9130349321543166' });
  assert.equal(calls, 0);
  assert.equal(result.refused, true);
  assert.equal(result.wrote, false);
  assert.match(result.error || '', /off/);
});

test('confirm refuses the production realm and the production host', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return json({});
  };
  const same = await runQboWrite(
    'qbo_journal_entry',
    { ...journal, confirm: true },
    { fetchImpl, env: { ...SANDBOX, QBO_WRITE_REALM_ID: '9130349321543166' }, productionRealmId: '9130349321543166', accessToken: 'tok' }
  );
  assert.equal(same.refused, true);
  assert.match(same.error || '', /production company/);

  const host = await runQboWrite(
    'qbo_journal_entry',
    { ...journal, confirm: true },
    {
      fetchImpl,
      env: { ...SANDBOX, QBO_WRITE_ENVIRONMENT: 'production' },
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
    }
  );
  assert.equal(host.refused, true);
  assert.match(host.error || '', /QBO_WRITE_PRODUCTION_REALM_ID/);

  const live = await runQboWrite(
    'qbo_journal_entry',
    { ...journal, confirm: true },
    {
      fetchImpl,
      env: { QBO_WRITES_ENABLED: 'true', QBO_WRITE_REALM_ID: '9130349321543166' },
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
    }
  );
  assert.equal(live.refused, true);
  assert.match(live.error || '', /production company/);

  const unknown = await runQboWrite(
    'qbo_journal_entry',
    { ...journal, confirm: true },
    {
      fetchImpl,
      env: SANDBOX,
      loadProductionRealmId: async () => null,
      accessToken: 'tok',
    }
  );
  assert.equal(unknown.refused, true);
  assert.match(unknown.error || '', /production realm id/);
  assert.equal(calls, 0);
});

test('confirm posts once to the sandbox company and retries reuse requestid', async () => {
  const urls: string[] = [];
  const bodies: unknown[] = [];
  const audits: QboAuditEntry[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    urls.push(String(url));
    bodies.push(init?.body ? JSON.parse(String(init.body)) : null);
    return json({ JournalEntry: { Id: '55', SyncToken: '0', DocNumber: 'JE-1' } });
  };
  const deps = {
    env: SANDBOX,
    productionRealmId: '9130349321543166',
    accessToken: 'sandbox-access',
    actor: 'bookkeeper',
    fetchImpl,
    audit: async (entry: QboAuditEntry) => {
      audits.push(entry);
    },
  };
  const first = await runQboWrite('qbo_journal_entry', { ...journal, confirm: true, requestId: 'retry-key-1' }, deps);
  const second = await runQboWrite('qbo_journal_entry', { ...journal, confirm: true, requestId: 'retry-key-1' }, deps);
  assert.equal(first.wrote, true);
  assert.equal(second.wrote, true);
  assert.equal(first.requestId, 'retry-key-1');
  assert.equal(second.requestId, 'retry-key-1');
  assert.equal(urls.length, 2);
  assert.equal(urls[0], urls[1]);
  assert.match(urls[0], /^https:\/\/sandbox-quickbooks\.api\.intuit\.com\/v3\/company\/2222222222222222\/journalentry\?/);
  assert.match(urls[0], /requestid=retry-key-1/);
  assert.doesNotMatch(urls[0], /^https:\/\/quickbooks\.api\.intuit\.com/);
  assert.deepEqual(bodies[0], bodies[1]);
  assert.equal(first.ids.id, '55');
  assert.equal(first.batchId, null);
  const posted = audits.filter((entry) => entry.ok && entry.qboIds.id === '55');
  assert.equal(posted.length, 2);
  assert.equal(posted[0].actor, 'bookkeeper');
  assert.equal(posted[0].tool, 'qbo_journal_entry');
  assert.equal(posted[0].txnDate, '2026-10-31');
  assert.equal(posted[0].confirmed, true);
  assert.equal(posted[0].dryRun, false);
  assert.equal(posted[0].status, 'ok');
  assert.equal(posted[0].environment, 'sandbox');
  const pending = audits.filter((entry) => entry.status === 'pending');
  assert.equal(pending.length, 2);
  assert.equal(pending.every((entry) => entry.environment === 'sandbox' && entry.batchId == null && entry.ok === false && entry.refused === false && entry.error == null), true);
});

test('a failed audit blocks the post', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return json({});
  };
  await assert.rejects(
    () =>
      runQboWrite(
        'qbo_journal_entry',
        { ...journal, confirm: true },
        {
          fetchImpl,
          env: SANDBOX,
          productionRealmId: '9130349321543166',
          accessToken: 'tok',
          audit: async () => {
            throw new Error('audit log down');
          },
        }
      ),
    /audit log down/
  );
  assert.equal(calls, 0);
});

test('production opt-in posts to the production host only when the realm matches', async () => {
  const urls: string[] = [];
  const audits: QboAuditEntry[] = [];
  const fetchImpl: typeof fetch = async (url) => {
    urls.push(String(url));
    return json({ JournalEntry: { Id: '7', SyncToken: '0' } });
  };
  const env = {
    QBO_WRITES_ENABLED: 'true',
    QBO_WRITE_ENVIRONMENT: 'production',
    QBO_WRITE_PRODUCTION_REALM_ID: '9130349321543166',
  };
  const posted = await runQboWrite(
    'qbo_journal_entry',
    { ...journal, confirm: true, batchId: 'oct-2026' },
    { env, productionRealmId: '9130349321543166', accessToken: 'tok', fetchImpl, audit: async (entry) => { audits.push(entry); } }
  );
  assert.equal(posted.wrote, true);
  assert.match(urls[0], /^https:\/\/quickbooks\.api\.intuit\.com\/v3\/company\/9130349321543166\/journalentry\?/);
  assert.equal(urls[0].includes('sandbox-quickbooks'), false);
  const saved = audits.find((entry) => entry.ok && entry.created);
  assert.equal(saved?.batchId, 'oct-2026');
  assert.equal(saved?.status, 'ok');
  assert.equal(saved?.environment, 'production');
  assert.equal(saved?.realmId, '9130349321543166');
  assert.equal(saved?.entity, 'JournalEntry');
  assert.equal(saved?.syncToken, '0');
  assert.equal(saved?.qboIds.id, '7');
  const pending = audits.filter((entry) => entry.status === 'pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ok, false);
  assert.equal(pending[0].refused, false);
  assert.equal(pending[0].error, null);
  assert.equal(pending[0].environment, 'production');
  assert.equal(pending[0].realmId, '9130349321543166');
  assert.equal(pending[0].batchId, 'oct-2026');
  assert.equal(pending[0].requestId, saved?.requestId);
  assert.equal(pending[0].qboIds.id, undefined);
  const revert = planBatchRevert(audits.map(auditRow), null);
  assert.deepEqual(
    revert.steps.map((step) => [step.entity, step.qboId]),
    [['JournalEntry', '7']]
  );
  assert.equal(revert.couldNot.length, 0);

  urls.length = 0;
  const mismatch = await runQboWrite(
    'qbo_journal_entry',
    { ...journal, confirm: true, batchId: 'oct-2026' },
    { env, productionRealmId: '2222222222222222', accessToken: 'tok', fetchImpl, audit: async () => {} }
  );
  assert.equal(mismatch.refused, true);
  assert.equal(urls.length, 0);
});

test('a refused confirm is status refused and keeps the batch id', async () => {
  const audits: QboAuditEntry[] = [];
  let calls = 0;
  const result = await runQboWrite(
    'qbo_journal_entry',
    { ...journal, confirm: true, batchId: 'write-test-2026-11-24-5860' },
    {
      env: { QBO_WRITES_ENABLED: 'true', QBO_WRITE_ENVIRONMENT: 'production' },
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      fetchImpl: async () => {
        calls += 1;
        return json({});
      },
      audit: async (entry) => {
        audits.push(entry);
      },
    }
  );
  assert.equal(calls, 0);
  assert.equal(result.refused, true);
  assert.equal(result.wrote, false);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].status, 'refused');
  assert.equal(audits[0].ok, false);
  assert.equal(audits[0].refused, true);
  assert.equal(audits[0].environment, 'production');
  assert.equal(audits[0].batchId, 'write-test-2026-11-24-5860');
  assert.equal(planBatchRevert(audits.map(auditRow), null).steps.length, 0);
  assert.equal(planBatchRevert(audits.map(auditRow), null).couldNot.length, 0);
});

test('a QuickBooks error is status failed, not pending, and does not become a revert', async () => {
  const audits: QboAuditEntry[] = [];
  const result = await runQboWrite(
    'qbo_journal_entry',
    { ...journal, confirm: true, batchId: 'write-test-2026-11-24-5860' },
    {
      env: {
        QBO_WRITES_ENABLED: 'true',
        QBO_WRITE_ENVIRONMENT: 'production',
        QBO_WRITE_PRODUCTION_REALM_ID: '9130349321543166',
      },
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      fetchImpl: async () => json({ Fault: { Error: [{ Message: 'no' }] } }, 400),
      audit: async (entry) => {
        audits.push(entry);
      },
    }
  );
  assert.equal(result.wrote, false);
  assert.equal(result.refused, false);
  assert.deepEqual(audits.map((entry) => entry.status), ['pending', 'failed']);
  assert.equal(audits.every((entry) => entry.environment === 'production' && entry.batchId === 'write-test-2026-11-24-5860' && entry.realmId === '9130349321543166'), true);
  assert.equal(audits[1].ok, false);
  assert.equal(audits[1].refused, false);
  assert.match(audits[1].error || '', /failed \(400\)/);
  const plan = planBatchRevert(audits.map(auditRow), null);
  assert.equal(plan.steps.length, 0);
  assert.equal(plan.couldNot.length, 0);
});

test('a read before the post is status failed and does not post', async () => {
  const audits: QboAuditEntry[] = [];
  let calls = 0;
  const result = await runQboWrite(
    'qbo_categorize_purchase',
    { id: '5', lines: [{ lineId: '1', accountId: '80' }], confirm: true, batchId: 'oct-2026' },
    {
      env: {
        QBO_WRITES_ENABLED: 'true',
        QBO_WRITE_ENVIRONMENT: 'production',
        QBO_WRITE_PRODUCTION_REALM_ID: '9130349321543166',
      },
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      fetchImpl: async () => {
        calls += 1;
        return json({}, 400);
      },
      audit: async (entry) => {
        audits.push(entry);
      },
    }
  );
  assert.equal(calls, 1);
  assert.equal(result.wrote, false);
  assert.deepEqual(
    audits.map((entry) => entry.status),
    ['pending', 'failed']
  );
  assert.equal(audits[1].entity, 'Purchase');
  assert.equal(audits[1].environment, 'production');
  assert.equal(audits[1].batchId, 'oct-2026');
  assert.match(audits[1].error || '', /Nothing was posted/);
  const plan = planBatchRevert(audits.map(auditRow), null);
  assert.equal(plan.steps.length, 0);
  assert.equal(plan.couldNot.length, 0);
});

test('omitted request ids match for the same payload', async () => {
  const a = await runQboWrite('qbo_journal_entry', journal, { env: {} });
  const b = await runQboWrite('qbo_journal_entry', journal, { env: {} });
  const c = await runQboWrite(
    'qbo_journal_entry',
    { ...journal, lines: [{ postingType: 'Debit', amount: 11, accountId: '80' }, { postingType: 'Credit', amount: 11, accountId: '35' }] },
    { env: {} }
  );
  assert.equal(a.requestId, b.requestId);
  assert.notEqual(a.requestId, c.requestId);
});

test('void confirm sends operation=void and keeps the reason on the audit', async () => {
  const urls: string[] = [];
  const audits: QboAuditEntry[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    urls.push(String(url));
    assert.equal(init?.method, 'POST');
    return json({ Invoice: { Id: '44', SyncToken: '3' } });
  };
  const result = await runQboWrite(
    'qbo_void',
    { entityType: 'Invoice', entityId: '44', syncToken: '2', reason: 'duplicate backfill', confirm: true },
    {
      fetchImpl,
      env: SANDBOX,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async (entry) => {
        audits.push(entry);
      },
    }
  );
  assert.equal(result.wrote, true);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /operation=void/);
  assert.doesNotMatch(urls[0], /operation=delete/);
  assert.equal(audits.at(-1)?.reason, 'duplicate backfill');
});

test('categorize preview does not fetch, and confirm posts the account change', async () => {
  let calls = 0;
  const preview = await runQboWrite(
    'qbo_categorize_purchase',
    { id: '5', lines: [{ lineId: '1', accountId: '80' }] },
    {
      env: SANDBOX,
      fetchImpl: async () => {
        calls += 1;
        return json({});
      },
    }
  );
  assert.equal(calls, 0);
  assert.equal(preview.http.body, null);
  assert.deepEqual(preview.changes, { id: '5', syncToken: null, lines: [{ lineId: '1', accountId: '80' }], privateNote: null });

  const methods: string[] = [];
  const posted: unknown[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    methods.push(init?.method || 'GET');
    if ((init?.method || 'GET') === 'GET') {
      return json({
        Purchase: {
          Id: '5',
          SyncToken: '3',
          MetaData: { CreateTime: 'x' },
          Line: [{ Id: '1', Amount: 10, AccountBasedExpenseLineDetail: { AccountRef: { value: '9' } } }],
        },
      });
    }
    posted.push(JSON.parse(String(init?.body)));
    return json({ Purchase: { Id: '5', SyncToken: '4' } });
  };
  const result = await runQboWrite(
    'qbo_categorize_purchase',
    { id: '5', lines: [{ lineId: '1', accountId: '80' }], confirm: true },
    {
      fetchImpl,
      env: SANDBOX,
      productionRealmId: '9130349321543166',
      accessToken: 'tok',
      audit: async () => {},
    }
  );
  assert.deepEqual(methods, ['GET', 'POST']);
  const body = posted[0] as { Line: { AccountBasedExpenseLineDetail: { AccountRef: { value: string } } }[]; MetaData?: unknown };
  assert.equal(body.Line[0].AccountBasedExpenseLineDetail.AccountRef.value, '80');
  assert.equal(body.MetaData, undefined);
  assert.equal(result.ids.id, '5');
});

test('closing date confirm sends BookCloseDate and not a password', async () => {
  const posted: unknown[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    if (!init?.method || init.method === 'GET') {
      return json({ Preferences: { Id: '1', SyncToken: '4', AccountingInfoPrefs: { BookCloseDate: '2026-09-30' } } });
    }
    assert.match(String(url), /operation=update/);
    posted.push(JSON.parse(String(init.body)));
    return json({ Preferences: { Id: '1', SyncToken: '5', AccountingInfoPrefs: { BookCloseDate: '2026-10-31' } } });
  };
  const result = await runQboWrite(
    'qbo_closing_date',
    { closeDate: '2026-10-31', confirm: true },
    { fetchImpl, env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', audit: async () => {} }
  );
  assert.equal(result.wrote, true);
  assert.equal(result.qbo && (result.qbo as { BookCloseDate: string }).BookCloseDate, '2026-10-31');
  assert.equal(JSON.stringify(posted[0]).toLowerCase().includes('password'), false);
});

test('MCP tool preview and delete refusal', async () => {
  const preview = await callJobberMcpTool('qbo_journal_entry', journal, { env: {}, actor: 'brighton' });
  assert.equal(preview.isError, undefined);
  const body = JSON.parse(preview.content[0].text);
  assert.equal(body.actor, 'brighton');
  assert.equal(body.wrote, false);
  assert.equal(body.http.body.Line.length, 2);

  const deleted = await callJobberMcpTool('qbo_delete_invoice', { id: '1' }, {});
  assert.equal(deleted.isError, true);
  assert.match(deleted.content[0].text, /delete and deactivate/);
});

test('health keeps writes off when the flag is unset', async () => {
  const health = await jobberMcpHealthBody('brighton', {} as NodeJS.ProcessEnv);
  assert.equal(health.safety.quickbooksWrites, false);
  assert.equal(health.safety.quickbooksDeletes, false);
  assert.equal(health.safety.quickbooksReadOnly, true);
  assert.equal(health.tools.includes('qbo_void'), true);
  assert.equal(health.tools.some((name) => name.startsWith('qbo_delete')), false);
});

test('audit TxnDate comes from the response, then the prior read, and is omitted for items', () => {
  assert.equal(isQboTransactionEntity('Invoice'), true);
  assert.equal(isQboTransactionEntity('Item'), false);
  assert.equal(isQboTransactionEntity('Customer'), false);
  const response = { Invoice: { Id: '39170', TxnDate: '2026-10-02' } };
  const prior = { Id: '39170', TxnDate: '2026-10-01' };
  assert.equal(auditTxnDate('Invoice', { response, prior, body: {} }), '2026-10-02');
  assert.equal(auditTxnDate('Invoice', { prior, body: { TxnDate: '2026-09-01' } }), '2026-10-01');
  assert.equal(auditTxnDate('Invoice', { body: { PrivateNote: 'x' } }), null);
  assert.equal(auditTxnDate('Item', { response: { Item: { Id: '1', TxnDate: '2026-10-01' } }, body: { TxnDate: '2026-10-01' } }), null);
});

test('confirming a bill note resends VendorRef and does not send lines or the amount', async () => {
  const posted: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    if ((init?.method || 'GET') === 'GET') {
      return json({
        Bill: {
          Id: '88',
          SyncToken: '4',
          VendorRef: { value: '56', name: 'Home Depot' },
          TotalAmt: 40.11,
          Line: [{ Id: '1', Amount: 40.11, DetailType: 'AccountBasedExpenseLineDetail', AccountBasedExpenseLineDetail: { AccountRef: { value: '80' } } }],
          PrivateNote: 'old',
        },
      });
    }
    posted.push(JSON.parse(String(init?.body)));
    return json({ Bill: { Id: '88', SyncToken: '5', VendorRef: { value: '56' }, PrivateNote: 'shop copy', TotalAmt: 40.11 } });
  };
  const preview = await runQboWrite(
    'qbo_attach_note',
    { entityType: 'Bill', entityId: '88', syncToken: '4', note: 'shop copy' },
    { fetchImpl, env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', audit: async () => {} }
  );
  assert.equal(preview.ok, true);
  assert.equal(preview.wrote, false);
  assert.equal(preview.http.body?.PrivateNote, 'shop copy');
  assert.equal(preview.http.body && 'VendorRef' in preview.http.body, false);

  const result = await runQboWrite(
    'qbo_attach_note',
    { entityType: 'Bill', entityId: '88', syncToken: '4', note: 'shop copy', confirm: true, batchId: 'bill-note' },
    { fetchImpl, env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', audit: async () => {} }
  );
  assert.equal(result.wrote, true, result.error);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(posted, [{
    Id: '88',
    SyncToken: '4',
    sparse: true,
    PrivateNote: 'shop copy',
    VendorRef: { value: '56', name: 'Home Depot' },
  }]);
});

test('a sparse invoice update stores TxnDate from the read when the body omits it', async () => {
  const audits: QboAuditEntry[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    if ((init?.method || 'GET') === 'GET') {
      return json({ Invoice: { Id: '39170', SyncToken: '0', TxnDate: '2026-10-01', TxnTaxDetail: { TxnTaxCodeRef: { value: '29' }, TotalTax: 200 } } });
    }
    const saved = { Invoice: { Id: '39170', SyncToken: '1', TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, TotalTax: 193.75, TaxLine: [{ TaxLineDetail: { TaxRateRef: { value: '4' }, NetAmountTaxable: 2500 } }] } } };
    return json(saved);
  };
  const result = await runQboWrite(
    'qbo_invoice',
    { id: '39170', syncToken: '0', totalTax: 193.75, txnTaxCodeId: '3', confirm: true, batchId: 'tax-39170' },
    { env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', fetchImpl, audit: async (entry) => { audits.push(entry); } }
  );
  assert.equal(result.wrote, true);
  assert.equal(result.ok, true);
  assert.equal(audits.find((entry) => entry.status === 'pending')?.txnDate, null);
  assert.equal(audits.find((entry) => entry.status === 'ok')?.txnDate, '2026-10-01');
  assert.equal('TxnDate' in ((result.http.body || {}) as object), false);
});

test('the write response TxnDate wins over the prior entity', async () => {
  const audits: QboAuditEntry[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    if ((init?.method || 'GET') === 'GET') {
      return json({ Invoice: { Id: '39170', SyncToken: '0', TxnDate: '2026-10-01' } });
    }
    return json({ Invoice: { Id: '39170', SyncToken: '1', TxnDate: '2026-10-02', TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, TotalTax: 193.75, TaxLine: [{ TaxLineDetail: { TaxRateRef: { value: '4' } } }] } } });
  };
  await runQboWrite(
    'qbo_invoice',
    { id: '39170', syncToken: '0', totalTax: 193.75, txnTaxCodeId: '3', confirm: true },
    { env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', fetchImpl, audit: async (entry) => { audits.push(entry); } }
  );
  assert.equal(audits.find((entry) => entry.status === 'ok')?.txnDate, '2026-10-02');
});

test('a CDTFA ship-address confirm keeps code 23 and audits TxnDate from the invoice', async () => {
  const line = { Id: '1', Amount: 34500, Description: 'Well service', DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, Qty: 1, TaxCodeRef: { value: 'TAX' } } };
  const audits: QboAuditEntry[] = [];
  let posted: Record<string, unknown> | null = null;
  const fetchImpl: typeof fetch = async (_url, init) => {
    if ((init?.method || 'GET') === 'GET') {
      return json({
        Invoice: {
          Id: '39170',
          SyncToken: '0',
          TxnDate: '2026-10-01',
          Line: [line],
          TxnTaxDetail: { TxnTaxCodeRef: { value: '29' }, TotalTax: 250, TaxReviewStatus: 'AST_TAX_OVERRIDE', TaxLine: ['3', '9', '13', '25'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })) },
        },
      });
    }
    posted = JSON.parse(String(init?.body));
    return json({
      Invoice: {
        Id: '39170',
        SyncToken: '1',
        TxnDate: '2026-10-01',
        Line: [line],
        TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, TotalTax: 193.75, TaxLine: ['3', '25', '9'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })) },
      },
    });
  };
  const ship = { Line1: '123 Test St', City: 'Testville', CountrySubDivisionCode: 'CA', PostalCode: '00000' };
  const result = await runQboWrite(
    'qbo_invoice',
    { id: '39170', syncToken: '0', confirm: true, cdtfaVerified: true, shipAddr: ship, shipFromAddr: ship, expectedTaxCodeId: '23', expectedTaxRateIds: ['3', '25', '9'], expectedTotalTax: 193.75, batchId: 'cdtfa-39170' },
    { env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', fetchImpl, audit: async (entry) => { audits.push(entry); } }
  );
  assert.equal(result.ok, true);
  assert.equal(result.wrote, true);
  assert.equal(result.savedTax?.ok, true);
  assert.equal('Line' in (posted || {}), false);
  assert.equal((posted?.TxnTaxDetail as { UseAutomatedSalesTax: boolean }).UseAutomatedSalesTax, false);
  assert.equal(audits.find((entry) => entry.status === 'ok')?.txnDate, '2026-10-01');
});

test('a ship-address write that comes back with rate 13 is tax_code_changed and still dated', async () => {
  const line = { Id: '1', Amount: 34500, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, Qty: 1, TaxCodeRef: { value: 'TAX' } } };
  const audits: QboAuditEntry[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const invoice = {
      Id: '39193',
      SyncToken: (init?.method || 'GET') === 'GET' ? '0' : '1',
      TxnDate: '2026-10-01',
      Line: [line],
      TxnTaxDetail: { TxnTaxCodeRef: { value: '29' }, TotalTax: 250, TaxLine: ['3', '9', '13', '25'].map((id) => ({ TaxLineDetail: { TaxRateRef: { value: id } } })) },
    };
    return json({ Invoice: invoice });
  };
  const ship = { Line1: '123 Test St', City: 'Testville', CountrySubDivisionCode: 'CA', PostalCode: '00000' };
  const result = await runQboWrite(
    'qbo_invoice',
    { id: '39193', syncToken: '0', confirm: true, cdtfaVerified: true, shipAddr: ship, expectedTaxCodeId: '23', expectedTaxRateIds: ['3', '25', '9'], expectedTotalTax: 193.75 },
    { env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', fetchImpl, audit: async (entry) => { audits.push(entry); } }
  );
  assert.equal(result.wrote, true);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'tax_code_changed');
  assert.match(result.error || '', /13/);
  assert.equal(audits.at(-1)?.status, 'tax_code_changed');
  assert.equal(audits.at(-1)?.txnDate, '2026-10-01');
  assert.equal(audits.at(-1)?.ok, false);
});

test('setLineTaxCodes confirm keeps code 23 and audits a TotalTax that is not the expected 0', async () => {
  const prior = {
    Id: '39354',
    SyncToken: '4',
    TxnDate: '2026-11-01',
    CustomerRef: { value: '88' },
    BillAddr: { Line1: '1 Bill St' },
    ShipAddr: { Line1: '1 Job St' },
    TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 4192.75 },
    Line: [
      { Id: '1', Amount: 14100, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '436' }, TaxCodeRef: { value: 'TAX' } } },
      { Id: '3', Amount: 40000, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '844' }, TaxCodeRef: { value: 'TAX' } } },
      { Id: '4', Amount: 54100, DetailType: 'SubTotalLineDetail', SubTotalLineDetail: {} },
    ],
  };
  const savedLine = (tax: string) => prior.Line.map((line) => line.DetailType === 'SalesItemLineDetail'
    ? { ...line, SalesItemLineDetail: { ...line.SalesItemLineDetail, TaxCodeRef: { value: tax } } }
    : line);
  const audits: QboAuditEntry[] = [];
  let posted: Record<string, unknown> | null = null;
  const fetchImpl: typeof fetch = async (_url, init) => {
    if ((init?.method || 'GET') === 'GET') return json({ Invoice: prior });
    posted = JSON.parse(String(init?.body));
    return json({
      Invoice: {
        ...prior,
        SyncToken: '5',
        TotalAmt: 54100,
        Line: savedLine('NON'),
        TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 193.75 },
      },
    });
  };
  const result = await runQboWrite(
    'qbo_invoice',
    { id: '39354', syncToken: '4', confirm: true, batchId: 'tax-39354', setLineTaxCodes: [{ lineId: '1', taxCode: 'NON' }, { lineId: '3', taxCode: 'NON' }], expectedTotalTax: 0 },
    { env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', fetchImpl, audit: async (entry) => { audits.push(entry); } }
  );
  assert.equal(result.wrote, true);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'tax_mismatch');
  assert.match(result.error || '', /193\.75/);
  assert.equal((posted?.TxnTaxDetail as { TxnTaxCodeRef: { value: string }; UseAutomatedSalesTax?: boolean }).TxnTaxCodeRef.value, '23');
  assert.equal((posted?.TxnTaxDetail as { UseAutomatedSalesTax?: boolean }).UseAutomatedSalesTax, false);
  assert.equal((posted?.Line as Array<{ Amount: number; SalesItemLineDetail?: { TaxCodeRef: { value: string } } }>)[0].SalesItemLineDetail?.TaxCodeRef.value, 'NON');
  assert.equal((posted?.Line as Array<{ Amount: number }>)[1].Amount, 40000);
  assert.equal(audits.at(-1)?.status, 'tax_mismatch');
  assert.equal(audits.at(-1)?.ok, false);
});

test('invoice 35369 line update is audited and a wrong total is tax_mismatch', async () => {
  const prior = {
    Id: '35369',
    SyncToken: '2',
    TxnDate: '2026-10-01',
    TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 0 },
    Line: [
      { Id: '1', Description: 'Splice', Amount: 1200, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '30' }, Qty: 1, UnitPrice: 1200, TaxCodeRef: { value: 'NON' } } },
      { Id: '2', Description: 'Other', Amount: 2011.51, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, Qty: 1, UnitPrice: 2011.51, TaxCodeRef: { value: 'NON' } } },
    ],
  };
  const audits: QboAuditEntry[] = [];
  let posted: Record<string, unknown> | null = null;
  const fetchImpl: typeof fetch = async (_url, init) => {
    if ((init?.method || 'GET') === 'GET') return json({ Invoice: prior });
    posted = JSON.parse(String(init?.body));
    return json({ Invoice: { ...prior, SyncToken: '3', TotalAmt: 1100, TxnTaxDetail: { TxnTaxCodeRef: { value: '23' }, UseAutomatedSalesTax: false, TotalTax: 0 } } });
  };
  const result = await runQboWrite(
    'qbo_invoice',
    {
      id: '35369',
      syncToken: '2',
      confirm: true,
      batchId: 'lines-35369',
      expectedTotal: 1085.78,
      expectedTotalTax: 0,
      lines: [
        { lineId: '1', amount: 148.54, itemId: '30', description: 'Splice' },
        { amount: -1074.27, itemId: '526', description: 'Sales Discount', taxCode: 'NON' },
      ],
    },
    { env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', fetchImpl, audit: async (entry) => { audits.push(entry); } }
  );
  assert.equal(result.wrote, true);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'tax_mismatch');
  assert.equal((posted?.sparse as boolean), true);
  assert.equal((posted?.TxnTaxDetail as { TxnTaxCodeRef: { value: string }; UseAutomatedSalesTax: boolean }).TxnTaxCodeRef.value, '23');
  assert.equal((posted?.TxnTaxDetail as { UseAutomatedSalesTax: boolean }).UseAutomatedSalesTax, false);
  assert.equal((posted?.SyncToken as string), '2');
  const lines = posted?.Line as Array<{ Description?: string; Amount: number }>;
  assert.equal(lines.find((line) => line.Description === 'Splice')?.Amount, 148.54);
  assert.equal(lines.find((line) => line.Description === 'Sales Discount')?.Amount, -1074.27);
  assert.equal(Math.round(lines.filter((line) => line.Description).reduce((sum, line) => sum + line.Amount, 0) * 100) / 100, 1085.78);
  assert.equal(audits.some((entry) => entry.status === 'pending'), true);
  assert.equal(audits.at(-1)?.status, 'tax_mismatch');
});

function auditRow(entry: QboAuditEntry, index: number): BatchAuditRow {
  const prior = entry.priorState && typeof entry.priorState === 'object' ? (entry.priorState as Record<string, unknown>) : null;
  return {
    id: index + 1,
    tool: entry.tool,
    entity: entry.entity,
    action: entry.action ?? null,
    created: entry.created === true,
    ok: entry.ok,
    dryRun: entry.dryRun,
    confirmed: entry.confirmed,
    qboId: entry.qboIds.id ?? null,
    syncToken: entry.syncToken ?? entry.qboIds.syncToken ?? null,
    priorState: prior,
    txnDate: entry.txnDate ?? null,
    status: entry.status,
    requestId: entry.requestId,
    error: entry.error,
  };
}

function fakeDb(rows: Record<string, unknown>[]): SbClient & { ops: { op: string; filters: [string, string][] }[]; store: Record<string, unknown>[] } {
  const store = rows;
  const ops: { op: string; filters: [string, string][] }[] = [];
  return {
    ops,
    store,
    from() {
      const state = { op: 'select', filters: [] as [string, string][], payload: undefined as unknown };
      const builder: Record<string, unknown> = {
        select() {
          state.op = 'select';
          return builder;
        },
        insert(payload: unknown) {
          state.op = 'insert';
          state.payload = payload;
          return builder;
        },
        update(payload: unknown) {
          state.op = 'update';
          state.payload = payload;
          return builder;
        },
        eq(key: string, value: string) {
          state.filters.push([key, value]);
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          return builder;
        },
        then(resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) {
          ops.push({ op: state.op, filters: state.filters.slice() });
          if (state.op === 'select') {
            const data = store.filter((row) => state.filters.every(([key, value]) => String(row[key]) === String(value)));
            return Promise.resolve({ data, error: null }).then(resolve, reject);
          }
          if (state.op === 'insert') {
            store.push(state.payload as Record<string, unknown>);
            return Promise.resolve({ data: [state.payload], error: null }).then(resolve, reject);
          }
          const matched = store.filter((row) => state.filters.every(([key, value]) => String(row[key]) === String(value)));
          for (const row of matched) Object.assign(row, state.payload as object);
          return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

test('sandbox token storage never updates a production connection', async () => {
  const production = fakeDb([{ id: 'prod', realm_id: '9130349321543166', environment: 'production', access_token: 'keep' }]);
  await assert.rejects(
    () => saveSandboxToken(production, { realmId: '9130349321543166', accessToken: 'new', refreshToken: 'new', expiresAt: 'x' }, '111'),
    /production connection row/
  );
  assert.equal(production.store[0].access_token, 'keep');
  assert.equal(production.ops.some((op) => op.op === 'update' || op.op === 'insert'), false);

  const empty = fakeDb([]);
  await saveSandboxToken(empty, { realmId: '2222222222222222', accessToken: 'a', refreshToken: 'b', expiresAt: '2030-01-01T00:00:00.000Z' }, '9130349321543166');
  assert.equal(empty.store[0].environment, 'sandbox');
  assert.equal(empty.store[0].realm_id, '2222222222222222');

  const sandbox = fakeDb([{ id: 's1', realm_id: '2222222222222222', environment: 'sandbox', access_token: 'old' }]);
  await saveSandboxToken(sandbox, { realmId: '2222222222222222', accessToken: 'next', refreshToken: 'rot', expiresAt: '2030-01-01T00:00:00.000Z' }, '9130349321543166');
  const update = sandbox.ops.find((op) => op.op === 'update');
  assert.deepEqual(update?.filters, [
    ['id', 's1'],
    ['environment', 'sandbox'],
  ]);
  assert.equal(sandbox.store[0].access_token, 'next');

  const loaded = await loadSandboxToken(sandbox, '2222222222222222');
  assert.equal(loaded?.accessToken, 'next');
  const hidden = await loadSandboxToken(production, '9130349321543166');
  assert.equal(hidden, null);

  const auditDb = fakeDb([]);
  await insertQboAudit(auditDb, {
    actor: 'brighton',
    tool: 'qbo_journal_entry',
    requestId: 'retry-key-1',
    dryRun: false,
    confirmed: true,
    ok: true,
    refused: false,
    realmId: '222',
    environment: 'sandbox',
    status: 'ok',
    entity: 'JournalEntry',
    payload: { amount: 1 },
    qboResponse: { JournalEntry: { Id: '9' } },
    qboIds: { id: '9' },
    error: null,
    reason: null,
  });
  assert.equal(auditDb.store[0].tool, 'qbo_journal_entry');
  assert.equal((auditDb.store[0].qbo_ids as { id: string }).id, '9');
  assert.equal(auditDb.store[0].actor, 'brighton');
  assert.equal(auditDb.store[0].status, 'ok');
  assert.equal(auditDb.store[0].environment, 'sandbox');
});

test('deposit confirm posts payment 39649 when unapplied is exactly 200 and refuses any other amount', async () => {
  const posts: string[] = [];
  const fetchFor = (unapplied: number): typeof fetch => async (_url, init) => {
    if (!init?.body) {
      return json({ Payment: { Id: '39649', TotalAmt: 2835.81, UnappliedAmt: unapplied, DepositToAccountRef: { value: '36' } } });
    }
    posts.push('post');
    const body = JSON.parse(String(init.body)) as { Line: Array<{ allowUnapplied?: unknown }> };
    assert.equal('allowUnapplied' in body.Line[0], false);
    return json({ Deposit: { Id: '9', SyncToken: '0', TotalAmt: 2835.81, Line: body.Line } });
  };
  const deps = {
    env: SANDBOX,
    productionRealmId: '9130349321543166',
    accessToken: 'tok',
    audit: async () => {},
  };
  const withAllowance = {
    confirm: true,
    batchId: 'bank-1123',
    depositToAccountId: '29',
    txnDate: '2026-11-23',
    lines: [{ amount: 2835.81, paymentId: '39649', allowUnapplied: 200 }],
  };
  const posted = await runQboWrite('qbo_deposit', withAllowance, { ...deps, fetchImpl: fetchFor(200) });
  assert.equal(posted.wrote, true, posted.error);
  assert.deepEqual(posted.changes, { expectDepositUnapplied: { '39649': 200 } });
  assert.equal(posts.length, 1);
  const mismatch = await runQboWrite('qbo_deposit', withAllowance, { ...deps, fetchImpl: fetchFor(199) });
  assert.equal(mismatch.wrote, false);
  assert.match(mismatch.error || '', /Payment 39649 unapplied amount is 199, expected 200/);
  assert.equal(posts.length, 1);
  const noFlag = await runQboWrite('qbo_deposit', {
    ...withAllowance,
    lines: [{ amount: 2835.81, paymentId: '39649' }],
  }, { ...deps, fetchImpl: fetchFor(200) });
  assert.equal(noFlag.wrote, false);
  assert.match(noFlag.error || '', /Payment 39649 unapplied amount is 200/);
  assert.doesNotMatch(noFlag.error || '', /expected/);
  assert.equal(posts.length, 1);
});

test('a TxnDate-only update keeps the tax, total, and linked payment', async () => {
  const linked = [{ TxnId: '40001', TxnType: 'Payment' }];
  const line = { Id: '1', Amount: 100, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, Qty: 1, UnitPrice: 100, TaxCodeRef: { value: 'TAX' } } };
  const invoice = {
    Id: '39170',
    SyncToken: '4',
    TxnDate: '2026-11-01',
    TotalAmt: 108.75,
    LinkedTxn: linked,
    Line: [line],
    TxnTaxDetail: { TxnTaxCodeRef: { value: '3' }, TotalTax: 8.75, TaxLine: [{ TaxLineDetail: { TaxRateRef: { value: '3' }, NetAmountTaxable: 100 } }] },
  };
  const posts: Record<string, unknown>[] = [];
  const fetchFor = (savedTax: number, savedLinked = linked) => async (_url: unknown, init?: RequestInit) => {
    if (!init?.body) return json({ Invoice: invoice });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    posts.push(body);
    return json({ Invoice: { ...invoice, SyncToken: '5', TxnDate: '2026-11-02', TotalAmt: 108.75, TxnTaxDetail: { ...invoice.TxnTaxDetail, TotalTax: savedTax }, LinkedTxn: savedLinked } });
  };
  const deps = { env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', audit: async () => {} };
  const call = { id: '39170', syncToken: '4', txnDate: '2026-11-02', expectedTotal: 108.75, expectedTotalTax: 8.75, confirm: true, batchId: 'date-39170' };
  const result = await runQboWrite('qbo_invoice', call, { ...deps, fetchImpl: fetchFor(8.75) as typeof fetch });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(posts[0], { Id: '39170', SyncToken: '4', sparse: true, TxnDate: '2026-11-02' });
  assert.equal('TxnTaxDetail' in posts[0], false);
  const saved = result.qbo as { TotalAmt: number; TxnTaxDetail: { TotalTax: number }; LinkedTxn: unknown };
  assert.equal(saved.TotalAmt, 108.75);
  assert.equal(saved.TxnTaxDetail.TotalTax, 8.75);
  assert.deepEqual(saved.LinkedTxn, linked);
  await assert.rejects(
    () => runQboWrite('qbo_invoice', { ...call, expectedTotal: 100 }, { ...deps, fetchImpl: fetchFor(8.75) as typeof fetch }),
    /TotalAmt is 108.75/
  );
  await assert.rejects(
    () => runQboWrite('qbo_invoice', { ...call, expectedTotalTax: 0 }, { ...deps, fetchImpl: fetchFor(8.75) as typeof fetch }),
    /TotalTax is 8.75/
  );
  assert.equal(posts.length, 1);
  const changed = await runQboWrite('qbo_invoice', call, { ...deps, fetchImpl: fetchFor(9) as typeof fetch });
  assert.equal(changed.ok, false);
  assert.equal(changed.wrote, true);
  assert.match(changed.error || '', /TotalTax changed from 8.75 to 9/);
  const staleDate = await runQboWrite('qbo_invoice', call, {
    ...deps,
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      if (!init?.body) return json({ Invoice: invoice });
      return json({ Invoice: { ...invoice, SyncToken: '5', TxnDate: '2026-11-01' } });
    }) as typeof fetch,
  });
  assert.equal(staleDate.ok, false);
  assert.equal(staleDate.wrote, true);
  assert.match(staleDate.error || '', /Saved TxnDate is 2026-11-01, expected 2026-11-02/);
  const first = { TxnId: '40001', TxnType: 'Payment' };
  const second = { TxnId: '40002', TxnType: 'Payment' };
  const reordered = await runQboWrite('qbo_invoice', call, {
    ...deps,
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      if (!init?.body) return json({ Invoice: { ...invoice, LinkedTxn: [first, second] } });
      return json({ Invoice: { ...invoice, SyncToken: '5', TxnDate: '2026-11-02', LinkedTxn: [second, first] } });
    }) as typeof fetch,
  });
  assert.equal(reordered.ok, true, reordered.error);
});

test('a date-only update of invoice 4332 keeps an existing AST_TAX_OVERRIDE', async () => {
  const invoice = {
    Id: '4332',
    SyncToken: '2',
    TxnDate: '2026-10-01',
    TotalAmt: 100,
    LinkedTxn: [{ TxnId: '9001', TxnType: 'Payment' }],
    Line: [{ Id: '1', Amount: 100, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '23' }, TaxCodeRef: { value: 'TAX' } } }],
    TxnTaxDetail: {
      TxnTaxCodeRef: { value: '3' },
      TotalTax: 0,
      TaxReviewStatus: 'AST_TAX_OVERRIDE',
      TaxLine: [{ TaxLineDetail: { TaxRateRef: { value: '3' }, NetAmountTaxable: 100 } }],
    },
  };
  const fetchImpl: typeof fetch = async (_url, init) => {
    if (!init?.body) return json({ Invoice: invoice });
    return json({ Invoice: { ...invoice, SyncToken: '3', TxnDate: '2026-11-02' } });
  };
  const deps = { env: SANDBOX, productionRealmId: '9130349321543166', accessToken: 'tok', audit: async () => {}, fetchImpl };
  const result = await runQboWrite('qbo_invoice', {
    id: '4332', syncToken: '2', txnDate: '2026-11-02', expectedTotal: 100, expectedTotalTax: 0, confirm: true, batchId: 'date-4332',
  }, deps);
  assert.equal(result.ok, true, result.error);
  const freshOverride = {
    ...invoice,
    TxnTaxDetail: { ...invoice.TxnTaxDetail, TaxReviewStatus: undefined },
  };
  const introduced = await runQboWrite('qbo_invoice', {
    id: '4332', syncToken: '2', txnDate: '2026-11-02', expectedTotal: 100, expectedTotalTax: 0, confirm: true, batchId: 'date-4332',
  }, {
    ...deps,
    fetchImpl: (async (_url, init) => {
      if (!init?.body) return json({ Invoice: freshOverride });
      return json({ Invoice: { ...invoice, SyncToken: '3', TxnDate: '2026-11-02' } });
    }) as typeof fetch,
  });
  assert.equal(introduced.ok, false);
  assert.match(introduced.error || '', /became AST_TAX_OVERRIDE/);
});
