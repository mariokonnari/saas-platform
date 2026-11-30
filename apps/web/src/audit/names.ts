import type { AuditEvent } from "../api/client.js";

// How the audit screen names an event's actor and target (projects stop 5; ADR 0010 rules 10 and 14; ADR 0015 D4 = B). Pure functions, so
// every case is tested on its own (test/audit/names.test.ts) as well as on the screen.
//
//   a person (a user actor, a user target, an invitation's address)   from the event's SNAPSHOT: the name, with the address beside it;
//                                         the address alone when there is no name. "expired" (the snapshot is gone: retention or
//                                         erasure) is said in words, DETAILS_EXPIRED, never left blank: a blank cell would read as
//                                         "nobody", which is false.
//   a system actor                        its label (the writer's name for itself), marked as the system.
//   a project                             by id in THIS organization's projects list (the screen passes the list it loaded for the
//                                         organization in the address, never another): its CURRENT name, or A_DELETED_PROJECT when the
//                                         id is not in the list. The log holds ids only (rule 14), so a renamed project shows its new
//                                         name on both sides of the rename. Complete only while the list is unpaged (D5); the trigger
//                                         for option C (the read returns the name) is that list becoming paged (a landing row).
//   the organization                      THIS_ORGANIZATION: an event's organization is always the one in the address.

export const DETAILS_EXPIRED = "Details expired";
export const NO_DETAILS = "No details recorded";
export const A_DELETED_PROJECT = "A deleted project";
export const THIS_ORGANIZATION = "This organization";
export const THE_SYSTEM = "The system";

export interface Named {
  /** What is shown first: a name, an address, a project's name, or one of the sentences above. */
  primary: string;
  /** Shown under it, muted: the address of a person who has a name. */
  secondary?: string;
  /** True for a system actor: the screen adds the word "System" beside it. */
  system?: boolean;
}

type Details = AuditEvent["actor"]["details"];

function person(details: Details): Named {
  if (details === "expired") return { primary: DETAILS_EXPIRED };
  if (details === null) return { primary: NO_DETAILS };
  const { displayName, email } = details;
  if (displayName !== null && displayName !== "")
    return email === null ? { primary: displayName } : { primary: displayName, secondary: email };
  if (email !== null && email !== "") return { primary: email };
  return { primary: NO_DETAILS };
}

/** Who caused the event. */
export function actorOf(event: AuditEvent): Named {
  if (event.actor.type === "system") {
    const label = event.actor.label;
    return { primary: label === null || label === "" ? THE_SYSTEM : label, system: true };
  }
  return person(event.actor.details);
}

/** What the event is about. `projectNames` is the id-to-name map of the organization's own projects list (D4 = B). */
export function targetOf(event: AuditEvent, projectNames: ReadonlyMap<string, string>): Named {
  switch (event.target.type) {
    case "project": {
      const id = event.target.id;
      const name = id === null ? undefined : projectNames.get(id);
      return { primary: name ?? A_DELETED_PROJECT };
    }
    case "organization":
      return { primary: THIS_ORGANIZATION };
    case "user":
    case "invitation":
      return person(event.target.details);
    default: {
      // A target kind added to the registry without a branch here is a compile error.
      const unknown: never = event.target.type;
      return unknown;
    }
  }
}
