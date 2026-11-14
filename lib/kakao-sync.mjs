// 맥의 카톡 발주방 감시(~/.kakao-watch)가 보내는 일을 주문에 반영한다(2026-11).
// 카톡은 읽기만 한다. 여기서 하는 일은 두 가지뿐:
//   ordered: 발주문 끝의 꼬리 "(꽃안부 83FD)"가 방에 보이면 → 그 주문을 발주함(status new → ordered)
//   photo:   사장님이 방에 사진을 올리면 → 그 방에 발주한 주문 중 행사일이 맞는 '한 건'에 📷 사진 받음 줄
// 잘못 맞출 위험이 있으면(후보가 0건이거나 2건 이상) 아무것도 바꾸지 않는다.
// 보호: KAKAO_WATCH_SECRET (CRON_SECRET 과 따로 — 이 열쇠로는 위 두 일만 할 수 있다).
import { compatFetch } from "./schema-compat.mjs";
import { refreshCard, readCardRow } from "./tg-card.mjs";

const CODE = /^[A-Z0-9]{4}$/;
const ROOM = /^[\p{L}\p{N} ()·._-]{1,30}$/u;

function hdr(key) {
  return { apikey: key, Authorization: `Bearer ${key}` };
}
function kstDay(ms) {
  return new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
}

async function onOrdered(ev, URL, KEY) {
  if (!CODE.test(ev.code || "")) return { ok: false, reason: "bad_code" };
  const since = new Date(Date.now() - 21 * 86400000).toISOString();
  const r = await compatFetch(
    `${URL}/rest/v1/orders?select=order_id,status&order_id=ilike.*${ev.code}`
      + `&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=3`,
    { headers: hdr(KEY), signal: AbortSignal.timeout(3000) },
  );
  if (!r.ok) return { ok: false, reason: "query_failed" };
  const rows = (await r.json().catch(() => [])) || [];
  if (rows.length !== 1) return { ok: false, reason: rows.length ? "ambiguous" : "not_found" };
  const oid = rows[0].order_id;
  if (rows[0].status !== "new") {
    // 이미 발주·배송된 주문: 상태는 그대로, 어디로 갔는지만 카드에 채운다(비어 있을 때만).
    const cur = await readCardRow(oid);
    if (cur && cur.tg_card && !cur.tg_card.via && rows[0].status === "ordered") await refreshCard(oid, { via: ev.room });
    return { ok: true, orderId: oid, already: rows[0].status };
  }
  const at = Number.isFinite(Date.parse(ev.at)) ? new Date(ev.at).toISOString() : new Date().toISOString();
  const p = await compatFetch(
    `${URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(oid)}&status=eq.new&cancel_requested_at=is.null`,
    {
      method: "PATCH",
      headers: { ...hdr(KEY), "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({ status: "ordered", ordered_at: at }),
      signal: AbortSignal.timeout(3000),
    },
  );
  if (!p.ok) return { ok: false, reason: "patch_failed" };
  const done = (await p.json().catch(() => [])) || [];
  if (!done.length) return { ok: false, reason: "not_new" }; // 그 사이 환불·처리됨
  const edited = await refreshCard(oid, { via: ev.room }).catch(() => false);
  return { ok: true, orderId: oid, edited };
}

async function onPhoto(ev, URL, KEY) {
  const atMs = Number.isFinite(Date.parse(ev.at)) ? Date.parse(ev.at) : Date.now();
  const day = kstDay(atMs);
  // 사진은 보통 행사 당일, 늦어도 다음 날 아침에 온다. 그 방에 발주했고 아직 사진이 없는 주문만.
  const prev = kstDay(atMs - 86400000);
  const r = await compatFetch(
    `${URL}/rest/v1/orders?select=order_id,status,event_date,tg_card`
      + `&status=eq.ordered&event_date=in.(${prev},${day})&order=event_date.desc&limit=10`,
    { headers: hdr(KEY), signal: AbortSignal.timeout(3000) },
  );
  if (!r.ok) return { ok: false, reason: "query_failed" };
  const rows = ((await r.json().catch(() => [])) || [])
    .filter((o) => o.tg_card && o.tg_card.via === ev.room && !o.tg_card.photo_at);
  if (rows.length !== 1) return { ok: false, reason: rows.length ? "ambiguous" : "not_found" };
  const oid = rows[0].order_id;
  const edited = await refreshCard(oid, { photo_at: new Date(atMs).toISOString() }).catch(() => false);
  return { ok: true, orderId: oid, edited };
}

export async function handleKakaoEvents(body) {
  const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!URL || !KEY) return { status: 503, json: { error: "supabase env missing" } };
  const events = Array.isArray(body && body.events) ? body.events.slice(0, 20) : [];
  const out = [];
  for (const raw of events) {
    const ev = {
      kind: String(raw && raw.kind || ""),
      code: String(raw && raw.code || "").toUpperCase(),
      room: String(raw && raw.room || "").trim(),
      at: String(raw && raw.at || ""),
    };
    if (!ROOM.test(ev.room)) { out.push({ ok: false, reason: "bad_room" }); continue; }
    try {
      if (ev.kind === "ordered") out.push(await onOrdered(ev, URL, KEY));
      else if (ev.kind === "photo") out.push(await onPhoto(ev, URL, KEY));
      else out.push({ ok: false, reason: "bad_kind" });
    } catch {
      out.push({ ok: false, reason: "exception" });
    }
  }
  return { status: 200, json: { ok: true, results: out } };
}

