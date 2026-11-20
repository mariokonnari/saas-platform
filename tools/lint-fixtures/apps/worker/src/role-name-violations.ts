// The worker is checked too.
// expect: authz/no-role-check authz:role-name worker
if (job.data.role === "admin") notify();
