// 텔레그램 주문 카드(2026-11). 새 주문 알림 한 통을 주문의 '카드'로 쓰고, 발주·배송이 바뀌면
// 새 메시지를 보내는 대신 그 카드를 고친다(editMessageText). 방이 조용해지고 한 주문의 흐름이 한 곳에 남는다.
// - 카드 원문·메시지 번호는 orders.tg_card(jsonb)에 둔다: { id, text, copy, via, photo_at }.
//   칸이 아직 없는 DB 에서는 저장만 조용히 실패하고 예전처럼 동작한다(supabase-tg-card.sql).
// - '주문번호: AF…' 줄은 지우지 말 것 — 사진 답장(lib/sent-photos orderIdFromAlarm)이 이 줄로 주문을 찾는다.
import crypto from "node:crypto";
import { compatFetch } from "./schema-compat.mjs";

const BASE = () => (process.env.PUBLIC_BASE_URL || "https://floweranbu.co.kr").replace(/\/+$/, "");

// 카톡 발주문 끝에 붙는 짧은 꼬리. 맥의 카톡 감시가 이 꼬리로 어느 주문인지 맞춘다.
export function shortCode(orderId) {
  const s = String(orderId || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return s.slice(-4);
}
export function orderTail(orderId) {
  return `(꽃안부 ${shortCode(orderId)})`;
}

const WD = "일월화수목금토";
// "2026-11-11" + "오전중" → "11/11(수) 오전중"
export function niceDate(date, time) {
  const m = String(date || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return [date, time].filter(Boolean).join(" ");
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return `${+m[2]}/${+m[3]}(${WD[d.getUTCDay()]})${time ? " " + time : ""}`;
}

export function kstHm(iso) {
  const d = new Date((iso ? Date.parse(iso) : Date.now()) + 9 * 3600000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}
function kstMdHm(iso) {
  const d = new Date(Date.parse(iso) + 9 * 3600000);
  const today = new Date(Date.now() + 9 * 3600000);
  const same = d.toISOString().slice(0, 10) === today.toISOString().slice(0, 10);
  return same ? kstHm(iso) : `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${kstHm(iso)}`;
}

/**
 * 카톡에 붙여 넣을 발주문. 텔레그램 복사 버튼은 256자까지라 넘치면 주소의 괄호부터 줄이고,
 * 그래도 넘치면 null(버튼을 달지 않는다 — 카드 본문을 길게 눌러 복사하면 된다).
 */
export function buildCopyText(f) {
  const make = (addr) => [
    f.product,
    f.when,
    f.place,
    addr,
    f.recipient,
    f.ribbon ? `리본: ${f.ribbon}` : "",
    f.card ? `카드: ${f.card}` : "",
    f.request ? `요청: ${f.request}` : "",
    orderTail(f.orderId),
  ].filter(Boolean).join("\n");
  let t = make(f.address);
  if (t.length > 256) t = make(String(f.address || "").replace(/\s*\([^)]*\)/g, ""));
  if (t.length > 256) t = make("");
  return t.length <= 256 ? t : null;
}

// 카드 아래쪽 상태 줄. tg_card 와 주문 상태로 매번 새로 만든다.
export function statusLines(row) {
  const c = (row && row.tg_card) || {};
  const st = row && row.status;
  const L = [];
  if (st === "canceled" || (row && row.cancel_requested_at)) {
    L.push("⛔ 취소(환불)된 주문이에요. 발주하지 마세요.");
    return L;
  }
  if (st === "new") L.push("⏳ 아직 발주 전");
  if (st === "ordered" || st === "delivered") {
    const at = row.ordered_at ? kstMdHm(row.ordered_at) + " " : "";
    L.push(`✅ ${at}${c.via ? c.via + "에 " : ""}발주함`);
  }
  if (c.photo_at && st !== "delivered") L.push(`📷 ${kstMdHm(c.photo_at)} 사진 받음`);
  if (st === "delivered") {
    const at = row.completed_at ? kstMdHm(row.completed_at) + " " : "";
    L.push(`🚚 ${at}배송 완료${row.completed_photo || row.delivered_photo_url ? " · 사진 있음" : ""}`);
  }
  return L;
}

export function confirmToken(orderId) {
  const cs = process.env.CRON_SECRET || process.env.TOSS_SECRET_KEY || "";
  if (!cs) return "";
  return crypto.createHmac("sha256", cs).update("confirm:" + orderId).digest("hex").slice(0, 20);
}

/** 카드 버튼. 발주 전에는 복사·발주함, 그 뒤에는 자세히만. */
export function cardKeyboard(orderId, status, { copy = null, refund = false } = {}) {
  const base = BASE();
  const detail = { text: "자세히", url: `${base}/admin-order.html?order=${encodeURIComponent(orderId)}` };
  const rows = [];
  if (status === "new") {
    const first = [];
    if (copy) first.push({ text: "📋 발주문 복사", copy_text: { text: copy } });
    const tk = confirmToken(orderId);
    if (tk) first.push({ text: "✅ 발주함", url: `${base}/api/order-confirm?id=${encodeURIComponent(orderId)}&t=${tk}` });
    if (first.length) rows.push(first);
    const second = [detail];
    // 확인이 필요한 주문(시간·지역)은 안 되면 바로 환불할 수 있게 둔다. 나머지는 '자세히' 화면에서.
    if (refund) {
      const rs = process.env.REFUND_LINK_SECRET;
      if (rs) {
        const d = new Date(Date.now() + 9 * 3600000);
        const ym = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        const ck = crypto.createHmac("sha256", rs).update(`cancel:${orderId}:${ym}`).digest("hex").slice(0, 24);
        second.push({ text: "💸 환불", url: `${base}/api/order-confirm?mode=cancel&id=${encodeURIComponent(orderId)}&t=${ck}` });
      }
    }
    rows.push(second);
  } else {
    rows.push([detail]);
  }
  return { inline_keyboard: rows };
}

function sbHeaders(key) {
  return { apikey: key, Authorization: `Bearer ${key}` };
}

/** 새 주문 알림을 보낸 뒤 카드 정보를 저장한다. 칸이 없거나 실패해도 조용히 넘어간다. */
export async function saveCard(orderId, card) {
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!URL || !KEY || !orderId || !card || !card.id) return false;
  try {
    const r = await compatFetch(`${URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}`, {
      method: "PATCH",
      headers: { ...sbHeaders(KEY), "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ tg_card: card }),
      signal: AbortSignal.timeout(2500),
    });
    return r.ok;
  } catch { return false; }
}

const CARD_SEL = "order_id,status,ordered_at,completed_at,completed_photo,delivered_photo_url,cancel_requested_at,tg_card";

export async function readCardRow(orderId) {
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!URL || !KEY) return null;
  try {
    const r = await compatFetch(`${URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}&select=${CARD_SEL}&limit=1`, { headers: sbHeaders(KEY), signal: AbortSignal.timeout(2500) });
    if (!r.ok) return null;
    const rows = await r.json().catch(() => []);
    return (Array.isArray(rows) && rows[0]) || null;
  } catch { return null; }
}

/**
 * 주문 카드를 지금 상태로 고친다. 카드가 없으면(옛 주문·칸 없음) false — 호출한 쪽이 예전처럼 새 메시지를 보낸다.
 * patch 를 주면 tg_card 에 합쳐 저장한 뒤 고친다(예: { via: "플라워스토리" }, { photo_at }).
 */
export async function refreshCard(orderId, patch = null) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return false;
  let row = await readCardRow(orderId);
  if (!row || !row.tg_card || !row.tg_card.id || !row.tg_card.text) return false;
  if (patch) {
    const merged = { ...row.tg_card, ...patch };
    if (!(await saveCard(orderId, merged))) return false;
    row = { ...row, tg_card: merged };
  }
  const c = row.tg_card;
  const text = [c.text, "", ...statusLines(row)].join("\n");
  const reply_markup = cardKeyboard(orderId, row.status, { copy: c.copy || null, refund: !!c.refund });
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: c.id, text, disable_web_page_preview: true, reply_markup }),
      signal: AbortSignal.timeout(4000),
    });
    const data = await r.json().catch(() => null);
    // 내용이 같으면 텔레그램이 400 "message is not modified" 를 준다 — 이미 맞는 상태라 성공으로 친다.
    if (data && data.ok) return true;
    return !!(data && /not modified/i.test(String(data.description || "")));
  } catch { return false; }
}
