-- Manual security step: force owner policies on both protection tables, including
-- the serving table owner. Drizzle emits ENABLE but not FORCE ROW LEVEL SECURITY;
-- regeneration must restore the two FORCE statements at the end of this file.
CREATE TABLE "checkout_removal_operations" (
	"id" uuid PRIMARY KEY,
	"owner_user_id" text NOT NULL,
	"checkout_id" uuid,
	"machine_name" text NOT NULL,
	"machine_instance_id" uuid NOT NULL,
	"canonical_path" text NOT NULL,
	"force" boolean NOT NULL,
	"daemon_epoch" uuid,
	"evidence_id" uuid,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"attested_by" text,
	"attested_at" timestamp with time zone,
	CONSTRAINT "checkout_removal_operations_state_check" CHECK ("state" IN ('pending', 'sealed', 'unknown', 'incomplete', 'succeeded', 'failed')),
	CONSTRAINT "checkout_removal_operations_path_check" CHECK (left("canonical_path", 1) = '/'),
	CONSTRAINT "checkout_removal_operations_checkout_check" CHECK ("checkout_id" IS NOT NULL OR "state" IN ('succeeded', 'failed')),
	CONSTRAINT "checkout_removal_operations_evidence_check" CHECK (("daemon_epoch" IS NULL) = ("evidence_id" IS NULL)),
	CONSTRAINT "checkout_removal_operations_sealed_check" CHECK ("state" <> 'sealed' OR "evidence_id" IS NOT NULL),
	CONSTRAINT "checkout_removal_operations_completed_check" CHECK (("state" IN ('succeeded', 'failed')) = ("completed_at" IS NOT NULL)),
	CONSTRAINT "checkout_removal_operations_attestation_check" CHECK (("attested_by" IS NULL) = ("attested_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "checkout_removal_operations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "execution_path_uses" (
	"id" uuid PRIMARY KEY,
	"owner_user_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"job_id" uuid,
	"tool_call_id" text,
	"kind" text NOT NULL,
	"machine_name" text NOT NULL,
	"machine_instance_id" uuid NOT NULL,
	"canonical_path" text NOT NULL,
	"daemon_epoch" uuid,
	"evidence_id" uuid,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"attested_by" text,
	"attested_at" timestamp with time zone,
	CONSTRAINT "execution_path_uses_kind_check" CHECK ("kind" IN ('run_root', 'native_attempt', 'background_job')),
	CONSTRAINT "execution_path_uses_state_check" CHECK ("state" IN ('pending', 'admitted', 'unknown', 'settled')),
	CONSTRAINT "execution_path_uses_path_check" CHECK (left("canonical_path", 1) = '/'),
	CONSTRAINT "execution_path_uses_evidence_check" CHECK (("daemon_epoch" IS NULL) = ("evidence_id" IS NULL)),
	CONSTRAINT "execution_path_uses_admitted_check" CHECK ("state" <> 'admitted' OR "evidence_id" IS NOT NULL),
	CONSTRAINT "execution_path_uses_settled_check" CHECK (("state" = 'settled') = ("settled_at" IS NOT NULL)),
	CONSTRAINT "execution_path_uses_source_check" CHECK (("kind" = 'run_root' AND "tool_call_id" IS NULL AND "job_id" IS NULL) OR ("kind" = 'native_attempt' AND "tool_call_id" IS NOT NULL AND "job_id" IS NULL) OR ("kind" = 'background_job' AND "tool_call_id" IS NOT NULL AND "job_id" IS NOT NULL)),
	CONSTRAINT "execution_path_uses_attestation_check" CHECK (("attested_by" IS NULL) = ("attested_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "execution_path_uses" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "checkout_removal_operations_machine_active_idx" ON "checkout_removal_operations" ("machine_instance_id") WHERE "state" NOT IN ('succeeded', 'failed');--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_removal_operations_active_checkout_idx" ON "checkout_removal_operations" ("checkout_id") WHERE "state" NOT IN ('succeeded', 'failed');--> statement-breakpoint
CREATE INDEX "execution_path_uses_machine_active_idx" ON "execution_path_uses" ("machine_instance_id") WHERE "state" <> 'settled';--> statement-breakpoint
CREATE INDEX "execution_path_uses_run_idx" ON "execution_path_uses" ("run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "execution_path_uses_active_run_root_idx" ON "execution_path_uses" ("run_id","machine_instance_id","canonical_path") WHERE "kind" = 'run_root' AND "state" <> 'settled';--> statement-breakpoint
ALTER TABLE "checkout_removal_operations" ADD CONSTRAINT "checkout_removal_operations_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "checkout_removal_operations" ADD CONSTRAINT "checkout_removal_operations_checkout_owner_fk" FOREIGN KEY ("owner_user_id","checkout_id") REFERENCES "checkouts"("owner_user_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "execution_path_uses" ADD CONSTRAINT "execution_path_uses_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "execution_path_uses" ADD CONSTRAINT "execution_path_uses_run_owner_fk" FOREIGN KEY ("run_id","owner_user_id") REFERENCES "runs"("id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "execution_path_uses" ADD CONSTRAINT "execution_path_uses_job_owner_fk" FOREIGN KEY ("job_id","owner_user_id") REFERENCES "chat_jobs"("id","owner_user_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "checkout_removal_operations_owner" ON "checkout_removal_operations" AS PERMISSIVE FOR ALL TO public USING (owner_user_id = current_setting('app.current_user_id', true));--> statement-breakpoint
CREATE POLICY "execution_path_uses_owner" ON "execution_path_uses" AS PERMISSIVE FOR ALL TO public USING (owner_user_id = current_setting('app.current_user_id', true));--> statement-breakpoint
ALTER TABLE "checkout_removal_operations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "execution_path_uses" FORCE ROW LEVEL SECURITY;
