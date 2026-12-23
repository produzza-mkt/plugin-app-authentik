CREATE TABLE "authentik_accounts" (
	"user_id" text PRIMARY KEY NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"missing_since" bigint,
	"held_at" bigint,
	"suspended_at" bigint
);
--> statement-breakpoint
ALTER TABLE "authentik_accounts" ADD CONSTRAINT "authentik_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
