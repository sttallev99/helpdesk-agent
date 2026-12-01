import 'dotenv/config';

const API_URL = process.env.HELPDESK_API_URL!;
const EMAIL = process.env.HELPDESK_EMAIL!;
const PASSWORD = process.env.HELPDESK_PASSWORD!;

let token: string | null = null;
let tokenExpiresAt = 0;

export class ApiError extends Error {
  constructor(public status: number, public body: string) {
    super(`HelpDesk API returned ${status}: ${body}`);
  }
}

// Logs in as the demo customer and keeps the JWT until shortly before it expires.
async function login(): Promise<void> {
  const res = await fetch(`${API_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD })
  });
  if (!res.ok) throw new ApiError(res.status, await res.text());
  const data = (await res.json()) as { accessToken: string; expiresAtUtc: string };
  token = data.accessToken;
  tokenExpiresAt = new Date(data.expiresAtUtc).getTime() - 60_000;
}

// Calls the HelpDesk API with the JWT. On 401 it logs in again once and retries.
export async function api<T>(path: string, init: RequestInit = {}, retried = false): Promise<T> {
  if (!token || Date.now() > tokenExpiresAt) await login();

  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init.headers ?? {})
    }
  });

  if (res.status === 401 && !retried) {
    token = null;
    return api<T>(path, init, true);
  }
  if (!res.ok) throw new ApiError(res.status, await res.text());
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
