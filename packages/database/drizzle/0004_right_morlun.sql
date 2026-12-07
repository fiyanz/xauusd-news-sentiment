CREATE TABLE IF NOT EXISTS "economic_release_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"release_id" text NOT NULL,
	"actual" double precision,
	"forecast" double precision,
	"previous" double precision,
	"source" text,
	"forecast_source" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "event_forecast_archive" (
	"dataset" text NOT NULL,
	"record_id" text NOT NULL,
	"source" text NOT NULL,
	"status" text NOT NULL,
	"event_code" text NOT NULL,
	"release_date" text NOT NULL,
	"release_timestamp_utc" timestamp with time zone,
	"model_name" text,
	"predicted_p50" double precision,
	"actual_value" double precision,
	"abs_error" double precision,
	"within_80_interval" boolean,
	"direction_hit" boolean,
	"record_json" jsonb NOT NULL,
	"forecast_saved_at" timestamp with time zone,
	"graded_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_forecast_archive_dataset_record_id_pk" PRIMARY KEY("dataset","record_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "event_forecast_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"pipeline_run_id" text,
	"event_code" text NOT NULL,
	"release_date" text NOT NULL,
	"release_timestamp_utc" timestamp with time zone NOT NULL,
	"inference_mode" text NOT NULL,
	"model_engine" text NOT NULL,
	"model_name" text,
	"predicted_p50" double precision,
	"fomc_predicted_action" text,
	"expected_xau_bias" text,
	"expected_median_pips" double precision,
	"volatility_regime" text,
	"is_pre_release_lock" boolean DEFAULT false NOT NULL,
	"payload_json" jsonb NOT NULL,
	"generated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "macro_daily_observations" (
	"obs_date" text NOT NULL,
	"series_code" text NOT NULL,
	"raw_close" double precision,
	"close" double precision,
	"delta_1d" double precision,
	"delta_5d" double precision,
	"lag_1d" double precision,
	"is_simulated" boolean DEFAULT false NOT NULL,
	"source" text NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "macro_daily_observations_obs_date_series_code_pk" PRIMARY KEY("obs_date","series_code")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "macro_monthly_indicators" (
	"series_id" text NOT NULL,
	"obs_month" text NOT NULL,
	"available_utc" timestamp with time zone NOT NULL,
	"value" double precision NOT NULL,
	"mom_pct" double precision,
	"yoy_pct" double precision,
	"delta_1m" double precision,
	"delta_3m" double precision,
	"source" text NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "macro_monthly_indicators_series_id_obs_month_pk" PRIMARY KEY("series_id","obs_month")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "model_evaluations" (
	"id" text PRIMARY KEY NOT NULL,
	"eval_type" text NOT NULL,
	"model_engine" text NOT NULL,
	"generated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"payload_json" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pipeline_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"run_type" text NOT NULL,
	"trigger_source" text NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"duration_ms" integer,
	"provenance_json" jsonb,
	"summary_json" jsonb,
	"error_message" text
);
--> statement-breakpoint
ALTER TABLE "economic_releases" ALTER COLUMN "actual" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "economic_releases" ALTER COLUMN "surprise_val" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "economic_releases" ALTER COLUMN "z_score" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "economic_releases" ADD COLUMN "event_name" text;--> statement-breakpoint
ALTER TABLE "economic_releases" ADD COLUMN "currency" text DEFAULT 'USD' NOT NULL;--> statement-breakpoint
ALTER TABLE "economic_releases" ADD COLUMN "impact" text DEFAULT 'HIGH' NOT NULL;--> statement-breakpoint
ALTER TABLE "economic_releases" ADD COLUMN "historical_std_dev" double precision;--> statement-breakpoint
ALTER TABLE "economic_releases" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "economic_releases" ADD COLUMN "forecast_source" text;--> statement-breakpoint
ALTER TABLE "economic_releases" ADD COLUMN "surprise_method" text;--> statement-breakpoint
ALTER TABLE "economic_releases" ADD COLUMN "is_simulated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "economic_releases" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "economic_release_revisions" ADD CONSTRAINT "economic_release_revisions_release_id_economic_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."economic_releases"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "event_forecast_runs" ADD CONSTRAINT "event_forecast_runs_pipeline_run_id_pipeline_runs_id_fk" FOREIGN KEY ("pipeline_run_id") REFERENCES "public"."pipeline_runs"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "release_revisions_release_obs_idx" ON "economic_release_revisions" USING btree ("release_id","observed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "event_archive_filter_idx" ON "event_forecast_archive" USING btree ("dataset","source","event_code","release_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "event_forecast_runs_event_rel_idx" ON "event_forecast_runs" USING btree ("event_code","release_date","generated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "event_forecast_runs_gen_idx" ON "event_forecast_runs" USING btree ("generated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "macro_daily_series_date_idx" ON "macro_daily_observations" USING btree ("series_code","obs_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "macro_monthly_available_idx" ON "macro_monthly_indicators" USING btree ("available_utc" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "model_evaluations_type_gen_idx" ON "model_evaluations" USING btree ("eval_type","generated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pipeline_runs_type_started_idx" ON "pipeline_runs" USING btree ("run_type","started_at" DESC NULLS LAST);