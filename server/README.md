# AI server

One Supabase function. It holds the AI key, checks subscriptions and enforces limits, which are in `supabase/functions/api/tasks.ts`.

Deploy from this folder with `supabase link`, `supabase db push`, then `supabase functions deploy api`. `supabase config push` turns on anonymous sign-ins. The app's `apiUrl` is `https://<project>.supabase.co/functions/v1/api`.

Secrets, set in Supabase and never in this repository:

| Name | What it is |
|---|---|
| `ANTHROPIC_API_KEY` | From the Claude Console |
| `REVENUECAT_SECRET_KEY` | RevenueCat secret API key (v1) |
| `REVENUECAT_WEBHOOK_SECRET` | Any long random text, also entered in RevenueCat |
| `FREE_DAILY_CAP_USD`, `PRO_DAILY_CAP_USD` | Optional daily AI spending limits (default 2 and 20) |

Also set a monthly spend limit in the Claude Console.
