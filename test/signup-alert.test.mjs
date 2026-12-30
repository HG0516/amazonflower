// 새 회원 알림(lib/signup-alert.mjs): 처음엔 기준만, 그 뒤 새 가입만 한 통, 이름·이메일은 안 보낸다, 못 보내면 기준 그대로.
import test from "node:test";
import assert from "node:assert/strict";
import { runSignupAlert, signupText } from "../lib/signup-alert.mjs";

const SU = "https://db.example.test";
const env = { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "c" };
const NOW = Date.parse("2026-12-03T09:30:00Z");
const u = (iso, provider, extra = {}) => ({ created_at: iso, email: "secret@example.com", app_metadata: { provider }, user_metadata: { name: "홍길동" }, ...extra });

function fake({ state, users, tgOk = true }) {
  const log = { saved: [], tg: [] };
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith("/state/signup-alert.json") && (init.method || "GET") === "GET") return state ? Response.json(state) : new Response("", { status: 404 });
    if (url.endsWith("/state/signup-alert.json")) { log.saved.push(JSON.parse(init.body)); return new Response("{}"); }
    if (url.includes("/auth/v1/admin/users")) return Response.json({ users });
    if (url.startsWith("https://api.telegram.org/")) { log.tg.push(JSON.parse(init.body)); return new Response("{}", { status: tgOk ? 200 : 500 }); }
    throw new Error("unexpected " + url);
  };
  return { fetchImpl, log };
}

test("처음 돌 때는 기준만 잡고 보내지 않는다", async () => {
  const f = fake({ state: null, users: [u("2026-12-01T00:00:00Z", "kakao")] });
  const r = await runSignupAlert({ supabaseUrl: SU, serviceKey: "k", env, fetchImpl: f.fetchImpl, now: NOW });
  assert.equal(r.first, true);
  assert.equal(f.log.tg.length, 0);
  assert.equal(f.log.saved[0].last, "2026-12-03T09:30:00.000Z");
});

test("지난번 뒤 가입만 모아 가입 방법·전체 수로 저녁에 한 통. 이름·이메일은 없다", async () => {
  const f = fake({ state: { last: "2026-12-03T02:30:00Z" }, users: [u("2026-12-03T02:00:00Z", "kakao"), u("2026-12-03T02:40:00Z", "kakao"), u("2026-12-03T02:50:00Z", "", { user_metadata: { provider: "naver" } })] });
  const r = await runSignupAlert({ supabaseUrl: SU, serviceKey: "k", env, fetchImpl: f.fetchImpl, now: NOW });
  assert.equal(r.count, 2);
  assert.equal(f.log.tg.length, 1);
  assert.equal(f.log.tg[0].disable_notification, false);
  const t = f.log.tg[0].text;
  assert.equal(t, "🙋 새 회원 2명 (카카오 1, 네이버 1)\n전체 3명");
  assert.ok(!/secret@|홍길동/.test(t));
  assert.equal(f.log.saved.length, 1);
});

test("새 가입이 없으면 보내지 않고, 못 보냈으면 기준을 안 옮긴다", async () => {
  const none = fake({ state: { last: "2026-12-03T02:30:00Z" }, users: [u("2026-12-01T00:00:00Z", "kakao")] });
  await runSignupAlert({ supabaseUrl: SU, serviceKey: "k", env, fetchImpl: none.fetchImpl, now: NOW });
  assert.equal(none.log.tg.length, 0);
  const fail = fake({ state: { last: "2026-12-03T02:30:00Z" }, users: [u("2026-12-03T02:40:00Z", "kakao")], tgOk: false });
  const r = await runSignupAlert({ supabaseUrl: SU, serviceKey: "k", env, fetchImpl: fail.fetchImpl, now: NOW });
  assert.equal(r.ok, false);
  assert.equal(fail.log.saved.length, 0);
});

test("몇 명이든 두 줄", () => {
  const many = Array.from({ length: 6 }, (_, i) => u(`2026-12-03T02:4${i}:00Z`, "kakao"));
  assert.equal(signupText(many, 40), "🙋 새 회원 6명 (카카오 6)\n전체 40명");
});

test("점검 상태 조회 오류와 깨진 회원 응답은 기준을 옮기지 않는다", async () => {
  for (const state of [new Response("", {status:503}), Response.json({}), Response.json({last:"2026-12-03T02:30:00Z"})]) {
    const writes = [];
    const fetchImpl = async (url, init) => {
      if (init.method === "POST") writes.push(url);
      return url.endsWith("signup-alert.json") ? state : Response.json({});
    };
    const out = await runSignupAlert({supabaseUrl: SU, serviceKey:"k", env, fetchImpl, now:NOW});
    assert.equal(out.ok, false);
    assert.equal(writes.length, 0);
  }
});

test("천 명을 넘어도 다음 페이지의 새 회원을 한 번만 알린다", async () => {
  const f = fake({state:{last:"2026-12-03T02:30:00Z"}});
  const older = Array.from({length:1000}, (_,i)=>u("2026-12-01T00:00:00Z","email",{id:String(i)}));
  const fetchImpl = async (url, init) => {
    if (url.includes("users?page=1")) return Response.json({users:older});
    if (url.includes("users?page=2")) return Response.json({users:[older[999],u("2026-12-03T02:55:00Z","google",{id:"new"})]});
    return f.fetchImpl(url,init);
  };
  const out = await runSignupAlert({supabaseUrl:SU, serviceKey:"k", env, fetchImpl, now:NOW});
  assert.equal(out.count,1);
  assert.match(f.log.tg[0].text,/구글 1\)\n전체 1001명/);
});

test("저녁이 아니거나 오늘 이미 보냈으면 회원 목록도 안 읽고, 기준도 그대로 둔다", async () => {
  const users = [u("2026-12-03T02:40:00Z", "kakao")];
  for (const [state, now] of [[{ last: "2026-12-03T02:30:00Z" }, Date.parse("2026-12-03T05:00:00Z")], [{ last: "2026-12-03T02:30:00Z", day: "2026-12-03" }, NOW]]) {
    const f = fake({ state, users });
    const r = await runSignupAlert({ supabaseUrl: SU, serviceKey: "k", env, fetchImpl: f.fetchImpl, now });
    assert.equal(r.waiting, true); assert.equal(f.log.tg.length, 0); assert.equal(f.log.saved.length, 0);
  }
});
test("보낸 날을 적어 같은 저녁에 두 번 안 보낸다", async () => {
  const f = fake({ state: { last: "2026-12-03T02:30:00Z" }, users: [u("2026-12-03T02:40:00Z", "kakao")] });
  await runSignupAlert({ supabaseUrl: SU, serviceKey: "k", env, fetchImpl: f.fetchImpl, now: NOW });
  assert.equal(f.log.saved[0].day, "2026-12-03");
});
