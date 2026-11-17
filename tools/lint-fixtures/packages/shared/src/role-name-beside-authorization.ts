// The exemption is one file, not its folder: a sibling of the authorization module is checked.
// expect: authz/no-role-check authz:role-name shared-sibling
if (role === "owner") allow();
