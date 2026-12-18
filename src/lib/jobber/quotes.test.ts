import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertQuoteSalespersonApplied,
  assertUnsentQuoteAttributes,
  BRIGHTON_SALESPERSON_ID,
  assertDraftTaxChoice,
  assertTaxRateExists,
  buildUnsentQuoteAttributes,
  createUnsentQuote,
  fetchTaxRates,
  findBrightonSalespersonId,
  findExistingClient,
  findExistingPropertyId,
  findLiveQuoteForJob,
  isLiveQuote,
  jobberClientProperties,
  listTaxRates,
  loadJobByIdOrNumber,
  quoteCreateUsedForbiddenFields,
  resolveQuoteCreatePropertyId,
  jobberPhoneSearchTerm,
  searchClients,
  searchClientsByPhone,
  summarizeJobberSalesperson,
  toJobberLineItems,
} from './quotes.ts';

const PROPERTY = { id: 'prop-1', address: { street1: '100 Oak Rd', city: 'Ramona' } };

const CLIENT = {
  id: 'client-1',
  name: 'Pat Example',
  emails: [{ address: 'pat@example.com' }],
  phones: [{ number: '7605550100' }],
  properties: [PROPERTY],
};

function assertPropertiesIsPropertyList(query: string) {
  assert.equal(/properties\s*\(\s*first\s*:/.test(query), false);
  assert.equal(/properties\s*\{\s*nodes/.test(query), false);
  assert.match(query, /properties\s*\{\s*id/);
}

describe('quote line items', () => {
  it('passes optional, recommended, and productOrServiceId through and keeps GP fields off the wire', () => {
    assert.deepEqual(
      toJobberLineItems([
        {
          name: 'Goulds 25GBC',
          description: '1 HP',
          quantity: 1,
          unitPrice: 899,
          taxable: true,
          optional: true,
          recommended: true,
          productOrServiceId: ' prod-25gbc ',
          sku: '25GBC',
          unitCost: 410,
        },
      ]),
      [
        {
          name: 'Goulds 25GBC',
          description: '1 HP',
          quantity: 1,
          unitPrice: 899,
          taxable: true,
          saveToProductsAndServices: false,
          optional: true,
          recommended: true,
          productOrServiceId: 'prod-25gbc',
        },
      ]
    );
  });

  it('omits optional line fields when the caller did not set them', () => {
    const [line] = toJobberLineItems([{ name: 'BT2', quantity: 1, unitPrice: 600, taxable: false }]);
    assert.equal('optional' in (line || {}), false);
    assert.equal('recommended' in (line || {}), false);
    assert.equal('productOrServiceId' in (line || {}), false);
    assert.equal('sku' in (line || {}), false);
    assert.equal('unitCost' in (line || {}), false);
  });
});

describe('tax rates', () => {
  it('surfaces GraphQL errors instead of an empty list', async () => {
    const fetchImpl: typeof fetch = async () =>
      jsonResponse({ errors: [{ message: "Cannot query field 'label' on type 'TaxRate'" }] });
    await assert.rejects(() => fetchTaxRates({ fetchImpl, token: 'test' }), /label/);
  });

  it('filters list_tax_rates by label and maps tax to rate', async () => {
    const fetchImpl: typeof fetch = async () =>
      jsonResponse({
        data: {
          taxRates: {
            nodes: [
              {
                id: 'sd-tax',
                name: 'San Diego Tax',
                label: 'San Diego Tax (7.75%)',
                tax: 7.75,
                default: true,
                description: 'San Diego County',
              },
              {
                id: 'riv-tax',
                name: 'Riverside',
                label: 'Riverside (8.75%)',
                tax: 8.75,
                default: false,
              },
            ],
          },
        },
      });
    const rates = await listTaxRates('San Diego Tax (7.75%)', { fetchImpl, token: 'test' });
    assert.deepEqual(rates, [
      {
        id: 'sd-tax',
        name: 'San Diego Tax',
        label: 'San Diego Tax (7.75%)',
        rate: 7.75,
        default: true,
      },
    ]);
    const query = '';
    const bodies: string[] = [];
    const recording: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body || ''));
      return fetchImpl(_url, init);
    };
    await listTaxRates(query, { fetchImpl: recording, token: 'test' });
    assert.match((JSON.parse(bodies[0] || '{}') as { query?: string }).query || '', /label/);
    assert.match((JSON.parse(bodies[0] || '{}') as { query?: string }).query || '', /\btax\b/);
    assert.match((JSON.parse(bodies[0] || '{}') as { query?: string }).query || '', /default/);
  });
});

describe('unsent quote attributes', () => {
  it('builds attributes without transitionQuoteTo or sentAt', () => {
    const attributes = buildUnsentQuoteAttributes({
      clientId: 'client-1',
      propertyId: 'prop-1',
      title: 'Pull well pump and evaluate',
      message: 'Proposal to pull the well pump and evaluate the pumping system.',
      salespersonId: 'brighton-1',
      taxRateId: 'sd-tax',
    });
    assert.equal(attributes.clientId, 'client-1');
    assert.equal(attributes.propertyId, 'prop-1');
    assert.equal(attributes.taxRateId, 'sd-tax');
    assert.equal(attributes.salespersonId, 'brighton-1');
    assert.equal(attributes.allowClientHubCreditCardPayments, true);
    assert.equal(attributes.allowClientHubAchPayments, true);
    const withPayments = buildUnsentQuoteAttributes({
      clientId: 'client-1',
      propertyId: 'prop-1',
      title: 'Pull well pump and evaluate',
      message: 'Proposal to pull the well pump and evaluate the pumping system.',
      taxRateId: 'sd-tax',
      allowCardPayments: true,
      allowAchPayments: false,
    });
    assert.equal(withPayments.taxRateId, 'sd-tax');
    assert.equal(withPayments.allowClientHubCreditCardPayments, true);
    assert.equal(withPayments.allowClientHubAchPayments, false);
    assert.equal('allowPartialPayments' in withPayments, false);
    assert.ok(!('transitionQuoteTo' in withPayments));
    assert.ok(!('transitionQuoteTo' in attributes));
    assert.ok(!('sentAt' in attributes));
    assertUnsentQuoteAttributes(attributes);
  });

  it('requires propertyId unless a single client property can be defaulted', () => {
    assert.equal(resolveQuoteCreatePropertyId('prop-given', [{ id: 'prop-a' }, { id: 'prop-b' }]), 'prop-given');
    assert.equal(resolveQuoteCreatePropertyId(undefined, [PROPERTY]), 'prop-1');
    assert.throws(
      () => resolveQuoteCreatePropertyId(undefined, []),
      /propertyId is required: this client has no properties/
    );
    assert.throws(
      () => resolveQuoteCreatePropertyId(undefined, [{ id: 'prop-a' }, { id: 'prop-b' }]),
      /propertyId is required: this client has 2 properties/
    );
    assert.throws(
      () =>
        buildUnsentQuoteAttributes({
          clientId: 'client-1',
          title: 'Pull well pump and evaluate',
          message: 'Proposal to pull the well pump and evaluate the pumping system.',
        }),
      /propertyId is required/
    );
  });

  it('requires taxRateId or noTax and rejects an unknown rate before quoteCreate', async () => {
    assert.throws(() => assertDraftTaxChoice({}, 'quote'), /requires taxRateId/);
    assert.equal(assertDraftTaxChoice({ noTax: true }, 'quote'), null);
    assert.throws(() => assertDraftTaxChoice({ taxRateId: 'sd-tax', noTax: true }, 'quote'), /cannot set both/);
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body || ''));
      return jsonResponse({
        data: { taxRates: { nodes: [{ id: 'sd-tax', name: 'San Diego', label: 'San Diego (7.75%)', tax: 7.75 }] } },
      });
    };
    await assert.rejects(
      () =>
        createUnsentQuote(
          {
            clientId: 'client-1',
            propertyId: 'prop-1',
            title: 'Pull well pump and evaluate',
            message: 'Proposal to pull the well pump and evaluate the pumping system.',
            lineItems: [{ name: 'BT2', quantity: 1, unitPrice: 600, taxable: false }],
            taxRateId: 'missing-rate',
          },
          { fetchImpl, token: 'test' }
        ),
      /not in the Jobber tax rate list/
    );
    assert.ok(bodies.every((body) => !body.includes('quoteCreate')));
    await assertTaxRateExists('sd-tax', { fetchImpl, token: 'test' });
  });

  it('reuses the tax rate list for a few seconds', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonResponse({
        data: { taxRates: { nodes: [{ id: 'sd-tax', name: 'San Diego', tax: 7.75 }] } },
      });
    };
    const deps = { fetchImpl, token: 'cache-test' };
    const first = await fetchTaxRates(deps);
    const second = await fetchTaxRates(deps);
    assert.equal(first[0]?.id, 'sd-tax');
    assert.equal(second[0]?.id, 'sd-tax');
    assert.equal(calls, 1);
  });

  it('does not cache a failed tax rate list fetch', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ errors: [{ message: 'throttled' }] });
      return jsonResponse({ data: { taxRates: { nodes: [{ id: 'sd-tax', name: 'San Diego', tax: 7.75 }] } } });
    };
    const deps = { fetchImpl, token: 'fail-cache' };
    await assert.rejects(() => fetchTaxRates(deps), /throttled/);
    const rates = await fetchTaxRates(deps);
    assert.equal(rates[0]?.id, 'sd-tax');
    assert.equal(calls, 2);
  });

  it('throws if someone tries to send the quote', () => {
    assert.throws(
      () => assertUnsentQuoteAttributes({ clientId: 'x', transitionQuoteTo: 'sent' }),
      /transitionQuoteTo/
    );
  });

  it('refuses to put GP FLAG math on the client-facing message', async () => {
    await assert.rejects(
      () =>
        createUnsentQuote(
          {
            clientId: 'client-1',
            title: 'Replace pressure tank — FLAG under 60% GP',
            message: 'FLAG PM260 street $1370 vs cost $616.50 = 55% GP (60% would be $1541 — not applied)',
            lineItems: [{ name: '86-gal Promax PM260', quantity: 1, unitPrice: 1370, taxable: false }],
            noTax: true,
          },
          {
            fetchImpl: async () =>
              new Response(JSON.stringify({ data: {} }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
            token: 'test',
          }
        ),
      /Customer-facing quote message must not contain GP FLAG/
    );
  });
});

describe('live quote reuse', () => {
  it('treats draft/sent as live and archived as dead', () => {
    assert.equal(isLiveQuote({ id: 'q1', quoteStatus: 'draft', sentAt: null }), true);
    assert.equal(isLiveQuote({ id: 'q2', quoteStatus: 'archived' }), false);
  });

  it('finds an existing live quote on the same job, including a tank swap', () => {
    const found = findLiveQuoteForJob(
      [{ id: 'q-live', title: 'Replace pressure tank (job 3266)', quoteStatus: 'draft' }],
      { jobNumber: 3266, property: { id: 'prop-1' } }
    );
    assert.equal(found?.id, 'q-live');
  });
});

describe('Jobber client search GraphQL (2025-04-16)', () => {
  it('selects properties as a Property list, not a connection', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body || ''));
      return jsonResponse({ data: { clients: { nodes: [] } } });
    };

    await searchClients('Pat Example', { fetchImpl, token: 'test' });

    const query =
      (JSON.parse(bodies.find((body) => body.includes('ClientSearch')) || '{}') as { query?: string })
        .query || '';
    assert.match(query, /ClientSearch/);
    assertPropertiesIsPropertyList(query);
    assert.match(query, /quotes\s*\(\s*first:\s*25\s*\)/);
  });

  it('searches a phone by the last 7 digits without quotes or properties', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body || ''));
      return jsonResponse({
        data: {
          clients: {
            nodes: [{ id: 'client-9', name: 'Braden Reynolds', phones: [{ number: '(760) 998-8435' }] }],
          },
        },
      });
    };
    const clients = await searchClientsByPhone('17609988435', { fetchImpl, token: 'test' });
    const body = JSON.parse(bodies[0] || '{}') as { query?: string; variables?: { searchTerm?: string } };
    assert.equal(body.variables?.searchTerm, '9988435');
    assert.equal(jobberPhoneSearchTerm('7609988435'), '9988435');
    assert.match(body.query || '', /ClientByPhone/);
    assert.equal(/quotes\s*\(/.test(body.query || ''), false);
    assert.equal(/properties/.test(body.query || ''), false);
    assert.equal(findExistingClient(clients, { phone: '7609988435' })?.id, 'client-9');
  });
});

describe('jobberClientProperties', () => {
  it('reads the live array shape and leftover connection shape', () => {
    assert.deepEqual(jobberClientProperties([PROPERTY]).map((property) => property.id), ['prop-1']);
    assert.deepEqual(
      jobberClientProperties({ nodes: [PROPERTY] }).map((property) => property.id),
      ['prop-1']
    );
    assert.deepEqual(jobberClientProperties(null), []);
  });
});

describe('Brighton salesperson default', () => {
  it('reads nested user name and email and prefers info@scwellservice.com', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body || ''));
      return jsonResponse({
        data: {
          users: {
            nodes: [
              {
                id: 'other-brighton',
                name: { full: 'Brighton Helper', first: 'Brighton', last: 'Helper' },
                email: { raw: 'helper@example.com' },
              },
              {
                id: 'brighton-real',
                name: { full: 'Brighton Scala', first: 'Brighton', last: 'Scala' },
                email: { raw: 'info@scwellservice.com' },
              },
            ],
          },
        },
      });
    };

    const id = await findBrightonSalespersonId({ fetchImpl, token: 'test', env: {} });
    assert.equal(id, 'brighton-real');
    const query = (JSON.parse(bodies[0] || '{}') as { query?: string }).query || '';
    assert.match(query, /name\s*\{\s*full first last\s*\}/);
    assert.match(query, /email\s*\{\s*raw\s*\}/);
    assert.equal(/nodes\s*\{\s*id name email\s*\}/.test(query), false);
  });

  it('falls back to the known Brighton user id when the user query errors', async () => {
    const fetchImpl: typeof fetch = async () =>
      jsonResponse({
        errors: [{ message: "Field 'name' must have a selection of subfields" }],
      });
    const id = await findBrightonSalespersonId({ fetchImpl, token: 'test', env: {} });
    assert.equal(id, BRIGHTON_SALESPERSON_ID);
  });

  it('uses JOBBER_SALESPERSON_ID without calling Jobber', async () => {
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      return jsonResponse({ data: {} });
    };
    const id = await findBrightonSalespersonId({
      fetchImpl,
      token: 'test',
      env: { JOBBER_SALESPERSON_ID: ' from-env ' },
    });
    assert.equal(id, 'from-env');
    assert.equal(called, false);
  });

  it('retries without email when Jobber rejects User.email', async () => {
    const queries: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const query = (JSON.parse(String(init?.body || '{}')) as { query?: string }).query || '';
      queries.push(query);
      if (query.includes('email')) {
        return jsonResponse({ errors: [{ message: "Cannot query field 'email' on type 'User'" }] });
      }
      return jsonResponse({
        data: {
          users: {
            nodes: [{ id: 'brighton-name', name: { full: 'Brighton Scala', first: 'Brighton', last: 'Scala' } }],
          },
        },
      });
    };
    const id = await findBrightonSalespersonId({ fetchImpl, token: 'test', env: {} });
    assert.equal(id, 'brighton-name');
    assert.equal(queries.length, 2);
  });

  it('rejects a create whose salesperson did not stick', async () => {
    const fetchImpl: typeof fetch = async () =>
      jsonResponse({
        data: {
          quoteCreate: {
            quote: {
              id: 'quote-1',
              quoteNumber: 4651,
              sentAt: null,
              quoteStatus: 'draft',
              salesperson: { id: 'brian', name: { full: 'Brian Schroeder' } },
            },
            userErrors: [],
          },
        },
      });
    await assert.rejects(
      () =>
        createUnsentQuote(
          {
            clientId: 'client-1',
            propertyId: 'prop-1',
            title: 'Pull well pump and evaluate',
            message: 'Proposal to pull the well pump and evaluate the pumping system.',
            salespersonId: BRIGHTON_SALESPERSON_ID,
            lineItems: [{ name: 'BT2', quantity: 1, unitPrice: 600, taxable: false }],
            noTax: true,
          },
          { fetchImpl, token: 'test' }
        ),
      /salesperson is still Brian Schroeder/
    );
    assert.throws(
      () =>
        assertQuoteSalespersonApplied(
          { id: 'quote-1', quoteNumber: 4651, salesperson: null },
          BRIGHTON_SALESPERSON_ID,
          'quoteEdit'
        ),
      /quoteEdit returned no errors/
    );
  });

  it('summarizes salesperson id and full name', () => {
    assert.deepEqual(
      summarizeJobberSalesperson({
        id: BRIGHTON_SALESPERSON_ID,
        name: { full: 'Brighton Scala', first: 'Brighton', last: 'Scala' },
      }),
      { id: BRIGHTON_SALESPERSON_ID, name: 'Brighton Scala' }
    );
    assert.equal(summarizeJobberSalesperson(null), null);
  });
});

describe('client search never invents a duplicate', () => {
  it('matches existing phone / street', () => {
    assert.equal(findExistingClient([CLIENT], { phone: '(760) 555-0100' })?.id, 'client-1');
    assert.equal(findExistingClient([CLIENT], { street: '100 Oak Road' })?.id, 'client-1');
    assert.equal(findExistingClient([CLIENT], { street: '999 Other St' }), null);
    assert.equal(
      findExistingClient([{ ...CLIENT, properties: { nodes: [PROPERTY] } }], { street: '100 Oak Road' })
        ?.id,
      'client-1'
    );
    assert.equal(findExistingPropertyId(CLIENT, '100 Oak Road'), 'prop-1');
  });
});

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Jobber quote create (mocked)', () => {
  it('loads a job by number and creates an unsent draft', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const parsed = JSON.parse(body || '{}') as { query?: string };
      if (parsed.query?.includes('JobsSearch')) {
        return jsonResponse({
          data: {
            jobs: {
              nodes: [
                {
                  id: 'job-1',
                  jobNumber: 8801,
                  client: CLIENT,
                  property: { id: 'prop-1', address: { city: 'Ramona' } },
                  quotes: { nodes: [] },
                },
              ],
            },
          },
        });
      }
      if (parsed.query?.includes('QuoteCreate') && parsed.query?.includes('mutation')) {
        return jsonResponse({
          data: {
            quoteCreate: {
              quote: {
                id: 'quote-1',
                quoteNumber: 4301,
                title: 'Pull well pump and evaluate',
                sentAt: null,
                quoteStatus: 'draft',
              },
              userErrors: [],
            },
          },
        });
      }
      if (parsed.query?.includes('QuoteCreateLineItems')) {
        return jsonResponse({
          data: { quoteCreateLineItems: { createdLineItems: [{ id: 'li-1' }], userErrors: [] } },
        });
      }
      return jsonResponse({ data: {} });
    };

    const job = await loadJobByIdOrNumber({ jobNumber: 8801 }, { fetchImpl, token: 'test' });
    assert.equal(job.jobNumber, 8801);
    assert.equal(job.client?.id, 'client-1');
    const jobQuery =
      (JSON.parse(bodies.find((body) => body.includes('JobsSearch')) || '{}') as { query?: string })
        .query || '';
    assertPropertiesIsPropertyList(jobQuery);

    const quote = await createUnsentQuote(
      {
        clientId: 'client-1',
        propertyId: 'prop-1',
        title: 'Pull well pump and evaluate',
        message: 'Proposal to pull the well pump and evaluate the pumping system.',
        lineItems: [{ name: 'BT2', quantity: 1, unitPrice: 600, taxable: false }],
        noTax: true,
      },
      { fetchImpl, token: 'test' }
    );
    assert.equal(quote.sentAt, null);
    assert.equal(quote.quoteNumber, 4301);
    const createBody = bodies.find((body) => {
      const query = (JSON.parse(body) as { query?: string }).query || '';
      return query.includes('mutation') && query.includes('quoteCreate') && !query.includes('quoteCreateLineItems');
    });
    assert.ok(createBody);
    const parsed = JSON.parse(createBody) as {
      query?: string;
      variables?: {
        attributes?: {
          propertyId?: string;
          lineItems?: Array<{ name?: string; saveToProductsAndServices?: boolean }>;
        };
      };
    };
    assert.match(parsed.query || '', /quoteCreate\s*\(\s*attributes:/);
    assert.equal(/quoteCreate\s*\(\s*input:/.test(parsed.query || ''), false);
    assert.equal(parsed.variables?.attributes?.propertyId, 'prop-1');
    assert.deepEqual(parsed.variables?.attributes?.lineItems, [
      {
        name: 'BT2',
        quantity: 1,
        unitPrice: 600,
        taxable: false,
        saveToProductsAndServices: false,
      },
    ]);
    assert.equal(
      bodies.some((body) => {
        const query = (JSON.parse(body) as { query?: string }).query || '';
        return query.includes('quoteCreateLineItems');
      }),
      false
    );
    assert.ok(bodies.some((body) => body.includes('quoteCreate')));
    assert.ok(bodies.every((body) => !quoteCreateUsedForbiddenFields(body)));
  });

  it('does not retry quoteCreate(input) on a lineItems-required validation error', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      return jsonResponse({
        errors: [
          {
            message:
              'Variable $attributes of type QuoteCreateAttributes! was provided invalid value for lineItems (Expected value to not be null)',
          },
        ],
      });
    };

    await assert.rejects(
      () =>
        createUnsentQuote(
          {
            clientId: 'client-1',
            propertyId: 'prop-1',
            title: 'Pull well pump and evaluate',
            message: 'Proposal to pull the well pump and evaluate the pumping system.',
            lineItems: [{ name: 'BT2', quantity: 1, unitPrice: 600, taxable: false }],
            noTax: true,
          },
          { fetchImpl, token: 'test' }
        ),
      /invalid value for lineItems/
    );
    const createQueries = bodies
      .map((body) => (JSON.parse(body) as { query?: string }).query || '')
      .filter((query) => query.includes('mutation') && query.includes('quoteCreate'));
    assert.equal(createQueries.length, 1);
    assert.match(createQueries[0] || '', /quoteCreate\s*\(\s*attributes:/);
    assert.equal(createQueries.some((query) => /quoteCreate\s*\(\s*input:/.test(query)), false);
  });
});
