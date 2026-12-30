import assert from "node:assert/strict";
import test from "node:test";
import { photoAllowed, sendDeliveredPush } from "../lib/customer-push.mjs";

const UID = "11111111-2222-3333-4444-555555555555", TOK = "ExponentPushToken[abcdefghij]";
const base = { orderId: "AF-1234", path: "AF-1234/1.jpg", bucket: "b", supabaseUrl: "https://db.test", headers: { apikey: "k" } };
function net({ tokens = [{ token: TOK }], push = [{ status: "ok" }], sign = { signedURL: "/object/sign/b/AF-1234/1.jpg?token=t" } } = {}) {
  const calls = [];
  const f = async (url, o = {}) => {
    calls.push({ url, method: o.method || "GET", body: o.body ? JSON.parse(o.body) : null });
    const j = url.includes("exp.host") ? { data: push } : url.includes("/sign/") ? sign : tokens;
    return { ok: true, json: async () => j };
  };
  return { f, calls };
}

test("축하 상품은 사진을 붙이고, 이름과 주소는 싣지 않는다", async () => {
  const { f, calls } = net();
  const r = await sendDeliveredPush({ ...base, order: { user_id: UID, product_label: "축하 난", product_code: "OR-01", recipient_name: "김민수" }, fetchImpl: f });
  assert.equal(r.sent, 1);
  const m = calls.at(-1).body[0];
  assert.equal(m.richContent.image, "https://db.test/storage/v1/object/sign/b/AF-1234/1.jpg?token=t");
  assert.deepEqual(m.data, { orderId: "AF-1234" });
  assert.ok(!JSON.stringify(m).includes("김민수"));
});
test("근조나 이름을 모르는 상품은 글만 보낸다", async () => {
  assert.equal(photoAllowed({ product_label: "근조 3단" }), false);
  assert.equal(photoAllowed({ product_label: "", product_code: "OR-01" }), false);
  const { f, calls } = net();
  await sendDeliveredPush({ ...base, order: { user_id: UID, product_label: "근조바구니" }, fetchImpl: f });
  assert.ok(!calls.some((c) => c.url.includes("/sign/")));
  assert.equal(calls.at(-1).body[0].richContent, undefined);
});
test("비회원과 앱 없는 회원에게는 보내지 않고, 지운 앱은 뺀다", async () => {
  const a = net(); assert.equal((await sendDeliveredPush({ ...base, order: { user_id: null }, fetchImpl: a.f })).reason, "guest"); assert.equal(a.calls.length, 0);
  const b = net({ tokens: [] }); assert.equal((await sendDeliveredPush({ ...base, order: { user_id: UID }, fetchImpl: b.f })).reason, "no_token");
  const c = net({ push: [{ status: "error", details: { error: "DeviceNotRegistered" } }] });
  await sendDeliveredPush({ ...base, order: { user_id: UID, product_label: "근조" }, fetchImpl: c.f });
  assert.equal(c.calls.at(-1).method, "DELETE");
  assert.equal((await sendDeliveredPush({ ...base, order: { user_id: UID }, fetchImpl: async () => { throw new Error("x"); } })).sent, 0);
});
