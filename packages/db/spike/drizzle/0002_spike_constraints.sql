CREATE TABLE "spike_task_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"body" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "spike_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spike_tasks_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "spike_tasks_status_check" CHECK ("spike_tasks"."status" in ('open', 'done'))
);
--> statement-breakpoint
CREATE TABLE "spike_users_lower" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "spike_task_notes" ADD CONSTRAINT "spike_task_notes_organization_id_spike_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."spike_organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spike_task_notes" ADD CONSTRAINT "spike_task_notes_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "public"."spike_tasks"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spike_tasks" ADD CONSTRAINT "spike_tasks_organization_id_spike_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."spike_organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spike_tasks" ADD CONSTRAINT "spike_tasks_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."spike_projects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "spike_tasks_open_title_unique" ON "spike_tasks" USING btree ("organization_id","project_id","title") WHERE "spike_tasks"."status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "spike_users_lower_email_unique" ON "spike_users_lower" USING btree (lower("email"));--> statement-breakpoint
ALTER TABLE "spike_projects" ADD CONSTRAINT "spike_projects_organization_id_name_unique" UNIQUE("organization_id","name");