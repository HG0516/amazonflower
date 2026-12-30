// 텔레그램에서 묻기: 가족 방에서만, 정해 둔 말에만, 이름 없이
import assert from "node:assert/strict";
import test from "node:test";
import { countJoined } from "../lib/daily-numbers.mjs";
import { handleTelegramWebhook, webhookSecret } from "../lib/sent-photos.mjs";
import { answerAsk, askOf, salesText, todoText } from "../lib/telegram-ask.mjs";

test("정해 둔 말만 알아듣는다", () => {
  assert.equal(askOf("/회원"), "members"); assert.equal(askOf("/매출@kkot_bot"), "sales"); assert.equal(askOf(" /할일 "), "home"); assert.equal(askOf("/도움"), "help");
  for (const t of ["회원", "/회원 전화번호 알려줘", "매출 얼마", "/chatid", "", null]) assert.equal(askOf(t), null);
});
test("답: 매출은 있는 곳만, 할 일이 없으면 없다고", () => {
  const t = salesText({ total: { n: 3, won: 200000 }, before: { n: 1, won: 50000 }, channels: [{ label: "앱", n: 1, won: 79000 }, { label: "매장", n: 0, won: 0 }] });
  assert.match(t, /이번 달 200,000원 \(3건\)\n지난달 같은 기간보다 150,000원 늘었어요\n앱 79,000원/); assert.ok(!t.includes("매장"));
  assert.match(todoText({ counts: { order: 0, photo: 0, invoice: 0, kakao: null }, open: [] }), /없어요/);
});
const env = { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "-100", TELEGRAM_STAFF_CHAT_ID: "-200", SUPABASE_URL: "https://db.example.test", SUPABASE_SERVICE_ROLE_KEY: "k" };
async function say(chatId, text, secret = webhookSecret("t"), db = true) {
  const sent = [], real = globalThis.fetch;
  globalThis.fetch = async (u, i = {}) => { u = String(u);
    if (u.startsWith("https://api.telegram.org/")) { sent.push(JSON.parse(i.body)); return Response.json({ ok: true, result: {} }); }
    if (!db) return new Response("", { status: 500 });
    if (u.includes("/auth/v1/admin/users")) return Response.json({ users: [{ id: "1", email: "secret@x.kr", created_at: new Date().toISOString(), app_metadata: { provider: "kakao" } }] });
    return Response.json([]); };
  try { return { out: await handleTelegramWebhook({ headers: { "x-telegram-bot-api-secret-token": secret }, body: { message: { message_id: 5, chat: { id: chatId }, text } }, env }), sent }; }
  finally { globalThis.fetch = real; }
}
test("가족 방에서 /회원 → 그 방에 답한다. 이메일은 없다", async () => {
  const { sent } = await say(-100, "/회원"); assert.equal(sent.length, 1); assert.equal(String(sent[0].chat_id), "-100");
  assert.match(sent[0].text, /전체 회원 1명\n\(카카오 1\)\n오늘 가입 1명/); assert.ok(!/secret/.test(sent[0].text));
});
test("발주 방·모르는 방·틀린 비밀값에는 답하지 않는다", async () => {
  for (const c of [-200, -999]) assert.equal((await say(c, "/매출")).sent.length, 0);
  const bad = await say(-100, "/매출", "nope"); assert.equal(bad.out.status, 401); assert.equal(bad.sent.length, 0);
});
test("숫자를 못 읽으면 0 이라고 하지 않는다", async () => assert.match((await say(-100, "/매출", undefined, false)).sent[0].text, /못 읽었어요/));
test("가입이 주문으로: 취소는 빼고 센다", () => {
  const S = Date.parse("2026-12-21T00:00:00Z"), U = Date.parse("2026-12-28T00:00:00Z"), o = (user_id, d, x = {}) => ({ user_id, status: "new", created_at: `2026-12-${d}T01:00:00Z`, ...x });
  assert.deepEqual(countJoined([{ id: "a", created_at: "2026-12-22T00:00:00Z" }, { id: "b", created_at: "2026-12-23T00:00:00Z" }, { id: "c", created_at: "2026-12-01T00:00:00Z" }],
    [o("a", "23"), o("b", "24", { status: "canceled" }), o("c", "02"), o("c", "25")], S, U), { fresh: 2, ordered: 1, again: 1 });
});
