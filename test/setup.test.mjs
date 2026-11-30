// 설정 점검(10/7) — 키를 넣기 전에 코드 쪽을 먼저 맞춰 둔 것.
//  - 판정(lib/setup-status.mjs): 값은 절대 안 내보내고 있다/없다만
//  - 배송 사진: 문자 키가 없으면 PHOTO_NOTICE_MODE 를 안 넣어도 '직접 전달'(텔레그램에 손님 링크)
//  - 관리자 설정 점검·시험 문자(api/admin.js resource "setup"), 공개 확인(api/order-meta ?setup=1)
import assert from "node:assert/strict";
import test from "node:test";

import { setupStatus, publicSetup, photoNoticeEffective, smsConfigured } from "../lib/setup-status.mjs";
import { refreshGuestAccessAndNotify } from "../api/order-photo.js";
import admin from "../api/admin.js";
import orderMeta from "../api/order-meta.js";

const SECRETS = {
  SOLAPI_API_KEY: "NCSKEYVALUE123", SOLAPI_API_SECRET: "SECRETVALUE456", SOLAPI_SENDER: "031-314-3003",
  OWNER_PHONE_1: "010-1234-5678", OWNER_PHONE_2: "", ADMIN_PASSWORD: "pw-should-not-leak",
  TELEGRAM_BOT_TOKEN: "tg-token", TELEGRAM_CHAT_ID: "chat", KAKAO_JS_KEY: "0123456789abcdef0123456789abcdef",
  VAPID_PRIVATE_KEY: "vapid-private", NAVER_CLIENT_ID: "nid", NAVER_CLIENT_SECRET: "nsecret",
  ADMIN_OWNER_IDS: "uuid-a, uuid-b", PAYMENT_INTENTS_REQUIRED: "1", TRANSFER_ENABLED: "1",
};

function withEnv(values, fn) {
  return async () => {
    const keys = new Set([...Object.keys(values), ...Object.keys(SECRETS), "PHOTO_NOTICE_MODE", "PUBLIC_BASE_URL", "SUPABASE_URL",
      "SUPABASE_SERVICE_ROLE_KEY", "ADMIN_AUTH_MODE", "BANK_TRANSFER_ENABLED", "VIRTUAL_ACCOUNT_ENABLED", "LIVE_PRICING", "ADMIN_STAFF_IDS"]);
    const old = Object.fromEntries([...keys].map((k) => [k, process.env[k]]));
    const oldFetch = globalThis.fetch;
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, values);
    try { await fn(); } finally {
      globalThis.fetch = oldFetch;
      for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  };
}
function mockRes() {
  return {
    headers: {}, statusCode: 200, body: undefined,
    setHeader(n, v) { this.headers[String(n).toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(v) { this.body = v; return this; },
    send(v) { this.body = v; return this; },
    end() { return this; },
  };
}

test("setupStatus: 있다/없다만 — 키·번호·비밀번호 값은 어디에도 안 나온다", () => {
  const s = setupStatus(SECRETS);
  const text = JSON.stringify(s) + JSON.stringify(publicSetup(SECRETS));
  for (const v of ["NCSKEYVALUE123", "SECRETVALUE456", "0313143003", "031-314-3003", "01012345678", "010-1234-5678", "pw-should-not-leak", "tg-token", "0123456789abcdef", "vapid-private", "nsecret", "uuid-a"]) {
    assert.equal(text.includes(v), false, `값이 새면 안 됨: ${v}`);
  }
  assert.equal(s.sms.ready, true);
  assert.equal(s.sms.ownerPhones, 1);
  assert.equal(s.admin.ownerIds, 2);
  assert.equal(s.admin.mode, "dual");
  assert.equal(s.admin.password, true);
  assert.equal(s.payment.intentsRequired, true);
  assert.equal(s.kakaoShare, true);
  assert.equal(s.push.vapid, true);
  assert.deepEqual(publicSetup(SECRETS), { sms: true, photoNotice: "sms", kakaoShare: true, transfer: true, bankTransfer: false, gift: false });
  const empty = setupStatus({});
  assert.equal(empty.sms.ready, false);
  assert.equal(empty.photoNotice.effective, "manual");
  assert.equal(empty.kakaoShare, false);
  assert.equal(setupStatus({ KAKAO_JS_KEY: "not-a-key" }).kakaoShare, false);
});

test("photoNoticeEffective: 키 없으면 직접 전달, 있으면 문자, 스위치가 이긴다", () => {
  assert.equal(photoNoticeEffective({}), "manual");
  assert.equal(photoNoticeEffective({ SOLAPI_API_KEY: "k", SOLAPI_API_SECRET: "s", SOLAPI_SENDER: "0313143003" }), "sms");
  assert.equal(photoNoticeEffective({ SOLAPI_API_KEY: "k", SOLAPI_API_SECRET: "s" }), "manual", "발신번호가 없으면 문자 못 보냄");
  assert.equal(photoNoticeEffective({ PHOTO_NOTICE_MODE: "manual", SOLAPI_API_KEY: "k", SOLAPI_API_SECRET: "s", SOLAPI_SENDER: "1" }), "manual");
  assert.equal(photoNoticeEffective({ PHOTO_NOTICE_MODE: "solapi" }), "sms");
  assert.equal(smsConfigured({ SOLAPI_API_KEY: "k", SOLAPI_API_SECRET: "s", SOLAPI_SENDER: "---" }), false);
});

test("배송 사진: 문자 키가 없고 PHOTO_NOTICE_MODE 도 없으면 실패 대신 사장님께 손님 링크", withEnv({
  PUBLIC_BASE_URL: "https://floweranbu.example.test", TELEGRAM_BOT_TOKEN: "telegram-test", TELEGRAM_CHAT_ID: "chat-test",
}, async () => {
  let solapiCalls = 0;
  const telegram = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const body = options.body ? JSON.parse(options.body) : {};
    if (url.pathname === "/rest/v1/rpc/claim_order_photo_notice") return Response.json([{ result: "claimed", lease_until: body.p_lease_until }]);
    if (url.pathname === "/rest/v1/rpc/finish_order_photo_notice") {
      assert.equal(body.p_notice_status, "skipped");
      assert.equal(body.p_error, "manual_mode");
      return Response.json([{ result: "finished", lease_until: null }]);
    }
    if (url.hostname === "api.solapi.com") { solapiCalls++; return Response.json({}); }
    if (url.hostname === "api.telegram.org") { telegram.push(body.text || ""); return Response.json({ ok: true }); }
    throw new Error(`unexpected fetch ${url}`);
  };
  const oid = "AF-20990101-PHOTO-AUTO";
  const result = await refreshGuestAccessAndNotify({
    order: { sender_phone: "01012345678" }, oid, path: `${oid}/photo.jpg`,
    supabaseUrl: "https://project.example.test", serviceKey: "service-test-key",
  });
  assert.equal(result.status, "skipped");
  assert.equal(solapiCalls, 0);
  assert.equal(telegram.length, 1, "실패 경고 없이 링크 안내 한 통만");
  assert.match(telegram[0], /고객 전달 필요[\s\S]*delivery-photo\.html#t=/);
  assert.ok(result.guestToken);
}));

const ADMIN_ENV = {
  SUPABASE_URL: "https://project.example.test", SUPABASE_SERVICE_ROLE_KEY: "service-test-key",
  ADMIN_PASSWORD: "legacy-pw", ADMIN_AUTH_MODE: "dual", ADMIN_OWNER_IDS: "owner-uid",
};
const adminReq = (body) => ({ method: "POST", url: "/api/admin", headers: { authorization: "Bearer owner-token" }, body });
// Supabase 로그인 확인(/auth/v1/user)만 대신 답하고 나머지는 그 시험의 fetch 로
const asOwner = (fn) => async (input, options = {}) => {
  if (String(input).includes("/auth/v1/user")) {
    const ok = String(options.headers && options.headers.Authorization) === "Bearer owner-token";
    return ok ? Response.json({ id: "owner-uid", email: "owner@example.test" }) : new Response("{}", { status: 401 });
  }
  return fn(input, options);
};

test("관리자 설정 점검: 대표 관리자만, 값 없이 상태만", withEnv({ ...ADMIN_ENV, SOLAPI_API_KEY: "NCSKEYVALUE123" }, async () => {
  globalThis.fetch = asOwner(async () => new Response(null, { status: 201 }));   // 감사 기록
  const res = mockRes();
  await admin(adminReq({ resource: "setup", action: "check" }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.setup.sms.apiKey, true);
  assert.equal(res.body.setup.sms.ready, false);
  assert.equal(res.body.me.role, "owner");
  assert.equal(JSON.stringify(res.body).includes("NCSKEYVALUE123"), false);
  assert.equal(JSON.stringify(res.body).includes("legacy-pw"), false);
  const denied = mockRes();
  await admin({ method: "POST", url: "/api/admin", headers: {}, body: { resource: "setup", action: "check", password: "wrong" } }, denied);
  assert.equal(denied.statusCode, 401);
  // 10/18: 맞는 예전 비밀번호도 dual 모드에서 더는 안 열린다
  const legacy = mockRes();
  await admin({ method: "POST", url: "/api/admin", headers: {}, body: { resource: "setup", action: "check", password: "legacy-pw" } }, legacy);
  assert.equal(legacy.statusCode, 401, "예전 비밀번호 경로는 닫혔다");
}));

test("시험 문자: 사장님 번호로 한 통, 번호 없으면 400", withEnv({
  ...ADMIN_ENV, SOLAPI_API_KEY: "k", SOLAPI_API_SECRET: "s", SOLAPI_SENDER: "0313143003", OWNER_PHONE_1: "010-1234-5678",
}, async () => {
  const sent = [];
  globalThis.fetch = asOwner(async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "api.solapi.com") {
      assert.match(options.headers.Authorization, /^HMAC-SHA256 apiKey=k, date=\S+, salt=[a-f0-9]{64}, signature=[a-f0-9]{64}$/);
      sent.push(JSON.parse(options.body).messages);
      return Response.json({ groupInfo: { count: { registeredSuccess: 1, registeredFailed: 0 } } });
    }
    return new Response(null, { status: 201 });
  });
  const res = mockRes();
  await admin(adminReq({ resource: "setup", action: "sms-test" }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0].to, "01012345678");
  assert.equal(sent[0][0].from, "0313143003");
  assert.match(sent[0][0].text, /시험 문자/);
  delete process.env.OWNER_PHONE_1;
  const res2 = mockRes();
  await admin(adminReq({ resource: "setup", action: "sms-test" }), res2);
  assert.equal(res2.statusCode, 400);
  assert.equal(sent.length, 1);
}));

test("공개 확인 /api/order-meta?setup=1: 손님 기능 켜짐만, 보안 설정·값은 없음", withEnv({ ...SECRETS }, async () => {
  const res = mockRes();
  await orderMeta({ method: "GET", url: "/api/order-meta?setup=1", headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ["bankTransfer", "gift", "kakaoShare", "photoNotice", "sms", "transfer"]);
  assert.equal(res.body.sms, true);
  assert.equal(JSON.stringify(res.body).includes("pw-should-not-leak"), false);
}));

test("설정 점검 주문 칸: 마지막 주문·오늘 건수·결제 자동 점검, 실패해도 null", async () => {
  const { opsStatus } = await import("../lib/setup-status.mjs");
  const fake = async (url) => {
    const u = String(url);
    if (u.includes("order=created_at.desc")) return new Response(JSON.stringify([{ created_at: "2026-11-02T03:00:00Z" }]), { status: 200 });
    if (u.includes("created_at=gte.")) return new Response("[]", { status: 200, headers: { "content-range": "0-0/4" } });
    if (u.includes("first_bundle_runtime")) return new Response(JSON.stringify([{ last_success_at: "2026-11-02T10:00:00Z", last_error: null }]), { status: 200 });
    throw new Error("unexpected " + u);
  };
  const out = await opsStatus({ supabaseUrl: "https://x", serviceKey: "k", fetchImpl: fake, now: new Date("2026-11-02T12:00:00Z") });
  assert.deepEqual(out, { lastOrderAt: "2026-11-02T03:00:00Z", todayOrders: 4, reconcileOkAt: "2026-11-02T10:00:00Z", reconcileError: null });
  const broken = await opsStatus({ supabaseUrl: "https://x", serviceKey: "k", fetchImpl: async () => { throw new Error("down"); } });
  assert.deepEqual(broken, { lastOrderAt: null, todayOrders: null, reconcileOkAt: null, reconcileError: null });
});

test("결제 키는 실제·시험 여부만 보여 주고 값은 안 낸다", () => {
  assert.equal(setupStatus({ TOSS_SECRET_KEY: "live_sk_abc" }).tossMode, "live");
  assert.equal(setupStatus({ TOSS_SECRET_KEY: "test_sk_abc" }).tossMode, "test");
  assert.equal(setupStatus({}).tossMode, "none");
  assert.equal(JSON.stringify(setupStatus({ TOSS_SECRET_KEY: "live_sk_abc" })).includes("live_sk_abc"), false);
});

// ── 11/30 카카오 알림톡: 발신 프로필 + 템플릿 ID 가 있으면 알림톡, 없으면 지금처럼 문자 ──
import { sendTransactionalText, alimtalkFor } from "../lib/solapi.mjs";
import { alimtalkConfigured } from "../lib/setup-status.mjs";

const ATA_KEYS = { SOLAPI_API_KEY: "k", SOLAPI_API_SECRET: "s" };
async function capture(env, alimtalk) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body).messages[0]);
    return new Response(JSON.stringify({ groupInfo: { count: { registeredSuccess: 1, registeredFailed: 0 } } }), { status: 200 });
  };
  const r = await sendTransactionalText({ to: "010-1234-5678", text: "[꽃안부] 배송을 완료했습니다.", alimtalk, env, fetchImpl });
  return { r, m: sent[0] };
}

test("알림톡: 템플릿이 준비되면 ATA 로, 발신번호가 있으면 문자 대신 보내기 켬", async () => {
  const env = { ...ATA_KEYS, SOLAPI_SENDER: "0313143003", SOLAPI_PFID: "KA01PF", SOLAPI_TPL_DELIVERED: "KA01TP" };
  const { r, m } = await capture(env, { key: "DELIVERED", variables: { "#{링크}": "https://floweranbu.co.kr/delivery-photo.html#t=x" } });
  assert.deepEqual(r, { sent: true, type: "ATA" });
  assert.equal(m.type, "ATA");
  assert.equal(m.from, "0313143003");
  assert.deepEqual(m.kakaoOptions, { pfId: "KA01PF", templateId: "KA01TP", variables: { "#{링크}": "https://floweranbu.co.kr/delivery-photo.html#t=x" }, disableSms: false });
  assert.equal(m.text, undefined);
});

test("알림톡: 발신번호가 없어도 알림톡은 가고 문자 대신 보내기는 끈다", async () => {
  const { r, m } = await capture({ ...ATA_KEYS, SOLAPI_PFID: "KA01PF", SOLAPI_TPL_DELIVERED: "KA01TP" }, { key: "DELIVERED", variables: {} });
  assert.equal(r.sent, true);
  assert.equal(m.from, undefined);
  assert.equal(m.kakaoOptions.disableSms, true);
});

test("알림톡: 템플릿 ID 가 없으면 지금처럼 문자, 문자 키도 없으면 보내지 않는다", async () => {
  const sms = await capture({ ...ATA_KEYS, SOLAPI_SENDER: "0313143003", SOLAPI_PFID: "KA01PF" }, { key: "DELIVERED", variables: {} });
  assert.equal(sms.m.type, "SMS");
  assert.equal(sms.m.kakaoOptions, undefined);
  const none = await capture({ ...ATA_KEYS, SOLAPI_PFID: "KA01PF" }, { key: "DELIVERED", variables: {} });
  assert.deepEqual(none.r, { sent: false, reason: "env_missing" });
  assert.equal(none.m, undefined);
  assert.equal(alimtalkFor("DELIVERED", { SOLAPI_TPL_DELIVERED: "x" }), null);
});

test("설정 점검: 알림톡 준비 여부, 배송 사진은 알림톡만 있어도 자동 발송", () => {
  const env = { ...ATA_KEYS, SOLAPI_PFID: "KA01PF", SOLAPI_TPL_DELIVERED: "KA01TP" };
  assert.equal(alimtalkConfigured("DELIVERED", env), true);
  assert.equal(alimtalkConfigured("DELIVERED", { ...env, SOLAPI_PFID: "" }), false);
  assert.equal(photoNoticeEffective(env), "sms");
  assert.equal(photoNoticeEffective({ ...env, PHOTO_NOTICE_MODE: "manual" }), "manual");
  assert.deepEqual(setupStatus(env).alimtalk, { profile: true, delivered: true });
  assert.ok(!JSON.stringify(setupStatus(env)).includes("KA01TP"));
});
