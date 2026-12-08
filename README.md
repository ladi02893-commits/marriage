# TRUEPAIR Matrimonial Platform

Private matrimonial and matchmaking platform built with Next.js and Neon (Lakebase Postgres, Object Storage, Functions, AI Gateway, Auth, and Realtime).

## Local setup

1. Install dependencies with `npm install`.
2. Provision and pull Neon environment variables into `.env.local` with `neon deploy` (or `neon env pull`).
3. Ensure `JWT_SECRET` (32+ random characters) and `NEXT_PUBLIC_APP_URL` are set in `.env.local`.
4. Apply migrations (and optionally restore a backup) via direct unpooled connection: `node scripts/setup-neon-db.mjs`.
5. Run `npm run dev` and open `http://localhost:3000`.

## Required checks

- `npm run lint` checks code quality.
- `npm run typecheck` checks TypeScript.
- `npm test` runs the automated security checks.
- `npm run build` creates the production build.

## Architecture & Security

- **Lakebase Postgres (`DATABASE_URL` / `DATABASE_URL_UNPOOLED`)**: Server-only parameterized queries via `pg` Pool + `@vercel/functions` `attachDatabasePool`. Migrations use `DATABASE_URL_UNPOOLED`.
- **Neon Object Storage (`AWS_*`)**: Branch-scoped private S3 buckets (`profile-photos`, `payment-evidence`, `verification-documents`, `uploads`) via `@aws-sdk/client-s3` (`forcePathStyle: true`), served through short-lived HMAC-signed links (`/api/storage/file`).
- **Neon Functions (`hello.ts`)**: Branch-scoped serverless function invoked via `NEON_BRANCH_ID` + `NEON_FUNCTION_HOST_SUFFIX`.
- **Neon AI Gateway (`NEON_AI_GATEWAY_*`)**: OpenAI-compatible `/v1` client helper for branch-scoped LLM calls and model catalog discovery.
- **Neon Auth (`NEON_AUTH_*`)**: JWKS verification helpers wired alongside the app's existing bcrypt + signed HTTP-only JWT authentication.
- **Neon Realtime (`NEON_REALTIME_*`)**: Server-sealed live SQL notifications endpoint (`/api/realtime/notifications`) using `@neon/realtime`.
