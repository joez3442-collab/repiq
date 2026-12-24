import Anthropic from "@anthropic-ai/sdk";
import { createClient } from "@supabase/supabase-js";
import { type AiReply, type AiRequest, createApp } from "./app.ts";
import { HAIKU, type Json, SONNET } from "./tasks.ts";

const env = (name: string) => Deno.env.get(name) ?? "";

/** Supabase supplies its own keys: a JSON object of named keys, or the older single key. */
function supabaseSecret() {
  try {
    const keys = Object.values(JSON.parse(env("SUPABASE_SECRET_KEYS")));
    if (keys.length) return String(keys[0]);
  } catch { /* older projects don't set it */ }
  return env("SUPABASE_SERVICE_ROLE_KEY");
}

const db = createClient(env("SUPABASE_URL"), supabaseSecret(), { auth: { persistSession: false, autoRefreshToken: false } });
const anthropic = new Anthropic({ apiKey: env("ANTHROPIC_API_KEY"), timeout: 120_000, maxRetries: 1 });

function must<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data;
}

/** Dollars per million tokens, which equals millionths of a dollar per token. */
const PRICES: Record<string, [number, number]> = { [HAIKU]: [0.1, 0.5], [SONNET]: [2, 10] };

async function ask(r: AiRequest): Promise<AiReply> {
  const params = {
    model: r.model,
    max_tokens: r.maxTokens,
    system: r.system,
    messages: r.messages as unknown as Anthropic.Beta.BetaMessageParam[],
    ...(r.tools ? { tools: r.tools as Anthropic.Beta.BetaTool[] } : {}),
    output_config: {
      effort: r.effort,
      ...(r.schema ? { format: { type: "json_schema" as const, schema: r.schema } } : {}),
    },
  };
  // Sonnet can hand a wrongly declined request to another model. Haiku has no such option.
  const m = r.model === SONNET
    ? await anthropic.beta.messages.create({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
    : await anthropic.beta.messages.create(params);
  // An unlisted model means a fallback answered, so count it at a higher price.
  const [input, output] = PRICES[m.model] ?? [5, 25];
  const u = m.usage;
  const inputTokens = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  return {
    stopReason: m.stop_reason,
    content: m.content as unknown as Json[],
    costMicros: Math.ceil(inputTokens * input + u.output_tokens * output),
  };
}

async function fetchProUntil(userId: string): Promise<Date | null> {
  const r = await fetch("https://api.revenuecat.com/v1/subscribers/" + encodeURIComponent(userId), {
    headers: { authorization: "Bearer " + env("REVENUECAT_SECRET_KEY") },
  });
  if (!r.ok) throw new Error("RevenueCat answered " + r.status);
  const e = (await r.json())?.subscriber?.entitlements?.pro;
  if (!e) return null;
  if (!e.expires_date) return new Date("2099-01-01T00:00:00Z"); // lifetime access
  const dates = [e.expires_date, e.grace_period_expires_date].filter(Boolean).map((x: string) => Date.parse(x));
  return new Date(Math.max(...dates));
}

Deno.serve(createApp({
  async userFromToken(token) {
    const { data } = await db.auth.getUser(token);
    return data.user?.id ?? null;
  },
  async proUntil(user) {
    const row = must(await db.from("subscriptions").select("pro_until").eq("user_id", user).maybeSingle());
    return row?.pro_until ? new Date(row.pro_until) : null;
  },
  async setProUntil(user, until) {
    const { error } = await db.from("subscriptions")
      .upsert({ user_id: user, pro_until: until?.toISOString() ?? null, updated_at: new Date().toISOString() });
    // 23503: the account was deleted, so there is nothing to update.
    if (error && error.code !== "23503") throw new Error(error.message);
  },
  async usage(user, periods) {
    return must(await db.from("ai_usage").select("period, bucket, used").eq("user_id", user).in("period", periods)) ?? [];
  },
  async begin(user, period, bucket, limit) {
    return must(await db.rpc("ai_begin", { p_user: user, p_period: period, p_bucket: bucket, p_limit: limit }));
  },
  async continueRequest(user, id, maxTurns) {
    return !!must(await db.rpc("ai_continue", { p_user: user, p_request: id, p_max_turns: maxTurns }));
  },
  async refund(id) {
    must(await db.rpc("ai_refund", { p_request: id }));
  },
  async spentToday() {
    const rows = must(await db.from("ai_spend").select("tier, micros").eq("day", new Date().toISOString().slice(0, 10))) ?? [];
    const of = (t: string) => Number(rows.find((r) => r.tier === t)?.micros ?? 0);
    return { free: of("free"), pro: of("pro") };
  },
  async addSpend(tier, micros) {
    must(await db.rpc("ai_add_spend", { p_tier: tier, p_micros: micros }));
  },
  async deleteUser(user) {
    const { error } = await db.auth.admin.deleteUser(user);
    if (error) throw new Error(error.message);
  },
  fetchProUntil,
  ask,
  webhookSecret: env("REVENUECAT_WEBHOOK_SECRET"),
  freeDailyCapMicros: Number(env("FREE_DAILY_CAP_USD") || 2) * 1e6,
  proDailyCapMicros: Number(env("PRO_DAILY_CAP_USD") || 20) * 1e6,
}));
