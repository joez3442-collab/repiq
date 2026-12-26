// Drives the built app in a browser against a stand-in for the AI server.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";
import { chromium } from "playwright-core";

const dir = new URL("../www-test/", import.meta.url).pathname;
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".png": "image/png" };
const calls = [];
let quick = 5, signups = 0, tokenOk = true;
const split = {
  name: "AI Upper Lower", summary: "Fits four days.", deloadSets: 2, changes: [],
  days: [{ name: "Upper", exercises: [{ name: "Pec Deck", muscle: "Chest", sets: 3, reps: "10–12", restSec: 90 }] }],
  weekPlan: [{ rir: "2 RIR", deload: false }, { rir: "Deload", deload: true }],
};
function answer(b) {
  if (b.task === "generate_split") return [200, { result: split }];
  if (b.task === "estimate_food") {
    return quick-- > 0 ? [200, { result: { items: [{ name: "2 eggs", cal: 140, p: 12, c: 1, f: 10 }] } }]
      : [402, { error: { code: "upgrade", message: "You've used your free AI for this feature." } }];
  }
  if (b.task === "coach") {
    const last = b.input.messages.at(-1).content;
    if (typeof last === "string") {
      return [200, { requestId: "r1", stopReason: "tool_use", content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "tool_use", id: "a", name: "set_nutrition", input: { calories: 600 } },
        { type: "tool_use", id: "b", name: "log_bodyweight", input: { weight: 180 } },
      ] }];
    }
    return [200, { requestId: "r1", stopReason: "end_turn", content: [{ type: "text", text: "Logged <b>180</b>." }] }];
  }
  return [400, { error: { code: "bad_request", message: "?" } }];
}
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (path.startsWith("/auth/") || path.startsWith("/api/")) {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ path, body });
    if (path.startsWith("/auth/")) {
      if (path.endsWith("signup")) signups++;
      tokenOk = true;
      return send(200, { access_token: "t", refresh_token: "r", expires_in: 3600, user: { id: "u1" } });
    }
    if (!tokenOk) return send(401, { error: { code: "signed_out", message: "x" } });
    if (path === "/api/status") return send(200, { pro: false, left: { coach: 4, builds: 1, quick } });
    if (path === "/api/ai") return send(...answer(body));
    return send(200, { ok: true });
  }
  const file = dir + (path === "/" ? "index.html" : path.slice(1));
  if (!existsSync(file)) return send(404, {});
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
  res.end(await readFile(file));
}).listen(4173);

const local = "/opt/pw-browsers/chromium";
const browser = await chromium.launch(existsSync(local) ? { executablePath: local } : { channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const outside = [];
page.on("request", (r) => { if (!r.url().startsWith("http://localhost:4173")) outside.push(r.url()); });
const shot = (name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
const see = (text) => page.getByText(text).first().waitFor({ timeout: 5000 });
const act = (a, extra = "") => page.click(`[data-act="${a}"]${extra}`);
const state = () => page.evaluate(() => JSON.parse(localStorage.getItem("gym.v1")));
const step = async (name, run) => { await run(); console.log("ok - " + name); };

try {
  await page.goto("http://localhost:4173/");
  await step("first run asks for a goal, a split and the 18+ confirmation", async () => {
    await see("Welcome to");
    await shot("1-setup");
    assert.equal(await page.isVisible("nav.tabs"), false);
    await act("setup", '[data-v="ppl"]');
    await act("setupdone");
    await see("Please tick the box");
    await page.check("#adult");
    await act("setup", '[data-v="bulk"]');
    assert.equal(await page.isChecked("#adult"), true);
    await act("setupdone");
    await see("Barbell Bench Press");
    await shot("2-train");
    const s = await state();
    assert.deepEqual([s.profile.goal, s.program.days.map((d) => d.name)], ["bulk", ["Push", "Pull", "Legs"]]);
  });
  await step("logging a set saves it and starts the rest timer", async () => {
    await page.fill("#set-0-0 [data-bind=w]", "185");
    await page.fill("#set-0-0 [data-bind=r]", "8");
    await act("done", '[data-e="0"][data-s="1"]');
    await see("Rest");
    await page.reload();
    assert.equal(await page.inputValue("#set-0-0 [data-bind=w]"), "185");
  });
  await step("nothing is sent before the user allows AI", async () => {
    assert.equal(calls.length, 0);
    await page.click('[data-tab="food"]');
    await page.fill("#aifood", "2 eggs");
    await act("aifood");
    await see("Use AI features?");
    await shot("3-consent");
    await act("consentno");
    await see("AI stays off until you allow it.");
    assert.equal(calls.length, 0);
  });
  await step("food logging works after consent", async () => {
    await page.fill("#aifood", "2 eggs");
    await act("aifood");
    await act("consentyes");
    await see("Added 1 item");
    assert.deepEqual(calls.find((c) => c.path === "/api/ai").body, { task: "estimate_food", input: { text: "2 eggs" } });
  });
  await step("an expired session renews without a new account", async () => {
    tokenOk = false;
    await page.fill("#aifood", "2 eggs");
    await act("aifood");
    await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem("gym.v1")).food)[0].items.length === 2);
    assert.equal(signups, 1);
  });
  await step("running out of free uses shows the reason", async () => {
    quick = 0;
    await page.fill("#aifood", "2 eggs");
    await act("aifood");
    await see("You've used your free AI");
  });
  await step("the coach uses tools, and can't set unsafe calories", async () => {
    await page.click('[data-tab="coach"]');
    await see("4 free messages left");
    await page.fill("#chatin", "I weigh 180, set 600 calories");
    await act("send");
    await see("Logged <b>180</b>.");
    await see("Coach updated: log bodyweight");
    await shot("4-coach");
    const sent = calls.filter((c) => c.path === "/api/ai").at(-1).body;
    assert.equal(sent.requestId, "r1");
    assert.equal(sent.input.messages.at(-2).content[0].type, "thinking");
    const [blocked, saved] = sent.input.messages.at(-1).content;
    assert.deepEqual([blocked.is_error, saved.is_error], [true, false]);
    const s = await state();
    assert.equal(s.profile.override, null);
    assert.equal(Math.round(s.bw.entries.at(-1).kg * 2.20462), 180);
  });
  await step("an AI split can be reviewed, used and undone", async () => {
    await page.click('[data-tab="program"]');
    await act("aigen");
    await act("dogen");
    await see("Fits four days.");
    await act("applyprop");
    await see("New split saved");
    assert.equal((await state()).program.name, "AI Upper Lower");
    await act("undo");
    assert.equal((await state()).program.name, "Push / Pull / Legs");
  });
  await step("the Pro screen shows store prices and turns Pro on", async () => {
    await page.evaluate(() => {
      const trial = { free: true, price: "$0.00", periods: 1, unit: "week" };
      Object.assign(window.native.pro, {
        canBuy: true,
        plans: async () => [
          { id: "y", yearly: true, price: "$59.99", monthlyPrice: "$4.99", intro: trial },
          { id: "m", yearly: false, price: "$9.99", intro: null },
        ],
        buy: async (p) => { window.bought = p.id; return { pro: true, left: { coach: 150, builds: 10, quick: 150 } }; },
      });
    });
    await act("settings");
    await act("paywall");
    await see("7 days free, then $59.99 a year");
    await see("Start free trial");
    await shot("6-pro");
    await act("plan", '[data-v="m"]');
    await see("$9.99 a month. Renews automatically");
    await act("buy");
    await see("Pro is on. Enjoy!");
    assert.equal(await page.evaluate(() => window.bought), "m");
  });
  await step("deleting the account clears the phone and the server", async () => {
    await act("settings");
    await shot("5-settings");
    await act("deleteask");
    await see("Your subscription keeps billing");
    await act("deletego");
    await see("Welcome to");
    assert.ok(calls.some((c) => c.path === "/api/delete-account"));
    assert.equal(await page.evaluate(() => localStorage.getItem("gym.v1")), null);
  });
  await step("no errors, and no requests to other sites", async () => {
    assert.deepEqual([errors, outside], [[], []]);
  });
} finally {
  await browser.close();
  server.close();
}
