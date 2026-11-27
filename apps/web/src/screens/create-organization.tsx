import { useState } from "react";
import { useNavigate } from "react-router";
import { ApiError, messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import { useSubmission } from "../forms/use-submission.js";
import { useCreateOrganization } from "../queries/organizations.js";
import { organizationPage, PATHS } from "../navigation/paths.js";
import { useSession } from "../session/session.js";
import { useSignedInUser } from "../session/signed-in.js";
import { Page } from "./page.js";

// Create an organization (orgs-and-invites stop 6a; POST /organizations, register row 11). Also the landing of a person with no
// organization (ADR 0011: "create an organization or accept an invite"); accepting is a link from the invitation email (stop 6b), so the
// page says so in one sentence. The person becomes the owner, and the page goes to the new organization.
//
// The name is checked here as the server checks it (packages/shared, createOrganizationBodySchema: 1 to 200 characters after trimming),
// so the common mistakes get a field error without a request; the server's 400 is still shown on the field if it disagrees.

export const ORGANIZATION_NAME_MAX = 200;

export function organizationNameProblem(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === "") return "Enter a name for the organization.";
  if (trimmed.length > ORGANIZATION_NAME_MAX)
    return `Use at most ${ORGANIZATION_NAME_MAX} characters.`;
  return undefined;
}

interface Problems {
  name?: string;
  form?: string;
}

export function CreateOrganizationPage() {
  const { client } = useSession();
  const user = useSignedInUser();
  const navigate = useNavigate();
  const create = useCreateOrganization(client, user.id);
  const submission = useSubmission();
  const [name, setName] = useState("");
  const [problems, setProblems] = useState<Problems>({});

  const onSubmit = submission.handle(async () => {
    const problem = organizationNameProblem(name);
    setProblems(problem === undefined ? {} : { name: problem });
    if (problem !== undefined) return false;
    let created;
    try {
      created = await create.mutateAsync({ name: name.trim() });
    } catch (error) {
      if (error instanceof ApiError && error.kind === "bad_request")
        setProblems({ name: "Check the name and try again." });
      else setProblems({ form: messageFor(error) });
      return false;
    }
    void navigate(organizationPage(created.id));
    return true;
  });

  return (
    <Page title="Create an organization">
      <p className="text-body text-muted">
        An organization holds your team: its members and, later, its projects. You will be its
        owner. If someone invited you to theirs, open the link in the invitation email instead.
      </p>
      {problems.form === undefined ? null : (
        <Alert ref={submission.alertRef} tone="error" title="The organization was not created">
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
          <Button type="submit" variant="primary" loading={submission.pending}>
            Create organization
          </Button>
        </div>
      </form>
      {/* The landing of a person with no organization is this page, so the account (and Log out) must be reachable from it. */}
      <p className="text-body">
        <Link to={PATHS.organizations}>Your organizations</Link>
      </p>
      <p className="text-body">
        <Link to={PATHS.account}>Your account</Link>
      </p>
    </Page>
  );
}
