# 2026-12-11 Security lane X1: per-app Supabase key

The workers service prefers its own named Supabase secret key (`SUPABASE_SECRET_KEY`, `sb_secret_`
only) over the shared legacy `SUPABASE_SERVICE_ROLE_KEY`. `src/installSupabaseSecretKey.ts` is the
first import of `src/index.ts`; `getSupabase()` resolves it directly. Test:
`src/lib/supabaseSecretKey.test.ts`.

Known: `HorseSocialEngine.sendSocialPush` sends the service key as a bearer to the World Hub
`/api/notifications/send`, which only accepts a user session or `x-admin-secret`, so those pushes
are already refused; `tournamentReminderWorker` sends it to `/api/internal/tournament-reminders`,
which checks the key against the database and therefore accepts this app's own key.
`src/lib/twilio.ts` (operational alert SMS) stays until a replacement provider exists.
