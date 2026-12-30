/**
 * 손님 폰 알림(앱) — 배송을 마치고 사진이 연결됐을 때 한 번.
 *  - 잠금 화면에 뜨므로 이름·주소는 넣지 않는다. 근조 상품은 사진도 넣지 않고 글만.
 *  - 사진 주소는 1시간만 열린다(비공개 버킷의 서명 주소).
 *  - 앱에서 주문 알림을 끄거나 로그아웃하면 토큰이 지워져 가지 않는다. 문자 발송과는 따로다.
 *  - 실패해도 사진 연결과 문자에는 영향이 없다.
 */
const EXPO = "https://exp.host/--/api/v2/push/send";
const PHOTO_TTL = 3600;
const MOURN = /근조|조문|장례|부의|謹弔|추모/;

/** 근조인지 확실하지 않으면 사진을 빼는 쪽으로 */
export function photoAllowed(order) {
  const label = String(order.product_label || ""), code = String(order.product_code || "");
  if (!label) return false;
  return !MOURN.test(label) && !/^(WC|RC|BC)/i.test(code);
}

export function deliveredMessage({ token, orderId, image }) {
  return {
    to: token, title: "배송을 마쳤어요", body: image ? "도착 사진을 확인해 보세요." : "눌러서 자세히 보기",
    sound: "default", channelId: "orders", priority: "high", ttl: 86400,
    data: { orderId },
    ...(image ? { richContent: { image }, mutableContent: true } : {}),
  };
}

async function signedPhoto({ supabaseUrl, headers, bucket, path, fetchImpl }) {
  const r = await fetchImpl(`${supabaseUrl}/storage/v1/object/sign/${bucket}/${encodeURI(path)}`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ expiresIn: PHOTO_TTL }), signal: AbortSignal.timeout(4000),
  }).catch(() => null);
  const j = r && r.ok ? await r.json().catch(() => null) : null;
  const u = j && (j.signedURL || j.signedUrl);
  return typeof u === "string" && u.startsWith("/object/sign/") ? `${supabaseUrl}/storage/v1${u}` : "";
}

export async function sendDeliveredPush({ order, orderId, path, bucket, supabaseUrl, headers, fetchImpl = fetch }) {
  const uid = String(order && order.user_id || "");
  if (!/^[0-9a-f-]{36}$/i.test(uid)) return { sent: 0, reason: "guest" };
  try {
    const q = await fetchImpl(`${supabaseUrl}/rest/v1/app_push_tokens?user_id=eq.${uid}&select=token&limit=10`, { headers, signal: AbortSignal.timeout(4000) });
    const rows = q.ok ? await q.json().catch(() => []) : [];
    const tokens = (Array.isArray(rows) ? rows : []).map((x) => String(x.token || "")).filter((t) => /^Expo(nent)?PushToken\[[^\]\s]{5,100}\]$/.test(t));
    if (!tokens.length) return { sent: 0, reason: "no_token" };
    const image = photoAllowed(order) ? await signedPhoto({ supabaseUrl, headers, bucket, path, fetchImpl }) : "";
    const r = await fetchImpl(EXPO, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(tokens.map((token) => deliveredMessage({ token, orderId, image }))), signal: AbortSignal.timeout(5000),
    });
    const j = r.ok ? await r.json().catch(() => null) : null, out = j && Array.isArray(j.data) ? j.data : [];
    // 앱을 지운 폰은 다음부터 뺀다
    const gone = tokens.filter((_, i) => out[i] && out[i].details && out[i].details.error === "DeviceNotRegistered");
    for (const t of gone) await fetchImpl(`${supabaseUrl}/rest/v1/app_push_tokens?token=eq.${encodeURIComponent(t)}`, { method: "DELETE", headers, signal: AbortSignal.timeout(4000) }).catch(() => null);
    return { sent: out.filter((x) => x.status === "ok").length };
  } catch { return { sent: 0, reason: "error" }; }
}
