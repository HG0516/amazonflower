// 앱에서 적은 주문서 → 웹 주문 화면(app-draft.js)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
await import("../app-draft.js");
const { read, toRestore } = globalThis.afAppDraft;
const enc = (o) => "#draft=" + Buffer.from(JSON.stringify(o)).toString("base64url");
const base = { v: 1, pc: "WC-04", qty: 1, date: "2027-01-01", time: "당일중", recipientName: "김민수", recipientPhone: "", mourner: "김민수",
  address: "시흥장례식장 (경기 시흥시 공단1대로 100)", addressDetail: "3호실", messageKind: "ribbon", messageText: "삼가 故人의 冥福을 빕니다",
  senderLabel: "(주)한빛", buyerName: "박지영", buyerPhone: "010-1234-5678", request: "도착 전에 전화 주세요" };

test("근조화환: 빈소·상주·리본·보내는 분이 다 넘어온다", () => {
  const o = read(enc(base));
  assert.equal(o.venue, "시흥장례식장"); assert.equal(o.address, "경기 시흥시 공단1대로 100"); assert.equal(o.venueDetail, "3호실");
  assert.equal(o.chiefMourner, "김민수"); assert.equal(o.recipientName, undefined);
  assert.equal(o.type, "funeral"); assert.equal(o.date, "2027-01-01"); assert.equal(o.timeSlot, "today");
  assert.equal(o.ribbonRight, base.messageText); assert.equal(o.ribbonLeft, "(주)한빛");
  assert.equal(o.senderName, "박지영"); assert.equal(o.senderNote, "도착 전에 전화 주세요");
});
test("상주로 읽은 이름이 아니면 받는 분 칸에 둔다", () => assert.equal(toRestore({ ...base, mourner: "" }).recipientName, "김민수"));
test("꽃다발: 상세 주소와 카드가 이어진다", () => {
  const o = toRestore({ ...base, pc: "BQ-001", qty: 2, address: "서울 강남구 테헤란로 1", addressDetail: "101호", messageKind: "card", messageText: "생일 축하해", senderLabel: "수현", time: "11:30" });
  assert.equal(o.address, "서울 강남구 테헤란로 1 101호"); assert.equal(o.cardMessage, "생일 축하해\n수현");
  assert.equal(o.category, "basket"); assert.equal(o.quantity, 2); assert.equal(o.time, "11:30"); assert.equal(o.timeSlot, "custom");
});
test("축하화환: 문구가 결혼이면 결혼으로", () => {
  assert.equal(toRestore({ ...base, pc: "WG-03", messageText: "祝 結婚" }).type, "wedding");
  assert.equal(toRestore({ ...base, pc: "WG-03", messageText: "祝 開業" }).type, "unknown");
});
test("계산서: 사업자번호 10자리일 때만 켠다", () => {
  const o = toRestore({ ...base, corp: { name: "한빛", regNo: "1234567890", email: "a@b.kr" } });
  assert.equal(o.buyerType, "corp"); assert.equal(o.corpRegNo, "123-45-67890");
  assert.equal(toRestore({ ...base, corp: { name: "한빛", regNo: "123", email: "" } }).buyerType, undefined);
});
test("깨진 값·모르는 모양은 무시하고, 금액은 받지 않는다", () => {
  assert.equal(read("#corporate"), null); assert.equal(read("#draft=!!!!"), null); assert.equal(read("#draft=AAAAAAAAAAAA"), null);
  assert.equal(toRestore({ ...base, v: 2 }), null); assert.equal(toRestore({ ...base, pc: "<b>" }), null);
  assert.equal("price" in toRestore({ ...base, price: 1 }), false);
});
test("index.html: 상품을 세우기 전에 읽고, 개인정보가 든 # 뒤를 지운다", () => {
  const h = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(h.indexOf("\nhandleAppDraft();") < h.indexOf("\nhandleProductParam();"));
  assert.match(h, /history\.replaceState\(\{\},"",location\.pathname\+location\.search\)/);
});
