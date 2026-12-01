import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import { api, ApiError } from './helpdesk';

// ---------- Types (same shapes as the Angular client's models.ts) ----------
type TicketStatus = 'Open' | 'InProgress' | 'WaitingForCustomer' | 'Resolved' | 'Closed';
type TicketPriority = 'Low' | 'Normal' | 'High' | 'Urgent';

interface TicketSummary {
  id: string;
  ticketNumber: string;
  title: string;
  status: TicketStatus;
  priority: TicketPriority;
  categoryId: string;
  createdAt: string;
  updatedAt: string;
}
interface Ticket extends TicketSummary {
  description: string;
}
interface TicketComment {
  content: string;
  isInternal: boolean;
  createdAt: string;
}
interface Category {
  id: string;
  name: string;
  isActive: boolean;
}
interface Paginated<T> {
  items: T[];
}

const PRIORITIES: TicketPriority[] = ['Low', 'Normal', 'High', 'Urgent'];

// Statuses said the way a person would say them out loud.
const SPOKEN_STATUS: Record<TicketStatus, string> = {
  Open: 'open and waiting for an agent',
  InProgress: 'in progress, an agent is working on it',
  WaitingForCustomer: 'waiting for a reply from you',
  Resolved: 'resolved',
  Closed: 'closed'
};

const app = express();
app.use(express.json());

// ---------- Helpers ----------

// Every answer to ElevenLabs has the same shape: ok + a short message the agent can say.
function reply(res: Response, ok: boolean, message: string, data?: unknown) {
  res.json({ ok, message, ...(data ? { data } : {}) });
}

// "hd 1042", "HD-1042" and "1042" should all find the same ticket.
function normalize(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function listMyTickets(): Promise<TicketSummary[]> {
  const page = await api<Paginated<TicketSummary>>('/tickets?pageSize=50');
  return page.items;
}

async function findTicket(ticketNumber: string): Promise<TicketSummary | undefined> {
  const wanted = normalize(ticketNumber);
  const tickets = await listMyTickets();
  return (
    tickets.find(t => normalize(t.ticketNumber) === wanted) ??
    tickets.find(t => normalize(t.ticketNumber).endsWith(wanted))
  );
}

async function findCategory(name?: string): Promise<Category | undefined> {
  const categories = await api<Category[]>('/categories');
  if (!name) return undefined;
  const wanted = name.toLowerCase();
  return categories.find(c => c.name.toLowerCase() === wanted) ??
    categories.find(c => c.name.toLowerCase().includes(wanted) || wanted.includes(c.name.toLowerCase()));
}

// Lets async route handlers pass errors to the error handler below.
const handle =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

// ---------- Health check (also wakes the HelpDesk API up) ----------
app.get('/health', handle(async (_req, res) => {
  await api<Category[]>('/categories');
  res.json({ ok: true, helpdeskApi: 'awake' });
}));

// ---------- Security: only ElevenLabs (which knows the secret) may call /tools ----------
app.use('/tools', (req, res, next) => {
  if (req.header('x-agent-secret') !== process.env.AGENT_SECRET) {
    res.status(401).json({ ok: false, message: 'Unauthorized' });
    return;
  }
  next();
});

// ---------- Tools ----------

// 1. list_my_tickets
app.get('/tools/tickets', handle(async (_req, res) => {
  const tickets = await listMyTickets();
  if (tickets.length === 0) return reply(res, true, 'The customer has no tickets.');
  const latest = tickets.slice(0, 5).map(t => ({
    ticketNumber: t.ticketNumber,
    title: t.title,
    status: SPOKEN_STATUS[t.status]
  }));
  reply(res, true, `The customer has ${tickets.length} tickets. The latest are listed in data.`, latest);
}));

// 2. get_ticket_status
app.get('/tools/tickets/:ticketNumber', handle(async (req, res) => {
  const ticket = await findTicket(String(req.params.ticketNumber));
  if (!ticket) {
    return reply(res, false, `No ticket with number ${req.params.ticketNumber} was found for this customer. Ask the customer to repeat the number.`);
  }
  const comments = await api<TicketComment[]>(`/tickets/${ticket.id}/comments`);
  const lastPublic = comments.filter(c => !c.isInternal).at(-1);
  reply(res, true,
    `Ticket ${ticket.ticketNumber} "${ticket.title}" is ${SPOKEN_STATUS[ticket.status]}. Priority: ${ticket.priority}.` +
    (lastPublic ? ` Latest reply: "${lastPublic.content}"` : ' There are no replies yet.'));
}));

// 3. list_categories
app.get('/tools/categories', handle(async (_req, res) => {
  const categories = await api<Category[]>('/categories');
  reply(res, true, `Available categories: ${categories.map(c => c.name).join(', ')}.`);
}));

// 4. create_ticket
app.post('/tools/tickets', handle(async (req, res) => {
  const { title, description, priority, category } = req.body ?? {};
  if (!title || !description) {
    return reply(res, false, 'Title and description are required. Ask the customer to describe the problem.');
  }
  const found = await findCategory(category);
  if (!found) {
    const all = await api<Category[]>('/categories');
    return reply(res, false, `Unknown category "${category ?? ''}". Ask the customer to pick one of: ${all.map(c => c.name).join(', ')}.`);
  }
  const safePriority: TicketPriority = PRIORITIES.includes(priority) ? priority : 'Normal';
  const ticket = await api<Ticket>('/tickets', {
    method: 'POST',
    body: JSON.stringify({ title, description, priority: safePriority, categoryId: found.id })
  });
  reply(res, true, `Ticket ${ticket.ticketNumber} was created with ${safePriority} priority in category ${found.name}.`);
}));

// 5. add_comment
app.post('/tools/tickets/:ticketNumber/comments', handle(async (req, res) => {
  const text = req.body?.text;
  if (!text) return reply(res, false, 'The comment text is empty. Ask the customer what to add.');
  const ticket = await findTicket(String(req.params.ticketNumber));
  if (!ticket) return reply(res, false, `No ticket with number ${req.params.ticketNumber} was found.`);
  await api(`/tickets/${ticket.id}/comments`, { method: 'POST', body: JSON.stringify({ content: text }) });
  reply(res, true, `The comment was added to ticket ${ticket.ticketNumber}.`);
}));

// 6. reopen_ticket (customers may only reopen Resolved or Closed tickets)
app.post('/tools/tickets/:ticketNumber/reopen', handle(async (req, res) => {
  const ticket = await findTicket(String(req.params.ticketNumber));
  if (!ticket) return reply(res, false, `No ticket with number ${req.params.ticketNumber} was found.`);
  if (ticket.status !== 'Resolved' && ticket.status !== 'Closed') {
    return reply(res, false, `Ticket ${ticket.ticketNumber} is still ${SPOKEN_STATUS[ticket.status]}, so it does not need to be reopened.`);
  }
  await api(`/tickets/${ticket.id}/status`, { method: 'POST', body: JSON.stringify({ newStatus: 'Open' }) });
  reply(res, true, `Ticket ${ticket.ticketNumber} was reopened.`);
}));

// 7. request_human: a High-priority ticket a human agent will pick up
app.post('/tools/handoff', handle(async (req, res) => {
  const { reason, summary } = req.body ?? {};
  const categories = await api<Category[]>('/categories');
  const category = categories[0];
  const ticket = await api<Ticket>('/tickets', {
    method: 'POST',
    body: JSON.stringify({
      title: `Human agent requested: ${reason ?? 'customer request'}`.slice(0, 120),
      description: `Escalated by the AI voice agent.\n\nReason: ${reason ?? '-'}\n\nConversation summary: ${summary ?? '-'}`,
      priority: 'High',
      categoryId: category.id
    })
  });
  reply(res, true, `Escalation ticket ${ticket.ticketNumber} was created. A human agent will contact the customer.`);
}));

// ---------- Error handler ----------
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  if (err instanceof ApiError && err.status === 400) {
    return reply(res, false, `The HelpDesk system rejected the request: ${err.body.slice(0, 300)}`);
  }
  res.status(502).json({ ok: false, message: 'The HelpDesk system is not reachable right now. Apologize and offer to create a ticket later.' });
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`helpdesk-agent listening on port ${port}`));
