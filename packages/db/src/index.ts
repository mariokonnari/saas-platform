// The APP entry of @saas/db (`@saas/db`): what the API and the worker import. The scoped data layer (data foundation
// sub-step 5) and nothing else. Migrate, bootstrap and the pg-boss schema are in ops.ts (`@saas/db/ops`, apps/ops
// only). pg-boss itself leaves this package through no entry at all (exceptions-register row 18 is closed; `createJobs` was
// deleted in jobs sub-step 5c): the jobs facade is `scope.jobs.enqueue` and `createJobWorker`.
// `databaseFromPool`, `readOnce`, `assertIssued` and the repositories are deliberately not here: the allowlist at
// tools/src/db-surface/allowed-exports.json is exact.
export {
  checkRuntimeIdentity,
  createDatabase,
  createDemoOrganization,
  previewInvitation,
  readDatabaseStorage,
  registerByInvitation,
  withOrganization,
  withUnscoped,
  withUser,
} from "./database.js";
export { verifyMembership } from "./context.js";
export { cleanupExpiredAuth } from "./auth-cleanup.js";
export type { AuthCleanupCounts } from "./auth-cleanup.js";
export type { VerifiedContext } from "./context.js";
export type { Database } from "./handle.js";
export type { StorageSize } from "./storage-size.js";
export type { EnqueueResult, JobEnqueueOptions } from "./jobs/layer.js";
export type {
  JobScope,
  OrganizationScope,
  UnscopedScope,
  UserScope,
  VerifiedActor,
} from "./repositories/scope.js";
export type {
  InvitationAccept,
  InvitationAcceptScope,
  InvitationCreate,
  InvitationJobScope,
  InvitationPreview,
  InvitationRegister,
  InvitationRegisterInput,
  InvitationRefusal,
  InvitationRevoke,
  InvitationSendCheck,
  InvitationToSend,
  InvitationsScope,
} from "./repositories/invitations.js";
export type {
  DemoIdentity,
  DemoInboxMessage,
  DemoInboxScope,
  DemoSessionInput,
  DemoSessionSwap,
  DemoStart,
  DemoSwitch,
  DemoUserScope,
} from "./repositories/demo.js";
export type { MembershipRefusal, MembershipWrite } from "./repositories/memberships.js";
export type { OrganizationWrite } from "./repositories/organizations.js";
export type { ProjectCreate, ProjectRename } from "./repositories/projects.js";
export type {
  AuditEventView,
  AuditListOptions,
  AuditPage,
  AuditRecordInput,
  AuditRequest,
  AuditScope,
  AuditSubjectView,
} from "./repositories/audit.js";
export { DataError } from "./data-error.js";
export type {
  Invitation,
  Membership,
  MyOrganization,
  Organization,
  Project,
  ProjectName,
  Role,
  SessionIdentity,
  User,
} from "./models.js";
export { createJobWorker, jobWorkerPoolSize, PermanentJobError } from "./jobs/worker.js";
export type {
  HandlerContextOf,
  JobHandler,
  JobHandlers,
  JobInput,
  JobLog,
  JobLogFields,
  JobWorker,
  JobWorkerOptions,
  SystemHandlerContext,
  TenantHandlerContext,
} from "./jobs/worker.js";
