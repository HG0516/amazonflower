import "../delivery-policy.js";
import { orderMemberLine } from "../lib/order-membership.mjs";
// api/confirm-payment.js
// 토스페이먼츠 결제 승인 + 금액 위변조 검증 + 사장님(어머니) 두 분께 문자 알림.
// 보안: TOSS_SECRET_KEY, SOLAPI 키는 이 서버 함수 안에서만 사용된다. 프론트에 절대 노출 금지.
//
// 알림 정책 (중요):
//  - 알림은 사장님(OWNER_PHONE_1, OWNER_PHONE_2)에게만 발송한다.
//  - 화환 제작/배송 하청 업체에게는 절대 자동 발송하지 않는다. (마진/단가 노출 방지, 사장님 검수 단계 보존)
//  - 사장님이 주문을 직접 확인하고 본인 판단으로 거래처에 발주한다.
//  - 알림 문자에는 발주 복붙용 정리 정보 + 원문(URL/텍스트)을 함께 담아 사장님이 더블체크할 수 있게 한다.

import { priceOf, TOPPINGS as TOPPINGS_SRC, PRODUCTS } from "../products.mjs";
import {
  confirmIdempotencyKey,
  fetchJsonWithTimeout,
  getPaymentIntent,
  insertPaymentIntent,
  orderHash,
  patchPaymentIntent,
  paymentAttemptHash,
  publicPayment,
  serviceHeaders,
  upsertPaidOrder,
  buildOrderRow,
} from "../lib/payment-integrity.mjs";
import {
  AWAITING,
  BANK_TRANSFER,
  DEPOSIT_HOURS,
  SHOP_BANK,
  VA_METHOD,
  bankTransferEnabled,
  transferEnabled,
  customerWaitingText,
  handleDepositWebhook,
  isWaitingVirtualAccount,
  ownerWaitingText,
  sendCustomerText,
  sendOwnerTelegram,
  verifyAcceptedPayment,
  virtualAccountEnabled,
} from "../lib/deposit-orders.mjs";
import {
  checkPointsUse,
  pointsAllowedFor,
  pointsConfig,
  pointsExcludedCats,
  readPointsBalance,
  reservePoints,
  restorePoints,
} from "../lib/points.mjs";
import {
  GIFT_ORDER_RE,
  checkGiftOrder,
  giftCodeFor,
  giftEnabled,
  giftOwnerWaitingText,
  giftRecipientText,
  giftSenderPaidText,
  giftUrl,
} from "../lib/gift.mjs";

// ── 신규상품(CU-)·토핑 가격 DB 조회 (LIVE_PRICING 킬스위치 뒤) ──
// static-first: 정적 priceOf/TOPPINGS가 값을 주면 DB를 절대 안 봄(정적 106·legacy 무조회 = 심사 무영향).
// LIVE_PRICING 미설정 시 DB 경로 전면 봉쇄 → 오늘과 바이트 동일. 카드심사 통과 후에만 ON.
async function resolveBasePrice(productCode) {
  const stat = priceOf(productCode);
  if (stat != null) return { price: stat, label: null };
  if (!process.env.LIVE_PRICING) return { price: null, label: null };
  if (!/^CU-\d{4}$/.test(productCode || "")) return { price: null, label: null };
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!URL || !KEY) return { price: null, label: null };
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 2500);
  try {
    const r = await fetch(
      `${URL}/rest/v1/product_overrides?pc=eq.${encodeURIComponent(productCode)}&is_custom=eq.true&active=eq.true&select=price,name&limit=1`,
      { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, signal: ac.signal });
    if (!r.ok) return { price: null, label: null };
    const row = (await r.json().catch(() => []))[0];
    if (!row || !Number.isInteger(row.price) || row.price < 0) return { price: null, label: null };
    return { price: row.price, label: row.name || null };
  } catch { return { price: null, label: null }; }
  finally { clearTimeout(t); }
}
async function resolveToppingPrices(codes) {
  const map = {};
  for (const c of codes) if (TOPPINGS_SRC[c]) map[c] = TOPPINGS_SRC[c].price;
  if (!codes.length || !process.env.LIVE_PRICING) return map;
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!URL || !KEY) return map;
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 2500);
  try {
    const inList = codes.map(encodeURIComponent).join(",");
    const r = await fetch(
      `${URL}/rest/v1/topping_overrides?code=in.(${inList})&select=code,price`,
      { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, signal: ac.signal });
    if (r.ok) for (const o of (await r.json().catch(() => []))) {
      if (o && Number.isInteger(o.price) && o.price >= 0) map[o.code] = o.price;
    }
  } catch { /* DB장애 → 정적 유지. 변경분은 프론트값과 !== 로 안전 거절 */ }
  finally { clearTimeout(t); }
  return map;
}

export const config = {
  runtime: "nodejs",
};

const TOSS_CONFIRM_URL = "https://api.tosspayments.com/v1/payments/confirm";
const SOLAPI_SEND_URL = "https://api.solapi.com/messages/v4/send-many/detail";

// 상품 정가·토핑 = products.mjs 단일 소스에서 읽는다 (하드코딩 제거, 프롬프트2).
//  - priceOf(code): 신규 개별상품(PL-001 등)과 구 티어코드(plant_p2 등) 모두 정가 반환 → 하위호환.
//  - 금액 위변조 검증은 프론트가 보낸 금액을 믿지 않고 이 정가와 대조한다.
const TOPPING_LABELS = Object.fromEntries(
  Object.entries(TOPPINGS_SRC).map(([k, v]) => [k, v.nm])
);

const PRODUCT_LABELS = {
  congrats_g1: "축하화환 일반형 (AF-G01)",
  congrats_g2: "축하화환 중급형 (AF-G02)",
  congrats_g3: "축하화환 고급형 (AF-G03)",
  congrats_g4: "축하화환 최고급형 (AF-G04)",
  condolence_c1: "근조화환 일반형 (AF-C01)",
  condolence_c2: "근조화환 중급형 (AF-C02)",
  condolence_c3: "근조화환 고급형 (AF-C03)",
  condolence_c4: "근조화환 최고급형 (AF-C04)",
  orchid_o1: "동양란 기본 (AF-O01)",
  orchid_o2: "동양란 고급 (AF-O02)",
  orchid_o3: "서양란(호접란) 기본 (AF-O03)",
  orchid_o4: "서양란(호접란) 고급 (AF-O04)",
  plant_p1: "관엽식물 일반형 (AF-P01)",
  plant_p2: "관엽식물 중급형 (AF-P02)",
  plant_p3: "관엽식물 고급형 (AF-P03)",
  plant_p4: "관엽식물 특대형 (AF-P04)",
  basket_b1: "꽃다발 기본 (AF-B01)",
  basket_b2: "꽃다발 고급 (AF-B02)",
  basket_b3: "꽃바구니 기본 (AF-B03)",
  basket_b4: "꽃바구니 고급 (AF-B04)",
};

// ── 솔라피 HMAC-SHA256 서명 (Node crypto) ───────────────────────────────
import crypto from "crypto";
import { bankName as bankNameOf } from "../lib/banks.mjs";

function buildSolapiAuthHeader(apiKey, apiSecret) {
  const dateTime = new Date().toISOString();
  const salt = crypto.randomBytes(32).toString("hex");
  const signature = crypto
    .createHmac("sha256", apiSecret)
    .update(dateTime + salt)
    .digest("hex");
  return `HMAC-SHA256 apiKey=${apiKey}, date=${dateTime}, salt=${salt}, signature=${signature}`;
}

// 토스 결제수단 표기 — 간편결제는 어느 페이인지까지(예: "간편결제 (네이버페이)").
function paymentMethodLabel(payment) {
  const m = String(payment && payment.method || "").trim();
  if (!m) return "";
  const prov = payment.easyPay && payment.easyPay.provider;
  return prov && prov !== m ? `${m} (${prov})` : m;
}

// 사장님·발주 방에 가는 새 주문 알림(11/27 형구: 깔끔하게, 주문번호·상품 링크가 보이게).
// 한 줄에 한 가지, 맨 위에 무엇을 얼마에, 그다음 언제·어디·누구·리본, 맨 끝에 주문자·주문번호.
// 프론트 order 객체의 실제 키(venue, ribbonLeft/Right, senderName/Phone, src)를 우선 쓰고,
// 구버전 키(venueName, ribbonText, ordererName...)도 받는다.
// forStaff: 아주머니들 발주 방(TELEGRAM_STAFF_CHAT_ID)용 — 결제수단·에스크로 안내는 뺀다(형구 방에만).
// ⚠️ '주문번호: AF…' 줄 모양은 lib/sent-photos.mjs orderIdFromAlarm 이 읽는다. 바꾸지 말 것.
const PRODUCT_PAGE_RE = /^(WC|WG|BQ|BS|OR|PL)-\d{2,4}$/;
function productLink(code) {
  const c = String(code || "").trim();
  if (!PRODUCT_PAGE_RE.test(c)) return "";
  return `${(process.env.PUBLIC_BASE_URL || "https://floweranbu.co.kr").replace(/\/+$/, "")}/catalog.html?item=${encodeURIComponent(c)}`;
}
function shortDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ""));
  if (!m) return String(ymd || "");
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return `${+m[2]}/${+m[3]}(${"일월화수목금토"[d.getUTCDay()]})`;
}
// 문자(SMS·LMS)는 이모지가 깨질 수 있어 뺀다. 텔레그램은 그대로.
const smsSafe = (t) => String(t).replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]\u{FE0F}?\s?/gu, "").replace(/\u{FE0F}/gu, "");
function buildOwnerMessage(order, payment, { forStaff = false } = {}) {
  const lines = [];
  const multi = Array.isArray(order.items) && order.items.length >= 2;
  const amount = Number(payment && payment.totalAmount);
  const amountTxt = Number.isFinite(amount) && amount > 0 ? `${amount.toLocaleString()}원` : "";
  const qty = !multi && Number(order.quantity) > 1 ? ` ×${order.quantity}` : "";
  const head = multi ? `상품 ${order.items.length}가지` : `${order.productLabel || "-"}${qty}`;
  lines.push(`🌸 [새 주문] ${head}${amountTxt ? ` · ${amountTxt}` : ""}`);
  // 확인이 필요한 건은 맨 위에 세운다 — 놓치면 손님이 기다리다 사고가 난다.
  const tags = Array.isArray(order.confirmTags) ? order.confirmTags.filter(Boolean).slice(0, 4) : [];
  if (tags.length) lines.push(`⚠️ 확인 필요 — ${tags.map((t) => String(t).slice(0, 10)).join(" · ")}`);
  // 주소 없는 꽃 선물(lib/gift.mjs): 받는 분이 링크에서 주소를 넣은 뒤에 이 알림이 간다.
  if (order.gift && order.giftFilled) {
    lines.push(order.giftFilled === "edited" ? "🎁 선물 · 받는 분이 주소·날짜를 고쳤어요 (이 내용이 최신)" : "🎁 선물 · 받는 분이 주소를 넣었어요");
    if (Number(order.giftExtraFee) > 0) {
      lines.push(`먼 지역 추가 배송비 ${Number(order.giftExtraFee).toLocaleString()}원 · 결제되면 맞춤 결제 주문으로 따로 와요`);
      if (order.giftExtraFeeUrl && !forStaff) lines.push(`보내는 분 결제 링크(문자가 안 갔으면 이걸 보내 주세요): ${order.giftExtraFeeUrl}`);
    }
  }
  lines.push("");

  // ── 무엇을 ──
  if (multi) {
    // 같은 곳으로 여러 상품 — 하나도 빠뜨리지 않게 줄마다 하나씩, 사진 링크도 하나씩
    lines.push(`상품 ${order.items.length}가지 (같은 곳으로):`);
    for (const it of order.items) {
      const tl = Array.isArray(it.toppings) && it.toppings.length ? ` (+${it.toppings.map((t) => TOPPING_LABELS[t] || t).join("·")})` : "";
      const link = productLink(it.productCode);
      lines.push(`· ${it.name || it.productCode}${Number(it.quantity) > 1 ? ` ×${it.quantity}` : ""}${tl}${link ? `  ${link}` : ""}`);
    }
  } else {
    const link = productLink(order.productCode);
    if (link) lines.push(`🔗 상품 사진 ${link}`);
    const tops = Array.isArray(order.toppings) ? order.toppings : [];
    if (tops.length) lines.push(`➕ 얹기 ${tops.map((t) => TOPPING_LABELS[t] || t).join(" · ")}`);
  }

  // ── 언제 ──
  if (order.date) {
    let when = `📅 ${shortDate(order.date)}${order.time ? " " + order.time : ""}`;
    // 발인·예식 시각은 도착 시각과 다르다 — 이 시각 전에 닿아야 한다.
    if (order.eventTime) {
      const evLabel = order.type === "funeral" ? "발인" : order.type === "wedding" ? "예식" : "행사";
      when += ` · ${evLabel} ${order.eventTime} 전 도착`;
    }
    lines.push(when);
  }

  // ── 어디 ──
  const venueName = order.venue || order.venueName;
  const addr = order.address || order.venueAddress;
  if (venueName) lines.push(`📍 ${venueName}${order.venueDetail ? ` ${order.venueDetail}` : ""}`);
  if (addr) lines.push(venueName ? `    ${addr}` : `📍 ${addr}`);
  if (order.entrancePw) lines.push(`🚪 공동현관 ${order.entrancePw}`);

  // ── 누구 ──
  const who = [];
  if (order.recipientName) who.push(`${order.recipientName}${order.recipientPhone ? ` ${order.recipientPhone}` : ""}`);
  if (order.chiefMourner) who.push(`상주 ${order.chiefMourner}`);
  if (who.length) lines.push(`👤 받는 분 ${who.join(" · ")}`);
  else if (order.recipientPhone) lines.push(`👤 받는 분 연락처 ${order.recipientPhone}`);

  // ── 리본·카드·부탁 ──
  const ribbon = order.ribbonText || [order.ribbonLeft, order.ribbonRight].filter(Boolean).join(" / ");
  if (ribbon) lines.push(`🎗 리본 ${ribbon}`);
  // 꽃다발·꽃바구니는 리본 대신 메시지 카드. 안 넣기를 고른 것도 적어 둔다(빠뜨린 건지 헷갈리지 않게).
  if (order.cardMessage) lines.push(`💌 카드 문구: ${order.cardMessage}`);
  else if (order.category === "basket") lines.push("💌 메시지 카드: 안 넣음");
  if (order.delivReq) lines.push(`📝 배송 요청 ${order.delivReq}`);
  if (order.senderNote) lines.push(`📝 부탁 ${order.senderNote}`);
  lines.push("");

  // ── 주문자·결제·주문번호 ──
  const orderer = order.senderName || order.ordererName;
  const ordererPhone = order.senderPhone || order.ordererPhone;
  lines.push(`☎️ 주문자 ${`${orderer || "-"} ${ordererPhone || ""}`.trim()}`);
  if (order.buyerType === "corp" && order.corpName) {
    lines.push(`🏢 법인 ${order.corpName} (${order.corpRegNo || "-"}) 계산서→${order.corpEmail || "-"}`);
  }
  if (!forStaff) {
    const payLabel = paymentMethodLabel(payment);
    if (payLabel) lines.push(`💳 결제수단: ${payLabel}`);
    // 손님이 구매안전(에스크로)을 고른 계좌이체·가상계좌 — 사장님이 배송 완료를 등록해야 정산된다.
    if (payment && payment.useEscrow === true) lines.push("🛡 구매안전(에스크로) — 배달 후 토스 상점관리자에서 '배송 완료'를 등록해야 정산돼요");
  }
  lines.push(`🧾 주문번호: ${payment.orderId}`);

  // ── 원문(부고장·청첩장) — 있을 때만 한 줄 ──
  const srcUrl = order.sourceUrl || (typeof order.src === "string" && /^https?:\/\//i.test(order.src) ? order.src : "");
  const srcText = order.sourceText || (!srcUrl ? order.src : "");
  if (srcUrl) lines.push(`📎 원문 ${srcUrl}`);
  else if (srcText) {
    const t = String(srcText).replace(/\s+/g, " ").trim();
    if (t) lines.push(`📎 원문 ${t.length > 300 ? t.slice(0, 300) + " …" : t}`);
  }
  return lines.join("\n");
}

// 오늘(한국 시간) 들어온 주문 중 이 주문이 첫 번째인지. 못 읽으면 false(인사 없이 평소대로).
async function isFirstOrderToday(orderId) {
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!URL || !KEY || !orderId) return false;
  const k = new Date(Date.now() + 9 * 3600000);
  const start = new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate()) - 9 * 3600000).toISOString();
  try {
    const out = await fetchJsonWithTimeout(
      `${URL}/rest/v1/orders?select=order_id&created_at=gte.${encodeURIComponent(start)}&order=created_at.asc&limit=1`,
      { headers: serviceHeaders(KEY) }, 1500);
    if (!out.response.ok || !Array.isArray(out.data)) return false;
    return out.data.length === 0 || out.data[0].order_id === orderId;
  } catch { return false; }
}

// 플라워스토리 방에 그대로 붙일 발주 글(11/15 형구). 돈·주문자·주문번호·우리 상품 링크는 넣지 않는다.
// 11/27 형구: 우리끼리 보는 알림과 나눠서 한 통으로. 그날 첫 주문이면 인사 한 줄을 앞에 붙인다.
// ⚠️ 끝 줄 '부탁드립니다~' 는 test/first-bundle 이 발주 글을 알아보는 표시. 바꾸면 테스트도 같이.
function buildOrderPaste(order, { firstToday = false } = {}) {
  const L = [];
  if (firstToday) L.push("안녕하세요, 아마존입니다. 오늘 첫 주문이에요. 잘 부탁드립니다!", "");
  if (Array.isArray(order.items) && order.items.length >= 2) {
    for (const it of order.items) L.push(`${it.name || it.productCode}${Number(it.quantity) > 1 ? ` ${it.quantity}개` : ""}`);
  } else if (order.productLabel) {
    L.push(`${order.productLabel}${Number(order.quantity) > 1 ? ` ${order.quantity}개` : ""}`);
  }
  if (order.date) L.push(`${shortDate(order.date)}${order.time ? " " + order.time : ""}`);
  if (order.eventTime) L.push(`${order.type === "funeral" ? "발인" : order.type === "wedding" ? "예식" : "행사"} ${order.eventTime}`);
  const venue = order.venue || order.venueName;
  if (venue) L.push(`${venue}${order.venueDetail ? " " + order.venueDetail : ""}`);
  const addr = order.address || order.venueAddress;
  if (addr) L.push(addr);
  if (order.chiefMourner) L.push(`상주 ${order.chiefMourner}`);
  if (order.recipientName) L.push(`받는 분 ${order.recipientName}${order.recipientPhone ? " " + order.recipientPhone : ""}`);
  const ribbon = order.ribbonText || [order.ribbonLeft, order.ribbonRight].filter(Boolean).join(" / ");
  if (ribbon) L.push(`리본 ${ribbon}`);
  if (order.cardMessage) L.push(`카드 ${order.cardMessage}`);
  if (order.delivReq) L.push(`요청 ${order.delivReq}`);
  if (order.entrancePw) L.push(`공동현관 ${order.entrancePw}`);
  L.push("부탁드립니다~");
  return L.join("\n");
}

// 손님이 받는 주문 확인 문자. 사장님용과 달리 원가·내부 메모는 절대 넣지 않는다.
// 근조에는 판촉·축하 표현을 쓰지 않는다.
function buildCustomerMessage(order, payment) {
  const isFuneral = order.type === "funeral";
  const L = [];
  L.push("[꽃안부] 주문이 접수되었습니다.");
  L.push("");
  const multi = Array.isArray(order.items) && order.items.length >= 2;
  L.push(`상품: ${order.productLabel || "-"}${!multi && Number(order.quantity) > 1 ? ` ${order.quantity}개` : ""}`);
  const place = [order.venue, order.venueDetail].filter(Boolean).join(" ") || order.address || "";
  if (place) L.push(`받는 곳: ${place}`);
  if (order.recipientName) L.push(`받는 분: ${order.recipientName}`);
  if (order.date) L.push(`받는 날: ${order.date}${order.time ? ` ${order.time}` : ""}`);
  L.push(`결제금액: ${Number(payment.totalAmount).toLocaleString()}원`);
  L.push(`주문번호: ${payment.orderId}`);
  L.push("");
  // 확인이 필요한 건은 손님도 미리 알아야 기다리지 않는다.
  const tags = Array.isArray(order.confirmTags) ? order.confirmTags.filter(Boolean) : [];
  if (tags.length) {
    L.push("※ 배송 시간·지역 확인이 필요한 주문이에요. 사장님이 확인 후 연락드리며, 어려우면 전액 환불해 드립니다.");
    L.push("");
  }
  L.push(isFuneral ? "정성껏 준비해 시간 맞춰 전해 드리겠습니다." : "배송 후 도착 사진을 이 번호로 보내드립니다.");
  // 주문 상태·영수증을 손님이 스스로 다시 볼 수 있는 길. 완료 화면을 닫으면
  // 전화로 물어야 했던 것을 이 링크 한 줄이 대신한다(연락처 뒷 4자리로 본인 확인).
  const _base = (process.env.PUBLIC_BASE_URL || "https://floweranbu.co.kr").replace(/\/+$/, "");
  L.push(`주문 조회: ${_base}/my?o=${encodeURIComponent(payment.orderId || "")}`);
  L.push("문의 1577-2286");
  return L.join("\n");
}

// ── 배송정보 검사 ────────────────────────────────────────────
// 화면(index.html afValidateOrder)과 같은 기준. 한쪽만 고치면 갈라지므로 규칙이 바뀌면 둘 다 고칠 것.
// 맞춤 결제(관리자 발급 링크)는 사장님이 이미 배송 정보를 아는 건이라 호출하지 않는다.
function missingDelivery(order) {
  const has = (v) => !!String(v == null ? "" : v).trim();
  const o = order || {};
  const isWreath = o.category === "wreath";
  const isFuneral = o.type === "funeral";

  if (!has(o.address) && !has(o.venue) && !has(o.venueAddress)) return "받는 곳 주소가 비어 있습니다.";

  if (!globalThis.afDelivery.koreanAddress(o.address || o.venueAddress)) return "한국 배송지 주소를 검색해 주세요.";
  if (isWreath) {
    // 화환은 빈소·홀이나 상주로도 찾아간다(장례식장 안내데스크가 확인해 준다).
    if (!has(o.recipientName) && !has(o.venueDetail) && !has(o.chiefMourner))
      return isFuneral ? "받는 분(고인 성함)이나 빈소·홀이 비어 있습니다." : "받는 분이나 홀이 비어 있습니다.";
  } else {
    // 사람에게 직접 가는 꽃다발·관엽·난은 이름이 없으면 건넬 수가 없다.
    if (!has(o.recipientName)) return "받는 분 성함이 비어 있습니다.";
  }

  if (!has(o.date)) return "받는 날짜가 비어 있습니다.";
  const d = String(o.date).trim().replace(/[.\/]/g, "-");
  if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(d)) return "받는 날짜 형식이 올바르지 않습니다.";
  // 한국시간 기준 오늘 (서버는 UTC로 도는 경우가 많아 +9시간 보정)
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const todayIso = kst.toISOString().slice(0, 10);
  const iso = d.split("-").map((s, i) => (i ? s.padStart(2, "0") : s)).join("-");
  if (iso < todayIso) return "지난 날짜로는 주문할 수 없습니다.";

  if (!has(o.timeSlot) && !has(o.time)) return "도착 시간이 비어 있습니다.";
  return null;
}

// 가상계좌가 발급만 된(아직 입금 전) 주문의 문자·텔레그램 문구 재료.
function vaWaitingFacts(order, payment) {
  const va = payment.virtualAccount || {};
  const place = [order.venue, order.venueDetail].filter(Boolean).join(" ") || order.address || "";
  const kstToday = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  return {
    orderId: payment.orderId, productLabel: order.productLabel, amount: payment.totalAmount,
    place, when: [order.date, order.time].filter(Boolean).join(" "),
    sender: order.senderName || order.ordererName, senderPhone: order.senderPhone || order.ordererPhone,
    account: [bankNameOf(va.bankCode), va.accountNumber].filter(Boolean).join(" "),
    dueAt: va.dueDate, method: VA_METHOD,
    cashReceipt: payment.cashReceipt && payment.cashReceipt.type || "",
    sameDay: String(order.date || "").slice(0, 10) === kstToday,
  };
}

export async function notifyOwners(order, payment, { includeCustomer = true, includeOwners = true } = {}) {
  const apiKey = process.env.SOLAPI_API_KEY;
  const apiSecret = process.env.SOLAPI_API_SECRET;
  const sender = process.env.SOLAPI_SENDER; // 사전 등록된 발신번호
  const owner1 = process.env.OWNER_PHONE_1;
  const owner2 = process.env.OWNER_PHONE_2;

  // 키/번호가 없으면 알림은 건너뛰되 결제는 정상 완료로 처리 (초기 테스트 안전장치)
  if (!apiKey || !apiSecret || !sender) {
    console.warn("SOLAPI 환경변수 미설정 → 사장님 알림 생략");
    return { sent: false, reason: "solapi_env_missing" };
  }

  const recipients = [...new Set((includeOwners ? [owner1, owner2] : [])
    .map((p) => String(p || "").replace(/[^0-9]/g, ""))
    .filter((p) => /^01[016789]\d{7,8}$/.test(p)))];

  const waitingVa = isWaitingVirtualAccount(payment);
  // 선물 결제 직후(주소 전): 사장님께는 '아직 만들지 마세요' 한 통, 손님 쪽은 보내는 분 확인 + 받는 분 링크.
  const giftWaiting = !!(order.gift && !order.giftFilled);
  const giftLink = giftWaiting ? giftUrl(giftCodeFor(payment.orderId)) : "";
  const tagLine = Array.isArray(order.confirmTags) && order.confirmTags.length ? `⚠️ 확인 필요 — ${order.confirmTags.slice(0, 4).join(" · ")}\n` : "";
  const textBody = giftWaiting ? tagLine + giftOwnerWaitingText(order, payment)
    : waitingVa ? ownerWaitingText(vaWaitingFacts(order, payment)) : smsSafe(buildOwnerMessage(order, payment));

  const mk = (to, text, subject) => {
    const len = Buffer.byteLength(text, "utf8");
    const t = len > 90 ? "LMS" : "SMS";
    return {
      to: String(to).replace(/[^0-9]/g, ""),
      from: String(sender).replace(/[^0-9]/g, ""),
      text,
      type: t,
      ...(t === "LMS" ? { subject } : {}),
    };
  };

  const messages = recipients.map((to) => mk(to, textBody, "꽃안부 새 주문"));

  // 손님에게도 한 통 — 여태 사장님 두 분에게만 갔다. 손님은 토스 결제영수증만 받는데
  // 거기엔 '어디로 언제 무엇을' 이 없어서, 주문 내용을 나중에 확인할 방법이 없었다.
  const buyerPhone = String(order.senderPhone || order.ordererPhone || "").replace(/[^0-9]/g, "");
  if (includeCustomer && /^01[016789]\d{7,8}$/.test(buyerPhone) && !recipients.some((p) => String(p).replace(/[^0-9]/g, "") === buyerPhone)) {
    messages.push(mk(buyerPhone,
      giftWaiting ? giftSenderPaidText(order, payment, giftLink)
        : waitingVa ? customerWaitingText(vaWaitingFacts(order, payment)) : buildCustomerMessage(order, payment),
      giftWaiting ? "꽃안부 선물 결제" : waitingVa ? "꽃안부 입금 안내" : "꽃안부 주문 확인"));
  }
  // 받는 분 링크 문자는 손님 확인 문자와 한 묶음으로 보낸다. 손님 문자 lease 가 한 번만 보내게 지켜 준다.
  const giftTo = String(order.recipientPhone || "").replace(/[^0-9]/g, "");
  if (giftWaiting && includeCustomer && giftLink && /^01[016789]\d{7,8}$/.test(giftTo)) {
    messages.push(mk(giftTo, giftRecipientText(order, giftLink), "꽃안부 꽃 선물"));
  }
  if (messages.length === 0) {
    console.warn("주문 알림 수신번호 미설정 → 문자 알림 생략");
    return { sent: false, reason: "recipient_phone_missing" };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 4000);
  try {
    const authHeader = buildSolapiAuthHeader(apiKey, apiSecret);
    const res = await fetch(SOLAPI_SEND_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: authHeader,
      },
      body: JSON.stringify({ messages }),
      signal: ac.signal,
    });
    if (!res.ok) {
      // 공급자 응답에는 전화번호·문자 원문이 포함될 수 있어 로그나 고객 응답에 싣지 않는다.
      console.error("SOLAPI 발송 실패:", res.status);
      return {
        sent: false, reason: "solapi_error", status: res.status,
        ...(res.status === 408 || res.status === 429 || res.status >= 500 ? { uncertain: true } : {}),
      };
    }
    // send-many/detail은 HTTP 2xx에도 개별 등록 실패를 담을 수 있다.
    // 판정에 필요한 개수만 읽고 failedMessageList·전화·본문은 반환/로그하지 않는다.
    const data = await res.json().catch(() => null);
    const count = data && data.groupInfo && data.groupInfo.count || data && data.count || {};
    const failed = Number(count.registeredFailed || 0);
    const accepted = Number(count.registeredSuccess || 0);
    if (!data) {
      console.error("SOLAPI 응답 확인 불가");
      return { sent: false, reason: "solapi_response_invalid", uncertain: true };
    }
    const hasAccepted = Object.prototype.hasOwnProperty.call(count, "registeredSuccess");
    const hasFailed = Object.prototype.hasOwnProperty.call(count, "registeredFailed");
    if (!hasAccepted || !hasFailed) {
      console.error("SOLAPI 응답 형식 확인 불가");
      return { sent: false, reason: "solapi_response_invalid", uncertain: true };
    }
    if (failed !== 0 || !Number.isFinite(accepted) || accepted < messages.length) {
      console.error("SOLAPI 수신자 등록 실패");
      return { sent: false, reason: "solapi_recipient_rejected" };
    }
    return { sent: true, count: messages.length, ownerCount: recipients.length, customerCount: messages.length - recipients.length };
  } catch (err) {
    console.error("SOLAPI 발송 예외");
    // timeout/network 단절은 공급자가 이미 접수했는지 알 수 없다. 호출자는
    // notification lease를 만료까지 유지해 즉시 중복 발송하지 않는다.
    return { sent: false, reason: "solapi_exception", uncertain: true };
  } finally {
    clearTimeout(timer);
  }
}

// 사장님께 텔레그램으로도 주문 알림 (문자와 같은 본문). 봇 토큰/챗id 없으면 생략(결제는 정상).
// TELEGRAM_BOT_TOKEN(BotFather), TELEGRAM_CHAT_ID(개인/그룹), PROJECT_TAG(선택) 를 Vercel env에 설정.
// TELEGRAM_STAFF_CHAT_ID(선택, 11/27): 아주머니들 발주 방. 있으면 그 방에 결제수단 뺀 알림 + 발주 글이 가고,
// 형구 방(TELEGRAM_CHAT_ID)에는 지금처럼 전체 알림 + 환불 버튼. 환불 버튼은 발주 방에 절대 달지 않는다.
export async function notifyTelegram(order, payment) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.warn("텔레그램 환경변수 미설정 → 텔레그램 알림 생략");
    return { sent: false, reason: "telegram_env_missing" };
  }
  const tag = process.env.PROJECT_TAG ? `[${process.env.PROJECT_TAG}] ` : "";
  const waitingVa = isWaitingVirtualAccount(payment);
  const giftWaiting = !!(order.gift && !order.giftFilled);
  // 발주 글이 나가는 주문인지, 나간다면 어느 방으로 가는지(발주 방이 있으면 그 방).
  const pasteGoes = !waitingVa && !giftWaiting;
  const staffChat = String(process.env.TELEGRAM_STAFF_CHAT_ID || "").trim();
  const toStaff = !!staffChat && staffChat !== String(chatId).trim() && pasteGoes;
  const PASTE_NEXT = "\n\n👇 다음 글은 플라워스토리 발주용이에요. 길게 눌러 복사해서 붙여 주세요.";
  const text = tag + (giftWaiting ? giftOwnerWaitingText(order, payment)
    : waitingVa ? ownerWaitingText(vaWaitingFacts(order, payment)) : buildOwnerMessage(order, payment))
    + "\n" + await orderMemberLine(order)
    + (pasteGoes ? (toStaff ? "\n\n📋 플라워스토리 발주 글은 발주 방으로 보냈어요." : PASTE_NEXT) : "");
  // 발주 누락방지: '발주 완료 처리' 버튼. 누르면 status=ordered 가 되어 마감 경고 대상에서 빠진다.
  // 입금 전 가상계좌는 버튼을 달지 않는다 — 입금 확인 알림(lib/deposit-orders)에 따로 붙는다.
  let reply_markup;
  // 주소 전 선물에도 버튼을 달지 않는다. 받는 분이 주소를 넣으면 버튼 달린 알림이 다시 간다.
  const oid = waitingVa || giftWaiting ? "" : (payment.orderId || "");
  const cs = process.env.CRON_SECRET || process.env.TOSS_SECRET_KEY || "";
  if (oid && cs) {
    const tk = crypto.createHmac("sha256", cs).update("confirm:" + oid).digest("hex").slice(0, 20);
    const base = process.env.PUBLIC_BASE_URL || "https://floweranbu.co.kr";
    const rows = [[
      { text: "✅ 발주 완료 처리", url: `${base}/api/order-confirm?id=${encodeURIComponent(oid)}&t=${tk}` },
      { text: "📷 완료사진", url: `${base}/admin-order.html?order=${encodeURIComponent(oid)}` }
    ]];
    // 환불 버튼 — 전용 시크릿(REFUND_LINK_SECRET)이 있을 때만. 토큰=주문+발급월 결박(당월·전월만 유효).
    const rs = process.env.REFUND_LINK_SECRET;
    if (rs) {
      const d = new Date(Date.now() + 9 * 3600000);
      const ym = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      const ck = crypto.createHmac("sha256", rs).update(`cancel:${oid}:${ym}`).digest("hex").slice(0, 24);
      rows.push([{ text: "💸 결제취소(환불)", url: `${base}/api/order-confirm?mode=cancel&id=${encodeURIComponent(oid)}&t=${ck}` }]);
    }
    reply_markup = { inline_keyboard: rows };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 4000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}) }),
      signal: ac.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true) {
      // Telegram 오류 응답이 주문 본문을 되돌려줄 수 있으므로 상태코드만 남긴다.
      console.error("텔레그램 발송 실패:", res.status);
      return {
        sent: false, reason: !data ? "telegram_response_invalid" : "telegram_error", status: res.status,
        ...(res.status === 408 || res.status === 429 || res.status >= 500 || (res.ok && !data)
          ? { uncertain: true } : {}),
      };
    }
    // 발주 방(있으면): 결제수단 뺀 알림 + [발주 완료] 버튼 하나. 실패해도 주문 알림 결과는 그대로.
    if (toStaff) {
      try {
        const staffKb = reply_markup ? { inline_keyboard: [reply_markup.inline_keyboard[0].slice(0, 1)] } : undefined;
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: staffChat, text: tag + buildOwnerMessage(order, payment, { forStaff: true }) + PASTE_NEXT, disable_web_page_preview: true, ...(staffKb ? { reply_markup: staffKb } : {}) }),
          signal: AbortSignal.timeout(3000),
        });
      } catch { console.error("발주 방 알림 발송 실패"); }
    }
    // 두 번째 통: 플라워스토리 방에 붙일 발주 글. 발주 방이 있으면 그 방으로. 실패해도 주문 알림 결과는 그대로.
    if (pasteGoes) {
      try {
        const firstToday = await isFirstOrderToday(payment.orderId);
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: toStaff ? staffChat : chatId, text: buildOrderPaste(order, { firstToday }), disable_web_page_preview: true }),
          signal: AbortSignal.timeout(3000),
        });
      } catch { console.error("발주 글 발송 실패"); }
    }
    return { sent: true };
  } catch (err) {
    console.error("텔레그램 발송 예외");
    return { sent: false, reason: "telegram_exception", uncertain: true };
  } finally {
    clearTimeout(timer);
  }
}

async function insertDepositOrderRow(row) {
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!URL || !KEY) return { ok: false };
  const post = (body) => fetchJsonWithTimeout(`${URL}/rest/v1/orders`, {
    method: "POST",
    headers: serviceHeaders(KEY, { "Content-Type": "application/json", Prefer: "return=minimal" }),
    body: JSON.stringify(body),
  }, 3000);
  try {
    let out = await post(row);
    if (!out.response.ok && /42703|PGRST204|does not exist|schema cache/i.test(out.text || "")) {
      const OPTIONAL = ["payment_key", "payment_status", "payment_method", "approved_at", "receipt_url",
        "va_bank", "va_account", "va_due", "va_secret_hash", "deposited_at"];
      out = await post(Object.fromEntries(Object.entries(row).filter(([k]) => !OPTIONAL.includes(k))));
    }
    if (!out.response.ok) console.error("무통장 주문 저장 실패", out.response.status);
    return { ok: out.response.ok };
  } catch {
    return { ok: false };
  }
}

// 로그인 사용자 식별 — Authorization: Bearer <access_token> 을 Supabase로 검증해 user.id 반환.
// 없거나 검증 실패면 null(비회원 주문). 프론트가 보낸 값을 믿지 않고 서버가 토큰을 직접 검증한다.
async function getUserId(req) {
  const u = await getUser(req);
  return u ? u.id : null;
}
// 적립금은 owner 모드에서 이메일로 시험 계정을 가려야 해서 id 와 email 을 같이 돌려준다.
async function getUser(req) {
  const auth = req.headers.authorization || req.headers.Authorization || "";
  const m = String(auth).match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !SERVICE_KEY) return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 3000);
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${m[1]}` },
      signal: ac.signal,
    });
    if (!r.ok) return null;
    const u = await r.json();
    return u && u.id ? { id: u.id, email: u.email || "" } : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// orders.order_id UNIQUE가 적용된 뒤에는 원자적 upsert. SQL보다 코드가 먼저 배포돼도
// 공용 도구가 기존 GET→POST/PATCH 저장법으로 잠시 폴백한다.
async function saveOrder(order, payment) {
  return upsertPaidOrder(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    order,
    payment
  );
}

const intentsRequired = () => process.env.PAYMENT_INTENTS_REQUIRED === "1";
const validOrderId = (v) => /^[A-Za-z0-9_-]{6,64}$/.test(String(v || ""));
const INTENT_TTL_MS = 30 * 60 * 1000;
const ORDER_PAYLOAD_MAX_BYTES = 20000;
const SEALED_ORDER_MAX_BYTES = 14000;

const ORDER_TEXT_LIMITS = Object.freeze({
  productCode: 64, productLabel: 120, category: 40, type: 40,
  recipientName: 80, recipientPhone: 32, chiefMourner: 120,
  groomName: 80, brideName: 80,
  venue: 200, venueName: 200, venueDetail: 160, address: 300, venueAddress: 300,
  date: 24, time: 24, timeSlot: 60, eventTime: 24,
  depositorName: 40, cashReceiptType: 10, cashReceiptNo: 20,
  senderName: 80, senderPhone: 32, ordererName: 80, ordererPhone: 32,
  ribbonLeft: 240, ribbonRight: 240, ribbonText: 480, cardMessage: 150,
  senderNote: 1000, delivReq: 500, entrancePw: 100,
  buyerType: 20, corpName: 80, corpRegNo: 24, corpCeo: 60, corpAddr: 240, corpEmail: 160,
  src: 2000, sourceUrl: 1000, sourceText: 2000,
  utmSource: 64, utmMedium: 64, utmCampaign: 64,
});

function canonicalOrder(raw) {
  const safe = {};
  for (const [key, max] of Object.entries(ORDER_TEXT_LIMITS)) {
    if (raw[key] == null || raw[key] === "") continue;
    if (!["string", "number"].includes(typeof raw[key])) {
      return { ok: false, error: "주문 정보 형식이 올바르지 않습니다." };
    }
    const value = String(raw[key]).trim();
    if (value.length > max) return { ok: false, error: `${key} 항목이 너무 깁니다.` };
    if (value) safe[key] = value;
  }
  if (raw.customPay) safe.customPay = true;
  if (raw.gift === true) safe.gift = true;
  if (raw.quantity != null) safe.quantity = Number(raw.quantity);
  if (Array.isArray(raw.toppings)) safe.toppings = raw.toppings.slice(0, 20).map(String);
  if (Array.isArray(raw.confirmTags)) {
    safe.confirmTags = raw.confirmTags.slice(0, 4).map((v) => String(v).trim().slice(0, 40)).filter(Boolean);
  }
  return { ok: true, order: safe };
}

function prepareFingerprint(req) {
  const headers = req && req.headers || {};
  const forwarded = headers["x-vercel-forwarded-for"] || headers["x-forwarded-for"] || headers["x-real-ip"] || "unknown";
  const client = String(forwarded).split(",")[0].trim().slice(0, 128) || "unknown";
  const secret = process.env.PAYMENT_RATE_LIMIT_SECRET || process.env.CRON_SECRET || process.env.TOSS_SECRET_KEY || "";
  return crypto.createHmac("sha256", secret).update(`prepare:${client}`).digest("hex");
}

function intentExpired(intent) {
  const explicit = Date.parse(intent && intent.expires_at || "");
  if (Number.isFinite(explicit)) return explicit <= Date.now();
  const created = Date.parse(intent && intent.created_at || "");
  return !Number.isFinite(created) || created + INTENT_TTL_MS <= Date.now();
}

// payment_intent 적용 전에 만들어진 과거 orders와 새 주문번호가 겹치면,
// 신규 결제가 기존 배송지·상품 행에 붙을 수 있다. 새 intent가 아직 없을 때만
// 기존 orders를 확인하고, 조회 실패도 '없음'으로 간주하지 않는다.
async function checkExistingOrderId(orderId) {
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!URL || !KEY) return { ok: false, reason: "supabase_env_missing" };
  try {
    const out = await fetchJsonWithTimeout(
      `${URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}&select=order_id&limit=1`,
      { headers: serviceHeaders(KEY) },
      2200,
    );
    if (!out.response.ok) return { ok: false, reason: `order_collision_read_${out.response.status}` };
    return { ok: true, exists: Array.isArray(out.data) && out.data.length > 0 };
  } catch {
    return { ok: false, reason: "order_collision_read_exception" };
  }
}

async function validateOrderRequest(req, orderId, amount, order, opts = {}) {
  if (!validOrderId(orderId)) return { ok: false, status: 400, error: "주문번호가 올바르지 않습니다." };
  const nAmount = Number(amount);
  if (!Number.isInteger(nAmount) || nAmount <= 0 || nAmount > 100000000) {
    return { ok: false, status: 400, error: "결제 금액이 올바르지 않습니다." };
  }
  if (!order || typeof order !== "object" || Array.isArray(order)) {
    return { ok: false, status: 400, error: "주문 정보가 필요합니다." };
  }
  try {
    if (Buffer.byteLength(JSON.stringify(order), "utf8") > ORDER_PAYLOAD_MAX_BYTES) {
      return { ok: false, status: 413, error: "주문 정보가 너무 큽니다." };
    }
  } catch {
    return { ok: false, status: 400, error: "주문 정보를 읽을 수 없습니다." };
  }

  const productCode = order.productCode;
  if (String(order.senderPhone || "").trim().startsWith("+")) {
    const phone = globalThis.afDelivery.internationalPhone(order.senderPhone);
    if (!phone) return { ok: false, status: 400, error: "국가번호와 전화번호를 확인해 주세요." };
    order = { ...order, senderPhone: phone };
  }
  const isCustom = !!order.customPay;
  // 주소 없는 꽃 선물: 주소·날짜는 받는 분이 나중에 넣는다. 주문번호 AFG 는 선물에만 쓴다.
  const isGift = order.gift === true;
  if (isGift !== GIFT_ORDER_RE.test(String(orderId))) {
    return { ok: false, status: 400, error: "주문 정보가 맞지 않습니다. 처음부터 다시 주문해주세요." };
  }
  if (isGift && (isCustom || (Array.isArray(order.items) && order.items.length >= 2))) {
    return { ok: false, status: 400, error: "카톡·링크로 보내기는 상품 하나씩 주문해 주세요." };
  }
  // 적립금(lib/points.mjs). 손님 화면이 보낸 값은 '쓰고 싶은 금액'일 뿐이고, 규칙·잔액은 여기서 다시 본다.
  // 결제 금액 + 적립금 = 서버가 계산한 상품값 일 때만 받는다.
  const rawPts = order.usePoints;
  const usePts = rawPts == null || rawPts === "" || Number(rawPts) === 0 ? 0 : Number(rawPts);
  let ptsUser = null;
  const checkPts = async (total, cats) => {
    if (!usePts) return { ok: true };
    ptsUser = await getUser(req);
    if (!pointsAllowedFor(ptsUser)) return { ok: false, status: 400, error: "지금은 적립금을 쓸 수 없어요. 적립금 없이 다시 주문해 주세요." };
    const balance = await readPointsBalance(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, ptsUser.id);
    if (balance == null) return { ok: false, status: 503, error: "적립금을 확인하지 못했어요. 잠시 후 다시 시도해 주세요." };
    const rule = checkPointsUse({
      use: usePts, total, balance, buyerType: order.buyerType, customPay: isCustom, bank: !!opts.bank,
      cats, exclude: pointsExcludedCats(),
    });
    return rule.ok ? { ok: true } : { ok: false, status: 400, error: rule.error };
  };
  const catOf = (pc) => (PRODUCTS.find((p) => p.pc === pc) || {}).cat || "";
  let customLabel = null;
  let authoritativePrice = null;
  let sealedToppings = [];
  let sealedQuantity = 1;
  let multiItems = null;
  if (isCustom) {
    const secret = process.env.CRON_SECRET || process.env.TOSS_SECRET_KEY || "";
    const given = String(order.payToken || "");
    const requestedLabel = String(order.productLabel || "맞춤 주문").normalize("NFC").trim().slice(0, 40) || "맞춤 주문";
    const expect = secret
      ? crypto.createHmac("sha256", secret).update(`pay:v2:${orderId}:${nAmount}:${requestedLabel}`).digest("hex").slice(0, 32)
      : "";
    const legacyExpect = secret
      ? crypto.createHmac("sha256", secret).update(`pay:${orderId}:${nAmount}`).digest("hex").slice(0, 32)
      : "";
    const goodV2 = expect.length === 32 && given.length === expect.length
      && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expect));
    const goodLegacy = !goodV2 && legacyExpect.length === 32 && given.length === legacyExpect.length
      && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(legacyExpect));
    if (!goodV2 && !goodLegacy) {
      console.error(`맞춤결제 서명 불일치: orderId=${orderId}`);
      return { ok: false, status: 400, error: "결제 링크가 유효하지 않거나 금액이 바뀌었습니다." };
    }
    // 구형 링크는 label이 서명되지 않았으므로 고객 URL 값을 절대 신뢰하지 않는다.
    customLabel = goodV2 ? requestedLabel : "맞춤 주문 (기존 링크)";
    if (usePts) return { ok: false, status: 400, error: "맞춤 결제 링크에는 적립금을 쓸 수 없어요." };
  } else if (Array.isArray(order.items) && order.items.length >= 2) {
    // 같은 곳으로 여러 상품(장바구니 '한 번에 주문'). 상품마다 원장 가격·옵션 가격으로 다시 계산해
    // 합계가 결제 금액과 정확히 같을 때만 받는다. 첫 상품이 주문서의 중심(productCode)과 같아야 한다.
    if (order.items.length > 10) return { ok: false, status: 400, error: "한 번에 주문할 수 있는 상품은 10가지까지예요." };
    if (String(order.items[0] && order.items[0].productCode || "") !== String(productCode || "")) {
      return { ok: false, status: 400, error: "주문 상품 정보가 맞지 않습니다. 처음부터 다시 주문해주세요." };
    }
    let total = 0;
    const sealedItems = [];
    for (const it of order.items) {
      const pc = String(it && it.productCode || "").slice(0, 64);
      const { price: bp, label: lb } = await resolveBasePrice(pc);
      if (bp == null) return { ok: false, status: 400, error: "알 수 없는 상품입니다." };
      const q = parseInt(it.quantity, 10);
      if (!(Number.isFinite(q) && q >= 1 && q <= 99)) return { ok: false, status: 400, error: "수량이 올바르지 않습니다." };
      const tops = Array.isArray(it.toppings) ? [...new Set(it.toppings.map(String))].slice(0, 20) : [];
      const tPrices = await resolveToppingPrices(tops);
      let ts = 0;
      for (const t of tops) {
        const tp = (t in tPrices) ? tPrices[t] : null;
        if (tp == null) return { ok: false, status: 400, error: "알 수 없는 추가 옵션입니다." };
        ts += tp;
      }
      const name = lb || PRODUCT_LABELS[pc] || (PRODUCTS.find((p) => p.pc === pc) || {}).name || pc;
      sealedItems.push({ productCode: pc, name: String(name).slice(0, 60), quantity: q, toppings: tops, unitPrice: bp + ts });
      total += (bp + ts) * q;
    }
    const ptsMulti = await checkPts(total, sealedItems.map((i) => catOf(i.productCode)));
    if (!ptsMulti.ok) return ptsMulti;
    if (nAmount + usePts !== total) {
      console.error(`금액 불일치(여러 상품): orderId=${orderId} expected=${total}`);
      return { ok: false, status: 400, error: "결제 금액이 상품 가격과 일치하지 않습니다." };
    }
    const missing = missingDelivery(order);
    if (missing) return { ok: false, status: 400, error: missing };
    customLabel = `${sealedItems[0].name} 외 ${sealedItems.length - 1}건`;
    authoritativePrice = total;
    sealedToppings = sealedItems[0].toppings;
    sealedQuantity = sealedItems[0].quantity;
    multiItems = sealedItems;
  } else {
    const { price: basePrice, label } = await resolveBasePrice(productCode);
    customLabel = label;
    authoritativePrice = basePrice;
    if (basePrice == null) return { ok: false, status: 400, error: "알 수 없는 상품입니다." };
    const toppings = Array.isArray(order.toppings) ? [...new Set(order.toppings)] : [];
    sealedToppings = toppings;
    const tPrices = await resolveToppingPrices(toppings);
    let toppingSum = 0;
    for (const t of toppings) {
      const tp = (t in tPrices) ? tPrices[t] : null;
      if (tp == null) return { ok: false, status: 400, error: "알 수 없는 추가 옵션입니다." };
      toppingSum += tp;
    }
    const qty = parseInt(order.quantity, 10);
    const quantity = Number.isFinite(qty) && qty >= 1 && qty <= 99 ? qty : 1;
    sealedQuantity = quantity;
    if (order.quantity != null && !(Number.isFinite(qty) && qty >= 1 && qty <= 99)) {
      return { ok: false, status: 400, error: "수량이 올바르지 않습니다." };
    }
    const expectedPrice = (basePrice + toppingSum) * quantity;
    const ptsOne = await checkPts(expectedPrice, [catOf(productCode)]);
    if (!ptsOne.ok) return ptsOne;
    if (nAmount + usePts !== expectedPrice) {
      console.error(`금액 불일치: orderId=${orderId} expected=${expectedPrice}`);
      return { ok: false, status: 400, error: "결제 금액이 상품 가격과 일치하지 않습니다." };
    }
    const missing = isGift ? null : missingDelivery(order);
    if (missing) {
      console.error(`배송정보 누락으로 승인 거절: orderId=${orderId}`);
      return { ok: false, status: 400, error: missing };
    }
  }

  const canonical = canonicalOrder(order);
  if (!canonical.ok) return { ok: false, status: 400, error: canonical.error };
  const userId = ptsUser ? ptsUser.id : await getUserId(req);
  if (isGift) {
    const giftErr = checkGiftOrder(order, { orderId, userId, category: catOf(productCode) });
    if (giftErr) return { ok: false, status: 400, error: giftErr };
    // 주소·날짜 칸은 받는 분 몫이다. 주문서에 남아 있던 값이 섞여 들어가지 않게 지운다.
    for (const k of ["address", "venue", "venueName", "venueDetail", "venueAddress", "date", "time", "timeSlot", "eventTime", "delivReq", "entrancePw", "chiefMourner", "groomName", "brideName"]) delete canonical.order[k];
  }
  const authLabel =
    customLabel
    || PRODUCT_LABELS[productCode]
    || (PRODUCTS.find((p) => p.pc === productCode) || {}).name
    || productCode
    || "맞춤 결제";
  // HMAC은 이 요청을 검증할 때만 필요하다. 허용 필드만 새 객체로 구성해 임의 JSON과
  // 재사용 가능한 서명값이 결제 원장에 들어가지 않게 한다.
  const safeOrder = {
    ...canonical.order,
    productLabel: String(authLabel).slice(0, 120),
    price: isCustom ? nAmount : authoritativePrice,
    quantity: isCustom ? 1 : sealedQuantity,
    toppings: isCustom ? [] : sealedToppings,
    ...(multiItems ? { items: multiItems } : {}),
    ...(usePts ? { discount_points: usePts } : {}),
    user_id: userId,
  };
  delete safeOrder.payToken;
  if (Buffer.byteLength(JSON.stringify(safeOrder), "utf8") > SEALED_ORDER_MAX_BYTES) {
    return { ok: false, status: 413, error: "주문 정보가 너무 큽니다." };
  }
  return {
    ok: true,
    amount: nAmount,
    isCustom,
    orderInfo: { ...safeOrder, productLabel: authLabel, user_id: userId },
  };
}

async function prepareIntent(req, orderId, amount, order) {
  const checked = await validateOrderRequest(req, orderId, amount, order);
  if (!checked.ok) return checked;
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const hash = orderHash(checked.orderInfo);
  const expiresAt = new Date(Date.now() + INTENT_TTL_MS).toISOString();
  const found = await getPaymentIntent(SUPABASE_URL, SERVICE_KEY, orderId);
  if (!found.available) {
    if (intentsRequired()) return { ok: false, status: 503, error: "결제 준비 저장소를 확인할 수 없습니다. 잠시 후 다시 시도해주세요." };
    return { ok: true, prepared: false, legacy: true };
  }
  if (found.error) return { ok: false, status: 503, error: "결제 준비 정보를 저장하지 못했습니다. 잠시 후 다시 시도해주세요." };
  if (found.row) {
    if (Number(found.row.expected_amount) !== checked.amount) {
      return { ok: false, status: 409, error: "이미 다른 금액으로 사용된 주문번호입니다. 새 결제 링크를 요청해 주세요." };
    }
    if (found.row.order_hash !== hash) {
      // 맞춤 결제 링크는 주문번호가 고정이다. 손님이 결제창을 닫았다가 하이픈 하나만 다르게 다시
      // 입력해도 예전엔 409로 링크가 영영 막혔다(10/6 점검). 금액이 같고 아직 결제가 시작되지 않은
      // 준비 상태(prepared/failed, payment_key 없음)면 새 입력으로 다시 봉인한다. 이전 해시가
      // 그대로일 때만 바꾸는 조건부 PATCH라, 그 사이 결제가 시작된 행은 건드리지 않는다.
      if (!["prepared", "failed"].includes(found.row.state) || found.row.payment_key) {
        return { ok: false, status: 409, error: "이전 결제 결과를 확인하고 있습니다. 주문번호로 문의해주세요." };
      }
      const resealed = await patchPaymentIntent(SUPABASE_URL, SERVICE_KEY, orderId, {
        state: "prepared", order_data: checked.orderInfo, order_hash: hash,
        user_id: checked.orderInfo.user_id || null, expires_at: expiresAt,
        finalization_error: null, last_checked_at: null, confirm_attempt_hash: null, confirm_lease_until: null,
      }, `state=in.(prepared,failed)&payment_key=is.null&order_hash=eq.${encodeURIComponent(found.row.order_hash)}`);
      if (!resealed.ok || !resealed.matched) {
        return { ok: false, status: 409, error: "이전 결제 결과를 확인하고 있습니다. 잠시 후 다시 시도해주세요." };
      }
      return { ok: true, prepared: true, reused: true, resealed: true };
    }
    if (["paid", "finalized", "canceling", "canceled"].includes(found.row.state)) {
      return { ok: false, status: 409, error: "이미 처리된 주문입니다. 새 주문으로 다시 시도해주세요." };
    }
    if (intentExpired(found.row)) {
      if (found.row.state === "confirming" || found.row.payment_key) {
        return { ok: false, status: 409, error: "이전 결제 결과를 확인하고 있습니다. 주문번호로 문의해주세요." };
      }
      const refreshed = await patchPaymentIntent(SUPABASE_URL, SERVICE_KEY, orderId, {
        state: "prepared", expires_at: expiresAt, finalization_error: null, last_checked_at: null,
        confirm_attempt_hash: null, confirm_lease_until: null,
      }, "state=in.(prepared,failed)&payment_key=is.null");
      if (!refreshed.ok || !refreshed.matched) {
        return { ok: false, status: 503, error: "결제 준비 정보를 갱신하지 못했습니다. 잠시 후 다시 시도해주세요." };
      }
    }
    return { ok: true, prepared: true, reused: true };
  }
  const oldOrder = await checkExistingOrderId(orderId);
  if (!oldOrder.ok) {
    return { ok: false, status: 503, error: "주문번호 중복을 확인하지 못했습니다. 잠시 후 다시 시도해주세요." };
  }
  if (oldOrder.exists) {
    return { ok: false, status: 409, error: "이미 사용된 주문번호입니다. 새 주문으로 다시 시도해주세요." };
  }
  const created = await insertPaymentIntent(SUPABASE_URL, SERVICE_KEY, {
    order_id: orderId,
    state: "prepared",
    expected_amount: checked.amount,
    order_data: checked.orderInfo,
    order_hash: hash,
    user_id: checked.orderInfo.user_id || null,
    expires_at: expiresAt,
  }, { fingerprint: prepareFingerprint(req), allowDirectFallback: !intentsRequired() });
  if (created.ok) return { ok: true, prepared: true };
  if (created.orderIdConflict) {
    return { ok: false, status: 409, error: "이미 사용된 주문번호입니다. 새 주문으로 다시 시도해주세요." };
  }
  if (created.rateLimited) return { ok: false, status: 429, error: "결제 준비 요청이 너무 많습니다. 잠시 후 다시 시도해주세요." };
  if (created.unavailable && !intentsRequired()) return { ok: true, prepared: false, legacy: true };
  // 같은 order_id의 동시 prepare라면 한 쪽 INSERT가 충돌할 수 있다. 승자 행을 다시 확인한다.
  const raced = await getPaymentIntent(SUPABASE_URL, SERVICE_KEY, orderId);
  if (raced.row && Number(raced.row.expected_amount) === checked.amount && raced.row.order_hash === hash) {
    return { ok: true, prepared: true, reused: true };
  }
  return { ok: false, status: 503, error: "결제 준비 정보를 저장하지 못했습니다. 잠시 후 다시 시도해주세요." };
}

// SQL 적용 직전 이미 열려 있던 결제창도, 테이블이 지금 사용 가능하면 승인 전에
// 즉석 intent를 만들어 자동복구 대상에 포함한다.
async function createRecoveryIntent(req, orderId, checked) {
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const oldOrder = await checkExistingOrderId(orderId);
  if (!oldOrder.ok) return { ok: false, unsafe: true, reason: oldOrder.reason };
  if (oldOrder.exists) return { ok: false, orderIdConflict: true };
  const row = {
    order_id: orderId,
    state: "prepared",
    expected_amount: checked.amount,
    order_data: checked.orderInfo,
    order_hash: orderHash(checked.orderInfo),
    user_id: checked.orderInfo.user_id || null,
    expires_at: new Date(Date.now() + INTENT_TTL_MS).toISOString(),
  };
  const made = await insertPaymentIntent(URL, KEY, row, {
    fingerprint: prepareFingerprint(req),
    allowDirectFallback: !intentsRequired(),
  });
  if (made.ok) return { ok: true, intent: made.row || row };
  if (made.orderIdConflict) return { ok: false, orderIdConflict: true };
  const raced = await getPaymentIntent(URL, KEY, orderId);
  if (raced.row && Number(raced.row.expected_amount) === checked.amount
      && raced.row.order_hash === row.order_hash) return { ok: true, intent: raced.row };
  return { ok: false, unavailable: made.unavailable, rateLimited: made.rateLimited, unsafe: true };
}

async function markIntentConfirming(intent, paymentKey, { resume = false } = {}) {
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const now = new Date().toISOString();
  const attemptHash = paymentAttemptHash(paymentKey);
  const leaseUntil = new Date(Date.now() + 2 * 60000).toISOString();
  const filter = resume
    ? `state=eq.confirming&payment_key=is.null&confirm_attempt_hash=eq.${attemptHash}`
      + `&confirm_lease_until=lte.${encodeURIComponent(now)}`
    : "state=in.(prepared,failed)&payment_key=is.null";
  const marked = await patchPaymentIntent(URL, KEY, intent.order_id, {
    state: "confirming", confirm_attempt_hash: attemptHash, confirm_lease_until: leaseUntil,
    last_checked_at: now, finalization_error: null,
  }, filter);
  if (!marked.ok) {
    return { ok: false, status: 503, error: "결제 확인 정보를 저장하지 못했습니다. 결제되지 않았으니 잠시 후 다시 시도해주세요." };
  }
  if (!marked.matched) {
    // 다른 요청이 같은 주문의 승인권을 먼저 가져갔다. paymentKey를 저장하지 않으므로
    // 이 요청은 토스 승인 POST를 절대 보내지 않고 원장 대사만 기다린다.
    return { ok: false, contended: true, status: 409,
      error: "다른 결제 확인 요청을 처리하고 있습니다. 잠시 후 같은 화면에서 다시 확인해주세요." };
  }
  return { ok: true, intent: marked.row || {
    ...intent, state: "confirming", confirm_attempt_hash: attemptHash, confirm_lease_until: leaseUntil,
  } };
}

async function storeVerifiedPayment(intent, payment) {
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (intent.payment_key && intent.payment_key !== payment.paymentKey) {
    return { ok: false, conflict: true };
  }
  const verifiedAttemptHash = paymentAttemptHash(payment.paymentKey);
  if (intent.confirm_attempt_hash && intent.confirm_attempt_hash !== verifiedAttemptHash) {
    return { ok: false, conflict: true };
  }
  // 완료 상태는 흡수 상태다. 재확인 요청이 updated_at을 흔들면 알림 lease를 두 요청이
  // 동시에 얻을 수 있으므로, 토스 원장 검증 뒤에도 행을 다시 쓰지 않는다.
  if (intent.state === "finalized" && intent.payment_key === payment.paymentKey) {
    return { ok: true, intent };
  }
  const filter = intent.payment_key
    ? `payment_key=eq.${encodeURIComponent(payment.paymentKey)}&state=in.(confirming,paid,finalized)`
    : "payment_key=is.null&state=in.(prepared,confirming,failed,paid)"
      + (intent.confirm_attempt_hash ? `&confirm_attempt_hash=eq.${verifiedAttemptHash}` : "");
  const stored = await patchPaymentIntent(URL, KEY, intent.order_id, {
    state: intent.state === "finalized" ? "finalized" : "paid",
    payment_key: payment.paymentKey,
    toss_status: payment.status,
    payment_method: payment.method || null,
    approved_at: payment.approvedAt || null,
    receipt_url: payment.receipt && payment.receipt.url || null,
    paid_at: payment.approvedAt || new Date().toISOString(),
    confirm_lease_until: null,
    last_checked_at: new Date().toISOString(),
    finalization_error: null,
  }, filter);
  if (stored.ok && stored.matched) return { ok: true, intent: stored.row || intent };
  if (!stored.ok) return { ok: false, reason: stored.reason };
  const latest = await getPaymentIntent(URL, KEY, intent.order_id);
  if (latest.row && latest.row.payment_key === payment.paymentKey
      && ["paid", "finalized"].includes(latest.row.state)) {
    return { ok: true, intent: latest.row };
  }
  return { ok: false, conflict: true };
}

async function lookupVerifiedPayment(basicAuth, orderId, amount, paymentKey) {
  let last = null;
  for (const delay of [0, 250]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const out = await fetchJsonWithTimeout(
        `https://api.tosspayments.com/v1/payments/orders/${encodeURIComponent(orderId)}`,
        { headers: { Authorization: `Basic ${basicAuth}` } },
        2000
      );
      last = out;
      if (out.response.ok) {
        const verified = verifyAcceptedPayment(out.data, { orderId, amount, paymentKey });
        if (verified.ok) return { ok: true, payment: out.data, recovered: true };
        if (/^status_(CANCELED|PARTIAL_CANCELED|ABORTED|EXPIRED)$/.test(verified.reason)) {
          return { ok: false, status: 409, code: "PAYMENT_NOT_DONE", reason: verified.reason };
        }
      }
    } catch (err) {
      last = { error: err && err.message };
    }
  }
  return { ok: false, status: 503, code: "PAYMENT_CONFIRM_UNCERTAIN", reason: last && (last.text || last.error) };
}

async function lookupExistingPayment(basicAuth, orderId, amount) {
  try {
    const out = await fetchJsonWithTimeout(
      `https://api.tosspayments.com/v1/payments/orders/${encodeURIComponent(orderId)}`,
      { headers: { Authorization: `Basic ${basicAuth}` } }, 2200
    );
    if (out.response.status === 404) return { ok: true, found: false };
    if (!out.response.ok) return { ok: false, pending: true, status: 503 };
    const payment = out.data;
    if (!payment || payment.orderId !== orderId || Number(payment.totalAmount) !== Number(amount)) {
      return { ok: false, conflict: true, status: 409 };
    }
    if ((payment.status === "DONE" || (virtualAccountEnabled() && isWaitingVirtualAccount(payment))) && payment.paymentKey) {
      return { ok: true, found: true, payment };
    }
    return { ok: false, terminal: true, status: 409, tossStatus: payment.status || "UNKNOWN" };
  } catch {
    // 이미 승인됐을 가능성을 배제하지 못했으면 새 승인 POST를 보내지 않는다.
    return { ok: false, pending: true, status: 503 };
  }
}

async function confirmOrRecoverPayment(secretKey, paymentKey, orderId, amount) {
  const basicAuth = Buffer.from(`${secretKey}:`).toString("base64");
  let out = null;
  try {
    out = await fetchJsonWithTimeout(TOSS_CONFIRM_URL, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "Content-Type": "application/json",
        "Idempotency-Key": confirmIdempotencyKey(orderId, paymentKey),
      },
      body: JSON.stringify({ paymentKey, orderId, amount }),
    }, 4500);
  } catch (err) {
    console.error(`토스 승인 응답 불명확: orderId=${orderId}`);
    return lookupVerifiedPayment(basicAuth, orderId, amount, paymentKey);
  }

  if (out.response.ok) {
    const verified = verifyAcceptedPayment(out.data, { orderId, amount, paymentKey });
    if (verified.ok) return { ok: true, payment: out.data, recovered: false };
    console.error(`토스 승인 응답 검증 실패: orderId=${orderId} reason=${verified.reason}`);
    return lookupVerifiedPayment(basicAuth, orderId, amount, paymentKey);
  }

  const code = out.data && out.data.code;
  const ambiguous = code === "ALREADY_PROCESSED_PAYMENT"
    || code === "IDEMPOTENT_REQUEST_PROCESSING"
    || out.response.status === 408
    || out.response.status === 409
    || out.response.status === 429
    || out.response.status >= 500;
  if (ambiguous) return lookupVerifiedPayment(basicAuth, orderId, amount, paymentKey);
  return {
    ok: false,
    status: out.response.status,
    code,
    // 공급자 원문은 예상치 못한 내부값을 포함할 수 있어 고객 응답으로 전달하지 않는다.
    error: "결제 승인에 실패했습니다. 결제수단을 확인한 뒤 다시 시도해주세요.",
  };
}

async function orderExists(orderId) {
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!URL || !KEY) return false;
  try {
    const out = await fetchJsonWithTimeout(
      `${URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}&select=order_id&limit=1`,
      { headers: serviceHeaders(KEY) }, 4000
    );
    return out.response.ok && Array.isArray(out.data) && out.data.length > 0;
  } catch { return false; }
}

export async function notifyCriticalPayment(order, payment, reason, headline = "결제는 완료됐지만 주문 DB 저장 실패") {
  const token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { sent: false, reason: "telegram_env_missing" };
  const tag = process.env.PROJECT_TAG ? `[${process.env.PROJECT_TAG}] ` : "";
  const text = `${tag}🚨 ${String(headline || "결제 확인 필요").slice(0, 100)}\n즉시 주문번호로 확인해주세요. (${String(reason || "unknown").slice(0, 80)})\n\n${buildOwnerMessage(order, payment)}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 4000);
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: ac.signal,
    });
    const data = await r.json().catch(() => null);
    if (r.ok && data && data.ok === true) return { sent: true };
    return {
      sent: false,
      reason: !data ? "telegram_response_invalid" : "telegram_error",
      status: r.status,
      ...(r.status === 408 || r.status === 429 || r.status >= 500 || (r.ok && !data)
        ? { uncertain: true } : {}),
    };
  } catch { return { sent: false, reason: "telegram_exception", uncertain: true }; }
  finally { clearTimeout(timer); }
}

// notified_at/alert_sent_at은 "보내기 전 선점" 값이 아니라 실제 발송 성공 시각이다.
// 채널별 lease는 공급자 timeout의 중복 전송을 막기 위해 9분 뒤 reconcile이 다시 시도한다.
export async function notifyPaymentIntentWithLease(intent, order, payment, requestStartedAt, critical = false, criticalMeta = {}) {
  const aggregateField = critical ? "alert_sent_at" : "notified_at";
  const smsField = critical ? "sms_alerted_at" : "sms_notified_at";
  const telegramField = critical ? "telegram_alerted_at" : "telegram_notified_at";
  const smsLeaseField = critical ? "sms_alert_lease_until" : "sms_notice_lease_until";
  const telegramLeaseField = critical ? "telegram_alert_lease_until" : "telegram_notice_lease_until";
  if (!intent || Date.now() - requestStartedAt > 19000) {
    return { sms: null, telegram: null, deferred: true };
  }
  const buyerPhone = String(order.senderPhone || order.ordererPhone || "").replace(/[^0-9]/g, "");
  const ownerPhones = [process.env.OWNER_PHONE_1, process.env.OWNER_PHONE_2]
    .map((p) => String(p || "").replace(/[^0-9]/g, ""))
    .filter((p) => /^01[016789]\d{7,8}$/.test(p));
  const smsProvider = !!(process.env.SOLAPI_API_KEY && process.env.SOLAPI_API_SECRET && process.env.SOLAPI_SENDER);
  const smsEnabled = smsProvider && (critical ? ownerPhones.length > 0 : /^01[016789]\d{7,8}$/.test(buyerPhone));
  const telegramEnabled = !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
  const smsMissing = smsEnabled && !intent[smsField];
  const telegramMissing = telegramEnabled && !intent[telegramField];
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const leaseNow = new Date().toISOString();
  const leaseUntil = new Date(Date.now() + 9 * 60000).toISOString();
  const claimStateFilter = critical
    ? (criticalMeta.scope === "cancellation"
      ? "state=in.(canceling,canceled,finalized)&finalization_error=not.is.null"
      : "state=not.in.(canceling,canceled)")
    : "state=eq.finalized&finalization_error=is.null";
  const claimChannel = (sentField, leaseField, needed) => needed
    ? patchPaymentIntent(URL, KEY, intent.order_id, {
        [leaseField]: leaseUntil,
        last_checked_at: leaseNow,
      }, `${sentField}=is.null&or=(${leaseField}.is.null,${leaseField}.lt.${encodeURIComponent(leaseNow)})&${claimStateFilter}`, 1800)
    : Promise.resolve({ ok: true, matched: false, skipped: true });
  const [smsClaim, telegramClaim] = await Promise.all([
    claimChannel(smsField, smsLeaseField, smsMissing),
    claimChannel(telegramField, telegramLeaseField, telegramMissing),
  ]);
  // timeout/불명확 결과를 소유권 획득으로 간주하지 않는다.
  const ownsSms = smsMissing && smsClaim.ok && smsClaim.matched;
  const ownsTelegram = telegramMissing && telegramClaim.ok && telegramClaim.matched;
  const tagged = critical ? {
    ...order,
    confirmTags: [criticalMeta.tag || "결제확인필요", ...(Array.isArray(order.confirmTags) ? order.confirmTags : [])],
  } : order;
  const [sms, telegram] = await Promise.all([
    ownsSms
      // 일반 주문 SMS는 고객 확인용 단일 수신자로 보낸다. 사장님 발주
      // 알림은 텔레그램이 담당해, 사장님 번호 하나의 거절 때문에 고객
      // 문자까지 반복 전송되는 것을 막는다. critical 사고만 사장님 SMS를 쓴다.
      ? notifyOwners(tagged, payment, { includeCustomer: !critical, includeOwners: critical })
      : Promise.resolve(null),
    ownsTelegram
      ? (critical
        ? notifyCriticalPayment(tagged, payment, criticalMeta.reason || "manual_review", criticalMeta.headline)
        // 사장님 휴대폰 문자도 함께(10/6 형구 결정 — 1단계 SQL 뒤 빠졌던 것 복구). 텔레그램 lease 를
        // 가진 쪽만 보내므로 한 번만 나가고, 문자 결과는 텔레그램 완료 판정에 섞지 않는다(실패해도 재발송 안 함).
        : Promise.all([
            notifyTelegram(tagged, payment),
            // 주소 전 선물은 사장님 휴대폰 문자를 보내지 않는다(텔레그램 한 줄만). 주소가 들어오면 평소처럼 간다.
            notifyOwners(tagged, payment, { includeCustomer: false, includeOwners: !order.gift }).catch(() => null),
          ]).then(([t]) => t))
      : Promise.resolve(null),
  ]);
  const now = new Date().toISOString();
  const finishChannel = async (sentField, leaseField, owns, outcome) => {
    if (!owns) return { done: false, skipped: true };
    if (outcome && outcome.uncertain) {
      // 공급자가 접수했을 수도 있으므로 lease를 그대로 둔다. 만료 전에는
      // 다른 worker가 같은 고객문자/발주 Telegram을 다시 보낼 수 없다.
      return { done: false, uncertain: true };
    }
    if (!(outcome && outcome.sent)) {
      // 명시적 실패는 lease를 즉시 반납한다. 함수 종료처럼 결과를 모르는 경우는
      // 이 코드에 도달하지 않아 2분 뒤 자동 만료된다.
      await patchPaymentIntent(URL, KEY, intent.order_id, { [leaseField]: null },
        `${sentField}=is.null&${leaseField}=eq.${encodeURIComponent(leaseUntil)}`, 1600);
      return { done: false };
    }
    const marked = await patchPaymentIntent(URL, KEY, intent.order_id, {
      [sentField]: now, [leaseField]: null,
    }, `${sentField}=is.null&${leaseField}=eq.${encodeURIComponent(leaseUntil)}`, 1800);
    return { done: marked.ok && marked.matched };
  };
  const [smsFinish, telegramFinish] = await Promise.all([
    finishChannel(smsField, smsLeaseField, ownsSms, sms),
    finishChannel(telegramField, telegramLeaseField, ownsTelegram, telegram),
  ]);
  const smsDone = !smsEnabled || !!intent[smsField] || smsFinish.done;
  const telegramDone = !telegramEnabled || !!intent[telegramField] || telegramFinish.done;
  if (smsDone && telegramDone && !intent[aggregateField]) {
    await patchPaymentIntent(URL, KEY, intent.order_id, { [aggregateField]: now }, `${aggregateField}=is.null`, 1600);
  }
  return { sms, telegram, deferred: (smsMissing && !ownsSms) || (telegramMissing && !ownsTelegram) };
}

export default async function handler(req, res) {
  const requestStartedAt = Date.now();
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();
  const query = req.query || {};
  // 주문서가 결제수단 버튼을 그릴 때 묻는다. Vercel 설정값 하나로 켜고 끈다(코드 배포 없이).
  if (req.method === "GET" && query.config) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ internationalCard: process.env.TOSS_INTERNATIONAL_CARD_ENABLED === "1", virtualAccount: virtualAccountEnabled(), bankTransfer: bankTransferEnabled(), transfer: transferEnabled(), gift: giftEnabled(), giftSms: !!(process.env.SOLAPI_API_KEY && process.env.SOLAPI_API_SECRET && process.env.SOLAPI_SENDER), points: pointsConfig() });
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST 요청만 지원합니다." });
  }

  const secretKey = process.env.TOSS_SECRET_KEY;
  if (!secretKey) {
    return res
      .status(500)
      .json({ error: "서버에 TOSS_SECRET_KEY가 설정되지 않았습니다." });
  }

  try {
    let body = req.body;
    if (typeof body === "string") body = JSON.parse(body || "{}");
    body = body || {};

    // 토스 가상계좌 입금 웹훅(개발자센터에 이 주소 등록: /api/confirm-payment?hook=deposit).
    // 기능 스위치와 무관하게 처리한다 — 스위치를 끈 뒤에도 이미 발급된 계좌의 입금은 받아야 한다.
    if (query.hook === "deposit") {
      const out = await handleDepositWebhook(body, {
        supabaseUrl: process.env.SUPABASE_URL, serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY, secretKey,
      });
      return res.status(out.status).json(out.json);
    }

    const { action, paymentKey, orderId, amount, order } = body;

    // ── 무통장입금(가게 고정 계좌) 주문 ──────────────────────
    // 토스를 거치지 않는다. 금액·배송정보는 카드 결제와 똑같이 서버가 다시 계산하고,
    // 입금 대기로 저장한다(발주·마감경고에 안 걸림). 입금 확인은 관리자 화면에서 사람이 한다.
    if (action === "bank_order") {
      if (!bankTransferEnabled()) {
        return res.status(403).json({ error: "무통장입금 주문은 준비 중이에요. 전화(1577-2286)로 주문해 주세요." });
      }
      if (amount == null || !order || typeof order !== "object") return res.status(400).json({ error: "주문 정보가 필요합니다." });
      if (order.customPay) return res.status(400).json({ error: "맞춤 결제 링크는 카드·가상계좌로만 결제할 수 있어요." });
      if (order.gift) return res.status(400).json({ error: "카톡·링크로 보내기는 카드·간편결제로만 결제할 수 있어요." });
      if (Number(order.usePoints) > 0) return res.status(400).json({ error: "적립금은 카드·간편결제에서만 쓸 수 있어요." });
      // 주문번호는 서버가 새로 만든다 — 손님 쪽 번호를 쓰지 않는다. AFB = 무통장.
      const ymd = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, "");
      const oid = `AFB${ymd}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const checked = await validateOrderRequest(req, oid, amount, order);
      if (!checked.ok) return res.status(checked.status || 400).json({ error: checked.error });
      const info = checked.orderInfo;
      const depositorName = String(info.depositorName || info.senderName || "").slice(0, 40);
      const crType = ["소득공제", "지출증빙"].includes(info.cashReceiptType) ? info.cashReceiptType : "";
      const crNo = String(info.cashReceiptNo || "").replace(/\D/g, "").slice(0, 20);
      const cashReceipt = crType && crNo ? `${crType} ${crNo}` : "";
      const dueAt = new Date(Date.now() + DEPOSIT_HOURS * 3600000).toISOString();
      const fake = { orderId: oid, totalAmount: checked.amount, status: "WAITING_FOR_DEPOSIT", method: "무통장입금" };
      const base = buildOrderRow(info, fake);
      const row = Object.fromEntries(Object.entries({
        ...base,
        status: AWAITING,
        payment_method: BANK_TRANSFER,
        payment_status: "WAITING_FOR_DEPOSIT",
        approved_at: null,
        // 사장님이 통장과 맞춰볼 정보를 '요청' 줄에 붙인다(전용 칸 없이도 관리자 목록에 보이게).
        note: [`[무통장 · 입금자 ${depositorName}${cashReceipt ? ` · 현금영수증 ${cashReceipt}` : ""}]`, base.note].filter(Boolean).join(" "),
      }).filter(([, v]) => v !== null && v !== undefined));
      const saved = await insertDepositOrderRow(row);
      if (!saved.ok) return res.status(503).json({ error: "주문을 저장하지 못했어요. 잠시 후 다시 시도하시거나 전화(1577-2286) 주세요." });
      const account = `${SHOP_BANK.name} ${SHOP_BANK.account} ${SHOP_BANK.holder}`;
      const kstToday = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
      const facts = {
        orderId: oid, productLabel: info.productLabel, amount: checked.amount,
        place: [info.venue, info.venueDetail].filter(Boolean).join(" ") || info.address || "",
        when: [info.date, info.time].filter(Boolean).join(" "),
        sender: info.senderName, senderPhone: info.senderPhone,
        account, dueAt, method: BANK_TRANSFER, depositorName, cashReceipt,
        sameDay: String(info.date || "").slice(0, 10) === kstToday,
      };
      const [telegram, sms] = await Promise.all([
        orderMemberLine(info).then(line => sendOwnerTelegram(ownerWaitingText(facts) + "\n" + line)),
        info.senderPhone ? sendCustomerText(info.senderPhone, customerWaitingText(facts), "꽃안부 입금 안내") : Promise.resolve({ sent: false }),
      ]);
      return res.status(200).json({
        ok: true, orderId: oid, amount: checked.amount, dueAt, depositorName,
        bank: { name: SHOP_BANK.name, account: SHOP_BANK.account, holder: SHOP_BANK.holder },
        notified: { telegram: !!telegram.sent, sms: !!sms.sent },
      });
    }

    // ── 0. 결제 전 주문 원본 저장 ─────────────────────────
    // 브라우저 sessionStorage가 사라지거나 승인 직후 함수가 죽어도 이 행으로 주문을 복구한다.
    if (action === "prepare") {
      if (!orderId || amount == null || !order) return res.status(400).json({ error: "orderId, amount, order가 필요합니다." });
      const prepared = await prepareIntent(req, orderId, amount, order);
      return res.status(prepared.ok ? 200 : (prepared.status || 500)).json(prepared.ok
        ? { ok: true, prepared: prepared.prepared, legacy: !!prepared.legacy, reused: !!prepared.reused }
        : { error: prepared.error });
    }

    if (!paymentKey || !orderId || amount == null) {
      return res.status(400).json({ error: "paymentKey, orderId, amount가 필요합니다." });
    }
    if (typeof paymentKey !== "string" || paymentKey.length > 200 || !validOrderId(orderId)) {
      return res.status(400).json({ error: "결제 정보가 올바르지 않습니다." });
    }
    const nAmount = Number(amount);
    if (!Number.isInteger(nAmount) || nAmount <= 0) return res.status(400).json({ error: "결제 금액이 올바르지 않습니다." });

    // ── 1. 준비된 주문을 서버 원본으로 사용 ────────────────
    const intentRead = await getPaymentIntent(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      orderId
    );
    let intent = null;
    let orderInfo = null;
    let legacy = false;
    if (intentRead.available && intentRead.error) {
      return res.status(503).json({ error: "결제 준비 정보를 확인하지 못했습니다. 잠시 후 다시 시도해주세요." });
    }
    if (intentRead.row) {
      intent = intentRead.row;
      if (Number(intent.expected_amount) !== nAmount
          || !intent.order_data
          || intent.order_hash !== orderHash(intent.order_data)) {
        console.error(`결제 준비정보 검증 실패: orderId=${orderId}`);
        return res.status(409).json({ error: "저장된 주문과 결제 정보가 일치하지 않습니다." });
      }
      if (intent.state === "canceled") return res.status(409).json({ error: "이미 취소된 주문입니다." });
      if (intent.state === "canceling") return res.status(409).json({ error: "환불을 처리하고 있습니다. 잠시 후 주문번호로 확인해주세요." });
      orderInfo = intent.order_data;
    } else {
      // SQL 적용 전·배포 직후의 이미 열린 결제창은 종전 검증으로 살린다.
      // PAYMENT_INTENTS_REQUIRED=1은 충분한 전환시간 뒤에만 켠다.
      if (intentsRequired()) {
        return res.status(409).json({ error: "결제 준비 정보가 만료됐습니다. 처음부터 다시 주문해주세요." });
      }
      const checked = await validateOrderRequest(req, orderId, nAmount, order);
      if (!checked.ok) return res.status(checked.status || 400).json({ error: checked.error });
      orderInfo = checked.orderInfo;
      if (intentRead.available) {
        const recoveredIntent = await createRecoveryIntent(req, orderId, checked);
        if (recoveredIntent.ok) intent = recoveredIntent.intent;
        else if (recoveredIntent.orderIdConflict) {
          return res.status(409).json({ error: "이미 사용된 주문번호입니다. 새 주문으로 다시 시도해주세요." });
        } else {
          // intent 테이블이 보이는데 복구 행을 만들지 못했다면 legacy로 승인하지 않는다.
          // 결제 전이므로 fail-close하면 과거 orders 오염과 승인 후 복구 불가를 모두 피한다.
          return res.status(recoveredIntent.rateLimited ? 429 : 503).json({
            error: recoveredIntent.rateLimited
              ? "결제 확인 요청이 너무 많습니다. 잠시 후 다시 시도해주세요."
              : "결제 복구 정보를 저장하지 못했습니다. 잠시 후 다시 시도해주세요.",
          });
        }
      } else legacy = true;
    }

    // ── 1-2. 적립금 차감 — 토스 승인 직전. 모자라면 돈이 빠져나가기 전에 멈춘다. ──
    // 같은 주문 재확인은 DB 함수가 'already' 로 그대로 통과시킨다. 승인이 안 되면 아래에서 돌려주고,
    // 그래도 남은 건 5분 점검(points_reconcile)이 돌려준다.
    const pointsUsed = Number(orderInfo && orderInfo.discount_points) || 0;
    if (pointsUsed > 0) {
      const reserved = await reservePoints(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
        userId: orderInfo.user_id, orderId, amount: pointsUsed, phone: orderInfo.senderPhone,
      });
      if (!reserved.ok) return res.status(409).json({ error: reserved.error, code: "POINTS_UNAVAILABLE" });
    }
    const givePointsBack = () => (pointsUsed > 0
      ? restorePoints(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, orderId).catch(() => null)
      : Promise.resolve(null));

    // ── 2. 토스 승인 (멱등키) + 승인불명확 시 orderId 원장조회 ──
    let confirmed;
    const basicAuth = Buffer.from(`${secretKey}:`).toString("base64");
    if (intent) {
      if (intent.payment_key && intent.payment_key !== paymentKey) {
        return res.status(409).json({ error: "주문과 결제 정보가 일치하지 않습니다." });
      }
      const requestedAttemptHash = paymentAttemptHash(paymentKey);
      if (intent.state === "confirming" && intent.confirm_attempt_hash
          && intent.confirm_attempt_hash !== requestedAttemptHash) {
        return res.status(409).json({
          error: "이 주문번호에서 다른 결제 시도가 이미 진행됐습니다. 새 주문으로 다시 시도해주세요.",
          code: "PAYMENT_ATTEMPT_MISMATCH",
        });
      }
      const alreadyVerified = ["paid", "finalized"].includes(intent.state) || !!intent.payment_key;
      const expired = intentExpired(intent);
      if (alreadyVerified || expired) {
        // 이미 처리된 건과 만료 경계 건은 승인 POST를 반복하지 않고 토스 원장만 조회한다.
        confirmed = await lookupVerifiedPayment(basicAuth, orderId, nAmount, paymentKey);
        if (!confirmed.ok && expired && !alreadyVerified) {
          await givePointsBack();
          return res.status(410).json({ error: "결제 확인 시간이 만료됐습니다. 주문번호로 문의해주세요.", code: "PAYMENT_INTENT_EXPIRED" });
        }
      } else {
        let approvalClaimed = false;
        if (intent.state === "confirming") {
          // 이전 함수가 토스 승인 직후 끊겼을 수 있다. 새 paymentKey를 승인하기 전에
          // orderId 원장을 먼저 봐서 기존 DONE을 복구하고 중복결제를 막는다.
          const existing = await lookupExistingPayment(basicAuth, orderId, nAmount);
          if (existing.ok && existing.found) {
            if (paymentAttemptHash(existing.payment.paymentKey) !== requestedAttemptHash) {
              return res.status(409).json({
                error: "이전 결제와 현재 결제 정보가 다릅니다. 주문번호로 문의해주세요.",
                code: "PAYMENT_ATTEMPT_MISMATCH",
              });
            }
            confirmed = { ok: true, payment: existing.payment, recovered: true };
          } else if (!existing.ok) {
            const terminal = existing.terminal;
            return res.status(existing.status || 503).json({
              error: terminal
                ? "이전 결제가 종료된 주문입니다. 새 주문번호로 다시 시도해주세요."
                : "이전 결제 결과를 확인하고 있습니다. 잠시 후 같은 화면에서 다시 확인해주세요.",
              code: terminal ? "PREVIOUS_PAYMENT_TERMINAL" : "PAYMENT_CONFIRM_UNCERTAIN",
              pending: !terminal,
            });
          } else {
            if (!intent.confirm_attempt_hash) {
              // 스키마 전환 전 confirming 행은 어떤 paymentKey 시도였는지 증명할 수 없다.
              // 토스에 DONE이 보일 때만 복구하고, 404면 새 승인을 절대 보내지 않는다.
              return res.status(409).json({
                error: "이전 결제 시도를 안전하게 확인할 수 없습니다. 새 주문으로 다시 시도해주세요.",
                code: "PAYMENT_ATTEMPT_UNKNOWN",
              });
            }
            // orderId 원장이 404라도, 직전 승인 POST가 아직 전파되는 중일 수 있다.
            // 같은 paymentKey 해시의 2분 lease가 끝난 뒤 CAS로 단 한 요청만 승인을 재개한다.
            const leaseEnd = Date.parse(intent.confirm_lease_until || "");
            if (!Number.isFinite(leaseEnd) || leaseEnd > Date.now()) {
              return res.status(409).json({
                error: "이전 결제 결과를 확인하고 있습니다. 잠시 후 같은 화면에서 다시 확인해주세요.",
                code: "PAYMENT_CONFIRM_IN_PROGRESS", pending: true,
              });
            }
            const reclaimed = await markIntentConfirming(intent, paymentKey, { resume: true });
            if (!reclaimed.ok) return res.status(reclaimed.status || 503).json({
              error: reclaimed.error,
              code: reclaimed.contended ? "PAYMENT_CONFIRM_IN_PROGRESS" : "PAYMENT_CONFIRM_STORE_FAILED",
              pending: !!reclaimed.contended,
            });
            intent = reclaimed.intent || intent;
            approvalClaimed = true;
          }
        }
        // 검증되지 않은 paymentKey는 저장하지 않는다. confirming 상태만 먼저 남겨 함수가
        // 승인 직후 종료돼도 cron이 orderId로 토스 원장을 조회할 수 있게 한다.
        if (!confirmed) {
          if (!approvalClaimed) {
            const marked = await markIntentConfirming(intent, paymentKey);
            if (!marked.ok) return res.status(marked.status || 503).json({
              error: marked.error,
              code: marked.contended ? "PAYMENT_CONFIRM_IN_PROGRESS" : "PAYMENT_CONFIRM_STORE_FAILED",
              pending: !!marked.contended,
            });
            intent = marked.intent || intent;
          }
          confirmed = await confirmOrRecoverPayment(secretKey, paymentKey, orderId, nAmount);
        }
      }
    } else {
      confirmed = await confirmOrRecoverPayment(secretKey, paymentKey, orderId, nAmount);
    }
    if (!confirmed.ok) {
      if (intent) {
        await patchPaymentIntent(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, orderId, {
          state: confirmed.code === "PAYMENT_CONFIRM_UNCERTAIN" ? "confirming" : "failed",
          last_checked_at: new Date().toISOString(),
          finalization_error: String(confirmed.code || confirmed.reason || "confirm_failed").slice(0, 240),
          ...(confirmed.code === "PAYMENT_CONFIRM_UNCERTAIN" ? {} : { confirm_lease_until: null }),
        }, "state=in.(prepared,confirming,failed)&payment_key=is.null", 1800);
      }
      const pending = confirmed.code === "PAYMENT_CONFIRM_UNCERTAIN";
      // 결과가 불명확하면 돌려주지 않는다(결제가 됐을 수 있다). 대사가 정리한 뒤 5분 점검이 판단한다.
      if (!pending) await givePointsBack();
      return res.status(confirmed.status || 502).json({
        error: pending
          ? "결제 결과를 확인하고 있습니다. 같은 화면에서 잠시 후 다시 시도하거나 주문번호로 문의해주세요."
          : (confirmed.error || "결제 승인을 확인하지 못했습니다."),
        code: confirmed.code,
        pending,
      });
    }
    const payment = confirmed.payment;

    // 토스가 원장이다. 여기부터 DB가 실패해도 고객에게 결제 실패라고 거짓말하지 않는다.
    let ledgerStored = !intent;
    if (intent) {
      const stored = await storeVerifiedPayment(intent, payment);
      ledgerStored = stored.ok;
      if (stored.ok) intent = stored.intent || intent;
      else console.error(`결제 intent paid 기록 실패: orderId=${orderId}`);
    }

    // 외부망이 느린 요청은 Vercel 30초 hard-kill 전에 즉시 성공을 돌려준다. 서버 원본과
    // orderId가 남아 있으므로 reconcile이 주문 저장·알림을 이어서 수행한다.
    if (intent && Date.now() - requestStartedAt > 17000) {
      return res.status(200).json({
        ok: true,
        alreadyDone: !!confirmed.recovered,
        payment: publicPayment(payment),
        notified: { sms: false, telegram: false },
        saved: false,
        needsReconciliation: true,
        manualRecovery: false,
        integrity: "intent",
        ...(orderInfo && orderInfo.gift ? { gift: { url: giftUrl(giftCodeFor(orderId)) } } : {}),
      });
    }

    const existedBefore = legacy ? await orderExists(orderId) : false;
    const saveResult = await saveOrder(orderInfo, payment);
    let smsResult = null, telegramResult = null;
    let finalized = !intent || intent.state === "finalized";

    if (saveResult.saved) {
      if (intent && ledgerStored && !finalized) {
        const finalPatch = await patchPaymentIntent(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, orderId, {
          state: "finalized", finalized_at: new Date().toISOString(), finalization_error: null,
        }, `payment_key=eq.${encodeURIComponent(payment.paymentKey)}&state=eq.paid`, 2200);
        finalized = finalPatch.ok && finalPatch.matched;
        if (finalized) intent = finalPatch.row || intent;
        else console.error(`결제 intent finalize 기록 실패: orderId=${orderId}`);
      }
      if (intent && finalized) {
        const notice = await notifyPaymentIntentWithLease(intent, orderInfo, payment, requestStartedAt, false);
        smsResult = notice.sms;
        telegramResult = notice.telegram;
      } else if (legacy && !existedBefore) {
        [smsResult, telegramResult] = await Promise.all([
          notifyOwners(orderInfo, payment, { includeOwners: !orderInfo.gift }),
          notifyTelegram(orderInfo, payment),
        ]);
      }
    } else {
      console.error(`결제 완료 후 주문 저장 실패: orderId=${orderId} reason=${saveResult.reason || "unknown"}`);
      if (intent) {
        const errorPatch = await patchPaymentIntent(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, orderId, {
          state: "paid", finalization_error: String(saveResult.reason || "order_save_failed").slice(0, 240),
          last_checked_at: new Date().toISOString(),
        }, ledgerStored ? `payment_key=eq.${encodeURIComponent(payment.paymentKey)}` : "", 1800);
        if (errorPatch.ok && errorPatch.matched) intent = errorPatch.row || intent;
        const alert = await notifyPaymentIntentWithLease(intent, orderInfo, payment, requestStartedAt, true, {
          reason: saveResult.reason,
          headline: "결제는 완료됐지만 주문 DB 저장 실패",
        });
        smsResult = alert.sms;
        telegramResult = alert.telegram;
      } else {
        // intent 테이블 자체가 없는 전환구간은 cron 복구가 불가능하므로 이 응답에서 반드시 알린다.
        const criticalOrder = {
          ...orderInfo,
          confirmTags: ["결제완료·DB저장실패", ...(Array.isArray(orderInfo.confirmTags) ? orderInfo.confirmTags : [])],
        };
        [smsResult, telegramResult] = await Promise.all([
          notifyOwners(criticalOrder, payment),
          notifyCriticalPayment(criticalOrder, payment, saveResult.reason),
        ]);
      }
    }

    const needsReconciliation = !!intent && (!saveResult.saved || !ledgerStored || !finalized);
    const manualRecovery = !intent && !saveResult.saved;
    return res.status(200).json({
      ok: true,
      alreadyDone: !!confirmed.recovered,
      payment: publicPayment(payment),
      // 고객에게 내부 공급자 오류·전화번호·채팅 정보가 새지 않게 성공 여부만 공개한다.
      notified: { sms: !!(smsResult && smsResult.sent), telegram: !!(telegramResult && telegramResult.sent) },
      saved: !!saveResult.saved,
      needsReconciliation,
      manualRecovery,
      integrity: intent ? "intent" : "legacy",
      // 선물: 완료 화면의 카톡·복사 버튼용 받는 분 링크. 결제한 본인에게만 간다.
      ...(orderInfo && orderInfo.gift ? { gift: { url: giftUrl(giftCodeFor(orderId)) } } : {}),
    });
  } catch (err) {
    console.error("confirm-payment error:", err && err.name || "unknown");
    return res.status(500).json({ error: "결제 확인 중 오류가 발생했습니다. 주문번호로 문의해주세요." });
  }
}
