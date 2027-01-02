# Shared Jobber MCP gateway

Remote Streamable HTTP MCP on this Next.js app so shop bots (Travis, Damien, Brighton / Grok Bot / Cursor) can look up Jobber clients, **create clients and properties**, **edit a property address** (`edit_property`, dry-run by default), **create requests and schedule on-site assessments**, **create one-off jobs and visits**, **create tasks** (`create_task`, dry-run by default), **add notes and read note text** (jobs, including visit notes, plus clients, quotes, and requests), **draft quotes, edit or delete line items on unsent drafts, and delete an unsent draft**, **read invoices, edit tax plus Client Hub payment settings, and add, edit, or delete lines on an unsent invoice draft** (never send, and never edit lines once the invoice is issued), **read jobs and close them**, **read completed jobs with photo URLs** (GBP posts and photo backfill), and **read catalog cost/price and edit one product's cost, price, markup, or visibility** (never delete) without holding Jobber OAuth secrets on their machines.

**Endpoint:** `https://scws-jobs.vercel.app/api/mcp/jobber`  
**Transport:** Streamable HTTP (JSON-RPC `POST`). Stateless — no SSE session.  
**Auth:** `Authorization: Bearer <named MCP key>` from `JOBBER_MCP_API_KEYS`.  
**Jobber OAuth:** stays on this app. `JOBBER_ACCESS_TOKEN` / `JOBBER_REFRESH_TOKEN` seed Supabase `settings.jobber_oauth` once, only when that row is empty. After that, the row is the only refresh writer. A failed durable read is an error, not permission to refresh the env pair. See `docs/JOBBER_OAUTH.md`. Do not refresh Jobber from a box or laptop script.

## Safety

Quote writes and new invoices are **unsent**. Nothing in this gateway emails, texts, or notifies a client. Notify, reminder, review-request, and booking-confirmation flags are forced off and are not tool arguments. `invoiceMarkAsSent` is not exposed (it does not email, and it still is not called). `jobComplete` is not in Jobber's API; closing is `close_job`.

| Allowed | Not exposed |
| --- | --- |
| Search / get / create clients (deduped by email or full name) | Send quote to customer |
| Add a property to a client | Approve / convert quote |
| Edit a property address (`edit_property`: `propertyEdit`, `dryRun` defaults to true) | Setting a property as primary (`isBillingAddress` is read-only; no primary input) |
| List users (ids for assignment) | Delete a sent, approved, converted, or archived quote |
| List tasks (`list_tasks`: open or completed, optional assignee) | Edit or delete a task (`taskEdit`, `taskDelete`) |
| Create a task (`create_task`: `taskCreate` only, `dryRun` defaults to true) | Assignment email, reminder, or any customer notify (`emailAssignments` forced false; `teamReminderOffset` omitted) |
| Search / get quotes | Payroll |
| Create unsent quote draft | Invoice send, mark-sent, or record payment |
| Update unsent draft (title, message, add/edit/delete lines, taxRateId, salesperson) | Editing or deleting lines on a sent, approved, or converted quote |
| Delete an unsent draft (`delete_quote_draft`) | Marking a draft awaiting response so it can be archived |
| Set salesperson on a quote in any status (`set_quote_salesperson`) | Sending, resending, or changing anything except salesperson |
| Search products for line names / street list | Record or collect a payment |
| Read product cost, street price, markup, and visible (`get_products`) | Delete a product, or edit name, description, tax, or category |
| Edit one product's cost, price, markup, or visibility (`edit_product`, optional `dryRun`) | Any product field outside that allow-list |
| List tax rates (id, name, label, rate, default) | Changing the tax-rate catalog, or invoice line edits once the invoice is issued, sent, or paid |
| Search / get invoices | `jobComplete` (removed) |
| Set an invoice tax rate and Client Hub card, ACH, and partial-payment settings | Job update or send |
| Add, edit, or delete lines on an unsent invoice draft | Invoice line edits on an issued, sent, or paid invoice |
| Create unsent invoice draft from a job | Visit complete, or any client email / text / booking confirmation |
| Search / get jobs (completed window + photo URLs) | Assessment title (not on `AssessmentCreateInput`) |
| Create a one-off job and schedule a visit | A visit datetime on `jobCreate` (use `visitCreate`) |
| Search / get requests | Request form answers (`requestDetails` is a form, not notes) |
| Create a request and schedule its assessment | A product id stored on a job line |
| Add a note on a client, request, job, or quote | Generic `noteCreate` (use the per-object CreateNote mutation) |
| Read note text (`list_notes`: message, author, created time, attachment names and URLs), including visit notes on a job | Editing or deleting notes |
| Close a job (`jobClose` + incomplete-visit decision) | Client email, text, or booking confirmation |

`create_quote_draft`, `update_quote_draft`, and `delete_quote_draft` never set `transitionQuoteTo` or `sentAt`. Customer-facing title/message must not contain GP FLAG math. Internal notes may.

`delete_quote_draft` loads the quote and refuses unless it is an unsent draft (`sentAt` empty and status `draft`). It calls `quoteDelete`. The public 2025-01-20 schema has no `quoteDelete` and no `quoteArchive` field. When Jobber responds that `quoteDelete` is not a field on `Mutation`, the tool calls `quoteArchive` and reports `method: "quoteArchive"`. A `userError` from `quoteDelete` is returned as-is and does not archive the quote. The tool never marks the quote awaiting response. The response `method` is `quoteDelete` or `quoteArchive`.

If Jobber already sent the quote, `update_quote_draft` refuses, including line-item edits and deletes. `set_quote_salesperson` is the only quote write that runs after send. It calls `quoteEdit` with `{ salespersonId }` and nothing else, then re-reads the quote. It does not send, resend, or notify the customer, and it does not change line items, amounts, message, or status.

Public schema 2025-01-20 (`hightreequency/jobberschema`, the snapshot this gateway already checks) is what allows that. `quoteEdit(quoteId: EncodedId!, attributes: QuoteEditAttributes!)` is the only mutation that writes `Quote.salesperson`. `QuoteEditAttributes.salespersonId` is an optional `EncodedId`. The mutation takes no status argument, and the schema text does not limit it to drafts. `QuoteStatusTypeEnum` is `draft`, `awaiting_response`, `archived`, `approved`, `converted`, `changes_requested`. There is no `quoteSend` mutation in that schema. This repo does not call production to prove a live sent or converted quote accepts the edit. If Jobber returns `userErrors`, or the re-read salesperson does not match, the tool stops and does not try another mutation.

`create_invoice_draft` never sets `issuedDate` and never calls `invoiceMarkAsSent`. `taxRateId` is sent as `tax.taxRateId` on `TaxInputType`. A top-level `taxRateId` is rejected: `Field is not defined on InvoiceCreateInput` (confirmed live on 2026-12-08; no invoice was created). Card, ACH, and partial payment are sent on that same create (`allowClientHubCreditCardPayments`, `allowClientHubAchPayments`, `allowPartialPayments`). If Jobber says one of those three is not defined, that field is dropped and create is retried without `issuedDate`. `edit_invoice` still maps `allowCardPayments` → `allowClientHubCreditCardPayments`, `allowAchPayments` → `allowClientHubAchPayments`, and `allowPartialPayments` → `allowPartialPayments`, but refuses those fields and `taxRateId` while `issuedDate` is empty. That edit has issued drafts (6039 and 6041 on 2026-11-09, 6165 on 2026-12-08). A message-only edit stays a draft. On an unsent draft (no `issuedDate`, status `draft`) `addLineItems`, `updateLineItems`, and `removeLineItemIds` call `invoiceCreateLineItems`, `invoiceEditLineItems`, and `invoiceDeleteLineItems`. Unauthenticated introspection on 2026-12-16 found those mutations, with the same input fields, on API versions 2023-11-15, 2025-01-20, 2025-04-16, 2026-05-12, and 2026-11-26. No real invoice was edited, so it is not known whether a line mutation sets `issuedDate`. The tool re-reads the invoice and fails if `issuedDate` is set, the status is no longer `draft`, or the lines do not match the request. Line edits are refused on issued, sent, paid, and other non-draft invoices, and nothing in that call is written. It still refuses send, mark-sent, record, and collect.

## Env vars

Set these on the Vercel project **scws-jobs** (Production). Do not commit values.

| Name | Role |
| --- | --- |
| `JOBBER_MCP_API_KEYS` | Named bearer keys for bots. JSON map or CSV. |
| `JOBBER_ACCESS_TOKEN` | Bootstrap GraphQL token. After the first durable read/refresh, Supabase wins. |
| `JOBBER_REFRESH_TOKEN` | Bootstrap OAuth refresh. Used only when `settings.jobber_oauth` is empty. |
| `JOBBER_TOKEN_ENCRYPTION_KEY` | **Required in Production.** AES-256-GCM key material for `jobber_oauth`. Generate with `openssl rand -hex 32`. Do not commit. Do not rotate after tokens are stored (or re-OAuth). |
| `JOBBER_CLIENT_ID` | OAuth client |
| `JOBBER_CLIENT_SECRET` | OAuth client secret. Local/dev may fall back to this for encryption; Production will not. |
| `JOBBER_GRAPHQL_VERSION` | Optional. Defaults to `2025-04-16` |
| `JOBBER_SALESPERSON_ID` | Optional override. Drafts otherwise use the Jobber user named Brighton (`info@scwellservice.com`), then Brighton's known user id if that lookup fails. |

### `JOBBER_MCP_API_KEYS` formats

JSON map (preferred):

```bash
JOBBER_MCP_API_KEYS={"travis":"<openssl rand -hex 32>","damien":"<openssl rand -hex 32>","brighton":"<openssl rand -hex 32>"}
```

Named CSV:

```bash
JOBBER_MCP_API_KEYS=travis:<key>,damien:<key>,brighton:<key>
```

Generate a key:

```bash
openssl rand -hex 32
```

Missing or invalid keys → **401**. If the env var is unset, every request is 401 (the route is never open).

Vercel Authentication (SSO) on this project must stay **Preview only**. SSO on `*.vercel.app` will 401 cookie-less MCP clients the same way it 401s cron.

## Tools

MCP server version **1.19.2** (`JOBBER_MCP_SERVER_VERSION`). GraphQL version stays `2025-04-16`. Field names were checked against the public Jobber introspection captured at API version **2025-01-20** (`hightreequency/jobberschema`) and the [2025-04-16 changelog](https://developer.getjobber.com/docs/changelog/). That changelog does not change the argument names these tools send (`jobFormIds` and `customFields` type changes are unused). A newer API version is not required for invoice line edits: unauthenticated introspection on 2026-12-16 found `invoiceCreateLineItems`, `invoiceEditLineItems`, and `invoiceDeleteLineItems` on the pinned version. This repo does not introspect production with the OAuth token.

- `search_clients` — name / phone / email / address. Enough to find a client before `create_client`, `create_request`, or `create_job`
- `get_client` — one client + properties + recent quotes
- `create_client` — `clientCreate`. firstName, lastName, optional companyName, emails, phones, billingAddress, and an initial property. Same email or full name returns the matches and does not create unless `force=true`. `receivesReminders`, follow-up flags, and `smsAllowed` are false
- `create_property` — `propertyCreate`. `PropertyCreateInput.properties[].address` (street1, city, province, postalCode, country default `US`)
- `edit_property` — `propertyEdit(propertyId, input: PropertyEditInput!)`. `propertyId` is required. `street1`, `street2`, `city`, `province`, `postalCode`, and `country` are optional individually and at least one is required. The tool reads `property(id)` first and merges the supplied fields onto the current address, then sends that full `address` so omitted fields stay. `dryRun` defaults to **true** and returns `would_update` (the `propertyEdit` variables) without calling the mutation. `dryRun: false` calls `propertyEdit` and re-reads the property. Optional `clientId` is not a mutation argument; when set, the property's client id must match or the tool refuses. `PropertyEditInput` on the 2025-01-20 schema is `address` (`AddressAttributes`), `customFields`, and `taxRateId`. This tool sends `address` only. There is no property primary flag. `Property.isBillingAddress` is read-only. `clientEdit` (including `billingAddress` and `propertiesToEdit`) is not called. Nothing is emailed, texted, or notified
- `list_users` — team members (`id`, name, email, status) so assignee ids can be chosen by name, for example Brighton Scala
- `list_tasks` — read-only. `scheduledItems` filtered to `BASIC_TASK`. Optional `assigneeId` and `status` `open` (default) or `completed`. Returns id, title, description (`instructions`; Task has no notes, color, or label), client, property address, start and end, completed status, and assignees. There is no other task list in the schema (`Query.task(id)` is one task, and Client, Property, User, and Request have no tasks connection). `occursWithin` is required and must be under 1.5 years. Dated tasks use status `REMAINING` or `COMPLETED`, `includeUnscheduled: false`, and four windows stepping backward from today minus 1 year through today plus 6 months. Unscheduled tasks (no start or end) are a separate call: `schedulingAspects: [UNSCHEDULED]`, `includeUnscheduled: true`, and no status (`REMAINING` plus `[ALL]` did not return them on live data). If that call with `assignedTo` keeps nothing, a second call omits `assignedTo` and filters assignees locally. The response `queries` array is each call's name, filter, `fetched`, `kept`, and `error`. `covered` is the date range those calls requested. Tasks outside `covered` are not included. This tool does not call `taskCreate`, `taskEdit`, or `taskDelete`.
- `create_task` — `taskCreate` only. `title` and `assigneeIds` (at least one user id from `list_users`) are required. `instructions` is `Task.instructions`; `description` is an alias (the same text `list_tasks` returns as description). Optional `clientId` and `propertyId`. Optional `startAt` and `endAt` (`start` and `end` are aliases) use the same America/Los_Angeles wall-time convention as `create_visit` / `create_request`. `TaskCreateInput.startAt` and `endAt` are `ISO8601DateTime`, not `LocalDateTimeAttributes`, so the gateway converts that wall time to an offset ISO string. `dryRun` defaults to **true** and returns `would_create` (parsed input plus the variables that would be sent) without calling the mutation. `dryRun: false` calls `taskCreate`, returns `userErrors`, and re-reads `task(id)` when that read works. `emailAssignments` is forced false. `teamReminderOffset` and `recurrenceRule` are omitted. Nothing is emailed, texted, or notified. `taskEdit` and `taskDelete` are not called
- `search_quotes` — number / title / client / address, optional status. Each quote includes `salesperson` (`id`, `name`)
- `get_quote` — one quote + line items + salesperson (`id`, `name`). Each line includes `optional` and `recommended`
- `create_quote_draft` — unsent draft only. Each line may set `optional`, `recommended`, `productOrServiceId`, and `taxable`. `taxRateId` is the top-level `QuoteCreateAttributes.taxRateId` from the 2025-01-20 introspection (quotes do not nest it under `tax`). `allowCardPayments` and `allowAchPayments` map to `allowClientHubCreditCardPayments` and `allowClientHubAchPayments` on that same input. `QuoteCreateAttributes` has no partial-payment field, so quotes cannot set one. `salespersonId` defaults to Brighton Scala. `findBrightonSalespersonId` queries `users(first: 50) { nodes { id name { full first last } email { raw } } }`, which matches `User.name` (`Name`) and `User.email` (`UserEmail.raw`) on the 2025-01-20 schema. It returns a string (env override, matched user, or Brighton's known id) and does not return null
- `update_quote_draft` — unsent draft only. `addLineItems` accepts the same line fields (`quoteCreateLineItems`). `updateLineItems` edits an existing line by `lineItemId` (`quoteEditLineItems` / `QuoteEditLineItemAttributes`: name, description, quantity, unitPrice, taxable, optional, recommended). Omitted fields stay as they are. `optional: false` makes the line required. `removeLineItemIds` deletes lines (`quoteDeleteLineItems`) and refuses a delete that would leave the quote with no lines. The tool re-reads the quote first and refuses anything that is not an unsent draft. `taxRateId` sets the quote tax rate. `allowCardPayments` and `allowAchPayments` map to `QuoteEditAttributes` Client Hub fields. Quotes have no partial-payment field. `salespersonId` is sent on `quoteEdit` (the only quote mutation with that field). The tool re-reads `Quote.salesperson` and errors if Jobber left the previous salesperson in place. Nothing here sets `transitionQuoteTo` or `sentAt`
- `delete_quote_draft` — unsent draft only. Pass `quoteId` or `quoteNumber`, not both. Quote numbers are not unique; more than one exact match refuses and asks for `quoteId`. The tool re-reads the quote and refuses anything that is not an unsent draft (including `awaiting_response`, `approved`, `converted`, `archived`, `changes_requested`, and any `sentAt`). It tries `quoteDelete(quoteId)`, then `quoteDelete(input: { quoteId })` if the argument shape is rejected. If `deletedQuote` is not a payload field, it selects `userErrors` only. If `quoteDelete` itself is missing from the schema, it tries `quoteArchive` the same way and reports that method. It does not call `transitionQuoteTo`. After the mutation it re-reads the quote: gone means deleted; `archived` with no `sentAt` means archived via `quoteArchive`; still a draft is an error
- `list_notes` — read-only note text. Pass exactly one of `jobId` / `jobNumber`, `clientId`, `quoteId`, or `requestId`. Returns `message`, author (`User` / `Client` / `Application` name), `createdAt`, and attachment `fileName` / `url`. A job also reads `Visit.notes` (notes technicians post on a visit; Jobber also copies those onto the job, and the tool dedupes by note id). Optional `visitId` limits visit notes to that visit. `first` defaults to 25 and maxes at 50
- `set_quote_salesperson` — `{ quoteId, salespersonId }` only. Any status, including `awaiting_response`, `approved`, `converted`, and `changes_requested`. `quoteEdit` attributes are exactly `{ salespersonId }`. `salespersonId` must be an active user from `list_users` (`status` `ACTIVATED`). The tool re-reads the quote and returns the salesperson Jobber shows. Never contacts the customer
- `list_tax_rates` — read-only. Optional `query` filters name, label, or description (for example `San Diego` or `7.75`). Returns `id`, `name`, `label`, `rate`, `default`. Pass `id` as `taxRateId` on a quote draft, `edit_invoice`, or `create_invoice_draft`
- `search_products` — catalog match on name or description. Returns `id`, `name`, `description`, `defaultUnitCost` (street list, not internal cost), `taxable`, `category`. Queries `products(searchTerm, first, after)`. A GraphQL error is returned to the caller. If Jobber search succeeds with no rows, the catalog is paged and filtered locally (`matchedBy: "catalog"`). Cost, markup, and visibility are on `get_products`
- `get_products` — read by one or more ids (`product(id)`, max 25) or one search page (`products(searchTerm, first, after)`). `first` is always sent (default 25, max 50) so the page stays near 900 points, under Jobber's 10,000-point cap. Returns `id`, `name`, `description`, `category`, `unitPrice` (the same number as `defaultUnitCost`; ProductOrService has no `unitPrice` field), `defaultUnitCost`, `internalUnitCost`, `markup`, `taxable`, `visible`, and `archived` (true when `visible` is false; Jobber has no archived field), plus duration, booking, and quantity range. `customFields` and `lastJobLineItem` are omitted. A Throttled response backs off and retries. A query that costs more than the maximum does not retry
- `edit_product` — `productsAndServicesEdit` for **one** product. Allowed arguments: `internalUnitCost`, `unitPrice` (sent as `defaultUnitCost`), `markup`, `visible`. Every other field is rejected, including `name`, `description`, `taxable`, `category`, `defaultUnitCost`, and `delete`. Reads the row first, then re-reads after a successful write, and returns `before` and `after`. `dryRun: true` returns the projected `after` and does not call the mutation. `userErrors` come back on the tool error with `before` so the caller can log and revert. Passing the `before` cost, price, markup, and visible values into another `edit_product` reverts a write. Nothing deletes a product
- `search_invoices` — invoice number / client name / status. Optional `unpaid` (balance > 0), `overdue`, `issuedBefore`. Page with `first` / `after` (`pageInfo.endCursor`)
- `get_invoice` — one invoice by encoded id or invoice number: client, emails, total, tax amount, tax rate (`taxRate.id`, `name`, `label`, `tax`), balance, issued/due dates, status, client message, line `taxable`, card/ACH settings (`disableClientHubCreditCardPayments` and `disableClientHubAchPayments`, returned inverted as `allowCardPayments` and `allowAchPayments`), client-hub payment link, optional linked jobs. Partial payments have no Invoice read field
- `edit_invoice` — optional `message` (customer-facing client message). `taxRateId`, `allowCardPayments`, `allowAchPayments`, and `allowPartialPayments` are sent on `InvoiceEditInput` only when `issuedDate` is already set. They are refused on an unissued draft. `addLineItems`, `updateLineItems`, and `removeLineItemIds` change lines only on an unsent draft (`issuedDate` empty and status `draft`). Adds use `invoiceCreateLineItems` (`InvoiceCreateLineItemLineItemInput`: name, description, quantity, unitPrice, taxable, optional `productOrServiceId`, and `saveToProductsAndServices: false` because that field is required). Edits use `invoiceEditLineItems` and send only the fields passed (`lineItemId` plus name, description, quantity, unitPrice, taxable). Deletes use `invoiceDeleteLineItems`. Line ids must be on that invoice. A delete that would leave no lines is refused. An add in the same call can replace the last line; adds run before deletes. `optional` and `recommended` are not invoice fields. `requireReferralCreditToFit` is not sent. Parts are taxed. A non-taxable line is allowed without `allowTaxChange` only when its name is an exact known labor, drilling-footage, or mobilization name (`1MS`, `1 Man service`, `Service call`, `Trip charge`, `BT2`, `Tank swap labor`, `Mobilization`, and the two rotary footage names). The description is not checked, and `productOrServiceId` does not make a part non-taxable. `allowTaxChange: true` is required to flip a part from taxable to non-taxable, add a non-taxable or negative part, add a taxable line when the draft has no tax rate, or otherwise drop the taxable amount. Changing `taxable` while the draft has no tax rate is refused even with that flag, because `taxRateId` cannot be set on an unissued draft. The edit is refused before any write when the read returns 40 lines (the `get_invoice` page), omits `taxable` or the tax amount, or a unit price has more than 2 decimal places. After the write the invoice is re-read. The result includes `allowTaxChange`, `taxBefore`, and `taxAfter`. The tax comparison still runs when the flag is set. The call fails if it left draft, the lines do not match, or the tax amount dropped without `allowTaxChange`. Every failure after a write says not to retry and includes the re-read lines. `category`, `sortOrder`, `totalPrice`, and `date` exist on the Jobber inputs and are not tool arguments. Issued, sent (`sent_not_due`), paid, and other non-draft invoices are refused before any write. Does not send, mark sent, record, or collect
- `create_invoice_draft` — unsent invoice from a job (`jobId` or `jobNumber`). Requires `message` (customer-facing client message on `InvoiceCreateInput`). Copies job lines when `lineItems` is omitted, including each line's `taxable` flag (`InvoiceCreationLineItemInput.taxable`; `get_invoice` reads `InvoiceLineItem.taxable`). `taxRateId` is `tax.taxRateId`. `allowCardPayments`, `allowAchPayments`, and `allowPartialPayments` are set on the create input. Returns invoice number, Jobber URL, totals, and `omittedPaymentFields` when a payment field was not on `InvoiceCreateInput`. The tool errors if the re-read invoice has `issuedDate`. Invoice lines do not send `saveToProductsAndServices` (`InvoiceCreationLineItemInput` does not define it). Quote create lines and job create lines still send that field, because their input types require it. New quote lines use `quoteCreateLineItems`. Editing or deleting an existing draft line uses `quoteEditLineItems` / `quoteDeleteLineItems` (`QuoteEditLineItemAttributes.lineItemId`; that input has no `saveToProductsAndServices`)
- `search_jobs` — job number / title / client / city. `completedAfter` (ISO) is the GBP daily window; optional `completedBefore` and status (`completed` means `completedAt` is set). Page with `first` / `after`. Each job includes client first name, property city, and a short list of https photo URLs. A query without the completed window still finds a job to schedule
- `get_job` — one job by encoded id or job number: same fields plus the full https photo list for GBP media
- `close_job` — `jobClose`. Required `incompleteVisits`: `COMPLETE_PAST_DESTROY_FUTURE` or `DESTROY_ALL`
- `create_job` — `jobCreate` for a one-off job (`clientId`, `propertyId` unless the client has one property, `title`, optional `instructions` and `lineItems`). `scheduling` is `{ createVisits: false, notifyTeam: false }`. `invoicing` is fixed price on completion. `allowReviewRequest` is false. Recurrence is omitted, which is the one-off job (`jobType` is not an input). Optional `startAt` / `endAt` / `assigneeIds` then call `visitCreate`. `productOrServiceId` is loaded with `product(id)` and copied as name and street `defaultUnitCost`. The id is not sent. `saveToProductsAndServices` is false
- `create_visit` — `visitCreate` on an existing job (`jobId` or `jobNumber`). `startAt` and `endAt` become `LocalDateTimeAttributes` in `America/Los_Angeles`. `notifyTeam` is false
- `search_requests` — title / client / address. Optional `clientId`, status, and `first` / `after`. Includes the assessment when Jobber returns it. `search_clients` and `search_jobs` were already enough for client and job lookup; request lookup was missing
- `get_request` — one request by encoded id, including its assessment
- `create_request` — `requestCreate` (`clientId`, `propertyId` unless the client has one property, `title`, optional `details`). Optional `startAt`, `endAt`, and `assigneeIds` schedule the on-site assessment on `RequestCreateInput.assessment` (`AssessmentCreateInput.schedule`). `details` are the assessment instructions and a `requestCreateNote`
- `list_notes` — read-only. Same note text as described above (`notes` on Job, Client, Quote, Request, and Visit). Does not create, edit, or delete a note
- `create_note` — exactly one of `clientId`, `requestId`, `jobId`, `quoteId`, plus `message`. Mutations: `clientCreateNote`, `requestCreateNote`, `jobCreateNote`, `quoteCreateNote`. There is no generic `noteCreate` on this schema

### What Jobber's API cannot do here

Checked against API version 2025-01-20 introspection. The gateway still sends `X-JOBBER-GRAPHQL-VERSION: 2025-04-16`.

- An assessment **can** be created and scheduled. `requestCreate.assessment` and `assessmentCreate` take `instructions` and `schedule` (`startAt` / `endAt` as date + time + timezone, plus `teamMemberIdsToAssign`). The assessment **title cannot be set**. `clientConfirmed` is not an input. `notifyTeam` is forced false, and `teamReminderOffset` is omitted, so this does not send a booking confirmation or a reminder.
- `requestDetails` is a structured form, not a notes field. Free-text details go to assessment instructions and `requestCreateNote`.
- `jobCreate` **cannot** take a visit start/end datetime. `JobSchedulingAttributes` has `startTime` / `endTime` (time of day only), `createVisits`, and `notifyTeam`. `create_job` does not use the time-of-day fields. The first visit is a separate `visitCreate`.
- Job line items have **no** `productOrServiceId` (quote lines do). The tool copies catalog name and street price instead.
- The 2025-04-16 changelog removed the older `clientNoteCreate`, `jobNoteCreate`, and `requestNoteCreate` names. The tools call `clientCreateNote`, `jobCreateNote`, and `requestCreateNote`, which were already on the 2025-01-20 schema.
- `taskCreate` can set `emailAssignments` and `teamReminderOffset`. `create_task` forces `emailAssignments` false and omits `teamReminderOffset`. It does not call `taskEdit` or `taskDelete`.
- Nothing in these tools sends, emails, texts, or notifies the client.
- A property cannot be marked primary. `propertyEdit` does not accept a primary flag. `Property.isBillingAddress` is read-only output. `edit_property` does not call `clientEdit`.
- `ProductOrService` has no `unitPrice` field. The street/default price is `defaultUnitCost`. `edit_product` accepts `description` (sent as ProductsAndServicesEditInput.description) and maps `unitPrice` onto `ProductsAndServicesEditInput.defaultUnitCost` and does not send `unitPrice` to GraphQL.
- The 2025-01-20 schema has `productsAndServicesEdit` and no product delete mutation. `visible: false` hides a catalog row from line-item autocomplete. There is no archived flag.

## Brighton: connect Travis / Damien in Grok Bot

Grok Bot only accepts **remote** Streamable HTTP MCP (not local stdio). Each person gets their own named key. Jobber tokens never go on their laptop.

1. In Vercel → scws-jobs → Settings → Environment Variables, set `JOBBER_MCP_API_KEYS` (Production) with a unique key per person. Redeploy if you just added the var.
2. In Grok Bot, add a **custom MCP server** (chat: “add a custom MCP server” — not a marketplace plugin):
   - **Name:** `scws-jobber` (or `Jobber drafts`)
   - **URL:** `https://scws-jobs.vercel.app/api/mcp/jobber`
   - **Transport:** Streamable HTTP (if the UI only says HTTP/SSE, still use this URL)
   - **Header:** `Authorization` = `Bearer <that person's key>`
   - Tell the bot this is a **static API key**, not OAuth. Do not start an OAuth connect card.
3. Confirm tools load: `search_clients`, `create_client`, `create_property`, `edit_property`, `list_users`, `create_request`, `create_job`, `create_visit`, `create_quote_draft`, `search_requests`, `search_invoices`, `search_jobs`, etc.
4. Cursor MCP (`~/.cursor/mcp.json`) is the same URL + header:

```json
{
  "mcpServers": {
    "scws-jobber": {
      "url": "https://scws-jobs.vercel.app/api/mcp/jobber",
      "headers": {
        "Authorization": "Bearer <THEIR_KEY>"
      }
    }
  }
}
```

xAI / `grok mcp` CLI:

```bash
grok mcp add --transport http scws-jobber \
  https://scws-jobs.vercel.app/api/mcp/jobber \
  --header "Authorization: Bearer ${TRAVIS_JOBBER_MCP_KEY}"
```

Rotate a person's key by editing the JSON map and redeploying. Do not reuse Jobber OAuth tokens as MCP keys.

## Durable token store (required in Production)

Jobber invalidates the previous refresh token on every successful refresh. Vercel env vars are a snapshot from the last deploy — they do not update when a lambda rotates tokens. Without a durable write, the next cold start replays the stale `JOBBER_REFRESH_TOKEN` and Jobber returns 401 until a human re-OAuths.

**Brighton / Jarvis — set this once on Vercel project scws-jobs → Production, then redeploy:**

```bash
openssl rand -hex 32
```

Name: `JOBBER_TOKEN_ENCRYPTION_KEY`. Paste the hex. Do not commit it. Do not reuse `JOBBER_CLIENT_SECRET`.

Also confirm Production already has `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, and that `supabase/migrations/20260922_jobber_oauth_single_writer.sql` has been run in the Supabase SQL Editor (creates `public.settings` if needed, hides `jobber_oauth` from CRM settings reads, and installs the single-writer lock). `node scripts/verify-jobber-settings.js` exits 2 when the table is missing.

After deploy:

1. `GET /api/jobber/oauth-health` with `Authorization: Bearer $JOBBER_MCP_KEY` (or `CRON_SECRET`) must be **200** with `encryptionKeyConfigured: true`, `supabaseConfigured: true`, `reachable: true`, `settingsTable: "present"`. `authMode` is `durable` once the row has tokens, or `env_bootstrap` while the row is still empty. `expiresAt` is the access-token expiry. The body never includes tokens.
2. The first Production refresh, only when the row is empty, seeds env tokens into `settings.jobber_oauth`. Later cold starts load that row and do not send the env refresh token to Jobber.
3. If health is **503** with `encryptionKeyConfigured: false`, the key is not on that deployment — set it and redeploy. If `settingsTable` is `missing` or `loadError` is set, apply the SQL. That is not a Jobber 401, and the app will not refresh env tokens to paper over it.

`GET /api/mcp/jobber` includes the same `durableTokenStore` object (no secrets).

## curl health / auth check

Replace the host if Production uses another URL (`NEXT_PUBLIC_APP_URL`).

```bash
# Health — must be 200 and list tools. authenticatedAs is the key name, not the secret.
# durableTokenStore reports encryption key + Supabase reachability (no secrets).
curl -sS -D - \
  -H "Authorization: Bearer $JOBBER_MCP_KEY" \
  https://scws-jobs.vercel.app/api/mcp/jobber

# Durable store diagnostic — 200 when key is set and Supabase is reachable.
curl -sS -D - \
  -H "Authorization: Bearer $JOBBER_MCP_KEY" \
  https://scws-jobs.vercel.app/api/jobber/oauth-health

# Missing key — must be 401
curl -sS -o /dev/null -w "%{http_code}\n" \
  https://scws-jobs.vercel.app/api/mcp/jobber

# Wrong key — must be 401
curl -sS -o /dev/null -w "%{http_code}\n" \
  -H "Authorization: Bearer wrong" \
  https://scws-jobs.vercel.app/api/mcp/jobber

# MCP initialize (Streamable HTTP JSON-RPC)
curl -sS \
  -H "Authorization: Bearer $JOBBER_MCP_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}' \
  https://scws-jobs.vercel.app/api/mcp/jobber

# tools/list
curl -sS \
  -H "Authorization: Bearer $JOBBER_MCP_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  https://scws-jobs.vercel.app/api/mcp/jobber
```

## QuickBooks writes

`qbo_status`, `qbo_report`, and `qbo_query` are still read-only GET/SELECT calls against the production company stored in `quickbooks_connections`.

These tools preview by default. `confirm: true` posts to whatever environment the env vars select. Sandbox is the default. Production also requires `QBO_WRITE_ENVIRONMENT=production` and `QBO_WRITE_PRODUCTION_REALM_ID` equal to the connected realm:

| Tool | What a confirm does |
| --- | --- |
| `qbo_journal_entry` | Create or update a balanced journal entry. Reverse an entry with another entry. |
| `qbo_deposit` | Create a deposit, or deposit an existing payment. A negative account line is a fee, so the total can match a net payout. |
| `qbo_payment` | Create a payment and apply it to invoices. `txnDate` is the payment date. |
| `qbo_invoice` | Create or update an invoice (DocNumber backfill). Never sets `EmailStatus`. |
| `qbo_categorize_purchase` | Change the account on an existing purchase. Does not create one. |
| `qbo_bill` | Create or update a bill. |
| `qbo_bill_payment` | Pay a bill by check or credit card. |
| `qbo_attach_note` | Set `PrivateNote`, an invoice `CustomerMemo`, or an Attachable note (`IncludeOnSend` false). |
| `qbo_closing_date` | Set `Preferences.AccountingInfoPrefs.BookCloseDate`. |
| `qbo_void` | Void an Invoice or a Payment (`operation=void`). |
| `qbo_import_jobber_invoices` | Import a chunk of Jobber invoices. Keeps discounts, uses Jobber payment dates and amounts, and can create a missing customer or a payout deposit with a fee line. |
| `qbo_relink_deposit` | Replace one 4010 Sales deposit line with a payment of the same amount applied to an invoice, then link that payment on the deposit. The deposit total stays the same. |
| `qbo_revert_batch` | Undo one `batchId`. Restores updates, then deletes payments, then deletes other created entities (including customers this batch created). |

`confirm` defaults to false. A preview returns the POST body when it is known, or the exact field changes when confirm must read a SyncToken first (`qbo_categorize_purchase`, `qbo_closing_date`). `dryRun: false` does not post. Pass `confirm: true`.

`requestId` is sent as Intuit's `requestid` query parameter. Reuse it to retry the same post. If you omit it, the gateway hashes the tool and payload so an identical retry uses the same key. Intuit returns the original response for a repeated request id instead of creating a second transaction.

Every confirm writes `public.qbo_write_audit` before the post and again with the response. The first row is `status=pending` (not a failure): it has the gate environment and the `batchId` when one was passed, `ok=false`, and no QuickBooks id yet. The second row is `status=ok` or `status=failed` and carries the response, entity, id, and SyncToken. A confirm the gate refuses is `status=refused` and does not post. A preview is `status=preview`. An imported invoice whose saved county rate or tax amount does not match the jobsite is an extra `status=tax_mismatch` row. That row is not itself a write to undo; the invoice create is still the `ok` row. Apply the SQL files in the Supabase SQL Editor. The app does not run them. If the insert fails, the post is refused.

1. `supabase/migrations/20261105_qbo_write_audit.sql`
2. `supabase/migrations/20261119_qbo_write_audit_batch.sql`
3. `supabase/migrations/20261124_qbo_write_audit_status.sql`
4. `supabase/migrations/20261124_qbo_write_audit_tax_mismatch.sql`

Pass the same `batchId` on every write in a batch, including `qbo_import_jobber_invoices` (required there on confirm). `qbo_revert_batch` loads every row for that `batchId`. It undoes `status=ok` rows (and older rows with `ok=true` and no status): restores modified entities from the audited prior state, deletes payments the batch created, then deletes the other created entities. A pending row is skipped when the same request has an ok or failed outcome, so it is not undone twice and it is not mistaken for a failed write. A pending row with no outcome and no QuickBooks id is reported in `couldNot`. Refused and failed rows are not writes. It refuses voids, rows with no prior state that this gateway did not create, and anything on or before `BookCloseDate`. Those come back in `couldNot`.

### Env vars on Vercel project scws-jobs

Leave every write var unset until Brighton is ready. Health reports `quickbooksWrites: false` until the gate is open. `quickbooksDeletes` stays false. `qbo_revert_batch` is the only tool that deletes, and only entities its own batch created.

Sandbox (does not touch the real company):

| Name | Value |
| --- | --- |
| `QBO_WRITES_ENABLED` | `true` |
| `QBO_WRITE_ENVIRONMENT` | `sandbox` or unset |
| `QBO_WRITE_REALM_ID` | Sandbox realm id. Refused if it equals the connected production realm. |
| `QBO_WRITE_REFRESH_TOKEN` | Sandbox refresh token. Rotated tokens are stored on a `quickbooks_connections` row with `environment=sandbox`. The production row is not updated. |
| `QBO_WRITE_CLIENT_ID` / `QBO_WRITE_CLIENT_SECRET` | Optional. Fall back to `QBO_CLIENT_ID` / `QBO_CLIENT_SECRET`. |

Production (real Southern California Well Service company). All three are required. A confirm also reads `quickbooks_connections` and refuses unless `QBO_WRITE_PRODUCTION_REALM_ID` equals that connected realm. Production writes reuse that connection's token. Do not set `QBO_WRITE_REFRESH_TOKEN` for the real company.

| Name | Value |
| --- | --- |
| `QBO_WRITES_ENABLED` | `true` |
| `QBO_WRITE_ENVIRONMENT` | `production` |
| `QBO_WRITE_PRODUCTION_REALM_ID` | `9130349321543166` |

`QBO_PRODUCTION_REALM_ID` is an optional extra copy of that same realm. If it is set and differs, the gate stays closed.

After the SQL is applied and those three Production env vars are set, redeploy scws-jobs. Then preview an import before any confirm:

`qbo_import_jobber_invoices` with `fromInvoice: 5826`, `toInvoice: 5900`, a `batchId`, and `payments: "none"`. Each call processes at most 10 invoices and returns `nextCursor`; pass that cursor back for the next chunk. QuickBooks queries run one at a time and back off on HTTP 429. Header tax is a TaxCode id from the jobsite, not a display name: San Diego County `3`, Menifee and Sun City `30`, other Riverside County cities (Hemet, Perris, Murrieta, Temecula, and the rest of that list) `65`. An unknown city blocks that invoice only. Override the city with `txnTaxCodeId` or `taxCodeByCity`. The county rate still blocks an unknown city unless that city is also listed in `cdtfaVerifiedCities` and the tax code's county is already known; the county is then taken from the code. Joshua Tree uses San Bernardino code 31. Caliente Springs uses Riverside unincorporated code 23. `taxOverride: true` sets `TxnTaxDetail.TotalTax` to the Jobber tax amount. A negative line Jobber marked taxable stays `TAX` when that matches Jobber within $0.01 (a warranty credit). It is sent `NON` when taxable would not match, such as invoice 5898 (an untaxed service, a taxable -$50 line, and $0 tax). `negativeLinesNonTaxable: true` forces those lines `NON` on one invoice. Preview blocks a `TAX` line whose QuickBooks item is exempt (`EUC-99990101`). An item marked Taxable false warns and stays in the taxable base, because QuickBooks still taxes that line. `allowTaxOnNonTaxableItems` is not required for that case and does not lift the exempt block. The import also blocks when the tax computed from the line flags and the tax code rate is more than $0.01 from Jobber. `forceNonTaxableLineIds` sends those Jobber lines as non-taxable on one invoice. Each preview line includes `itemTaxCategory` and `expectedTaxableAmount`. Confirm refuses those invoices before creating them.

A Jobber discount is a negative line, so an invoice such as #5834 stays at the discounted total. The preview reports `memo.length`, `memo.limit` (1000), and `memo.truncated` for the client message. `customerIds` and `itemIds` pick the QuickBooks customer or item explicitly. A name that matches more than one record blocks that invoice. `createCustomers: true` creates a customer when the exact DisplayName is missing.

`payments: "undeposited"` creates a payment in Undeposited Funds. The date and amount come from the Jobber payment record (`entryDate`, `amount`) when the invoice has one; otherwise the invoice date and `paymentsTotal` are used. `payments: "payout"` also needs `depositToAccountId`. It creates those payments, then one deposit that links them, plus a negative fee line when `feeAmount` and `feeAccountId` are set, so the deposit matches the net payout. `payments: "deposit"` still links each payment onto an existing `depositId`. If that deposit already credited 4010 Sales, use `qbo_relink_deposit` instead: it removes that sales line and links a new payment of the same amount, so the deposit total and the bank reconciliation do not change and the income is not counted twice. `confirm: true` posts. `qbo_revert_batch` with the same `batchId` undoes it, including a created customer and a relinked deposit.

### Sandbox integration test

`src/lib/quickbooks/durable-write.sandbox.test.ts` skips unless all of the following are set in the environment (values are not committed):

1. An Intuit developer account with a **sandbox** company (not the Southern California Well Service production realm).
2. `QBO_WRITE_SANDBOX_TEST=true`
3. `QBO_WRITES_ENABLED=true`
4. `QBO_WRITE_ENVIRONMENT=sandbox`
5. `QBO_WRITE_REALM_ID` = that sandbox realm
6. `QBO_WRITE_REFRESH_TOKEN` for that sandbox company
7. `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET` (or the `QBO_WRITE_*` pair) for the Intuit app that issued the sandbox token
8. `QBO_PRODUCTION_REALM_ID` set to the real company realm so the test can prove the guard
9. `QBO_SANDBOX_DEBIT_ACCOUNT_ID` and `QBO_SANDBOX_CREDIT_ACCOUNT_ID` — two sandbox account ids for a $1.00 balanced journal (the test reverses it)
10. `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, and `public.qbo_write_audit` already applied, so the confirm can store the audit and the rotated refresh token

The test posts a balanced $1.00 journal entry and then the reversing entry, both with explicit request ids. It does not run in CI today: this environment has none of those variables.

### Jobber to QuickBooks sync

This gateway does not enable, disable, or repair Jobber's QuickBooks sync. The app's own `/api/quickbooks/sync/{invoice,payment,customer}` routes push this CRM's Supabase invoices, require a signed-in user, and are not on a cron. Nothing in this change turns that sync back on.

## Code map

| File | Role |
| --- | --- |
| `src/app/api/mcp/jobber/route.ts` | Next.js route |
| `src/lib/mcp/jobber-http.ts` | Auth + Streamable HTTP |
| `src/lib/mcp/jobber-auth.ts` | Named API keys |
| `src/lib/mcp/jobber-tools.ts` | Tool list + handlers |
| `src/lib/mcp/qbo-write-tools.ts` | QuickBooks write tool schemas (preview by default) |
| `src/lib/quickbooks/write-gate.ts` | Sandbox default, production opt-in |
| `src/lib/quickbooks/write-payloads.ts` | Exact QuickBooks write bodies |
| `src/lib/quickbooks/durable-write.ts` | Confirm, requestid, token, batch audit |
| `src/lib/quickbooks/jobber-invoice-import.ts` | Jobber invoice batch import |
| `src/lib/quickbooks/revert-batch.ts` | Reverse-order batch revert |
| `src/lib/quickbooks/durable-read.ts` | Read-only production QuickBooks (`qbo_query`, `qbo_report`, `qbo_status`) |
| `src/lib/jobber/products.ts` | product catalog search (`products`, not `productsAndServices`) + local name/description fallback |
| `src/lib/jobber/mcp-products.ts` | `get_products` and one-product `edit_product` (`productsAndServicesEdit`) |
| `src/lib/jobber/mcp-quotes.ts` | get/search/update draft helpers |
| `src/lib/jobber/mcp-invoices.ts` | read-only invoice search / get |
| `src/lib/jobber/mcp-invoice-writes.ts` | unsent-draft line edits, tax edit, and unsent create-from-job |
| `src/lib/jobber/mcp-jobs.ts` | read-only job search / get, including photo URLs |
| `src/lib/jobber/mcp-job-writes.ts` | `jobClose`, one-off `jobCreate`, `visitCreate` |
| `src/lib/jobber/mcp-client-writes.ts` | `clientCreate`, `propertyCreate`, `users` |
| `src/lib/jobber/mcp-property-edit.ts` | `edit_property` (`propertyEdit` address only, `dryRun` default true) |
| `src/lib/jobber/mcp-requests.ts` | read-only request search / get |
| `src/lib/jobber/mcp-request-writes.ts` | `requestCreate` plus assessment schedule and `requestCreateNote` |
| `src/lib/jobber/mcp-notes.ts` | client / request / job / quote notes |
| `src/lib/jobber/mcp-tasks.ts` | read-only `list_tasks` (`scheduledItems`, `BASIC_TASK`) |
| `src/lib/jobber/mcp-task-create.ts` | `create_task` (`taskCreate` only, `dryRun` default true) |
| `src/lib/jobber/mcp-schedule.ts` | America/Los_Angeles `LocalDateTimeAttributes` and task ISO wall-time conversion |
| `src/lib/jobber/mcp-notify.ts` | blocks send / email / text / notify flags |
| `src/lib/jobber/quotes.ts` | Client search, unsent quote create, and `listTaxRates` |
| `src/lib/jobber/tax.ts` | Tax-rate summary (`id`, `name`, `label`, `rate`, `default`) and query filter |
| `src/lib/jobber/auth.ts` / `token-store.ts` / `client.ts` | OAuth refresh, durable `jobber_oauth` persist, GraphQL |
| `src/app/api/jobber/oauth-health/route.ts` | Secret-free durable-store diagnostic |
