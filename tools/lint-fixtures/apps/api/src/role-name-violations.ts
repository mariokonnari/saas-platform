// Deliberate violations of `authz:role-name` (ADR 0004 rule 1): a handler comparing roles instead of asking authorize
// for a permission, in every form the rule covers. Linted by tools/test/lint-boundaries.test.ts as
// "apps/api/src/role-name-violations.ts". Each "expect" comment names the rule, the tag and the form.

// expect: authz/no-role-check authz:role-name eq
if (membership.role === "admin") allow();
// expect: authz/no-role-check authz:role-name neq
if (membership.role !== "viewer") allow();
// expect: authz/no-role-check authz:role-name loose-eq
if (membership.role == "owner") allow();
// expect: authz/no-role-check authz:role-name loose-neq
if (membership.role != "member") allow();
// expect: authz/no-role-check authz:role-name literal-left
if ("admin" === value) allow();
// expect: authz/no-role-check authz:role-name template
if (value === `admin`) allow();
// expect: authz/no-role-check authz:role-name role-identifier
if (role === required) allow();
// expect: authz/no-role-check authz:role-name role-property
if (membership.role === required) allow();
// expect: authz/no-role-check authz:role-name computed-property
if (membership["role"] === required) allow();
// expect: authz/no-role-check authz:role-name role-suffix
if (currentRole === nextRole) allow();
// expect: authz/no-role-check authz:role-name optional-chain
if (request.organization?.role === required) allow();
// expect: authz/no-role-check authz:role-name non-null
if (membership!.role === required) allow();
// expect: authz/no-role-check authz:role-name as-cast
if ((membership.role as string) === required) allow();
// expect: authz/no-role-check authz:role-name role-constant
if (role === ADMIN) allow();
// expect: authz/no-role-check authz:role-name object-is
if (Object.is(membership.role, "owner")) allow();
// expect: authz/no-role-check authz:role-name includes-arg
if (allowed.includes("admin")) allow();
// expect: authz/no-role-check authz:role-name includes-array
if (["owner", "admin"].includes(value)) allow();
// expect: authz/no-role-check authz:role-name includes-role
if (allowed.includes(membership.role)) allow();
// expect: authz/no-role-check authz:role-name roles-includes
if (ROLES.includes(role)) allow();
// expect: authz/no-role-check authz:role-name index-of
if (allowed.indexOf("admin") >= 0) allow();
// expect: authz/no-role-check authz:role-name last-index-of
if (allowed.lastIndexOf("viewer") >= 0) allow();
// expect: authz/no-role-check authz:role-name set-has
if (new Set(["owner", "admin"]).has(value)) allow();
// expect: authz/no-role-check authz:role-name has-arg
if (granted.has("owner")) allow();
// expect: authz/no-role-check authz:role-name optional-call
if (allowed?.includes("admin")) allow();
// expect: authz/no-role-check authz:role-name computed-method
if (allowed["includes"]("admin")) allow();
// expect: authz/no-role-check authz:role-name switch-role
switch (membership.role) {
  // expect: authz/no-role-check authz:role-name switch-case
  case "owner":
    allow();
    break;
  default:
    deny();
}
switch (value) {
  // expect: authz/no-role-check authz:role-name switch-case-other
  case "viewer":
    deny();
}
