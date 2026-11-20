// Control: code that names roles or role values without comparing them, and comparisons that are not about a role.
// No expectations: the rule must stay silent on every line.
const invited = { role: "member", email };
const label = { owner: "Owner", admin: "Admin", member: "Member", viewer: "Viewer" };
send({ role: "admin" });
const roles = await listRoles();
if (roles === undefined) deny();
if (membership.role === undefined) deny();
if (membership.role !== null) allow();
if (role == null) deny();
if (kind === "administrator") allow();
if (value === "owners") allow();
if (value === "Owner") allow();
if (parole === required) allow();
if (membership.roles === other) allow();
if (allowed.includes(value)) allow();
if (allowed.includes(`admin ${suffix}`)) allow();
if (Object.is(value, other)) allow();
if (authorize(actor, "project:update:own", project)) allow();
if (typeof role === "string") allow();
const parsed = roleSchema.parse(input);
switch (value) {
  case "administrator":
    allow();
}
