// 관리 화면 주문 상태 순서(lib/order-status.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import { checkMove } from "../lib/order-status.mjs";

const row = (status, extra = {}) => ({ status, completed_photo: null, cancel_requested_at: null, ...extra });

test("앞으로 가는 길은 된다", () => {
  assert.equal(checkMove(row("new"), "ordered").ok, true);
  assert.equal(checkMove(row("new"), "delivered").ok, true);
  assert.equal(checkMove(row("ordered"), "delivered").ok, true);
});

test("한 칸 되돌리기는 된다, 같은 상태 다시 누르기도 된다", () => {
  assert.equal(checkMove(row("ordered"), "new").ok, true);
  assert.equal(checkMove(row("delivered"), "ordered").ok, true);
  assert.equal(checkMove(row("ordered"), "ordered").ok, true);
});

test("배송완료를 바로 접수로는 못 돌린다", () => {
  const r = checkMove(row("delivered"), "new");
  assert.equal(r.ok, false); assert.equal(r.code, 409);
});

test("배송 사진이 간 주문은 되돌리지 않는다", () => {
  assert.equal(checkMove(row("delivered", { completed_photo: "x.jpg" }), "ordered").ok, false);
});

test("취소·환불 중·입금 대기·선물 대기는 막는다", () => {
  for (const s of ["canceled", "awaiting_deposit", "expired", "gift_wait"]) assert.equal(checkMove(row(s), "ordered").ok, false, s);
  assert.equal(checkMove(row("new", { cancel_requested_at: "2026-12-07" }), "ordered").ok, false);
});

test("없는 주문 · 이상한 값", () => {
  assert.equal(checkMove(null, "ordered").code, 404);
  assert.equal(checkMove(row("new"), "canceled").code, 400);
});
