import test from "node:test";
import assert from "node:assert/strict";
import { buildCopyText, statusLines, shortCode, niceDate, cardKeyboard } from "../lib/tg-card.mjs";
import { handleKakaoEvents } from "../lib/kakao-sync.mjs";

test("발주문 꼬리와 날짜", () => {
  assert.equal(shortCode("AF20261111-ab83fd"), "83FD");
  assert.equal(niceDate("2026-11-11", "오전중"), "11/11(수) 오전중");
  const t = buildCopyText({ product: "근조바구니", when: "11/11(수) 오전중", place: "효사랑장례식장 3호", recipient: "받는분 김안부", orderId: "AF-X-83FD" });
  assert.match(t, /\(꽃안부 83FD\)$/);
});

test("발주문이 256자를 넘으면 주소부터 줄이고, 그래도 넘으면 버튼을 안 단다", () => {
  const long = "가".repeat(120);
  const t = buildCopyText({ product: "화환", when: "11/11", address: `서울 ${long} (${long})`, orderId: "AF1234" });
  assert.ok(t && t.length <= 256);
  assert.equal(buildCopyText({ product: "가".repeat(300), orderId: "AF1234" }), null);
});

test("상태 줄: 취소된 주문은 발주 금지만 보인다", () => {
  assert.deepEqual(statusLines({ status: "new", cancel_requested_at: "2026-11-11T00:00:00Z" }), ["⛔ 취소(환불)된 주문이에요. 발주하지 마세요."]);
  assert.deepEqual(statusLines({ status: "new" }), ["⏳ 아직 발주 전"]);
  assert.match(statusLines({ status: "ordered", tg_card: { via: "플라워스토리" } })[0], /플라워스토리에 발주함/);
});

test("발주 뒤 카드엔 '자세히'만 남는다", () => {
  const kb = cardKeyboard("AF1", "ordered", { copy: "x" });
  assert.deepEqual(kb.inline_keyboard.flat().map((b) => b.text), ["자세히"]);
});

test("카톡 꼬리: 후보가 두 건이면 아무것도 바꾸지 않는다", { concurrency: false }, async () => {
  const oldFetch = globalThis.fetch, oldEnv = { u: process.env.SUPABASE_URL, k: process.env.SUPABASE_SERVICE_ROLE_KEY };
  let patches = 0;
  try {
    process.env.SUPABASE_URL = "https://sb.test";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "svc";
    globalThis.fetch = async (input, opts = {}) => {
      if (String(opts.method || "GET").toUpperCase() === "PATCH") { patches++; return Response.json([]); }
      return Response.json([{ order_id: "AF-A-83FD", status: "new" }, { order_id: "AF-B-83FD", status: "new" }]);
    };
    const r = await handleKakaoEvents({ events: [{ kind: "ordered", code: "83fd", room: "플라워스토리" }] });
    assert.equal(r.json.results[0].reason, "ambiguous");
    assert.equal(patches, 0);
    const bad = await handleKakaoEvents({ events: [{ kind: "ordered", code: "83FD", room: "x&status=eq.new" }] });
    assert.equal(bad.json.results[0].reason, "bad_room");
  } finally {
    globalThis.fetch = oldFetch;
    if (oldEnv.u === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldEnv.u;
    if (oldEnv.k === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = oldEnv.k;
  }
});

test("카톡 꼬리: 한 건이면 '발주 전'이고 환불 아닌 것만 발주함으로 바꾼다", { concurrency: false }, async () => {
  const oldFetch = globalThis.fetch, oldEnv = { u: process.env.SUPABASE_URL, k: process.env.SUPABASE_SERVICE_ROLE_KEY };
  let patchUrl = null;
  try {
    process.env.SUPABASE_URL = "https://sb.test";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "svc";
    globalThis.fetch = async (input, opts = {}) => {
      if (String(opts.method || "GET").toUpperCase() === "PATCH") { patchUrl = new URL(String(input)); return Response.json([{ order_id: "AF-A-83FD" }]); }
      return Response.json([{ order_id: "AF-A-83FD", status: "new" }]);
    };
    const r = await handleKakaoEvents({ events: [{ kind: "ordered", code: "83FD", room: "플라워스토리" }] });
    assert.equal(r.json.results[0].ok, true);
    assert.equal(patchUrl.searchParams.get("status"), "eq.new");
    assert.equal(patchUrl.searchParams.get("cancel_requested_at"), "is.null");
  } finally {
    globalThis.fetch = oldFetch;
    if (oldEnv.u === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldEnv.u;
    if (oldEnv.k === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = oldEnv.k;
  }
});
