import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router";
import type { AuditEvent, MemberView } from "../api/client.js";
import { messageFor } from "../api/errors.js";
import { AUDIT_ACTION_WORDS, AUDIT_ACTIONS } from "../audit/actions.js";
import {
  auditFilterQuery,
  hasAuditFilters,
  readAuditFilters,
  withoutAuditFilters,
  type AuditFilterParam,
  type AuditFilters,
} from "../audit/filters.js";
import { actorOf, targetOf, type Named } from "../audit/names.js";
import { Alert } from "../components/alert.js";
import { Badge } from "../components/badge.js";
import { Button } from "../components/button.js";
import { EmptyState } from "../components/empty-state.js";
import { Input } from "../components/input.js";
import { AppSelect } from "../components/select.js";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/table.js";
import { can, useOrganization } from "../organizations/context.js";
import { auditEventsQuery } from "../queries/audit.js";
import { membersQuery } from "../queries/organizations.js";
import { projectsQuery } from "../queries/projects.js";
import { useSession } from "../session/session.js";
import { useSignedInUser } from "../session/signed-in.js";
import { Page } from "./page.js";

// The audit log's screen (projects stop 5; ADR 0015 D4 = B; the plan's section 4, "Screens"; the route of N309). Everyday analogy: the
// logbook at reception. It records who did what by badge number; this screen reads it out with the names from the badge photos taken on
// the day (the snapshots), and names a workbench by the label it has NOW (the projects list).
//
//   who sees it      only a membership whose permissions hold audit:read (`can`, never a role): the navigation offers it only then
//                    (shell/app-shell.tsx); typed into the address without it, the page says so and asks the server NOTHING (the
//                    route's own 403 is tested in packages/db/test/api-audit-events.test.ts).
//   the events       newest first, one page at a time; "Load more" asks the next page with the last page's cursor and the same filters
//                    and keeps the pages already shown (queries/audit.ts). Never page numbers: the read is keyset paging.
//   the filters      in the ADDRESS (audit/filters.ts), applied with one button: the action (every event in words, audit/actions.ts),
//                    the actor (the CURRENT members; former members are not in that list, and the screen says so), and the days From
//                    (included) and Before (not included), in the browser's time zone, sent as UTC (stated on the screen). Applying
//                    filters is another query, which starts from its first page.
//   the names        audit/names.ts: a person from the event's snapshot, "Details expired" in words when it is gone, a system actor by
//                    its label, a project by its CURRENT name in this organization's list or "A deleted project" (D4 = B).
//   on a phone       the table scrolls inside its own box (components/table.tsx) and every cell wraps, so the page never scrolls
//                    sideways; the filters stack in one column below the md breakpoint.
// Not shown: the actor's role and the metadata (a role change's from and to): the web never reads a role (the guard of
// tools/src/policy/authorization-reach.ts), and the metadata of the other events holds nothing to show yet.

export const NO_AUDIT_ACCESS =
  "Your role in this organization does not include its audit log. Ask an owner of this organization if you need to know who changed something.";
export const NEWER_EVENTS_HINT = "Newer events appear when you refresh.";
export const FORMER_MEMBERS_HINT =
  "Only current members are listed. To see what a former member did, choose Anyone and look for their name in the list.";
export const OLDEST_EVENT = "That is the oldest event.";
export const NO_EVENTS_YET =
  "Changes to members, invitations, settings and projects will be listed here.";
export const NO_MATCHING_EVENTS = "No event matches these filters. Change them or clear them.";
export const IGNORED_FILTERS =
  "Some filters in the address were not understood, so they are not applied.";
export const MEMBERS_UNAVAILABLE =
  "The members could not be loaded, so the actor filter is not available right now.";
const ANY = "any";
const NOT_A_MEMBER = "Not a current member";

const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const timeFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
export const TIME_ZONE_NOTE = `Days and times on this page are in your browser's time zone (${timeZone}); the search converts each day to UTC.`;

function NameCell({ named }: { named: Named }) {
  return (
    <span className="flex flex-col gap-1">
      <span className="flex flex-wrap items-center gap-2">
        <span className="wrap-anywhere">{named.primary}</span>
        {named.system === true ? <Badge>System</Badge> : null}
      </span>
      {named.secondary === undefined ? null : (
        <span className="text-muted wrap-anywhere">{named.secondary}</span>
      )}
    </span>
  );
}

function EventsTable({
  events,
  projectNames,
}: {
  events: readonly AuditEvent[];
  projectNames: ReadonlyMap<string, string>;
}) {
  return (
    <Table caption="Audit events, newest first">
      <TableHead>
        <TableRow>
          <TableHeader scope="col">When</TableHeader>
          <TableHeader scope="col">Actor</TableHeader>
          <TableHeader scope="col">Action</TableHeader>
          <TableHeader scope="col">Target</TableHeader>
        </TableRow>
      </TableHead>
      <TableBody>
        {events.map((event) => (
          <TableRow key={event.id}>
            <TableCell>
              <time dateTime={event.occurredAt}>
                {timeFormat.format(new Date(event.occurredAt))}
              </time>
            </TableCell>
            <TableCell>
              <NameCell named={actorOf(event)} />
            </TableCell>
            <TableHeader scope="row">
              <span className="wrap-anywhere">{AUDIT_ACTION_WORDS[event.action]}</span>
            </TableHeader>
            <TableCell>
              <NameCell named={targetOf(event, projectNames)} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function FiltersForm({
  filters,
  members,
  membersUnavailable,
  onApply,
  onClear,
}: {
  filters: AuditFilters;
  /** The current members, or null when the actor filter is not offered. */
  members: readonly MemberView[] | null;
  membersUnavailable: boolean;
  onApply: (filters: Record<AuditFilterParam, string>) => void;
  onClear: () => void;
}) {
  // What the fields show: the address's filters, and what the person changed since. The address wins whenever it changes (Back, Clear,
  // or this form's own Apply, where the two are already equal).
  const fromAddress = useMemo(
    () => ({
      action: filters.action ?? ANY,
      actor: filters.actor ?? ANY,
      from: filters.from ?? "",
      before: filters.before ?? "",
    }),
    [filters.action, filters.actor, filters.from, filters.before],
  );
  const [fields, setFields] = useState(fromAddress);
  useEffect(() => setFields(fromAddress), [fromAddress]);

  const actorOptions = useMemo(() => {
    if (members === null) return [];
    const options = [
      { id: ANY, label: "Anyone" },
      ...members.map((member) => ({
        id: member.userId,
        label: member.email === undefined ? member.name : `${member.name} (${member.email})`,
      })),
    ];
    // An actor from the address who is not a current member (a link to a former member's events) stays selectable, named as such.
    if (filters.actor !== undefined && !members.some((member) => member.userId === filters.actor))
      options.push({ id: filters.actor, label: NOT_A_MEMBER });
    return options;
  }, [members, filters.actor]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onApply({
      action: fields.action === ANY ? "" : fields.action,
      actor: fields.actor === ANY ? "" : fields.actor,
      from: fields.from,
      before: fields.before,
    });
  };

  return (
    <form aria-label="Filters" noValidate onSubmit={submit} className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-2">
        <div className="min-w-0">
          <AppSelect
            label="Action"
            options={[
              { id: ANY, label: "Any action" },
              ...AUDIT_ACTIONS.map((action) => ({ id: action, label: AUDIT_ACTION_WORDS[action] })),
            ]}
            selectedKey={fields.action}
            onSelectionChange={(action) => setFields((now) => ({ ...now, action }))}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          {members === null ? (
            membersUnavailable ? (
              <p className="text-small text-muted">{MEMBERS_UNAVAILABLE}</p>
            ) : null
          ) : (
            <>
              <AppSelect
                label="Actor"
                options={actorOptions}
                selectedKey={fields.actor}
                onSelectionChange={(actor) => setFields((now) => ({ ...now, actor }))}
              />
              <p className="text-small text-muted">{FORMER_MEMBERS_HINT}</p>
            </>
          )}
        </div>
        <div className="min-w-0">
          <Input
            label="From"
            hint="This day is included."
            type="date"
            name="from"
            value={fields.from}
            onChange={(event) => {
              const from = event.target.value;
              setFields((now) => ({ ...now, from }));
            }}
          />
        </div>
        <div className="min-w-0">
          <Input
            label="Before"
            hint="This day is not included."
            type="date"
            name="before"
            value={fields.before}
            onChange={(event) => {
              const before = event.target.value;
              setFields((now) => ({ ...now, before }));
            }}
          />
        </div>
      </div>
      <p className="text-small text-muted">{TIME_ZONE_NOTE}</p>
      <div className="flex flex-wrap gap-3">
        <Button variant="primary" type="submit">
          Apply filters
        </Button>
        {hasAuditFilters(filters) ? <Button onClick={onClear}>Clear filters</Button> : null}
      </div>
    </form>
  );
}

function AuditLog({ organizationId }: { organizationId: string }) {
  const { client } = useSession();
  const user = useSignedInUser();
  const { membership } = useOrganization();
  const [params, setParams] = useSearchParams();
  const { filters, ignored } = readAuditFilters(params);
  const query = auditFilterQuery(filters);
  const events = useInfiniteQuery(auditEventsQuery(client, user.id, organizationId, query));
  // D4 = B: the project names come from THIS organization's projects list (every holder of audit:read holds project:read).
  const projects = useQuery(projectsQuery(client, user.id, organizationId));
  const membersReadable = can(membership, "member:read");
  const members = useQuery({
    ...membersQuery(client, user.id, organizationId),
    ...(membersReadable ? {} : { enabled: false }),
  });

  const projectNames = useMemo(
    () => new Map((projects.data ?? []).map((project) => [project.id, project.name] as const)),
    [projects.data],
  );

  // After the last page arrives from "Load more", the button is gone; focus moves to the sentence that says this is the end, so it does
  // not fall to the page.
  const askedMore = useRef(false);
  const endRef = useRef<HTMLParagraphElement | null>(null);
  const atEnd = events.isSuccess && !events.hasNextPage;
  useEffect(() => {
    if (atEnd && askedMore.current) {
      askedMore.current = false;
      endRef.current?.focus();
    }
  }, [atEnd]);

  const apply = (values: Record<AuditFilterParam, string>) => {
    const next = withoutAuditFilters(params);
    for (const [key, value] of Object.entries(values)) if (value !== "") next.set(key, value);
    setParams(next);
  };

  const loaded = events.data?.pages.flatMap((page) => page.events) ?? [];
  const filtered = hasAuditFilters(filters);

  let list;
  if (events.isPending || projects.isPending) {
    list = (
      <p role="status" className="text-body text-muted">
        Loading events…
      </p>
    );
  } else if (projects.isError || (events.isError && events.data === undefined)) {
    const failure = projects.isError ? projects.error : events.error;
    list = (
      <div className="flex flex-col gap-4">
        <Alert tone="error">{messageFor(failure)}</Alert>
        <div>
          <Button
            variant="primary"
            onClick={() => {
              if (projects.isError) void projects.refetch();
              if (events.isError) void events.refetch();
            }}
          >
            Try again
          </Button>
        </div>
      </div>
    );
  } else if (loaded.length === 0) {
    list = filtered ? (
      <EmptyState
        icon="check"
        title="No matching events"
        description={NO_MATCHING_EVENTS}
        action={
          <Button onClick={() => setParams(withoutAuditFilters(params))}>Clear filters</Button>
        }
      />
    ) : (
      <EmptyState icon="check" title="No events yet" description={NO_EVENTS_YET} />
    );
  } else {
    list = (
      <div className="flex flex-col gap-4">
        <p role="status" className="text-small text-muted">
          {loaded.length === 1 ? "Showing 1 event." : `Showing ${loaded.length} events.`}
        </p>
        <EventsTable events={loaded} projectNames={projectNames} />
        {events.isFetchNextPageError ? (
          <Alert tone="error" title="The next events were not loaded">
            {messageFor(events.error)}
          </Alert>
        ) : null}
        {events.hasNextPage ? (
          <div>
            <Button
              loading={events.isFetchingNextPage}
              onClick={() => {
                askedMore.current = true;
                void events.fetchNextPage();
              }}
            >
              Load more
            </Button>
          </div>
        ) : (
          <p ref={endRef} tabIndex={-1} className="text-small text-muted">
            {OLDEST_EVENT}
          </p>
        )}
      </div>
    );
  }

  return (
    <>
      <p className="text-body text-muted">
        Who changed what in this organization, newest first. {NEWER_EVENTS_HINT}
      </p>
      {ignored.length === 0 ? null : <Alert tone="info">{IGNORED_FILTERS}</Alert>}
      <FiltersForm
        filters={filters}
        members={membersReadable && members.isSuccess ? members.data : null}
        membersUnavailable={membersReadable && members.isError}
        onApply={apply}
        onClear={() => setParams(withoutAuditFilters(params))}
      />
      <section aria-label="Events" className="flex flex-col gap-4">
        {list}
      </section>
    </>
  );
}

export function OrganizationAuditPage() {
  const { organizationId, membership } = useOrganization();
  if (!can(membership, "audit:read")) {
    return (
      <Page title="Audit log">
        <Alert tone="info">{NO_AUDIT_ACCESS}</Alert>
      </Page>
    );
  }
  return (
    <Page title="Audit log">
      <AuditLog organizationId={organizationId} />
    </Page>
  );
}
