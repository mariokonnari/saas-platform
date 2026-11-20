// Control: the authorization module itself, the one file allowed to compare roles (named by its exact path in
// eslint.config.js). No expectations.
if (role === "owner") allow();
if (["owner", "admin"].includes(role)) allow();
switch (role) {
  case "admin":
    allow();
}
