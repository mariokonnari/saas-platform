import type pg from "pg";
import { addMember, newUser, twoOrganizations } from "./seed.js";

// The fixture of the cross-tenant leak suite (note N137), seeded as the MIGRATION role, which owns the tables:
//   organization A and organization B, each with an owner, an admin, a member and a viewer and two projects;
//   plus ONE user who is a member of BOTH, with a different role in each (a member of A, the owner of B), so that
//   "A's scope shows A's role and never B's" has something to be wrong about.
// A therefore has five members and B has five, one of them the same person.

export async function seedLeakFixture(owner: pg.Client) {
  const { a, b } = await twoOrganizations(owner);
  const person = await newUser(owner, "Member of both");
  await addMember(owner, a.organization.id, person.id, "member");
  await addMember(owner, b.organization.id, person.id, "owner");
  return {
    a,
    b,
    both: { user: person, roleInA: "member" as const, roleInB: "owner" as const },
  };
}

export type LeakFixture = Awaited<ReturnType<typeof seedLeakFixture>>;
