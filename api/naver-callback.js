// api/naver-callback.js
// 네이버 인증 콜백 — code로 네이버 프로필(email) 받아 Supabase 사용자를 만들고,
// '매직링크(action_link)'로 리다이렉트해 정식 Supabase 세션을 발급한다(브라우저가 따라가며 #access_token 수신).
// 필요한 env: NAVER_CLIENT_ID, NAVER_CLIENT_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// Supabase Authentication > URL Configuration 의 Redirect URLs 에 사이트 주소가 있어야 함.

import { APP_RETURN, readAppCookie, sealTicket } from "../lib/naver-app.mjs";

export const config = { runtime: "nodejs" };

function page(res, status, title, sub) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(status).send(
    `<!doctype html><html lang="ko"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1"><title>네이버 로그인 — 꽃안부</title></head>`
    + `<body style="font-family:-apple-system,'Apple SD Gothic Neo',sans-serif;background:#f7f4ee;color:#1f1d18;min-height:100vh;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;margin:0;">`
    + `<div><div style="font-size:48px;">🌸</div><h2 style="margin:14px 0 6px;font-size:19px;">${title}</h2>`
    + `<p style="color:#5a564d;font-size:14px;">${sub || ""}</p>`
    + `<a href="/" style="display:inline-block;margin-top:18px;color:#2d4a38;font-weight:700;">홈으로</a></div></body></html>`
  );
}

// 실패는 자체 화면 대신 사이트로 #error=… 를 달아 돌려보낸다(10/18) — auth.js 가 이유를 보여 주고 사장님 텔레그램에 보고한다.
// 예전엔 이 파일의 오류 화면만 떠서 네이버 실패는 아무도 몰랐다.
const CLEAR = ["naver_state=; Path=/; Max-Age=0", "naver_return=; Path=/; Max-Age=0", "naver_app=; Path=/; Max-Age=0"];
function fail(res, base, ret, code, desc) {
  res.setHeader("Set-Cookie", CLEAR);
  // 앱에서 연 로그인은 앱으로 돌려보낸다(까닭은 정해진 코드만)
  if (ret === APP_RETURN) { res.setHeader("Location", `${APP_RETURN}?error=${encodeURIComponent(code)}`); return res.status(302).end(); }
  res.setHeader("Location", `${base}${ret || "/"}#error=${encodeURIComponent(code)}&error_description=${encodeURIComponent(desc || "")}`);
  return res.status(302).end();
}

export default async function handler(req, res) {
  const CLIENT_ID = process.env.NAVER_CLIENT_ID;
  const CLIENT_SECRET = process.env.NAVER_CLIENT_SECRET;
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const base = process.env.PUBLIC_BASE_URL || "https://floweranbu.co.kr";
  if (!CLIENT_ID || !CLIENT_SECRET || !SUPABASE_URL || !SERVICE_KEY) {
    return page(res, 503, "네이버 로그인 미설정", "관리자에게 문의해주세요.");
  }

  let code = "", state = "", nerr = "", ndesc = "";
  try {
    const u = new URL(req.url, "http://localhost");
    code = u.searchParams.get("code") || "";
    state = u.searchParams.get("state") || "";
    nerr = u.searchParams.get("error") || "";
    ndesc = u.searchParams.get("error_description") || "";
  } catch (e) {}

  const cookie = req.headers.cookie || "";
  // 로그인 전에 있던 자리(naver-login 이 쿠키에 둠) — 사이트 안 경로만 믿는다
  let ret = "";
  try { const rm = cookie.match(/naver_return=([^;]*)/); ret = rm ? decodeURIComponent(rm[1]) : ""; } catch (e) { ret = ""; }
  if (!/^\/(?!\/)[A-Za-z0-9._~\-\/?=&%]{0,200}$/.test(ret) || /^\/api\//.test(ret)) ret = "";

  const nonce = readAppCookie(cookie);
  if (nonce) ret = APP_RETURN;

  // 네이버가 돌려준 오류(취소·검수 전 미등록 계정 등)
  if (nerr) return fail(res, base, ret, nerr === "access_denied" ? "access_denied" : "naver_" + nerr.slice(0, 40), ndesc.slice(0, 200));
  // CSRF: 쿠키 state 대조. 쿠키가 없으면 대개 로그인 창이 다른 브라우저(앱 전환)에서 돌아온 것.
  const cm = cookie.match(/naver_state=([a-f0-9]+)/);
  if (!code || !state || !cm || cm[1] !== state) {
    return fail(res, base, ret, "naver_state", cm ? "state mismatch" : "state cookie missing");
  }

  try {
    // 1) code → 네이버 access_token
    const tokenUrl = "https://nid.naver.com/oauth2.0/token"
      + `?grant_type=authorization_code&client_id=${encodeURIComponent(CLIENT_ID)}`
      + `&client_secret=${encodeURIComponent(CLIENT_SECRET)}&code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    const tr = await fetch(tokenUrl);
    const token = await tr.json();
    if (!token.access_token) return fail(res, base, ret, "naver_token", String(token.error || "") + " " + String(token.error_description || "").slice(0, 150));

    // 2) 프로필(email, name)
    const pr = await fetch("https://openapi.naver.com/v1/nid/me", { headers: { Authorization: `Bearer ${token.access_token}` } });
    const prof = await pr.json();
    const r = prof && prof.response;
    const email = r && r.email;
    const name = r && (r.name || r.nickname);
    if (!email) return fail(res, base, ret, "naver_no_email", "email not provided" + (r ? "" : " / profile " + String(prof && prof.resultcode || "?")));

    const sbAdmin = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" };

    // 3) Supabase 사용자 생성(이미 있으면 422 — 무시). 이메일 확인됨 처리.
    await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
      method: "POST", headers: sbAdmin,
      body: JSON.stringify({ email: email, email_confirm: true, user_metadata: { name: name || "", provider: "naver" } }),
    }).catch(() => {});

    // 4) 매직링크 생성 → action_link (Supabase verify 후 사이트로 세션과 함께 리다이렉트)
    const gl = await fetch(`${SUPABASE_URL}/auth/v1/admin/generate_link`, {
      method: "POST", headers: sbAdmin,
      body: JSON.stringify({ type: "magiclink", email: email, options: { redirect_to: nonce ? base : base + ret } }),
    });
    const glj = await gl.json().catch(() => ({}));
    const actionLink = glj.action_link || (glj.properties && glj.properties.action_link);
    if (!actionLink) return fail(res, base, ret, "naver_session", String(glj.msg || glj.error_description || glj.error || gl.status).slice(0, 150));

    if (nonce) {
      const hash = glj.hashed_token || (glj.properties && glj.properties.hashed_token);
      if (!hash) return fail(res, base, ret, "naver_session");
      res.setHeader("Set-Cookie", CLEAR);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Location", `${APP_RETURN}?ticket=${sealTicket({ secret: SERVICE_KEY, nonce, hash })}`);
      return res.status(302).end();
    }

    // 5) action_link 로 리다이렉트 → 브라우저가 Supabase verify 거쳐 사이트로(#access_token) → auth.js 가 세션 처리
    res.setHeader("Set-Cookie", CLEAR);
    res.setHeader("Location", actionLink);
    return res.status(302).end();
  } catch (e) {
    return fail(res, base, ret, "naver_exception", String(e && e.message || "").slice(0, 150));
  }
}
