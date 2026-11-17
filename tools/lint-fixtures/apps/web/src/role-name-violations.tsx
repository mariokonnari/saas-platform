// The web must show or hide a control by permission, never by role (ADR 0004 rule 5).
// expect: authz/no-role-check authz:role-name web
export const Delete = () => (membership.role === "owner" ? <button>Delete</button> : null);
