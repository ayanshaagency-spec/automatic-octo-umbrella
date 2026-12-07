# Supabase integration for the existing Ayansha Health Care app

## Scope

Supabase is the managed PostgreSQL platform for this application. Keep the existing Node.js API, patient web panel, doctor panel, admin panel, and their current authentication/authorization logic. The API already uses the `pg` driver and reads `DATABASE_URL`; it does not need a second database layer or a frontend service-role key.

This integration does **not** create a new Supabase project, copy data, reset a database, or run migrations automatically.

## Existing connection points

- Backend database pool: `backend/src/db.js`
- Existing migration runner: `backend/scripts/migrate.js`
- Existing schema and SQL changes: `backend/db/schema.sql`, `backend/migrations/*.sql`, and `backend/db/migrations/*.sql`
- Backend health checks: `GET /health` and `GET /api/db/health`
- Backend environment template: `backend/.env.example`

The backend's `DATABASE_URL` is the only database connection setting needed for the current `pg` implementation. Do not add Supabase database passwords or secret keys to browser variables.

## Configure a Supabase staging connection

1. Open the **existing Ayansha Health Care Supabase project** and confirm its project name and reference.
2. In the dashboard, open **Connect** and copy the connection string for the backend's hosting network:
   - Use **Direct connection** for a persistent backend host with IPv6 connectivity.
   - Use **Session pooler** for a persistent backend host that only has IPv4 connectivity.
   - Do not use transaction pooler mode for this current long-lived `pg.Pool` backend.
3. Set the copied connection string as the backend host's secret `DATABASE_URL`. Keep the password encoded correctly if it contains reserved URL characters.
4. Keep the value out of Git, browser configuration, logs, screenshots, and chat. Never use a `NEXT_PUBLIC_*` or other public frontend variable for it.
5. Keep staging and production credentials separate. Do not point staging at a production database.

## Safe schema rollout

The existing migration runner applies the base schema and then both SQL migration folders in one transaction. It is **not** a reviewed Supabase migration history and must not be run against an existing database until every SQL file has been checked against that project's current schema and migration state.

Before any schema change:

1. Confirm the target is the correct staging project.
2. Inspect the existing tables, columns, constraints, extensions, and migration history.
3. Take/verify a recoverable backup or export.
4. Compare every checked-in SQL statement with the live schema and identify non-idempotent or conflicting statements.
5. Prepare a reviewed, additive migration plan. Do not use `DROP`, `TRUNCATE`, database reset, or destructive replacement.
6. Apply only after the target and plan are confirmed; then verify the affected schema and run the backend tests.

Do not apply the entire legacy migration runner blindly to a populated Supabase project.

## Auth, API, and RLS boundaries

- The current app has its own Node.js authentication and role checks. This change does not silently replace them with Supabase Auth.
- The backend connects with a server-side database credential. Keep it only in the backend host's secret store.
- Do not expose the Supabase `service_role` / secret key in patient, doctor, or admin browser code.
- Before exposing any table through Supabase Data API, enable RLS and create ownership/role-specific policies. RLS must be designed against the actual patient, doctor, and admin access model; a generic `authenticated` policy is not sufficient.
- Review views, functions, Storage buckets, and grants separately before enabling public access.
- Do not seed real patient data into staging; use fictional test records.

## Deployment and verification gates

1. Deploy the existing backend container from the existing recovery branch to the approved staging host.
2. Configure `DATABASE_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, exact `CORS_ALLOWED_ORIGINS`, and only the provider secrets actually configured for staging.
3. Verify `GET /health` and `GET /api/db/health`.
4. Verify Admin and Doctor login, role boundaries, appointment read/write, prescription and health-record access, and denial of cross-patient access using fictional data.
5. Keep OTP, payments, video, lab, AI, and WhatsApp marked as unavailable until each real provider integration is independently verified.
6. Do not announce production readiness until backups, restore, security review, and all release gates in `DEPLOYMENT.md` pass.

## Current blocker

The connected Supabase account did not list an Ayansha Health Care project during the initial read-only check. The project reference must be identified in the correct Supabase account before any project inspection, database migration, or deployment can occur. Do not substitute the Rider Delivery or URM project IDs.
