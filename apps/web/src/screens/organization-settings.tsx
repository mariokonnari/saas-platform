import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { Settings } from "../api/client.js";
import { ApiError, messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Card } from "../components/card.js";
import { Input } from "../components/input.js";
import { useSubmission } from "../forms/use-submission.js";
import { can, useOrganization } from "../organizations/context.js";
import { settingsQuery, useRenameOrganization } from "../queries/organizations.js";
import { useSession } from "../session/session.js";
import { useSignedInUser } from "../session/signed-in.js";
import { organizationNameProblem } from "./create-organization.js";
import { Loading, Page } from "./page.js";
import { ErrorPage } from "./states.js";

// The organization's settings (orgs-and-invites stop 6a; GET and PATCH …/settings, ADR 0014). The one setting is the name.
//
// What is shown is decided by `can` on the permissions the membership route returned (organizations/context.ts), never by a role:
//   no settings:read      the page is not in the navigation (shell/app-shell.tsx), and opened by its address it says so and asks the
//                         server nothing (a GET would only get the 403 every route gives a role without the permission);
//   settings:read only    the name, read only: no field and no button, because the role can never change it (R23: hidden);
//   settings:update too   the name in a field and "Save name", DISABLED WITH ITS REASON while the name is unchanged (R18, R23: a state
//                         the person changes by typing).
// The server decides in every case: PATCH refuses a role without settings:update with a 403 (packages/db/test/api-organization-routes).

export const NO_SETTINGS =
  "Your role in this organization does not include its settings. Ask an owner of this organization if something needs to change.";
const UNCHANGED = "Change the name to save it.";
const RENAMED = "The organization is renamed.";

interface Problems {
  name?: string;
  form?: string;
}

function RenameForm({ organizationId, settings }: { organizationId: string; settings: Settings }) {
  const { client } = useSession();
  const user = useSignedInUser();
  const rename = useRenameOrganization(client, user.id, organizationId);
  const submission = useSubmission();
  const [name, setName] = useState(settings.name);
  const [problems, setProblems] = useState<Problems>({});
  const [renamed, setRenamed] = useState(false);
  const unchanged = name.trim() === settings.name;

  const onSubmit = submission.handle(async () => {
    setRenamed(false);
    const problem = organizationNameProblem(name);
    setProblems(problem === undefined ? {} : { name: problem });
    if (problem !== undefined) return false;
    try {
      await rename.mutateAsync({ name: name.trim() });
    } catch (error) {
      // A 404 is the query layer's (it asks the membership once and leaves the organization if it is gone); the sentence is shown anyway.
      if (error instanceof ApiError && error.kind === "bad_request")
        setProblems({ name: "Check the name and try again." });
      else setProblems({ form: messageFor(error) });
      return false;
    }
    setName(name.trim());
    setRenamed(true);
    return true;
  });

  return (
    <div className="flex flex-col gap-4">
      {renamed ? (
        <Alert ref={submission.resultRef} tone="success">
          {RENAMED}
        </Alert>
      ) : null}
      {problems.form === undefined ? null : (
        <Alert ref={submission.alertRef} tone="error" title="The name was not changed">
          {problems.form}
        </Alert>
      )}
      <form ref={submission.formRef} noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
        <Input
          label="Organization name"
          name="name"
          autoComplete="organization"
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
          {...(problems.name === undefined ? {} : { error: problems.name })}
        />
        <div>
          {unchanged && !submission.pending ? (
            <Button type="submit" variant="primary" disabled reason={UNCHANGED}>
              Save name
            </Button>
          ) : (
            <Button type="submit" variant="primary" loading={submission.pending}>
              Save name
            </Button>
          )}
        </div>
      </form>
    </div>
  );
}

export function OrganizationSettingsPage() {
  const { client } = useSession();
  const user = useSignedInUser();
  const { organizationId, membership } = useOrganization();
  const readable = can(membership, "settings:read");
  const settings = useQuery({
    ...settingsQuery(client, user.id, organizationId),
    enabled: readable,
  });

  if (!readable) {
    return (
      <Page title="Settings">
        <Alert tone="info">{NO_SETTINGS}</Alert>
      </Page>
    );
  }
  if (settings.isPending) return <Loading />;
  if (settings.isError) {
    return (
      <ErrorPage title="Settings" error={settings.error} retry={() => void settings.refetch()} />
    );
  }
  return (
    <Page title="Settings">
      <Card title="Name">
        {can(membership, "settings:update") ? (
          <RenameForm organizationId={organizationId} settings={settings.data} />
        ) : (
          <p className="text-body wrap-anywhere">{settings.data.name}</p>
        )}
      </Card>
    </Page>
  );
}
