// 새 회원 알림(12/3 형구 "가입하는 사람들에 대한 텔레그램 정보는 없어?").
// 아침 요약의 "새 회원 n명"과 별개로, 가입이 생기면 다음 정기 점검(api/check-deadlines)에서 한 통씩 알린다.
// 이름·이메일·전화는 보내지 않는다(lib/daily-numbers fetchMembers 와 같은 원칙). 가입 방법·전체 수·가입 시각만.
// 어디까지 알렸는지는 order-photos 버킷의 state/signup-alert.json 한 줄에 둔다(새 표·SQL 없이). 처음 돌 때는 기준만 잡고 옛 가입은 안 보낸다.
import { memberEvents, providerOf } from "./order-membership.mjs";

const STATE = "order-photos/state/signup-alert.json";
const kst = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(5, 16).replace("-", "/").replace("T", " ");

export function signupText(users, total) {
  if (users.length > 5) return `🙋 새 회원 ${users.length}명 · 전체 ${total}명`;
  return users.map((u) => `🙋 새 회원 · ${u.providerLabel || providerOf(u)} 가입 · ${kst(Date.parse(u.created_at))} · 전체 ${total}명`).join("\n");
}

export async function runSignupAlert({ supabaseUrl, serviceKey, env = process.env, fetchImpl = fetch, now = Date.now() }) {
  const h = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
  const state = await fetchImpl(supabaseUrl + "/storage/v1/object/" + STATE, { headers: h, signal: AbortSignal.timeout(4000) }).catch(() => null);
  const data = state && await state.json().catch(() => null);
  const missing = state?.status === 404 || (state?.status === 400 && String(data?.statusCode) === "404");
  const last = Date.parse(data?.last);
  // 저장소 오류를 최초 실행으로 오인하면 다음 점검에서 가입자가 누락된다.
  if (!missing && (!state?.ok || !Number.isFinite(last) || last > now)) return { ok: false, reason: "state" };
  const save = () => fetchImpl(`${supabaseUrl}/storage/v1/object/${STATE}`, {
    method: "POST", headers: { ...h, "Content-Type": "application/json", "x-upsert": "true" }, body: JSON.stringify({ last: new Date(now).toISOString() }),
  }).then((r) => r.ok).catch(() => false);
  if (missing) return { first: true, saved: await save() };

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
  return { ok: true, count: fresh.length, saved: await save() };
}
