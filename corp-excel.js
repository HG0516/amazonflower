// corp-excel.js — 법인 주문 → 엑셀(거래명세서 · 계산서 발행 목록). admin-orders.html '법인' 칸이 쓴다. (12/30)
// 생화는 면세라 '계산서'(세액 없음)다. 조화·쌀처럼 과세일 수 있는 상품은 자동으로 넣지 않고 '따로 볼 주문' 장에 뺀다.
// 카드·간편결제는 카드전표가 증빙이라 계산서를 또 끊지 않는다(ACTIVATION.md 의 현금영수증 규칙과 같은 까닭).
(function (root) {
  // 공급자 — footer.js BIZ · quote.html SUP 와 같은 값이어야 한다(test/corp-excel.test.mjs 가 대조)
  var SUP = { company: "주식회사 아마존", brand: "꽃안부", owner: "권점숙", bizNo: "234-86-00344", addr: "경기 시흥시 신천3길 23, 103호", tel: "1577-2286", bank: "기업은행 169-165982-04-025 (주)아마존" };
  var TAXABLE = /조화|프리저브드|비누꽃|쌀|풍선|와인|샴페인|케이크|초콜릿|화병|대여/;
  var ITEMS = 4;   // 계산서 한 장에 들어가는 품목 줄 수

  function kst(iso) { var t = Date.parse(iso || ""); return isFinite(t) ? new Date(t + 9 * 3600000).toISOString().slice(0, 10) : ""; }
  function amt(o) { return Number(o.paid_amount || o.amount) || 0; }
  function digits(s) { return String(s || "").replace(/\D/g, ""); }
  function fmtNo(s) { var n = digits(s); return n.length === 10 ? n.slice(0, 3) + "-" + n.slice(3, 5) + "-" + n.slice(5) : String(s || ""); }
  function lastDay(month) { var p = month.split("-"); return new Date(Date.UTC(+p[0], +p[1], 0)).toISOString().slice(0, 10); }
  function payName(o) {
    var m = String(o.payment_method || "");
    if (m === "MANUAL_BANK" || m === "BANK_TRANSFER" || /^AFB/.test(o.order_id || "")) return "무통장";
    return m || "확인 필요";
  }
  // 이 달의 법인 주문만. 취소·환불 중·입금 전·기한 지남·선물 주소 대기는 뺀다.
  function monthOrders(orders, month) {
    return (orders || []).filter(function (o) {
      return o.corp_name && kst(o.created_at).slice(0, 7) === month && !o.cancel_requested_at && !o.canceled_at
        && ["canceled", "awaiting_deposit", "expired", "gift_wait"].indexOf(o.status) < 0;
    }).sort(function (a, b) { return String(a.created_at).localeCompare(String(b.created_at)); });
  }
  // 사업자번호로 묶는다. 상호·대표자·주소·이메일은 가장 최근에 적은 값.
  function groupCorps(list) {
    var by = {}, keys = [];
    list.forEach(function (o) {
      var k = digits(o.corp_regno) || o.corp_name;
      if (!by[k]) { by[k] = { key: k, regno: digits(o.corp_regno), name: "", ceo: "", addr: "", email: "", orders: [], sum: 0 }; keys.push(k); }
      var g = by[k];
      g.name = o.corp_name || g.name; g.ceo = o.corp_ceo || g.ceo; g.addr = o.corp_addr || g.addr; g.email = o.corp_email || g.email;
      g.orders.push(o); g.sum += amt(o);
    });
    return keys.map(function (k) { return by[k]; });
  }
  // 계산서를 끊지 않고 사람이 볼 까닭. 없으면 ""
  function skipReason(o) {
    if (o.invoice_issued === true) return "이미 발행";
    var p = payName(o);
    if (/카드|간편결제|휴대폰/.test(p)) return p + " 결제(카드전표가 증빙)";
    if (p === "확인 필요") return "결제 방법 확인";
    if (TAXABLE.test(o.product_label || "")) return "과세 상품인지 확인";
    if (!amt(o)) return "금액 없음";
    if (digits(o.corp_regno).length !== 10) return "사업자번호 확인";
    return "";
  }
  // 같은 상품·같은 값은 한 줄로. 품목이 넘치면 마지막 줄에 '그 외 n건'
  function itemLines(orders) {
    var by = {}, out = [];
    orders.forEach(function (o) {
      var name = o.product_label || "꽃", k = name + "|" + amt(o);
      if (!by[k]) { by[k] = { date: kst(o.created_at), name: name, qty: 0, price: amt(o), sum: 0 }; out.push(by[k]); }
      by[k].qty++; by[k].sum += amt(o);
    });
    if (out.length <= ITEMS) return out;
    var rest = out.slice(ITEMS - 1), n = 0, sum = 0;
    rest.forEach(function (r) { n += r.qty; sum += r.sum; });
    return out.slice(0, ITEMS - 1).concat([{ date: rest[0].date, name: "그 외 " + n + "건", qty: null, price: null, sum: sum }]);
  }
  function invoicePlan(orders, month) {
    var list = monthOrders(orders, month), ok = [], skip = [];
    list.forEach(function (o) { var why = skipReason(o); if (why) skip.push({ o: o, why: why }); else ok.push(o); });
    return { corps: groupCorps(ok).map(function (c) { c.items = itemLines(c.orders); return c; }), skip: skip, date: lastDay(month) };
  }
  // 엑셀 파일을 깨뜨리는 제어 글자만 뺀다(ExcelJS 는 문자열을 수식으로 바꾸지 않는다)
  function safe(v) { return v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ""); }

  var LINE = { style: "thin", color: { argb: "FF8A867B" } }, BOX = { top: LINE, bottom: LINE, left: LINE, right: LINE };
  var HEAD = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAF0EB" } };
  function put(ws, ref, v, o) {
    o = o || {}; var c = ws.getCell(ref); c.value = typeof v === "string" ? safe(v) : v;
    c.font = { name: "맑은 고딕", size: o.size || 10, bold: !!o.bold };
    c.alignment = { vertical: "middle", horizontal: o.align || (typeof v === "number" ? "right" : "left"), wrapText: o.wrap !== false };
    if (typeof v === "number" || o.num) c.numFmt = "#,##0";
    if (o.head) c.fill = HEAD;
    return c;
  }
  function box(ws, r1, c1, r2, c2) { for (var r = r1; r <= r2; r++) for (var c = c1; c <= c2; c++) ws.getCell(r, c).border = BOX; }

  // 거래명세서 한 장(A4 세로). corp = groupCorps 의 한 묶음
  function addStatement(wb, corp, month) {
    var p = month.split("-"), end = lastDay(month);
    var ws = wb.addWorksheet("거래명세서", { pageSetup: { paperSize: 9, orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true, margins: { left: .5, right: .5, top: .6, bottom: .6, header: .3, footer: .3 } }, views: [{ showGridLines: false }] });
    [5, 12, 24, 13, 13, 7, 13, 14].forEach(function (w, i) { ws.getColumn(i + 1).width = w; });
    ws.mergeCells("A1:H1"); put(ws, "A1", "거 래 명 세 서", { size: 20, bold: true, align: "center" }); ws.getRow(1).height = 40;
    ws.mergeCells("A2:H2"); put(ws, "A2", (+p[0]) + "년 " + (+p[1]) + "월분 (" + month + "-01 ~ " + end + " 주문)", { align: "center" });
    ws.mergeCells("A4:D4"); ws.mergeCells("E4:H4");
    put(ws, "A4", "공급받는 자", { bold: true, align: "center", head: true }); put(ws, "E4", "공급자", { bold: true, align: "center", head: true });
    var L = [["등록번호", fmtNo(corp.regno)], ["상호", corp.name], ["대표자", corp.ceo], ["주소", corp.addr], ["이메일", corp.email]];
    var R = [["등록번호", SUP.bizNo], ["상호", SUP.company + " (" + SUP.brand + ")"], ["대표자", SUP.owner], ["주소", SUP.addr], ["전화", SUP.tel]];
    for (var i = 0; i < 5; i++) {
      var r = 5 + i;
      ws.mergeCells("A" + r + ":B" + r); ws.mergeCells("C" + r + ":D" + r); ws.mergeCells("F" + r + ":H" + r);
      put(ws, "A" + r, L[i][0], { align: "center", head: true }); put(ws, "C" + r, L[i][1] || "");
      put(ws, "E" + r, R[i][0], { align: "center", head: true }); put(ws, "F" + r, R[i][1]);
      ws.getRow(r).height = i === 3 ? 32 : 20;
    }
    box(ws, 4, 1, 9, 8);
    var first = 13, last = first + corp.orders.length - 1;
    ws.mergeCells("A11:C11"); ws.mergeCells("D11:H11");
    put(ws, "A11", corp.orders.some(function (o) { return TAXABLE.test(o.product_label || ""); }) ? "합계 금액" : "합계 금액 (면세)", { bold: true, size: 12, align: "center", head: true });
    put(ws, "D11", { formula: "SUM(H" + first + ":H" + last + ")", result: corp.sum }, { bold: true, size: 14, align: "right" }).numFmt = '#,##0"원"';
    box(ws, 11, 1, 11, 8); ws.getRow(11).height = 28;
    ["번호", "주문일", "품목", "보낸 분", "받는 분", "수량", "결제", "금액"].forEach(function (h, i) { var c = ws.getCell(12, i + 1); put(ws, c.address, h, { bold: true, align: "center", head: true }); });
    corp.orders.forEach(function (o, i) {
      var r = first + i;
      [i + 1, kst(o.created_at), o.product_label || "꽃", o.sender_name || "", o.recipient_name || "", 1, payName(o), amt(o)].forEach(function (v, j) {
        put(ws, ws.getCell(r, j + 1).address, v, { align: j === 7 ? "right" : (j === 2 ? "left" : "center") });
      });
      // 엑셀은 줄 높이를 저절로 안 늘린다. 칸마다 들어가는 글자 수로 줄 수를 센다.
      var lines = Math.max(Math.ceil(String(o.product_label || "").length / 12), Math.ceil(String(o.sender_name || "").length / 6), Math.ceil(String(o.recipient_name || "").length / 6), 1);
      ws.getRow(r).height = 6 + 14 * Math.min(lines, 6);
    });
    var t = last + 1;
    ws.mergeCells("A" + t + ":E" + t); put(ws, "A" + t, "합계", { bold: true, align: "center", head: true });
    put(ws, "F" + t, corp.orders.length, { bold: true, align: "center", head: true }); put(ws, "G" + t, "", { head: true });
    put(ws, "H" + t, { formula: "SUM(H" + first + ":H" + last + ")", result: corp.sum }, { bold: true, align: "right", num: true, head: true });
    box(ws, 12, 1, t, 8);
    ws.mergeCells("A" + (t + 2) + ":H" + (t + 2)); put(ws, "A" + (t + 2), "입금 계좌  " + SUP.bank);
    ws.pageSetup.printTitlesRow = "12:12";
    return ws;
  }

  // 계산서 발행 목록 — 한 줄이 계산서 한 장(회사마다 한 달 치 합계). 사업자번호·날짜는 숫자만, 글자 서식.
  function addInvoices(wb, plan) {
    var ws = wb.addWorksheet("계산서 발행 목록", { views: [{ state: "frozen", xSplit: 3, ySplit: 1 }] });
    var head = ["작성일자", "공급받는자 등록번호", "공급받는자 상호", "공급받는자 성명", "공급받는자 주소", "공급받는자 이메일", "공급가액 합계", "비고"];
    for (var n = 1; n <= ITEMS; n++) ["일자", "품목", "수량", "단가", "공급가액"].forEach(function (h) { head.push(h + n); });
    head.push("공급자 등록번호", "공급자 상호", "공급자 성명", "공급자 주소", "채워야 할 것");
    head.forEach(function (h, i) { put(ws, ws.getCell(1, i + 1).address, h, { bold: true, align: "center", head: true }); ws.getColumn(i + 1).width = /주소|이메일|상호|품목/.test(h) ? 24 : (/채워/.test(h) ? 20 : 14); });
    ws.getRow(1).height = 32;
    plan.corps.forEach(function (c, i) {
      var row = [plan.date.replace(/-/g, ""), c.regno, c.name, c.ceo, c.addr, c.email, c.sum, "꽃안부 " + c.orders.length + "건"];
      for (var n = 0; n < ITEMS; n++) { var it = c.items[n]; row.push.apply(row, it ? [it.date.slice(8), it.name, it.qty, it.price, it.sum] : ["", "", "", "", ""]); }
      row.push(digits(SUP.bizNo), SUP.company, SUP.owner, SUP.addr, [!c.ceo && "대표자", !c.email && "이메일"].filter(Boolean).join(", "));
      row.forEach(function (v, j) { var cell = put(ws, ws.getCell(i + 2, j + 1).address, v == null ? "" : v, { wrap: false }); if (typeof v === "string") cell.numFmt = "@"; });
    });
    box(ws, 1, 1, plan.corps.length + 1, head.length);
    if (!plan.skip.length) return ws;
    var w2 = wb.addWorksheet("따로 볼 주문", { views: [{ state: "frozen", ySplit: 1 }] });
    ["까닭", "주문번호", "주문일", "상호", "등록번호", "품목", "결제", "금액"].forEach(function (h, i) { put(w2, w2.getCell(1, i + 1).address, h, { bold: true, align: "center", head: true }); w2.getColumn(i + 1).width = [30, 24, 12, 22, 14, 26, 12, 12][i]; });
    plan.skip.forEach(function (s, i) {
      [s.why, s.o.order_id, kst(s.o.created_at), s.o.corp_name, fmtNo(s.o.corp_regno), s.o.product_label || "", payName(s.o), amt(s.o)].forEach(function (v, j) { put(w2, w2.getCell(i + 2, j + 1).address, v, { wrap: false }); });
    });
    box(w2, 1, 1, plan.skip.length + 1, 8);
    return ws;
  }
  // 거래명세서 안내 메일. 회사 이메일이 주문마다 다르면(담당자가 여럿이거나 남이 적었을 수 있음) 받는 사람을 비우고 사람이 고른다.
  function statementMail(corp, month) {
    var seen = {}; corp.orders.forEach(function (o) { var e = String(o.corp_email || "").trim().toLowerCase(); if (e) seen[e] = 1; });
    var tos = Object.keys(seen), mon = +month.slice(5) + "월";
    return {
      to: tos.length === 1 ? tos[0] : "", many: tos.length > 1,
      subject: "[꽃안부] " + corp.name + " " + mon + " 거래명세서",
      body: ["안녕하세요, 꽃안부입니다.", "", corp.name + " " + mon + " 거래명세서를 보내 드려요.", "주문 " + corp.orders.length + "건, 합계 " + corp.sum.toLocaleString("ko-KR") + "원입니다.", "",
        "계산서 받으실 이메일이나 사업자 정보가 바뀌었으면 답장으로 알려 주세요.", "", "꽃안부 " + SUP.tel, "floweranbu.co.kr"].join("\r\n")
    };
  }
  function fileName(s) { return String(s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80); }

  root.AF_CORP_EXCEL = { SUP: SUP, kst: kst, payName: payName, monthOrders: monthOrders, groupCorps: groupCorps, skipReason: skipReason, itemLines: itemLines, invoicePlan: invoicePlan, addStatement: addStatement, addInvoices: addInvoices, statementMail: statementMail, fileName: fileName };
})(typeof window !== "undefined" ? window : globalThis);
