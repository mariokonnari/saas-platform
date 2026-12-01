import type { AuditAction } from "@saas/shared";
import type { AuditFilterQuery } from "../queries/keys.js";
import { isAuditAction } from "./actions.js";

// The audit screen's filters live in the ADDRESS (projects stop 5): `?action=project.renamed&actor=<user id>&from=2026-11-01&before=2026-12-01`.
// Everyday analogy: a library's search slip. The slip is what you hand over, and a copy of it can be handed to a colleague; the screen
// reads the slip, it does not keep its own private notes of what you searched. So a filtered view survives a reload, Back undoes a
// filter, and a link to it shows the same filters.
//
//   action   a registered action (the registry of packages/shared). Anything else is ignored, and the screen says so.
//   actor    a user id in the canonical lower-case form the route accepts. Anything else is ignored, and the screen says so.
//   from     a day, YYYY-MM-DD, of the BROWSER'S time zone: from that day's local midnight, INCLUSIVE.
//   before   a day, YYYY-MM-DD, of the browser's time zone: up to that day's local midnight, EXCLUSIVE (that day is not included).
// A day becomes the instant of its local midnight, sent in UTC (`toISOString`, the form the route's schema accepts). In Athens in winter
// (UTC+2), from=2026-11-30 is sent as occurredFrom=2026-11-29T22:00:00.000Z. The screen states the time zone.
//
// Not checked here: whether `from` is before `before`. A range that holds no instant asks the server and gets no events, and the screen
// says "No events match these filters".

export interface AuditFilters {
  action?: AuditAction;
  actor?: string;
  from?: string;
  before?: string;
}

export const AUDIT_FILTER_PARAMS = ["action", "actor", "from", "before"] as const;
export type AuditFilterParam = (typeof AUDIT_FILTER_PARAMS)[number];

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The local midnight that starts the day, or null when the text is not a real day (2026-02-30 is not). */
export function localMidnight(day: string): Date | null {
  const match = DAY.exec(day);
  if (match === null) return null;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const midnight = new Date(year, month - 1, date);
  if (
    midnight.getFullYear() !== year ||
    midnight.getMonth() !== month - 1 ||
    midnight.getDate() !== date
  )
    return null;
  return midnight;
}

/** The filters the address holds, and the names of the parameters it holds that are not understood (and so not applied). */
export function readAuditFilters(params: URLSearchParams): {
  filters: AuditFilters;
  ignored: AuditFilterParam[];
} {
  const filters: AuditFilters = {};
  const ignored: AuditFilterParam[] = [];
  const action = params.get("action");
  if (action !== null) {
    if (isAuditAction(action)) filters.action = action;
    else ignored.push("action");
  }
  const actor = params.get("actor");
  if (actor !== null) {
    if (USER_ID.test(actor)) filters.actor = actor;
    else ignored.push("actor");
  }
  for (const key of ["from", "before"] as const) {
    const day = params.get(key);
    if (day === null) continue;
    if (localMidnight(day) !== null) filters[key] = day;
    else ignored.push(key);
  }
  return { filters, ignored };
}

/** The address with one filter set or removed; every other parameter is kept as it was. */
export function withAuditFilter(
  params: URLSearchParams,
  key: AuditFilterParam,
  value: string | undefined,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (value === undefined || value === "") next.delete(key);
  else next.set(key, value);
  return next;
}

/** The address with every filter removed. */
export function withoutAuditFilters(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of AUDIT_FILTER_PARAMS) next.delete(key);
  return next;
}

/** What the route receives for these filters: the days as the UTC instants of their local midnights; only the filters given. */
export function auditFilterQuery(filters: AuditFilters): AuditFilterQuery {
  const from = filters.from === undefined ? null : localMidnight(filters.from);
  const before = filters.before === undefined ? null : localMidnight(filters.before);
  return {
    ...(filters.action === undefined ? {} : { action: filters.action }),
    ...(filters.actor === undefined ? {} : { actorUserId: filters.actor }),
    ...(from === null ? {} : { occurredFrom: from.toISOString() }),
    ...(before === null ? {} : { occurredBefore: before.toISOString() }),
  };
}

/** True when any filter is applied. */
export const hasAuditFilters = (filters: AuditFilters): boolean =>
  AUDIT_FILTER_PARAMS.some((key) => filters[key] !== undefined);
