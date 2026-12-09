# Supabase staging audit — 2026-12-09

## Scope and safety
- Supabase project: AYANSHAH HEALTH CARE (`bccvdewdlcxjjnitmrbj`), region `ap-southeast-1`.
- This is a staging-only audit. No production project was accessed.
- No patient data was present in the inspected 13 public tables (all reported 0 rows).
- No destructive SQL, table drops, truncation, data resets, or index drops were performed.

## Verified database state
- 13 application tables exist: patients, doctors, appointments, prescriptions, prescription_items, health_records, lab_orders, payments, payment_webhook_events, hospitals, auth_otp_state, auth_otp_request_state, api_rate_limit_buckets.
- RLS is enabled on all 13 tables.
- Five missing foreign-key indexes were added in migration `add_missing_foreign_key_indexes_staging`.
- Existing `anon` and `authenticated` table grants were checked after migration `revoke_unneeded_api_role_table_privileges`; the query returned no table grants.
- No sequence grants for those roles were returned by the sequence-privilege check.
- Public schema USAGE remains granted to `anon` and `authenticated`; CREATE is not granted.
- The SQL API did not return public functions in the inspected function query.

## Outstanding privilege issue
- Public-schema default ACL entries still include table and sequence grants for `anon` and `authenticated` under the `supabase_admin` owner.
- An attempt to revoke default privileges for `supabase_admin` and `postgres` failed with permission denied. No default ACL change was made.
- This requires a privileged owner/admin action or a supported Supabase dashboard workflow. Do not claim future-object defaults are secured until verified.

## Duplicate-index source reconciliation
The live linter reports four duplicate index pairs. Source inspection shows they originate from two overlapping schema paths:
- `backend/migrations/003_phase3_prescriptions_health_records.sql` creates `idx_health_records_patient`; `backend/db/migrations/002_production_schema_alignment.sql` creates `health_records_patient_date_idx`.
- `backend/migrations/004_phase4_lab_orders.sql` creates `idx_lab_orders_patient`; `backend/db/migrations/002_production_schema_alignment.sql` creates `lab_orders_patient_date_idx`.
- `backend/migrations/005_phase5_payments.sql` creates `idx_payments_patient`; `backend/db/migrations/002_production_schema_alignment.sql` creates `payments_patient_created_idx`.
- `backend/migrations/006_phase5_payment_idempotency.sql` creates `idx_payments_patient_idempotency`; `backend/db/migrations/002_production_schema_alignment.sql` creates `payments_patient_idempotency_key_uq`.

These pairs have identical definitions in the live database. The idempotency pair is a UNIQUE partial index and is payment-safety-critical. No live indexes were dropped. Source-of-truth cleanup should be a separate reviewed code change after confirming which migration path remains canonical for each environment.

## RLS notes
- RLS is enabled but no policies exist on the 13 tables.
- This is consistent with a backend-only access model only while the app connects through its privileged server-side PostgreSQL credential and the Supabase Data API is not used to expose these tables.
- Do not add a broad `authenticated` policy. Before any direct Data API access, design patient/doctor/admin ownership policies and test cross-patient isolation.

## Deployment blocker
- Railway staging cannot be verified until a valid Supabase connection string is configured as the staging backend's secret `DATABASE_URL`.
- The database password cannot be read back from the connected tools. Reset it in the Supabase Dashboard, then enter the new connection string directly into Railway Variables; do not paste it into chat.
- Once configured, run staging-only `/health`, `/api/db/health`, and the read-only staging smoke checks. Do not claim live readiness before these pass.

## Next actions
1. Privileged review of Supabase default ACLs and revoke unintended future-object grants.
2. Reconcile duplicate index creation in source migrations without dropping live indexes until migration history and dependencies are reviewed.
3. Configure staging `DATABASE_URL` securely and verify Railway deployment.
4. Run backend tests and staging read-only smoke checks; then use fictional data for authenticated workflow tests.
