// The exemption is an exact path, not a prefix: a file whose name starts like the module is checked.
// expect: authz/no-role-check authz:role-name shared-prefix
if (role === "owner") allow();
