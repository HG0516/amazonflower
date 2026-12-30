// 앱 네이버 로그인: 열쇠는 주소에 안 싣고, 처음 값을 아는 앱만 바꿀 수 있다
import assert from "node:assert/strict";
import test from "node:test";
Object.assign(process.env, { NAVER_CLIENT_ID: "cid", NAVER_CLIENT_SECRET: "sec", SUPABASE_URL: "https://project.example.test", SUPABASE_SERVICE_ROLE_KEY: "service-test-key" });
const login = (await import("../api/naver-login.js")).default, callback = (await import("../api/naver-callback.js")).default;
const { openTicket, sealTicket } = await import("../lib/naver-app.mjs");
const N = "3f2b8c1a-1111-4222-8333-444455556666";
const mock = () => ({ h: {}, setHeader(k, v) { this.h[k.toLowerCase()] = v; }, status(c) { this.c = c; return this; }, json(v) { this.b = v; return this; }, send(v) { this.b = v; return this; }, end() { return this; } });
const real = globalThis.fetch;
const stub = () => { globalThis.fetch = async (u) => { u = String(u);
  if (u.includes("/oauth2.0/token")) return Response.json({ access_token: "t" });
  if (u.includes("/nid/me")) return Response.json({ response: { email: "a@b.c", name: "홍" } });
  if (u.endsWith("/admin/users")) return Response.json({});
  if (u.endsWith("/generate_link")) return Response.json({ action_link: "https://project.example.test/verify?token=SECRET", hashed_token: "HASHKEY" });
  throw new Error(u); }; };
test.after(() => { globalThis.fetch = real; });
const cb = async (cookie, q = "code=c&state=abc") => { const r = mock(); await callback({ url: "/api/naver-callback?" + q, headers: { cookie } }, r); return r; };

test("앱 로그인: 값은 쿠키에 두고, 웹 로그인이면 지운다", async () => {
  const a = mock(); await login({ method: "GET", url: "/api/naver-login?app=" + N, headers: {} }, a);
  assert.ok(a.h["set-cookie"].some((c) => c.startsWith("naver_app=" + N + ";") && /HttpOnly; Secure/.test(c)));
  for (const q of ["", "?app=short", "?app=" + encodeURIComponent("a;b".repeat(12))]) { const w = mock(); await login({ method: "GET", url: "/api/naver-login" + q, headers: {} }, w); assert.ok(w.h["set-cookie"].some((c) => /^naver_app=; .*Max-Age=0/.test(c))); }
});
test("콜백 → 표 → 열쇠. 주소에 열쇠가 없다", async () => {
  stub();
  const r = await cb(`naver_state=abc; naver_app=${N}`);
  assert.match(r.h.location, /^kkotanbu:\/\/auth\?ticket=[\w-]+$/); assert.ok(!/HASHKEY|SECRET/.test(r.h.location));
  const ticket = r.h.location.split("ticket=")[1];
  const ok = mock(); await login({ method: "POST", url: "/api/naver-login", headers: {}, body: { nonce: N, ticket } }, ok);
  assert.deepEqual(ok.b, { ok: true, token_hash: "HASHKEY" });
  const no = mock(); await login({ method: "POST", url: "/api/naver-login", headers: {}, body: { nonce: N.replace("3", "4"), ticket } }, no);
  assert.equal(no.c, 401);
});
test("표는 2분만 쓰고, 고친 표는 안 풀린다", () => {
  const t = sealTicket({ secret: "s", nonce: N, hash: "h", now: 1000 });
  assert.equal(openTicket({ secret: "s", nonce: N, ticket: t, now: 100000 }), "h");
  assert.equal(openTicket({ secret: "s", nonce: N, ticket: t, now: 122000 }), null);
  assert.equal(openTicket({ secret: "s", nonce: N, ticket: "A" + t.slice(1, -2) + "zz", now: 2000 }), null);
  assert.equal(openTicket({ secret: "s", nonce: N, ticket: null }), null);
});
test("실패·취소는 앱으로, 웹 로그인은 예전 그대로", async () => {
  stub();
  assert.equal((await cb(`naver_state=zzz; naver_app=${N}`)).h.location, "kkotanbu://auth?error=naver_state");
  assert.equal((await cb(`naver_state=abc; naver_app=${N}`, "error=access_denied")).h.location, "kkotanbu://auth?error=access_denied");
  assert.equal((await cb("naver_state=abc")).h.location, "https://project.example.test/verify?token=SECRET");
});
