CREATE TABLE "repository_access" (
	"user_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repository_access_user_id_repository_id_pk" PRIMARY KEY("user_id","repository_id")
);
--> statement-breakpoint
ALTER TABLE "repository_access" ADD CONSTRAINT "repository_access_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository_access" ADD CONSTRAINT "repository_access_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Existing connections: carry the connecting user over so nobody has to
-- reconnect, but as unconfirmed rows (confirmed_at NULL). Nothing is served
-- from them until GitHub confirms that person's access to that repository.
INSERT INTO "repository_access" ("user_id", "repository_id")
SELECT "github_installations"."connected_by_user_id", "repositories"."id"
FROM "repositories"
INNER JOIN "github_installations" ON "repositories"."installation_id" = "github_installations"."id";
