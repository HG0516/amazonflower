// 텔레그램에서 묻기(12/30 형구): 가족 방에서 /회원 · /매출 · /할일 을 치면 숫자로 답한다.
// 정해 둔 답만 한다(AI 없음). 이름·전화·주소는 싣지 않는다. 가족 방(TELEGRAM_CHAT_ID)이 아니면 답하지 않는다.
import { handleAdminApp } from "./admin-app.mjs";

const won = (n) => `${Math.round(Number(n) || 0).toLocaleString("ko-KR")}원`;
const HELP = "이렇게 물어보세요.\n/회원 가입한 사람 수\n/매출 이번 달 매출\n/할일 남은 일";

export function askOf(text) {
  const m = /^\/(회원|가입자|매출|할일|도움말?)(?:@\w+)?\s*$/.exec(String(text || "").trim());
  return m ? { 회원: "members", 가입자: "members", 매출: "sales", 할일: "home" }[m[1]] || "help" : null;
}
export function membersText(d) {
  const by = d.providers.map((p) => `${p.label} ${p.n}`).join(", ");
  const today = d.days[d.days.length - 1].n;
  return [`🙋 전체 회원 ${d.total}명`, by && `(${by})`, `오늘 가입 ${today}명 · 이번 주 ${d.week}명`, `한 번 주문 ${d.once}명 · 다시 주문 ${d.again}명`].filter(Boolean).join("\n");
}
export function salesText(d) {
  const diff = d.total.won - d.before.won;
  return [`💰 이번 달 ${won(d.total.won)} (${d.total.n}건)`,
    !d.before.won ? "지난달 같은 기간엔 매출이 없었어요" : diff === 0 ? "지난달 같은 기간과 같아요" : `지난달 같은 기간보다 ${won(Math.abs(diff))} ${diff > 0 ? "늘었어요" : "줄었어요"}`,
    ...d.channels.filter((c) => c.won).map((c) => `${c.label} ${won(c.won)} (${c.n}건)`)].join("\n");
}
export function todoText(d) {
  const c = d.counts;
  const rows = [[c.order, "발주"], [c.photo, "배송 사진"], [c.invoice, "계산서"], [c.kakao, "카톡 주문 확인"]].filter(([n]) => n > 0).map(([n, l]) => `${l} ${n}건`);
  const odd = d.open.filter((o) => o.warn.length).length;
  return rows.length ? ["📋 남은 일", ...rows, ...(odd ? [`⚠️ 확인할 주문 ${odd}건`] : [])].join("\n") : "📋 남은 일이 없어요";
}
export async function answerAsk({ kind, supabaseUrl, headers, fetchImpl, now = Date.now() }) {
  if (kind === "help") return HELP;
  const [code, d] = await handleAdminApp({ body: { action: kind, period: "month" }, supabaseUrl, headers, fetchImpl, now }).catch(() => [500]);
  if (code !== 200) return "지금은 숫자를 못 읽었어요. 잠시 뒤 다시 물어봐 주세요.";
  return kind === "members" ? membersText(d) : kind === "sales" ? salesText(d) : todoText(d);
}
