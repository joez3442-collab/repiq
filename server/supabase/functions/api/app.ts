import { BadInput, type Bucket, checkMessages, COACH_TOOLS, coachSystem, HAIKU, type Json, JSON_SYSTEM, LIMITS, TASKS } from "./tasks.ts";

export type AiRequest = {
  model: string;
  effort: "low" | "medium";
  maxTokens: number;
  system: string;
  messages: Json[];
  tools?: unknown[];
  schema?: Json;
};
export type AiReply = { stopReason: string | null; content: Json[]; costMicros: number };

/** Everything outside this file that the server talks to. Tests swap these out. */
export type Deps = {
  userFromToken(token: string): Promise<string | null>;
  proUntil(userId: string): Promise<Date | null>;
  setProUntil(userId: string, until: Date | null): Promise<void>;
  usage(userId: string, periods: string[]): Promise<{ period: string; bucket: string; used: number }[]>;
  begin(userId: string, period: string, bucket: Bucket, limit: number): Promise<string | null>;
  continueRequest(userId: string, requestId: string, maxTurns: number): Promise<boolean>;
  refund(requestId: string): Promise<void>;
  spentToday(): Promise<{ free: number; pro: number }>;
  addSpend(tier: "free" | "pro", micros: number): Promise<void>;
  deleteUser(userId: string): Promise<void>;
  /** Asks RevenueCat when the user's Pro access ends. Null means no access. */
  fetchProUntil(userId: string): Promise<Date | null>;
  ask(r: AiRequest): Promise<AiReply>;
  webhookSecret: string;
  freeDailyCapMicros: number;
  proDailyCapMicros: number;
};

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};
const MAX_TURNS = 8;
const MAX_BODY = 250_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });

const period = (pro: boolean, bucket: Bucket) => !pro && bucket === "builds" ? "free" : new Date().toISOString().slice(0, 7);

function sameSecret(a: string, b: string) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < y.length; i++) diff |= (x[i] ?? 0) ^ y[i];
  return diff === 0;
}

async function readJson(req: Request): Promise<Json> {
  const raw = await req.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, "too_large", "That is too much data for one request.");
  try {
    const v = JSON.parse(raw || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch { /* handled below */ }
  throw new HttpError(400, "bad_request", "The request could not be read.");
}

export function createApp(d: Deps) {
  const isPro = async (user: string) => {
    const until = await d.proUntil(user);
    return !!until && until.getTime() > Date.now();
  };

  async function requireUser(req: Request) {
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const user = token ? await d.userFromToken(token) : null;
    if (!user) throw new HttpError(401, "signed_out", "Your session ended. Try again.");
    return user;
  }

  async function status(user: string) {
    const pro = await isPro(user);
    const buckets = Object.keys(LIMITS) as Bucket[];
    const rows = await d.usage(user, [...new Set(buckets.map((b) => period(pro, b)))]);
    const left = Object.fromEntries(buckets.map((b) => {
      const used = rows.find((r) => r.bucket === b && r.period === period(pro, b))?.used ?? 0;
      return [b, Math.max(0, LIMITS[b][pro ? "pro" : "free"] - used)];
    }));
    return { pro, left };
  }

  async function sync(user: string) {
    await d.setProUntil(user, await d.fetchProUntil(user));
  }

  async function start(user: string, pro: boolean, bucket: Bucket) {
    const id = await d.begin(user, period(pro, bucket), bucket, LIMITS[bucket][pro ? "pro" : "free"]);
    if (id) return id;
    throw pro
      ? new HttpError(429, "limit", "You've used all of this month's AI for this feature. It resets on the 1st.")
      : new HttpError(402, "upgrade", "You've used your free AI for this feature.");
  }

  async function ai(user: string, body: Json) {
    const task = String(body.task ?? "");
    const spec = Object.hasOwn(TASKS, task) ? TASKS[task] : null;
    if (!spec && task !== "coach") throw new HttpError(400, "bad_request", "Unknown AI feature.");
    const input = (body.input ?? {}) as Json;

    // Read the input before counting a use, so a bad request costs nothing.
    let request: AiRequest;
    let continuing = false;
    if (spec) {
      request = {
        model: spec.model, effort: spec.effort, maxTokens: spec.maxTokens, schema: spec.schema,
        system: JSON_SYSTEM, messages: [{ role: "user", content: spec.prompt(input) }],
      };
    } else {
      const c = checkMessages(input.messages);
      continuing = c.continuing;
      request = {
        model: HAIKU, effort: "medium", maxTokens: 8_000, tools: COACH_TOOLS,
        system: coachSystem(input.today, input.units), messages: c.messages,
      };
    }

    const pro = await isPro(user);
    const tier = pro ? "pro" : "free";
    const spent = await d.spentToday();
    if (spent[tier] >= (pro ? d.proDailyCapMicros : d.freeDailyCapMicros)) {
      throw new HttpError(503, "busy", "AI is very busy right now. Try again later.");
    }

    let id: string;
    if (continuing) {
      id = String(body.requestId ?? "");
      if (!UUID.test(id) || !(await d.continueRequest(user, id, MAX_TURNS))) {
        throw new HttpError(409, "expired", "That reply timed out. Send your message again.");
      }
    } else id = await start(user, pro, spec ? spec.bucket : "coach");

    try {
      const r = await d.ask(request);
      await d.addSpend(tier, r.costMicros);
      if (r.stopReason === "refusal") throw new HttpError(422, "declined", "The AI can't help with that request. Try rewording it.");
      if (spec) {
        if (r.stopReason !== "end_turn") throw new HttpError(502, "ai_failed", "The AI could not finish that. Try again.");
        const out = r.content.filter((b) => b.type === "text").map((b) => b.text).join("");
        try {
          return { result: JSON.parse(out) };
        } catch {
          throw new HttpError(502, "ai_failed", "The AI could not finish that. Try again.");
        }
      }
      if (r.stopReason !== "end_turn" && r.stopReason !== "tool_use") {
        throw new HttpError(502, "ai_failed", "The AI could not finish that. Try again.");
      }
      return { requestId: id, stopReason: r.stopReason, content: r.content };
    } catch (e) {
      await d.refund(id);
      if (e instanceof HttpError) throw e;
      console.error("AI call failed", e);
      throw new HttpError(503, "busy", "AI is busy right now. Try again in a minute.");
    }
  }

  async function webhook(req: Request) {
    if (!d.webhookSecret || !sameSecret(req.headers.get("authorization") ?? "", d.webhookSecret)) {
      throw new HttpError(401, "unauthorized", "Unauthorized");
    }
    const event = ((await readJson(req)).event ?? {}) as Json;
    const many = (v: unknown) => Array.isArray(v) ? v : [];
    const ids = new Set(
      [event.app_user_id, event.original_app_user_id, ...many(event.aliases), ...many(event.transferred_from), ...many(event.transferred_to)]
        .map(String).filter((x) => UUID.test(x)),
    );
    // The event only says something changed. RevenueCat's own record is the truth,
    // so late or repeated events can't leave the wrong status behind.
    for (const id of ids) await sync(id);
    return { ok: true };
  }

  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const route = req.method + " /" + (new URL(req.url).pathname.split("/").filter(Boolean).pop() ?? "");
    try {
      if (route === "POST /revenuecat") return reply(await webhook(req));
      const user = await requireUser(req);
      switch (route) {
        case "GET /status":
          return reply(await status(user));
        case "POST /sync":
          await sync(user);
          return reply(await status(user));
        case "POST /ai":
          return reply(await ai(user, await readJson(req)));
        case "POST /delete-account":
          await d.deleteUser(user);
          return reply({ ok: true });
      }
      throw new HttpError(404, "not_found", "Not found");
    } catch (e) {
      if (e instanceof HttpError) return reply({ error: { code: e.code, message: e.message } }, e.status);
      if (e instanceof BadInput) return reply({ error: { code: "bad_request", message: e.message } }, 400);
      console.error(e);
      return reply({ error: { code: "server", message: "Something went wrong. Try again." } }, 500);
    }
  };
}
