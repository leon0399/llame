-- Hand-add FORCE ROW LEVEL SECURITY for the installation Credential table. Drizzle emits only ENABLE and cannot emit FORCE. After regeneration, restore this ALTER TABLE statement to keep the table owner subject to RLS.
CREATE TABLE "stored_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"owner_user_id" text,
	"name" text,
	"service" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"key_id" text NOT NULL,
	"payload_format" smallint NOT NULL,
	"payload" bytea NOT NULL,
	"expires_at" timestamp with time zone,
	"account_label" text,
	"refresh_owner" text,
	"refresh_lease_until" timestamp with time zone,
	"exchange_version" bigint,
	"exchange_started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stored_credentials_service_check" CHECK ("service" in ('static', 'openai-codex')),
	CONSTRAINT "stored_credentials_kind_check" CHECK ("kind" in ('api_key', 'oauth')),
	CONSTRAINT "stored_credentials_status_check" CHECK ("status" in ('active', 'needs_login')),
	CONSTRAINT "stored_credentials_name_check" CHECK ("service" not in ('static', 'openai-codex') or "name" is not null)
);
--> statement-breakpoint
ALTER TABLE "stored_credentials" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "stored_credentials_installation_name_unique" ON "stored_credentials" ("name") WHERE "owner_user_id" is null and "name" is not null;--> statement-breakpoint
ALTER TABLE "stored_credentials" ADD CONSTRAINT "stored_credentials_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "stored_credentials_system" ON "stored_credentials" AS PERMISSIVE FOR ALL TO public USING ("stored_credentials"."owner_user_id" is null and current_setting('app.credential_system', true) = '1') WITH CHECK ("stored_credentials"."owner_user_id" is null and current_setting('app.credential_system', true) = '1');
--> statement-breakpoint
ALTER TABLE "stored_credentials" FORCE ROW LEVEL SECURITY;