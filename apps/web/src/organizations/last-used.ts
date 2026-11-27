// The last-used organization (orgs-and-invites stop 6a; ADR 0011 rule 8; the owner's decision, note N373). A CONVENIENCE, NEVER AUTHORITY.
//
// Everyday analogy: a bookmark in a book you share. It saves you finding the page, but it does not let you into a room: the door (the
// server) still checks your key every time.
//
// What it is: one key of localStorage, LAST_ORGANIZATION_KEY, holding {userId, organizationId}. This file is the ONLY place in apps/web/src
// that may touch browser storage, and only through getItem, setItem and removeItem of that key (the guard of
// tools/src/policy/web-browser-storage.ts, which names this file and this key).
//
// The rules:
//   - It is written only after the server CONFIRMED the membership (a 200 from GET …/membership, src/shell/organization-layout.tsx).
//   - It is read only for the person it was written for: another userId is ignored, so a second person on the same browser never lands in
//     the first person's organization.
//   - It only chooses where the landing goes (src/screens/landing.tsx), and only if the organization is still in the person's own list.
//     That page then asks GET …/membership like any other; a 404 forgets it and shows the chooser.
//   - It is REMOVED at Log out and at Log out everywhere (src/App.tsx), so no organization id is left on a shared computer by a person who
//     logged out. A session that ends otherwise (a 401: expired, or ended from another device) leaves it; the userId check above covers
//     the next person.
//   - Browser storage can throw (blocked, full, private mode): every access is in a try, and a failure only means "nothing remembered".
//   - It holds two uuids and nothing else: no name, no role, no token. A value that is not exactly that shape is ignored.

export const LAST_ORGANIZATION_KEY = "saas.lastOrganization";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

/** Remembers the organization whose membership the server just confirmed. */
export function rememberOrganization(userId: string, organizationId: string): void {
  if (!isUuid(userId) || !isUuid(organizationId)) return;
  try {
    localStorage.setItem(LAST_ORGANIZATION_KEY, JSON.stringify({ userId, organizationId }));
  } catch {
    // Storage refused: nothing is remembered, which is always safe.
  }
}

/** The stored value when it has exactly the expected shape, otherwise null. */
function stored(): { userId: string; organizationId: string } | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(LAST_ORGANIZATION_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const owner = record["userId"];
  const organizationId = record["organizationId"];
  if (!isUuid(owner) || !isUuid(organizationId)) return null;
  return { userId: owner, organizationId };
}

/** The remembered organization of THIS person, or null. */
export function rememberedOrganization(userId: string): string | null {
  const value = stored();
  return value !== null && value.userId === userId ? value.organizationId : null;
}

/** Forgets it (Log out, Log out everywhere). */
export function forgetOrganization(): void {
  try {
    localStorage.removeItem(LAST_ORGANIZATION_KEY);
  } catch {
    // Nothing to do: a storage that cannot be written cannot hold the value either.
  }
}

/** Forgets it only if it names this organization (the membership is gone). */
export function forgetOrganizationIf(organizationId: string): void {
  if (stored()?.organizationId === organizationId) forgetOrganization();
}
