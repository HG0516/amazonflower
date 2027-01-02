// 관리자 앱 서버(lib/admin-app.mjs): 매출 나누기·기간 비교·검수·확인함·알림
import assert from "node:assert/strict";
import test from "node:test";
import { addInbox, channelOf, checkOrder, closeInbox, dispatchNote, handleAdminApp, noteImage, readNote, runAdminPush, salesRange, summarizeMembers, summarizeSales, todoOf, wants } from "../lib/admin-app.mjs";

const NOW = Date.parse("2026-12-30T05:00:00Z"); // 한국 12/30(수) 14:00
const SU = "https://db.example.test", headers = { apikey: "k" };
const o = (x) => ({ order_id: "AF1", status: "new", amount: 10000, created_at: "2026-12-30T01:00:00Z", venue: "어디", ...x });
function fake({ orders = [], files = {}, users = [] } = {}) {
  const push = [];
  const fetchImpl = async (url, init = {}) => {
    const m = init.method || "GET", u = String(url);
    if (u.includes("/object/list/")) { const { prefix } = JSON.parse(init.body); return Response.json(Object.keys(files).filter((k) => k.startsWith(prefix + "/")).map((k) => ({ name: k.slice(prefix.length + 1) }))); }
    if (u.includes("/storage/v1/object/")) {
      const k = u.split("/object/order-photos/")[1];
      if (m === "GET") return k in files ? Response.json(files[k]) : Response.json({ statusCode: "404" }, { status: 400 });
      if (m === "POST") { files[k] = JSON.parse(init.body); return Response.json({}); }
    }
    if (u.includes("/rest/v1/orders")) return Response.json(orders);
    if (u.includes("/auth/v1/admin/users")) return Response.json({ users });
    if (u.startsWith("https://exp.host/")) { const b = JSON.parse(init.body); push.push(...b); return Response.json({ data: b.map((x) => (/gone/.test(x.to) ? { status: "error", details: { error: "DeviceNotRegistered" } } : { status: "ok" })) }); }
    throw new Error("unexpected " + m + " " + u);
  };
  return { ctx: { supabaseUrl: SU, headers, fetchImpl }, files, push };
}

test("들어온 곳: 앱·웹은 꼬리표로, 손으로 적은 주문은 고른 곳으로. 옛 수동 등록은 전화", () => {
  assert.equal(channelOf(o({ utm_source: "app" })), "app");
  assert.equal(channelOf(o({ utm_source: "naver" })), "web");
  assert.equal(channelOf(o({ order_id: "AFB1", referral_source: "kakao" })), "kakao");
  assert.equal(channelOf(o({ order_id: "AFB1", referral_source: "visit" })), "visit");
  assert.equal(channelOf(o({ order_id: "AFB1", referral_source: "phone" })), "phone");
  assert.equal(channelOf(o({ referral_source: "kakao" })), "web"); // 손님이 '어떻게 아셨나요'에 고른 카톡은 웹 주문이다
});
test("기간 비교는 지난 기간의 같은 만큼과. 한국 날짜로 자르고 짧은 달을 넘지 않는다", () => {
  const m = salesRange("month", NOW);
  assert.equal(new Date(m.since).toISOString(), "2026-11-30T15:00:00.000Z");
  assert.equal(new Date(m.prevUntil).toISOString(), "2026-11-30T05:00:00.000Z");
  const mar = salesRange("month", Date.parse("2027-03-31T05:00:00Z"));
  assert.equal(new Date(mar.prevUntil).toISOString(), "2027-02-28T15:00:00.000Z");
  assert.equal(new Date(salesRange("week", NOW).since).toISOString(), "2026-12-27T15:00:00.000Z"); // 월요일
});
test("매출: 취소·입금 대기는 빼고 곳별로 더한다", () => {
  const s = summarizeSales([o({ utm_source: "app", paid_amount: 79000 }), o({ amount: 50000 }), o({ status: "canceled", amount: 1e6 }), o({ status: "awaiting_deposit", amount: 1e6 }), o({ cancel_requested_at: "x", amount: 1e6 }),
    o({ order_id: "AFB2", referral_source: "kakao", amount: 30000, created_at: "2026-11-10T01:00:00Z" })], salesRange("month", NOW));
  assert.deepEqual(s.total, { n: 2, won: 129000 }); assert.deepEqual(s.before, { n: 1, won: 30000 });
  assert.equal(s.channels.find((c) => c.key === "app").won, 79000); assert.equal(s.channels.find((c) => c.key === "kakao").beforeWon, 30000);
});
test("검수: 뒤바뀐 문구·빈 곳·지난 날만 잡고, 멀쩡하면 조용하다", () => {
  assert.deepEqual(checkOrder(o({ product_code: "WC-04", ribbon: "한빛 / 삼가 故人의 冥福을 빕니다", event_date: "2026-12-30" }), NOW), []);
  assert.match(checkOrder(o({ product_code: "WC-04", ribbon: "祝 開業" }), NOW)[0], /축하 문구/);
  assert.match(checkOrder(o({ venue: "", event_date: "2026-12-29" }), NOW).join(), /받는 곳.*받는 날/);
});
test("할 일: 발주·사진·계산서. 취소된 주문은 없다", () => {
  assert.deepEqual(todoOf(o({ corp_name: "한빛" }), NOW), ["order", "invoice"]);
  assert.deepEqual(todoOf(o({ status: "ordered", event_date: "2026-12-30" }), NOW), ["photo"]);
  assert.deepEqual(todoOf(o({ status: "canceled", corp_name: "한빛" }), NOW), []);
});
test("카톡 확인함: 사이트 발주 글은 안 받고, 같은 글은 한 번, 처리하면 원문을 지운다", async () => {
  const f = fake(); const item = { kind: "order", text: "축하화환 하나요 강남 웨딩홀", at: "2026-12-30T04:00:00Z" };
  assert.equal((await addInbox({ item: { text: "근조 일반1호\n고인ㆍ홍길동\n리본ㆍ근조" }, ...f.ctx })).reason, "site_order");
  const a = await addInbox({ item, ...f.ctx }); assert.ok(a.ok);
  assert.equal((await addInbox({ item, ...f.ctx })).dup, true);
  assert.equal((await handleAdminApp({ body: { action: "inbox" }, now: NOW, ...f.ctx }))[1].items.length, 1);
  assert.equal(await closeInbox({ id: a.id, result: "AFB1", ...f.ctx }), true);
  assert.equal((await handleAdminApp({ body: { action: "inbox" }, now: NOW, ...f.ctx }))[1].items.length, 0);
  assert.ok(!JSON.stringify(f.files).includes("강남"));
  assert.equal((await addInbox({ item, ...f.ctx })).dup, true);
  assert.equal(await closeInbox({ id: "../../x", result: "", ...f.ctx }), false);
});
test("말로 받은 주문: 모양이 틀린 값은 비운다", async () => {
  const ask = async () => ({ ok: true, text: '{"product":"근조화환","amount":79000,"date":"내일","time":"11:00","place":"시흥장례식장"}' });
  const r = await readNote("근조화환 7만9천원", { ask, now: NOW });
  assert.equal(r.fields.amount, 79000); assert.equal(r.fields.date, ""); assert.equal(r.fields.sender, "");
  assert.equal((await readNote("근조화환", { ask: async () => ({ ok: false }) })).ok, false);
});
test("캡처 사진으로 주문 초안: 사진이 맞을 때만 읽고, 저장하지 않는다", async () => {
  let got; const ask = async (x) => { got = x; return { ok: true, text: '{"product":"근조화환","amount":0,"recipient":"홍길동"}' }; };
  const image = "data:image/png;base64,iVBORw0KGgoAAAA=";
  const f = fake(), [code, r] = await handleAdminApp({ body: { action: "note", image }, now: NOW, ask, ...f.ctx });
  assert.equal(code, 200); assert.equal(r.fields.recipient, "홍길동"); assert.equal(r.fields.amount, 0);
  assert.equal(got.content[0].source.media_type, "image/png"); assert.equal(Object.keys(f.files).length, 0);
  assert.equal(noteImage("data:image/jpeg;base64,iVBORw0KGgoAAAA="), null); assert.equal(noteImage("https://x/y.png"), null);
  assert.equal(noteImage("data:image/png;base64,iVBOR" + "A".repeat(4_000_000)), null);
  got = null; assert.equal((await readNote("근조화환 하나", { image: "data:text/html;base64,AAAA", ask })).ok, false); assert.equal(got, null);
});
test("한 글에 주문이 둘이면 나눠서 준다", async () => {
  const ask = async () => ({ ok: true, text: '{"orders":[{"product":"축하화환","sender":"가"},{"product":"축하화환","sender":"나","date":"내일"}]}' });
  const r = await readNote("화환 두 개요", { ask, now: NOW });
  assert.equal(r.fields.sender, "가"); assert.equal(r.more.length, 1); assert.equal(r.more[0].sender, "나"); assert.equal(r.more[0].date, "");
});
test("발인 시각은 도착할 날이 아니다", async () => {
  const say = (date, time) => async () => ({ ok: true, text: JSON.stringify({ orders: [{ place: "온고을장례식장 · 발인 12월 10일 06:00", date, time }] }) });
  const a = (await readNote("부고 글", { ask: say("2026-12-10", "06:00"), now: NOW })).fields; assert.equal(a.date + a.time, "");
  const b = (await readNote("부고 글", { ask: say("2026-12-09", "15:00"), now: NOW })).fields; assert.equal(b.date + b.time, "2026-12-0915:00");
});
test("통화 글은 길어도 끝까지 읽는다", async () => {
  let got; await readNote("네 ".repeat(1500) + "칠만구천원이요", { ask: async (x) => { got = x; return { ok: false }; }, now: NOW });
  assert.ok(got.content.includes("칠만구천원이요"));
});
test("꽃집에 보낼 글: 카톡 확인함에 다시 안 쌓이고, 값은 안 들어간다", async () => {
  const text = dispatchNote({ product_label: "근조화환 특", amount: 79000, event_date: "2027-01-05", event_time: "11:00", recipient_name: null, venue: "시흥장례식장 3호실", ribbon: "삼가 고인의 명복을 빕니다", sender_name: "한빛상사", sender_phone: "010-1234-5678" });
  assert.ok(text.includes("1월 5일 11:00")); assert.ok(!/79|1234/.test(text));
  assert.equal((await addInbox({ item: { text }, ...fake().ctx })).reason, "site_order");
});
test("회원: 가입 방법·이번 주·다시 주문", () => {
  const s = summarizeMembers([{ created_at: "2026-12-29T01:00:00Z", providerLabel: "카카오" }, { created_at: "2026-12-01T01:00:00Z", providerLabel: "네이버" }],
    [o({ user_id: "a" }), o({ user_id: "a" }), o({ user_id: "b" }), o({ user_id: "c", status: "canceled" })], NOW);
  assert.equal(s.total, 2); assert.equal(s.week, 1); assert.equal(s.once, 1); assert.equal(s.again, 1); assert.equal(s.days.length, 7);
});
test("알림: 밤에는 급한 것만, 새 회원은 켠 사람만", () => {
  const night = Date.parse("2026-12-30T14:00:00Z");
  assert.equal(wants({}, "order", night), true); assert.equal(wants({}, "photo", night), false); assert.equal(wants({ night: false }, "photo", night), true);
  assert.equal(wants({}, "member", NOW), false); assert.equal(wants({ order: false }, "order", NOW), false);
});
test("알림 보내기: 처음엔 기준만, 다음엔 새 주문 한 통. 이름·주소는 안 싣고 지운 폰은 뺀다", async () => {
  const box = { users: { u1: { tokens: ["ExponentPushToken[aaaaaaaaaaaaaa]", "ExponentPushToken[gonegonegone]"], prefs: {} } } };
  const f = fake({ files: { "state/admin-push.json": box }, orders: [o({ order_id: "AF9", product_label: "호접란", amount: 78000, recipient_name: "홍길동", venue: "서울 어딘가", event_date: "2026-12-31", created_at: "2026-12-30T04:55:00Z" })] });
  assert.equal((await runAdminPush({ now: NOW - 600000, ...f.ctx })).first, true); assert.equal(f.push.length, 0);
  const r = await runAdminPush({ now: NOW, ...f.ctx });
  assert.equal(r.count, 1); assert.equal(f.push[0].body, "호접란 78,000원"); assert.ok(!/홍길동|어딘가/.test(JSON.stringify(f.push)));
  assert.deepEqual(f.files["state/admin-push.json"].users.u1.tokens, ["ExponentPushToken[aaaaaaaaaaaaaa]"]);
  assert.equal((await runAdminPush({ now: NOW + 600000, ...f.ctx })).count, 0);
});
test("알림 켠 폰이 없으면 주문도 읽지 않는다", async () => {
  const f = fake(); assert.equal((await runAdminPush({ now: NOW, ...f.ctx })).off, true);
});
test("알림 설정: 폰 하나는 한 사람에게만, 이상한 주소는 거절", async () => {
  const t = "ExponentPushToken[aaaaaaaaaaaaaa]", f = fake({ files: { "state/admin-push.json": { users: { old: { tokens: [t], prefs: {} } } } } });
  const [c, r] = await handleAdminApp({ body: { action: "push-set", token: t, prefs: { member: true, 이상한것: true } }, userId: "me", now: NOW, ...f.ctx });
  assert.equal(c, 200); assert.equal(r.prefs.member, true); assert.ok(!("이상한것" in r.prefs)); assert.deepEqual(f.files["state/admin-push.json"].users.old.tokens, []);
  assert.equal((await handleAdminApp({ body: { action: "push-set", token: "http://x" }, userId: "me", ...f.ctx }))[0], 400);
});

test("첫 폰 등록과 첫 점검 사이 주문을 한 번만 알리고 재로그인해도 기준을 유지한다", async () => {
  const f = fake({ orders: [o({ order_id: "AF001", status: "ordered", created_at: new Date(NOW + 1000).toISOString() })] });
  const register = now => handleAdminApp({ ...f.ctx, now, userId: "me", body: { action: "push-set", token: "ExponentPushToken[aaaaaaaaaaaaaa]" } });
  assert.equal((await register(NOW))[0], 200);
  assert.equal((await register(NOW + 2000))[1].phones, 1);
  await runAdminPush({ ...f.ctx, now: NOW + 3000 });
  await runAdminPush({ ...f.ctx, now: NOW + 4000 });
  assert.equal(f.push.length, 1);
  assert.equal(f.push[0].data.admin, "/admin/order/AF001");
});

test("대표 주문 검색은 띄어쓰기와 영문 대소문자를 무시하고 연락처를 제외한다", async () => {
  const f = fake({ orders: Array.from({length: 31}, (_, i) => o({order_id:"AFTEST"+i, sender_name:"가나다", recipient_name:"마바사", venue:"가든 홀", address:"서울 강남", sender_phone:"private"})) });
  const search = (query, offset) => handleAdminApp({ ...f.ctx, userId:"owner", now:NOW, body:{action:"search", query, offset} });
  for (const query of ["afTest", "가 나다", "마바", "가든홀", "서울강남"]) {
    const [code, result] = await search(query);
    assert.equal(code, 200);
    assert.equal(result.total, 31);
    assert.equal(result.items.length, 30);
    assert.equal(JSON.stringify(result).includes("private"), false);
    assert.equal((await search(query, 30))[1].items.length, 1);
  }
  assert.equal((await search("  "))[0], 400);
  assert.equal((await search("private"))[1].total, 0);
});
