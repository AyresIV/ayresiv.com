// Group One – push notifications.
// Deploy: Supabase → Edge Functions → Deploy a new function → name "Notify" → paste this file.
// Secrets (Edge Functions → Secrets): VAPID_PUBLIC, VAPID_PRIVATE, CRON_SECRET.
// "Verify JWT" must be OFF for this function: the schedule calls it without a login; it checks callers itself.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const APP = "https://ayresiv.com/p-69e6918212/";
const TZ = "Asia/Jerusalem";

function serviceKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    return keys.default ?? Object.values(keys)[0];
  } catch {
    throw new Error("no service key");
  }
}
const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey(), { auth: { persistSession: false } });
webpush.setVapidDetails("mailto:groupone.codes@gmail.com", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);

type Msg = { title: string; body: string; url?: string; tag?: string };
type Row = {
  id: string; name: string; date: string; status: string; method: string; slot: string;
  claimed_by: string; assigned_to: string | null; log: { t: number; a: string; by?: string; uid?: string }[];
};

/* ---------- time in Israel ---------- */
function israelNow() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false,
    }).formatToParts(new Date()).map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour % 24, minute: +p.minute, weekday: p.weekday };
}
const israelDay = (t: number) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
const fmtDate = (d: string, today: string) => {
  if (d === today) return "היום";
  const [, m, day] = d.split("-");
  return `${+day}.${+m}`;
};
const how = (r: Row) => (r.method ? ` · ${r.method}${r.slot ? " " + r.slot : ""}` : "");

/* ---------- sending ---------- */
async function send(userIds: string[] | null, msg: Msg | ((uid: string) => Msg | null)) {
  let q = db.from("push_subs").select("endpoint,user_id,p256dh,auth");
  if (userIds) {
    if (!userIds.length) return 0;
    q = q.in("user_id", userIds);
  }
  const { data: subs, error } = await q;
  if (error) throw error;
  let sent = 0;
  await Promise.all((subs ?? []).map(async (s) => {
    const m = typeof msg === "function" ? msg(s.user_id) : msg;
    if (!m) return;
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ url: APP, ...m }),
        { TTL: 4 * 3600, urgency: "high" },
      );
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await db.from("push_subs").delete().eq("endpoint", s.endpoint); // phone unsubscribed
      else console.error("push failed", code, (e as Error).message);
    }
  }));
  return sent;
}

async function managerIds(): Promise<string[]> {
  const { data: m } = await db.from("managers").select("email");
  const emails = (m ?? []).map((x) => x.email);
  if (!emails.length) return [];
  const { data: p } = await db.from("profiles").select("id,email").in("email", emails);
  return (p ?? []).map((x) => x.id);
}
async function openRows(): Promise<Row[]> {
  const { data, error } = await db.from("replacements").select("*").neq("status", "done");
  if (error) throw error;
  return data as Row[];
}

/* ---------- who is calling ---------- */
async function caller(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data } = await db.auth.getUser(token);
  const u = data?.user;
  if (!u?.email) return null;
  const email = u.email.toLowerCase();
  const [{ data: a }, { data: d }, { data: m }] = await Promise.all([
    db.from("allowed_emails").select("email").eq("email", email).maybeSingle(),
    db.from("allowed_domains").select("domain").eq("domain", email.split("@")[1]).maybeSingle(),
    db.from("managers").select("email").eq("email", email).maybeSingle(),
  ]);
  if (!a && !d && !m) return null;
  return { id: u.id, email, manager: !!m };
}

/* ---------- events from the app ---------- */
async function onAssigned(id: string, by: { id: string; manager: boolean }) {
  if (!by.manager) return { skipped: "not a manager" };
  const { data: r } = await db.from("replacements").select("*").eq("id", id).maybeSingle();
  if (!r?.assigned_to || r.assigned_to === by.id) return { skipped: "nobody else assigned" };
  const today = israelNow().date;
  return {
    sent: await send([r.assigned_to], {
      title: "שויך אליך לקוח",
      body: `${r.name} · ${fmtDate(r.date, today)}${how(r)}`,
      url: `${APP}?open=${r.id}`,
      tag: `assigned-${r.id}`,
    }),
  };
}

async function onNewToday(id: string, by: { id: string }) {
  const { data: r } = await db.from("replacements").select("*").eq("id", id).maybeSingle();
  const today = israelNow().date;
  if (!r || r.date > today) return { skipped: "not due today" };
  const { data: subs } = await db.from("push_subs").select("user_id");
  const others = ([...new Set((subs ?? []).map((s) => s.user_id))] as string[]).filter((u) => u !== by.id);
  return {
    sent: await send(others, {
      title: "לקוח חדש להיום",
      body: `${r.name}${how(r)}`,
      url: `${APP}?open=${r.id}`,
      tag: `new-${r.id}`,
    }),
  };
}

/* ---------- every 5 minutes ---------- */
async function tick() {
  const now = israelNow();
  const done: Record<string, number> = {};
  // runs every 5 minutes, so each fixed-time slot fires once
  const slot = (h: number) => now.hour === h && now.minute < 5;
  const workday = now.weekday !== "Sat";

  // 20 minutes after "no answer" or a postponed date: remind the rep who logged it
  const rows = await openRows();
  const t = Date.now(), from = t - 25 * 60e3, to = t - 20 * 60e3;
  const due: Record<string, Row[]> = {};
  for (const r of rows) {
    const last = r.log[r.log.length - 1];
    const retry = (r.status === "noanswer" && last?.a.startsWith("ניסיון שיחה")) || last?.a.startsWith("המועד נדחה");
    if (retry && last?.uid && last.t >= from && last.t < to) {
      (due[last.uid] ??= []).push(r);
    }
  }
  for (const [uid, list] of Object.entries(due)) {
    done.retry = (done.retry ?? 0) + await send([uid], {
      title: list.length === 1 ? "זמן לנסות שוב" : `${list.length} לקוחות לנסות שוב`,
      body: list.length === 1
        ? `עדכנת את ${list[0].name} לפני 20 דקות – זה זמן טוב לנסות שוב`
        : "עדכנת לפני 20 דקות: " + list.map((r) => r.name).join(", "),
      url: list.length === 1 ? `${APP}?open=${list[0].id}` : APP,
      tag: `retry-${uid}`,
    });
  }

  if (!workday) return done;
  const isDue = (r: Row) => r.date <= now.date;
  const late = rows.filter((r) => r.date < now.date).length;
  const today = rows.filter((r) => r.date === now.date).length;

  // 09:00 morning summary for everyone
  if (slot(9)) {
    const mine: Record<string, number> = {};
    rows.filter(isDue).forEach((r) => { if (r.assigned_to) mine[r.assigned_to] = (mine[r.assigned_to] ?? 0) + 1; });
    if (today + late > 0) {
      done.morning = await send(null, (uid) => ({
        title: "בוקר טוב ☀️",
        body: `${today} לקוחות ממתינים לשיחה היום${late ? `, ${late} באיחור` : ""}${mine[uid] ? ` · ${mine[uid]} משויכים אליך` : ""}`,
        tag: "morning",
      }));
    }
  }

  // 13:00 managers: due clients nobody is handling
  if (slot(13)) {
    const nobody = rows.filter((r) => isDue(r) && !r.assigned_to && !r.claimed_by);
    if (nobody.length) {
      done.unhandled = await send(await managerIds(), {
        title: `${nobody.length} לקוחות ללא נציג מטפל`,
        body: nobody.slice(0, 4).map((r) => r.name).join(", ") + (nobody.length > 4 ? " ועוד" : "") + " – כדאי לשייך לנציגים",
        tag: "unhandled",
      });
    }
  }

  // 18:00 managers: end-of-day report
  if (slot(18)) {
    const { data: all } = await db.from("replacements").select("log");
    let installed = 0, opened = 0;
    for (const r of (all ?? []) as { log: Row["log"] }[]) {
      for (const l of r.log) {
        if (israelDay(l.t) !== now.date) continue;
        if (l.a.startsWith("הנתב הותקן")) installed++;
        if (l.a === "נפתחה החלפה") opened++;
      }
    }
    const left = rows.filter(isDue).length;
    done.report = await send(await managerIds(), {
      title: "סיכום יום – Group One",
      body: `הותקנו היום: ${installed} · נפתחו: ${opened} · נשארו פתוחים (היום ובאיחור): ${left}`,
      tag: "report",
    });
  }
  return done;
}

/* ---------- entry ---------- */
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));
    if (body.type === "tick") {
      if (req.headers.get("x-cron-secret") !== Deno.env.get("CRON_SECRET")) return json({ error: "forbidden" }, 403);
      return json(await tick());
    }
    const who = await caller(req);
    if (!who) return json({ error: "not allowed" }, 401);
    if (body.type === "assigned") return json(await onAssigned(String(body.id), who));
    if (body.type === "new_today") return json(await onNewToday(String(body.id), who));
    if (body.type === "test") {
      return json({ sent: await send([who.id], { title: "Group One", body: "ההתראות פועלות ✓", tag: "test" }) });
    }
    return json({ error: "unknown type" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message }, 500);
  }
});
