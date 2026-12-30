// 앱(꽃안부) 네이버 로그인(12/30). 네이버는 Supabase 가 지원하지 않아 웹의 naver-login·naver-callback 을 앱도 같이 쓴다.
//  1) 앱이 /api/naver-login?app=<한 번 쓰는 값> 을 연다 → 값은 HttpOnly 쿠키에 둔다
//  2) 콜백이 로그인 열쇠를 암호화한 '표'만 kkotanbu://auth?ticket=… 으로 돌려준다
//  3) 앱이 표와 처음 값을 같이 POST 하면 열쇠를 내준다
// 그래서 다른 앱이 kkotanbu:// 주소를 가로채도 처음 값을 몰라 로그인할 수 없다. 표는 2분 뒤 못 쓰고, 열쇠는 Supabase 가 한 번만 받는다.
import crypto from "node:crypto";

export const APP_RETURN = "kkotanbu://auth";
export const APP_NONCE = /^[A-Za-z0-9-]{32,80}$/;
const TTL = 120000;
const keyOf = (secret) => crypto.createHash("sha256").update("naver-app-ticket:" + secret).digest();

export function sealTicket({ secret, nonce, hash, now = Date.now() }) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", keyOf(secret), iv);
  c.setAAD(Buffer.from(nonce));   // 처음 값이 다르면 풀리지 않는다
  const body = Buffer.concat([c.update(JSON.stringify({ hash, exp: now + TTL }), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}
export function openTicket({ secret, nonce, ticket, now = Date.now() }) {
  try {
    if (!APP_NONCE.test(String(nonce || "")) || !/^[A-Za-z0-9_-]{40,1000}$/.test(String(ticket || ""))) return null;
    const b = Buffer.from(ticket, "base64url"), d = crypto.createDecipheriv("aes-256-gcm", keyOf(secret), b.subarray(0, 12));
    d.setAAD(Buffer.from(nonce)); d.setAuthTag(b.subarray(12, 28));
    const j = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
    return j.exp >= now && typeof j.hash === "string" && j.hash ? j.hash : null;
  } catch { return null; }
}
export const readAppCookie = (cookie) => { const m = /(?:^|;\s*)naver_app=([A-Za-z0-9-]{32,80})(?:;|$)/.exec(String(cookie || "")); return m ? m[1] : ""; };
