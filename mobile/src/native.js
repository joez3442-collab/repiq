// Everything that talks to the iPhone, the AI server or the App Store.
// The page (index.html) uses it through window.native.
import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { Haptics, ImpactStyle, NotificationType } from "@capacitor/haptics";
import { LocalNotifications } from "@capacitor/local-notifications";
import { Preferences } from "@capacitor/preferences";
import { Purchases } from "@revenuecat/purchases-capacitor";
import config from "app-config";

const isApp = Capacitor.isNativePlatform();
const quiet = (p) => Promise.resolve(p).catch(() => {});

/* ---------- account and AI server ---------- */
class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const OFFLINE = "Could not reach the server. Check your internet connection.";
const aiReady = !!(config.apiUrl && config.supabaseUrl && config.supabasePublishableKey);
let session; // undefined until read from storage

async function saveSession(s) {
  session = s;
  if (s) await Preferences.set({ key: "session", value: JSON.stringify(s) });
  else await Preferences.remove({ key: "session" });
}

async function authCall(path, body) {
  let r;
  try {
    r = await fetch(config.supabaseUrl + "/auth/v1/" + path, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: config.supabasePublishableKey },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError("offline", OFFLINE);
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    const e = new ApiError("signed_out", "Could not connect your account. Try again.");
    e.status = r.status;
    throw e;
  }
  await saveSession({ token: j.access_token, refresh: j.refresh_token, user: j.user.id, expires: Date.now() + j.expires_in * 1000 });
  return session;
}

let signingIn = null;
function getSession() {
  return signingIn ??= (async () => {
    if (session === undefined) {
      const { value } = await Preferences.get({ key: "session" });
      session = value ? JSON.parse(value) : null;
    }
    if (session && session.expires > Date.now() + 60_000) return session;
    if (session) {
      try {
        return await authCall("token?grant_type=refresh_token", { refresh_token: session.refresh });
      } catch (e) {
        // Start a new account only when the server says this one is gone. A bad
        // connection must not cost someone their account.
        if (![400, 401, 403].includes(e.status)) throw e;
      }
    }
    return await authCall("signup", { data: {} });
  })().finally(() => { signingIn = null; });
}

async function api(method, path, body, retried = false) {
  if (!aiReady) throw new ApiError("off", "AI isn't switched on in this version yet.");
  const s = await getSession();
  let r;
  try {
    r = await fetch(config.apiUrl + "/" + path, {
      method,
      headers: { authorization: "Bearer " + s.token, apikey: config.supabasePublishableKey, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new ApiError("offline", OFFLINE);
  }
  if (r.status === 401 && !retried) {
    session.expires = 0;
    return api(method, path, body, true);
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(j.error?.code ?? "server", j.error?.message ?? "Something went wrong. Try again.");
  return j;
}

const ai = {
  ready: aiReady,
  task: async (task, input) => (await api("POST", "ai", { task, input })).result,
  /** One coach reply. `run(name, input)` carries out a tool call on the phone. */
  async coach(history, { today, units, run }) {
    const messages = [...history];
    let requestId;
    for (;;) {
      const r = await api("POST", "ai", { task: "coach", requestId, input: { messages, today, units } });
      requestId = r.requestId;
      if (r.stopReason !== "tool_use") {
        return r.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
      }
      messages.push({ role: "assistant", content: r.content });
      const results = [];
      for (const b of r.content.filter((x) => x.type === "tool_use")) {
        let out, failed = false;
        try {
          out = await run(b.name, b.input ?? {});
        } catch (e) {
          out = { error: String(e?.message ?? e) };
          failed = true;
        }
        results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(out ?? { ok: true }), is_error: failed });
      }
      messages.push({ role: "user", content: results });
    }
  },
};

/* ---------- subscriptions ---------- */
const canBuy = isApp && !!config.revenueCatAppleKey && aiReady;
let store = null;
function openStore() {
  return store ??= (async () => {
    const { user } = await getSession();
    await Purchases.configure({ apiKey: config.revenueCatAppleKey, appUserID: user });
  })().catch((e) => { store = null; throw e; });
}

const pro = {
  canBuy,
  status: () => api("GET", "status"),
  /** Prices come from App Store Connect, so changing them needs no app update. */
  async plans() {
    await openStore();
    const packages = (await Purchases.getOfferings()).current?.availablePackages ?? [];
    const ids = packages.map((p) => p.product.identifier);
    const trials = ids.length ? await Purchases.checkTrialOrIntroductoryPriceEligibility({ productIdentifiers: ids }) : {};
    return packages.filter((p) => ["ANNUAL", "MONTHLY"].includes(p.packageType)).map((p) => {
      const intro = trials[p.product.identifier]?.status === 2 ? p.product.introPrice : null; // 2 = eligible
      return {
        id: p.identifier,
        yearly: p.packageType === "ANNUAL",
        price: p.product.priceString,
        monthlyPrice: p.product.pricePerMonthString ?? null,
        intro: intro && {
          free: intro.price === 0,
          price: intro.priceString,
          periods: intro.cycles * intro.periodNumberOfUnits,
          unit: intro.periodUnit.toLowerCase(),
        },
        raw: p,
      };
    }).sort((a, b) => b.yearly - a.yearly);
  },
  async buy(plan) {
    await openStore();
    try {
      await Purchases.purchasePackage({ aPackage: plan.raw });
    } catch (e) {
      if (e?.userCancelled || e?.data?.userCancelled || String(e?.code) === "1") return null;
      throw new ApiError("store", "The App Store could not complete that purchase.");
    }
    return api("POST", "sync");
  },
  async restore() {
    await openStore();
    await Purchases.restorePurchases();
    return api("POST", "sync");
  },
  async redeemCode() {
    await openStore();
    await Purchases.presentCodeRedemptionSheet();
  },
  refresh: () => api("POST", "sync"),
};

/* ---------- saved data ---------- */
// iOS may clear a web view's own storage when a phone runs low on space, so keep
// a copy in the app's files. iPhone backups include it.
const FILE = { path: "training.json", directory: Directory.Library, encoding: Encoding.UTF8 };
let backupTimer;
const backup = {
  save(read) {
    if (!isApp) return;
    clearTimeout(backupTimer);
    backupTimer = setTimeout(() => quiet(Filesystem.writeFile({ ...FILE, data: read() })), 500);
  },
  async load() {
    if (!isApp) return null;
    try {
      return (await Filesystem.readFile(FILE)).data || null;
    } catch {
      return null; // first launch: nothing saved yet
    }
  },
  async clear() {
    clearTimeout(backupTimer);
    if (isApp) await quiet(Filesystem.deleteFile({ path: FILE.path, directory: FILE.directory }));
  },
};

/* ---------- rest timer alerts and vibration ---------- */
const REST_ID = 1;
const rest = {
  async schedule(endsAt) {
    if (!isApp) return;
    try {
      let { display } = await LocalNotifications.checkPermissions();
      if (display.startsWith("prompt")) ({ display } = await LocalNotifications.requestPermissions());
      if (display !== "granted") return;
      await LocalNotifications.cancel({ notifications: [{ id: REST_ID }] });
      if (endsAt > Date.now() + 1000) {
        await LocalNotifications.schedule({
          notifications: [{ id: REST_ID, title: "Rest over", body: "Time for your next set.", schedule: { at: new Date(endsAt) }, sound: "default" }],
        });
      }
    } catch { /* the on-screen timer still works */ }
  },
  cancel: () => isApp && quiet(LocalNotifications.cancel({ notifications: [{ id: REST_ID }] })),
};
const haptic = {
  tap: () => isApp && quiet(Haptics.impact({ style: ImpactStyle.Medium })),
  done: () => isApp && quiet(Haptics.notification({ type: NotificationType.Success })),
};

window.native = {
  isApp, config, ai, pro, backup, rest, haptic,
  onResume: (f) => App.addListener("resume", f),
  async deleteAccount() {
    // Skip the server when this phone never made an account.
    const { value } = await Preferences.get({ key: "session" });
    if (aiReady && value) await api("POST", "delete-account");
    await saveSession(null);
    store = null;
    await backup.clear();
  },
};
