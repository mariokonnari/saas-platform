// And the data layer: scoping says which rows, authorize says whether (ADR 0001, ADR 0004 rule 6).
// expect: authz/no-role-check authz:role-name data-layer
if (membership.role !== "viewer") update();
