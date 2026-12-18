import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertInvoiceEditKeepsDraft,
  assertInvoiceWriteDoesNotDeliver,
  assertNoInvoicePaymentOptions,
  buildInvoiceEditInput,
  buildUnsentInvoiceCreateInput,
  createInvoiceDraftFromJob,
  editInvoice,
  invoiceCreatePaymentFieldRejected,
  parseInvoiceLineDrafts,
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

  it('refuses add, update, and remove line items', () => {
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
    const message = /Jobber's API cannot edit invoice line items; use the Jobber web UI\./;
    assert.throws(() => buildInvoiceEditInput({ addLineItems: fee, allowCardPayments: true }), message);
    assert.throws(
      () =>
        buildInvoiceEditInput({
          updateLineItems: [{ lineItemId: 'li-1', name: 'Pump', quantity: 1, unitPrice: 100 }],
        }),
      message
    );
    assert.throws(() => buildInvoiceEditInput({ removeLineItemIds: ['li-1'] }), message);
    assert.throws(() => buildInvoiceEditInput({}), /message, taxRateId/);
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
    assert.equal(input.allowClientHubCreditCardPayments, true);
    assert.equal(input.allowClientHubAchPayments, true);
    assert.equal(input.allowPartialPayments, true);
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

  it('refuses a payload with neither taxRateId nor noTax', () => {
    assert.throws(
      () =>
        buildUnsentInvoiceCreateInput({
          clientId: 'client-1',
          jobId: JOB_ID,
          subject: 'Job 8801',
          message: 'Thanks for having us out.',
          lineItems: [{ name: 'Pump', quantity: 1, unitPrice: 100, taxable: true }],
        }),
      /requires taxRateId/
    );
    assert.throws(
      () =>
        buildUnsentInvoiceCreateInput({
          clientId: 'client-1',
          jobId: JOB_ID,
          subject: 'Job 8801',
          message: 'Thanks for having us out.',
          lineItems: [{ name: 'Labor', quantity: 1, unitPrice: 100, taxable: false }],
          taxRateId: 'sd-tax',
          noTax: true,
        }),
      /cannot set both/
    );
  });

  it('omits the tax rate when noTax is explicit', () => {
    const input = buildUnsentInvoiceCreateInput({
      clientId: 'client-1',
      jobId: JOB_ID,
      subject: 'Labor only',
      message: 'Labor only. No tax.',
      lineItems: [{ name: 'Labor', quantity: 1, unitPrice: 100, taxable: false }],
      noTax: true,
      allowCardPayments: false,
    });
    assert.deepEqual(input.tax, { taxCalculationMethod: 'EXCLUSIVE' });
    assert.equal('taxRateId' in (input.tax as object), false);
    assert.equal(input.allowClientHubCreditCardPayments, false);
    assert.equal(input.allowClientHubAchPayments, true);
    assert.equal(input.allowPartialPayments, true);
    assert.equal('issuedDate' in input, false);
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
      taxRateId: 'sd-tax',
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

describe('editInvoice', () => {
  it('does not call Jobber when the caller tries to update a line', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonResponse({ errors: [{ message: 'should not be called' }] });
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
      /Jobber's API cannot edit invoice line items; use the Jobber web UI/
    );
    assert.equal(calls, 0);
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
      if (query.includes('taxRates')) {
        return jsonResponse({
          data: { taxRates: { nodes: [{ id: 'sd-tax', name: 'San Diego', label: 'San Diego (7.75%)', tax: 7.75 }] } },
        });
      }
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

    const invoice = await editInvoice({ invoiceId: INVOICE_ID, taxRateId: 'sd-tax' }, { fetchImpl, token: 'test' });
    assert.equal(invoice.invoiceNumber, '5764');
    const edit = bodies.find((body) => body.includes('invoiceEdit'));
    assert.ok(edit);
    const variables = (JSON.parse(edit) as { query: string; variables: { input: Record<string, unknown> } }).variables;
    assert.deepEqual(variables.input, { taxRateId: 'sd-tax' });
    assert.equal(variables.input.lineItemsToEdit, undefined);
    assert.ok(bodies.every((body) => !/invoiceMarkAsSent|invoiceSend|sendInvoice|invoiceCreateLineItems|invoiceEditLineItems|invoiceDeleteLineItems/.test(body)));
  });

  it('refuses an unknown taxRateId on edit_invoice before invoiceEdit', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('taxRates')) {
        return jsonResponse({ data: { taxRates: { nodes: [{ id: 'sd-tax', name: 'San Diego', tax: 7.75 }] } } });
      }
      return jsonResponse({
        data: { invoice: { ...invoiceNode(), invoiceStatus: 'awaiting_payment', issuedDate: '2026-09-01' } },
      });
    };
    await assert.rejects(
      () => editInvoice({ invoiceId: INVOICE_ID, taxRateId: 'missing-rate' }, { fetchImpl, token: 'test' }),
      /not in the Jobber tax rate list/
    );
    assert.equal(bodies.some((body) => body.includes('invoiceEdit')), false);
  });

  it('refuses taxRateId and noTax together on edit_invoice before any Jobber call', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonResponse({ errors: [{ message: 'should not be called' }] });
    };
    await assert.rejects(
      () => editInvoice({ invoiceId: INVOICE_ID, taxRateId: 'sd-tax', noTax: true }, { fetchImpl, token: 'test' }),
      /cannot set both taxRateId and noTax/
    );
    assert.equal(calls, 0);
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

    const invoice = await editInvoice(
      { invoiceId: INVOICE_ID, message: 'Thanks for having us out.' },
      { fetchImpl, token: 'test' }
    );
    assert.equal(invoice.invoiceNumber, '5897');
    assert.equal(invoice.message, 'Thanks for having us out.');
    const edit = bodies.find((body) => body.includes('invoiceEdit'));
    assert.ok(edit);
    const variables = (JSON.parse(edit) as { query: string; variables: { input: Record<string, unknown> } }).variables;
    assert.deepEqual(variables.input, { message: 'Thanks for having us out.' });
    assert.ok(bodies.every((body) => !/invoiceMarkAsSent|invoiceSend|sendInvoice/.test(body)));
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
      if (query.includes('taxRates')) {
        return jsonResponse({
          data: {
            taxRates: {
              nodes: [
                { id: 'sd-tax', name: 'San Diego', label: 'San Diego (7.75%)', tax: 7.75 },
                { id: 'riverside-tax', name: 'Riverside county', label: 'Riverside county (7.75%)', tax: 7.75 },
              ],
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
      { jobId: JOB_ID, message: 'Thanks for choosing Southern California Well Service!', noTax: true },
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
      if (query.includes('taxRates')) {
        return jsonResponse({
          data: {
            taxRates: {
              nodes: [
                { id: 'sd-tax', name: 'San Diego', label: 'San Diego (7.75%)', tax: 7.75 },
                { id: 'riverside-tax', name: 'Riverside county', label: 'Riverside county (7.75%)', tax: 7.75 },
              ],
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

  it('refuses noTax when a passed line is taxable and does not call Jobber', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonResponse({ errors: [{ message: 'should not be called' }] });
    };
    await assert.rejects(
      () =>
        createInvoiceDraftFromJob(
          {
            jobId: JOB_ID,
            message: 'Thanks for having us out.',
            noTax: true,
            lineItems: [{ name: 'Pump', quantity: 1, unitPrice: 100, taxable: true }],
          },
          { fetchImpl, token: 'test' }
        ),
      /cannot use noTax when a line is taxable \(Pump\)/
    );
    assert.equal(calls, 0);
  });

  it('refuses noTax when a copied job line is taxable and does not call invoiceCreate', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const query = (JSON.parse(body) as { query?: string }).query || '';
      if (query.includes('McpJobLinesForInvoice')) {
        return jsonResponse({
          data: {
            job: {
              id: JOB_ID,
              lineItems: { nodes: [{ name: 'Pump', quantity: 1, unitPrice: 100, taxable: true }] },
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
      return jsonResponse({ errors: [{ message: 'invoiceCreate must not be called' }] });
    };
    await assert.rejects(
      () =>
        createInvoiceDraftFromJob(
          { jobId: JOB_ID, message: 'Thanks for having us out.', noTax: true },
          { fetchImpl, token: 'test' }
        ),
      /cannot use noTax when a line is taxable \(Pump\)/
    );
    assert.ok(bodies.every((body) => !body.includes('invoiceCreate')));
  });

  it('refuses a create with no tax choice and does not call Jobber', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonResponse({ errors: [{ message: 'should not be called' }] });
    };
    await assert.rejects(
      () =>
        createInvoiceDraftFromJob(
          {
            jobId: JOB_ID,
            message: 'Thanks for having us out.',
            lineItems: [{ name: 'Pump', quantity: 1, unitPrice: 100, taxable: true }],
          },
          { fetchImpl, token: 'test' }
        ),
      /requires taxRateId/
    );
    assert.equal(calls, 0);
  });

  it('refuses an unknown taxRateId before invoiceCreate', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body || ''));
      return jsonResponse({
        data: { taxRates: { nodes: [{ id: 'sd-tax', name: 'San Diego', label: 'San Diego (7.75%)', tax: 7.75 }] } },
      });
    };
    await assert.rejects(
      () =>
        createInvoiceDraftFromJob(
          {
            jobId: JOB_ID,
            message: 'Thanks for having us out.',
            lineItems: [{ name: 'Pump', quantity: 1, unitPrice: 100, taxable: true }],
            taxRateId: 'not-a-rate',
          },
          { fetchImpl, token: 'test' }
        ),
      /not in the Jobber tax rate list/
    );
    assert.ok(bodies.some((body) => body.includes('taxRates')));
    assert.ok(bodies.every((body) => !body.includes('invoiceCreate')));
  });
});
