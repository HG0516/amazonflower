import test from "node:test";
import assert from "node:assert/strict";
import { cleanPhone, phoneForms, nameMatches, listRow, handleOrderFind } from "../lib/order-find.mjs";

const corp = { sender_name: "사단법인 한국철도기술사회 회장 홍길동", corp_name: "사단법인 한국철도기술사회" };

test("휴대폰 번호 정리", () => {
  assert.equal(cleanPhone("010-1234-5678"), "01012345678");
  assert.equal(cleanPhone("02-123-4567"), "");
  assert.deepEqual(phoneForms("01012345678"), ["01012345678", "010-1234-5678"]);
});

test("이름은 통째로 또는 띄어 쓴 낱말 하나와 맞으면 된다", () => {
  assert.ok(nameMatches("홍길동", corp));
  assert.ok(nameMatches("한국철도기술사회", corp));
  assert.ok(nameMatches("사단법인 한국철도기술사회", corp));
  assert.ok(!nameMatches("홍", corp));
  assert.ok(!nameMatches("김철수", corp));
  assert.ok(!nameMatches("철도", corp));
});

test("목록 줄에는 민감한 값이 없다", () => {
  const row = listRow({ order_id: "AF1", created_at: "2026-12-05T08:00:00Z", product_label: "근조 보통", event_date: "2026-12-06", status: "delivered", sender_phone: "010", venue: "x", receipt_url: "y" });
  assert.deepEqual(Object.keys(row).sort(), ["event_date", "order_id", "ordered_on", "product_label", "status"]);
});

test("번호·이름이 맞는 주문만, 닫힌 주문은 빼고 낸다", async () => {
  let asked = "";
  const fakeFetch = async (url) => { asked = url; return { ok: true, json: async () => [
    { ...corp, order_id: "A", created_at: "2026-12-07", status: "ordered" },
    { ...corp, order_id: "B", created_at: "2026-12-05", status: "expired" },
    { sender_name: "다른 사람", order_id: "C", created_at: "2026-12-01", status: "delivered" },
  ] }; };
  const req = { headers: { "x-forwarded-for": "1.1.1.1" } };
  const out = await handleOrderFind({ phone: "010-1234-5678", name: "홍길동" }, req, { SUPABASE_URL: "https://x", SUPABASE_SERVICE_ROLE_KEY: "k" }, fakeFetch);
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.orders.map((o) => o.order_id), ["A"]);
  assert.match(decodeURIComponent(asked), /sender_phone\.eq\.010-1234-5678/);
});

test("번호가 틀리면 DB 를 부르지 않고, 너무 자주 찾으면 막는다", async () => {
  const req = { headers: { "x-forwarded-for": "2.2.2.2" } };
  const env = { SUPABASE_URL: "https://x", SUPABASE_SERVICE_ROLE_KEY: "k" };
  const none = async () => { throw new Error("불리면 안 됨"); };
  assert.equal((await handleOrderFind({ phone: "123", name: "홍길동" }, req, env, none)).status, 400);
  let last;
  for (let i = 0; i < 9; i++) last = await handleOrderFind({ phone: "1", name: "x" }, req, env, none);
  assert.equal(last.status, 429);
});

test("해외 주문 조회는 국가번호를 포함한 한 가지 형식으로만", () => {
  assert.deepEqual(phoneForms(cleanPhone("+1 (202) 555-0147")), ["+12025550147"]);
  assert.equal(cleanPhone("+121"), "");
});
