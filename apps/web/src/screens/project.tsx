import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import type { ProjectView } from "../api/client.js";
import { ApiError, messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Badge } from "../components/badge.js";
import { Button } from "../components/button.js";
import { Card } from "../components/card.js";
import { AppDialog } from "../components/dialog.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import { projectNameProblem } from "../forms/project-name.js";
import { useSubmission } from "../forms/use-submission.js";
import { organizationPage } from "../navigation/paths.js";
import { useToasts } from "../notifications/toasts.js";
import { useOrganization } from "../organizations/context.js";
import { projectQuery, useDeleteProject, useRenameProject } from "../queries/projects.js";
import { useSession } from "../session/session.js";
import { useSignedInUser } from "../session/signed-in.js";
import { Loading, Page } from "./page.js";
import { ErrorPage } from "./states.js";

// A project's page, /organizations/:organizationId/projects/:projectId (projects stop 4; ADR 0015; the plan's section 4, "Screens"). What is
// offered is what the SERVER said this caller may do with THIS project (projectView: `canRename`, `canDelete`), never a role and never a
// comparison of ids here:
//
//   rename     only when `canRename`: an inline form like Settings, "Save name" DISABLED WITH ITS REASON while the name is unchanged (R18).
//              Without it the name is plain text: the rename is HIDDEN, never disabled, because for this caller on this row it never can
//              be (design principles section 6). A 409 project_name_taken is shown on the field in words.
//   delete     only when `canDelete`: a danger button, then an alert dialog that starts on Cancel (R25); on success back to the list, with a
//              toast that says what was deleted (the page that would show it is gone).
//   a 404      the rule of stop 6a (query-client.ts): the membership is asked once; if it is gone the page goes to the chooser, and if it
//              is still there only the project is missing (deleted by someone else, or never this organization's): this page says so in
//              words with the way back to the list. The API answers the same 404 for another organization's project (ADR 0011).
// The server decides each write again (403, 404, 409; packages/db/test/api-projects.test.ts).

export const PROJECT_NOT_FOUND = "This project is not available. It may have been deleted.";
const UNCHANGED = "Change the name to save it.";
const RENAMED = "The project is renamed.";
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

interface Problems {
  name?: string;
  form?: string;
}

function RenameForm({ organizationId, project }: { organizationId: string; project: ProjectView }) {
  const { client } = useSession();
  const user = useSignedInUser();
  const rename = useRenameProject(client, user.id, organizationId, project.id);
  const submission = useSubmission();
  const [name, setName] = useState(project.name);
  const [problems, setProblems] = useState<Problems>({});
  const [renamed, setRenamed] = useState(false);
  const unchanged = name.trim() === project.name;

  const onSubmit = submission.handle(async () => {
    setRenamed(false);
    const problem = projectNameProblem(name);
    setProblems(problem === undefined ? {} : { name: problem });
    if (problem !== undefined) return false;
    try {
      await rename.mutateAsync({ name: name.trim() });
    } catch (error) {
      if (error instanceof ApiError && error.kind === "project_name_taken")
        setProblems({ name: messageFor(error) });
      else if (error instanceof ApiError && error.kind === "bad_request")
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
          label="Project name"
          name="name"
          autoComplete="off"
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

function DeleteProject({
  organizationId,
  project,
  onDeleting,
}: {
  organizationId: string;
  project: ProjectView;
  onDeleting: (deleting: boolean) => void;
}) {
  const { client } = useSession();
  const user = useSignedInUser();
  const navigate = useNavigate();
  const toasts = useToasts();
  const remove = useDeleteProject(client, user.id, organizationId, project.id);
  const [problem, setProblem] = useState<string | null>(null);

  const onDelete = () => {
    setProblem(null);
    onDeleting(true);
    remove.mutate(undefined, {
      onSuccess: () => {
        toasts.add({ title: `The project ${project.name} is deleted.` });
        void navigate(organizationPage(organizationId));
      },
      onError: (error) => {
        onDeleting(false);
        setProblem(messageFor(error));
      },
    });
  };

  return (
    <div className="flex flex-col gap-4">
      {problem === null ? null : (
        <Alert tone="error" title="The project was not deleted">
          {problem}
        </Alert>
      )}
      <p className="text-body text-muted">
        Deleting removes the project for everyone in this organization. It cannot be undone.
      </p>
      <div>
        <AppDialog
          destructive
          triggerLabel="Delete this project"
          title="Delete this project?"
          closeLabel="Cancel"
          confirm={{ label: "Delete project", onConfirm: onDelete }}
        >
          {`${project.name} is removed for everyone in this organization. This cannot be undone.`}
        </AppDialog>
      </div>
    </div>
  );
}

export function ProjectPage() {
  const { client } = useSession();
  const user = useSignedInUser();
  const { organizationId } = useOrganization();
  const { projectId = "" } = useParams();
  // While a delete runs and after it succeeded, the project's query is not fetched again: the delete REMOVES it (queries/projects.ts), and
  // a refetch would only be the 404 of the project that was just deleted.
  const [deleting, setDeleting] = useState(false);
  const project = useQuery({
    ...projectQuery(client, user.id, organizationId, projectId),
    enabled: !deleting,
  });
  const back = <Link to={organizationPage(organizationId)}>All projects</Link>;

  if (project.isPending) return <Loading />;
  if (project.isError) {
    if (project.error instanceof ApiError && project.error.kind === "not_found") {
      return (
        <Page title="Project not found">
          <Alert tone="info">{PROJECT_NOT_FOUND}</Alert>
          <div>{back}</div>
        </Page>
      );
    }
    return <ErrorPage title="Project" error={project.error} retry={() => void project.refetch()} />;
  }

  const data = project.data;
  return (
    <Page title={data.name}>
      <div>{back}</div>
      <div className="flex flex-wrap items-center gap-2 text-small text-muted">
        <span>Created {dateFormat.format(new Date(data.createdAt))}</span>
        <span>Updated {dateFormat.format(new Date(data.updatedAt))}</span>
        {data.createdByYou ? <Badge tone="accent">Created by you</Badge> : null}
      </div>
      <Card title="Name">
        {data.canRename ? (
          <RenameForm organizationId={organizationId} project={data} />
        ) : (
          <p className="text-body wrap-anywhere">{data.name}</p>
        )}
      </Card>
      {data.canDelete ? (
        <Card title="Delete">
          <DeleteProject organizationId={organizationId} project={data} onDeleting={setDeleting} />
        </Card>
      ) : null}
    </Page>
  );
}
