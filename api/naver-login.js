// api/naver-login.js
// 네이버 로그인 시작 — 네이버 인증 페이지로 보낸다. (Supabase는 네이버 미지원이라 백엔드로 직접 처리)
// 필요한 env: NAVER_CLIENT_ID. 콜백은 /api/naver-callback.
// 네이버 개발자센터 Callback URL: https://floweranbu.co.kr/api/naver-callback

import crypto from "node:crypto";
import { APP_NONCE, openTicket } from "../lib/naver-app.mjs";

export const config = { runtime: "nodejs" };

export default async function handler(req, res) {
  const CLIENT_ID = process.env.NAVER_CLIENT_ID;
  const base = process.env.PUBLIC_BASE_URL || "https://floweranbu.co.kr";
  // 앱: 콜백에서 받은 표를 로그인 열쇠로 바꾼다(lib/naver-app.mjs). 열쇠는 주소에 싣지 않는다.
  if (req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    let b = req.body;
    if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = null; } }
    const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const hash = secret && b ? openTicket({ secret, nonce: b.nonce, ticket: b.ticket }) : null;
    return hash ? res.status(200).json({ ok: true, token_hash: hash }) : res.status(401).json({ error: "로그인 시간이 지났어요. 다시 눌러 주세요." });
  }
  // 프런트가 '네이버 버튼을 보여줄지' 판단하려고 부르는 상태 확인(리다이렉트 없이 JSON만).
  let checkOnly = false;
  try { checkOnly = !!new URL(req.url, "http://localhost").searchParams.get("check"); } catch (e) {}
  if (checkOnly) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=60");
    return res.status(200).send(JSON.stringify({ configured: !!CLIENT_ID }));
  }
  if (!CLIENT_ID) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(503).send("네이버 로그인이 아직 설정되지 않았어요. (NAVER_CLIENT_ID 필요)");
  }
  let sw = false;
  try { sw = new URL(req.url, "http://localhost").searchParams.get("switch") === "1"; } catch (e) {}
  const state = crypto.randomBytes(16).toString("hex");
  const redirect = `${base}/api/naver-callback`;
  // 로그인 뒤 돌아갈 자리(10/8) — 사이트 안 경로만(//·외부 주소·/api 거부). 콜백이 쿠키로 받아 redirect_to 에 붙인다.
  let ret = "";
  try { ret = new URL(req.url, "http://localhost").searchParams.get("return") || ""; } catch (e) {}
  if (!/^\/(?!\/)[A-Za-z0-9._~\-\/?=&%]{0,200}$/.test(ret) || /^\/api\//.test(ret)) ret = "";
  // 앱에서 연 로그인이면 한 번 쓰는 값을 쿠키에 둔다. 웹 로그인이면 지난 값이 남지 않게 지운다.
  let app = "";
  try { app = new URL(req.url, "http://localhost").searchParams.get("app") || ""; } catch (e) {}
  if (!APP_NONCE.test(app)) app = "";
  // CSRF 방지용 state 를 짧은 수명 쿠키에 저장(콜백에서 대조)
  res.setHeader("Set-Cookie", [
    `naver_state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
    `naver_return=${encodeURIComponent(ret)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
    `naver_app=${app}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${app ? 600 : 0}`,
  ]);
  const url = "https://nid.naver.com/oauth2.0/authorize"
    + `?response_type=code&client_id=${encodeURIComponent(CLIENT_ID)}`
    + `&redirect_uri=${encodeURIComponent(redirect)}&state=${state}`
    // 계정 바꾸기(10/18, 관리 화면): 네이버가 이미 로그인된 아이디로 그냥 넘기지 않고 아이디·비밀번호를 다시 묻게 한다.
    + (sw ? "&auth_type=reauthenticate" : "");
  res.setHeader("Location", url);
  res.status(302).end();
}
