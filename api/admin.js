import { labelOrders } from "../lib/order-membership.mjs";
// api/admin.js — 관리자 통합 API
// (Vercel Hobby 서버리스 함수 12개 제한 대응: product-edit + admin-orders 를 한 함수로 통합)
//
//  body.resource === 'order'  → 주문 관리: action 'list'(기본) | 'status'(new→ordered→delivered)
//  그 외(기본)                → 상품 편집: product_overrides upsert (이름·설명·사진·품절)
//
// 보안: Supabase access token 검증 + 서버 allowlist/역할(owner·staff). 전환기 dual 모드에서만
//   (예전 ADMIN_PASSWORD 경로는 10/18 닫음.) 입력 정화, JPEG 매직바이트, 자기 도메인 CORS,
//   no-store를 적용하며 orders는 service_role로만 조회한다.

import crypto from "node:crypto";
import { PRODUCTS, TOPPINGS } from "../products.mjs";
import { authenticateAdmin, requireRole, requestId, setAdminHeaders, writeAdminAudit } from "../lib/admin-auth.mjs";
import {
  cancelManualReviewReason,
  fetchJsonWithTimeout,
  getPaymentIntent,
  isRetryableTossHttpStatus,
  orderHash,
  patchPaymentIntent,
  serviceHeaders,
  verifyCanceledPayment,
} from "../lib/payment-integrity.mjs";
import { beginOrderCancellation } from "../lib/order-coordination.mjs";
import { AWAITING, BANK_TRANSFER, EXPIRED, MANUAL_BANK, VA_METHOD, markDeposited, readOrderRow } from "../lib/deposit-orders.mjs";
import { compatFetch, compatFetchJson } from "../lib/schema-compat.mjs";
import { findOpenOrderFromKakao, markDeliveredFromKakao, markOrderedFromKakao, undoToken } from "../lib/kakao-sync.mjs";

// 운영 DB에 아직 없는 orders 칸 때문에 조회가 깨지지 않게(lib/schema-compat.mjs).
// 이 파일 안의 fetch 는 전부 이걸 거친다. orders 가 아닌 요청은 그대로 통과.
const fetch = compatFetch;

import { PHOTO_UPLOAD_TTL_SECONDS, getPhotoUploadSecret, signUploadToken } from "../lib/photo-access.mjs";
import { opsStatus, setupStatus } from "../lib/setup-status.mjs";
import { adminShops } from "../lib/dispatch.mjs";
import { sendTransactionalText } from "../lib/solapi.mjs";
import {
  SENT_CATS, cleanText, decodeJpegBase64, dropRaw, importOrderPhotos, kstDate, putRaw, readRaw, signRaw,
  tgCall, webhookSecret, webhookUrl,
} from "../lib/sent-photos.mjs";

import { addInbox, closeInbox, dispatchNote, handleAdminApp } from "../lib/admin-app.mjs";

export const config = { runtime: "nodejs" };

// ── 변경 알림 ──
// 사장님이 상품·옵션·사진을 바꾸면 단톡방에 남긴다. 손님에게 보이는 것이 바뀌는데
// 아무도 모르는 상태를 없애기 위한 것 — 감사 흔적 겸 "이거 누가 바꿨지?"의 답.
// 실패해도 작업 자체는 성공으로 둔다(알림 때문에 저장이 막히면 안 된다). env 없으면 생략.
// silent: 소리·진동 없이 기록만 남긴다(11/29). 사진 숨김·상품 수정처럼 방금 본인이 한 일은 주문 알림을 묻지 않게 조용히.
const QUIET = { silent: true };
async function notifyChange(text, { noTag = false, silent = false, buttons = null } = {}) {
  const tg = process.env.TELEGRAM_BOT_TOKEN, tgc = process.env.TELEGRAM_CHAT_ID;
  if (!tg || !tgc) return false;
  // 복사해서 붙일 글(noTag)은 머리표를 빼야 그대로 붙여 쓸 수 있다(11/16).
  const tag = !noTag && process.env.PROJECT_TAG ? `[${process.env.PROJECT_TAG}] ` : "";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 3500);
  try {
    const response = await fetch(`https://api.telegram.org/bot${tg}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: tgc, text: tag + text, disable_web_page_preview: true, ...(silent ? { disable_notification: true } : {}),
        ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}) }),
      signal: ac.signal,
    });
    return response.ok;
  } catch { return false; /* 알림 실패는 작업 결과를 바꾸지 않음 */ }
  finally { clearTimeout(timer); }
}
const won = (n) => `${Number(n || 0).toLocaleString()}원`;
const CAT_LABEL = { congrats: "축하화환", condolence: "근조화환", orchid: "난", plant: "관엽", bouquet: "꽃다발", basket: "꽃바구니" };
const catNames = (cats) => (Array.isArray(cats) && cats.length ? cats.map((c) => CAT_LABEL[c] || c).join("·") : "어디에도 안 보임");

const ORIGIN = (process.env.PUBLIC_BASE_URL || "https://floweranbu.co.kr").replace(/\/+$/, "");
const VALID_PC = new Set(PRODUCTS.map((p) => p.pc));
const STATUS_ALLOWED = new Set(["판매중", "품절"]);
const ORDER_STATUS = new Set(["new", "ordered", "delivered"]);
const CAT_PRODUCT = new Set(["bouquet", "basket", "plant", "orchid", "congrats", "condolence"]);
// 옵션도 상품과 같은 카테고리 체계를 쓴다 = products.mjs TOPPINGS_BY_CAT 의 키.
// ⚠️ 예전엔 ["wreath","orchid","plant","basket"] 이라 화환(congrats/condolence)·꽃다발(bouquet)과
//    이름이 어긋났고, 그 값이 저장되면 손님 화면 병합에서 해당 옵션이 splice 돼 사라졌다.
const CAT_TOPPING = CAT_PRODUCT;
const bandOf = (p) => p < 70000 ? "5만대" : p < 90000 ? "7만대" : p < 100000 ? "9만대" : "10만↑";
async function nextCustomPc(URL, sb) {                       // 문자정렬 미사용 → CU-1000 채번버그 없음
  const r = await fetch(`${URL}/rest/v1/product_overrides?pc=like.CU-*&select=pc`, { headers: sb });
  let max = 0;
  if (r.ok) for (const x of (await r.json().catch(() => []))) {
    const m = /^CU-(\d+)$/.exec(x.pc); if (m) max = Math.max(max, +m[1]);
  }
  return `CU-${String(max + 1).padStart(4, "0")}`;
}
const MAX_PHOTOS = 8;
const MAX_B64 = 4_000_000;
const MAX_BYTES = 3 * 1024 * 1024;
const ORDER_COLS = [
  "order_id","user_id","created_at","status","product_label","product_code","category","order_type",
  "amount","paid_amount","discount_points","payment_method",
  "recipient_name","recipient_phone",
  "venue","address","road_address","detail_address","building_name","room_info","zip_code",
  "event_date","event_time","event_at","delivery_date","delivery_time_slot",
  "sender_name","sender_phone","orderer_name","orderer_phone","orderer_email",
  "ribbon","ribbon_text","ribbon_sender","note","request_note",
  "receipt_url","completed_photo","delivered_photo_url","completed_at","ordered_at","alerted_at","canceled_at","cancel_requested_at",
  "photo_notice_status","photo_notified_at","photo_notify_error","photo_access_expires_at",
  "corp_name","corp_regno","corp_email",
  "utm_source","utm_medium","referral_source"
].join(",");

function clean(s, n) {
  return String(s == null ? "" : s).replace(/[<>"'`\\]/g, "").replace(/[^\S\n]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, n);
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || "")), bb = Buffer.from(String(b || ""));
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch { return false; }
}

// 토스 환불 전에 원장 outbox와 주문 hold를 하나의 DB 잠금 안에서 만든다.
// 배송사진 문자 claim도 같은 주문 잠금을 쓰므로, 둘 중 하나만 먼저 시작할 수 있다.
async function beginCancellationOutbox({ supabaseUrl, serviceKey, order, payment, canceled = false, allowDelivered = false }) {
  const oid = String(payment && payment.orderId || "");
  const amount = Number(payment && payment.totalAmount);
  const paymentKey = String(payment && payment.paymentKey || "");
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(oid) || !Number.isInteger(amount) || amount <= 0 || !paymentKey) {
    return { ok: false, reason: "payment_integrity_error" };
  }
  const found = await getPaymentIntent(supabaseUrl, serviceKey, oid);
  if (!found.available || found.error) {
    return { ok: false, reason: found.reason || found.error || "intent_read_failed" };
  }

  let intentRow = found.row || null;
  let orderData;
  let hash;
  if (intentRow) {
    const row = intentRow;
    if (Number(row.expected_amount) !== amount || (row.payment_key && row.payment_key !== paymentKey)) {
      return { ok: false, reason: "intent_payment_mismatch" };
    }
    if (!new Set(["confirming", "paid", "finalized", "canceling", "canceled"]).has(row.state)) {
      return { ok: false, reason: "intent_state_not_cancelable" };
    }
    if (!row.order_data || row.order_hash !== orderHash(row.order_data)) {
      return { ok: false, reason: "intent_integrity_error" };
    }
    orderData = row.order_data;
    hash = row.order_hash;
  } else {
    // 1차 배포 전 결제된 기존 주문은 intent가 없다. 주소·전화는 복제하지 않고
    // 복구에 필요한 상품 식별자만 원자 RPC가 새 원장에 기록한다.
    orderData = {
      productLabel: String(order && order.product_label || "기존 주문").slice(0, 120),
      ...(order && order.product_code ? { productCode: String(order.product_code).slice(0, 64) } : {}),
    };
    hash = orderHash(orderData);
  }

  const coordinated = await beginOrderCancellation({
    supabaseUrl,
    serviceKey,
    orderId: oid,
    paymentKey,
    expectedAmount: amount,
    orderData,
    orderHash: hash,
    tossStatus: canceled ? "CANCELED" : String(payment.status || ""),
    paymentMethod: payment.method || null,
    approvedAt: payment.approvedAt || null,
    receiptUrl: payment.receipt && payment.receipt.url || null,
    alreadyCanceled: canceled,
    allowDelivered,
  });
  return { ...coordinated, intentRow };
}
function allowedPhoto(url, supabaseUrl) {
  const u = String(url || "");
  if (/^\/photos\/[A-Za-z0-9가-힣/_\-.]+\.(jpg|jpeg|png|webp)$/i.test(u)) return u;
  if (u.startsWith(`${supabaseUrl}/storage/v1/object/public/gallery/`)) return u;
  return null;
}
// 사진(base64) → gallery 버킷의 subdir/ 경로에 저장 후 public URL 반환. 실패시 {err}.
async function uploadPhotoToGallery(base64, subdir, SUPABASE_URL, SERVICE_KEY) {
  if (typeof base64 !== "string" || base64.length > MAX_B64) return { err: "사진 용량이 큽니다. 더 작게 찍어 올려주세요." };
  let buf;
  try { buf = Buffer.from(base64.replace(/^data:image\/\w+;base64,/, ""), "base64"); }
  catch { return { err: "사진 데이터를 읽을 수 없습니다." }; }
  if (!buf.length || buf.length > MAX_BYTES) return { err: "사진 용량이 큽니다. (3MB 이하)" };
  if (!(buf[0] === 0xFF && buf[1] === 0xD8)) return { err: "JPG 이미지만 올릴 수 있어요." };
  const path = `${subdir}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.jpg`;
  const up = await fetch(`${SUPABASE_URL}/storage/v1/object/gallery/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "image/jpeg", "x-upsert": "true" },
    body: buf,
  });
  if (!up.ok) { console.error("photo upload fail", up.status, await up.text().catch(() => "")); return { err: "사진 저장에 실패했습니다. 잠시 후 다시 시도해주세요." }; }
  return { url: `${SUPABASE_URL}/storage/v1/object/public/gallery/${path}` };
}

export default async function handler(req, res) {
  setAdminHeaders(res, ORIGIN);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST 요청만 지원합니다." });

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !SERVICE_KEY) {
    return res.status(503).json({ error: "관리자 기능이 아직 설정되지 않았습니다." });
  }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};

  // 카톡 주문 알림(11/14): 집맥 kakao-watch 가 플라워스토리 방에서 읽은 주문을 이 봇 방으로 넘긴다.
  // 봇 열쇠는 Vercel 밖으로 못 꺼내므로 서버가 대신 보낸다. KAKAO_ALERT_SECRET 전용, 글만, 봇 방으로만.
  // ordered(11/30): 발주방에 올라온 '사이트 발주 글'과 딱 하나 맞는 주문을 발주 완료로 바꾼다(lib/kakao-sync.mjs).
  // 잘못 맞았을 때를 위해 회신에 되돌리기 버튼을 단다. 같은 비밀값, 주문 상태 new→ordered 한 가지만.
  // delivered(11/30): 배송 사진까지 카톡에서 확인된 주문을 배송완료로. 손님에게 문자는 안 나간다. 되돌리기 버튼 같이.
  // confirm(11/30): 짝이 추측일 때는 바꾸지 않고, 카톡 배송 사진과 사이트 주문을 나란히 보여 주며 묻는다. 버튼을 눌러야 배송완료.
  if (body.resource === "kakao" && ["alert", "ordered", "delivered", "confirm", "sources", "inbox"].includes(body.action)) {
    const KSECRET = process.env.KAKAO_ALERT_SECRET || "";
    if (!KSECRET || !safeEqual(String(req.headers.authorization || ""), `Bearer ${KSECRET}`)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    // 확인함(12/30): 카톡으로 받은 주문·매장 판매 글을 관리자 앱에 쌓는다. 주문으로 저장하는 건 사람이 누를 때만.
    if (body.action === "inbox") {
      const SU = process.env.SUPABASE_URL, SK = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!SU || !SK) return res.status(503).json({ ok: false, reason: "db" });
      const out = await addInbox({ item: body.item, supabaseUrl: SU, headers: { apikey: SK, Authorization: `Bearer ${SK}` }, fetchImpl: compatFetch });
      return res.status(out.reason === "store" ? 502 : 200).json(out);
    }
    // 유입 경로 숫자만(11/30 형구 "AI 노출 뭐가 효과 있었나"). 이름·전화·주소·주문번호는 내보내지 않는다. 최근 120일, 취소 뺌.
    if (body.action === "sources") {
      const SU = process.env.SUPABASE_URL, SK = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!SU || !SK) return res.status(503).json({ ok: false, reason: "db" });
      const since = new Date(Date.now() - 120 * 86400000).toISOString();
      const r = await compatFetch(`${SU}/rest/v1/orders?select=*`   // 칸이 DB 마다 조금씩 달라(옛 칸 없음) 전부 받아 아래에서 숫자 칸만 고른다
        + `&created_at=gte.${encodeURIComponent(since)}&order=created_at.asc&limit=2000`, { headers: { apikey: SK, Authorization: `Bearer ${SK}` } }).catch(() => null);
      if (!r || !r.ok) return res.status(502).json({ ok: false, reason: "db" });
      const rows = (await r.json().catch(() => [])).filter((o) => o && o.status !== "canceled").map((o) => ({
        day: String(o.created_at || "").slice(0, 10), status: o.status || "", src: o.utm_source || "", medium: o.utm_medium || "", campaign: o.utm_campaign || "",
        asked: o.referral_source || "", kind: o.category || o.order_type || "", pc: o.product_code || "", won: Number(o.paid_amount || o.amount) || 0,
      }));
      return res.status(200).json({ ok: true, rows });
    }
    const text = String(body.text || "").slice(0, 3500).trim();
    if (!text) return res.status(400).json({ error: "text 없음" });
    if (body.action === "confirm") {
      const SU = process.env.SUPABASE_URL, SK = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!SU || !SK) return res.status(503).json({ ok: false, reason: "db" });
      const out = await findOpenOrderFromKakao({ text, supabaseUrl: SU, serviceKey: SK, fetchImpl: compatFetch })
        .catch((e) => { console.error("kakao confirm", e && e.message); return { ok: false, reason: "db" }; });
      if (out.ok) {
        const o = out.order, usec = process.env.CRON_SECRET || process.env.TOSS_SECRET_KEY || "";
        const cut = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
        let who = o.ribbon_sender || "", words = o.ribbon_text || "";
        if (!who && !words && o.ribbon) { const ps = String(o.ribbon).split(" / "); if (ps.length >= 2) { who = ps[0]; words = ps.slice(1).join(" / "); } else words = ps[0]; }
        await notifyChange([
          "🤔 이 배송 사진, 이 주문이 맞나요?",
          "짝이 확실하지 않아 사이트는 그대로 뒀어요.",
          "",
          "📷 카톡에 올라온 배송 사진",
          cut(body.photoLabel, 80) || "(이름 줄 없음)",
          cut(body.photoAddr, 120),
          "",
          "🧾 사이트 주문",
          `${o.product_label || o.product_code || "주문"} · 받는분 ${o.recipient_name || "-"}`,
          who || words ? `리본: ${cut(who, 60)}${who && words ? " / " : ""}${cut(words, 60)}` : "",
          o.venue ? `장소: ${cut(o.venue, 60)}` : "",
          o.order_id,
          body.why ? `\n왜 헷갈리나: ${cut(body.why, 160)}` : "",
        ].filter((l) => l !== "").join("\n").replace("그대로 뒀어요.\n📷", "그대로 뒀어요.\n\n📷").replace("\n🧾", "\n\n🧾"),
        { buttons: usec ? [[{ text: "✅ 맞아요 · 배송완료 처리", url: `${ORIGIN}/api/order-confirm?id=${encodeURIComponent(o.order_id)}&mode=dlv&t=${undoToken(usec, o.order_id, "dlv")}` }]] : null });
      }
      return res.status(200).json({ ok: out.ok, reason: out.reason || null, matched: out.matched || 0, orderId: out.ok ? out.order.order_id : null });
    }
    if (body.action === "ordered" || body.action === "delivered") {
      const dlv = body.action === "delivered";
      const SU = process.env.SUPABASE_URL, SK = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!SU || !SK) return res.status(503).json({ ok: false, reason: "db" });
      const out = await (dlv ? markDeliveredFromKakao : markOrderedFromKakao)({ text, supabaseUrl: SU, serviceKey: SK, fetchImpl: compatFetch })
        .catch((e) => { console.error("kakao ordered", e && e.message); return { ok: false, reason: "db" }; });
      if (out.ok) {
        const o = out.order, usec = process.env.CRON_SECRET || process.env.TOSS_SECRET_KEY || "";
        const hm = new Date(Date.now() + 9 * 3600000).toISOString().slice(11, 16);
        await notifyChange(
          (dlv ? `🚚 배송완료 처리 — 카톡 배송 사진 확인(자동) ${hm}` : `✅ 발주 완료 처리 — 카톡 발주방에서 확인(자동) ${hm}`)
          + `\n${o.product_label || o.product_code || "주문"}${o.recipient_name ? ` · 받는분 ${o.recipient_name}` : ""}`
          + `\n${o.order_id}`,
          { buttons: usec ? [[{ text: "↩️ 잘못됐으면 되돌리기", url: `${ORIGIN}/api/order-confirm?id=${encodeURIComponent(o.order_id)}&mode=${dlv ? "undod" : "undo"}&t=${undoToken(usec, o.order_id, dlv ? "undod" : "undo")}` }]] : null }
        );
      }
      // 배송완료면 카톡 감시가 그 배송 사진을 바로 올릴 수 있게, 이 주문 하나에만 30분 쓰는 기사 링크 열쇠를 준다(11/30).
      // 올리면 사이트의 배송 사진 흐름 그대로: 재촬영 검사 → 손님 도착 사진 링크(알림톡·문자·직접 전달) → 후보함.
      let upload = null;
      if (out.ok && dlv) {
        const sec = getPhotoUploadSecret();
        const exp = Math.floor(Date.now() / 1000) + 1800;
        const tok = sec ? signUploadToken(out.order.order_id, exp, sec) : "";
        if (tok) upload = { orderId: out.order.order_id, expiresAt: exp, token: tok };
      }
      return res.status(200).json({ ok: out.ok, reason: out.reason || null, matched: out.matched || 0, orderId: out.ok ? out.order.order_id : null, ...(upload ? { upload } : {}) });
    }
    const sent = await notifyChange(text, { noTag: body.paste === true });
    return res.status(sent ? 200 : 502).json({ ok: sent });
  }

  // 결제취소만 텔레그램 HMAC 링크를 유지한다. 그 외는 Supabase 관리자
  // 세션(전환기 dual 모드에서는 구형 비밀번호)을 서버 allowlist로 확인한다.
  const isCancel = body.resource === "order" && body.action === "cancel";
  const auth = await authenticateAdmin(req, body, { supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY });
  const passOk = auth.ok; // 아래 환불 링크 분기의 기존 의미를 유지
  if (!auth.ok && !isCancel) {
    // 고객 로그인 화면도 이 check를 호출하므로 일반 회원을 보안 사건처럼 쌓지 않는다.
    if (!(body.resource === "session" && body.action === "check")) {
      await writeAdminAudit({ supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, auth, resource: body.resource || "unknown", action: body.action || "request", outcome: "denied", requestId: requestId(req) });
    }
    return res.status(auth.status || 401).json({ error: auth.error || "관리자 로그인이 필요합니다." });
  }

  if (body.resource === "session" && body.action === "check") {
    if (!auth.ok) return res.status(auth.status || 401).json({ error: auth.error || "관리자 로그인이 필요합니다." });
    return res.status(200).json({ ok: true, role: auth.role, authMethod: auth.authMethod });
  }

  // staff는 주문 조회·상태·배송사진 업무만 맡는다. 상품 가격/품절/사진, 갤러리,
  // 리뷰, 법인/환불은 모두 owner 전용이다. resource가 빠진 구형 상품편집 요청도 owner다.
  const staffOrderActions = new Set(["list", "status", "photo", "link"]);
  // 보낸 꽃 사진은 보기·올리기까지만 운영 관리자도(10/29). 공개·숨김·삭제·텔레그램 연결은 owner.
  const staffSentActions = new Set(["list", "upload", "raw"]);
  const ownerOnly = !(
    (body.resource === "order" && staffOrderActions.has(body.action || "list"))
    || (body.resource === "sent" && staffSentActions.has(body.action))
  );
  const roleCheck = requireRole(auth, ownerOnly ? ["owner"] : ["owner", "staff"]);
  if (!roleCheck.ok && !(isCancel && !auth.ok)) {
    await writeAdminAudit({ supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, auth, resource: body.resource || "unknown", action: body.action || "request", outcome: "denied", requestId: requestId(req) });
    return res.status(roleCheck.status).json({ error: roleCheck.error });
  }

  const sb = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
  const auditId = requestId(req);
  let auditActor = auth;
  const audit = (action, resource, targetId, detail) => writeAdminAudit({
    supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, auth: auditActor, action, resource, targetId, detail,
    outcome: "success", requestId: auditId,
  });

  // ─────────────────────── 관리자 앱 (12/30, lib/admin-app.mjs) ───────────────────────
  // 할 일·매출 비교·회원 현황·카톡 확인함·알림 설정. 위에서 owner 확인을 마친 뒤에만 온다.
  if (body.resource === "app") {
    const [code, out] = await handleAdminApp({ body, userId: auth.userId, supabaseUrl: SUPABASE_URL, headers: sb, fetchImpl: compatFetch });
    return res.status(code).json(out);
  }

  // ─────────────────────── 설정 점검 (10/7) ───────────────────────
  // 키·스위치가 Vercel 에 들어갔는지 '있다/없다'만(값은 안 보냄) + 사장님 번호로 시험 문자 한 통.
  if (body.resource === "setup") {
    if (body.action === "check") {
      // 지금 로그인한 관리자 본인의 계정 번호(UID) — ADMIN_OWNER_IDS 에 그대로 붙여 넣으라고 보여 준다.
      const ops = await opsStatus({ supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY }).catch(() => null);
      return res.status(200).json({ ok: true, setup: setupStatus(process.env), ops, me: { userId: auth.userId || null, role: auth.role, authMethod: auth.authMethod } });
    }
    if (body.action === "sms-test") {
      const to = [process.env.OWNER_PHONE_1, process.env.OWNER_PHONE_2].find((p) => /^01[016789]\d{7,8}$/.test(String(p || "").replace(/\D/g, "")));
      if (!to) return res.status(400).json({ error: "사장님 번호(OWNER_PHONE_1)가 없어서 시험 문자를 보낼 곳이 없어요." });
      const r = await sendTransactionalText({
        to,
        text: "[꽃안부] 시험 문자예요.\n이 문자가 오면 주문 확인·배송 사진 문자도 나가요.",
        subject: "꽃안부 시험 문자",
      });
      await audit("sms-test", "setup", "owner_phone", r.sent ? "sent" : String(r.reason || "failed"));
      return res.status(r.sent ? 200 : 502).json({ ok: !!r.sent, reason: r.reason || null, status: r.status || null });
    }
    return res.status(400).json({ error: "알 수 없는 요청입니다." });
  }

  // ─────────────────────── 신규상품 (#1) ───────────────────────
  if (body.resource === "product") {
    const act = body.action || "create";
    if (act === "list") {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/product_overrides?is_custom=eq.true&select=*&order=pc.asc`, { headers: sb });
      return res.status(200).json({ ok: r.ok, products: r.ok ? await r.json().catch(() => []) : [] });
    }
    if (act === "delete") {                                    // 소프트삭제만(하드삭제 금지 → pc 재사용 없음)
      if (!/^CU-\d{4}$/.test(body.pc || "")) return res.status(400).json({ error: "상품 코드가 올바르지 않습니다." });
      const r = await fetch(`${SUPABASE_URL}/rest/v1/product_overrides?pc=eq.${encodeURIComponent(body.pc)}`, {
        method: "PATCH", headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" },
        body: JSON.stringify({ active: false, updated_at: new Date().toISOString() }) });
      if (!r.ok) return res.status(502).json({ error: "삭제에 실패했습니다." });
      const gone = ((await r.json().catch(() => [])) || [])[0];
      await notifyChange(`🗑 상품 내림 — ${gone?.name || body.pc} (${body.pc})\n손님 화면에서 사라져요`, QUIET);
      await audit("delete", "product", body.pc, "soft_delete");
      return res.status(200).json({ ok: true });
    }
    if (!CAT_PRODUCT.has(body.cat)) return res.status(400).json({ error: "카테고리가 올바르지 않습니다." });
    const price = parseInt(body.price, 10);
    if (!(Number.isInteger(price) && price >= 0 && price <= 1000000)) return res.status(400).json({ error: "가격이 올바르지 않습니다." });
    const nm = clean(body.name, 40); if (!nm) return res.status(400).json({ error: "상품 이름을 입력해주세요." });
    let photos = null;
    if (body.newPhotoBase64) {
      const up = await uploadPhotoToGallery(body.newPhotoBase64, "product", SUPABASE_URL, SERVICE_KEY);
      if (up.err) return res.status(413).json({ error: up.err });
      photos = [up.url];
    }
    const row = {
      name: nm, cat: body.cat, price, band: bandOf(price), is_custom: true, active: true,
      sub: clean(body.sub, 20) || null, subtitle: clean(body.subtitle, 60) || null,
      description: clean(body.description, 800) || null,
      status: STATUS_ALLOWED.has(body.status) ? body.status : "판매중",
      ...(photos ? { photos } : {}), updated_at: new Date().toISOString(),
    };
    if (act === "update") {                                    // PATCH = 지정컬럼만(name null-wipe 없음)
      if (!/^CU-\d{4}$/.test(body.pc || "")) return res.status(400).json({ error: "상품 코드가 올바르지 않습니다." });
      const r = await fetch(`${SUPABASE_URL}/rest/v1/product_overrides?pc=eq.${encodeURIComponent(body.pc)}`, {
        method: "PATCH", headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" }, body: JSON.stringify(row) });
      if (!r.ok) return res.status(502).json({ error: "수정에 실패했습니다." });
      await notifyChange(`📦 상품 수정 — ${nm} (${body.pc})\n${won(price)} · ${CAT_LABEL[body.cat] || body.cat} · ${row.status}`, QUIET);
      await audit("update", "product", body.pc, `status=${row.status}`);
      return res.status(200).json({ ok: true, item: (await r.json().catch(() => []))[0] });
    }
    for (let i = 0; i < 5; i++) {                              // 채번 경쟁 → PK 409 재시도
      row.pc = await nextCustomPc(SUPABASE_URL, sb);
      const r = await fetch(`${SUPABASE_URL}/rest/v1/product_overrides`, {
        method: "POST", headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" }, body: JSON.stringify(row) });
      if (r.ok) {
        await notifyChange(`🆕 새 상품 — ${nm} (${row.pc})\n${won(price)} · ${CAT_LABEL[body.cat] || body.cat} · ${row.status}\n손님 화면에 바로 올라가요`, QUIET);
        await audit("create", "product", row.pc, `status=${row.status}`);
        return res.status(200).json({ ok: true, pc: row.pc, item: (await r.json().catch(() => []))[0] });
      }
      if (r.status !== 409) { console.error("product create", r.status, await r.text().catch(() => "")); return res.status(502).json({ error: "상품 생성에 실패했습니다." }); }
    }
    return res.status(500).json({ error: "코드 발급 재시도 초과. 다시 시도해주세요." });
  }

  // ─────────────────────── 옵션(토핑) 가격 (#5) ───────────────────────
  if (body.resource === "topping") {
    if (body.action === "list") {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/topping_overrides?select=*&order=sort.asc`, { headers: sb });
      return res.status(200).json({ ok: r.ok, toppings: r.ok ? await r.json().catch(() => []) : [] });
    }
    const code = /^top_[a-z0-9_]{1,32}$/.test(body.code) ? body.code : null;
    if (!code) return res.status(400).json({ error: "옵션 코드가 올바르지 않습니다." });
    const price = parseInt(body.price, 10);
    if (!(Number.isInteger(price) && price >= 0 && price <= 1000000)) return res.status(400).json({ error: "옵션 가격이 올바르지 않습니다." });
    const cats = Array.isArray(body.cats) ? body.cats.filter((c) => CAT_TOPPING.has(c)) : [];
    // "얼마에서 얼마로" 를 알림에 싣기 위해 이전 가격을 먼저 읽는다.
    // DB에 없으면 지금 손님에게 적용 중인 값은 정적 원장(products.mjs)의 가격이다.
    let prevPrice = TOPPINGS[code] ? TOPPINGS[code].price : null;
    try {
      const pr = await fetch(`${SUPABASE_URL}/rest/v1/topping_overrides?code=eq.${encodeURIComponent(code)}&select=price&limit=1`, { headers: sb });
      if (pr.ok) { const rows = await pr.json().catch(() => []); if (rows[0] && rows[0].price != null) prevPrice = rows[0].price; }
    } catch { /* 못 읽으면 정적 가격을 이전값으로 본다 */ }
    const row = {
      code, price, nm: clean(body.nm, 40) || null, d: clean(body.d, 120) || null,
      grp: body.grp ? clean(body.grp, 20) : null, cats, active: body.active !== false,
      sort: parseInt(body.sort, 10) || 0, updated_at: new Date().toISOString(),
    };
    const r = await fetch(`${SUPABASE_URL}/rest/v1/topping_overrides?on_conflict=code`, {
      method: "POST", headers: { ...sb, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=representation" }, body: JSON.stringify(row) });
    if (!r.ok) return res.status(502).json({ error: "옵션 저장에 실패했습니다." });
    const tnm = row.nm || (TOPPINGS[code] && TOPPINGS[code].nm) || code;
    const isNew = !TOPPINGS[code] && prevPrice == null;
    await notifyChange(
      (isNew ? `🆕 새 옵션 — ${tnm} ${won(price)}` : `⚙️ 옵션 가격 바뀜 — ${tnm}\n${prevPrice != null && prevPrice !== price ? `${won(prevPrice)} → ${won(price)}` : `${won(price)} (금액 그대로)`}`)
      + `\n${catNames(cats)}에 표시`
      + (row.active === false ? "\n⛔ 숨김 상태" : "")
    , QUIET);
    await audit("save", "topping", code, `active=${row.active !== false}`);
    return res.status(200).json({ ok: true, item: (await r.json().catch(() => []))[0] });
  }

  // ─────────────────────── 맞춤 결제 링크 (지인·전화 주문) ───────────────────────
  // 관리자가 금액을 정해 링크를 발급 → 손님에게 카톡/문자로 보냄 → 손님이 그 금액만 결제.
  // 정가 카탈로그를 안 건드리고(가격은 코드로만 관리 유지), LIVE_PRICING·DB 없이 동작한다.
  // 보안: 주문번호·금액·상품명을 함께 HMAC으로 봉인한다. 금액만 봉인하면
  // 링크 수신자가 label 파라미터만 바꿔 발주명을 변조할 수 있다.
  //  ⚠️ 서명 문자열 `pay:v2:${orderId}:${amount}:${label}`은 confirm-payment.js와 동일해야 한다.
  if (body.resource === "paylink") {
    const SECRET = process.env.CRON_SECRET || process.env.TOSS_SECRET_KEY || "";
    if (!SECRET) return res.status(503).json({ error: "링크 발급 설정이 필요해요(CRON_SECRET)." });
    const amount = parseInt(body.amount, 10);
    if (!(Number.isInteger(amount) && amount >= 1000 && amount <= 3000000)) {
      return res.status(400).json({ error: "금액은 1,000원 ~ 3,000,000원 사이로 넣어주세요." });
    }
    const label = (clean(body.label, 40) || "맞춤 주문").normalize("NFC").trim();
    // orderId: 정가 주문(AF…)과 구분되게 AFC(=커스텀). 토스는 orderId 유일성만 요구.
    // Date/랜덤 불가 제약이 없는 서버리스 런타임이라 여기선 Date/랜덤 사용 가능(워크플로 스크립트 아님).
    const rnd = crypto.randomBytes(4).toString("hex").toUpperCase();
    const ymd = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, "");
    const orderId = `AFC${ymd}-${rnd}`;
    const token = crypto.createHmac("sha256", SECRET).update(`pay:v2:${orderId}:${amount}:${label}`).digest("hex").slice(0, 32);
    const url = `${ORIGIN}/pay.html?oid=${orderId}&amt=${amount}&t=${token}&label=${encodeURIComponent(label)}`;
    await notifyChange(`🔗 맞춤 결제 링크 발급 — ${label}\n${won(amount)}\n손님이 결제하면 새 주문으로 알려드려요`, QUIET);
    await audit("create", "paylink", orderId, `amount=${amount}`);
    return res.status(200).json({ ok: true, url, orderId, amount, label });
  }

  // ─────────────────────── 주문 관리 ───────────────────────
  if (body.resource === "order") {
    const { action, orderId, status } = body;

    // 결제취소(환불) — 전액취소만. 인증: 관리자 비번 OR 텔레그램 취소링크 HMAC 토큰.
    // 토큰: 전용 시크릿(REFUND_LINK_SECRET, Vercel에만 존재)으로 서명 + 발급월 결박(당월·전월만 유효).
    // 토큰 경로는 배송완료 주문 취소 불가(비번 경로만 허용) — 오래된 링크 오탭으로 실돈이 나가는 사고 방지.
    if (action === "cancel") {
      const oid = String(orderId || "").trim();
      if (!/^[A-Za-z0-9-]{6,40}$/.test(oid)) return res.status(400).json({ error: "주문번호가 올바르지 않습니다." });
      const RSECRET = process.env.REFUND_LINK_SECRET || "";
      const kstYm = (off) => { const d = new Date(Date.now() + 9 * 3600000); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + off); /* 1일로 먼저 — 31일에 -1달 하면 같은 달로 넘침 */ return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`; };
      const mkTok = (ym) => crypto.createHmac("sha256", RSECRET).update(`cancel:${oid}:${ym}`).digest("hex").slice(0, 24);
      const tokOk = RSECRET && (safeEqual(String(body.token || ""), mkTok(kstYm(0))) || safeEqual(String(body.token || ""), mkTok(kstYm(-1))));
      if (!passOk && !tokOk) {
        await writeAdminAudit({ supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, auth, resource: "order", action: "cancel", targetId: oid, outcome: "denied", requestId: auditId });
        return res.status(401).json({ error: "인증에 실패했습니다." });
      }
      if (!passOk && tokOk) auditActor = { role: "refund_link", userId: null, authMethod: "refund_link" };

      // DB 상태 확인. 서명 링크에서 조회 장애/빈 결과를 허용하면 배송완료
      // 차단을 우회할 수 있으므로, 관리자 경로까지 항상 한 행을 확정해야 한다.
      let dbRow = null, dbReadFailed = false;
      try {
        const lr = await fetchJsonWithTimeout(
          `${SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(oid)}`
            + `&select=status,product_label,product_code,paid_amount,amount,cancel_requested_at&limit=1`,
          { headers: sb }, 2500,
        );
        dbReadFailed = !lr.response.ok;
        if (lr.response.ok) dbRow = (Array.isArray(lr.data) ? lr.data : [])[0] || null;
      } catch { dbReadFailed = true; }
      if (dbReadFailed) return res.status(503).json({ error: "주문 상태를 확인하지 못해 환불을 중단했습니다. 잠시 후 다시 시도해주세요." });
      if (!dbRow) return res.status(404).json({ error: "주문 원장에서 해당 주문을 찾지 못해 환불을 중단했습니다." });
      if (!passOk && dbRow.status === "delivered") {
        return res.status(403).json({ error: "배송완료된 주문은 이 링크로 환불할 수 없어요. 주문 관리 화면에서 사장님 계정으로 처리해주세요." });
      }

      const TOSS = process.env.TOSS_SECRET_KEY;
      if (!TOSS) return res.status(503).json({ error: "결제 설정이 없습니다." });
      const tossAuth = "Basic " + Buffer.from(TOSS + ":").toString("base64");

      let pr;
      try {
        pr = await fetchJsonWithTimeout(
          `https://api.tosspayments.com/v1/payments/orders/${encodeURIComponent(oid)}`,
          { headers: { Authorization: tossAuth } }, 3500,
        );
      } catch {
        return res.status(503).json({ error: "결제 원장을 확인하지 못해 환불을 중단했습니다. 잠시 후 다시 시도해주세요." });
      }
      let pay = pr.data || {};
      if (!pr.response.ok) return res.status(404).json({ error: pay.message || "이 주문의 결제 정보를 찾을 수 없어요." });
      if (pay.orderId !== oid || !Number.isInteger(Number(pay.totalAmount)) || Number(pay.totalAmount) <= 0 || !pay.paymentKey) {
        return res.status(409).json({ error: "결제 원장과 주문 정보가 일치하지 않아 자동 환불을 중단했습니다." });
      }
      if (pay.method === VA_METHOD) {
        return res.status(409).json({ error: "가상계좌 결제는 손님 환불 계좌가 필요해 토스 상점관리자에서 환불해 주세요(입금 전이면 그냥 두면 기한 지나 자동으로 닫힙니다)." });
      }

      let cancelVerified = verifyCanceledPayment(pay, {
        orderId: oid, amount: Number(pay.totalAmount), paymentKey: pay.paymentKey,
      });
      let alreadyCanceled = cancelVerified.ok;
      if (!alreadyCanceled && !["DONE", "PARTIAL_CANCELED", "CANCELED"].includes(pay.status)) {
        return res.status(400).json({ error: `지금은 취소할 수 없는 결제 상태예요. (${pay.status})` });
      }

      // 실제 돈을 돌려주기 전 outbox 기록이 성공해야 한다. 이 점 이후 함수가
      // 중단되면 5분 대사가 같은 Idempotency-Key로 취소를 재개한다.
      const outbox = await beginCancellationOutbox({
        supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, order: dbRow, payment: pay,
        canceled: alreadyCanceled,
        allowDelivered: !!(auth.ok && auth.role === "owner"),
      });
      if (!outbox.ok) {
        await writeAdminAudit({ supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, auth: auditActor, resource: "order", action: "cancel", targetId: oid, outcome: "failed", detail: outbox.reason, requestId: auditId });
        return res.status(503).json({ error: "환불 복구 기록을 안전하게 남기지 못해 취소를 시작하지 않았습니다. 잠시 후 다시 시도해주세요." });
      }

      if (["photo_notice_busy", "payment_notice_busy"].includes(outbox.result)) {
        const isPhotoNotice = outbox.result === "photo_notice_busy";
        await writeAdminAudit({
          supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, auth: auditActor,
          resource: "order", action: "cancel", targetId: oid, outcome: "failed",
          detail: outbox.result, requestId: auditId,
        });
        return res.status(409).json({
          error: isPhotoNotice
            ? "배송사진 문자를 보내는 중이에요. 잠시 뒤 환불을 다시 눌러주세요."
            : "결제완료 알림을 보내는 중이에요. 잠시 뒤 환불을 다시 눌러주세요.",
        });
      }
      if (outbox.result === "delivered_requires_owner") {
        return res.status(403).json({ error: "배송완료된 주문은 사장님 계정으로만 환불할 수 있어요." });
      }
      if (outbox.result === "order_missing") {
        return res.status(404).json({ error: "주문 원장에서 해당 주문을 찾지 못해 환불을 중단했습니다." });
      }
      if (!["started", "already_started", "already_canceled"].includes(outbox.result)) {
        const statusCode = ["intent_payment_mismatch", "invalid_request"].includes(outbox.result) ? 409 : 503;
        await writeAdminAudit({
          supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, auth: auditActor,
          resource: "order", action: "cancel", targetId: oid, outcome: "failed",
          detail: outbox.result || "cancel_coordination_failed", requestId: auditId,
        });
        return res.status(statusCode).json({ error: "결제 원장과 주문 정보가 일치하지 않아 환불을 시작하지 않았습니다." });
      }

      // 결제 취소보다 먼저 운영 채널에 hold를 남긴다. 마감경고/브리핑을
      // 보고 다른 운영자가 발주하는 사고를 막고, started에서만 보내 재시도
      // 요청의 중복 메시지는 피한다.
      if (outbox.result === "started") {
        await notifyChange(
          `⛔ 환불 확인 중 · 발주/배송 중지\n주문번호: ${oid}\n상품: ${dbRow.product_label || dbRow.product_code || "주문"}`
        );
      }

      let refunded = 0;
      if (alreadyCanceled) {
        refunded = cancelVerified.canceledAmount;
      } else if (pay.status === "CANCELED") {
        // CANCELED 문자열만으로 돈이 전액 반환됐다고 확정하지 않는다. 깨진/빈
        // 원장 응답은 canceling+주문 hold를 유지하고 대사가 다시 검증한다.
        return res.status(202).json({ ok: true, pending: true, message: "환불 결과를 자동으로 다시 확인하고 있습니다." });
      } else {
        let cr;
        try {
          cr = await fetchJsonWithTimeout(
            `https://api.tosspayments.com/v1/payments/${encodeURIComponent(pay.paymentKey)}/cancel`,
            {
              method: "POST",
              headers: { Authorization: tossAuth, "Content-Type": "application/json", "Idempotency-Key": "cancel-" + oid },
              body: JSON.stringify({ cancelReason: clean(body.reason, 80) || "가게 취소(환불)" }),
            }, 4500,
          );
        } catch {
          // 타임아웃은 토스 처리 여부가 불분명하다. canceling을 유지하면 대사가 재조회한다.
          return res.status(202).json({ ok: true, pending: true, message: "환불 결과를 자동으로 다시 확인하고 있습니다." });
        }
        let cd = cr.data || {};
        if (!cr.response.ok) {
          console.error("toss cancel fail", cr.response.status);
          // 재시도 가능한 공급자/네트워크 오류는 canceling을 유지해 크론이 다시 확인한다.
          if (isRetryableTossHttpStatus(cr.response.status)) {
            return res.status(202).json({ ok: true, pending: true, message: "환불 결과를 자동으로 다시 확인하고 있습니다." });
          }
          // 재시도해도 바뀌지 않는 4xx를 canceling으로 남기면 5분 대사가
          // 무한 취소 호출한다. 자동 취소 호출만 멈추되 주문 hold는 유지한다.
          // 관리자가 토스에서 취소를 마치면 대사가 CANCELED를 확인해 주문도 종결한다.
          const manualReason = cancelManualReviewReason(cr.response.status);
          const nowIso = new Date().toISOString();
          const closed = await patchPaymentIntent(SUPABASE_URL, SERVICE_KEY, oid, {
            state: "finalized", toss_status: String(pay.status || "DONE"),
            finalized_at: (outbox.intentRow && outbox.intentRow.finalized_at) || nowIso,
            finalization_error: manualReason, last_checked_at: nowIso,
            alert_sent_at: null, sms_alerted_at: null, telegram_alerted_at: null,
            sms_alert_lease_until: null, telegram_alert_lease_until: null,
          }, "state=eq.canceling", 2200);
          const telegramWarned = await notifyChange(
            `🚨 환불 수동 확인 필요 — ${dbRow?.product_label || "주문"}\n`
            + `토스 취소가 종료 응답(${cr.response.status})으로 거절됐습니다. 자동 재시도를 멈췄습니다.\n`
            + `주문번호 ${oid}\n발주·배송은 잠가 두었습니다. 토스 상점관리자에서 취소를 완료해주세요.`
          );
          if (telegramWarned && closed.ok && closed.matched) {
            await patchPaymentIntent(SUPABASE_URL, SERVICE_KEY, oid, {
              telegram_alerted_at: nowIso,
            }, `state=eq.finalized&finalization_error=eq.${encodeURIComponent(manualReason)}&telegram_alerted_at=is.null`, 1600);
          }
          await writeAdminAudit({
            supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, auth: auditActor,
            resource: "order", action: "cancel", targetId: oid, outcome: "failed",
            detail: `${manualReason};intentClosed=${!!(closed.ok && closed.matched)};holdRetained=true;telegram=${telegramWarned}`,
            requestId: auditId,
          });
          return res.status(502).json({ error: "결제취소가 거절되어 발주를 잠갔습니다. 토스 상점관리자에서 취소를 완료해주세요." });
        }
        cancelVerified = verifyCanceledPayment(cd, {
          orderId: oid, amount: Number(pay.totalAmount), paymentKey: pay.paymentKey,
        });
        if (!cancelVerified.ok) {
          // HTTP 2xx라도 빈/깨진 JSON이나 DONE 응답이면 성공으로 기록하지 않는다.
          // 같은 orderId 원장을 한 번 즉시 다시 읽고, 여전히 불명확하면 대사에 넘긴다.
          try {
            const verify = await fetchJsonWithTimeout(
              `https://api.tosspayments.com/v1/payments/orders/${encodeURIComponent(oid)}`,
              { headers: { Authorization: tossAuth } }, 3000,
            );
            if (verify.response.ok) {
              const checked = verifyCanceledPayment(verify.data, {
                orderId: oid, amount: Number(pay.totalAmount), paymentKey: pay.paymentKey,
              });
              if (checked.ok) {
                cd = verify.data;
                cancelVerified = checked;
              }
            }
          } catch { /* canceling을 유지하고 cron이 다시 조회 */ }
        }
        if (!cancelVerified.ok) {
          return res.status(202).json({ ok: true, pending: true, message: "환불 결과를 자동으로 다시 확인하고 있습니다." });
        }
        pay = cd;
        refunded = cancelVerified.canceledAmount;
      }

      // 토스 취소 성공 직후 원장을 canceled로 먼저 바꿘 사진 접근을 즉시 차단한다.
      // orders 반영이 실패하면 pending 표식을 남겨 대사가 완료한다.
      const canceledMark = await patchPaymentIntent(SUPABASE_URL, SERVICE_KEY, oid, {
        state: "canceled", toss_status: "CANCELED", payment_key: pay.paymentKey,
        last_checked_at: new Date().toISOString(), finalization_error: "cancel_order_sync_pending",
      }, "state=in.(canceling,canceled)", 2200);

      let dr = null;
      try {
        dr = await fetchJsonWithTimeout(
          `${SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(oid)}&select=order_id`,
          {
            method: "PATCH",
            headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" },
            body: JSON.stringify({ status: "canceled", canceled_at: new Date().toISOString(), cancel_requested_at: null, payment_status: "CANCELED" }),
          }, 2500,
        );
      } catch { dr = null; }
      const dbSynced = !!(dr && dr.response.ok && Array.isArray(dr.data) && dr.data.length === 1);
      if (!dbSynced) console.error("cancel db sync fail");
      let intentSynced = !!(canceledMark.ok && canceledMark.matched);
      if (dbSynced) {
        const cleared = await patchPaymentIntent(SUPABASE_URL, SERVICE_KEY, oid, {
          state: "canceled", toss_status: "CANCELED", last_checked_at: new Date().toISOString(),
          finalization_error: null,
        }, "state=eq.canceled&finalization_error=eq.cancel_order_sync_pending", 1800);
        intentSynced = intentSynced && !!cleared.ok;
      }

      // 감사 흔적: 취소 결과를 사장님 텔레그램에도 남김 (실패해도 무시)
      if (!alreadyCanceled) {
        const tg = process.env.TELEGRAM_BOT_TOKEN, tgc = process.env.TELEGRAM_CHAT_ID;
        if (tg && tgc) fetch(`https://api.telegram.org/bot${tg}/sendMessage`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: tgc, text: `💸 결제취소 완료 — ${dbRow?.product_label || "주문"} ${refunded.toLocaleString()}원 환불\n주문번호 ${oid}${dbSynced ? "" : "\n⚠️ 주문목록 상태 갱신 실패 — 자동 재시도 중"}` }),
        }).catch(() => {});
      }
      await audit("cancel", "order", oid, `amount=${refunded};dbSynced=${dbSynced};intentSynced=${intentSynced};alreadyCanceled=${alreadyCanceled}`);
      return res.status(200).json({ ok: true, amount: refunded, alreadyCanceled, dbSynced, intentSynced });
    }

    // 전화·무통장 주문 등록(owner) — 홈피 보고 전화한 손님이 계좌로 입금한 건을 원장에 올린다.
    // 토스를 거치지 않으므로 payment_method='MANUAL_BANK' 로 표시하고, 결제취소(토스 환불) 버튼은
    // 관리 화면에서 숨긴다. 배송사진·마감알림·브리핑은 status=new 인 다른 주문과 똑같이 돈다.
    if (action === "manual") {
      const amount = parseInt(body.amount, 10);
      if (!(Number.isInteger(amount) && amount >= 1000 && amount <= 3000000)) return res.status(400).json({ error: "금액은 1,000원 ~ 3,000,000원 사이로 넣어주세요." });
      const productLabel = clean(body.productLabel, 60);
      if (!productLabel) return res.status(400).json({ error: "상품 이름을 적어주세요." });
      const senderName = clean(body.senderName, 40);
      const senderPhone = String(body.senderPhone || "").replace(/[^0-9-]/g, "").slice(0, 20);
      if (!senderName) return res.status(400).json({ error: "보내는 분(입금자) 성함을 적어주세요." });
      const venue = clean(body.venue, 200);
      if (!venue) return res.status(400).json({ error: "받는 곳을 적어주세요." });
      let eventDate = String(body.eventDate || "").trim().replace(/[.\/]/g, "-");
      const dm = eventDate.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
      let eventAt = null;
      if (dm) {
        eventDate = `${dm[1]}-${dm[2].padStart(2, "0")}-${dm[3].padStart(2, "0")}`;
        const et = String(body.eventTime || "").trim();
        const dt = new Date(`${eventDate}T${/^\d{1,2}:\d{2}$/.test(et) ? et.padStart(5, "0") : "00:00"}:00+09:00`);
        if (!Number.isNaN(dt.getTime())) eventAt = dt.toISOString();
      } else eventDate = "";
      const rnd = crypto.randomBytes(3).toString("hex").toUpperCase();
      const ymd = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, "");
      // 들어온 곳(12/30): 카톡·전화·매장. 매출을 나눠 보려고 이미 있는 칸에 남긴다. 안 고르면 예전처럼 전화.
      const channel = ["phone", "kakao", "visit"].includes(body.channel) ? body.channel : "phone";
      const oid = `AFB${ymd}-${rnd}`; // AFB = bank(무통장). AF(정가)·AFC(맞춤링크)와 구분
      const paidNow = body.paid !== false;
      const row = {
        order_id: oid, status: paidNow ? "new" : AWAITING,
        product_label: productLabel, amount, paid_amount: amount,
        recipient_name: clean(body.recipientName, 40) || null,
        recipient_phone: String(body.recipientPhone || "").replace(/[^0-9-]/g, "").slice(0, 20) || null,
        venue, event_date: eventDate || null, event_time: clean(body.eventTime, 10) || null, event_at: eventAt,
        sender_name: senderName, sender_phone: senderPhone || null,
        ribbon: clean(body.ribbon, 120) || null,
        note: [paidNow ? "무통장 입금 확인됨" : "⚠️ 입금 대기", clean(body.note, 300)].filter(Boolean).join(" · "),
        payment_method: "MANUAL_BANK", payment_status: paidNow ? "DONE" : "WAITING",
        approved_at: paidNow ? new Date().toISOString() : null,
        referral_source: channel,
        ...(clean(body.corpName, 60) ? { corp_name: clean(body.corpName, 60), corp_regno: String(body.corpRegNo || "").replace(/\D/g, "").slice(0, 10) || null, corp_email: clean(body.corpEmail, 120) || null } : {}),
      };
      const postRow = (b) => fetch(`${SUPABASE_URL}/rest/v1/orders`, {
        method: "POST", headers: { ...sb, "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(b),
      });
      let r = await postRow(row);
      if (!r.ok) {
        const t = await r.text().catch(() => "");
        // 결제 칸(payment_*)이 없는 DB(supabase-first-bundle.sql 미적용)에서도 주문은 남긴다.
        // 무통장 표시는 주문번호 AFB 로도 알아볼 수 있다.
        if (/42703|PGRST204|does not exist|schema cache/i.test(t)) {
          const { payment_method: _m, payment_status: _s, approved_at: _a, ...slim } = row;
          r = await postRow(slim);
        }
        if (!r.ok) { console.error("manual order fail", r.status); return res.status(502).json({ error: "주문을 저장하지 못했어요. 잠시 후 다시 시도해주세요." }); }
      }
      await notifyChange(
        `📞 ${{ phone: "전화", kakao: "카톡", visit: "매장" }[channel]} 주문 등록 — ${productLabel} ${won(amount)}${paidNow ? "" : " (입금 대기)"}`
        + `\n받는 곳 ${venue}${row.recipient_name ? ` · ${row.recipient_name}` : ""}${eventDate ? `\n행사 ${eventDate}${row.event_time ? " " + row.event_time : ""}` : ""}`
        + `\n보내는 분 ${senderName}${senderPhone ? " " + senderPhone : ""}${row.ribbon ? `\n🎀 ${row.ribbon}` : ""}`
        + `\n${oid}`
      );
      await audit("manual", "order", oid, `amount=${amount} paid=${paidNow} channel=${channel}`);
      if (body.inboxId) await closeInbox({ id: body.inboxId, result: oid, supabaseUrl: SUPABASE_URL, headers: sb, fetchImpl: compatFetch }).catch(() => false);
      // 손님에게 그대로 보낼 수 있는 안내문. 전화 주문은 접수 문자가 나가는 경로가 없어
      // 손님 입장에선 '주문이 됐는지' 확인할 방법이 없었다. 관리자가 복사해 보내면 된다.
      const customerNote = [
        "[꽃안부] 주문이 접수되었습니다.",
        "",
        `상품: ${productLabel}`,
        ...(venue ? [`받는 곳: ${venue}`] : []),
        ...(eventDate ? [`받는 날: ${eventDate}${row.event_time ? " " + row.event_time : ""}`] : []),
        `결제금액: ${won(amount)}`,
        `주문번호: ${oid}`,
        "",
        ...(paidNow ? [] : [
          "입금 계좌: 기업은행 169-165982-04-025 (주)아마존",
          "입금 확인은 9시~19시에 합니다.",
          "",
        ]),
        `주문 조회: ${ORIGIN}/my?o=${encodeURIComponent(oid)}`,
        "문의 1577-2286",
      ].join("\n");
      return res.status(200).json({ ok: true, orderId: oid, customerNote, dispatchNote: channel === "visit" ? "" : dispatchNote(row) });
    }

    if (action === "deposit" || action === "void") {
      const oid = String(orderId || "").trim();
      if (!/^[A-Za-z0-9_-]{6,64}$/.test(oid)) return res.status(400).json({ error: "주문번호가 올바르지 않습니다." });
      const read = await readOrderRow(SUPABASE_URL, SERVICE_KEY, oid);
      if (!read.ok) return res.status(503).json({ error: "주문을 확인하지 못했어요. 잠시 후 다시 시도해주세요." });
      const row = read.row;
      if (!row) return res.status(404).json({ error: "해당 주문을 찾을 수 없어요." });
      if (row.status !== AWAITING) return res.status(409).json({ error: "입금 대기 중인 주문이 아니에요." });
      const isBank = row.payment_method === BANK_TRANSFER || row.payment_method === MANUAL_BANK || /^AFB/.test(oid);
      if (row.payment_method === VA_METHOD || !isBank) {
        return res.status(409).json({ error: "가상계좌 주문은 입금되면 자동으로 접수돼요. 취소는 토스 상점관리자에서 하거나 기한이 지나면 자동으로 닫힙니다." });
      }
      if (action === "deposit") {
        const out = await markDeposited(SUPABASE_URL, SERVICE_KEY, row);
        if (!out.ok) return res.status(503).json({ error: "입금 확인을 저장하지 못했어요. 잠시 후 다시 시도해주세요." });
        if (!out.matched) return res.status(409).json({ error: "이미 처리된 주문이에요. 새로고침해 주세요." });
        await audit("deposit", "order", oid, "");
        return res.status(200).json({ ok: true, notified: out.notified });
      }
      // 돈이 들어오지 않은 주문 닫기 — 환불할 것이 없으므로 상태만 바꾼다.
      const vr = await fetch(`${SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(oid)}&status=eq.${AWAITING}`, {
        method: "PATCH",
        headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" },
        body: JSON.stringify({ status: "canceled" }),
      });
      const vrows = vr.ok ? await vr.json().catch(() => []) : [];
      if (!vr.ok) return res.status(502).json({ error: "주문 취소를 저장하지 못했어요." });
      if (!Array.isArray(vrows) || !vrows.length) return res.status(409).json({ error: "이미 처리된 주문이에요. 새로고침해 주세요." });
      await notifyChange(`🗑 입금 전 주문 취소 — 관리 화면\n${row.product_label || "주문"}\n${oid}`);
      await audit("void", "order", oid, "");
      return res.status(200).json({ ok: true });
    }

    if (action === "status") {
      if (!orderId || typeof orderId !== "string" || orderId.length > 60) return res.status(400).json({ error: "주문번호가 올바르지 않습니다." });
      if (!ORDER_STATUS.has(status)) return res.status(400).json({ error: "상태 값이 올바르지 않습니다." });
      const patch = { status };
      const nowIso = new Date().toISOString();
      if (status === "new") patch.alerted_at = null;
      if (status === "ordered") patch.ordered_at = nowIso;
      if (status === "delivered" && !body.keepCompletedAt) patch.completed_at = nowIso;
      // 취소(환불)된 주문은 상태 변경 불가 — 환불 주문이 활성 주문으로 부활하는 사고 방지
      const r = await fetch(`${SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}&status=not.in.(canceled,${AWAITING},${EXPIRED},gift_wait)&cancel_requested_at=is.null`, {
        method: "PATCH",
        headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" },
        body: JSON.stringify(patch),
      });
      if (!r.ok) { console.error("order status fail", r.status, await r.text().catch(() => "")); return res.status(502).json({ error: "상태 변경에 실패했습니다." }); }
      const updated = await r.json().catch(() => []);
      if (!Array.isArray(updated) || !updated.length) return res.status(409).json({ error: "취소되었거나 환불 처리 중인 주문이라 상태를 바꿀 수 없어요. 입금 대기 주문이면 '입금 확인'을 먼저 눌러주세요. 선물 주문은 받는 분이 주소를 넣어야 바뀌어요." });
      // 텔레그램 버튼(order-confirm.js)으로 처리하면 방에 회신이 가는데, 관리 화면에서 바꾸면
      // 아무 흔적이 없어 나머지 두 분은 모른다 → 같은 문구로 맞춰준다(중복 발주 방지).
      const o = updated[0] || {};
      const LBL = { new: "접수(발주 전)로 되돌림", ordered: "발주 완료 처리", delivered: "배송완료 처리" };
      const EMO = { new: "↩️", ordered: "✅", delivered: "🚚" };
      await notifyChange(
        `${EMO[status] || "📋"} ${LBL[status] || status} — 관리 화면`
        + `\n${o.product_label || o.product_code || "주문"}${o.recipient_name ? ` · 받는분 ${o.recipient_name}` : ""}`
        + `\n${orderId}`
      );
      await audit("status", "order", orderId, `status=${status}`);
      return res.status(200).json({ ok: true });
    }

    // 배송완료 사진 보기(관리자) — 비공개 버킷 서명URL 발급
    if (action === "photo") {
      const oid = String(orderId || "").trim();
      if (!oid || oid.length > 64) return res.status(400).json({ error: "주문번호가 올바르지 않습니다." });
      const lr = await fetch(`${SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(oid)}&select=completed_photo,status,canceled_at,cancel_requested_at&limit=1`, { headers: sb });
      if (!lr.ok) return res.status(502).json({ error: "주문 상태를 확인하지 못해 사진을 열지 않았어요." });
      const rows = await lr.json().catch(() => []);
      const photoOrder = Array.isArray(rows) && rows[0];
      if (!photoOrder) return res.status(404).json({ error: "해당 주문을 찾을 수 없어요." });
      if (photoOrder.status === "canceled" || photoOrder.canceled_at || photoOrder.cancel_requested_at) {
        return res.status(409).json({ error: "취소되었거나 환불 처리 중인 주문은 사진 작업을 할 수 없어요." });
      }
      const path = photoOrder.completed_photo;
      if (!path) return res.status(404).json({ error: "이 주문엔 배송완료 사진이 없어요." });
      const sr = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/order-photos/${encodeURI(path)}`, {
        method: "POST", headers: { ...sb, "Content-Type": "application/json" }, body: JSON.stringify({ expiresIn: 600 }) });
      if (!sr.ok) return res.status(502).json({ error: "사진을 불러오지 못했어요." });
      const sd = await sr.json().catch(() => ({}));
      return res.status(200).json({ ok: true, url: sd.signedURL ? `${SUPABASE_URL}/storage/v1${sd.signedURL}` : null });
    }

    // 거래처 전용 주문 링크 발급 — 총무팀이 열면 계산서 정보가 채워진 채로 시작한다.
    if (action === "corplink") {
      const regno = String(body.regno || "").replace(/\D/g, "");
      if (!/^\d{10}$/.test(regno)) return res.status(400).json({ error: "사업자번호가 올바르지 않습니다." });
      const SECRET = process.env.CRON_SECRET || process.env.TOSS_SECRET_KEY || "";
      if (!SECRET) return res.status(503).json({ error: "링크 발급 설정이 필요해요." });
      const tok = crypto.createHmac("sha256", SECRET).update("corp:" + regno).digest("hex").slice(0, 24);
      await audit("create_order_link", "corp", "corporate_order_link");
      return res.status(200).json({ ok: true, url: `${ORIGIN}/?corp=${regno}&t=${tok}&utm_source=biz` });
    }

    // 배송사진 업로드 링크 발급 — 배달 기사/파트너 화원에게 전달(그 사람이 직접 도착사진 업로드)
    if (action === "link") {
      const oid = String(orderId || "").trim();
      if (!/^[A-Za-z0-9._-]{4,64}$/.test(oid)) return res.status(400).json({ error: "주문번호가 올바르지 않습니다." });
      let linkOrder = null;
      try {
        const lr = await compatFetchJson(
          `${SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(oid)}&select=status,canceled_at,cancel_requested_at&limit=1`,
          { headers: sb }, 2200,
        );
        if (!lr.response.ok) return res.status(502).json({ error: "주문 상태를 확인하지 못해 기사 링크를 만들지 않았어요." });
        linkOrder = Array.isArray(lr.data) && lr.data[0];
      } catch {
        return res.status(502).json({ error: "주문 상태를 확인하지 못해 기사 링크를 만들지 않았어요." });
      }
      if (!linkOrder) return res.status(404).json({ error: "해당 주문을 찾을 수 없어요." });
      if (linkOrder.status === "canceled" || linkOrder.canceled_at || linkOrder.cancel_requested_at) {
        return res.status(409).json({ error: "취소되었거나 환불 처리 중인 주문에는 기사 링크를 만들 수 없어요." });
      }
      const secret = getPhotoUploadSecret();
      if (!secret) return res.status(503).json({ error: "배송사진 링크 설정이 필요해요(PHOTO_UPLOAD_SECRET)." });
      const expiresAt = Math.floor(Date.now() / 1000) + PHOTO_UPLOAD_TTL_SECONDS;
      const token = signUploadToken(oid, expiresAt, secret);
      if (!token) return res.status(503).json({ error: "배송사진 링크를 만들지 못했어요." });
      await audit("create_delivery_link", "order", oid, `expires=${new Date(expiresAt * 1000).toISOString()}`);
      return res.status(200).json({
        ok: true,
        expiresAt,
        url: `${ORIGIN}/deliver.html?order=${encodeURIComponent(oid)}&e=${expiresAt}&t=${encodeURIComponent(token)}`,
      });
    }

    // 목록 (기본)
    const limit = Math.min(200, Math.max(1, parseInt(body.limit, 10) || 100));
    let r = await fetch(`${SUPABASE_URL}/rest/v1/orders?select=${ORDER_COLS}&order=created_at.desc&limit=${limit}`, { headers: sb });
    // receipt_url 칸이 없는 DB 여도 목록은 떠야 한다(12/8 영수증 버튼 추가).
    if (!r.ok) r = await fetch(`${SUPABASE_URL}/rest/v1/orders?select=${ORDER_COLS.split(",").filter((c) => c !== "receipt_url").join(",")}&order=created_at.desc&limit=${limit}`, { headers: sb });
    if (!r.ok) { console.error("orders list fail", r.status, await r.text().catch(() => "")); return res.status(502).json({ error: "주문을 불러오지 못했습니다." }); }
    const orders = await r.json().catch(() => []);
    if (auth.role === "owner" && Array.isArray(orders)) await labelOrders(orders, { supabaseUrl: SUPABASE_URL, headers: sb });
    if (Array.isArray(orders)) for (const order of orders) delete order.user_id;
    return res.status(200).json({ ok: true, orders: Array.isArray(orders) ? orders : [] });
  }

  // ─────────────────────── 꽃집·화원 가게 (11/5 꽃집 페이지 2단계) ───────────────────────
  // 가게 목록·미리 만들기·승인·사장님 연결 코드·화환 발주(화원 배정)·정산표. owner 전용. 로직은 lib/dispatch.mjs.
  if (body.resource === "shops") {
    const out = await adminShops(body).catch((e) => { console.error("admin shops", e && e.message); return { status: 503, json: { error: "잠시 후 다시 시도해 주세요." } }; });
    if (out.status === 200 && body.action && body.action !== "list" && body.action !== "dispatch-of" && body.action !== "settle") {
      await audit(String(body.action), "shops", String(body.shopId || body.orderId || body.id || body.slug || ""), "");
    }
    return res.status(out.status).json(out.json);
  }

  // ─────────────────────── 법인 거래처 계정 링크 발급 ───────────────────────
  // tier-1 서명(corp:regno, 기존 '전용 주문 링크'와 동일 토큰)으로 corp.html 대시보드 링크 생성.
  // 별도 테이블 불필요 — 연결된 Supabase 그대로 동작. 결제·order 블록 불변.
  if (body.resource === "corp") {
    if (body.action === "acctlink") {
      const CSECRET = process.env.CRON_SECRET || process.env.TOSS_SECRET_KEY || "";
      if (!CSECRET) return res.status(503).json({ error: "링크 발급 설정이 필요해요(CRON_SECRET)." });
      const regno = String(body.regno || "").replace(/\D/g, "");
      if (!/^\d{10}$/.test(regno)) return res.status(400).json({ error: "사업자번호 10자리가 필요합니다." });
      const tok = crypto.createHmac("sha256", CSECRET).update("corp:" + regno).digest("hex").slice(0, 24);
      await audit("create_account_link", "corp", "corporate_account_link");
      return res.status(200).json({ ok: true, url: `${ORIGIN}/corp.html?corp=${regno}&t=${tok}` });
    }
    // 한 달 치 법인 주문(12/30) → 관리 화면이 거래명세서·계산서 목록 엑셀로 만든다. 주문 목록(최근 200건)에 안 걸리게 달로 따로 읽는다.
    if (body.action === "month") {
      if (auth.role !== "owner") return res.status(403).json({ error: "사장님만 볼 수 있어요." });
      const m = /^(20\d\d)-(0[1-9]|1[0-2])$/.exec(String(body.month || ""));
      if (!m) return res.status(400).json({ error: "달을 다시 골라 주세요." });
      const at = (mon) => new Date(Date.UTC(+m[1], mon, 1) - 9 * 3600e3).toISOString();   // 한국 시각 그 달 1일 0시
      const cols = "order_id,created_at,status,product_label,amount,paid_amount,payment_method,sender_name,recipient_name,canceled_at,cancel_requested_at,corp_name,corp_regno,corp_email,corp_ceo,corp_addr,invoice_issued";
      const r = await fetch(`${SUPABASE_URL}/rest/v1/orders?corp_name=not.is.null&created_at=gte.${at(+m[2] - 1)}&created_at=lt.${at(+m[2])}&select=${cols}&order=created_at.asc&limit=1000`, { headers: sb });
      if (!r.ok) { console.error("corp month fail", r.status, await r.text().catch(() => "")); return res.status(502).json({ error: "법인 주문을 불러오지 못했어요." }); }
      const orders = await r.json().catch(() => null);
      if (!Array.isArray(orders)) return res.status(502).json({ error: "법인 주문을 불러오지 못했어요." });
      if (orders.length >= 1000) return res.status(409).json({ error: "한 달 주문이 1,000건을 넘어 한 번에 만들 수 없어요." });
      await audit("export_month", "corp", m[0], `orders=${orders.length}`);
      return res.status(200).json({ ok: true, orders });
    }
    // 계산서 발행완료 표시 → 거래처 대시보드에 '발행완료/대기'로 보임 (invoice_issued 컬럼)
    if (body.action === "invoice") {
      const oid = String(body.order_id || "").trim();
      if (!oid || oid.length > 64) return res.status(400).json({ error: "주문번호가 올바르지 않습니다." });
      const issued = body.issued !== false;
      const r = await fetch(`${SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(oid)}&status=neq.canceled&cancel_requested_at=is.null&select=order_id`, {
        method: "PATCH", headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" },
        body: JSON.stringify({ invoice_issued: issued }),
      });
      if (!r.ok) { console.error("corp invoice fail", r.status, await r.text().catch(() => "")); return res.status(502).json({ error: "계산서 상태 변경 실패.(invoice_issued 컬럼 확인 — supabase-corp.sql 실행)" }); }
      const updated = await r.json().catch(() => []);
      if (!Array.isArray(updated) || !updated.length) return res.status(409).json({ error: "취소되었거나 환불 처리 중인 주문은 계산서 상태를 바꿀 수 없어요." });
      await notifyChange(`🧾 계산서 ${issued ? "발행완료" : "대기"} — 주문 ${oid}`, QUIET);
      await audit("invoice", "corp", oid, `issued=${issued}`);
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: "알 수 없는 요청입니다." });
  }

  // ─────────────────────── 갤러리 사진 관리 (삭제/숨김/순서) ───────────────────────
  if (body.resource === "gallery") {
    const { action } = body;
    if (action === "delete") {
      if (!/^[0-9a-f-]{36}$/i.test(body.id || "")) return res.status(400).json({ error: "id가 올바르지 않습니다." });
      // 무엇을 지웠는지 알림에 담으려면 지우기 전에 읽어야 한다(지운 뒤엔 알 길이 없다).
      let gnm = "";
      try {
        const q = await fetch(`${SUPABASE_URL}/rest/v1/gallery_items?id=eq.${body.id}&select=name&limit=1`, { headers: sb });
        if (q.ok) gnm = ((((await q.json().catch(() => [])) || [])[0]) || {}).name || "";
      } catch { /* 이름 못 읽어도 삭제는 진행 */ }
      const r = await fetch(`${SUPABASE_URL}/rest/v1/gallery_items?id=eq.${body.id}`, { method: "DELETE", headers: sb });
      if (!r.ok) return res.status(502).json({ error: "삭제에 실패했습니다." });
      await notifyChange(`🗑 갤러리 사진 삭제 — ${gnm || "이름 없음"}\n되돌릴 수 없어요`, QUIET);
      await audit("delete", "gallery", body.id);
      return res.status(200).json({ ok: true });
    }
    if (action === "save") {
      if (!/^[0-9a-f-]{36}$/i.test(body.id || "")) return res.status(400).json({ error: "id가 올바르지 않습니다." });
      const patch = {};
      if (typeof body.visible === "boolean") patch.visible = body.visible;
      if (body.sort != null && Number.isFinite(+body.sort)) patch.sort = Math.max(0, Math.min(99999, parseInt(body.sort, 10)));
      const r = await fetch(`${SUPABASE_URL}/rest/v1/gallery_items?id=eq.${body.id}`, {
        method: "PATCH", headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" }, body: JSON.stringify(patch) });
      if (!r.ok) return res.status(502).json({ error: "저장에 실패했습니다." });
      // 순서(▲▼)는 알리지 않는다 — 한 번 정리할 때마다 알림이 쏟아진다. 손님에게 보이고 안 보이고만 알린다.
      if (typeof body.visible === "boolean") {
        const g = ((await r.json().catch(() => [])) || [])[0];
        await notifyChange(`🖼 갤러리 사진 ${body.visible ? "다시 보임" : "숨김"} — ${g?.name || "이름 없음"}`, QUIET);
      }
      await audit("save", "gallery", body.id, typeof body.visible === "boolean" ? `visible=${body.visible}` : "sort_changed");
      return res.status(200).json({ ok: true });
    }
    const r = await fetch(`${SUPABASE_URL}/rest/v1/gallery_items?select=id,category,name,sub,photo_url,visible,sort&order=sort.asc,created_at.desc`, { headers: sb });
    return res.status(r.ok ? 200 : 502).json(r.ok ? { ok: true, items: await r.json().catch(() => []) } : { error: "불러오지 못했습니다." });
  }

  // ─────────────────────── 보낸 꽃 사진 (10/29) ───────────────────────
  // 후보함(pending) → [공개](리본 가린 사진을 gallery/sent/ 에 새로 저장) · [숨김] · [삭제]. lib/sent-photos.mjs.
  // 원본은 비공개 order-photos/sent-raw/(텔레그램·관리 화면) 또는 주문 배송완료 사진 그대로(source=order, 지우지 않음).
  if (body.resource === "sent") {
    const { action } = body;
    const NO_TABLE = "보낸 꽃 사진 표가 아직 없어요. supabase-sent-photos.sql 을 먼저 실행해야 해요.";
    const tableErr = (r, msg) => res.status(r.status === 404 ? 503 : 502).json({ error: r.status === 404 ? NO_TABLE : msg });
    const idOk = /^[0-9a-f-]{36}$/i.test(body.id || "");
    const one = async () => {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/sent_photos?id=eq.${body.id}&select=*&limit=1`, { headers: sb });
      return r.ok ? (((await r.json().catch(() => [])) || [])[0] || null) : null;
    };
    const patchRow = async (patch) => fetch(`${SUPABASE_URL}/rest/v1/sent_photos?id=eq.${body.id}`, {
      method: "PATCH", headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" }, body: JSON.stringify(patch) });
    const fields = () => {
      const f = {};
      if (body.title !== undefined) f.title = cleanText(body.title, 60) || null;
      if (body.area !== undefined) f.area = cleanText(body.area, 20) || null;
      if (body.category !== undefined) f.category = SENT_CATS.includes(body.category) ? body.category : null;
      if (body.product_code !== undefined) {
        const pc = String(body.product_code || "").trim();
        f.product_code = /^[A-Z]{2,3}-[A-Za-z0-9-]{1,24}$/.test(pc) ? pc : null;
      }
      return f;
    };
    const publicPath = (url) => {
      const pre = `${SUPABASE_URL}/storage/v1/object/public/gallery/`;
      const p = String(url || "").startsWith(pre) ? String(url).slice(pre.length) : "";
      return p.startsWith("sent/") && !p.includes("..") ? p : "";
    };
    const dropPublic = (url) => {
      const p = publicPath(url);
      return p ? fetch(`${SUPABASE_URL}/storage/v1/object/gallery/${p}`, { method: "DELETE", headers: sb }).catch(() => null) : null;
    };

    if (action === "list") {
      if (auth.role === "owner") await importOrderPhotos(SUPABASE_URL, SERVICE_KEY).catch(() => 0);
      const r = await fetch(`${SUPABASE_URL}/rest/v1/sent_photos?select=*&order=created_at.desc&limit=300`, { headers: sb });
      if (!r.ok) return tableErr(r, "불러오지 못했어요.");
      const items = await r.json().catch(() => []);
      const signed = await signRaw(SUPABASE_URL, SERVICE_KEY, items.map((v) => v.raw_path));
      return res.status(200).json({ ok: true, items: items.map((v) => ({ ...v, raw_url: signed[v.raw_path] || null })) });
    }
    if (action === "upload") {
      const dec = decodeJpegBase64(body.imageBase64);
      if (dec.err) return res.status(413).json({ error: dec.err });
      const put = await putRaw(SUPABASE_URL, SERVICE_KEY, dec.buf);
      if (put.err) return res.status(502).json({ error: "사진 저장에 실패했어요. 잠시 후 다시 해 주세요." });
      const r = await fetch(`${SUPABASE_URL}/rest/v1/sent_photos`, {
        method: "POST", headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" },
        body: JSON.stringify({ status: "pending", source: "admin", raw_path: put.path, shot_on: kstDate(Date.now()), ...fields() }),
      });
      if (!r.ok) { await dropRaw(SUPABASE_URL, SERVICE_KEY, put.path); return tableErr(r, "저장에 실패했어요."); }
      const item = ((await r.json().catch(() => [])) || [])[0] || null;
      const signed = item ? await signRaw(SUPABASE_URL, SERVICE_KEY, [item.raw_path]) : {};
      await audit("upload", "sent", item && item.id);
      return res.status(200).json({ ok: true, item: item && { ...item, raw_url: signed[item.raw_path] || null } });
    }
    if (!idOk && !String(action || "").startsWith("tg-")) return res.status(400).json({ error: "id가 올바르지 않습니다." });
    if (action === "raw") {
      const v = await one();
      if (!v) return res.status(404).json({ error: "사진을 찾지 못했어요." });
      let buf = v.raw_path ? await readRaw(SUPABASE_URL, SERVICE_KEY, v.raw_path) : null;
      if (!buf && publicPath(v.photo_url)) {
        const r = await fetch(v.photo_url).catch(() => null);
        if (r && r.ok) buf = Buffer.from(await r.arrayBuffer());
      }
      if (!buf) return res.status(404).json({ error: "원본 사진을 찾지 못했어요. 배송완료 사진이 바뀌었을 수 있어요." });
      return res.status(200).json({ ok: true, dataUrl: `data:image/jpeg;base64,${buf.toString("base64")}` });
    }
    if (action === "save") {
      const r = await patchRow(fields());
      if (!r.ok) return tableErr(r, "저장에 실패했어요.");
      return res.status(200).json({ ok: true });
    }
    if (action === "publish") {
      const v = await one();
      if (!v) return res.status(404).json({ error: "사진을 찾지 못했어요." });
      const upl = await uploadPhotoToGallery(body.imageBase64, "sent", SUPABASE_URL, SERVICE_KEY);
      if (upl.err) return res.status(413).json({ error: upl.err });
      const r = await patchRow({ ...fields(), status: "shown", photo_url: upl.url });
      if (!r.ok) { await dropPublic(upl.url); return tableErr(r, "공개하지 못했어요."); }
      if (v.photo_url && v.photo_url !== upl.url) await dropPublic(v.photo_url);
      const g = ((await r.json().catch(() => [])) || [])[0] || {};
      await notifyChange(`🖼 보낸 꽃 사진 공개 — ${g.title || "이름 없음"}`, QUIET);
      await audit("publish", "sent", body.id);
      return res.status(200).json({ ok: true, item: g });
    }
    if (action === "hide" || action === "pending") {
      const v = await one();
      if (!v) return res.status(404).json({ error: "사진을 찾지 못했어요." });
      const r = await patchRow({ status: action === "hide" ? "hidden" : "pending" });
      if (!r.ok) return tableErr(r, "저장에 실패했어요.");
      if (v.status === "shown") await notifyChange(`🖼 보낸 꽃 사진 내림 — ${v.title || "이름 없음"}`, QUIET);
      await audit(action, "sent", body.id);
      return res.status(200).json({ ok: true });
    }
    if (action === "delete") {
      const v = await one();
      if (!v) return res.status(404).json({ error: "사진을 찾지 못했어요." });
      const r = await fetch(`${SUPABASE_URL}/rest/v1/sent_photos?id=eq.${body.id}`, { method: "DELETE", headers: sb });
      if (!r.ok) return tableErr(r, "삭제에 실패했어요.");
      await dropRaw(SUPABASE_URL, SERVICE_KEY, v.raw_path); // sent-raw/ 만 지운다. 배송완료 사진은 그대로
      await dropPublic(v.photo_url);
      if (v.status === "shown") await notifyChange(`🗑 보낸 꽃 사진 삭제 — ${v.title || "이름 없음"}`, QUIET);
      await audit("delete", "sent", body.id);
      return res.status(200).json({ ok: true });
    }

    // 텔레그램 연결 — 주문 알림 봇이 이 사이트로 사진을 보내게 한다(웹후크). 키 값은 화면에 보내지 않는다.
    const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
    const want = webhookUrl(ORIGIN);
    if (action === "tg-status") {
      if (!token || !chat) return res.status(200).json({ ok: true, tg: { ready: false } });
      const [info, me, ch] = await Promise.all([tgCall(token, "getWebhookInfo"), tgCall(token, "getMe"), tgCall(token, "getChat", { chat_id: chat })]);
      let admin = false;
      if (me.ok && ch.ok && ch.result.type !== "private") {
        const m = await tgCall(token, "getChatMember", { chat_id: chat, user_id: me.result.id });
        admin = !!(m.ok && ["administrator", "creator"].includes(m.result.status));
      }
      const url = info.ok ? String(info.result.url || "") : "";
      let otherHost = "";
      if (url && url !== want) { try { otherHost = new URL(url).host; } catch { otherHost = "알 수 없음"; } }
      return res.status(200).json({ ok: true, tg: {
        ready: true,
        connected: url === want,
        otherHost,
        pending: info.ok ? info.result.pending_update_count || 0 : 0,
        lastError: info.ok && url === want ? String(info.result.last_error_message || "").slice(0, 160) : "",
        lastErrorAt: info.ok && url === want ? info.result.last_error_date || 0 : 0,
        bot: me.ok ? me.result.username || "" : "",
        readsAll: me.ok ? !!me.result.can_read_all_group_messages : false,
        chatType: ch.ok ? ch.result.type : "",
        chatTitle: ch.ok ? cleanText(ch.result.title || "", 60) : "",
        botAdmin: admin,
      } });
    }
    if (action === "tg-connect") {
      if (!token || !chat) return res.status(400).json({ error: "텔레그램 키가 없어서 연결할 수 없어요." });
      const probe = await fetch(`${SUPABASE_URL}/rest/v1/sent_photos?select=id&limit=1`, { headers: sb });
      if (!probe.ok) return tableErr(probe, "사진 표를 확인하지 못했어요.");
      const info = await tgCall(token, "getWebhookInfo");
      const cur = info.ok ? String(info.result.url || "") : "";
      if (cur && cur !== want && body.force !== true) {
        let host = "알 수 없음"; try { host = new URL(cur).host; } catch { /* 그대로 */ }
        return res.status(409).json({ error: `이 봇은 이미 다른 곳(${host})으로 연결돼 있어요. 다른 프로그램이 쓰는 봇일 수 있어서 멈췄어요.` });
      }
      const r = await tgCall(token, "setWebhook", { url: want, secret_token: webhookSecret(token), allowed_updates: ["message"], max_connections: 1 });
      if (!r.ok) return res.status(502).json({ error: `텔레그램 연결에 실패했어요. ${r.description || ""}`.trim() });
      await notifyChange("📷 이제 이 방에 꽃 사진을 올리면 관리 화면 '보낸 꽃 사진'으로 들어가요. 주문 알림에 답장으로 보내면 어느 주문 사진인지도 같이 붙어요.", QUIET);
      await audit("tg-connect", "sent", "webhook");
      return res.status(200).json({ ok: true });
    }
    if (action === "tg-disconnect") {
      if (!token) return res.status(400).json({ error: "텔레그램 키가 없어요." });
      const info = await tgCall(token, "getWebhookInfo");
      if (info.ok && info.result.url && info.result.url !== want) return res.status(409).json({ error: "이 사이트가 연결한 것이 아니라서 끄지 않았어요." });
      const r = await tgCall(token, "deleteWebhook", {});
      if (!r.ok) return res.status(502).json({ error: "끄지 못했어요." });
      await audit("tg-disconnect", "sent", "webhook");
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: "알 수 없는 요청입니다." });
  }

  // ─────────────────────── 사진 위치 맞추기 (10/18) ───────────────────────
  // 사진 파일은 그대로, 중심(x·y %)·확대·꽉채움/전체보임·숨김만 photo_meta 에 저장한다(supabase-photo-home.sql).
  // 코드 안 원래 사진첩·상품 사진도 같은 표로 덮는다. 표가 없으면 안내만 하고 아무것도 안 바뀐다.
  if (body.resource === "photometa") {
    const { action } = body;
    const NO_TABLE = "사진 위치 저장 칸이 아직 없어요. supabase-photo-home.sql 을 먼저 실행해야 해요.";
    if (action === "save" || action === "reset") {
      const key = String(body.key || "");
      if (!/^\/(photos|storage\/v1\/object\/public)\/[^?#]{1,380}$/.test(key) || key.includes("..")) {
        return res.status(400).json({ error: "사진 주소가 올바르지 않습니다." });
      }
      if (action === "reset") {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/photo_meta?key=eq.${encodeURIComponent(key)}`, { method: "DELETE", headers: sb });
        if (!r.ok) return res.status(r.status === 404 ? 503 : 502).json({ error: r.status === 404 ? NO_TABLE : "되돌리지 못했어요." });
        await audit("reset", "photometa", key.slice(0, 120));
        return res.status(200).json({ ok: true });
      }
      const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n * 10) / 10)) : d; };
      const row = {
        key,
        x: num(body.x, 0, 100, 50), y: num(body.y, 0, 100, 50), zoom: num(body.zoom, 1, 3, 1),
        fit: body.fit === "contain" ? "contain" : "cover",
        hidden: body.hidden === true,
        updated_at: new Date().toISOString(),
      };
      const r = await fetch(`${SUPABASE_URL}/rest/v1/photo_meta?on_conflict=key`, {
        method: "POST", headers: { ...sb, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(row),
      });
      if (!r.ok) {
        console.error("photometa save fail", r.status, await r.text().catch(() => ""));
        return res.status(r.status === 404 ? 503 : 502).json({ error: r.status === 404 ? NO_TABLE : "저장에 실패했습니다." });
      }
      // 위치 조정은 알리지 않는다(맞출 때마다 알림이 쏟아진다). 숨김만 알린다.
      if (body.hiddenChanged === true) await notifyChange(`🖼 사진첩 사진 ${row.hidden ? "숨김" : "다시 보임"} — ${clean(body.label, 40) || key.split("/").pop()}`, QUIET);
      await audit("save", "photometa", key.slice(0, 120), `fit=${row.fit} zoom=${row.zoom} hidden=${row.hidden}`);
      return res.status(200).json({ ok: true });
    }
    const r = await fetch(`${SUPABASE_URL}/rest/v1/photo_meta?select=key,x,y,zoom,fit,hidden`, { headers: sb });
    if (!r.ok) return res.status(200).json({ ok: true, ready: false, items: [] });
    return res.status(200).json({ ok: true, ready: true, items: await r.json().catch(() => []) });
  }

  // ─────────────────────── 파트너 QR (10/20, admin-partner.html) ───────────────────────
  // 장례식장·예식장·웨딩 업체에 둘 무료 부고장·청첩장 QR. 파트너 코드(ref)가 부고장·청첩장(cards.data.ref)과
  // 거기서 들어온 화환 주문(orders.utm_source='card', utm_campaign=ref)에 따라가서 파트너별로 센다.
  // 명단은 site_settings key='partners' 한 줄(supabase-photo-home.sql 의 표). 그 표는 누구나 읽을 수 있어서 메모·연락처는 두지 않는다.
  // 소개비 같은 돈 계산은 없다(장례업계 알선 대가는 공정위 제재 사례가 있다).
  if (body.resource === "partner") {
    if (body.action === "save") {
      const raw = Array.isArray(body.list) ? body.list.slice(0, 300) : [];
      const seen = new Set();
      const list = raw.map((p) => ({
        code: String(p.code || "").trim(),
        kind: ["f", "w", "p"].includes(p.kind) ? p.kind : "p",
        name: clean(p.name, 40), venue: clean(p.venue, 60), addr: clean(p.addr, 120),
        nb: p.nb === true,
        at: /^\d{4}-\d{2}-\d{2}$/.test(String(p.at || "")) ? String(p.at) : new Date().toISOString().slice(0, 10),
      })).filter((p) => /^[A-Za-z0-9_-]{1,30}$/.test(p.code) && p.name && !seen.has(p.code) && seen.add(p.code));
      const r = await fetch(`${SUPABASE_URL}/rest/v1/site_settings?on_conflict=key`, {
        method: "POST", headers: { ...sb, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ key: "partners", value: { list }, updated_at: new Date().toISOString() }),
      });
      if (!r.ok) return res.status(r.status === 404 ? 503 : 502).json({ error: r.status === 404 ? "저장 칸이 아직 없어요. supabase-photo-home.sql 을 먼저 실행해야 해요." : "저장에 실패했습니다." });
      await audit("save", "partner", "partners", `${list.length}곳`);
      return res.status(200).json({ ok: true, list });
    }
    if (body.action === "stats") {
      // 최근 N일(기본 90). 부고장·청첩장은 지워지면(발인 7일·예식 30일 뒤) 표에서도 빠진다 — 오래된 수는 주문 쪽이 남는다.
      const days = Math.max(1, Math.min(365, Math.trunc(Number(body.days)) || 90));
      const since = new Date(Date.now() - days * 86400000).toISOString();
      const [cr, or] = await Promise.all([
        fetch(`${SUPABASE_URL}/rest/v1/cards?select=kind,views,ref:data->>ref,ty:data->>ty&created_at=gte.${since}&limit=5000`, { headers: sb }),
        fetch(`${SUPABASE_URL}/rest/v1/orders?select=amount,status,utm_medium,utm_campaign&utm_source=eq.card&created_at=gte.${since}&limit=5000`, { headers: sb }),
      ]);
      const cards = cr.ok ? await cr.json().catch(() => []) : [];
      const orders = or.ok ? await or.json().catch(() => []) : [];
      const by = {};
      const row = (k) => (by[k] = by[k] || { f: 0, w: 0, t: 0, views: 0, orders: 0, amount: 0 });
      cards.forEach((c) => { const x = row(c.ref || ""); x[c.ty === "t" ? "t" : c.kind === "w" ? "w" : "f"]++; x.views += Number(c.views) || 0; });
      orders.filter((o) => o.status !== "canceled" && o.status !== "expired").forEach((o) => { const x = row(o.utm_campaign || ""); x.orders++; x.amount += Number(o.amount) || 0; });
      return res.status(200).json({ ok: true, days, by, cardsReady: cr.ok, ordersReady: or.ok });
    }
    const r = await fetch(`${SUPABASE_URL}/rest/v1/site_settings?key=eq.partners&select=value`, { headers: sb });
    if (!r.ok) return res.status(200).json({ ok: true, ready: false, list: [] });
    const rows = await r.json().catch(() => []);
    return res.status(200).json({ ok: true, ready: true, list: (rows[0] && rows[0].value && rows[0].value.list) || [] });
  }

  // ─────────────────────── 홈 화면 관리 (10/18) ───────────────────────
  // 칸 순서·숨김, 맨 위 대표 상품(최대 3), 시즌 띠. site_settings key='home' 한 줄에 JSON.
  // 칸 안 디자인은 못 바꾼다 — 잘못 눌러도 홈이 깨지지 않게 정해진 칸 이름만 받는다.
  if (body.resource === "home") {
    // 홈 칸 이름 = index.html section 의 data-home. 앞 6개는 순서를 바꿀 수 있고, corp·reviews 는 숨김만.
    const HOME_SECTIONS = ["occ", "ways", "paste", "payguide", "best", "wed", "corp", "reviews"];
    if (body.action === "save") {
      const v = body.value || {};
      const order = Array.isArray(v.order) ? v.order.filter((k) => HOME_SECTIONS.includes(k)) : [];
      const seen = new Set(); const ord = order.filter((k) => !seen.has(k) && seen.add(k));
      HOME_SECTIONS.forEach((k) => { if (!seen.has(k)) ord.push(k); });
      const hidden = Array.isArray(v.hidden) ? [...new Set(v.hidden.filter((k) => HOME_SECTIONS.includes(k)))] : [];
      const featured = Array.isArray(v.featured)
        ? [...new Set(v.featured.map(String).filter((pc) => VALID_PC.has(pc) || /^CU-\d{4}$/.test(pc)))].slice(0, 3) : [];
      const b = v.banner || {};
      const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) ? String(s) : "";
      const link = String(b.link || "").trim();
      const banner = {
        on: b.on === true,
        text: clean(b.text, 60) || "",
        link: /^\/[^\s]{0,200}$/.test(link) ? link : "",
        from: dateOk(b.from), to: dateOk(b.to),
      };
      const value = { order: ord, hidden, featured, banner };
      const r = await fetch(`${SUPABASE_URL}/rest/v1/site_settings?on_conflict=key`, {
        method: "POST", headers: { ...sb, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ key: "home", value, updated_at: new Date().toISOString() }),
      });
      if (!r.ok) {
        console.error("home save fail", r.status, await r.text().catch(() => ""));
        return res.status(r.status === 404 ? 503 : 502).json({ error: r.status === 404 ? "홈 설정 칸이 아직 없어요. supabase-photo-home.sql 을 먼저 실행해야 해요." : "저장에 실패했습니다." });
      }
      await notifyChange(`🏠 홈 화면 바뀜 — 숨긴 칸 ${hidden.length}개 · 대표 상품 ${featured.length}개${banner.on ? ` · 띠 "${banner.text}"` : ""}`, QUIET);
      await audit("save", "home", "home", JSON.stringify(value).slice(0, 300));
      return res.status(200).json({ ok: true, value });
    }
    const r = await fetch(`${SUPABASE_URL}/rest/v1/site_settings?key=eq.home&select=value`, { headers: sb });
    if (!r.ok) return res.status(200).json({ ok: true, ready: false, value: null });
    const rows = await r.json().catch(() => []);
    return res.status(200).json({ ok: true, ready: true, value: (rows[0] && rows[0].value) || null });
  }

  // ─────────────────────── 홈 리뷰사진 관리 ───────────────────────
  if (body.resource === "review") {
    const { action } = body;
    const REVIEW_CATS = new Set(["condolence", "congrats", "orchid", "plant", "basket", "bouquet", ""]);
    if (action === "add") {
      const upl = await uploadPhotoToGallery(body.imageBase64, "review", SUPABASE_URL, SERVICE_KEY);
      if (upl.err) return res.status(413).json({ error: upl.err });
      const cap = clean(body.caption, 80) || null;
      const cat = REVIEW_CATS.has(body.cat) ? (body.cat || null) : null;
      const sort = Number.isFinite(+body.sort) ? Math.max(0, Math.min(9999, parseInt(body.sort, 10) || 0)) : 999;
      const r = await fetch(`${SUPABASE_URL}/rest/v1/home_reviews`, {
        method: "POST", headers: { ...sb, "Content-Type": "application/json", Prefer: "return=representation" },
        body: JSON.stringify({ photo_url: upl.url, caption: cap, cat, sort, visible: true }),
      });
      if (!r.ok) { console.error("review insert fail", r.status, await r.text().catch(() => "")); return res.status(502).json({ error: "저장에 실패했습니다." }); }
      const rows = await r.json().catch(() => []);
      await notifyChange(`🏠 홈 사진 추가${cap ? ` — ${cap}` : ""}${cat ? ` (${CAT_LABEL[cat] || cat})` : ""}`, QUIET);
      const added = Array.isArray(rows) ? rows[0] : rows;
      await audit("add", "review", added && added.id);
      return res.status(200).json({ ok: true, item: Array.isArray(rows) ? rows[0] : rows });
    }
    if (action === "save" || action === "delete") {
      const id = String(body.id || "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: "id가 올바르지 않습니다." });
      if (action === "delete") {
        // 지운 뒤엔 무엇이었는지 알 수 없으므로 먼저 읽는다
        let rcap = "";
        try {
          const q = await fetch(`${SUPABASE_URL}/rest/v1/home_reviews?id=eq.${id}&select=caption&limit=1`, { headers: sb });
          if (q.ok) rcap = ((((await q.json().catch(() => [])) || [])[0]) || {}).caption || "";
        } catch { /* 이름 못 읽어도 삭제는 진행 */ }
        const r = await fetch(`${SUPABASE_URL}/rest/v1/home_reviews?id=eq.${id}`, { method: "DELETE", headers: sb });
        if (!r.ok) return res.status(502).json({ error: "삭제에 실패했습니다." });
        await notifyChange(`🗑 홈 사진 삭제${rcap ? ` — ${rcap}` : ""}\n되돌릴 수 없어요`, QUIET);
        await audit("delete", "review", id);
        return res.status(200).json({ ok: true });
      }
      const patch = {};
      if (body.caption != null) patch.caption = clean(body.caption, 80) || null;
      if (typeof body.visible === "boolean") patch.visible = body.visible;
      if (body.sort != null && Number.isFinite(+body.sort)) patch.sort = Math.max(0, Math.min(9999, parseInt(body.sort, 10)));
      const r = await fetch(`${SUPABASE_URL}/rest/v1/home_reviews?id=eq.${id}`, {
        method: "PATCH", headers: { ...sb, "Content-Type": "application/json", Prefer: "return=minimal" },
        body: JSON.stringify(patch),
      });
      if (!r.ok) return res.status(502).json({ error: "저장에 실패했습니다." });
      // 순서는 알리지 않는다(▲▼ 연타 = 알림 폭탄). 보임/숨김만.
      if (typeof body.visible === "boolean") await notifyChange(`🏠 홈 사진 ${body.visible ? "다시 보임" : "숨김"}`, QUIET);
      await audit("save", "review", id, typeof body.visible === "boolean" ? `visible=${body.visible}` : "content_or_sort_changed");
      return res.status(200).json({ ok: true });
    }
    // 목록 (기본): 숨김 포함 전체 (관리자용)
    const r = await fetch(`${SUPABASE_URL}/rest/v1/home_reviews?select=id,photo_url,caption,cat,sort,visible&order=sort.asc,created_at.asc`, { headers: sb });
    if (!r.ok) return res.status(502).json({ error: "리뷰를 불러오지 못했습니다." });
    const reviews = await r.json().catch(() => []);
    return res.status(200).json({ ok: true, reviews: Array.isArray(reviews) ? reviews : [] });
  }

  // ─────────────────────── 상품 편집 (기본) ───────────────────────
  const { pc, name, subtitle, description, status, photos, newPhotoBase64 } = body;
  // 정적 106개 + 관리자가 만든 신규상품(CU-). CU-도 여기로 받아야 편집 시트에서 이름·설명·사진·품절을
  // 고칠 수 있다(예전엔 400 → 만든 상품을 영영 수정 못 했음). 아래 upsert 는 merge-duplicates 라
  // cat·price·is_custom·active 를 건드리지 않으므로 신규상품 정보가 날아가지 않는다.
  if (!VALID_PC.has(pc) && !/^CU-\d{4}$/.test(pc || "")) return res.status(400).json({ error: "상품 코드가 올바르지 않습니다." });

  let finalPhotos = [];
  if (Array.isArray(photos)) {
    for (const p of photos) {
      const ok = allowedPhoto(p, SUPABASE_URL);
      if (ok && !finalPhotos.includes(ok)) finalPhotos.push(ok);
    }
    finalPhotos = finalPhotos.slice(0, MAX_PHOTOS);
  }

  if (newPhotoBase64) {
    if (typeof newPhotoBase64 !== "string" || newPhotoBase64.length > MAX_B64) return res.status(413).json({ error: "사진 용량이 큽니다. 더 작게 찍어 올려주세요." });
    if (finalPhotos.length >= MAX_PHOTOS) return res.status(400).json({ error: `사진은 최대 ${MAX_PHOTOS}장까지예요.` });
    let buf;
    try { buf = Buffer.from(newPhotoBase64.replace(/^data:image\/\w+;base64,/, ""), "base64"); }
    catch { return res.status(400).json({ error: "사진 데이터를 읽을 수 없습니다." }); }
    if (!buf.length || buf.length > MAX_BYTES) return res.status(413).json({ error: "사진 용량이 큽니다. (3MB 이하)" });
    if (!(buf[0] === 0xFF && buf[1] === 0xD8)) return res.status(400).json({ error: "JPG 이미지만 올릴 수 있어요." });
    const path = `product/${encodeURIComponent(pc)}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.jpg`;
    const up = await fetch(`${SUPABASE_URL}/storage/v1/object/gallery/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "image/jpeg", "x-upsert": "true" },
      body: buf,
    });
    if (!up.ok) { console.error("product photo upload fail", up.status, await up.text().catch(() => "")); return res.status(502).json({ error: "사진 저장에 실패했습니다. 잠시 후 다시 시도해주세요." }); }
    finalPhotos.push(`${SUPABASE_URL}/storage/v1/object/public/gallery/${path}`);
  }

  const row = {
    pc,
    name: name != null ? (clean(name, 40) || null) : null,
    subtitle: subtitle != null ? (clean(subtitle, 60) || null) : null,
    description: description != null ? (clean(description, 800) || null) : null,
    status: STATUS_ALLOWED.has(status) ? status : null,
    photos: finalPhotos.length ? finalPhotos : null,
    updated_at: new Date().toISOString(),
  };
  const r = await fetch(`${SUPABASE_URL}/rest/v1/product_overrides?on_conflict=pc`, {
    method: "POST",
    headers: { ...sb, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify(row),
  });
  if (!r.ok) { console.error("override upsert fail", r.status, await r.text().catch(() => "")); return res.status(502).json({ error: "저장에 실패했습니다. 다시 시도해주세요." }); }
  const rows = await r.json().catch(() => []);
  const saved = Array.isArray(rows) ? rows[0] : rows;
  const staticName = (PRODUCTS.find((p) => p.pc === pc) || {}).name;
  const bits = [];
  if (newPhotoBase64) bits.push("사진 추가");
  if (row.status) bits.push(row.status);
  await notifyChange(
    `✏️ 상품 정보 수정 — ${row.name || staticName || pc} (${pc})`
    + (bits.length ? `\n${bits.join(" · ")}` : "")
  , QUIET);
  await audit("update", "product_override", pc, bits.join(",") || "metadata");
  return res.status(200).json({ ok: true, item: saved });
}
