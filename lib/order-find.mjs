// 주문번호를 모르는 손님용 조회(12/8). 휴대폰 번호 전체와 주문하신 분 이름이 맞으면 최근 주문 목록을 준다.
// 계기: 법인 손님이 결제 끝 화면을 닫고 나니 주문번호를 알 길이 없었다(손님 문자는 안 쓰기로 함).
// 목록에는 주문번호·날짜·상품·진행 상태만 낸다. 받는 곳·영수증은 기존 조회(주문번호 + 뒷 4자리)에서 본다.
// 새 API 함수 없이(12함수 제한) api/order-meta.js 의 POST {type:"order-find"} 로 들어온다.

import "../delivery-policy.js";
const norm = (s) => String(s == null ? "" : s).replace(/\s+/g, "").replace(/[()（）㈜]/g, "").replace(/^주식회사|주식회사$/g, "").toLowerCase();

/** 01012345678 → 숫자만, 휴대폰 형식이 아니면 "" */
export function cleanPhone(p) {
  if (String(p).trim().startsWith("+")) return globalThis.afDelivery.internationalPhone(p);
  const d = String(p == null ? "" : p).replace(/[^0-9]/g, "");
  return /^01[016789]\d{7,8}$/.test(d) ? d : "";
}

/** DB 에 저장된 꼴 두 가지(숫자만, 하이픈)를 다 찾는다. */
export function phoneForms(d) {
  if (!d) return [];
  if (d.startsWith("+")) return [d];
  const dashed = d.length === 11 ? `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}` : `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  return [d, dashed];
}

/**
 * 손님이 친 이름이 이 주문의 이름과 맞는지. 주문자 칸에는 "사단법인 ○○ 회장 홍길동" 처럼 여러 말이 들어가서
 * 통째로 같거나, 띄어 쓴 낱말 하나(사람 이름·회사 이름)와 같으면 맞다고 본다. 두 글자 미만은 안 받는다.
 */
export function nameMatches(typed, order) {
  const t = norm(typed);
  if (t.length < 2) return false;
  const pool = [order.sender_name, order.orderer_name, order.corp_name].filter(Boolean);
  return pool.some((full) => norm(full) === t || String(full).split(/\s+/).some((w) => norm(w) === t));
}

/** 목록 한 줄. 민감한 값은 넣지 않는다. */
export function listRow(o) {
  return {
    order_id: o.order_id,
    ordered_on: String(o.created_at || "").slice(0, 10),
    product_label: o.product_label || "",
    event_date: o.event_date ? String(o.event_date).slice(0, 10) : "",
    status: o.canceled_at ? "canceled" : (o.status || ""),
  };
}

// 같은 곳에서 10분에 8번까지(번호 대입 막기). 함수 인스턴스마다 따로 세지만 충분하다.
const SEEN = new Map();
export function findAllowed(ip, now = Date.now()) {
  const list = (SEEN.get(ip) || []).filter((t) => now - t < 10 * 60000);
  if (list.length >= 8) { SEEN.set(ip, list); return false; }
  list.push(now); SEEN.set(ip, list);
  return true;
}

/** @returns {{status:number, body:object}} */
export async function handleOrderFind(body, req, env = process.env, fetchImpl = fetch) {
  const ip = String(req.headers["x-vercel-forwarded-for"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "?";
  if (!findAllowed(ip)) return { status: 429, body: { error: "잠시 후 다시 찾아 주세요." } };
  const phone = cleanPhone(body.phone);
  const name = String(body.name || "").trim().slice(0, 60);
  if (!phone || norm(name).length < 2) return { status: 400, body: { error: "휴대폰 번호와 주문하신 분 성함을 넣어 주세요." } };
  const URL = env.SUPABASE_URL, KEY = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!URL || !KEY) return { status: 503, body: { error: "잠시 후 다시 찾아 주세요." } };

  const forms = phoneForms(phone);
  const or = forms.map((f) => `sender_phone.eq.${f}`).join(",");   // orderer_phone 칸은 없는 DB 도 있어 sender_phone 만 본다
  const since = new Date(Date.now() - 365 * 86400000).toISOString();
  const q = `${URL}/rest/v1/orders?select=*&or=(${encodeURIComponent(or)})&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=30`;
  let rows;
  try {
    const r = await fetchImpl(q, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
    if (!r.ok) { console.error("order-find", r.status); return { status: 503, body: { error: "잠시 후 다시 찾아 주세요." } }; }
    rows = await r.json();
  } catch (e) {
    console.error("order-find", e && e.message);
    return { status: 503, body: { error: "잠시 후 다시 찾아 주세요." } };
  }
  // 입금 기한이 지나 닫힌 주문은 꽃이 안 간 것이라 뺀다.
  const orders = (Array.isArray(rows) ? rows : [])
    .filter((o) => o.status !== "expired" && nameMatches(name, o))
    .slice(0, 10)
    .map(listRow);
  // 없는 번호와 이름 불일치를 구분하지 않는다(번호만으로 주문 여부를 캐낼 수 없게).
  return { status: 200, body: { orders } };
}
