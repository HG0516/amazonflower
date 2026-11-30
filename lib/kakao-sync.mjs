// 카톡 발주방 ↔ 사이트 주문 맞추기 (2026-11-30).
// 집 맥의 kakao-watch 가 플라워스토리 방에서 "사이트가 만들어 준 발주 글"을 보면 그 글을 여기로 보낸다.
// 받는 분 이름(+연락처, 없으면 리본)으로 '아직 발주 전(new)'인 주문을 딱 하나 찾았을 때만 발주 완료(ordered)로 바꾼다.
// - 둘 이상 맞거나 하나도 안 맞으면 아무것도 바꾸지 않는다(사람이 버튼으로 처리).
// - 취소·환불 중인 주문은 건드리지 않는다(order-confirm.js 의 '발주 완료 처리' 버튼과 같은 조건).
// - 잘못 맞았을 때를 위해 텔레그램 회신에 '되돌리기' 버튼을 단다(order-confirm.js mode=undo).
import crypto from "node:crypto";

const digits = (s) => String(s || "").replace(/\D/g, "");
const norm = (s) => String(s || "").replace(/[\s·ㆍ.,()（）]/g, "").toLowerCase();

/** 발주 글에서 맞춰 볼 칸을 꺼낸다. afOrderText(admin-orders.html) 가 만드는 모양. */
export function parseDispatchText(text) {
  const out = { recipient: "", phone: "", ribbon: "", sender: "", product: "" };
  const lines = String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length) out.product = lines[0].slice(0, 60);
  for (const l of lines) {
    let m;
    if ((m = l.match(/^(?:받는 분|고인)ㆍ(.+)$/))) out.recipient = m[1].trim();
    else if ((m = l.match(/^받는 분 연락처ㆍ(.+)$/))) out.phone = digits(m[1]);
    else if ((m = l.match(/^리본ㆍ(.+)$/))) out.ribbon = m[1].trim();
    else if ((m = l.match(/^보내는 분ㆍ(.+)$/))) out.sender = m[1].trim();
  }
  return out;
}

/**
 * 발주 글과 주문 한 줄이 같은 건인지. 이름은 반드시 같아야 하고, 양쪽에 다 적힌 칸(연락처·리본·보내는 분)은 하나도 어긋나면 안 된다.
 * 같은 혼주·고인에게 서로 다른 사람이 보내는 화환이 여럿 있을 수 있어서(이름·연락처가 같다) 리본까지 본다.
 * 이름 말고 맞춰 볼 칸이 하나도 없으면 같은 건으로 보지 않는다.
 */
export function sameOrder(p, o) {
  if (!p.recipient || norm(p.recipient) !== norm(o.recipient_name)) return false;
  let who = o.ribbon_sender || "", words = o.ribbon_text || "";
  if (!who && !words && o.ribbon) {
    const parts = String(o.ribbon).split(" / ");
    if (parts.length >= 2) { who = parts[0]; words = parts.slice(1).join(" / "); } else words = parts[0];
  }
  who = who || o.sender_name || o.orderer_name || "";
  const checks = [
    [p.phone, digits(o.recipient_phone), (a, b) => a === b],
    [p.ribbon, words, (a, b) => norm(a) === norm(b)],
    [p.sender, who, (a, b) => norm(a) === norm(b)],
  ].filter(([a, b]) => a && b);
  return checks.length > 0 && checks.every(([a, b, eq]) => eq(a, b));
}

/** 되돌리기 링크 서명. kind: "undo"(발주 완료 → 발주 전) · "undod"(배송완료 → 발주 완료). 서로 바꿔 쓸 수 없다. */
export function undoToken(secret, orderId, kind = "undo") {
  return crypto.createHmac("sha256", secret).update(kind + ":" + orderId).digest("hex").slice(0, 20);
}

/** 발주 글과 맞는 '아직 안 끝난'(new·ordered) 주문을 딱 하나 찾는다. 바꾸지는 않는다(확인 물어볼 때 씀). */
export async function findOpenOrderFromKakao({ text, supabaseUrl, serviceKey, fetchImpl = fetch }) {
  const p = parseDispatchText(text);
  if (!p.recipient) return { ok: false, reason: "no_recipient" };
  const h = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
  const sel = "order_id,status,product_label,product_code,recipient_name,recipient_phone,ribbon,ribbon_text,ribbon_sender,sender_name,orderer_name,venue,created_at";
  const r = await fetchImpl(`${supabaseUrl}/rest/v1/orders?status=in.(new,ordered)&cancel_requested_at=is.null&select=${sel}&order=created_at.desc&limit=80`, { headers: h });
  if (!r.ok) return { ok: false, reason: "db" };
  const hits = ((await r.json().catch(() => [])) || []).filter((o) => sameOrder(p, o));
  if (hits.length !== 1) return { ok: false, reason: hits.length ? "many" : "none", matched: hits.length };
  return { ok: true, matched: 1, order: hits[0] };
}

/**
 * 배송 사진까지 카톡에서 확인된 주문을 배송완료(delivered)로 바꾼다(11/30). 발주 전·발주 완료 주문 중 딱 하나 맞을 때만.
 * 손님에게 문자는 나가지 않는다(사진을 올릴 때만 나간다). 손님 주문 조회 화면의 상태만 바뀐다.
 */
export async function markDeliveredFromKakao({ text, supabaseUrl, serviceKey, fetchImpl = fetch, now = () => new Date() }) {
  const p = parseDispatchText(text);
  if (!p.recipient) return { ok: false, reason: "no_recipient" };
  const h = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
  const sel = "order_id,status,product_label,product_code,recipient_name,recipient_phone,ribbon,ribbon_text,ribbon_sender,sender_name,orderer_name,created_at";
  const r = await fetchImpl(`${supabaseUrl}/rest/v1/orders?status=in.(new,ordered)&cancel_requested_at=is.null&select=${sel}&order=created_at.desc&limit=80`, { headers: h });
  if (!r.ok) return { ok: false, reason: "db" };
  const hits = ((await r.json().catch(() => [])) || []).filter((o) => sameOrder(p, o));
  if (hits.length !== 1) return { ok: false, reason: hits.length ? "many" : "none", matched: hits.length };
  const o = hits[0];
  const u = await fetchImpl(`${supabaseUrl}/rest/v1/orders?order_id=eq.${encodeURIComponent(o.order_id)}&status=in.(new,ordered)&cancel_requested_at=is.null`, {
    method: "PATCH",
    headers: { ...h, "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify({ status: "delivered", completed_at: now().toISOString() }),
  });
  if (!u.ok) return { ok: false, reason: "db" };
  const done = (await u.json().catch(() => [])) || [];
  if (!done.length) return { ok: false, reason: "raced" };
  return { ok: true, matched: 1, order: o };
}

/**
 * @returns {{ok:boolean, reason?:string, matched?:number, order?:object}}
 * reason: no_recipient(사이트 발주 글이 아님) · none(맞는 주문 없음) · many(여럿) · raced(그새 바뀜) · db
 */
export async function markOrderedFromKakao({ text, supabaseUrl, serviceKey, fetchImpl = fetch, now = () => new Date() }) {
  const p = parseDispatchText(text);
  if (!p.recipient) return { ok: false, reason: "no_recipient" };
  const h = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
  const sel = "order_id,status,product_label,product_code,recipient_name,recipient_phone,ribbon,ribbon_text,ribbon_sender,sender_name,orderer_name,created_at";
  const r = await fetchImpl(`${supabaseUrl}/rest/v1/orders?status=eq.new&cancel_requested_at=is.null&select=${sel}&order=created_at.desc&limit=80`, { headers: h });
  if (!r.ok) return { ok: false, reason: "db" };
  const rows = (await r.json().catch(() => [])) || [];
  const hits = rows.filter((o) => sameOrder(p, o));
  if (hits.length !== 1) return { ok: false, reason: hits.length ? "many" : "none", matched: hits.length };
  const o = hits[0];
  const u = await fetchImpl(`${supabaseUrl}/rest/v1/orders?order_id=eq.${encodeURIComponent(o.order_id)}&status=eq.new&cancel_requested_at=is.null`, {
    method: "PATCH",
    headers: { ...h, "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify({ status: "ordered", ordered_at: now().toISOString() }),
  });
  if (!u.ok) return { ok: false, reason: "db" };
  const done = (await u.json().catch(() => [])) || [];
  if (!done.length) return { ok: false, reason: "raced" };
  return { ok: true, matched: 1, order: o };
}
