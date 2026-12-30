// 거래명세서·계산서 목록 엑셀(corp-excel.js)과 그 달 주문을 주는 서버(/api/admin corp month)
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
await import("../corp-excel.js");
const X = globalThis.AF_CORP_EXCEL;
const read = (f) => fs.readFileSync(new URL("../" + f, import.meta.url), "utf8");
let n = 0;
const o = (x) => ({ order_id: (x.payment_method && x.payment_method !== "MANUAL_BANK" ? "AF" : "AFB") + ++n, status: "delivered", created_at: "2026-12-10T03:00:00Z", product_label: "축하 보통", amount: 49000, payment_method: "MANUAL_BANK", corp_name: "(주)한빛", corp_regno: "123-45-67890", ...x });

test("한국 날짜로 달을 자르고, 돈이 안 들어왔거나 취소된 주문은 뺀다", () => {
  const list = X.monthOrders([o({ created_at: "2026-11-30T15:00:00Z" }), o({ created_at: "2026-12-31T15:00:00Z" }), o({ created_at: "2026-12-31T14:59:00Z" }),
    ...["canceled", "awaiting_deposit", "expired", "gift_wait"].map((status) => o({ status })), o({ cancel_requested_at: "x" }), o({ corp_name: null })], "2026-12");
  assert.deepEqual(list.map((x) => X.kst(x.created_at)), ["2026-12-01", "2026-12-31"]);
});
test("사업자번호로 묶고 상호는 최근 것, 결제 금액이 있으면 그 값", () => {
  const g = X.groupCorps([o({}), o({ corp_regno: "1234567890", corp_name: "한빛 주식회사", paid_amount: 45000, corp_ceo: "김한빛" })]);
  assert.equal(g.length, 1); assert.deepEqual([g[0].name, g[0].ceo, g[0].sum, g[0].regno], ["한빛 주식회사", "김한빛", 94000, "1234567890"]);
});
test("계산서에서 빼는 까닭", () => {
  const why = (x) => X.skipReason(o(x));
  assert.equal(why({}), ""); assert.equal(why({ payment_method: "가상계좌" }), ""); assert.equal(why({ payment_method: "계좌이체" }), "");
  assert.match(why({ payment_method: "카드" }), /카드전표/); assert.match(why({ payment_method: "간편결제" }), /카드전표/);
  assert.match(why({ order_id: "AF1", payment_method: null }), /결제 방법/); assert.match(why({ product_label: "축하 쌀화환10KG" }), /과세/);
  assert.match(why({ invoice_issued: true }), /이미/); assert.match(why({ corp_regno: "12" }), /사업자번호/);
});
test("품목은 네 줄까지, 합계는 그대로, 작성일자는 말일", () => {
  const p = X.invoicePlan(["가", "나", "다", "라", "마", "가"].map((product_label, i) => o({ product_label, amount: product_label === "가" ? 10000 : 1000 * (i + 1) })).concat(o({ payment_method: "카드" })), "2026-12");
  assert.equal(p.date, "2026-12-31"); assert.equal(p.skip.length, 1);
  const c = p.corps[0]; assert.equal(c.items.length, 4); assert.equal(c.items[0].qty, 2); assert.equal(c.items[3].name, "그 외 2건");
  assert.equal(c.items.reduce((s, i) => s + i.sum, 0), c.sum);
  assert.equal(X.invoicePlan([], "2028-02").date, "2028-02-29");
});
test("공급자 정보가 푸터와 견적서와 같다", () => {
  for (const f of ["footer.js", "quote.html"]) for (const v of [X.SUP.bizNo, X.SUP.owner, "169-165982-04-025"]) assert.ok(read(f).includes(v), f + " " + v);
});
test("서버: 사장님만, 그 달만", () => {
  const s = read("api/admin.js").split('body.action === "month"')[1].split("계산서 발행완료 표시")[0];
  assert.match(s, /auth\.role !== "owner"/); assert.match(s, /created_at=gte\./); assert.match(s, /created_at=lt\./);
});
test("안내 메일: 이메일이 하나일 때만 받는 사람을 채운다", () => {
  const mail = (...e) => X.statementMail(X.groupCorps(e.map((corp_email) => o({ corp_email })))[0], "2026-12");
  const m = mail("A@x.kr", "a@x.kr"); assert.equal(m.to, "a@x.kr"); assert.match(m.body, /주문 2건, 합계 98,000원/); assert.match(m.subject, /12월 거래명세서/);
  assert.deepEqual([mail("a@x.kr", "b@y.kr").to, mail("a@x.kr", "b@y.kr").many], ["", true]); assert.equal(mail("").to, "");
});
