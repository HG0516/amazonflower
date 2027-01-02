// app-draft.js — 앱(꽃안부)에서 적은 주문서를 웹 주문 화면으로 이어받는다(2026-12-30).
//
// 앱은 /?pc=<상품>&qty=<수량>&utm_source=app#draft=<base64url JSON> 으로 연다.
// 이름·전화·주소는 # 뒤에만 싣는다. # 뒤는 서버로 안 가서 접속 기록·유입 통계에 남지 않는다.
// 여기서는 값만 다듬는다. 칸 채우기는 결제 실패 때 쓰던 afApplyPendingRestore(index.html) 를 그대로 탄다.
// 금액은 받지 않는다. 값은 웹 원장이, 승인은 서버가 다시 계산한다.
(function (root) {
  "use strict";
  var TIMES = { "당일중": "today", "오전중": "am", "오후중": "pm", "통화 후 결정": "call" };

  function s(v, n) { return typeof v === "string" ? v.replace(/[\u0000-\u0009\u000b-\u001f]/g, " ").trim().slice(0, n) : ""; }

  function decode(b64) {
    var t = String(b64 || "").replace(/-/g, "+").replace(/_/g, "/");
    while (t.length % 4) t += "=";
    var bin = root.atob(t), a = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(a));
  }

  /** "시흥장례식장 (경기 시흥시 …)" → 장소 이름과 주소로 나눈다 */
  function splitPlace(text) {
    var m = /^(.+?)\s*\(([^()]{6,})\)$/.exec(text);
    return m ? { venue: m[1].trim(), address: m[2].trim() } : { venue: text, address: "" };
  }

  /** 앱 주문서 → afApplyPendingRestore 가 읽는 모양. 모양이 아니면 null */
  function toRestore(d) {
    if (!d || d.v !== 1 || !/^[A-Z]{2}-\d{2,4}$/.test(String(d.pc || ""))) return null;
    var wreath = /^(WC|WG)-/.test(d.pc), funeral = /^WC-/.test(d.pc);
    var place = s(d.address, 200), detail = s(d.addressDetail, 100), who = s(d.recipientName, 40), msg = s(d.messageText, 150);
    var o = { fromApp: true, productCode: d.pc, quantity: Math.min(10, Math.max(1, parseInt(d.qty, 10) || 1)) };

    o.type = funeral ? "funeral" : (/結婚|華婚|결혼|화혼/.test(msg) && wreath ? "wedding" : "unknown");
    if (wreath) {
      var p = root.afDelivery?.koreanAddress(place) ? { venue: "", address: place } : splitPlace(place);
      o.venue = p.venue; o.address = p.address; o.venueDetail = detail;
    } else {
      o.address = [place, detail].filter(Boolean).join(" ");
    }
    // 부고에서 온 이름이 상주면 상주 칸으로. 고인 칸에 상주 이름이 들어가면 '이름이 같다' 경고가 뜬다.
    if (funeral && who && who === s(d.mourner, 40)) o.chiefMourner = who; else o.recipientName = who;
    o.recipientPhone = s(d.recipientPhone, 20);

    if (/^\d{4}-\d{2}-\d{2}$/.test(String(d.date || ""))) o.date = d.date;
    var t = s(d.time, 20), hm = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(t);
    if (hm) { o.time = ("0" + hm[1]).slice(-2) + ":" + hm[2]; o.timeSlot = "custom"; }
    else if (Object.prototype.hasOwnProperty.call(TIMES, t)) { o.time = t; o.timeSlot = TIMES[t]; }

    var from = s(d.senderLabel, 60);
    if (d.messageKind === "ribbon") { o.ribbonRight = msg; o.ribbonLeft = from; }
    if (/^(BQ|BS)-/.test(d.pc)) {
      o.category = "basket";
      o.cardMessage = d.messageKind === "card" && msg ? (from && msg.indexOf(from) < 0 ? msg + "\n" + from : msg).slice(0, 150) : "";
    } else if (d.messageKind === "card" && msg) {
      o.ribbonRight = msg; o.ribbonLeft = from;   // 난·화분은 웹에서 리본 칸을 쓴다
    }
    o.senderName = s(d.buyerName, 40);
    o.senderPhone = s(d.buyerPhone, 20);
    o.senderNote = s(d.request, 200);

    var c = d.corp || {}, no = String(c.regNo || "").replace(/\D/g, "");
    if (s(c.name, 60) && no.length === 10) {
      o.buyerType = "corp"; o.corpName = s(c.name, 60); o.corpEmail = s(c.email, 120);
      o.corpRegNo = no.slice(0, 3) + "-" + no.slice(3, 5) + "-" + no.slice(5);
    }
    return o;
  }

  /** location.hash → 이어받을 주문. 없거나 깨졌으면 null(그냥 상품 화면으로 열린다) */
  function read(hash) {
    var m = /(?:^#|&)draft=([A-Za-z0-9_-]{8,12000})(?:&|$)/.exec(String(hash || ""));
    if (!m) return null;
    try { return toRestore(decode(m[1])); } catch (e) { return null; }
  }

  root.afAppDraft = { read: read, toRestore: toRestore };
})(typeof window !== "undefined" ? window : globalThis);
