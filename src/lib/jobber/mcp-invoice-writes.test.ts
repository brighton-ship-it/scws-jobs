import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { JobberInvoiceSummary } from './mcp-invoices.ts';
import {
  INVOICE_CREATE_LINE_ITEMS,
  INVOICE_DELETE_LINE_ITEMS,
  INVOICE_EDIT_LINE_ITEMS,
  assertDraftInvoiceLineEdits,
  assertInvoiceEditKeepsDraft,
  assertInvoiceLineEditResult,
  assertInvoiceLineTaxIntent,
  assertInvoiceLinesMatchRequest,
  assertUnitPriceInCents,
  compareInvoiceTax,
  assertInvoiceWriteDoesNotDeliver,
  assertNoInvoicePaymentOptions,
  buildInvoiceEditInput,
  buildUnsentInvoiceCreateInput,
  createInvoiceDraftFromJob,
  editInvoice,
  INVOICE_LINE_PAGE_LIMIT,
  invoiceCreatePaymentFieldRejected,
  parseInvoiceLineDrafts,
  parseInvoiceLineUpdates,
  toInvoiceCreateLineItems,
  toInvoiceEditLineItems,
} from './mcp-invoice-writes.ts';

const INVOICE_ID = 'Z2lkOi8vSm9iYmVyL0ludm9pY2UvNTgwNg';
const JOB_ID = 'Z2lkOi8vSm9iYmVyL0pvYi84ODAx';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function invoiceNode(extra?: Record<string, unknown>) {
  return {
    id: INVOICE_ID,
    invoiceNumber: '5806',
    subject: 'Well service',
    invoiceStatus: 'awaiting_payment',
    issuedDate: '2026-09-01',
    dueDate: '2026-09-15',
    createdAt: '2026-09-01T00:00:00Z',
    clientHubUri: 'https://clienthub.getjobber.com/invoices/5806',
    jobberWebUri: 'https://secure.getjobber.com/invoices/5806',
    amounts: {
      subtotal: 17617.59,
      discountAmount: 0,
      taxAmount: 0,
      total: 17617.59,
      paymentsTotal: 0,
      invoiceBalance: 17617.59,
    },
    client: {
      id: 'client-1',
      name: 'Pat Example',
      emails: [{ address: 'pat@example.com' }],
    },
    lineItems: {
      nodes: [
        { id: 'li-pump', name: 'Pump', description: null, quantity: 1, unitPrice: 17617.59 },
        ...(extra?.lineItems as unknown[] || []),
      ],
    },
  };
}

describe('invoice write builders', () => {
  it('maps Client Hub payment settings onto InvoiceEditInput fields', () => {
    const input = buildInvoiceEditInput({
      taxRateId: 'sd-tax',
      allowCardPayments: true,
      allowAchPayments: false,
      allowPartialPayments: true,
    });
    assert.deepEqual(input, {
      taxRateId: 'sd-tax',
      allowClientHubCreditCardPayments: true,
      allowClientHubAchPayments: false,
      allowPartialPayments: true,
    });
    assert.equal('allowCardPayments' in input, false);
    assert.equal('allowAchPayments' in input, false);
    assert.equal('lineItemsToEdit' in input, false);
  });

  it('maps message onto InvoiceEditInput and allows message-only edits', () => {
    const input = buildInvoiceEditInput({
      message: 'Thanks for having us out. The service call is complete.',
    });
    assert.deepEqual(input, {
      message: 'Thanks for having us out. The service call is complete.',
    });
  });

  it('keeps line items off InvoiceEditInput', () => {
    const fee = parseInvoiceLineDrafts(
      [
        {
          name: 'Credit card processing fee (2.9%)',
          description: 'Card processing',
          quantity: 1,
          unitPrice: 510.91,
          taxable: false,
        },
      ],
      'addLineItems'
    );
    assert.deepEqual(buildInvoiceEditInput({ addLineItems: fee, allowCardPayments: true }), {
      allowClientHubCreditCardPayments: true,
    });
    assert.deepEqual(
      buildInvoiceEditInput({
        updateLineItems: [{ lineItemId: 'li-1', name: 'Pump', quantity: 1, unitPrice: 100 }],
      }),
      {}
    );
    assert.deepEqual(buildInvoiceEditInput({ removeLineItemIds: ['li-1'] }), {});
    assert.throws(() => buildInvoiceEditInput({}), /message, taxRateId/);
  });

  it('maps invoice line creates and edits onto the live input fields', () => {
    const lines = parseInvoiceLineDrafts(
      [
        {
          name: 'Goulds 25GBC',
          description: '1 HP',
          quantity: 1,
          unitPrice: 899,
          taxable: true,
          productOrServiceId: 'prod-25gbc',
          saveToProductsAndServices: false,
          optional: true,
        },
      ],
      'addLineItems'
    );
    const created = toInvoiceCreateLineItems(lines);
    assert.deepEqual(created, [
      {
        name: 'Goulds 25GBC',
        description: '1 HP',
        quantity: 1,
        unitPrice: 899,
        taxable: true,
        saveToProductsAndServices: false,
        productOrServiceId: 'prod-25gbc',
      },
    ]);
    assert.equal(JSON.stringify(created).includes('optional'), false);
    assert.equal(JSON.stringify(created).includes('requireReferralCreditToFit'), false);
    const edits = toInvoiceEditLineItems(
      parseInvoiceLineUpdates([{ lineItemId: 'li-1', unitPrice: 40, taxable: false }])
    );
    assert.deepEqual(edits, [{ lineItemId: 'li-1', unitPrice: 40, taxable: false }]);
    assert.equal(JSON.stringify(edits).includes('saveToProductsAndServices'), false);
    assert.throws(
      () => parseInvoiceLineDrafts([{ name: 'Pump', quantity: 1, unitPrice: 1, saveToProductsAndServices: true }], 'addLineItems'),
      /cannot be true/
    );
    assert.throws(
      () => parseInvoiceLineUpdates([{ lineItemId: 'li-1', category: 'PRODUCT', name: 'Pump' }]),
      /cannot be changed/
    );
    assert.doesNotThrow(() => assertInvoiceWriteDoesNotDeliver(INVOICE_CREATE_LINE_ITEMS));
    assert.doesNotThrow(() => assertInvoiceWriteDoesNotDeliver(INVOICE_EDIT_LINE_ITEMS));
    assert.doesNotThrow(() => assertInvoiceWriteDoesNotDeliver(INVOICE_DELETE_LINE_ITEMS));
    assert.equal(/invoiceMarkAsSent|issuedDate|requireReferralCreditToFit/.test(INVOICE_CREATE_LINE_ITEMS), false);
    assert.equal(/saveToProductsAndServices/.test(INVOICE_EDIT_LINE_ITEMS), false);
  });

  it('builds an unsent invoice create from a job', () => {
    const input = buildUnsentInvoiceCreateInput({
      clientId: 'client-1',
      jobId: JOB_ID,
      subject: 'Job 8801',
      message: 'Thanks for having us out. The service call is complete.',
      lineItems: [{ name: 'Pump', quantity: 1, unitPrice: 100, taxable: true }],
      taxRateId: 'sd-tax',
    });
    assert.equal(input.clientId, 'client-1');
    assert.equal(input.jobId, JOB_ID);
    assert.equal(input.message, 'Thanks for having us out. The service call is complete.');
    assert.deepEqual(input.tax, { taxCalculationMethod: 'EXCLUSIVE', taxRateId: 'sd-tax' });
    assert.deepEqual(input.dueDetails, {});
    assert.equal('taxRateId' in input, false);
    assert.equal('issuedDate' in input, false);
    assert.equal(JSON.stringify(input).includes('invoiceMarkAsSent'), false);
    assert.deepEqual(input.lineItems, [
      { name: 'Pump', quantity: 1, unitPrice: 100, taxable: true },
    ]);
  });

  it('maps card, ACH, and partial payment onto the create input and keeps the draft unissued', () => {
    const input = buildUnsentInvoiceCreateInput({
      clientId: 'client-1',
      jobId: JOB_ID,
      subject: 'Job 8801',
      message: 'Payment is due upon receipt.',
      lineItems: [
        { name: 'Pump', quantity: 1, unitPrice: 100, taxable: true },
        { name: 'Labor', quantity: 1, unitPrice: 50, taxable: false },
      ],
      taxRateId: 'riverside-tax',
      allowCardPayments: true,
      allowAchPayments: true,
      allowPartialPayments: false,
    });
    assert.deepEqual(input.tax, { taxCalculationMethod: 'EXCLUSIVE', taxRateId: 'riverside-tax' });
    assert.equal(input.allowClientHubCreditCardPayments, true);
    assert.equal(input.allowClientHubAchPayments, true);
    assert.equal(input.allowPartialPayments, false);
    assert.equal('taxRateId' in input, false);
    assert.equal('issuedDate' in input, false);
    assert.equal('allowCardPayments' in input, false);
    assert.deepEqual(input.lineItems, [
      { name: 'Pump', quantity: 1, unitPrice: 100, taxable: true },
      { name: 'Labor', quantity: 1, unitPrice: 50, taxable: false },
    ]);
  });

  it('names a payment field Jobber rejected on InvoiceCreateInput', () => {
    const message =
      'Variable $input of type InvoiceCreateInput! was provided invalid value for allowPartialPayments (Field is not defined on InvoiceCreateInput)';
    assert.equal(invoiceCreatePaymentFieldRejected(message), 'allowPartialPayments');
    assert.equal(
      invoiceCreatePaymentFieldRejected(
        'Variable $input of type InvoiceCreateInput! was provided invalid value for taxRateId (Field is not defined on InvoiceCreateInput)'
      ),
      null
    );
  });

  it('requires a non-empty client message on create', () => {
    assert.throws(
      () =>
        buildUnsentInvoiceCreateInput({
          clientId: 'client-1',
          jobId: JOB_ID,
          subject: 'Job 8801',
          message: '   ',
          lineItems: [{ name: 'Pump', quantity: 1, unitPrice: 100, taxable: true }],
        }),
      /message is required/
    );
  });

  it('omits saveToProductsAndServices, which InvoiceCreationLineItemInput does not define', () => {
    const lines = parseInvoiceLineDrafts(
      [
        {
          name: 'Goulds 25GBC',
          description: '1 HP',
          quantity: 1,
          unitPrice: 899,
          taxable: true,
          productOrServiceId: 'prod-25gbc',
          saveToProductsAndServices: false,
          optional: true,
          recommended: true,
        },
      ],
      'lineItems'
    );
    const input = buildUnsentInvoiceCreateInput({
      clientId: 'client-1',
      jobId: JOB_ID,
      subject: 'Job 8801',
      message: 'Thanks for choosing Southern California Well Service!',
      lineItems: lines,
    });
    assert.deepEqual(input.lineItems, [
      {
        name: 'Goulds 25GBC',
        description: '1 HP',
        quantity: 1,
        unitPrice: 899,
        taxable: true,
      },
    ]);
    const wire = JSON.stringify(input.lineItems);
    assert.equal(wire.includes('saveToProductsAndServices'), false);
    assert.equal(wire.includes('productOrServiceId'), false);
    assert.equal(wire.includes('optional'), false);
  });

  it('allows payment settings and still rejects send, record, and collect', () => {
    assert.doesNotThrow(() =>
      assertNoInvoicePaymentOptions({
        allowCardPayments: true,
        allowAchPayments: true,
        allowPartialPayments: false,
      })
    );
    assert.throws(
      () => assertNoInvoicePaymentOptions({ recordPayment: true, collectPayment: 10 }),
      /cannot send, mark sent, record, or collect/
    );
    assert.throws(
      () => assertInvoiceWriteDoesNotDeliver('mutation { invoiceMarkAsSent(id: "x") { invoice { id } } }'),
      /cannot send/
    );
  });
});

function draftInvoice(extra?: Record<string, unknown>) {
  return {
    ...invoiceNode(),
    invoiceNumber: '6165',
    invoiceStatus: 'draft',
    issuedDate: null,
    message: 'Thanks for having us out.',
    lineItems: {
      nodes: [
        { id: 'li-pump', name: 'Pump', description: 'Existing pump', quantity: 1, unitPrice: 100, taxable: true },
        { id: 'li-labor', name: 'Labor', description: null, quantity: 2, unitPrice: 50, taxable: false },
      ],
    },
    ...extra,
  };
}

describe('editInvoice', () => {
  it('refuses line edits on an issued invoice and does not call a line mutation', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body || ''));
      return jsonResponse({
        data: {
          invoice: {
            ...invoiceNode(),
            invoiceStatus: 'awaiting_payment',
            issuedDate: '2026-09-01',
          },
        },
      });
    };
    await assert.rejects(
      () =>
        editInvoice(
          {
            invoiceId: INVOICE_ID,
            updateLineItems: [{ lineItemId: 'li-pump', name: 'Pump', quantity: 1, unitPrice: 100, taxable: true }],
          },
          { fetchImpl, token: 'test' }
        ),
      /only an unsent draft can change lines/
    );
    assert.equal(
      bodies.some((body) => /invoiceEdit|invoiceCreateLineItems|invoiceEditLineItems|invoiceDeleteLineItems/.test(body)),
      false
    );
  });

  it('refuses tax and payment edits on an unissued draft and does not call invoiceEdit', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('invoice(id:')) {
        return jsonResponse({
          data: {
            invoice: {
              ...invoiceNode(),
              invoiceNumber: '6165',
              invoiceStatus: 'draft',
              issuedDate: null,
            },
          },
        });
      }
      return jsonResponse({ errors: [{ message: 'invoiceEdit must not be called' }] });
    };
    await assert.rejects(
      () => editInvoice({ invoiceId: INVOICE_ID, taxRateId: 'sd-tax', allowCardPayments: true }, { fetchImpl, token: 'test' }),
      /Refusing to change taxRateId, allowCardPayments on unissued invoice/
    );
    assert.equal(bodies.some((body) => body.includes('invoiceEdit')), false);
    assert.throws(
      () => assertInvoiceEditKeepsDraft({ invoiceNumber: '6165', issuedDate: null }, { allowPartialPayments: true }),
      /allowPartialPayments/
    );
  });

  it('sends invoiceEdit with taxRateId only after the invoice is already issued', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('mutation') && query.includes('invoiceEdit')) {
        return jsonResponse({
          data: {
            invoiceEdit: {
              invoice: { id: INVOICE_ID, invoiceNumber: '5764', invoiceStatus: 'draft' },
              userErrors: [],
            },
          },
        });
      }
      if (query.includes('invoice(id:')) {
        return jsonResponse({ data: { invoice: { ...invoiceNode(), invoiceNumber: '5764', invoiceStatus: 'draft' } } });
      }
      return jsonResponse({ errors: [{ message: `unexpected ${query.slice(0, 80)}` }] });
    };

    const edited = await editInvoice({ invoiceId: INVOICE_ID, taxRateId: 'sd-tax' }, { fetchImpl, token: 'test' });
    assert.equal(edited.invoice.invoiceNumber, '5764');
    assert.equal(edited.allowTaxChange, false);
    const edit = bodies.find((body) => body.includes('invoiceEdit'));
    assert.ok(edit);
    const variables = (JSON.parse(edit) as { query: string; variables: { input: Record<string, unknown> } }).variables;
    assert.deepEqual(variables.input, { taxRateId: 'sd-tax' });
    assert.equal(variables.input.lineItemsToEdit, undefined);
    assert.ok(bodies.every((body) => !/invoiceMarkAsSent|invoiceSend|sendInvoice|invoiceCreateLineItems|invoiceEditLineItems|invoiceDeleteLineItems/.test(body)));
  });

  it('sends invoiceEdit with message only and does not mark the invoice sent', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('mutation') && query.includes('invoiceEdit')) {
        return jsonResponse({
          data: {
            invoiceEdit: {
              invoice: {
                id: INVOICE_ID,
                invoiceNumber: '5897',
                invoiceStatus: 'draft',
                message: 'Thanks for having us out.',
              },
              userErrors: [],
            },
          },
        });
      }
      if (query.includes('invoice(id:')) {
        return jsonResponse({
          data: {
            invoice: {
              ...invoiceNode(),
              invoiceNumber: '5897',
              invoiceStatus: 'draft',
              issuedDate: null,
              message: 'Thanks for having us out.',
            },
          },
        });
      }
      return jsonResponse({ errors: [{ message: `unexpected ${query.slice(0, 80)}` }] });
    };

    const edited = await editInvoice(
      { invoiceId: INVOICE_ID, message: 'Thanks for having us out.' },
      { fetchImpl, token: 'test' }
    );
    assert.equal(edited.invoice.invoiceNumber, '5897');
    assert.equal(edited.invoice.message, 'Thanks for having us out.');
    const edit = bodies.find((body) => body.includes('invoiceEdit'));
    assert.ok(edit);
    const variables = (JSON.parse(edit) as { query: string; variables: { input: Record<string, unknown> } }).variables;
    assert.deepEqual(variables.input, { message: 'Thanks for having us out.' });
    assert.ok(bodies.every((body) => !/invoiceMarkAsSent|invoiceSend|sendInvoice/.test(body)));
  });

  it('adds, edits, and deletes lines on an unsent draft and re-reads them', async () => {
    const bodies: string[] = [];
    let reads = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('invoiceCreateLineItems')) {
        return jsonResponse({
          data: { invoiceCreateLineItems: { createdLineItems: [{ id: 'li-fee', name: 'Fee' }], userErrors: [] } },
        });
      }
      if (query.includes('invoiceEditLineItems')) {
        return jsonResponse({
          data: { invoiceEditLineItems: { modifiedLineItems: [{ id: 'li-pump', name: 'Pump revised' }], userErrors: [] } },
        });
      }
      if (query.includes('invoiceDeleteLineItems')) {
        return jsonResponse({
          data: { invoiceDeleteLineItems: { deletedLineItems: [{ id: 'li-labor', name: 'Labor' }], userErrors: [] } },
        });
      }
      if (query.includes('invoiceEdit(')) {
        return jsonResponse({ errors: [{ message: 'invoiceEdit must not run for a line-only edit' }] });
      }
      if (query.includes('invoice(id:')) {
        reads += 1;
        const after = reads > 1;
        return jsonResponse({
          data: {
            invoice: draftInvoice(
              after
                ? {
                    lineItems: {
                      nodes: [
                        {
                          id: 'li-pump',
                          name: 'Pump revised',
                          description: 'Existing pump',
                          quantity: 1,
                          unitPrice: 80,
                          taxable: true,
                        },
                        {
                          id: 'li-fee',
                          name: '1MS',
                          description: '1 Man service',
                          quantity: 1,
                          unitPrice: 10,
                          taxable: false,
                        },
                      ],
                    },
                  }
                : undefined
            ),
          },
        });
      }
      return jsonResponse({ errors: [{ message: `unexpected ${query.slice(0, 80)}` }] });
    };

    const edited = await editInvoice(
      {
        invoiceId: INVOICE_ID,
        addLineItems: [
          {
            name: '1MS',
            description: '1 Man service',
            quantity: 1,
            unitPrice: 10,
            taxable: false,
            productOrServiceId: 'prod-fee',
          },
        ],
        updateLineItems: [{ lineItemId: 'li-pump', name: 'Pump revised', unitPrice: 80 }],
        removeLineItemIds: ['li-labor'],
      },
      { fetchImpl, token: 'test' }
    );
    assert.equal(edited.invoice.invoiceStatus, 'draft');
    assert.equal(edited.invoice.issuedDate, null);
    assert.equal(edited.allowTaxChange, false);
    assert.equal(edited.taxBefore, 0);
    assert.equal(edited.taxAfter, 0);
    assert.equal(edited.taxDropped, false);
    assert.deepEqual(
      edited.invoice.lineItems?.map((line) => line.id),
      ['li-pump', 'li-fee']
    );
    const operations = bodies.map((body) => {
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('invoiceCreateLineItems')) return 'create';
      if (query.includes('invoiceEditLineItems')) return 'edit';
      if (query.includes('invoiceDeleteLineItems')) return 'delete';
      if (query.includes('invoice(id:')) return 'read';
      return query.slice(0, 40);
    });
    assert.deepEqual(operations, ['read', 'create', 'edit', 'delete', 'read']);
    const create = JSON.parse(bodies[1]) as { variables: { input: Record<string, unknown> } };
    assert.deepEqual(create.variables.input, {
      lineItems: [
        {
          name: '1MS',
          description: '1 Man service',
          quantity: 1,
          unitPrice: 10,
          taxable: false,
          saveToProductsAndServices: false,
          productOrServiceId: 'prod-fee',
        },
      ],
    });
    const edit = JSON.parse(bodies[2]) as { variables: { input: { lineItems: Array<Record<string, unknown>> } } };
    assert.deepEqual(edit.variables.input.lineItems, [{ lineItemId: 'li-pump', name: 'Pump revised', unitPrice: 80 }]);
    assert.equal(JSON.stringify(edit.variables).includes('saveToProductsAndServices'), false);
    const remove = JSON.parse(bodies[3]) as { variables: { input: Record<string, unknown> } };
    assert.deepEqual(remove.variables.input, { lineItemIds: ['li-labor'] });
    const mutations = bodies.filter((body) => body.includes('mutation'));
    assert.ok(mutations.every((body) => !/invoiceMarkAsSent|requireReferralCreditToFit|\bissuedDate\b/.test(body)));
  });

  it('fails when a line edit leaves the draft and when the lines do not match', async () => {
    const issuedAfter = async () => {
      let reads = 0;
      const fetchImpl: typeof fetch = async (_url, init) => {
        const query = (JSON.parse(String(init?.body || '')) as { query?: string }).query || '';
        if (query.includes('invoiceEditLineItems')) {
          return jsonResponse({
            data: { invoiceEditLineItems: { modifiedLineItems: [], userErrors: [] } },
          });
        }
        reads += 1;
        return jsonResponse({
          data: {
            invoice: draftInvoice(
              reads > 1
                ? { invoiceStatus: 'awaiting_payment', issuedDate: '2026-12-16', }
                : undefined
            ),
          },
        });
      };
      await editInvoice(
        { invoiceId: INVOICE_ID, updateLineItems: [{ lineItemId: 'li-pump', unitPrice: 80 }] },
        { fetchImpl, token: 'test' }
      );
    };
    await assert.rejects(issuedAfter, /no longer an unsent draft after a line-item edit/);

    let reads = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const query = (JSON.parse(String(init?.body || '')) as { query?: string }).query || '';
      if (query.includes('invoiceEditLineItems')) {
        return jsonResponse({ data: { invoiceEditLineItems: { modifiedLineItems: [], userErrors: [] } } });
      }
      reads += 1;
      return jsonResponse({ data: { invoice: draftInvoice() } });
    };
    await assert.rejects(
      () =>
        editInvoice(
          { invoiceId: INVOICE_ID, updateLineItems: [{ lineItemId: 'li-pump', unitPrice: 80 }] },
          { fetchImpl, token: 'test' }
        ),
      /unitPrice is 100/
    );
    assert.ok(reads >= 2);
  });

  it('does not send line mutations when the edit would remove every line or names a missing id', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const query = (JSON.parse(String(init?.body || '')) as { query?: string }).query || '';
      calls.push(query.includes('invoice(id:') ? 'read' : 'mutation');
      return jsonResponse({ data: { invoice: draftInvoice() } });
    };
    await assert.rejects(
      () =>
        editInvoice(
          { invoiceId: INVOICE_ID, removeLineItemIds: ['li-pump', 'li-labor'] },
          { fetchImpl, token: 'test' }
        ),
      /Refusing to delete every line item/
    );
    await assert.rejects(
      () =>
        editInvoice(
          { invoiceId: INVOICE_ID, updateLineItems: [{ lineItemId: 'missing', name: 'Nope' }] },
          { fetchImpl, token: 'test' }
        ),
      /not on invoice 6165/
    );
    assert.deepEqual(calls, ['read', 'read']);
  });

  it('does not send line mutations when invoiceEdit issues the draft first', async () => {
    const bodies: string[] = [];
    let reads = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('invoiceCreateLineItems') || query.includes('invoiceEditLineItems')) {
        return jsonResponse({ errors: [{ message: 'line mutation must not run' }] });
      }
      if (query.includes('invoiceEdit(')) {
        return jsonResponse({
          data: {
            invoiceEdit: {
              invoice: { id: INVOICE_ID, invoiceNumber: '6165', invoiceStatus: 'awaiting_payment' },
              userErrors: [],
            },
          },
        });
      }
      reads += 1;
      return jsonResponse({
        data: {
          invoice: draftInvoice(reads > 1 ? { invoiceStatus: 'awaiting_payment', issuedDate: '2026-12-16' } : undefined),
        },
      });
    };
    await assert.rejects(
      () =>
        editInvoice(
          {
            invoiceId: INVOICE_ID,
            message: 'Thanks for having us out.',
            addLineItems: [{ name: '1MS', quantity: 1, unitPrice: 10, taxable: false }],
          },
          { fetchImpl, token: 'test' }
        ),
      /no longer an unsent draft after invoiceEdit/
    );
    assert.equal(bodies.some((body) => body.includes('invoiceCreateLineItems')), false);
    assert.equal(bodies.some((body) => body.includes('invoiceEdit(')), true);
  });

  it('reports a userError and still checks that the invoice stayed a draft', async () => {
    const fetchImpl: typeof fetch = async (_url, init) => {
      const query = (JSON.parse(String(init?.body || '')) as { query?: string }).query || '';
      if (query.includes('invoiceEditLineItems')) {
        return jsonResponse({
          data: { invoiceEditLineItems: { modifiedLineItems: [], userErrors: [{ message: 'Quantity is invalid' }] } },
        });
      }
      return jsonResponse({ data: { invoice: draftInvoice() } });
    };
    await assert.rejects(
      () =>
        editInvoice(
          { invoiceId: INVOICE_ID, updateLineItems: [{ lineItemId: 'li-pump', quantity: 2 }] },
          { fetchImpl, token: 'test' }
        ),
      /Quantity is invalid[\s\S]*still an unsent draft[\s\S]*Do not retry this line edit[\s\S]*Re-read lines:[\s\S]*Pump/
    );
  });
});

describe('invoice line edit guards', () => {
  function summary(
    lineItems: JobberInvoiceSummary['lineItems'],
    extra?: Partial<JobberInvoiceSummary>
  ): JobberInvoiceSummary {
    return {
      id: INVOICE_ID,
      invoiceNumber: '6165',
      subject: null,
      message: null,
      invoiceStatus: 'draft',
      issuedDate: null,
      dueDate: null,
      createdAt: null,
      total: 100,
      balance: 100,
      amounts: {
        subtotal: 100,
        discountAmount: 0,
        taxAmount: 0,
        total: 100,
        paymentsTotal: 0,
        invoiceBalance: 100,
        balance: 100,
      },
      publicUrl: null,
      paymentUrl: null,
      jobberWebUri: null,
      taxRate: null,
      allowCardPayments: null,
      allowAchPayments: null,
      client: null,
      unpaid: false,
      overdue: false,
      lineItems,
      ...extra,
    };
  }

  const pump = { id: 'li-pump', name: 'Pump', description: 'Existing pump', quantity: 1, unitPrice: 100, taxable: true };
  const labor = { id: 'li-labor', name: 'Labor', description: null, quantity: 2, unitPrice: 50, taxable: false };

  it('refuses wiping every line, unknown ids, and edit-plus-delete', () => {
    const invoice = summary([pump, labor]);
    assert.throws(
      () => assertDraftInvoiceLineEdits(invoice, { removes: ['li-pump', 'li-labor'] }),
      /delete every line item/
    );
    assert.doesNotThrow(() =>
      assertDraftInvoiceLineEdits(invoice, { removes: ['li-pump', 'li-labor'], addCount: 1 })
    );
    assert.throws(() => assertDraftInvoiceLineEdits(invoice, { removes: ['missing'] }), /not on invoice 6165/);
    assert.throws(
      () =>
        assertDraftInvoiceLineEdits(invoice, {
          updates: [{ lineItemId: 'li-pump', name: 'X' }],
          removes: ['li-pump'],
        }),
      /cannot be edited and deleted/
    );
  });

  it('fails the re-read when the invoice left draft or a requested field did not stick', () => {
    const before = summary([pump, labor]);
    const issued = summary([pump], { invoiceStatus: 'paid', issuedDate: '2026-12-16' });
    assert.throws(
      () => assertInvoiceLineEditResult(before, issued, { removeLineItemIds: ['li-labor'] }),
      /no longer an unsent draft/
    );
    const mismatched = summary([{ ...pump, unitPrice: 100 }, labor]);
    assert.throws(
      () => assertInvoiceLineEditResult(before, mismatched, { updateLineItems: [{ lineItemId: 'li-pump', unitPrice: 80 }] }),
      /unitPrice is 100/
    );
    assert.doesNotThrow(() =>
      assertInvoiceLineEditResult(before, summary([{ ...pump, name: 'Pump revised' }, labor]), {
        updateLineItems: [{ lineItemId: 'li-pump', name: 'Pump revised' }],
      })
    );
  });

  it('refuses unit prices that are not already in cents', () => {
    assert.throws(() => assertUnitPriceInCents(1.005, 'unitPrice'), /at most 2 decimal places/);
    assert.throws(() => assertUnitPriceInCents(10.005, 'unitPrice'), /at most 2 decimal places/);
    assert.doesNotThrow(() => assertUnitPriceInCents(10.01, 'unitPrice'));
    assert.doesNotThrow(() => assertUnitPriceInCents(1, 'unitPrice'));
    assert.throws(
      () => parseInvoiceLineDrafts([{ name: 'Pump', quantity: 1, unitPrice: 1.005, taxable: true }], 'addLineItems'),
      /1\.005/
    );
    assert.throws(
      () => parseInvoiceLineUpdates([{ lineItemId: 'li-pump', unitPrice: 10.005 }]),
      /10\.005/
    );
  });

  it('refuses silent tax drops and taxable edits on a draft with no rate', () => {
    const rated = summary([pump, labor], {
      taxRate: { id: 'sd-tax', name: 'San Diego', label: 'San Diego (7.75%)', rate: 7.75 },
      amounts: {
        subtotal: 200,
        discountAmount: 0,
        taxAmount: 7.75,
        total: 207.75,
        paymentsTotal: 0,
        invoiceBalance: 207.75,
        balance: 207.75,
      },
    });
    const unrated = summary([pump, labor]);
    assert.throws(
      () => assertInvoiceLineTaxIntent(rated, { updateLineItems: [{ lineItemId: 'li-pump', taxable: false }] }),
      /taxable to non-taxable/
    );
    assert.doesNotThrow(() =>
      assertInvoiceLineTaxIntent(rated, {
        updateLineItems: [{ lineItemId: 'li-pump', taxable: false }],
        allowTaxChange: true,
      })
    );
    assert.throws(
      () =>
        assertInvoiceLineTaxIntent(rated, {
          addLineItems: [{ name: 'Gasket', quantity: 1, unitPrice: 12, taxable: false }],
        }),
      /non-taxable part/
    );
    for (const name of ['1MS', '1 Man service', 'Service call', 'Trip charge']) {
      assert.doesNotThrow(
        () =>
          assertInvoiceLineTaxIntent(unrated, {
            addLineItems: [{ name, quantity: 1, unitPrice: 200, taxable: false }],
          }),
        name
      );
    }
    assert.throws(
      () =>
        assertInvoiceLineTaxIntent(unrated, {
          addLineItems: [{ name: 'Rotary phase converter', quantity: 1, unitPrice: 400, taxable: false }],
        }),
      /Rotary phase converter/
    );
    assert.throws(
      () =>
        assertInvoiceLineTaxIntent(unrated, {
          addLineItems: [{ name: 'Drilling mud bentonite', quantity: 1, unitPrice: 20, taxable: false }],
        }),
      /Drilling mud bentonite/
    );
    assert.throws(
      () =>
        assertInvoiceLineTaxIntent(unrated, {
          addLineItems: [
            {
              name: 'Pressure tank',
              description: 'labor included',
              quantity: 1,
              unitPrice: 800,
              taxable: false,
            },
          ],
        }),
      /Pressure tank/
    );
    assert.throws(
      () =>
        assertInvoiceLineTaxIntent(unrated, {
          addLineItems: [
            {
              name: 'Pump',
              quantity: 1,
              unitPrice: 100,
              taxable: false,
              productOrServiceId: 'prod-labor',
            },
          ],
        }),
      /non-taxable part line Pump/
    );
    assert.doesNotThrow(() =>
      assertInvoiceLineTaxIntent(rated, {
        addLineItems: [{ name: 'Tank swap labor', quantity: 1, unitPrice: 150, taxable: false }],
      })
    );
    assert.doesNotThrow(() =>
      assertInvoiceLineTaxIntent(unrated, {
        addLineItems: [{ name: 'Mobilization', quantity: 1, unitPrice: 500, taxable: false }],
      })
    );
    assert.doesNotThrow(() =>
      assertInvoiceLineTaxIntent(unrated, {
        addLineItems: [{ name: '7-7/8" Air Rotary with 4.5" SDR17 PVC', quantity: 100, unitPrice: 45, taxable: false }],
      })
    );
    assert.throws(
      () =>
        assertInvoiceLineTaxIntent(rated, {
          addLineItems: [{ name: 'Pump credit', quantity: 1, unitPrice: -40, taxable: true }],
        }),
      /negative part|taxable amount would drop/
    );
    assert.throws(
      () =>
        assertInvoiceLineTaxIntent(unrated, {
          addLineItems: [{ name: 'Pump', quantity: 1, unitPrice: 80, taxable: true }],
        }),
      /no tax rate/
    );
    assert.doesNotThrow(() =>
      assertInvoiceLineTaxIntent(unrated, {
        addLineItems: [{ name: 'Pump', quantity: 1, unitPrice: 80, taxable: true }],
        allowTaxChange: true,
      })
    );
    assert.throws(
      () =>
        assertInvoiceLineTaxIntent(unrated, {
          updateLineItems: [{ lineItemId: 'li-pump', taxable: false }],
          allowTaxChange: true,
        }),
      /cannot change while invoice 6165 has no tax rate/
    );
    assert.throws(
      () => assertInvoiceLineTaxIntent(rated, { updateLineItems: [{ lineItemId: 'li-pump', unitPrice: 40 }] }),
      /taxable amount would drop/
    );
    const zeroed = summary([pump], {
      taxRate: rated.taxRate,
      amounts: { ...rated.amounts, taxAmount: 0 },
    });
    assert.throws(() => compareInvoiceTax(rated, zeroed, {}), /tax amount/);
    const acknowledged = compareInvoiceTax(rated, zeroed, { allowTaxChange: true });
    assert.equal(acknowledged.allowTaxChange, true);
    assert.equal(acknowledged.taxBefore, 7.75);
    assert.equal(acknowledged.taxAfter, 0);
    assert.equal(acknowledged.taxDropped, true);
    assert.match(acknowledged.taxCheck, /allowTaxChange was set/);
  });
});

describe('invoice line edit tax and read guards', () => {
  it('refuses a full line page or a missing taxable flag before any mutation', async () => {
    const many = Array.from({ length: INVOICE_LINE_PAGE_LIMIT }, (_, index) => ({
      id: `li-${index}`,
      name: `Line ${index}`,
      description: null,
      quantity: 1,
      unitPrice: 1,
      taxable: true,
    }));
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const query = (JSON.parse(String(init?.body || '')) as { query?: string }).query || '';
      calls.push(query.includes('mutation') ? 'mutation' : 'read');
      return jsonResponse({
        data: {
          invoice: {
            ...draftInvoice(),
            lineItems: { nodes: many },
          },
        },
      });
    };
    await assert.rejects(
      () =>
        editInvoice(
          { invoiceId: INVOICE_ID, updateLineItems: [{ lineItemId: 'li-0', name: 'Renamed' }] },
          { fetchImpl, token: 'test' }
        ),
      /40-line page limit/
    );
    assert.deepEqual(calls, ['read']);

    calls.length = 0;
    const missingTaxable: typeof fetch = async (_url, init) => {
      const query = (JSON.parse(String(init?.body || '')) as { query?: string }).query || '';
      calls.push(query.includes('mutation') ? 'mutation' : 'read');
      return jsonResponse({
        data: {
          invoice: {
            ...draftInvoice(),
            lineItems: {
              nodes: [
                { id: 'li-pump', name: 'Pump', description: null, quantity: 1, unitPrice: 100 },
                { id: 'li-labor', name: 'Labor', description: null, quantity: 1, unitPrice: 50, taxable: false },
              ],
            },
          },
        },
      });
    };
    await assert.rejects(
      () =>
        editInvoice(
          { invoiceId: INVOICE_ID, updateLineItems: [{ lineItemId: 'li-pump', name: 'Pump revised' }] },
          { fetchImpl: missingTaxable, token: 'test' }
        ),
      /did not include taxable/
    );
    assert.deepEqual(calls, ['read']);
  });

  it('says not to retry and returns the re-read lines when tax drops after the write', async () => {
    let reads = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const query = (JSON.parse(String(init?.body || '')) as { query?: string }).query || '';
      if (query.includes('invoiceEditLineItems')) {
        return jsonResponse({
          data: { invoiceEditLineItems: { modifiedLineItems: [{ id: 'li-pump', name: 'Pump revised' }], userErrors: [] } },
        });
      }
      reads += 1;
      return jsonResponse({
        data: {
          invoice: draftInvoice({
            taxRate: { id: 'sd-tax', name: 'San Diego', label: 'San Diego (7.75%)', tax: 7.75 },
            amounts: {
              ...draftInvoice().amounts,
              taxAmount: reads > 1 ? 0 : 7.75,
            },
            lineItems: {
              nodes: [
                {
                  id: 'li-pump',
                  name: reads > 1 ? 'Pump revised' : 'Pump',
                  description: 'Existing pump',
                  quantity: 1,
                  unitPrice: 100,
                  taxable: true,
                },
                { id: 'li-labor', name: 'Labor', description: null, quantity: 2, unitPrice: 50, taxable: false },
              ],
            },
          }),
        },
      });
    };
    await assert.rejects(
      () =>
        editInvoice(
          { invoiceId: INVOICE_ID, updateLineItems: [{ lineItemId: 'li-pump', name: 'Pump revised' }] },
          { fetchImpl, token: 'test' }
        ),
      /Do not retry this line edit[\s\S]*Re-read lines:[\s\S]*Pump/
    );
  });

  it('still reports the tax drop when allowTaxChange is set', async () => {
    let reads = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const query = (JSON.parse(String(init?.body || '')) as { query?: string }).query || '';
      if (query.includes('invoiceEditLineItems')) {
        return jsonResponse({
          data: { invoiceEditLineItems: { modifiedLineItems: [{ id: 'li-pump', name: 'Pump revised' }], userErrors: [] } },
        });
      }
      reads += 1;
      return jsonResponse({
        data: {
          invoice: draftInvoice({
            taxRate: { id: 'sd-tax', name: 'San Diego', label: 'San Diego (7.75%)', tax: 7.75 },
            amounts: {
              ...draftInvoice().amounts,
              taxAmount: reads > 1 ? 0 : 7.75,
            },
            lineItems: {
              nodes: [
                {
                  id: 'li-pump',
                  name: reads > 1 ? 'Pump revised' : 'Pump',
                  description: 'Existing pump',
                  quantity: 1,
                  unitPrice: 100,
                  taxable: true,
                },
                { id: 'li-labor', name: 'Labor', description: null, quantity: 2, unitPrice: 50, taxable: false },
              ],
            },
          }),
        },
      });
    };
    const edited = await editInvoice(
      {
        invoiceId: INVOICE_ID,
        allowTaxChange: true,
        updateLineItems: [{ lineItemId: 'li-pump', name: 'Pump revised' }],
      },
      { fetchImpl, token: 'test' }
    );
    assert.equal(edited.allowTaxChange, true);
    assert.equal(edited.taxBefore, 7.75);
    assert.equal(edited.taxAfter, 0);
    assert.equal(edited.taxDropped, true);
    assert.match(edited.taxCheck, /allowTaxChange was set/);
    assert.equal(edited.invoice.invoiceStatus, 'draft');
  });
});

describe('createInvoiceDraftFromJob', () => {
  it('creates with invoiceCreate and never marks sent', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('mutation') && query.includes('invoiceCreate')) {
        return jsonResponse({
          data: {
            invoiceCreate: {
              invoice: { id: INVOICE_ID, invoiceNumber: '5810', invoiceStatus: 'draft', subject: 'Job 8801' },
              userErrors: [],
            },
          },
        });
      }
      if (query.includes('job(id:')) {
        return jsonResponse({
          data: {
            job: {
              id: JOB_ID,
              jobNumber: 8801,
              title: 'Pull pump',
              jobStatus: 'active',
              client: { id: 'client-1', name: 'Pat', firstName: 'Pat' },
              property: { id: 'prop-1', address: { city: 'Ramona' } },
              noteAttachments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        });
      }
      if (query.includes('invoice(id:')) {
        return jsonResponse({
          data: {
            invoice: {
              ...invoiceNode(),
              id: INVOICE_ID,
              invoiceNumber: '5810',
              invoiceStatus: 'draft',
              issuedDate: null,
            },
          },
        });
      }
      return jsonResponse({ errors: [{ message: 'unexpected query' }] });
    };

    const result = await createInvoiceDraftFromJob(
      {
        jobId: JOB_ID,
        message: 'Thanks for having us out. The service call is complete.',
        lineItems: [{ name: 'Pump', quantity: 1, unitPrice: 100, taxable: true }],
        taxRateId: 'sd-tax',
        allowCardPayments: true,
        allowAchPayments: false,
        allowPartialPayments: true,
      },
      { fetchImpl, token: 'test' }
    );
    assert.equal(result.invoice.invoiceStatus, 'draft');
    assert.equal(result.invoice.invoiceNumber, '5810');
    assert.equal(result.invoice.jobberWebUri, 'https://secure.getjobber.com/invoices/5806');
    assert.equal(result.invoice.amounts.total, 17617.59);
    const create = JSON.parse(bodies.find((body) => body.includes('invoiceCreate')) || '{}') as {
      variables?: {
        input?: {
          jobId?: string;
          clientId?: string;
          message?: string;
          tax?: { taxCalculationMethod?: string; taxRateId?: string };
          taxRateId?: string;
          allowClientHubCreditCardPayments?: boolean;
          allowClientHubAchPayments?: boolean;
          allowPartialPayments?: boolean;
          lineItems?: Array<Record<string, unknown>>;
        };
      };
    };
    assert.equal(create.variables?.input?.jobId, JOB_ID);
    assert.equal(create.variables?.input?.clientId, 'client-1');
    assert.equal(create.variables?.input?.message, 'Thanks for having us out. The service call is complete.');
    assert.deepEqual(create.variables?.input?.tax, { taxCalculationMethod: 'EXCLUSIVE', taxRateId: 'sd-tax' });
    assert.equal(create.variables?.input?.taxRateId, undefined);
    assert.equal(create.variables?.input?.allowClientHubCreditCardPayments, true);
    assert.equal(create.variables?.input?.allowClientHubAchPayments, false);
    assert.equal(create.variables?.input?.allowPartialPayments, true);
    assert.equal('issuedDate' in (create.variables?.input || {}), false);
    assert.deepEqual(create.variables?.input?.lineItems, [
      { name: 'Pump', quantity: 1, unitPrice: 100, taxable: true },
    ]);
    assert.ok(bodies.every((body) => !/invoiceMarkAsSent|invoiceSend|saveToProductsAndServices/.test(body)));
  });

  it('copies job lines onto an unsent draft without saveToProductsAndServices', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('mutation') && query.includes('invoiceCreate')) {
        return jsonResponse({
          data: {
            invoiceCreate: {
              invoice: { id: INVOICE_ID, invoiceNumber: '5811', invoiceStatus: 'draft', subject: 'Pull pump' },
              userErrors: [],
            },
          },
        });
      }
      if (query.includes('McpJobLinesForInvoice')) {
        return jsonResponse({
          data: {
            job: {
              id: JOB_ID,
              lineItems: {
                nodes: [
                  {
                    name: 'Pump pull',
                    description: 'Evaluate the pumping system',
                    quantity: 1,
                    unitPrice: 600,
                    taxable: false,
                  },
                ],
              },
            },
          },
        });
      }
      if (query.includes('job(id:') || query.includes('McpJobById')) {
        return jsonResponse({
          data: {
            job: {
              id: JOB_ID,
              jobNumber: 8801,
              title: 'Pull pump',
              jobStatus: 'active',
              client: { id: 'client-1', name: 'Pat', firstName: 'Pat' },
              property: { id: 'prop-1', address: { city: 'Ramona' } },
              noteAttachments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        });
      }
      if (query.includes('invoice(id:')) {
        return jsonResponse({
          data: {
            invoice: {
              ...invoiceNode(),
              id: INVOICE_ID,
              invoiceNumber: '5811',
              invoiceStatus: 'draft',
              issuedDate: null,
            },
          },
        });
      }
      return jsonResponse({ errors: [{ message: 'unexpected query' }] });
    };

    const result = await createInvoiceDraftFromJob(
      { jobId: JOB_ID, message: 'Thanks for choosing Southern California Well Service!' },
      { fetchImpl, token: 'test' }
    );
    assert.equal(result.invoice.invoiceNumber, '5811');
    assert.equal(result.invoice.invoiceStatus, 'draft');
    const create = JSON.parse(bodies.find((body) => body.includes('invoiceCreate')) || '{}') as {
      variables?: { input?: { issuedDate?: string; lineItems?: Array<Record<string, unknown>> } };
    };
    assert.equal(create.variables?.input?.issuedDate, undefined);
    assert.deepEqual(create.variables?.input?.lineItems, [
      {
        name: 'Pump pull',
        description: 'Evaluate the pumping system',
        quantity: 1,
        unitPrice: 600,
        taxable: false,
      },
    ]);
    assert.ok(bodies.every((body) => !/saveToProductsAndServices|invoiceMarkAsSent|invoiceSend/.test(body)));
  });

  it('drops a payment field Jobber does not define and retries the unissued create', async () => {
    const creates: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('mutation') && query.includes('invoiceCreate')) {
        const input = (JSON.parse(body) as { variables?: { input?: Record<string, unknown> } }).variables?.input || {};
        creates.push(input);
        if ('allowPartialPayments' in input) {
          return jsonResponse({
            errors: [
              {
                message:
                  'Variable $input of type InvoiceCreateInput! was provided invalid value for allowPartialPayments (Field is not defined on InvoiceCreateInput)',
              },
            ],
          });
        }
        return jsonResponse({
          data: {
            invoiceCreate: {
              invoice: { id: INVOICE_ID, invoiceNumber: '9001', invoiceStatus: 'draft' },
              userErrors: [],
            },
          },
        });
      }
      if (query.includes('job(id:')) {
        return jsonResponse({
          data: {
            job: {
              id: JOB_ID,
              jobNumber: 8801,
              title: 'Pull pump',
              jobStatus: 'active',
              client: { id: 'client-1', name: 'Pat', firstName: 'Pat' },
              property: { id: 'prop-1', address: { city: 'Ramona' } },
              noteAttachments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        });
      }
      if (query.includes('invoice(id:')) {
        return jsonResponse({
          data: {
            invoice: {
              ...invoiceNode(),
              invoiceNumber: '9001',
              invoiceStatus: 'draft',
              issuedDate: null,
              amounts: { ...invoiceNode().amounts, taxAmount: 7.75, total: 107.75 },
            },
          },
        });
      }
      return jsonResponse({ errors: [{ message: 'unexpected query' }] });
    };

    const result = await createInvoiceDraftFromJob(
      {
        jobId: JOB_ID,
        message: 'Thanks for having us out.',
        lineItems: [{ name: 'Pump', quantity: 1, unitPrice: 100, taxable: true }],
        taxRateId: 'riverside-tax',
        allowCardPayments: true,
        allowPartialPayments: true,
      },
      { fetchImpl, token: 'test' }
    );
    assert.equal(result.invoice.invoiceStatus, 'draft');
    assert.equal(result.invoice.issuedDate, null);
    assert.deepEqual(result.omittedPaymentFields, ['allowPartialPayments']);
    assert.equal(creates.length, 2);
    assert.equal(creates[0].allowPartialPayments, true);
    assert.equal('allowPartialPayments' in creates[1], false);
    assert.equal(creates[1].allowClientHubCreditCardPayments, true);
    assert.deepEqual(creates[1].tax, { taxCalculationMethod: 'EXCLUSIVE', taxRateId: 'riverside-tax' });
    assert.equal('issuedDate' in creates[1], false);
    assert.equal('taxRateId' in creates[1], false);
  });
});
