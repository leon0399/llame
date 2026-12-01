-- Manual security step: preserve forced RLS after altering the execution-path serving table.
-- Drizzle emits ENABLE but not FORCE; regeneration must restore this statement at the end.
ALTER TABLE "execution_path_uses" ADD COLUMN "chat_id" uuid;--> statement-breakpoint
ALTER TABLE "execution_path_uses" ALTER COLUMN "run_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "execution_path_uses_chat_idx" ON "execution_path_uses" ("chat_id");--> statement-breakpoint
ALTER TABLE "execution_path_uses" ADD CONSTRAINT "execution_path_uses_chat_owner_fk" FOREIGN KEY ("chat_id","owner_user_id") REFERENCES "chats"("id","owner_user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "execution_path_uses" DROP CONSTRAINT "execution_path_uses_kind_check", ADD CONSTRAINT "execution_path_uses_kind_check" CHECK ("kind" IN ('run_root', 'native_attempt', 'background_job', 'chat_creation'));--> statement-breakpoint
ALTER TABLE "execution_path_uses" DROP CONSTRAINT "execution_path_uses_source_check", ADD CONSTRAINT "execution_path_uses_source_check" CHECK (("kind" = 'run_root' AND "run_id" IS NOT NULL AND "chat_id" IS NULL AND "tool_call_id" IS NULL AND "job_id" IS NULL) OR ("kind" = 'native_attempt' AND "run_id" IS NOT NULL AND "chat_id" IS NULL AND "tool_call_id" IS NOT NULL AND "job_id" IS NULL) OR ("kind" = 'background_job' AND "run_id" IS NOT NULL AND "chat_id" IS NULL AND "tool_call_id" IS NOT NULL AND "job_id" IS NOT NULL) OR ("kind" = 'chat_creation' AND "run_id" IS NULL AND "chat_id" IS NOT NULL AND "tool_call_id" IS NULL AND "job_id" IS NULL));--> statement-breakpoint
ALTER TABLE "execution_path_uses" FORCE ROW LEVEL SECURITY;
