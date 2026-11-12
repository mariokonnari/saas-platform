import { randomBytes } from "node:crypto";

// Reading the suite's emails from Mailpit (auth stop 8a), through Mailpit's HTTP API (v1, the version pinned in compose.yaml).
//
// "Its own messages": Mailpit is shared with the developer's `pnpm dev`, so the suite never reads, waits on or deletes a message it did
// not cause. Every address it signs up with is new and carries the run's tag (`e2e-<run>-<random>@e2e.example.test`); a search is by
// that exact recipient; the teardown deletes the messages to this run's addresses and nothing else.

export const MAIL_DOMAIN = "e2e.example.test";

export function newAddress(runTag: string): string {
  return `e2e-${runTag}-${randomBytes(4).toString("hex")}@${MAIL_DOMAIN}`;
}

export interface MessageSummary {
  ID: string;
  Subject: string;
  To: { Address: string }[];
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok)
    throw new Error(`Mailpit answered ${response.status} for ${new URL(url).pathname}`);
  return (await response.json()) as T;
}

/** The messages to exactly `address`, newest first. */
export async function messagesTo(apiUrl: string, address: string): Promise<MessageSummary[]> {
  const query = encodeURIComponent(`to:"${address}"`);
  const found = await getJson<{ messages: MessageSummary[] }>(
    `${apiUrl}/api/v1/search?query=${query}&limit=50`,
  );
  // Mailpit's `to:` matches a part of the address; keep only the exact recipient.
  return found.messages.filter((message) =>
    message.To.some((to) => to.Address.toLowerCase() === address.toLowerCase()),
  );
}

export async function messageText(apiUrl: string, id: string): Promise<string> {
  const message = await getJson<{ Text: string }>(
    `${apiUrl}/api/v1/message/${encodeURIComponent(id)}`,
  );
  return message.Text;
}

/** Deletes the messages to the addresses of one run (searched by the run's tag, then filtered to that tag exactly). */
export async function deleteRunMessages(apiUrl: string, runTag: string): Promise<number> {
  const prefix = `e2e-${runTag}-`;
  const query = encodeURIComponent(`to:"${prefix}"`);
  const found = await getJson<{ messages: MessageSummary[] }>(
    `${apiUrl}/api/v1/search?query=${query}&limit=500`,
  );
  const ids = found.messages
    .filter((message) =>
      message.To.every(
        (to) => to.Address.startsWith(prefix) && to.Address.endsWith(`@${MAIL_DOMAIN}`),
      ),
    )
    .map((message) => message.ID);
  if (ids.length === 0) return 0;
  const response = await fetch(`${apiUrl}/api/v1/messages`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ IDs: ids }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Mailpit refused the delete (${response.status})`);
  return ids.length;
}

/**
 * The one link to `path` on `origin` in an email's text, or null. The worker writes links as `<origin><path>#token=...` (ADR 0013 D1
 * rule 1); a link with a query string, another origin or another path does not count, so a link that put the token where a server sees
 * it would not be found.
 */
export function linkIn(text: string, origin: string, path: string): string | null {
  const urls = text.match(/https?:\/\/[^\s<>"')]+/g) ?? [];
  const matching = urls.filter((raw) => {
    const url = new URL(raw);
    return url.origin === origin && url.pathname === path && url.search === "";
  });
  return matching.length === 1 ? (matching[0] ?? null) : null;
}

/** The token of a link's fragment (`#token=...`), or null. */
export function fragmentToken(link: string): string | null {
  const hash = new URL(link).hash;
  if (!hash.startsWith("#")) return null;
  return new URLSearchParams(hash.slice(1)).get("token");
}
