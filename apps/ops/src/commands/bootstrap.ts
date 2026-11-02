import { bootstrapRoles, ROLE_NAMES, type RoleKind } from "@saas/db/ops";
import { EnvError, loadBootstrapEnv } from "../env.js";
import { EXIT_CONFIG, EXIT_FAILURE, EXIT_OK, type CommandContext } from "../io.js";
import { describeFailure, secretsOf } from "./safe.js";

export interface BootstrapDeps {
  bootstrapRoles: typeof bootstrapRoles;
}

const URL_VARIABLES = {
  runtime: "RUNTIME_DATABASE_URL",
  migration: "MIGRATION_DATABASE_URL",
  erasure: "ERASURE_DATABASE_URL",
} as const satisfies Record<RoleKind, string>;

/**
 * `ops bootstrap`: creates the three roles and sets who may enter the database and the public schema
 * (register rows 19 and 20). Run once per server and database by an operator holding the admin credential,
 * and safe to run again: a second run changes nothing, and a role that was edited by hand is put back.
 * It is the one command that reads the admin credential, and it prints no URL and no password.
 */
export async function runBootstrap(
  { io, env }: CommandContext,
  deps: BootstrapDeps = { bootstrapRoles },
): Promise<number> {
  let config;
  try {
    config = loadBootstrapEnv(env);
  } catch (error) {
    if (error instanceof EnvError) {
      io.err(`ops bootstrap: ${error.message}`);
      return EXIT_CONFIG;
    }
    throw error;
  }
  const secrets = secretsOf(config, [
    "ADMIN_DATABASE_URL",
    "RUNTIME_DATABASE_URL",
    "MIGRATION_DATABASE_URL",
    "ERASURE_DATABASE_URL",
  ]);

  // The migrations name the roles, so the user names are fixed. Say which variable is wrong, never its value.
  for (const kind of Object.keys(URL_VARIABLES) as RoleKind[]) {
    const variable = URL_VARIABLES[kind];
    const user = decodeURIComponent(new URL(config[variable]).username);
    if (user !== ROLE_NAMES[kind]) {
      io.err(
        `ops bootstrap: ${variable} must use the user ${ROLE_NAMES[kind]}. Nothing was changed.`,
      );
      return EXIT_CONFIG;
    }
  }

  try {
    const result = await deps.bootstrapRoles({
      adminUrl: config.ADMIN_DATABASE_URL,
      runtimeUrl: config.RUNTIME_DATABASE_URL,
      migrationUrl: config.MIGRATION_DATABASE_URL,
      erasureUrl: config.ERASURE_DATABASE_URL,
    });
    for (const role of result.roles) {
      io.out(
        `ops bootstrap: role ${role.name} ${role.created ? "created" : "already existed, set to the expected state"}.`,
      );
    }
    io.out(`ops bootstrap: access to database "${result.database}" is set.`);
    return EXIT_OK;
  } catch (error) {
    io.err(`ops bootstrap: failed. ${describeFailure(error, secrets)}`);
    return EXIT_FAILURE;
  }
}
