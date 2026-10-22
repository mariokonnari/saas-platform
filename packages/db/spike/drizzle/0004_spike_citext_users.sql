CREATE TABLE "spike_users_citext" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" "citext" NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "spike_users_citext_email_unique" UNIQUE("email")
);
