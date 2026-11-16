import type { AuditRequest } from "../../src/repositories/audit.js";

// Test support (audit foundation stop 4): the audit argument that every audited write requires. A test that is not
// about correlation passes this; the audit tests pass their own.

/** A request with no correlation id: what a test that is not about auditing hands to an audited write. */
export const AUDIT: AuditRequest = Object.freeze({ correlationId: null });
