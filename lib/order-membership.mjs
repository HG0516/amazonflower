const PROVIDER_NAMES = { kakao: "카카오", google: "구글", apple: "애플", email: "이메일", naver: "네이버" };
export function providerOf(u) {
  const um = (u && u.user_metadata) || {}, am = (u && u.app_metadata) || {};
  const p = um.provider === "naver" ? "naver" : String(am.provider || (Array.isArray(am.providers) && am.providers[0]) || "");
  return Object.hasOwn(PROVIDER_NAMES, p) ? PROVIDER_NAMES[p] : "기타";
}
// 가입자 수와 알림은 동일한 회원 목록을 사용한다. 페이지 경계에 신규 가입이 끼어도 중복 집계하지 않는다.
export async function memberEvents({ supabaseUrl, headers, fetchImpl = fetch, providerIndex, timeoutMs = 5000 }) {
  const users = [], seen = new Set(), deadline = Date.now() + timeoutMs;
  for (let page = 1; ; page++) {
    const left = deadline - Date.now();
    if (left <= 0) return null;
    const result = await getJson(fetchImpl, supabaseUrl + "/auth/v1/admin/users?page=" + page + "&per_page=1000", { headers }, left);
    const rows = result.data?.users;
    if (!result.ok || !Array.isArray(rows)) return null;
    const before = users.length;
    for (const u of rows) {
      if (!Number.isFinite(Date.parse(u?.created_at))) return null;
      if (u.id && seen.has(u.id)) continue;
      if (u.id) seen.add(u.id);
      if (providerIndex && u.id) providerIndex.set(u.id, providerOf(u));
      users.push({ id: u.id, created_at: u.created_at, providerLabel: providerOf(u) });
    }
    if (rows.length < 1000) return users;
    if (before === users.length || seen.size === 0) return null;
  }
}

export async function getJson(fetchImpl, url, init, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { ...init, signal: ctl.signal });
    const data = await r.json().catch(() => null);
    return { status: r.status, ok: r.ok, data };
  } catch {
    return { status: 0, ok: false, data: null };
  } finally {
    clearTimeout(t);
  }
}

// 주문 당시 서버가 검증한 계정만 사용한다. 선물의 배송지 입력과 탈퇴로 orders.user_id는 사라질 수 있다.
function describe(uid, provider) {
  if (uid === null) return { kind: "비회원", text: "비회원 주문" };
  if (!uid) return { kind: "확인 불가", text: "회원 여부 확인 불가" };
  const method = provider && provider !== "기타" ? provider : "";
  return { kind: "회원", provider: method, text: "회원 주문 · " + (method ? method + " 가입" : "가입 방법 확인 불가") };
}

export async function orderMemberLine(order, env = process.env, fetchImpl = fetch) {
  const uid = order?.user_id;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!uid || !env.SUPABASE_URL || !key) return describe(uid).text;
  const headers = { apikey:key, Authorization:"Bearer " + key };
  const result = await getJson(fetchImpl, env.SUPABASE_URL + "/auth/v1/admin/users/" + encodeURIComponent(uid), { headers }, 900);
  return describe(uid, result.ok && result.data?.id === uid ? providerOf(result.data) : "").text;
}

// 거래 원본에서 주문 번호와 회원 연결만 읽는다. JSON null은 비회원, 키 자체가 없으면 판정 보류.
// 이름, 연락처, 계정 번호를 결과에 추가하지 않는다.
export async function labelOrders(orders, { supabaseUrl, headers, providerIndex, fetchImpl = fetch, timeoutMs = 1800 }) {
  const ids = [...new Set(orders.map(o => o.order_id).filter(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(id)))];
  if (!ids.length) return;
  const byOrder = new Map();
  const index = providerIndex || new Map();
  await Promise.all(Array.from({length:Math.ceil(ids.length / 60)}, async (_,i) => {
    const chunk = ids.slice(i*60, i*60+60);
    const url = supabaseUrl + "/rest/v1/payment_intents?select=order_id,uid:order_data->>user_id&order_data->user_id=not.is.null&order_id=in.(" + chunk.join(",") + ")";
    const result = await getJson(fetchImpl, url, {headers}, timeoutMs);
    if (!result.ok || !Array.isArray(result.data)) return;
    for (const row of result.data) if (row?.order_id) byOrder.set(row.order_id, row.uid);
  }));
  // 무통장 등 결제 준비 원본이 없는 주문은 남아 있는 회원 연결만 인정한다.
  for (const order of orders) {
    if (!byOrder.has(order.order_id) && order.user_id) byOrder.set(order.order_id, order.user_id);
  }
  if (!providerIndex && [...byOrder.values()].some(Boolean)) {
    const ids = [...new Set([...byOrder.values()].filter(Boolean))];
    if (ids.length <= 6) {
      await Promise.all(ids.map(async id => {
        const result = await getJson(fetchImpl, supabaseUrl + "/auth/v1/admin/users/" + encodeURIComponent(id), { headers }, timeoutMs);
        if (result.ok && result.data?.id === id) index.set(id, providerOf(result.data));
      }));
    } else {
      await memberEvents({supabaseUrl, headers, providerIndex:index, fetchImpl, timeoutMs});
    }
  }
  for (const order of orders) {
    const uid = byOrder.get(order.order_id);
    order.membership = describe(uid, index.get(uid));
  }
}
