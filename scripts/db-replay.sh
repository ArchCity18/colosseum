#!/usr/bin/env bash
# Replay every migration from scratch on the local Supabase stack and
# run the Stage 2 security smoke tests against the result.
#
# Why: PL/pgSQL bodies are not validated at CREATE time, so a later
# migration dropping a table can silently break an earlier RPC
# (0023 vs delete_own_account). Only replay + actually calling the
# RPCs catches that class. The smoke file runs in one transaction
# and rolls back, so it leaves no test data behind.
#
# Requires: Supabase CLI + Docker (supabase start), psql client.
# This never touches production: it talks only to 127.0.0.1:54322.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v supabase >/dev/null || { echo "supabase CLI not found: https://supabase.com/docs/guides/cli" >&2; exit 1; }
command -v psql >/dev/null || { echo "psql client not found" >&2; exit 1; }

supabase start
supabase db reset
PGPASSWORD=postgres psql \
  -h 127.0.0.1 -p 54322 -U postgres -d postgres \
  -v ON_ERROR_STOP=1 \
  -f supabase/tests/stage2_security_smoke.sql \
  -f supabase/tests/stage4_sync_smoke.sql \
  -f supabase/tests/stage7_guide_smoke.sql \
  -f supabase/tests/idempotency_smoke.sql \
  -f supabase/tests/eddy_approval_smoke.sql \
  -f supabase/tests/stage_d_auth_smoke.sql
echo "db replay + stage2 + stage4 + stage7 + idempotency + eddy-approval + stage-d smoke: OK"
