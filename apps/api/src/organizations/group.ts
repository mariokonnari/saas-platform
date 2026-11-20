import type { Database } from "@saas/db";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { markOrganizationGroup } from "../route-policy.js";
import { membershipHook, ownershipGuard } from "./membership-hook.js";

// The organization group (ADR 0011 rules 1, 2 and 5; the spike's result, note N68; authorization foundation stop 2). One plain
// `async` plugin, registered by buildApp under the prefix /organizations/:organizationId. Plain, not fastify-plugin: the hooks
// below must stay inside this scope and never reach the routes with no organization. `async`, because a throw from the root's
// onRoute inside a callback-style plugin is an uncaught exception, while here it makes `app.ready()` reject (note N67).
//
// What it adds to its scope, and only to it:
//   - `request.organization`, null until the hook sets it;
//   - the membership hook (`preParsing`; it runs after the root's `preParsing` guards, which Fastify runs first, parent before
//     child: a test pins that the 401 comes before any membership statement);
//   - the ownership guard (`onSend`) of decision D5.
// The registry (route-policy.ts) is told which scope is the group, so it can refuse an organization route registered anywhere
// else, and a route in here that is not one.

export interface OrganizationGroupOptions {
  database: Database;
  /** The route plugins of the group. Their routes are registered inside it, so the hook covers them. `async` functions only. */
  routes: readonly FastifyPluginAsync[];
}

export function organizationGroup(
  root: FastifyInstance,
  options: OrganizationGroupOptions,
): FastifyPluginAsync {
  return async (group) => {
    markOrganizationGroup(root, group);
    group.decorateRequest("organization", null);
    group.addHook("preParsing", membershipHook(options.database));
    group.addHook("onSend", ownershipGuard);
    for (const plugin of options.routes) await group.register(plugin);
  };
}
