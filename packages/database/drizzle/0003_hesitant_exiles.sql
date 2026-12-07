CREATE TABLE IF NOT EXISTS "agent_decisions" (
	"id" text PRIMARY KEY NOT NULL,
	"trigger_source" text NOT NULL,
	"bias" text NOT NULL,
	"entry_price" double precision,
	"stop_loss" double precision,
	"take_profit" double precision,
	"risk_reward" double precision,
	"expected_value_r" double precision,
	"confidence_pct" double precision,
	"ev_payload_json" text NOT NULL,
	"llm_narrative" text,
	"created_at" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_memories" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"content" text NOT NULL,
	"importance" integer DEFAULT 3 NOT NULL,
	"source" text DEFAULT 'agent' NOT NULL,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"tool_calls_json" text,
	"decision_id" text,
	"created_at" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "trade_executions" (
	"id" text PRIMARY KEY NOT NULL,
	"decision_id" text,
	"session_id" text,
	"deriv_account_id" text,
	"is_virtual" boolean DEFAULT true NOT NULL,
	"contract_type" text NOT NULL,
	"symbol" text DEFAULT 'frxXAUUSD' NOT NULL,
	"stake_usd" double precision NOT NULL,
	"multiplier" integer DEFAULT 100 NOT NULL,
	"stop_loss_usd" double precision,
	"take_profit_usd" double precision,
	"proposal_id" text,
	"deriv_contract_id" text,
	"entry_spot" double precision,
	"exit_spot" double precision,
	"pnl_usd" double precision,
	"expected_value_r" double precision,
	"status" text DEFAULT 'pending_approval' NOT NULL,
	"reason" text,
	"guardrail_json" text,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_session_id_agent_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "trade_executions" ADD CONSTRAINT "trade_executions_decision_id_agent_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."agent_decisions"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_decisions_created_idx" ON "agent_decisions" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memories_scope_idx" ON "agent_memories" USING btree ("scope","importance");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_messages_session_idx" ON "agent_messages" USING btree ("session_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trade_executions_status_idx" ON "trade_executions" USING btree ("status","created_at");