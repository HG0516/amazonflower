// 새 회원 알림(12/3 형구 "가입하는 사람들에 대한 텔레그램 정보는 없어?").
// 아침 요약의 "새 회원 n명"과 별개로, 저녁 정기 점검(api/check-deadlines)에서 그날 가입을 모아 하루 한 통 알린다(12/30, 전엔 한 명씩).
// 이름·이메일·전화는 보내지 않는다(lib/daily-numbers fetchMembers 와 같은 원칙). 가입 방법·전체 수·가입 시각만.
// 어디까지 알렸는지는 order-photos 버킷의 state/signup-alert.json 한 줄에 둔다(새 표·SQL 없이). 처음 돌 때는 기준만 잡고 옛 가입은 안 보낸다.
import { memberEvents, providerOf } from "./order-membership.mjs";

const STATE = "order-photos/state/signup-alert.json";

/** 저녁 6~10시에 하루 한 통(12/30 형구). 한 명씩 울리지 않고 모아서 보낸다. */
const evening = (ms) => { const h = new Date(ms + 9 * 3600000).getUTCHours(); return h >= 18 && h < 22; };
const day = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);

export function signupText(users, total) {
  const by = new Map();
  for (const u of users) { const k = u.providerLabel || providerOf(u); by.set(k, (by.get(k) || 0) + 1); }
  return `🙋 새 회원 ${users.length}명 (${[...by].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ")})\n전체 ${total}명`;
}

export async function runSignupAlert({ supabaseUrl, serviceKey, env = process.env, fetchImpl = fetch, now = Date.now() }) {
  const h = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
  const state = await fetchImpl(supabaseUrl + "/storage/v1/object/" + STATE, { headers: h, signal: AbortSignal.timeout(4000) }).catch(() => null);
  const data = state && await state.json().catch(() => null);
  const missing = state?.status === 404 || (state?.status === 400 && String(data?.statusCode) === "404");
  const last = Date.parse(data?.last);
  // 저장소 오류를 최초 실행으로 오인하면 다음 점검에서 가입자가 누락된다.
  if (!missing && (!state?.ok || !Number.isFinite(last) || last > now)) return { ok: false, reason: "state" };
  const save = (sent) => fetchImpl(`${supabaseUrl}/storage/v1/object/${STATE}`, {
    method: "POST", headers: { ...h, "Content-Type": "application/json", "x-upsert": "true" }, body: JSON.stringify({ last: new Date(now).toISOString(), ...(sent ? { day: day(now) } : data?.day ? { day: data.day } : {}) }),
  }).then((r) => r.ok).catch(() => false);
  if (missing) return { first: true, saved: await save() };

  // 저녁이 아니거나 오늘 이미 보냈으면 기준을 그대로 둔다. 그사이 가입은 다음 저녁 글에 들어간다.
  if (!evening(now) || data.day === day(now)) return { ok: true, count: 0, waiting: true };
  const users = await memberEvents({ supabaseUrl, headers: h, fetchImpl });
  if (!users) return { ok: false, reason: "members" };
  const fresh = users.filter((u) => { const t = Date.parse(u.created_at); return t > last && t <= now; })
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  if (fresh.length) {
    const tg = env.TELEGRAM_BOT_TOKEN, chat = env.TELEGRAM_CHAT_ID;
    if (!tg || !chat) return { ok: false, reason: "telegram" };
    const tag = env.PROJECT_TAG ? `[${env.PROJECT_TAG}] ` : "";
    const sent = await fetchImpl(`https://api.telegram.org/bot${tg}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: tag + signupText(fresh, users.length), disable_notification: false }),
    }).then((x) => x.ok).catch(() => false);
    if (!sent) return { ok: false, reason: "send" };   // 못 보냈으면 기준을 안 옮겨 다음에 다시
  }
  return { ok: true, count: fresh.length, saved: await save(fresh.length > 0) };
}
