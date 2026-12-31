/**
 * MCP tools for shop bots.
 *
 * Clients (search, create, property, property address edit), users, unsent quote drafts, product
 * lookup, invoice reads plus unsent invoice drafts and tax/Client Hub edits,
 * requests (search, create, assessment schedule), job reads plus one-off
 * create, visit schedule, and close, task list plus task create (dryRun
 * defaults to true; taskEdit and taskDelete are not called), timesheet
 * reads, notes, tax rates, and catalog cost reads plus a one-product
 * price/cost/visibility edit. Nothing sends, emails, or texts a client.
 * jobComplete does not exist. Products are not deleted. Per-invoice card /
 * ACH / partial payment toggles are not in Jobber's API. Timesheets are
 * read-only.
 */

import { mentionsGpFlag } from '../jobber/gross-profit.ts';
import {
  createUnsentQuote,
  findBrightonSalespersonId,
  summarizeJobberSalesperson,
  jobberClientProperties,
  listTaxRates,
  resolveQuoteCreatePropertyId,
  searchClients,
  type JobberClient,
  type JobberDeps,
} from '../jobber/quotes.ts';
import {
  deleteUnsentQuoteDraft,
  getClientById,
  getQuoteById,
  parseQuoteLineEdits,
  searchProducts,
  searchQuotes,
  setQuoteSalesperson,
  updateUnsentQuoteDraft,
  type JobberQuoteDetail,
} from '../jobber/mcp-quotes.ts';
import { getInvoice, searchInvoices } from '../jobber/mcp-invoices.ts';
import { listPaymentRecords } from '../jobber/mcp-payments.ts';
import { listApprovedQuotes } from '../jobber/mcp-quotes-approved.ts';
import { getJob, searchJobs } from '../jobber/mcp-jobs.ts';
import {
  assertNoInvoicePaymentOptions,
  createInvoiceDraftFromJob,
  editInvoice,
  normalizeInvoiceTaxMethod,
  parseInvoiceLineDrafts,
  parseInvoiceLineUpdates,
  parseRemoveLineItemIds,
} from '../jobber/mcp-invoice-writes.ts';
import { createClient, createProperty, listUsers, parseCreateClientArgs, parsePropertyAddressArgs } from '../jobber/mcp-client-writes.ts';
import { editProperty, parseEditPropertyArgs } from '../jobber/mcp-property-edit.ts';
import { listTasks } from '../jobber/mcp-tasks.ts';
import { createTask, parseCreateTaskArgs } from '../jobber/mcp-task-create.ts';
import { listTimesheetEntries } from '../jobber/mcp-timesheets.ts';
import {
  closeJob,
  createJob,
  createVisit,
  normalizeIncompleteVisits,
  parseAssigneeIds,
  parseCreateJobArgs,
  parseCreateVisitArgs,
} from '../jobber/mcp-job-writes.ts';
import { cancelJob, cancelVisit, rescheduleVisit } from '../jobber/mcp-job-cancel.ts';
import { createNote, listNotes, parseCreateNoteArgs, parseListNotesArgs } from '../jobber/mcp-notes.ts';
import { parseRemoveClientPhoneArgs, removeClientPhone } from '../jobber/mcp-client-phones.ts';
import { assertNoNotifyArgs } from '../jobber/mcp-notify.ts';
import { createRequest } from '../jobber/mcp-request-writes.ts';
import { getRequest, searchRequests } from '../jobber/mcp-requests.ts';
import {
  ProductEditUserError,
  editProduct,
  getProducts,
  parseEditProductArgs,
  parseGetProductsArgs,
} from '../jobber/mcp-products.ts';
import {
  createProducts,
  listProductsPage,
  parseCreateProductsArgs,
  parseListProductsArgs,
} from '../jobber/mcp-product-create.ts';
import type { QuoteLineDraft } from '../jobber/shop-book.ts';
import type { McpDispatcher, McpToolDefinition, McpToolResult } from './protocol.ts';
import { diagnoseJobberDurableStore } from '../jobber/token-store.ts';
import { qboStatus, runQboQuery, runQboReport } from '../quickbooks/durable-read.ts';
import { qboWriteSafety, type QboAuditEntry } from '../quickbooks/durable-write.ts';
import { isQboWriteTool } from '../quickbooks/write-payloads.ts';
import { callQboWriteTool, QBO_WRITE_MCP_TOOLS } from './qbo-write-tools.ts';

export const JOBBER_MCP_SERVER_NAME = 'scws-jobber';
export const JOBBER_MCP_SERVER_VERSION = '1.19.0';

export const FORBIDDEN_JOBBER_MCP_TOOLS = [
  'send_quote',
  'approve_quote',
  'convert_quote',
  'delete_quote',
  'quote_send',
  'quote_approve',
  'quote_convert',
  'quote_delete',
  'payroll',
  'send_invoice',
  'create_invoice',
  'update_invoice',
  'delete_invoice',
  'invoice_send',
  'invoice_create',
  'invoice_update',
  'invoice_delete',
  'mark_invoice_sent',
  'invoice_mark_as_sent',
  'email_invoice',
  'text_invoice',
  'record_payment',
  'collect_payment',
  'update_job',
  'edit_job',
  'complete_job',
  'delete_job',
  'send_job',
  'email_job',
  'job_update',
  'job_edit',
  'job_complete',
  'job_delete',
  'job_send',
  'job_email',
  'complete_visit',
  'visit_complete',
  'send_request',
  'email_request',
  'text_request',
  'send_client',
  'email_client',
  'text_client',
  'send_visit',
  'visit_reminder',
  'booking_confirmation',
] as const;

export const JOBBER_MCP_INSTRUCTIONS = [
  'Shared SCWS Jobber gateway. Quote and invoice creates stay unsent. close_job marks a job closed. cancel_job, cancel_visit, and reschedule_visit are guarded (explicit ids, reason, refuse invoiced/paid/completed unless force, dryRun, audit log). create_client, create_property, edit_property, create_request, create_job, create_visit, create_note, and create_task write records. create_task and edit_property dryRun default to true. edit_property calls propertyEdit for the address only and cannot set a primary property. Nothing emails, texts, or notifies a client.',
  'Never send, approve, or convert quotes. delete_quote_draft removes an unsent draft only, via quoteDelete or via quoteArchive when quoteDelete is not in the schema, and refuses sent, approved, converted, and archived quotes. Never send or mark an invoice sent. Never call jobComplete (removed). Never collect a payment. Never write payroll. list_timesheet_entries is a read of Jobber hours only. Never turn on a notify, reminder, or booking-confirmation flag.',
  'create_invoice_draft sets tax as tax.taxRateId (not a top-level InvoiceCreateInput field) plus allowCardPayments, allowAchPayments, and allowPartialPayments. issuedDate is omitted. edit_invoice refuses tax and those payment settings while issuedDate is empty, because that edit has issued drafts. A message-only edit stays a draft. Invoice line items cannot be edited. Never send, mark sent, record, or collect a payment.',
  'Customer-facing title/message must not include GP FLAG math.',
  'create_client refuses when the same email or full name already exists unless force=true. Look up an existing client before creating a draft.',
  'list_users returns team member ids. Pass those ids as assigneeIds. Assessment and visit times are America/Los_Angeles.',
  'list_tasks is read-only. It lists BASIC_TASK items. Open unscheduled tasks come from schedulingAspects UNSCHEDULED with no status. Dated tasks use REMAINING or COMPLETED across several windows under 1.5 years. The response queries array is the count of each scheduledItems call. It does not create, edit, or delete a task. create_task calls taskCreate only. dryRun defaults to true. emailAssignments is forced false. taskEdit and taskDelete are not called.',
  'list_timesheet_entries is read-only. It queries timeSheetEntries for a date window (startDate/endDate as America/Los_Angeles calendar days, or after/before). Optional userId maps to filter.assignedTo. It pages until the window is done or maxPages, and returns entries plus per-employee totals with a daily breakdown. It does not create, edit, approve, or mark a timesheet paid. A hidden-due-to-permissions error means the Jobber app needs the Timesheets read scope and a re-authorization.',
  'create_job cannot put a datetime on jobCreate. It creates a one-off job with createVisits false, then visitCreate when startAt and endAt are set. Job lines have no productOrServiceId; the catalog id is copied as name and street price.',
  'Use list_tax_rates to pick taxRateId (id, name, label, rate, default). search_products returns catalog street price, not internal cost. get_products returns internalUnitCost, unitPrice (Jobber defaultUnitCost), markup, and visible. edit_product changes only those cost, price, markup, visible, and description fields on one product and returns before and after. dryRun does not write. Products are not deleted.',
  'Quote lines may set optional, recommended, and productOrServiceId. Recommended lines should also be optional.',
  'create_quote_draft assigns Brighton Scala as salesperson when salespersonId is omitted. update_quote_draft changes salesperson only when salespersonId is passed, and errors if Jobber leaves the previous salesperson in place. It can add, edit, or delete line items on an unsent draft only (quoteEditLineItems / quoteDeleteLineItems) and refuses a non-draft quote or a delete that would leave no lines. set_quote_salesperson changes only the salesperson on a quote in any status and never contacts the customer. Quote reads include salesperson id and name.',
  'list_notes reads note text (message, author, created time, attachment file names and URLs) for a job including notes on its visits, or for a client, quote, or request. Read-only.',
  'search_jobs and get_job accept includeVisits (default false) for visit times and assigned technician names. That path skips photos and caps the Jobber page at 10. search_invoices and get_invoice accept includeJobs (default false) for linked job ids and job numbers.',
  'QuickBooks tools, all advertised in tools/list: qbo_status, qbo_report, qbo_query, qbo_journal_entry, qbo_deposit, qbo_payment, qbo_invoice, qbo_categorize_purchase, qbo_bill, qbo_bill_payment, qbo_attach_note, qbo_closing_date, qbo_void, qbo_item_tax_category, qbo_import_jobber_invoices, qbo_relink_deposit, qbo_deposit_retag_line, qbo_revert_batch. Writes preview unless confirm is true. confirm posts to whatever environment the env vars select. Sandbox is the default. Production also requires QBO_WRITE_ENVIRONMENT=production and QBO_WRITE_PRODUCTION_REALM_ID equal to the connected realm. Each confirm logs a pending audit row, then an ok or failed row, both with that environment and batchId. pending and refused are not failures. Pass batchId so qbo_revert_batch can undo the ok rows in the batch. qbo_import_jobber_invoices skips DocNumbers already in QuickBooks and returns nextCursor after each chunk. These tools do not email and do not turn the Jobber sync back on.',
].join(' ');

const LINE_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'quantity', 'unitPrice'],
  properties: {
    name: { type: 'string', description: 'Line name as it should appear on the quote' },
    description: { type: 'string' },
    quantity: { type: 'number' },
    unitPrice: { type: 'number', description: 'Street sell price. Do not invent a 60% GP raise.' },
    taxable: { type: 'boolean' },
    optional: {
      type: 'boolean',
      description: 'Optional quote line the client can include or skip. Omit for a required line.',
    },
    recommended: {
      type: 'boolean',
      description: 'Pre-select an optional line in Client Hub. Pass with optional: true.',
    },
    productOrServiceId: {
      type: 'string',
      description: 'Jobber product or service id from search_products.',
    },
  },
};

const JOB_LINE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['quantity'],
  properties: {
    name: { type: 'string', description: 'Required unless productOrServiceId is set.' },
    description: { type: 'string' },
    quantity: { type: 'number' },
    unitPrice: {
      type: 'number',
      description: 'Street sell price. Required unless productOrServiceId is set.',
    },
    taxable: { type: 'boolean' },
    productOrServiceId: {
      type: 'string',
      description:
        'Catalog id from search_products. Jobber job lines cannot store this id. The gateway copies name and street defaultUnitCost.',
    },
  },
};

export const JOBBER_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'search_clients',
    description: 'Search Jobber clients by name, phone, email, or street address.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Name, phone, email, or address fragment' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_client',
    description: 'Load one Jobber client by encoded id, including properties and recent quotes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        clientId: { type: 'string' },
      },
      required: ['clientId'],
    },
  },
  {
    name: 'create_client',
    description:
      'Create a Jobber client. Optional company, emails, phones, billing address, and an initial property (street1, city, province, postalCode, country). If the same email or full name already exists, returns those matches and does not create unless force=true. Reminder, follow-up, and SMS flags are forced off. Does not email or text the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['firstName', 'lastName'],
      properties: {
        firstName: { type: 'string' },
        lastName: { type: 'string' },
        companyName: { type: 'string' },
        force: {
          type: 'boolean',
          description: 'Create even when an email or full-name match already exists. Default false.',
        },
        emails: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['address'],
            properties: {
              address: { type: 'string' },
              description: { type: 'string', description: 'MAIN, WORK, PERSONAL, or OTHER. Default MAIN.' },
              primary: { type: 'boolean' },
            },
          },
        },
        phones: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['number'],
            properties: {
              number: { type: 'string' },
              description: { type: 'string', description: 'MAIN, WORK, MOBILE, HOME, FAX, or OTHER. Default MAIN.' },
              primary: { type: 'boolean' },
            },
          },
        },
        billingAddress: {
          type: 'object',
          additionalProperties: false,
          required: ['street1', 'city', 'province', 'postalCode'],
          description: 'Billing address. country defaults to US.',
          properties: {
            street1: { type: 'string' },
            street2: { type: 'string' },
            city: { type: 'string' },
            province: { type: 'string', description: 'State or province. California is CA.' },
            postalCode: { type: 'string' },
            country: { type: 'string', description: 'Default US when omitted.' },
          },
        },
        property: {
          type: 'object',
          additionalProperties: false,
          required: ['street1', 'city', 'province', 'postalCode'],
          description: 'Optional property created with the client. country defaults to US.',
          properties: {
            street1: { type: 'string' },
            street2: { type: 'string' },
            city: { type: 'string' },
            province: { type: 'string', description: 'State or province. California is CA.' },
            postalCode: { type: 'string' },
            country: { type: 'string', description: 'Default US when omitted.' },
          },
        },
      },
    },
  },
  {
    name: 'create_property',
    description:
      'Add a property to an existing Jobber client via propertyCreate. Does not email or text the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['clientId', 'street1', 'city', 'province', 'postalCode'],
      properties: {
        clientId: { type: 'string' },
        street1: { type: 'string' },
        street2: { type: 'string' },
        city: { type: 'string' },
        province: { type: 'string' },
        postalCode: { type: 'string' },
        country: { type: 'string', description: 'Default US when omitted.' },
      },
    },
  },
  {
    name: 'edit_property',
    description:
      'Update an existing Jobber property address with propertyEdit. propertyId is required. street1, street2, city, province, postalCode, and country are optional individually and at least one is required. Omitted fields stay as they are: the current address is read and merged, then the full address is sent. dryRun defaults to true and returns would_update without calling propertyEdit. Pass dryRun:false to write. Optional clientId is not sent to Jobber; when set, the property client must match or the tool refuses. Jobber has no property primary flag (isBillingAddress is read-only). clientEdit is not called. customFields and taxRateId are not changed. Does not email or text the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['propertyId'],
      properties: {
        propertyId: { type: 'string', description: 'Property encoded id (Jobber GraphQL id).' },
        clientId: {
          type: 'string',
          description: 'Optional client encoded id. Checked against the property. Not a propertyEdit argument.',
        },
        street1: { type: 'string' },
        street2: { type: 'string' },
        city: { type: 'string' },
        province: { type: 'string', description: 'State or province. California is CA.' },
        postalCode: { type: 'string' },
        country: { type: 'string', description: 'Only sent when set or already on the property. Not defaulted on edit.' },
        dryRun: {
          type: 'boolean',
          description: 'Default true. false calls propertyEdit. true returns would_update and does not write.',
        },
      },
    },
  },
  {
    name: 'list_users',
    description:
      'List Jobber users (team members) with encoded ids, name, email, and status. Optional query matches name or email, for example Brighton Scala. Read-only. Does not invite or email anyone. Pass ids as assigneeIds on create_request, create_job, create_visit, or create_task.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Optional name or email fragment' },
      },
    },
  },
  {
    name: 'list_tasks',
    description:
      'List Jobber tasks (scheduledItems where scheduleItemType is BASIC_TASK). Optional assigneeId is a user id from list_users. status is open (default) or completed. Returns id, title, description (Task.instructions; Task has no notes, color, or label field), client, property, startAt, endAt, isComplete, and assignees. Dated tasks use status REMAINING or COMPLETED, includeUnscheduled false, and several occursWithin windows under 1.5 years. Unscheduled tasks are a separate call with schedulingAspects UNSCHEDULED, includeUnscheduled true, and no status. queries lists each call with fetched and kept counts. covered is the date range actually requested. Read-only. Does not create, edit, or delete a task.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        assigneeId: {
          type: 'string',
          description: 'Optional user id from list_users. Filtered with scheduledItems filter.assignedTo.',
        },
        status: { type: 'string', description: 'open (default) or completed.' },
        limit: { type: 'number', description: 'Max tasks to return. Default 25, max 50.' },
      },
    },
  },
  {
    name: 'create_task',
    description:
      'Create one Jobber task with taskCreate. instructions is Task.instructions; description is an alias (the same text list_tasks returns as description). assigneeIds are user ids from list_users and at least one is required. Optional clientId and propertyId. Optional startAt and endAt are America/Los_Angeles wall times when they have no zone (start and end are aliases) and are sent as ISO8601DateTime. dryRun defaults to true and returns would_create without calling taskCreate. emailAssignments is forced false. teamReminderOffset and recurrenceRule are omitted. Does not email, text, or notify the customer. Does not call taskEdit or taskDelete.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'assigneeIds'],
      properties: {
        title: { type: 'string' },
        instructions: {
          type: 'string',
          description: 'Task.instructions. Public name. description is an alias.',
        },
        description: {
          type: 'string',
          description: 'Alias of instructions. Same text list_tasks returns as description.',
        },
        assigneeIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'User ids from list_users. At least one.',
        },
        clientId: { type: 'string', description: 'Optional encoded client id.' },
        propertyId: { type: 'string', description: 'Optional encoded property id.' },
        startAt: {
          type: 'string',
          description:
            'Optional start. ISO datetime. A value without a zone is America/Los_Angeles wall time. Requires endAt. start is an alias.',
        },
        endAt: {
          type: 'string',
          description: 'Optional end. Same timezone rules as startAt. Requires startAt. end is an alias.',
        },
        start: { type: 'string', description: 'Alias of startAt.' },
        end: { type: 'string', description: 'Alias of endAt.' },
        dryRun: {
          type: 'boolean',
          description: 'Default true. false calls taskCreate. true returns would_create and does not write.',
        },
      },
    },
  },
  {
    name: 'search_quotes',
    description:
      'Search Jobber quotes by number, title, client, or address. Optional status filter (draft, sent, …). Each quote includes salesperson id and name.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string' },
        status: { type: 'string', description: 'draft | sent | approved | all (optional)' },
      },
    },
  },
  {
    name: 'get_quote',
    description:
      'Load one Jobber quote by encoded id, including line items and salesperson (id and name). Each line includes optional and recommended. Read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        quoteId: { type: 'string' },
      },
      required: ['quoteId'],
    },
  },
  {
    name: 'create_quote_draft',
    description:
      'Create an UNSENT Jobber quote draft. Never sends to the customer. Requires an existing clientId and a propertyId (or a client with exactly one property). taxRateId is QuoteCreateAttributes.taxRateId (top-level, not nested). allowCardPayments and allowAchPayments set Client Hub card and ACH. Quotes have no partial-payment field. Line taxable is sent. Nothing is emailed or texted.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['clientId', 'title', 'message', 'lineItems'],
      properties: {
        clientId: { type: 'string' },
        propertyId: {
          type: 'string',
          description:
            'Required unless the client has exactly one property, which is then used as the default.',
        },
        title: { type: 'string' },
        message: { type: 'string', description: 'Customer-facing body. No GP FLAG math.' },
        internalNote: { type: 'string', description: 'Private Jobber note. FLAG math is allowed here only.' },
        taxRateId: {
          type: 'string',
          description: 'Jobber tax rate id from list_tax_rates. Sent as QuoteCreateAttributes.taxRateId.',
        },
        allowCardPayments: {
          type: 'boolean',
          description: 'Maps to QuoteCreateAttributes.allowClientHubCreditCardPayments. A setting, not a charge. Does not send the quote.',
        },
        allowAchPayments: {
          type: 'boolean',
          description: 'Maps to QuoteCreateAttributes.allowClientHubAchPayments. A setting, not a charge. Does not send the quote.',
        },
        salespersonId: {
          type: 'string',
          description:
            'Jobber user id. Omit to assign Brighton Scala (info@scwellservice.com).',
        },
        lineItems: { type: 'array', items: LINE_ITEM_SCHEMA, minItems: 1 },
      },
    },
  },
  {
    name: 'update_quote_draft',
    description:
      'Update an UNSENT draft quote: title, message, salesperson, add line items, edit existing line items, and/or delete line items. Refuses sent, approved, converted, and any non-draft quote. Never sends the quote. salespersonId is sent on quoteEdit; the tool re-reads the quote and errors if Jobber did not change the salesperson. Line edits use quoteEditLineItems (lineItemId plus only the fields you pass). Deletes use quoteDeleteLineItems and refuse to remove every line.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['quoteId'],
      properties: {
        quoteId: { type: 'string' },
        title: { type: 'string' },
        message: { type: 'string' },
        taxRateId: {
          type: 'string',
          description: 'Jobber tax rate id from list_tax_rates. Refuses if the quote was already sent.',
        },
        allowCardPayments: {
          type: 'boolean',
          description: 'Maps to QuoteEditAttributes.allowClientHubCreditCardPayments on an unsent draft. Does not send the quote. Quotes have no partial-payment field.',
        },
        allowAchPayments: {
          type: 'boolean',
          description: 'Maps to QuoteEditAttributes.allowClientHubAchPayments on an unsent draft. Does not send the quote.',
        },
        salespersonId: {
          type: 'string',
          description:
            'Jobber user id. Omit to leave the salesperson unchanged. The response salesperson must match this id or the tool errors.',
        },
        addLineItems: { type: 'array', items: LINE_ITEM_SCHEMA },
        updateLineItems: {
          type: 'array',
          description:
            'Edit existing lines on an unsent draft. lineItemId comes from get_quote. Only fields you pass are changed. optional false makes the line required.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['lineItemId'],
            properties: {
              lineItemId: { type: 'string', description: 'Encoded quote line item id from get_quote.' },
              name: { type: 'string' },
              description: { type: 'string' },
              quantity: { type: 'number' },
              unitPrice: { type: 'number', description: 'Street sell price. Do not invent a 60% GP raise.' },
              taxable: { type: 'boolean' },
              optional: {
                type: 'boolean',
                description: 'true = the client can skip this line. false = required line. Omit to leave unchanged.',
              },
              recommended: {
                type: 'boolean',
                description: 'Pre-select an optional line in Client Hub. Must stay optional.',
              },
            },
          },
        },
        removeLineItemIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Encoded line item ids to delete from an unsent draft. Refuses when that would leave the quote with no line items. Does not send the quote.',
        },
      },
    },
  },
  {
    name: 'delete_quote_draft',
    description:
      'Delete one UNSENT draft quote. Pass quoteId (encoded id) or quoteNumber, not both. Refuses sent, awaiting_response, approved, converted, archived, and changes_requested quotes, and any quote with sentAt set. Tries Jobber quoteDelete. If that mutation is not in the schema, archives with quoteArchive and does not mark the quote awaiting response. A quoteDelete userError does not fall through to archive. Returns method quoteDelete or quoteArchive. Never sends, approves, or converts the quote.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        quoteId: {
          type: 'string',
          description: 'Encoded Jobber quote id. Omit when passing quoteNumber.',
        },
        quoteNumber: {
          type: 'string',
          description:
            'Quote number. Refuses when more than one quote has that number; pass quoteId instead. Omit when passing quoteId.',
        },
      },
    },
  },
  {
    name: 'set_quote_salesperson',
    description:
      'Set ONLY the salesperson on a Jobber quote in any status (draft, awaiting_response, approved, converted, or changes_requested). Uses quoteEdit with salespersonId and no other fields. Never contacts the customer: it does not send, resend, or notify. Does not change line items, amounts, message, or status. salespersonId must be an active Jobber user from list_users (status ACTIVATED). Re-reads the quote and returns the salesperson Jobber actually shows.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['quoteId', 'salespersonId'],
      properties: {
        quoteId: { type: 'string', description: 'Encoded Jobber quote id.' },
        salespersonId: {
          type: 'string',
          description:
            'Jobber user id from list_users. Must be status ACTIVATED. This is the only field the tool writes.',
        },
      },
    },
  },
  {
    name: 'search_invoices',
    description:
      'Search Jobber invoices by invoice number, client name, or status. Read-only. Filter unpaid (balance > 0), overdue, or issued before a date. Paginate with first/after (pageInfo.endCursor). Pass includeJobs for linked job ids and job numbers. Does not send or create invoices.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Invoice number or client name' },
        status: {
          type: 'string',
          description: 'draft | awaiting_payment | past_due | paid | bad_debt | unpaid | overdue | all',
        },
        unpaid: { type: 'boolean', description: 'Only invoices with balance greater than 0' },
        overdue: {
          type: 'boolean',
          description: 'Only past-due invoices (status past_due, or unpaid with a due date before today)',
        },
        issuedBefore: {
          type: 'string',
          description: 'ISO date (YYYY-MM-DD). Only invoices issued before this date.',
        },
        first: { type: 'number', description: 'Page size. Default 15, max 25.' },
        after: { type: 'string', description: 'Cursor from the previous pageInfo.endCursor' },
        includeLineItems: {
          type: 'boolean',
          description: 'Include a short line-item summary. Default false.',
        },
        includeJobs: {
          type: 'boolean',
          description:
            'Include linked job ids and job numbers (jobs first 5) so invoice revenue can be tied to the job. Default false.',
        },
      },
    },
  },
  {
    name: 'list_quotes_approved',
    description:
      'List Jobber quotes approved (or converted) in a date window, by approval time (Jobber transitionedAt), regardless of when sent. Returns quote number, client, sent/approved timestamps, pre-tax subtotal and total, with totals. Read-only. Pass ISO timestamps; scans one status per call (approved or converted) and returns nextCursor when it stops early; call again with cursor to continue.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['after', 'before'],
      properties: {
        after: { type: 'string', description: 'ISO timestamp, start of window (inclusive)' },
        before: { type: 'string', description: 'ISO timestamp, end of window (exclusive)' },
        maxPages: { type: 'number', description: 'Pages of 50 to scan per call. Default 20, max 40.' },
        status: { type: 'string', description: 'approved (default) or converted. Call once per status.' },
        cursor: { type: 'string', description: 'nextCursor from a previous truncated call to resume the scan.' },
      },
    },
  },
  {
    name: 'list_timesheet_entries',
    description:
      'List Jobber timesheet entries for a date window and return payroll-prep totals. Read-only. Pass startDate and endDate as America/Los_Angeles calendar days (Saturday through Friday is a pay period; endDate is inclusive) or after and before as ISO timestamps. Optional userId (assignedTo is an alias) is a user id from list_users and is sent as timeSheetEntries filter.assignedTo. Optional isApproved. Pages timeSheetEntries (first default 50, max 100; maxPages default 20, max 40) and returns nextCursor when truncated. Each entry has id, user id and name, start/end, duration minutes and decimal hours from finalDuration, label, note, approved, approvedBy, paid (true when paidBy is set), paidBy, ticking, and linked job number/title. employees is the per-person total hours, entry count, 40-hour regular/overtime review split, and daily hours in America/Los_Angeles. Does not create, edit, approve, or mark timesheets paid. Does not run payroll.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        startDate: {
          type: 'string',
          description: 'Inclusive America/Los_Angeles start date, YYYY-MM-DD. Pass with endDate. Example Saturday 2026-12-26.',
        },
        endDate: {
          type: 'string',
          description: 'Inclusive America/Los_Angeles end date, YYYY-MM-DD. Pass with startDate. Example Friday 2027-01-01.',
        },
        after: {
          type: 'string',
          description: 'Window start. ISO timestamp, or YYYY-MM-DD as Los Angeles midnight. Use with before when startDate/endDate are omitted.',
        },
        before: {
          type: 'string',
          description: 'Window end. ISO timestamp exclusive of later starts after local filtering, or YYYY-MM-DD inclusive of that Los Angeles day.',
        },
        userId: {
          type: 'string',
          description: 'Optional employee user id from list_users. Sent as filter.assignedTo.',
        },
        assignedTo: {
          type: 'string',
          description: 'Alias of userId. Jobber TimeSheetEntriesFilterAttributes.assignedTo.',
        },
        isApproved: {
          type: 'boolean',
          description: 'Optional. true returns approved entries only; false returns unapproved entries only.',
        },
        first: {
          type: 'number',
          description: 'Page size. Default 50, max 100.',
        },
        cursor: {
          type: 'string',
          description: 'nextCursor from a previous truncated call.',
        },
        maxPages: {
          type: 'number',
          description: 'Pages to scan in this call. Default 20, max 40.',
        },
      },
    },
  },
  {
    name: 'list_payment_records',
    description:
      'List Jobber payment records received in a date window (by payment entry date, any invoice) with totals for payments, deposits, refunds, and net. Read-only. Cannot record, collect, or refund a payment. Pass ISO timestamps; paginates internally up to maxPages.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['after', 'before'],
      properties: {
        after: { type: 'string', description: 'ISO timestamp, start of window (inclusive-ish)' },
        before: { type: 'string', description: 'ISO timestamp, end of window' },
        maxPages: { type: 'number', description: 'Pages of 50 to scan. Default 20, max 40.' },
        includeRecords: { type: 'boolean', description: 'Include the records (id, amount, entryDate, type). Default false: totals only.' },
      },
    },
  },
  {
    name: 'get_invoice',
    description:
      'Load one Jobber invoice by encoded id or invoice number. Read-only. Returns client, emails, amounts (total, tax, and balance), tax rate, issued/due dates, status, line taxable flags, card/ACH Client Hub settings (inverted from disableClientHub* fields), and the client-hub payment link when Jobber provides one. Partial payments are not readable. Pass includeJobs for linked job ids and job numbers.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        invoiceId: { type: 'string', description: 'Encoded Jobber invoice id' },
        invoiceNumber: { type: 'string', description: 'Invoice number, if the id is unknown' },
        includeLineItems: {
          type: 'boolean',
          description: 'Include a line-item summary. Default true.',
        },
        includeJobs: {
          type: 'boolean',
          description: 'Include linked job ids and job numbers. Default false.',
        },
      },
    },
  },
  {
    name: 'edit_invoice',
    description:
      'Edit an existing Jobber invoice via invoiceEdit. Sets optional message (client-facing body). taxRateId and Client Hub settings allowCardPayments, allowAchPayments, and allowPartialPayments are applied only when the invoice already has an issuedDate. On an unissued draft those fields are refused: invoiceEdit of tax or payment settings has set issuedDate and moved drafts to awaiting_payment. Set them on create_invoice_draft instead. A message-only edit stays a draft. addLineItems, updateLineItems, and removeLineItemIds are rejected. Does not send, email, text, mark sent, record, or collect a payment.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        invoiceId: { type: 'string', description: 'Encoded Jobber invoice id' },
        invoiceNumber: { type: 'string', description: 'Invoice number, if the id is unknown. Example: 5806' },
        message: {
          type: 'string',
          description: 'Customer-facing client message on the invoice. No GP FLAG math.',
        },
        addLineItems: {
          type: 'array',
          items: LINE_ITEM_SCHEMA,
          description: "Rejected. Jobber's API cannot edit invoice line items; use the Jobber web UI.",
        },
        updateLineItems: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['lineItemId'],
            properties: {
              lineItemId: { type: 'string', description: 'Existing line id from get_invoice' },
              name: { type: 'string' },
              description: { type: 'string' },
              quantity: { type: 'number' },
              unitPrice: { type: 'number' },
              taxable: { type: 'boolean' },
            },
          },
          description: "Rejected. Jobber's API cannot edit invoice line items; use the Jobber web UI.",
        },
        removeLineItemIds: {
          type: 'array',
          items: { type: 'string' },
          description: "Rejected. Jobber's API cannot edit invoice line items; use the Jobber web UI.",
        },
        taxRateId: {
          type: 'string',
          description: 'Jobber tax rate id from list_tax_rates (for example San Diego 7.75%).',
        },
        allowCardPayments: {
          type: 'boolean',
          description: 'Maps to InvoiceEditInput.allowClientHubCreditCardPayments. A setting, not a charge.',
        },
        allowAchPayments: {
          type: 'boolean',
          description: 'Maps to InvoiceEditInput.allowClientHubAchPayments. A setting, not a charge.',
        },
        allowPartialPayments: {
          type: 'boolean',
          description: 'Maps to InvoiceEditInput.allowPartialPayments. A setting, not a charge.',
        },
      },
    },
  },
  {
    name: 'create_invoice_draft',
    description:
      'Create an UNSENT Jobber invoice from a job. Does not email, text, or call invoiceMarkAsSent. issuedDate is omitted. Requires message (customer-facing client message). Pass lineItems or the job lines are copied. Optional taxRateId from list_tax_rates is sent as tax.taxRateId (TaxInputType), not as a top-level InvoiceCreateInput field. Optional allowCardPayments, allowAchPayments, and allowPartialPayments are sent on create. If Jobber says one of those payment fields is not defined, that field is dropped and create is retried without issuing. Line taxable is sent and returned by get_invoice. saveToProductsAndServices is not sent: InvoiceCreationLineItemInput does not define it. Returns invoice number, Jobber URL, and totals. The create is refused if Jobber returns an issuedDate.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['message'],
      properties: {
        jobId: { type: 'string', description: 'Encoded Jobber job id' },
        jobNumber: { type: 'string', description: 'Job number, if the id is unknown' },
        subject: { type: 'string', description: 'Invoice subject. Defaults to the job title.' },
        message: {
          type: 'string',
          description: 'Required customer-facing client message. No GP FLAG math.',
        },
        lineItems: {
          type: 'array',
          items: LINE_ITEM_SCHEMA,
          description: 'Invoice lines. When omitted, lines are copied from the job.',
        },
        taxRateId: {
          type: 'string',
          description:
            'Jobber tax rate id from list_tax_rates (for example Riverside county 7.75%). Sent as tax.taxRateId on TaxInputType. A top-level taxRateId is not defined on InvoiceCreateInput.',
        },
        allowCardPayments: {
          type: 'boolean',
          description:
            'Maps to InvoiceCreateInput.allowClientHubCreditCardPayments. A setting, not a charge. Omitted issuedDate keeps the invoice a draft.',
        },
        allowAchPayments: {
          type: 'boolean',
          description:
            'Maps to InvoiceCreateInput.allowClientHubAchPayments. A setting, not a charge. Omitted issuedDate keeps the invoice a draft.',
        },
        allowPartialPayments: {
          type: 'boolean',
          description:
            'Maps to InvoiceCreateInput.allowPartialPayments when that field exists. A setting, not a charge. If Jobber says the field is not defined, create retries without it and reports omittedPaymentFields. Not readable back: Invoice has no partial-payment field.',
        },
        taxCalculationMethod: {
          type: 'string',
          description: 'EXCLUSIVE (default; prices do not include tax) or INCLUSIVE.',
        },
        dueDate: { type: 'string', description: 'Optional YYYY-MM-DD due date.' },
        invoiceNet: { type: 'number', description: 'Optional payment terms in days (net).' },
      },
    },
  },
  {
    name: 'search_jobs',
    description:
      'Search Jobber jobs by job number, title, client, or city. Read-only. completedAfter (ISO timestamp) is the GBP daily window of completed field jobs. Optional completedBefore, status (prefer completed), and first/after pagination. Returns client first name, property city, and a short list of https photo URLs. Pass includeVisits to attribute the work to assigned technicians (skips photos and caps the Jobber page at 10). Does not update, complete, or email jobs. Use create_job to add a one-off job.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: 'Job number, title, client name, or city',
        },
        completedAfter: {
          type: 'string',
          description: 'ISO timestamp. Only jobs completed at or after this instant. Required for the GBP daily window.',
        },
        completedBefore: {
          type: 'string',
          description: 'ISO timestamp. Only jobs completed at or before this instant.',
        },
        status: {
          type: 'string',
          description:
            'completed (has completedAt; preferred) | archived | requires_invoicing | active | today | upcoming | all',
        },
        first: { type: 'number', description: 'Page size. Default 15, max 25.' },
        after: { type: 'string', description: 'Cursor from the previous pageInfo.endCursor' },
        includeVisits: {
          type: 'boolean',
          description:
            'Include visits (id, title, start/end, completedAt, isComplete, assignee full names) so revenue can be attributed to the techs who did the work. Default false. Skips photo URLs and caps the Jobber page at 10 to stay under query cost.',
        },
      },
    },
  },
  {
    name: 'get_job',
    description:
      'Load one Jobber job by encoded id or job number. Read-only. Same fields as search_jobs, plus the full https photo list for GBP media. Pass includeVisits for visit assignees (photos are omitted on that path). Does not update, complete, or email the job. Use create_visit to add a visit.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        jobId: { type: 'string', description: 'Encoded Jobber job id' },
        jobNumber: { type: 'string', description: 'Job number, if the id is unknown' },
        includeVisits: {
          type: 'boolean',
          description:
            'Include visit times and assigned technician names. Default false. Skips the photo list so the query stays smaller.',
        },
      },
    },
  },
  {
    name: 'close_job',
    description:
      'Close a Jobber job (jobClose). jobComplete was removed. incompleteVisits is required: COMPLETE_PAST_DESTROY_FUTURE or DESTROY_ALL (deletes every incomplete visit). Does not email or text the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['incompleteVisits'],
      properties: {
        jobId: { type: 'string', description: 'Encoded Jobber job id' },
        jobNumber: { type: 'string', description: 'Job number, if the id is unknown' },
        incompleteVisits: {
          type: 'string',
          description:
            'COMPLETE_PAST_DESTROY_FUTURE or DESTROY_ALL. Required. DESTROY_ALL deletes incomplete visits, past and future.',
        },
      },
    },
  },
  {
    name: 'cancel_job',
    description:
      'Cancel a Jobber job: deletes its open visits (visitDelete, never marks a visit complete), sets invoicing to NEVER so the closed job is Archived instead of Requires invoicing, closes it (jobClose), and adds a "Cancelled: <reason>" job note. An already-closed job (force=true) is reopened first so it can be re-filed the same way. Requires an explicit encoded jobId and a reason. Refuses invoiced, paid, or completed jobs unless force=true. dryRun=true previews. Returns before and after state, an undo note, and writes an audit line. Not available to the receptionist. Does not email or text the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId', 'reason'],
      properties: {
        jobId: { type: 'string', description: 'Required. Encoded Jobber job id (not a job number).' },
        reason: { type: 'string', description: 'Required, 5+ characters: who asked and why. Written to the audit log.' },
        force: { type: 'boolean', description: 'Override the refusal for invoiced, paid, or completed jobs. Default false.' },
        dryRun: { type: 'boolean', description: 'Read the job and return the before state and plan without changing anything.' },
      },
    },
  },
  {
    name: 'cancel_visit',
    description:
      'Cancel one visit on a job (visitDelete). Requires the encoded jobId, the visitId, and a reason. Refuses invoiced, paid, or completed jobs and completed visits unless force=true. dryRun=true previews. Returns before and after state, an undo note (create_visit args), and writes an audit line. Not available to the receptionist. Does not email or text the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId', 'visitId', 'reason'],
      properties: {
        jobId: { type: 'string', description: 'Required. Encoded Jobber job id (not a job number).' },
        reason: { type: 'string', description: 'Required, 5+ characters: who asked and why. Written to the audit log.' },
        force: { type: 'boolean', description: 'Override the refusal for invoiced, paid, or completed jobs. Default false.' },
        dryRun: { type: 'boolean', description: 'Read the job and return the before state and plan without changing anything.' },
        visitId: { type: 'string', description: 'Required. Encoded visit id from get_job includeVisits.' },
      },
    },
  },
  {
    name: 'reschedule_visit',
    description:
      'Move a visit to a new start and end (visitEditSchedule, America/Los_Angeles unless the value has a zone), optionally replacing the assigned technicians (visitEditAssignedUsers). Requires jobId, visitId, startAt, endAt, and a reason. Same refusals, dryRun, undo note, and audit line as cancel_visit. Not available to the receptionist. Does not email or text the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId', 'visitId', 'startAt', 'endAt', 'reason'],
      properties: {
        jobId: { type: 'string', description: 'Required. Encoded Jobber job id (not a job number).' },
        reason: { type: 'string', description: 'Required, 5+ characters: who asked and why. Written to the audit log.' },
        force: { type: 'boolean', description: 'Override the refusal for invoiced, paid, or completed jobs. Default false.' },
        dryRun: { type: 'boolean', description: 'Read the job and return the before state and plan without changing anything.' },
        visitId: { type: 'string', description: 'Required. Encoded visit id from get_job includeVisits.' },
        startAt: { type: 'string', description: 'New start. ISO datetime; no zone means America/Los_Angeles.' },
        endAt: { type: 'string', description: 'New end. Same rules as startAt.' },
        assigneeIds: { type: 'array', items: { type: 'string' }, description: 'Optional user ids from list_users. Replaces the assigned technicians.' },
      },
    },
  },
  {
    name: 'create_job',
    description:
      'Create a one-off Jobber job for a client property. jobCreate has no visit datetime: scheduling.createVisits is false and notifyTeam is false, then visitCreate runs when startAt and endAt are set (America/Los_Angeles). Optional line items. productOrServiceId is looked up and copied as name and street price; Jobber job lines cannot store the product id. Does not email, text, or request a review.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['clientId', 'title'],
      properties: {
        clientId: { type: 'string' },
        propertyId: {
          type: 'string',
          description: 'Required unless the client has exactly one property.',
        },
        title: { type: 'string' },
        instructions: { type: 'string' },
        lineItems: {
          type: 'array',
          items: JOB_LINE_SCHEMA,
          description:
            'Optional. productOrServiceId is resolved with product(id). The id is not sent on the job line.',
        },
        startAt: {
          type: 'string',
          description:
            'First visit start. ISO datetime. A value without a zone is America/Los_Angeles wall time. Requires endAt.',
        },
        endAt: { type: 'string', description: 'First visit end. Same timezone rules as startAt.' },
        assigneeIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'User ids from list_users. Requires startAt and endAt.',
        },
      },
    },
  },
  {
    name: 'create_visit',
    description:
      'Schedule a visit on an existing job via visitCreate. startAt and endAt are America/Los_Angeles. notifyTeam is forced off. Does not email or text the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['startAt', 'endAt'],
      properties: {
        jobId: { type: 'string', description: 'Encoded Jobber job id' },
        jobNumber: { type: 'string', description: 'Job number, if the id is unknown' },
        title: { type: 'string' },
        instructions: { type: 'string' },
        startAt: { type: 'string', description: 'ISO datetime. No zone means America/Los_Angeles wall time.' },
        endAt: { type: 'string' },
        assigneeIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'User ids from list_users.',
        },
      },
    },
  },
  {
    name: 'search_requests',
    description:
      'Search Jobber requests by title, client, or address. Read-only. Optional clientId, status, and first/after pagination. Includes the assessment start, end, and assignees when Jobber returns them. Does not email the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Title, client, or address fragment' },
        clientId: { type: 'string' },
        status: {
          type: 'string',
          description:
            'new | unscheduled | upcoming | today | overdue | assessment_completed | converted | completed | archived | all',
        },
        first: { type: 'number', description: 'Page size. Default 15, max 25.' },
        after: { type: 'string', description: 'Cursor from the previous pageInfo.endCursor' },
      },
    },
  },
  {
    name: 'get_request',
    description:
      'Load one Jobber request by encoded id, including its assessment when one exists. Read-only. Does not email the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requestId'],
      properties: {
        requestId: { type: 'string' },
      },
    },
  },
  {
    name: 'create_request',
    description:
      'Create a Jobber request for a client property. Optional on-site assessment: pass startAt and endAt (America/Los_Angeles) and assigneeIds from list_users. The assessment title cannot be set. details are stored as assessment instructions and a request note. notifyTeam is forced off. Does not email, text, or send a booking confirmation.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['clientId', 'title'],
      properties: {
        clientId: { type: 'string' },
        propertyId: {
          type: 'string',
          description: 'Required unless the client has exactly one property.',
        },
        title: { type: 'string' },
        details: { type: 'string', description: 'Notes for the request and, when scheduled, the assessment instructions.' },
        startAt: {
          type: 'string',
          description: 'Assessment start. ISO datetime. No zone means America/Los_Angeles wall time. Requires endAt.',
        },
        endAt: { type: 'string', description: 'Assessment end. Same timezone rules as startAt.' },
        assigneeIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'User ids from list_users, for example Brighton Scala. Requires startAt and endAt.',
        },
      },
    },
  },
  {
    name: 'list_notes',
    description:
      'Read note text on a Jobber job (including notes posted on its visits), client, quote, or request. Returns message, author, created time, and attachment file names and URLs. Read-only. Does not email or text the client. Pass exactly one of jobId, jobNumber, clientId, quoteId, or requestId. Optional visitId, with a job, limits visit notes to that visit.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        jobId: { type: 'string', description: 'Encoded Jobber job id.' },
        jobNumber: { type: 'string', description: 'Job number, for example 3599, when the encoded id is unknown.' },
        clientId: { type: 'string', description: 'Encoded Jobber client id.' },
        quoteId: { type: 'string', description: 'Encoded Jobber quote id.' },
        requestId: { type: 'string', description: 'Encoded Jobber request id.' },
        visitId: {
          type: 'string',
          description:
            'Optional encoded visit id. Only with a job. Returns that visit’s notes plus the job notes. Omit to include notes from the job and each of its visits.',
        },
        first: {
          type: 'number',
          description: 'Notes to read per connection. Default 25, max 50. Newest first when Jobber accepts the sort.',
        },
      },
    },
  },
  {
    name: 'create_note',
    description:
      'Add a note to a client, request, job, or quote. Uses clientCreateNote, requestCreateNote, jobCreateNote, or quoteCreateNote. Pass exactly one id. Does not email or text the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['message'],
      properties: {
        message: { type: 'string' },
        clientId: { type: 'string' },
        requestId: { type: 'string' },
        jobId: { type: 'string' },
        quoteId: { type: 'string' },
      },
    },
  },
  {
    name: 'remove_client_phone',
    description:
      'Remove ONE phone number from ONE Jobber client with clientEdit phonesToDelete. No other client field changes. dryRun defaults to TRUE: pass dryRun:false to write. Reads phones before and re-reads after. Refuses when it is the only phone; if the removed number was primary, the first remaining phone becomes primary. Re-add a number in the Jobber UI to revert. Does not email or text the client.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['clientId', 'phone'],
      properties: {
        clientId: { type: 'string', description: 'Client encoded id.' },
        phone: { type: 'string', description: 'Number to remove, any format; matched on the last 10 digits.' },
        dryRun: { type: 'boolean', description: 'Default true. false writes.' },
      },
    },
  },
  {
    name: 'list_tax_rates',
    description:
      'List Jobber tax rates (id, name, label, rate, default). Read-only. Optional query matches name, label, or description, for example "San Diego" or "7.75". Pass the id as taxRateId on create_quote_draft, update_quote_draft, edit_invoice, or create_invoice_draft.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Optional filter, e.g. San Diego or 7.75' },
      },
    },
  },
  {
    name: 'search_products',
    description:
      'Search Jobber products and services by name or description. Returns id, name, description, defaultUnitCost (street list, not internal cost), taxable, and category. If Jobber search is empty, pages the catalog and filters locally. GraphQL errors are returned instead of an empty list. For internalUnitCost, markup, and visible, use get_products.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string' },
      },
    },
  },
  {
    name: 'get_products',
    description:
      'Read Jobber products or services by id, or one page of a name/description search. Returns id, name, description, category, unitPrice (Jobber defaultUnitCost, the street/default price), defaultUnitCost, internalUnitCost, markup, taxable, visible, and archived (true when visible is false; Jobber has no archived field), plus duration, booking, and quantity-range fields. customFields and last line items are omitted. Search pages send an explicit first (default 25, max 50) so the query stays under Jobber\'s 10,000-point cap. Does not edit the catalog.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'ProductOrService encoded ids. At most 25. Do not combine with query.',
        },
        id: { type: 'string', description: 'One ProductOrService encoded id.' },
        productId: { type: 'string', description: 'One ProductOrService encoded id.' },
        query: {
          type: 'string',
          description: 'Catalog search term. One page of products(searchTerm, first, after).',
        },
        first: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Search page size. Default 25, max 50. Always sent as products(first:).',
        },
        after: { type: 'string', description: 'pageInfo.endCursor from the previous get_products search page.' },
      },
    },
  },
  {
    name: 'edit_product',
    description:
      'Edit ONE Jobber product or service with productsAndServicesEdit. Allowed fields only: internalUnitCost, unitPrice (sent as defaultUnitCost; Jobber has no unitPrice input), markup, visible (false hides it from line-item autocomplete), and description (replaces the product description text). Every other field is rejected. There is no delete. Reads the current row first and re-reads after a write so the result has before and after. dryRun returns the projected after without mutating. userErrors are returned on the error result with before.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['productId'],
      properties: {
        productId: { type: 'string', description: 'ProductOrService encoded id. One product per call.' },
        internalUnitCost: { type: 'number', description: 'Catalog cost. ProductOrService.internalUnitCost.' },
        unitPrice: {
          type: 'number',
          description: 'Street/default price. Sent as ProductsAndServicesEditInput.defaultUnitCost.',
        },
        markup: { type: 'number', description: 'Catalog markup. ProductOrService.markup.' },
        visible: {
          type: 'boolean',
          description: 'false hides the item from quote, job, and invoice line-item autocomplete.',
        },
        description: {
          type: 'string',
          description: 'Replacement product description (full text, max 4000 chars). ProductsAndServicesEditInput.description.',
        },
        dryRun: {
          type: 'boolean',
          description: 'When true, return before and the projected after without calling productsAndServicesEdit.',
        },
      },
    },
  },
  {
    name: 'create_products',
    description:
      'Create up to 25 Jobber products or services with productsAndServicesCreate. dryRun defaults to TRUE: pass dryRun:false to write. Each item: name (required, specific size and type), unitPrice (required, sent as defaultUnitCost), optional description, internalUnitCost, taxable (default true for PRODUCT), category PRODUCT|SERVICE (default PRODUCT), and sku. Skips an item when the catalog already has the same normalized name, or when its sku appears in an existing product name or description. Each created row is re-read by id. There is no delete; hide with edit_product visible:false.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: {
        items: {
          type: 'array',
          maxItems: 25,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'unitPrice'],
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              unitPrice: { type: 'number' },
              internalUnitCost: { type: 'number' },
              taxable: { type: 'boolean' },
              category: { type: 'string', enum: ['PRODUCT', 'SERVICE'] },
              sku: { type: 'string', description: 'Vendor SKU used only for the duplicate check.' },
            },
          },
        },
        dryRun: { type: 'boolean', description: 'Default true. false creates the products.' },
      },
    },
  },
  {
    name: 'list_products',
    description:
      'Read one page of the FULL Jobber catalog (products(first, after) with no search term), for backups and audits. Same fields as get_products plus totalCount. Read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        first: { type: 'integer', minimum: 1, maximum: 50 },
        after: { type: 'string' },
      },
    },
  },
  {
    name: 'qbo_status',
    description: 'READ-ONLY. QuickBooks Online connection health: realm, company name, token freshness. Returns reconnectUrl if a one-time consent is needed.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'qbo_report',
    description:
      'READ-ONLY. Run a QuickBooks Online Reports API report (TaxSummary, ProfitAndLoss, ProfitAndLossDetail, BalanceSheet, GeneralLedger, TransactionList, TrialBalance, CashFlow, AgedReceivables, AgedPayables, CustomerSales, ItemSales, etc.). Returns raw report JSON. Note: the sales tax payable balance is known to be overstated; never quote it as tax due.',
    inputSchema: {
      type: 'object',
      required: ['report'],
      properties: {
        report: { type: 'string', description: 'Report name, e.g. TaxSummary' },
        params: {
          type: 'object',
          description: 'Report query params, e.g. {"start_date":"2025-10-01","end_date":"2025-12-31","accounting_method":"Accrual","columns":"...","summarize_column_by":"Month"}',
        },
      },
    },
  },
  {
    name: 'qbo_query',
    description: 'READ-ONLY. Run a QuickBooks Online SELECT query, e.g. "select * from TaxRate" or "select * from Invoice where TxnDate >= \'2025-10-01\' MAXRESULTS 1000". Only single SELECT statements.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: { query: { type: 'string' } },
    },
  },
  ...QBO_WRITE_MCP_TOOLS,
];

export function normalizeJobberMcpToolName(name: string): string {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

export function isForbiddenJobberMcpTool(name: string): boolean {
  return (FORBIDDEN_JOBBER_MCP_TOOLS as readonly string[]).includes(normalizeJobberMcpToolName(name));
}

function textResult(payload: unknown, isError = false): McpToolResult {
  const result: McpToolResult = {
    content: [
      {
        type: 'text',
        text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
      },
    ],
  };
  if (isError) result.isError = true;
  return result;
}

function errorResult(message: string): McpToolResult {
  return textResult({ error: message, draftOnly: true }, true);
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return undefined;
}

function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${key} is required`);
  }
  return value.trim();
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseLineItems(value: unknown, field: string): QuoteLineDraft[] {
  if (!Array.isArray(value) || !value.length) {
    throw new Error(`${field} must be a non-empty array`);
  }
  return value.map((item, index) => {
    const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    const quantity = Number(row.quantity);
    const unitPrice = Number(row.unitPrice);
    if (!name) throw new Error(`${field}[${index}].name is required`);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new Error(`${field}[${index}].quantity must be a positive number`);
    }
    if (!Number.isFinite(unitPrice)) {
      throw new Error(`${field}[${index}].unitPrice must be a number`);
    }
    const optional = lineBoolean(row, 'optional', index, field);
    const recommended = lineBoolean(row, 'recommended', index, field);
    const productOrServiceId =
      typeof row.productOrServiceId === 'string' ? row.productOrServiceId.trim() : '';
    return {
      name,
      description: typeof row.description === 'string' ? row.description : undefined,
      quantity,
      unitPrice,
      taxable: row.taxable === false ? false : true,
      ...(optional === undefined ? {} : { optional }),
      ...(recommended === undefined ? {} : { recommended }),
      ...(productOrServiceId ? { productOrServiceId } : {}),
    };
  });
}

function lineBoolean(
  row: Record<string, unknown>,
  key: string,
  index: number,
  field: string
): boolean | undefined {
  const value = row[key];
  if (!(key in row) || value == null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  throw new Error(`${field}[${index}].${key} must be a boolean`);
}

function summarizeClient(client: JobberClient) {
  return {
    id: client.id,
    name: client.name || [client.firstName, client.lastName].filter(Boolean).join(' ') || null,
    companyName: client.companyName || null,
    emails: (client.emails || []).map((entry) => entry?.address).filter(Boolean),
    phones: (client.phones || []).map((entry) => entry?.number).filter(Boolean),
    properties: jobberClientProperties(client.properties).map((property) => ({
      id: property.id,
      address: property.address || null,
    })),
    quotes: (client.quotes?.nodes || [])
      .filter((quote): quote is NonNullable<typeof quote> => Boolean(quote?.id))
      .map((quote) => ({
        id: quote.id,
        quoteNumber: quote.quoteNumber ?? null,
        title: quote.title ?? null,
        quoteStatus: quote.quoteStatus ?? null,
        sentAt: quote.sentAt ?? null,
        jobberWebUri: quote.jobberWebUri ?? null,
      })),
  };
}

function summarizeQuote(quote: JobberQuoteDetail) {
  return {
    id: quote.id,
    quoteNumber: quote.quoteNumber ?? null,
    title: quote.title ?? null,
    quoteStatus: quote.quoteStatus ?? null,
    sentAt: quote.sentAt ?? null,
    createdAt: quote.createdAt ?? null,
    message: quote.message ?? null,
    jobberWebUri: quote.jobberWebUri ?? null,
    amounts: quote.amounts ?? null,
    client: quote.client
      ? {
          id: quote.client.id ?? null,
          name: quote.client.name ?? null,
          companyName: quote.client.companyName ?? null,
        }
      : null,
    property: quote.property
      ? { id: quote.property.id ?? null, address: quote.property.address ?? null }
      : null,
    salesperson: summarizeJobberSalesperson(quote.salesperson),
    lineItems: (quote.lineItems?.nodes || [])
      .filter((line): line is NonNullable<typeof line> => Boolean(line))
      .map((line) => ({
        id: line.id ?? null,
        name: line.name ?? null,
        description: line.description ?? null,
        quantity: line.quantity ?? null,
        unitPrice: line.unitPrice ?? null,
        taxable: typeof line.taxable === 'boolean' ? line.taxable : null,
        optional: typeof line.optional === 'boolean' ? line.optional : null,
        recommended: typeof line.recommended === 'boolean' ? line.recommended : null,
      })),
    draft: !quote.sentAt && (quote.quoteStatus || 'draft').toLowerCase() === 'draft',
  };
}

export type JobberMcpDeps = JobberDeps & {
  actor?: string;
  qboFetch?: typeof fetch;
  qboAccessToken?: string;
  qboAudit?: (entry: QboAuditEntry) => Promise<void>;
  qboProductionRealmId?: string;
  qboQuery?: (query: string) => Promise<unknown>;
  loadJobberInvoices?: (numbers: string[]) => Promise<any[]>;
  loadBatch?: (batchId: string) => Promise<any[]>;
  readCloseDate?: () => Promise<string | null>;
};

export async function callJobberMcpTool(
  name: string,
  args: Record<string, unknown>,
  deps?: JobberMcpDeps
): Promise<McpToolResult> {
  if (name.startsWith('qbo_delete') || name === 'qbo_deactivate') {
    return errorResult(
      'QuickBooks delete and deactivate tools are not on this gateway. Void an invoice or payment with qbo_void. Reverse a journal entry with qbo_journal_entry.'
    );
  }
  if (isForbiddenJobberMcpTool(name)) {
    return errorResult(
      'This gateway cannot send, approve, convert, or delete quotes, cannot send or mark invoices sent, cannot email or text a client, and has no payroll write tools. list_timesheet_entries reads hours only. jobComplete was removed; use close_job.'
    );
  }

  try {
    switch (name) {
      case 'search_clients': {
        const query = requiredString(args, 'query');
        const clients = await searchClients(query, deps);
        return textResult({
          query,
          count: clients.length,
          clients: clients.map(summarizeClient),
        });
      }
      case 'get_client': {
        const client = await getClientById(requiredString(args, 'clientId'), deps);
        return textResult({ client: summarizeClient(client) });
      }
      case 'create_client': {
        assertNoNotifyArgs(args);
        const created = await createClient(parseCreateClientArgs(args), deps);
        return textResult({
          created: created.created,
          notified: false,
          warning: created.warning ?? null,
          matches: created.matches.map((match) => ({
            matchedBy: match.matchedBy,
            client: summarizeClient(match.client),
          })),
          client: created.client ? summarizeClient(created.client) : null,
          note: created.created
            ? 'Created with clientCreate. Reminder, follow-up, and smsAllowed flags are false. Nothing was emailed or texted.'
            : created.warning,
        });
      }
      case 'create_property': {
        assertNoNotifyArgs(args);
        const property = await createProperty(
          {
            clientId: requiredString(args, 'clientId'),
            address: parsePropertyAddressArgs(args),
          },
          deps
        );
        return textResult({
          notified: false,
          property,
          note: 'Created with propertyCreate. Nothing was emailed or texted.',
        });
      }
      case 'edit_property': {
        assertNoNotifyArgs(args);
        const result = await editProperty(parseEditPropertyArgs(args), deps);
        return textResult({
          ...result,
          note: result.dryRun
            ? result.status === 'unchanged'
              ? 'dryRun: propertyEdit was not called. Address already matches. Nothing was emailed or texted.'
              : 'dryRun: propertyEdit was not called. would_update is the propertyEdit input that would be sent. Pass dryRun:false to write. Nothing was emailed or texted.'
            : result.mutated
              ? 'Updated with propertyEdit. after is a fresh read. Nothing was emailed or texted.'
              : 'Address already matched. propertyEdit was not called. Nothing was emailed or texted.',
        });
      }
      case 'list_users': {
        const query = optionalString(args, 'query');
        const listed = await listUsers(query, deps);
        return textResult({
          query: query || null,
          count: listed.users.length,
          truncated: listed.truncated,
          users: listed.users,
          note: 'Read-only. Pass users[].id as assigneeIds. Prefer status ACTIVATED. This does not invite or email anyone.',
        });
      }
      case 'list_tasks': {
        const listed = await listTasks(
          {
            assigneeId: optionalString(args, 'assigneeId'),
            status: optionalString(args, 'status'),
            limit: optionalNumber(args, 'limit'),
          },
          deps
        );
        return textResult({
          assigneeId: listed.assigneeId,
          status: listed.status,
          count: listed.tasks.length,
          truncated: listed.truncated,
          tasks: listed.tasks,
          occursWithin: listed.occursWithin,
          covered: listed.covered,
          queries: listed.queries,
          note: listed.truncated
            ? 'Read-only. More tasks exist than this response includes. queries lists each scheduledItems call (fetched, kept, error). covered is the date range those calls requested. Task has no color or label field. Nothing was created, edited, or deleted.'
            : 'Read-only. queries lists each scheduledItems call (fetched, kept, error). covered is the date range those calls requested. Task has no color or label field. Nothing was created, edited, or deleted.',
        });
      }
      case 'create_task': {
        assertNoNotifyArgs(args);
        const created = await createTask(parseCreateTaskArgs(args), deps);
        return textResult(
          {
            ...created,
            note:
              created.status === 'would_create'
                ? 'dryRun: taskCreate was not called. emailAssignments would be false. Pass dryRun:false to create. Nothing was emailed or texted.'
                : created.status === 'created'
                  ? 'Created with taskCreate. emailAssignments is false. The task was re-read with task(id) when that read succeeded. Nothing was emailed or texted.'
                  : 'taskCreate returned userErrors. taskEdit and taskDelete were not called. Nothing was emailed or texted.',
          },
          created.status === 'failed'
        );
      }
      case 'search_quotes': {
        const query = optionalString(args, 'query');
        const status = optionalString(args, 'status');
        const quotes = await searchQuotes({ searchTerm: query, status }, deps);
        return textResult({
          query: query || null,
          status: status || null,
          count: quotes.length,
          quotes: quotes.map(summarizeQuote),
        });
      }
      case 'get_quote': {
        const quote = await getQuoteById(requiredString(args, 'quoteId'), deps);
        return textResult({ quote: summarizeQuote(quote) });
      }
      case 'create_quote_draft': {
        const title = requiredString(args, 'title');
        const message = requiredString(args, 'message');
        if (mentionsGpFlag(title)) {
          throw new Error('Quote title must not contain GP FLAG math');
        }
        const clientId = requiredString(args, 'clientId');
        let propertyId = optionalString(args, 'propertyId');
        if (!propertyId) {
          const client = await getClientById(clientId, deps);
          propertyId = resolveQuoteCreatePropertyId(undefined, client.properties);
        }
        const salespersonId =
          optionalString(args, 'salespersonId') || (await findBrightonSalespersonId(deps));
        const quote = await createUnsentQuote(
          {
            clientId,
            propertyId,
            title,
            message,
            salespersonId,
            taxRateId: optionalString(args, 'taxRateId'),
            allowCardPayments: optionalBoolean(args, 'allowCardPayments'),
            allowAchPayments: optionalBoolean(args, 'allowAchPayments'),
            lineItems: parseLineItems(args.lineItems, 'lineItems'),
            internalNote: optionalString(args, 'internalNote'),
          },
          deps
        );
        return textResult({
          draft: true,
          sentAt: null,
          note: 'Draft stays unsent. No send/approve/convert tools exist on this gateway.',
          quote: {
            ...quote,
            salesperson: summarizeJobberSalesperson(quote.salesperson),
          },
        });
      }
      case 'update_quote_draft': {
        const addLineItems = Array.isArray(args.addLineItems)
          ? parseLineItems(args.addLineItems, 'addLineItems')
          : undefined;
        const updateLineItems = Array.isArray(args.updateLineItems)
          ? parseQuoteLineEdits(args.updateLineItems)
          : undefined;
        const removeLineItemIds = Array.isArray(args.removeLineItemIds)
          ? parseRemoveLineItemIds(args.removeLineItemIds)
          : undefined;
        const quote = await updateUnsentQuoteDraft(
          {
            quoteId: requiredString(args, 'quoteId'),
            title: optionalString(args, 'title'),
            message: optionalString(args, 'message'),
            taxRateId: optionalString(args, 'taxRateId'),
            salespersonId: optionalString(args, 'salespersonId'),
            allowCardPayments: optionalBoolean(args, 'allowCardPayments'),
            allowAchPayments: optionalBoolean(args, 'allowAchPayments'),
            addLineItems,
            updateLineItems,
            removeLineItemIds,
          },
          deps
        );
        return textResult({
          draft: true,
          sentAt: quote.sentAt ?? null,
          note: 'Draft stays unsent. Line edits and deletes ran only because the quote was still an unsent draft. This tool cannot send the quote to the customer.',
          quote: summarizeQuote(quote),
        });
      }
      case 'delete_quote_draft': {
        assertNoNotifyArgs(args);
        const rejected = [
          'transitionQuoteTo',
          'sentAt',
          'status',
          'quoteStatus',
          'message',
          'title',
          'lineItems',
          'send',
        ].filter((key) => args[key] != null);
        if (rejected.length) {
          throw new Error(`delete_quote_draft only removes an unsent draft. Refusing ${rejected.join(', ')}.`);
        }
        const quoteNumber =
          optionalString(args, 'quoteNumber') ??
          (typeof args.quoteNumber === 'number' && Number.isFinite(args.quoteNumber)
            ? String(args.quoteNumber)
            : undefined);
        const result = await deleteUnsentQuoteDraft(
          {
            quoteId: optionalString(args, 'quoteId'),
            quoteNumber,
          },
          deps
        );
        return textResult({
          ...result,
          note:
            result.method === 'quoteDelete'
              ? 'Removed an unsent draft with quoteDelete. Nothing was sent, approved, or converted.'
              : 'Archived an unsent draft with quoteArchive because quoteDelete is not on this Jobber schema. Nothing was sent, approved, or converted.',
        });
      }
      case 'set_quote_salesperson': {
        assertNoNotifyArgs(args);
        const rejected = [
          'title',
          'message',
          'lineItems',
          'addLineItems',
          'updateLineItems',
          'removeLineItemIds',
          'taxRateId',
          'status',
          'quoteStatus',
          'sentAt',
          'transitionQuoteTo',
        ].filter((key) => args[key] != null);
        if (rejected.length) {
          throw new Error(
            `set_quote_salesperson only changes salesperson. Refusing ${rejected.join(', ')}.`
          );
        }
        const result = await setQuoteSalesperson(
          {
            quoteId: requiredString(args, 'quoteId'),
            salespersonId: requiredString(args, 'salespersonId'),
          },
          deps
        );
        const salesperson = summarizeJobberSalesperson(result.quote.salesperson);
        return textResult({
          notified: false,
          sent: false,
          changed: result.changed,
          salesperson,
          quote: summarizeQuote(result.quote),
          note: result.changed
            ? 'Changed only the salesperson via quoteEdit. Never contacts the customer. Did not send, resend, or notify. Did not change line items, amounts, message, or status.'
            : 'Salesperson was already this user. No quoteEdit was sent. Never contacts the customer.',
        });
      }
      case 'search_invoices': {
        const query = optionalString(args, 'query');
        const status = optionalString(args, 'status');
        const unpaid = optionalBoolean(args, 'unpaid') ?? false;
        const overdue = optionalBoolean(args, 'overdue') ?? false;
        const issuedBefore = optionalString(args, 'issuedBefore');
        const result = await searchInvoices(
          {
            query,
            status,
            unpaid,
            overdue,
            issuedBefore,
            first: optionalNumber(args, 'first'),
            after: optionalString(args, 'after'),
            includeLineItems: optionalBoolean(args, 'includeLineItems') ?? false,
            includeJobs: optionalBoolean(args, 'includeJobs') ?? false,
          },
          deps
        );
        return textResult({
          query: query || null,
          status: status || null,
          unpaid,
          overdue,
          issuedBefore: issuedBefore || null,
          count: result.invoices.length,
          pageInfo: result.pageInfo,
          invoices: result.invoices,
          note: [
            result.note,
            'Read-only search. Use create_invoice_draft or edit_invoice to write. This gateway cannot send invoices or record payments.',
          ]
            .filter(Boolean)
            .join(' '),
        });
      }
      case 'list_quotes_approved': {
        const after = optionalString(args, 'after');
        const before = optionalString(args, 'before');
        if (!after || !before) return errorResult('after and before (ISO timestamps) are required.');
        const result = await listApprovedQuotes({ after, before, maxPages: optionalNumber(args, 'maxPages'), status: optionalString(args, 'status') === 'converted' ? 'converted' : 'approved', cursor: optionalString(args, 'cursor') || null }, deps);
        return textResult({ after, before, ...result, note: 'Read-only. Approval time is Jobber transitionedAt (time the quote entered its current status).' });
      }
      case 'list_timesheet_entries': {
        const listed = await listTimesheetEntries(
          {
            startDate: optionalString(args, 'startDate'),
            endDate: optionalString(args, 'endDate'),
            after: optionalString(args, 'after'),
            before: optionalString(args, 'before'),
            userId: optionalString(args, 'userId'),
            assignedTo: optionalString(args, 'assignedTo'),
            isApproved: optionalBoolean(args, 'isApproved') ?? null,
            first: optionalNumber(args, 'first'),
            cursor: optionalString(args, 'cursor'),
            maxPages: optionalNumber(args, 'maxPages'),
          },
          deps
        );
        return textResult({
          ...listed,
          note: listed.truncated
            ? 'Read-only. More timesheet entries exist than this response includes. Pass nextCursor as cursor to continue. employees and totals cover only the entries in this response. Duration uses finalDuration (0 while ticking). regularHours/overtimeHours are a 40-hour review split, not a payroll run. Nothing was created, approved, or marked paid.'
            : 'Read-only. Duration uses finalDuration (0 while ticking). Daily dates are America/Los_Angeles from startAt. regularHours/overtimeHours are a 40-hour review split, not a payroll run. paid is true when Jobber returned paidBy. payable is not on the 2025-01-20 TimeSheetEntry schema. Nothing was created, approved, or marked paid.',
        });
      }
      case 'list_payment_records': {
        const after = optionalString(args, 'after');
        const before = optionalString(args, 'before');
        if (!after || !before) return errorResult('after and before (ISO timestamps) are required.');
        const result = await listPaymentRecords({ after, before, maxPages: optionalNumber(args, 'maxPages') }, deps);
        const includeRecords = optionalBoolean(args, 'includeRecords') ?? false;
        return textResult({
          after, before, count: result.count, totals: result.totals, truncated: result.truncated,
          records: includeRecords ? result.records : undefined,
          note: 'Read-only. Cash received by payment date; net = payments + deposits − refunds/failed ACH.',
        });
      }
      case 'get_invoice': {
        const invoice = await getInvoice(
          {
            invoiceId: optionalString(args, 'invoiceId'),
            invoiceNumber: optionalString(args, 'invoiceNumber'),
            includeLineItems: optionalBoolean(args, 'includeLineItems') ?? true,
            includeJobs: optionalBoolean(args, 'includeJobs') ?? false,
          },
          deps
        );
        return textResult({
          invoice,
          note: "Read-only. Use edit_invoice to set message, taxRateId, or Client Hub card, ACH, and partial-payment settings. Jobber's API cannot edit invoice line items; use the Jobber web UI. This gateway cannot send invoices or record payments.",
        });
      }
      case 'edit_invoice': {
        assertNoInvoicePaymentOptions(args);
        const addLineItems = Array.isArray(args.addLineItems)
          ? parseInvoiceLineDrafts(args.addLineItems, 'addLineItems')
          : undefined;
        const updateLineItems = Array.isArray(args.updateLineItems)
          ? parseInvoiceLineUpdates(args.updateLineItems)
          : undefined;
        const removeLineItemIds = Array.isArray(args.removeLineItemIds)
          ? parseRemoveLineItemIds(args.removeLineItemIds)
          : undefined;
        const invoice = await editInvoice(
          {
            invoiceId: optionalString(args, 'invoiceId'),
            invoiceNumber: optionalString(args, 'invoiceNumber'),
            addLineItems,
            updateLineItems,
            removeLineItemIds,
            message: optionalString(args, 'message'),
            taxRateId: optionalString(args, 'taxRateId'),
            allowCardPayments: optionalBoolean(args, 'allowCardPayments'),
            allowAchPayments: optionalBoolean(args, 'allowAchPayments'),
            allowPartialPayments: optionalBoolean(args, 'allowPartialPayments'),
          },
          deps
        );
        return textResult({
          sent: false,
          emailed: false,
          collected: false,
          invoice,
          note: 'Updated with invoiceEdit. Tax and Client Hub payment settings are refused while issuedDate is empty. Nothing was emailed, texted, or charged.',
        });
      }
      case 'create_invoice_draft': {
        const message = optionalString(args, 'message');
        if (!message?.trim()) {
          throw new Error('message is required (customer-facing client message on the invoice)');
        }
        const lineItems = Array.isArray(args.lineItems)
          ? parseInvoiceLineDrafts(args.lineItems, 'lineItems')
          : undefined;
        const taxMethod = optionalString(args, 'taxCalculationMethod');
        const created = await createInvoiceDraftFromJob(
          {
            jobId: optionalString(args, 'jobId'),
            jobNumber: optionalString(args, 'jobNumber'),
            subject: optionalString(args, 'subject'),
            message,
            lineItems,
            taxRateId: optionalString(args, 'taxRateId'),
            taxCalculationMethod: taxMethod ? normalizeInvoiceTaxMethod(taxMethod) : undefined,
            dueDate: optionalString(args, 'dueDate'),
            invoiceNet: optionalNumber(args, 'invoiceNet'),
            allowCardPayments: optionalBoolean(args, 'allowCardPayments'),
            allowAchPayments: optionalBoolean(args, 'allowAchPayments'),
            allowPartialPayments: optionalBoolean(args, 'allowPartialPayments'),
          },
          deps
        );
        return textResult({
          draft: !created.invoice.issuedDate && created.invoice.invoiceStatus === 'draft',
          sent: false,
          emailed: false,
          invoiceStatus: created.invoiceStatus,
          issuedDate: created.invoice.issuedDate,
          omittedPaymentFields: created.omittedPaymentFields,
          invoice: created.invoice,
          note: created.omittedPaymentFields.length
            ? `Created with invoiceCreate. issuedDate was not set. invoiceMarkAsSent was not called. Jobber does not define ${created.omittedPaymentFields.join(', ')} on InvoiceCreateInput, so those settings were left off this draft. Nothing was emailed or texted.`
            : 'Created with invoiceCreate only (includes client message). taxRateId was sent as tax.taxRateId. issuedDate was not set. invoiceMarkAsSent was not called. Nothing was emailed or texted.',
        });
      }
      case 'search_jobs': {
        const query = optionalString(args, 'query');
        const status = optionalString(args, 'status');
        const completedAfter = optionalString(args, 'completedAfter');
        const completedBefore = optionalString(args, 'completedBefore');
        const result = await searchJobs(
          {
            query,
            status,
            completedAfter,
            completedBefore,
            first: optionalNumber(args, 'first'),
            after: optionalString(args, 'after'),
            includeVisits: optionalBoolean(args, 'includeVisits') ?? false,
          },
          deps
        );
        return textResult({
          query: query || null,
          status: status || null,
          completedAfter: completedAfter || null,
          completedBefore: completedBefore || null,
          count: result.jobs.length,
          pageInfo: result.pageInfo,
          jobs: result.jobs,
          note: [
            result.note,
            'Read-only search. Use create_job or create_visit to write, and close_job to close. This gateway cannot email a job.',
          ]
            .filter(Boolean)
            .join(' '),
        });
      }
      case 'get_job': {
        const job = await getJob(
          {
            jobId: optionalString(args, 'jobId'),
            jobNumber: optionalString(args, 'jobNumber'),
            includeVisits: optionalBoolean(args, 'includeVisits') ?? false,
          },
          deps
        );
        return textResult({
          job,
          note: 'Read-only. Use create_visit to add a visit and close_job to close. This gateway cannot email a job.',
        });
      }
      case 'close_job': {
        const job = await closeJob(
          {
            jobId: optionalString(args, 'jobId'),
            jobNumber: optionalString(args, 'jobNumber'),
            incompleteVisits: normalizeIncompleteVisits(optionalString(args, 'incompleteVisits')),
          },
          deps
        );
        return textResult({
          closed: true,
          emailed: false,
          job,
          note: 'Closed with jobClose. jobComplete was not called. Nothing was emailed or texted.',
        });
      }
      case 'cancel_job': {
        assertNoNotifyArgs(args);
        const result = await cancelJob(
          {
            jobId: args.jobId,
            reason: args.reason,
            force: optionalBoolean(args, 'force'),
            dryRun: optionalBoolean(args, 'dryRun'),
          },
          deps
        );
        return textResult(result);
      }
      case 'cancel_visit': {
        assertNoNotifyArgs(args);
        const result = await cancelVisit(
          {
            jobId: args.jobId,
            visitId: args.visitId,
            reason: args.reason,
            force: optionalBoolean(args, 'force'),
            dryRun: optionalBoolean(args, 'dryRun'),
          },
          deps
        );
        return textResult(result);
      }
      case 'reschedule_visit': {
        assertNoNotifyArgs(args);
        const result = await rescheduleVisit(
          {
            jobId: args.jobId,
            visitId: args.visitId,
            startAt: args.startAt,
            endAt: args.endAt,
            assigneeIds: parseAssigneeIds(args.assigneeIds),
            reason: args.reason,
            force: optionalBoolean(args, 'force'),
            dryRun: optionalBoolean(args, 'dryRun'),
          },
          deps
        );
        return textResult(result);
      }
      case 'create_job': {
        assertNoNotifyArgs(args);
        const created = await createJob(parseCreateJobArgs(args), deps);
        return textResult({
          notified: false,
          job: created.job,
          visits: created.visits,
          visitError: created.visitError,
          limitations: created.limitations,
          note: 'Created with jobCreate (createVisits false, notifyTeam false, allowReviewRequest false). A first visit, when startAt and endAt are set, is visitCreate. Nothing was emailed or texted.',
        });
      }
      case 'create_visit': {
        assertNoNotifyArgs(args);
        const visits = await createVisit(parseCreateVisitArgs(args), deps);
        return textResult({
          notified: false,
          visits,
          note: 'Scheduled with visitCreate. notifyTeam is false. Nothing was emailed or texted.',
        });
      }
      case 'search_requests': {
        const query = optionalString(args, 'query');
        const status = optionalString(args, 'status');
        const result = await searchRequests(
          {
            query,
            clientId: optionalString(args, 'clientId'),
            status,
            first: optionalNumber(args, 'first'),
            after: optionalString(args, 'after'),
          },
          deps
        );
        return textResult({
          query: query || null,
          status: status || null,
          count: result.requests.length,
          pageInfo: result.pageInfo,
          requests: result.requests,
          note: 'Read-only. Use create_request to add a request and schedule an assessment. This does not email the client.',
        });
      }
      case 'get_request': {
        const request = await getRequest(requiredString(args, 'requestId'), deps);
        return textResult({
          request,
          note: 'Read-only. This does not email the client.',
        });
      }
      case 'create_request': {
        assertNoNotifyArgs(args);
        const created = await createRequest(
          {
            clientId: requiredString(args, 'clientId'),
            propertyId: optionalString(args, 'propertyId'),
            title: requiredString(args, 'title'),
            details: optionalString(args, 'details'),
            startAt: optionalString(args, 'startAt'),
            endAt: optionalString(args, 'endAt'),
            assigneeIds: parseAssigneeIds(args.assigneeIds),
          },
          deps
        );
        return textResult({
          notified: false,
          scheduledAssessment: created.scheduledAssessment,
          request: created.request,
          noteId: created.noteId,
          noteError: created.noteError,
          limitations: created.limitations,
          note: created.scheduledAssessment
            ? 'Created with requestCreate and an assessment schedule. notifyTeam is false. Nothing was emailed or texted.'
            : 'Created with requestCreate. No assessment was scheduled. Nothing was emailed or texted.',
        });
      }
      case 'list_notes': {
        const listed = await listNotes(parseListNotesArgs(args), deps);
        return textResult({
          ...listed,
          note: listed.visitNotesError
            ? `Read-only. Job notes are included. Visit notes could not be read: ${listed.visitNotesError} Nothing was emailed or texted.`
            : listed.truncated
              ? 'Read-only. Some notes or visits were not included (pass a larger first, max 50, or a visitId). Nothing was emailed or texted.'
              : 'Read-only. Nothing was emailed or texted.',
        });
      }
      case 'create_note': {
        assertNoNotifyArgs(args);
        const note = await createNote(parseCreateNoteArgs(args), deps);
        return textResult({
          notified: false,
          target: note.target,
          id: note.id,
          noteId: note.noteId,
          message: note.message,
          note: 'Saved with the matching CreateNote mutation. Nothing was emailed or texted.',
        });
      }
      case 'remove_client_phone': {
        assertNoNotifyArgs(args);
        const result = await removeClientPhone(parseRemoveClientPhoneArgs(args), deps);
        return textResult({
          ...result,
          notified: false,
          note: result.dryRun
            ? 'dryRun: clientEdit was not called. after is the projected phone list.'
            : result.mutated
              ? 'Removed with clientEdit phonesToDelete. after is a fresh read. Nothing was emailed or texted.'
              : 'Client did not have that number. clientEdit was not called.',
        });
      }
      case 'list_tax_rates': {
        const query = optionalString(args, 'query');
        const taxRates = await listTaxRates(query, deps);
        return textResult({
          query: query || null,
          count: taxRates.length,
          taxRates,
          note: 'Read-only. Pass taxRates[].id as taxRateId on create_quote_draft, update_quote_draft, edit_invoice, or create_invoice_draft. This does not change a rate or send anything.',
        });
      }
      case 'search_products': {
        const query = requiredString(args, 'query');
        const result = await searchProducts(query, deps);
        return textResult({
          query,
          count: result.products.length,
          matchedBy: result.matchedBy,
          truncated: result.truncated,
          products: result.products,
          note: 'defaultUnitCost is catalog/street list, not internal cost. Use get_products for internalUnitCost, markup, and visible. Do not use this to invent 60% GP raises.',
        });
      }
      case 'get_products': {
        const result = await getProducts(parseGetProductsArgs(args), deps);
        return textResult({
          ...result,
          count: result.products.length,
          note: 'unitPrice is Jobber defaultUnitCost (street/default price). internalUnitCost is catalog cost. archived is true when visible is false; Jobber has no separate archived field. This does not edit the catalog.',
        });
      }
      case 'edit_product': {
        const result = await editProduct(parseEditProductArgs(args), deps);
        return textResult({
          ...result,
          note: result.dryRun
            ? 'dryRun: productsAndServicesEdit was not called. after is the projected row. Pass before.internalUnitCost, before.unitPrice, before.markup, and before.visible to edit_product to revert a later write. Nothing was deleted.'
            : result.mutated
              ? 'Updated one product with productsAndServicesEdit. after is a fresh read. Pass before.internalUnitCost, before.unitPrice, before.markup, and before.visible to edit_product to revert. Nothing was deleted.'
              : 'Catalog already matched. productsAndServicesEdit was not called. Nothing was deleted.',
        });
      }
      case 'create_products': {
        const parsed = parseCreateProductsArgs(args);
        const results = await createProducts(parsed, deps);
        const counts: Record<string, number> = {};
        for (const row of results) counts[row.status] = (counts[row.status] || 0) + 1;
        return textResult({
          dryRun: parsed.dryRun,
          counts,
          results,
          note: parsed.dryRun
            ? 'dryRun: productsAndServicesCreate was not called. Pass dryRun:false to create would_create rows.'
            : 'Created rows were re-read by id. Nothing was deleted. Hide a row with edit_product visible:false.',
        });
      }
      case 'list_products': {
        const result = await listProductsPage(parseListProductsArgs(args), deps);
        return textResult({ ...result, count: result.products.length, note: 'Read-only full catalog page.' });
      }
      case 'qbo_status':
        return textResult(await qboStatus());
      case 'qbo_report': {
        const report = requiredString(args, 'report');
        const params = (args.params && typeof args.params === 'object' ? args.params : {}) as Record<string, unknown>;
        return textResult(await runQboReport(report, params));
      }
      case 'qbo_query':
        return textResult(await runQboQuery(requiredString(args, 'query')));
      default:
        if (isQboWriteTool(name)) {
          return callQboWriteTool(name, args, {
            env: deps?.env,
            actor: deps?.actor || 'unknown',
            fetchImpl: deps?.qboFetch,
            accessToken: deps?.qboAccessToken,
            audit: deps?.qboAudit,
            productionRealmId: deps?.qboProductionRealmId,
            qboQuery: deps?.qboQuery,
            loadJobberInvoices: deps?.loadJobberInvoices,
            loadBatch: deps?.loadBatch,
            readCloseDate: deps?.readCloseDate,
          });
        }
        return errorResult(`Unknown tool: ${name}`);
    }
  } catch (error) {
    if (error instanceof ProductEditUserError) {
      return textResult(
        {
          error: error.message,
          userErrors: error.userErrors,
          before: error.before,
          after: null,
          mutated: false,
          dryRun: false,
          productId: error.productId,
        },
        true
      );
    }
    const message = error instanceof Error ? error.message : 'Jobber tool failed';
    return errorResult(message);
  }
}

export function createJobberMcpDispatcher(deps?: JobberMcpDeps): McpDispatcher {
  return {
    serverInfo: {
      name: JOBBER_MCP_SERVER_NAME,
      version: JOBBER_MCP_SERVER_VERSION,
    },
    instructions: JOBBER_MCP_INSTRUCTIONS,
    tools: JOBBER_MCP_TOOLS,
    callTool: (name, args) => callJobberMcpTool(name, args, deps),
  };
}

export async function jobberMcpHealthBody(
  authenticatedAs: string,
  env: NodeJS.ProcessEnv = process.env
) {
  const durableTokenStore = await diagnoseJobberDurableStore({ env });
  return {
    ok: true,
    server: JOBBER_MCP_SERVER_NAME,
    version: JOBBER_MCP_SERVER_VERSION,
    transport: 'streamable-http',
    authenticatedAs,
    tools: JOBBER_MCP_TOOLS.map((tool) => tool.name),
    safety: {
      draftOnly: true,
      quoteSalespersonAnyStatus: true,
      sendsQuotes: false,
      sendsInvoices: false,
      invoiceMutations: true,
      productMutations: true,
      deletesProducts: false,
      jobMutations: true,
      clientMutations: true,
      requestMutations: true,
      visitMutations: true,
      emailsCustomers: false,
      notifiesClients: false,
      paymentOptionEdits: true,
      payroll: false,
      ...qboWriteSafety(env),
      forbidden: [...FORBIDDEN_JOBBER_MCP_TOOLS],
    },
    durableTokenStore,
  };
}
