# HelpDesk Agent (tool server for the AI support assistant)

A small Node.js / Express / TypeScript service that lets an AI agent built in ElevenLabs Agents work with real support tickets in the HelpDesk API.

"Ava", the support assistant, works by voice and text chat from the widget in the HelpDesk client. She answers questions from a knowledge base, checks ticket status, opens new tickets, adds information, reopens tickets and hands the conversation to a human agent. Every action that touches data goes through this service.

```text
Customer (voice / chat)
        │
        ▼
ElevenLabs agent ── STT · LLM · TTS · Knowledge Base (RAG)
        │  webhook tools (HTTPS + x-agent-secret header)
        ▼
helpdesk-agent (this repo, Azure App Service)
        │  REST + JWT
        ▼
HelpDesk API (.NET 10, Azure App Service + Azure SQL)
```

## Why a middleware service and not direct API calls?

- **The LLM never sees a JWT or a password.** The service logs in to the HelpDesk API itself, caches the token and refreshes it on a 401.
- **The tools are shaped for the conversation, not for the database.** The agent works with ticket numbers like `TCK-000123` and category names, not GUIDs. The service translates between the two.
- **Every reply is short and speakable.** Each tool returns `{ ok, message, data? }`. The `message` is a ready sentence the agent can say out loud ("Ticket TCK-000012 is open and waiting for an agent."), so the model doesn't have to read JSON aloud.
- **Business rules are enforced in code, not only in the prompt (defense in depth).** For example, only Resolved or Closed tickets can be reopened, an unknown category returns the list of valid ones, and an invalid priority falls back to Normal.
- **Errors are turned into instructions.** If the API is down, the agent gets "Apologize and offer to create a ticket later" instead of a stack trace.

## Tools

All `/tools/*` routes require the header `x-agent-secret: <AGENT_SECRET>`; without it they return `401`.

| # | ElevenLabs tool | Method and route | Body | What it does |
|---|-----------------|------------------|------|--------------|
| 1 | `list_my_tickets` | `GET /tools/tickets` | — | The customer's tickets: number, title, status |
| 2 | `get_ticket_status` | `GET /tools/tickets/:ticketNumber` | — | Status, priority and the last public reply from support |
| 3 | `list_categories` | `GET /tools/categories` | — | Active categories, so the agent can offer valid choices |
| 4 | `create_ticket` | `POST /tools/tickets` | `{ title, description, priority?, category }` | Creates a ticket (after the customer confirms) |
| 5 | `add_comment` | `POST /tools/tickets/:ticketNumber/comments` | `{ text }` | Adds information to an existing ticket instead of opening a duplicate |
| 6 | `reopen_ticket` | `POST /tools/tickets/:ticketNumber/reopen` | — | Reopens a Resolved or Closed ticket |
| 7 | `request_human` | `POST /tools/handoff` | `{ reason, summary }` | Creates a High-priority escalation ticket with a summary of the conversation |

Other routes:

| Route | Purpose |
|-------|---------|
| `GET /health` | Calls the HelpDesk API (`/categories`) and returns `{ ok: true, helpdeskApi: "awake" }`. Used by an UptimeRobot monitor to keep the free-tier App Service and database warm. |

### Ticket numbers said out loud

Speech-to-text doesn't always produce `TCK-000003`. Customers say "ticket three" or "T C K zero zero zero three". The lookup is tolerant but never guesses:

1. **Exact match after normalization** (case, spaces and dashes are ignored): `tck 000003` → `TCK-000003`.
2. **Match by the number alone** (`3`, `0003`, `TCK 3`), only if exactly one of the customer's tickets has that number. Otherwise the tool answers "not found" and the agent asks again.

The system prompt adds the matching rules on the conversation side: the format is `TCK-` plus six digits, no arithmetic on spoken digits ("nine times five" is not 45), read the digits back in voice, and never reuse an earlier ticket number.

### Response format

```json
{ "ok": true, "message": "Ticket TCK-000012 was created with High priority in category Billing." }
```

| Situation | HTTP | `ok` |
|-----------|------|------|
| Success | 200 | `true` |
| Business rule failed (not found, empty text, wrong status) | 200 | `false` |
| HelpDesk API returned 400 | 200 | `false`, with the API's validation message |
| HelpDesk API unreachable or another error | 502 | `false` |
| Missing or wrong `x-agent-secret` | 401 | `false` |

Rule failures return `200` on purpose: the agent should read the `message` and react in the conversation, not treat it as a broken tool.

## Running locally

**Prerequisites:** Node.js 22+, plus a running HelpDesk API (local or the deployed one) and a customer account in it.

```bash
git clone https://github.com/sttallev99/helpdesk-agent.git
cd helpdesk-agent
npm install
```

Create a `.env` file in the project root (it's in `.gitignore`):

```env
HELPDESK_API_URL=https://helpdesk-api-sttallev99.azurewebsites.net/api/v1
HELPDESK_EMAIL=customer@helpdesk.app
HELPDESK_PASSWORD=<password>
AGENT_SECRET=<long random string>
PORT=3000
```

| Variable | Description |
|----------|-------------|
| `HELPDESK_API_URL` | Base URL of the HelpDesk API, including `/api/v1` |
| `HELPDESK_EMAIL` / `HELPDESK_PASSWORD` | The account the agent acts as |
| `AGENT_SECRET` | Shared secret; ElevenLabs sends it in the `x-agent-secret` header |
| `PORT` | Optional, defaults to `3000` (Azure sets it automatically) |

To generate a secret: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

```bash
npm run dev     # tsx watch, reloads on save
npm run build   # compiles TypeScript to dist/
npm start       # runs dist/index.js
```

### Try it with curl

```bash
curl http://localhost:3000/health

curl http://localhost:3000/tools/tickets \
  -H "x-agent-secret: $AGENT_SECRET"

curl http://localhost:3000/tools/tickets/TCK-000003 \
  -H "x-agent-secret: $AGENT_SECRET"

curl -X POST http://localhost:3000/tools/tickets \
  -H "x-agent-secret: $AGENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"title":"Cannot download invoices","description":"The download button does nothing in Chrome.","priority":"Normal","category":"Billing"}'
```

## Connecting it to ElevenLabs

In the agent: **Tools → Add tool → Webhook**, once per tool from the table above.

- **URL:** `https://<app-service-default-domain>/tools/...` with path parameters in braces, for example `/tools/tickets/{ticketNumber}`. Watch for a stray `}` at the end of the URL; it makes the tool fail in about 2 ms.
- **Headers:** `x-agent-secret` = the same value as `AGENT_SECRET` (store it as a secret in ElevenLabs).
- **Body parameters** for the POST tools, each with a clear description, because the LLM uses the descriptions to fill them in.
- **Publish** the agent and start a new conversation after changing tools. Old conversations keep the old configuration.

**Debugging:** **Conversations → pick a conversation → Tool details** shows the request ElevenLabs sent and the exact response from this service.

## Deployment

Deployed to **Azure App Service** (Linux, Node 22, F1 Free plan).

- [`.github/workflows/main_helpdesk-agent-sttallev99.yml`](.github/workflows/main_helpdesk-agent-sttallev99.yml) builds and deploys on every push to `main`.
- GitHub signs in to Azure with **OIDC** through a user-assigned managed identity. No publish profile or password is stored in GitHub.
- Environment variables are set in **App Service → Settings → Environment variables**, not in a committed `.env`.
- Azure runs `npm start`; no startup command is needed.
- The F1 plan sleeps when idle. An UptimeRobot monitor calls `/health` every 5 minutes so the first customer doesn't wait for a cold start.

## Project structure

```text
src/
  helpdesk.ts   HelpDesk API client: login, JWT cache, retry once on 401, ApiError
  index.ts      Express app: types, reply helper, ticket lookup, /health, /tools/* routes, error handler
```

## Known limitations and roadmap

- **One account for all conversations.** The agent acts as one demo customer, so the widget is shown only to that user in the client. The next step is per-user identity: a `/session` endpoint validates the user's JWT and issues a short-lived session id, which ElevenLabs sends back in a header through a `secret__` dynamic variable that never reaches the LLM.
- **Post-call webhook:** save a summary of each conversation to the ticket as an internal note (after-call work).
- **New tools:** ticket timeline (`/history`), edit ticket details, search tickets by description, close a ticket.
- **Tests** (Jest + supertest), request timeouts, rate limiting and structured logs with the ElevenLabs conversation id.
- **Expose the same tools as an MCP server**, so other AI clients can use them.

## Related repositories

- **helpdesk-api**: .NET 10 REST API, Clean Architecture, EF Core, JWT
- **helpdesk-client**: Angular 19 front end with the ElevenLabs widget
