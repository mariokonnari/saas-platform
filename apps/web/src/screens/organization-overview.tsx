import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { ProjectView } from "../api/client.js";
import { ApiError, messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Badge } from "../components/badge.js";
import { FormDialog } from "../components/dialog.js";
import { EmptyState } from "../components/empty-state.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/table.js";
import { projectNameProblem } from "../forms/project-name.js";
import { useSubmission } from "../forms/use-submission.js";
import { projectPage } from "../navigation/paths.js";
import { can, useOrganization } from "../organizations/context.js";
import { projectsQuery, useCreateProject } from "../queries/projects.js";
import { useSession } from "../session/session.js";
import { useSignedInUser } from "../session/signed-in.js";
import { Loading, Page } from "./page.js";
import { ErrorPage } from "./states.js";

// An organization's first page, which is its projects list (projects stop 4; ADR 0015; the plan's section 4, "Screens"). The heading stays
// the organization's name (the page is the organization's overview); the list is below it.
//
//   the list        every project of the organization (project:read, every role; unpaged, D5), oldest first: the name (a link to its page),
//                   the created and updated dates, and "Created by you" where the server says so. The badge is what explains to a
//                   member why some rows offer a rename and others do not (the plan: "the badge explains").
//   empty           "No projects yet", in words that fit the caller: with project:create the button is offered; a viewer sees the same
//                   empty state with no button (hidden, never disabled: design principles section 6).
//   New project     only when the membership's permissions hold project:create (`can`, never a role); a dialog like Invite, with the name.
//                   A 409 project_name_taken is shown ON THE FIELD in words, inside the dialog, next to what the person typed.
// The server decides every time: a viewer's POST is a 403 (packages/db/test/api-projects.test.ts).

export const NO_PROJECTS_CREATE = "Create the first project of this organization.";
export const NO_PROJECTS_READ_ONLY = "When someone creates a project, it will be listed here.";
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium" });
const dateOf = (iso: string) => dateFormat.format(new Date(iso));

interface Problems {
  name?: string;
  form?: string;
}

function NewProjectDialog({
  organizationId,
  onCreated,
}: {
  organizationId: string;
  onCreated: (project: ProjectView) => void;
}) {
  const { client } = useSession();
  const user = useSignedInUser();
  const create = useCreateProject(client, user.id, organizationId);
  const submission = useSubmission();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [problems, setProblems] = useState<Problems>({});

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setName("");
      setProblems({});
    }
  };

  const onSubmit = submission.handle(async () => {
    const problem = projectNameProblem(name);
    setProblems(problem === undefined ? {} : { name: problem });
    if (problem !== undefined) return false;
    let created: ProjectView;
    try {
      created = await create.mutateAsync({ name: name.trim() });
    } catch (error) {
      if (error instanceof ApiError && error.kind === "project_name_taken")
        setProblems({ name: messageFor(error) });
      else if (error instanceof ApiError && error.kind === "bad_request")
        setProblems({ name: "Check the name and try again." });
      else setProblems({ form: messageFor(error) });
      return false;
    }
    setOpen(false);
    onCreated(created);
    return true;
  });

  return (
    <FormDialog
      triggerLabel="New project"
      title="New project"
      submitLabel="Create project"
      pending={submission.pending}
      isOpen={open}
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
      formRef={submission.formRef}
    >
      {problems.form === undefined ? null : (
        <Alert ref={submission.alertRef} tone="error" title="The project was not created">
          {problems.form}
        </Alert>
      )}
      <Input
        label="Project name"
        name="name"
        autoComplete="off"
        required
        value={name}
        onChange={(event) => setName(event.target.value)}
        {...(problems.name === undefined ? {} : { error: problems.name })}
      />
    </FormDialog>
  );
}

function ProjectsTable({
  organizationId,
  projects,
}: {
  organizationId: string;
  projects: readonly ProjectView[];
}) {
  return (
    <Table caption="Projects">
      <TableHead>
        <TableRow>
          <TableHeader scope="col">Name</TableHeader>
          <TableHeader scope="col">Created</TableHeader>
          <TableHeader scope="col">Updated</TableHeader>
        </TableRow>
      </TableHead>
      <TableBody>
        {projects.map((project) => (
          <TableRow key={project.id}>
            <TableHeader scope="row">
              <span className="flex flex-wrap items-center gap-2">
                <span className="wrap-anywhere">
                  <Link to={projectPage(organizationId, project.id)}>{project.name}</Link>
                </span>
                {project.createdByYou ? <Badge tone="accent">Created by you</Badge> : null}
              </span>
            </TableHeader>
            <TableCell>{dateOf(project.createdAt)}</TableCell>
            <TableCell>{dateOf(project.updatedAt)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function OrganizationOverviewPage() {
  const { client } = useSession();
  const user = useSignedInUser();
  const { organizationId, organization, membership } = useOrganization();
  const projects = useQuery(projectsQuery(client, user.id, organizationId));
  const mayCreate = can(membership, "project:create");
  const [created, setCreated] = useState<string | null>(null);
  const noticeRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (created !== null) noticeRef.current?.focus();
  }, [created]);
  const title = organization?.name ?? "Overview";

  if (projects.isPending) return <Loading />;
  if (projects.isError) {
    return <ErrorPage title={title} error={projects.error} retry={() => void projects.refetch()} />;
  }

  return (
    <Page title={title}>
      {created === null ? null : (
        <Alert ref={noticeRef} tone="success">
          {`The project ${created} is created.`}
        </Alert>
      )}
      {mayCreate ? (
        <div>
          <NewProjectDialog
            organizationId={organizationId}
            onCreated={(project) => setCreated(project.name)}
          />
        </div>
      ) : null}
      {projects.data.length === 0 ? (
        <EmptyState
          icon="plus"
          title="No projects yet"
          description={mayCreate ? NO_PROJECTS_CREATE : NO_PROJECTS_READ_ONLY}
        />
      ) : (
        <ProjectsTable organizationId={organizationId} projects={projects.data} />
      )}
    </Page>
  );
}
