// 카톡 발주 글 ↔ 사이트 주문(lib/kakao-sync.mjs) — 가짜 Supabase 로. 실제 네트워크로 나가지 않는다.
import test from "node:test";
import assert from "node:assert/strict";
import { markDeliveredFromKakao, markOrderedFromKakao, parseDispatchText, sameOrder, undoToken } from "../lib/kakao-sync.mjs";

const TEXT = ["축하 보통", "11월 28일(토) 오전중 · 행사 14:00", "받는 분ㆍ박○양", "장소ㆍ○○체육센터 로비", "주소ㆍ전남 강진군 ○○로 86-10",
  "받는 분 연락처ㆍ010-1234-5678", "리본ㆍ축 100주년기념음악회", "보내는 분ㆍ○○무형유산 조○안"].join("\n");
const res = (x, status = 200) => new Response(JSON.stringify(x), { status });
function fake(orders) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
    const allow = /status=in\.\(new,ordered\)/.test(String(url)) ? ["new", "ordered"] : ["new"];
    if ((init.method || "GET") === "GET") return res(orders.filter((o) => allow.includes(o.status) && !o.cancel_requested_at));
    const id = decodeURIComponent(String(url).match(/order_id=eq\.([^&]+)/)[1]);
    const o = orders.find((x) => x.order_id === id && allow.includes(x.status) && !x.cancel_requested_at);
    if (!o) return res([]);
    Object.assign(o, JSON.parse(init.body)); return res([o]);
  };
  return { fetchImpl, calls };
}
const base = { supabaseUrl: "https://x.supabase.co", serviceKey: "svc", now: () => new Date("2026-11-30T03:00:00Z") };
const order = (over = {}) => ({ order_id: "AF20261128-AAA111", status: "new", recipient_name: "박○양", recipient_phone: "01012345678", ribbon_text: "축 100주년기념음악회", ribbon_sender: "○○무형유산 조○안", ...over });

test("발주 글에서 받는 분·연락처·리본을 꺼낸다", () => {
  const p = parseDispatchText(TEXT);
  assert.deepEqual(p, { recipient: "박○양", phone: "01012345678", ribbon: "축 100주년기념음악회", sender: "○○무형유산 조○안", product: "축하 보통" });
  assert.equal(parseDispatchText("고인ㆍ홍○동\n리본ㆍ삼가 명복을 빕니다").recipient, "홍○동");
});

test("이름만 같고 연락처가 다르면 같은 주문이 아니다", () => {
  const p = parseDispatchText(TEXT);
  assert.equal(sameOrder(p, order()), true);
  assert.equal(sameOrder(p, order({ recipient_phone: "010-9999-0000" })), false);
  assert.equal(sameOrder(p, order({ recipient_phone: "", ribbon_text: "다른 문구", ribbon_sender: "다른 분" })), false);
  assert.equal(sameOrder(p, order({ recipient_phone: "" })), true, "연락처가 없으면 리본으로");
  assert.equal(sameOrder(p, order({ ribbon_sender: "다른 회사 대표" })), false, "받는 분·연락처가 같아도 보내는 분이 다르면 다른 화환");
  assert.equal(sameOrder(p, order({ recipient_phone: "", ribbon_text: "", ribbon_sender: "" })), false, "이름 말고 맞춰 볼 칸이 없으면 안 맞춘다");
  assert.equal(sameOrder(p, order({ recipient_phone: "", ribbon_text: "", ribbon_sender: "", ribbon: "○○무형유산 조○안 / 축 100주년기념음악회" })), true, "옛 리본 칸");
});

test("딱 하나 맞을 때만 발주 완료로 바꾼다", async () => {
  const db = [order(), order({ order_id: "AF20261128-BBB222", recipient_name: "김○수", recipient_phone: "01000000000" })];
  const f = fake(db);
  const out = await markOrderedFromKakao({ ...base, text: TEXT, fetchImpl: f.fetchImpl });
  assert.equal(out.ok, true); assert.equal(out.order.order_id, "AF20261128-AAA111");
  assert.equal(db[0].status, "ordered"); assert.equal(db[0].ordered_at, "2026-11-30T03:00:00.000Z"); assert.equal(db[1].status, "new");
  const patch = f.calls.find((c) => c.method === "PATCH");
  assert.match(patch.url, /status=eq\.new/); assert.match(patch.url, /cancel_requested_at=is\.null/);
});

test("맞는 주문이 없거나 둘 이상이면 아무것도 바꾸지 않는다", async () => {
  let f = fake([order({ recipient_name: "다른분" })]);
  assert.deepEqual(await markOrderedFromKakao({ ...base, text: TEXT, fetchImpl: f.fetchImpl }), { ok: false, reason: "none", matched: 0 });
  assert.equal(f.calls.filter((c) => c.method === "PATCH").length, 0);
  f = fake([order(), order({ order_id: "AF20261128-CCC333" })]);
  assert.deepEqual(await markOrderedFromKakao({ ...base, text: TEXT, fetchImpl: f.fetchImpl }), { ok: false, reason: "many", matched: 2 });
  assert.equal(f.calls.filter((c) => c.method === "PATCH").length, 0);
});

test("이미 발주됐거나 환불 중인 주문은 건드리지 않는다", async () => {
  for (const over of [{ status: "ordered" }, { status: "canceled" }, { cancel_requested_at: "2026-11-30T00:00:00Z" }]) {
    const db = [order(over)]; const f = fake(db);
    const out = await markOrderedFromKakao({ ...base, text: TEXT, fetchImpl: f.fetchImpl });
    assert.equal(out.ok, false); assert.equal(db[0].status, over.status || "new");
  }
});

test("사이트 발주 글이 아니면(받는 분 줄 없음) 조회도 하지 않는다", async () => {
  const f = fake([order()]);
  assert.deepEqual(await markOrderedFromKakao({ ...base, text: "라비엘 예식장 9층 12시 화환 하나 부탁해요", fetchImpl: f.fetchImpl }), { ok: false, reason: "no_recipient" });
  assert.equal(f.calls.length, 0);
});

test("되돌리기 토큰은 주문마다 다르고 발주 완료 토큰과 섞이지 않는다", () => {
  assert.equal(undoToken("s", "A").length, 20);
  assert.notEqual(undoToken("s", "A"), undoToken("s", "B"));
  assert.notEqual(undoToken("s", "A"), undoToken("s", "A", "undod"), "발주 되돌리기 링크로 배송완료를 되돌릴 수 없다");
});

test("배송완료: 발주 전·발주 완료 주문 중 딱 하나 맞을 때만, 취소·환불 중은 그대로", async () => {
  for (const st of ["new", "ordered"]) {
    const db = [order({ status: st })]; const f = fake(db);
    const out = await markDeliveredFromKakao({ ...base, text: TEXT, fetchImpl: f.fetchImpl });
    assert.equal(out.ok, true); assert.equal(db[0].status, "delivered"); assert.equal(db[0].completed_at, "2026-11-30T03:00:00.000Z");
  }
  for (const over of [{ status: "delivered" }, { status: "canceled" }, { status: "ordered", cancel_requested_at: "2026-11-30T00:00:00Z" }]) {
    const db = [order(over)]; const f = fake(db);
    assert.equal((await markDeliveredFromKakao({ ...base, text: TEXT, fetchImpl: f.fetchImpl })).ok, false); assert.equal(db[0].status, over.status);
  }
  const f = fake([order(), order({ order_id: "AF20261128-CCC333", status: "ordered" })]);
  assert.deepEqual(await markDeliveredFromKakao({ ...base, text: TEXT, fetchImpl: f.fetchImpl }), { ok: false, reason: "many", matched: 2 });
});
