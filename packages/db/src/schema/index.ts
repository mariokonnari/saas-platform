// The Drizzle schema of the data layer. `drizzle.config.ts` points at this file, so `drizzle-kit generate`
// reads the tables from here. The definitions are in tables.ts, the one registered raw-SQL file of the schema
// (exceptions-register row 21).
export {
  authTokens,
  demoInbox,
  demoMembers,
  demoOrganizations,
  invitations,
  memberships,
  organizations,
  projects,
  rateLimits,
  sessions,
  userCredentials,
  users,
} from "./tables.js";
