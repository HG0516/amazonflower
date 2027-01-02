// 부고·청첩장 자동읽기 바로잡기(lib/parse-fix.mjs, 10/26) 시험.
// ① 연도 없는 날짜를 지난해로 읽은 것을 올해·내년으로 옮기는지 ② 고인·상주 같은 이름을 한 칸으로 나누는지
// ③ api/parse-url 이 글과 링크를 같이 읽고, 링크가 안 열려도 글로 채우는지를 본다.
import assert from "node:assert/strict";
import test from "node:test";

import parseUrl from "../api/parse-url.js";
import { crossCheck, fixNames, fixParsed, fixYear, kstToday, matchHome, pageToText, ruleDeceased, ruleOuts, sameArea, scriptHangul, scriptUrls, frameUrls } from "../lib/parse-fix.mjs";

const TODAY = "2026-10-26";

test("오늘은 KST 날짜", () => {
  assert.equal(kstToday(Date.parse("2026-10-25T15:30:00Z")), "2026-10-26");
  assert.equal(kstToday(Date.parse("2026-10-25T14:30:00Z")), "2026-10-25");
});

test("연도 없는 날짜: 지난해로 읽으면 올해, 60일 넘게 지났으면 내년", () => {
  assert.equal(fixYear("2025-11-14", "11월 14일 토요일 오후 1시 30분", TODAY), "2026-11-14");
  assert.equal(fixYear("2025-10-28", "발인 10월 28일 오전 7시", TODAY), "2026-10-28");
  assert.equal(fixYear("2026-01-09", "1월 9일 낮 12시", TODAY), "2027-01-09");
  // 엊그제 발인은 지난 날 그대로(주문서가 '발인 뒤' 안내를 띄운다)
  assert.equal(fixYear("2025-10-24", "10월 24일 발인", TODAY), "2026-10-24");
});

test("연도가 글에 적혀 있거나 앞날이면 그대로", () => {
  assert.equal(fixYear("2025-11-14", "2025년 11월 14일", TODAY), "2025-11-14");
  assert.equal(fixYear("2025-11-14", "25.11.14 토", TODAY), "2025-11-14");
  assert.equal(fixYear("2025-11-14", "'25년 11월 14일", TODAY), "2025-11-14");
  assert.equal(fixYear("2026-11-14", "11월 14일", TODAY), "2026-11-14");
  assert.equal(fixYear("2027-03-02", "", TODAY), "2027-03-02");
  assert.equal(fixYear("", "11월 14일", TODAY), "");
  assert.equal(fixYear("11월 14일", "", TODAY), "11월 14일");
});

const fun = (rn, cm) => ({ type: "funeral", recipientName: rn, chiefMourner: cm });

test("유족 이름만 있는 부고: 두 칸에 같은 이름이면 상주만 남긴다", () => {
  const a = fixNames(fun("김철수", "김철수"), "[부고] 영업2팀 김철수 과장 부친상. 빈소 안산장례식장 3호실");
  assert.deepEqual([a.recipientName, a.chiefMourner, a.nameCheck], ["", "김철수", "mourner"]);
  const b = fixNames(fun("김철수", "김철수"), "김철수님 모친상 알려드립니다 서울아산병원장례식장 15호");
  assert.deepEqual([b.recipientName, b.chiefMourner, b.nameCheck], ["", "김철수", "mourner"]);
  const c = fixNames(fun("이영희", "이영희"), "이영희 님의 시모상을 알려 드립니다");
  assert.deepEqual([c.recipientName, c.chiefMourner], ["", "이영희"]);
});

test("故·별세 앞 이름이거나 단서가 없으면 고인만 남긴다", () => {
  const a = fixNames(fun("김영수", "김영수"), "[부고] 故 김영수님께서 별세하셨기에 알려드립니다.");
  assert.deepEqual([a.recipientName, a.chiefMourner, a.nameCheck], ["김영수", "", "deceased"]);
  const b = fixNames(fun("김영수", "김영수"), "부고 김영수 시흥장례식장");
  assert.deepEqual([b.recipientName, b.chiefMourner, b.nameCheck], ["김영수", "", "deceased"]);
  // 띄어 쓴 이름·故 붙은 이름도 같은 사람으로 본다
  const c = fixNames(fun("故 손 원", "손원"), "");
  assert.deepEqual([c.recipientName, c.chiefMourner], ["故 손 원", ""]);
  // 본인상은 그 사람이 고인
  const d = fixNames(fun("박민수", "박민수"), "총무팀 박민수 부장 본인상");
  assert.equal(d.chiefMourner, "");
});

test("상주 이름을 고인 칸에 넣었으면 상주 칸으로 옮긴다", () => {
  const a = fixNames(fun("김철수", ""), "영업2팀 김철수 과장 부친상");
  assert.deepEqual([a.recipientName, a.chiefMourner, a.nameCheck], ["", "김철수", "mourner"]);
  const b = fixNames(fun("김영수", ""), "故 김영수님 별세");
  assert.deepEqual([b.recipientName, b.chiefMourner, b.nameCheck], ["김영수", "", undefined]);
});

test("맞게 읽은 부고·청첩장은 건드리지 않는다", () => {
  const src = "손준호의 부친 故 손 원님께서 별세 하셨기에 ▶ 손준호 [아들] 드림 ◀";
  const a = fixNames(fun("손원", "손준호"), src);
  assert.deepEqual([a.recipientName, a.chiefMourner, a.nameCheck], ["손원", "손준호", undefined]);
  const w = fixParsed({ type: "wedding", recipientName: "김민수", groomName: "김민수", chiefMourner: "", date: "2026-11-14" }, "", Date.parse("2026-10-26T03:00:00Z"));
  assert.deepEqual([w.recipientName, w.date, w.nameCheck], ["김민수", "2026-11-14", undefined]);
});

function mockResponse() {
  return {
    headers: new Map(), statusCode: 200, body: undefined,
    setHeader(n, v) { this.headers.set(String(n).toLowerCase(), v); },
    status(c) { this.statusCode = c; return this; },
    json(v) { this.body = v; return this; },
    end() { return this; },
  };
}

const FUNERAL_OUT = { type: "funeral", recipientName: "김철수", chiefMourner: "김철수", date: "2025-10-28", time: "08:00" };
async function runParse(body, page, out = FUNERAL_OUT) {
  const oldFetch = globalThis.fetch, oldKey = process.env.ANTHROPIC_API_KEY;
  const sent = [];
  process.env.ANTHROPIC_API_KEY = "test-key";
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://api.anthropic.com/")) {
      sent.push(JSON.parse(init.body).messages[0].content);
      return new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(out) }] }), { status: 200 });
    }
    return page();
  };
  try {
    const res = mockResponse();
    await parseUrl({ method: "POST", body }, res);
    return { res, sent };
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = oldKey;
  }
}

const TEXT = "[부고] 영업2팀 김철수 과장 부친상\n발인 10월 28일 오전 8시\nhttps://bugo.example.test/v/1";

test("글과 링크를 같이 보내면 둘 다 AI 에 넘기고, 결과를 바로잡아 돌려준다", async () => {
  const { res, sent } = await runParse({ url: "https://bugo.example.test/v/1", text: TEXT },
    () => new Response("<html><body><p>빈소 안산장례식장 3호실, 발인 10월 28일 오전 8시</p></body></html>", { status: 200 }));
  assert.equal(res.statusCode, 200);
  assert.match(sent[0], /^오늘은 \d{4}-\d{2}-\d{2} 입니다\./);
  assert.match(sent[0], /\[링크 페이지\][\s\S]*안산장례식장 3호실[\s\S]*\[붙여넣은 글\][\s\S]*과장 부친상/);
  assert.equal(res.body.result.recipientName, "");
  assert.equal(res.body.result.chiefMourner, "김철수");
  assert.notEqual(res.body.result.date.slice(0, 4), "2025");
});

test("링크가 안 열려도 붙여넣은 글로 읽는다. 링크만 보냈으면 예전처럼 실패", async () => {
  const fail = () => new Response("nope", { status: 503 });
  const a = await runParse({ url: "https://bugo.example.test/v/1", text: TEXT }, fail);
  assert.equal(a.res.statusCode, 200);
  assert.doesNotMatch(a.sent[0], /\[링크 페이지\]/);
  assert.match(a.sent[0], /\[붙여넣은 글\]/);
  const b = await runParse({ url: "https://bugo.example.test/v/1" }, fail);
  assert.equal(b.res.statusCode, 500);
  assert.equal(b.sent.length, 0);
});

test("상주 명단: 이름·관계만 남기고 숫자는 버린다, 장례식 아니면 빈 목록", () => {
  const j = fixParsed({ type: "funeral", recipientName: "손원", chiefMourner: "손준호", mourners: [
    { rel: "배우자", name: "유옥자" }, { rel: "아들", name: "손준호 010-1234-5678" }, { rel: "딸", name: "손유진" },
    { rel: "아들", name: "손준호" }, { rel: "제", name: "손" }, null, { rel: "계좌", name: "123-45-6789" },
  ] }, "");
  assert.deepEqual(j.mourners, [{ rel: "배우자", name: "유옥자" }, { rel: "아들", name: "손준호" }, { rel: "딸", name: "손유진" }]);
  assert.deepEqual(fixParsed({ type: "wedding", mourners: [{ rel: "아들", name: "김민수" }] }, "").mourners, []);
  assert.deepEqual(fixParsed({ type: "funeral" }, "").mourners, []);
});

// ── 링크 페이지 읽기·교차 확인(10/26). 사이트 모양만 본뜬 가짜 이름이다. ──

test("미리보기 요약(og:description)과 페이지 안 데이터까지 읽는다", () => {
  const a = pageToText(`<html><head><title>부고 - 홍길동 별세</title>
    <meta property="og:description" content="홍길동 별세 | 백병원장례식장 특실 | 발인 2026.10.28(수) 22:00">
    <meta name="description" content="홍길동 별세 | 백병원장례식장 특실 | 발인 2026.10.28(수) 22:00"></head>
    <body><div>&#9776; 메뉴 &#127808; 화환 보내기</div></body></html>`);
  assert.match(a.text, /^\[페이지 요약\]\n부고 - 홍길동 별세\n홍길동 별세 \| 백병원장례식장 특실 \| 발인 2026\.10\.28\(수\) 22:00\n\n\[본문\]/);
  assert.equal((a.text.match(/백병원장례식장 특실/g) || []).length, 1, "같은 요약은 한 번만");
  assert.match(a.text, /☰ 메뉴/);
  const b = pageToText(`<div id="app"></div><script>window.__D={"deceasedName":"홍길동","hallName":"시흥장례식장",
    "hallRoom":"3호실","burialDatetime":"2026-10-28 07:00","theme":"dark","token":"abc123"}</script>`);
  assert.match(b.text, /\[페이지 데이터\]\ndeceasedName: 홍길동\nhallName: 시흥장례식장\nhallRoom: 3호실\nburialDatetime: 2026-10-28 07:00$/);
  assert.ok(b.hangul >= 8);
  assert.ok(pageToText(`<html><head><title>의전나라</title></head><body><div id="app"></div><script src="/assets/index.js"></script></body></html>`).hangul < 8);
});

test("태그 꼬리표(data-page)에 데이터를 넣는 청첩장도 읽는다(더모드, 10/28)", () => {
  const page = JSON.stringify({ props: { card: { weddingDate: { date: "2026-11-07", hour: 12, minute: 0 },
    location: { roadAddress: "서울 강남구 테헤란로 521", hallName: "그랜드 인터컨티넨탈 서울 파르나스", floorName: "5층 그랜드 볼룸" },
    groom: { maleGivenName: "김태용" }, theme: "rose" } } }).replace(/"/g, "&quot;");
  const a = pageToText(`<html><head><title>소중한 분들을 초대합니다</title>
    <meta property="og:description" content="태용♡지윤의 모바일 청첩장"></head>
    <body><div id="app" data-page="${page}"></div></body></html>`);
  assert.match(a.text, /date: 2026-11-07\nhour: 12\nminute: 0\nroadAddress: 서울 강남구 테헤란로 521\nhallName: 그랜드 인터컨티넨탈 서울 파르나스\nfloorName: 5층 그랜드 볼룸\nmaleGivenName: 김태용$/);
  assert.doesNotMatch(a.text, /theme/);
});

test("결혼식 받는 분 이름에 하트 같은 꾸밈 글자를 남기지 않는다(10/28)", () => {
  const w = (o) => fixParsed({ type: "wedding", date: "", ...o }, "", Date.parse("2026-10-28T03:00:00Z")).recipientName;
  assert.equal(w({ recipientName: "김현수 ♥ 김도연", groomName: "김현수", brideName: "김도연" }), "김현수·김도연");
  assert.equal(w({ recipientName: "김태용, 노지윤", groomName: "김태용", brideName: "노지윤" }), "김태용·노지윤");
  assert.equal(w({ recipientName: "태용♡지윤", groomName: "", brideName: "" }), "태용·지윤");
  assert.equal(w({ recipientName: "김현수", groomName: "♥김현수", brideName: "" }), "김현수");
  assert.equal(fixParsed({ type: "funeral", recipientName: "홍길동", date: "" }, "", Date.parse("2026-10-28T03:00:00Z")).recipientName, "홍길동");
});

test("숨은 입력칸(바른손 M카드)도 읽고 전화번호 칸은 버린다(10/28)", () => {
  const a = pageToText(`<html><head><title>BarunsonMcard 모바일 초대장</title></head><body>
    <input type="hidden" id="Groom_Name" match="신랑명" value="이 준 서">
    <input type="hidden" id="Groom_Phone" value="010-1234-5678">
    <input type="hidden" id="WeddingDate" match="예식일자" value="2025-10-18" />
    <input type="hidden" id="WeddingMin" match="예식분" value="30" />
    <input type="hidden" id="Weddinghall_Name" match="예식장이름" value="바른컨벤션센터">
    <input type="hidden" id="Weddinghall_Address" match="예식장주소" value="서울시 중구 을지로 3가 296-13">
    <input type="text" id="memo" value="보이는 칸">
  </body></html>`);
  assert.match(a.text, /Groom_Name\(신랑명\): 이 준 서\nWeddingDate\(예식일자\): 2025-10-18\nWeddingMin\(예식분\): 30\nWeddinghall_Name\(예식장이름\): 바른컨벤션센터\nWeddinghall_Address\(예식장주소\): 서울시 중구 을지로 3가 296-13/);
  assert.doesNotMatch(a.text, /010-1234|보이는 칸/);
});

test("직접 만든 청첩장: 같은 사이트 스크립트를 골라 한글 문자열만 뽑는다(10/28)", () => {
  const html = `<script src="https://cdn.tailwindcss.com"></script><script type="module" src="/assets/index-KULm.js"></script>
    <script src="/.netlify/scripts/rum"></script><script src="/js/jquery.min.js"></script>`;
  assert.deepEqual(scriptUrls(html, "https://bong.netlify.app/"), ["https://bong.netlify.app/assets/index-KULm.js"]);
  const t = scriptHangul(`const a={g:"김철수",h:'토미스퀘어가든',x:"theme-dark",n:\`화훼 화환은
정중히 사양합니다.\`,u:"\\uc778\\ub3d935\\uae38 46"};`);
  assert.equal(t, "김철수\n토미스퀘어가든\n화훼 화환은 정중히 사양합니다.\n인동35길 46");
});

test("안쪽 창(iframe) 주소를 고르고 지도·동영상 창은 뺀다(10/28)", () => {
  const html = `<iframe src="https://www.youtube.com/embed/x"></iframe><iframe src="about:blank"></iframe>
    <iframe id="phone_frame" src="/i/home.php?uid=sample201"></iframe><iframe src="https://map.kakao.com/x"></iframe>`;
  assert.deepEqual(frameUrls(html, "https://bojagicard.com/mcard/popup.php?ecard=sample201"), ["https://bojagicard.com/i/home.php?uid=sample201"]);
});

test("발인 줄을 규칙으로 읽는다(부고장마다 다른 모양)", () => {
  const t = "2026-10-26";
  const one = (s) => ruleOuts(s, t)[0] || null;
  assert.deepEqual(one("발인 2026.10.26(월) 22:00"), { date: "2026-10-26", time: "22:00" });
  assert.deepEqual(one("빈소: 낙원장례식장 5호실 | 발인: 2026.09.26 07:00"), { date: "2026-09-26", time: "07:00" });
  assert.deepEqual(one("입관일 2026년 10월 27일(화) 10시 30분 발인일 2026년 10월 28일(수) 09시 00분 발인까지 2일 남았습니다"), { date: "2026-10-28", time: "09:00" });
  assert.deepEqual(one("발인 10월 28일 오전 7시"), { date: "2026-10-28", time: "07:00" });
  assert.deepEqual(one("■ 발인 : 2025년 02월 26일(수) 05시 20분"), { date: "2025-02-26", time: "05:20" });
  assert.deepEqual(one("발인 12월 3일 저녁 7시 30분"), { date: "2026-12-03", time: "19:30" });
  assert.deepEqual(one("△발인 : 2023년 10월 18일(수)"), { date: "2023-10-18", time: "" });
  assert.equal(one("발인 3일 (032)890-3180"), null);
  assert.equal(one("발인까지 2일 남았습니다"), null);
});

test("故 뒤 이름을 읽는다", () => {
  assert.equal(ruleDeceased("故 손 원님께서 별세"), "손 원");
  assert.equal(ruleDeceased("故 임미자님 부고"), "임미자");
  assert.equal(ruleDeceased("故김영수 권사 소천"), "김영수");
  assert.equal(ruleDeceased("故 남궁민수님의 명복을"), "남궁민수");
  assert.equal(ruleDeceased("영업2팀 김철수 과장 부친상"), "");
});

const HOMES = [
  { n: "시흥장례식장", a: "경기도 시흥시 비둘기공원7길 50", t: "031-000-0000" },
  { n: "시민장례식장", a: "경기도 안산시 단원구 원포공원1로 31", t: "031-000-0001" },
  { n: "시민장례식장", a: "전북특별자치도 전주시 완산구 용머리로 100", t: "063-000-0000" },
  { n: "서울아산병원 장례식장", a: "서울특별시 송파구 올림픽로43길 88", t: "02-0000-0000" },
];

test("장례식장 목록과 맞춰 본다: 같은 이름이 여럿이면 주소의 시·군·구로 고른다", () => {
  assert.equal(matchHome("서울아산병원장례식장", "", HOMES).t, "02-0000-0000");
  assert.equal(matchHome("시민장례식장", "", HOMES), null);
  assert.equal(matchHome("시민장례식장", "전북 전주시 완산구 용머리로", HOMES).t, "063-000-0000");
  assert.equal(matchHome("아산", "", HOMES), null, "너무 짧은 이름은 맞추지 않는다");
  assert.ok(sameArea("서울특별시 송파구 올림픽로43길 88", "서울 송파구 풍납동"));
  assert.ok(!sameArea("경기도 시흥시 비둘기공원7길", "서울특별시 강남구 테헤란로"));
});

const T = "2026-10-26";
const fj = (o) => ({ type: "funeral", recipientName: "", chiefMourner: "", date: "", time: "", venueName: "", venueAddress: "", ...o });

test("교차 확인: 글에 적힌 발인을 따르고, 두 곳이 다르면 확인을 부탁한다", () => {
  const a = crossCheck(fj({ date: "2026-10-27", time: "10:30" }), "입관 2026.10.27 10:30 발인 2026.10.28 09:00", T, []);
  assert.deepEqual([a.date, a.time, a.check], ["2026-10-28", "09:00", []]);
  const b = crossCheck(fj({ date: "2026-10-28", time: "07:00" }),
    "[링크 페이지]\n발인 2026.10.28(수) 09:00\n\n[붙여넣은 글]\n발인 10월 28일 오전 7시", T, []);
  assert.deepEqual([b.date, b.time, b.check], ["2026-10-28", "09:00", ["발인"]]);
  const c = crossCheck(fj({ date: "2026-10-28", time: "09:00" }), "[페이지 요약]\n발인 2026.10.28 09:00\n\n[본문]\n발인일 2026년 10월 28일 09시 00분", T, []);
  assert.deepEqual(c.check, [], "같은 발인이 여러 번 적힌 건 문제 아님");
});

test("교차 확인: 고인 이름을 채우거나 다르면 확인, 장례식장 주소를 채우거나 지역이 다르면 확인", () => {
  const a = crossCheck(fj({ chiefMourner: "김철수" }), "故 김영수님 별세. 김철수 과장 부친상", T, []);
  assert.deepEqual([a.recipientName, a.check], ["김영수", []]);
  const b = crossCheck(fj({ recipientName: "김영자" }), "故 김영수님 별세", T, []);
  assert.deepEqual(b.check, ["고인"]);
  const c = crossCheck(fj({ venueName: "시흥장례식장" }), "", T, HOMES);
  assert.deepEqual([c.venueAddress, c.check], ["경기도 시흥시 비둘기공원7길 50", []]);
  const d = crossCheck(fj({ venueName: "시흥 장례식장", venueAddress: "서울특별시 강남구 테헤란로 1" }), "", T, HOMES);
  assert.deepEqual(d.check, ["장소"]);
  const w = crossCheck({ type: "wedding", date: "2026-11-14" }, "발인 2026.10.28", T, HOMES);
  assert.equal(w.date, "2026-11-14", "결혼식은 건드리지 않는다");
});

test("빈 화면만 오는 링크: 글이 없으면 캡처·문자 안내, 글이 있으면 글로 읽는다", async () => {
  const spa = () => new Response(`<html><head><title>의전나라</title></head><body><div id="app"></div></body></html>`, { status: 200 });
  const a = await runParse({ url: "https://fd.example.test/share/1" }, spa);
  assert.equal(a.res.statusCode, 422);
  assert.equal(a.res.body.code, "thin");
  assert.match(a.res.body.error, /캡처/);
  assert.equal(a.sent.length, 0);
  const b = await runParse({ url: "https://fd.example.test/share/1", text: TEXT }, spa);
  assert.equal(b.res.statusCode, 200);
  assert.doesNotMatch(b.sent[0], /의전나라/);
});

test("서버가 장례식장 목록을 읽어 주소를 채운다", async () => {
  const out = { type: "funeral", recipientName: "홍길동", chiefMourner: "홍철수", venueName: "21C한일병원장례식장", venueAddress: "", date: "", time: "" };
  const page = () => new Response("<html><body>故 홍길동님 부고. 빈소 21C한일병원장례식장 2호실. 상주 홍철수</body></html>", { status: 200 });
  const { res } = await runParse({ url: "https://bugo.example.test/v/2" }, page, out);
  assert.equal(res.statusCode, 200);
  assert.match(res.body.result.venueAddress, /^경상남도 거제시/);
});

test("장소 이름 검색(카카오): 꽃 가는 곳을 위로, 키 없으면 빈 목록(10/31)", async () => {
  const oldFetch = globalThis.fetch, oldKey = process.env.KAKAO_REST_KEY;
  try {
    delete process.env.KAKAO_REST_KEY;
    let res = mockResponse();
    await parseUrl({ method: "POST", body: { action: "place", q: "아펠가모" } }, res);
    assert.deepEqual(res.body, { ok: true, items: [], skip: true, why: "nokey" });

    process.env.KAKAO_REST_KEY = "test";
    let auth = "";
    globalThis.fetch = async (url, init) => {
      auth = init.headers.Authorization;
      assert.match(String(url), /^https:\/\/dapi\.kakao\.com\/v2\/local\/search\/keyword\.json\?size=10&query=%EC%95%84/);
      return new Response(JSON.stringify({ documents: [
        { place_name: "아펠가모 카페", road_address_name: "", address_name: "서울 중구 x동 1", category_name: "음식점 > 카페" },
        { place_name: "아펠가모 광화문점", road_address_name: "서울 종로구 새문안로 76", address_name: "서울 종로구 신문로1가 58-1", category_name: "가정,생활 > 결혼 > 예식장" },
      ] }), { status: 200 });
    };
    res = mockResponse();
    await parseUrl({ method: "POST", body: { action: "place", q: "아펠가모" } }, res);
    assert.equal(auth, "KakaoAK test");
    assert.deepEqual(res.body.items[0], { n: "아펠가모 광화문점", road: "서울 종로구 새문안로 76", jibun: "서울 종로구 신문로1가 58-1", cat: "예식장" });
    assert.equal(res.body.items[1].road, "서울 중구 x동 1", "도로명이 없으면 지번 주소");
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.KAKAO_REST_KEY; else process.env.KAKAO_REST_KEY = oldKey;
  }
});

// 11/20 효담부고 — 주소를 열면 빈 껍데기만 오는 부고장은 그 사이트의 공개 데이터 주소를 읽는다.
test("효담부고: 데이터 주소 찾기", async () => {
  const { dataUrlFor } = await import("../lib/parse-fix.mjs");
  assert.deepEqual(dataUrlFor("https://aplus.gaonprime.com/bugo/6afe790ed36b0b0692ccfe3b"), { kind: "gaon", url: "https://api.bugo.gaonprime.com/public/bugo/6afe790ed36b0b0692ccfe3b" });
  assert.equal(dataUrlFor("https://aplus.gaonprime.com/bugo/6afe790ed36b0b0692ccfe3b/").kind, "gaon");
  // 다른 사이트·다른 길·이름만 비슷한 곳은 건드리지 않는다
  assert.equal(dataUrlFor("https://aplus.gaonprime.com/shop/1"), null);
  assert.equal(dataUrlFor("https://evilgaonprime.com/bugo/6afe790ed36b0b0692ccfe3b"), null);
  assert.equal(dataUrlFor("https://gaonprime.com.evil.kr/bugo/6afe790ed36b0b0692ccfe3b"), null);
  assert.equal(dataUrlFor("https://floweranbu.co.kr/c/abc"), null);
  assert.equal(dataUrlFor("주소 아님"), null);
});

test("효담부고: 데이터를 글로 — 발인은 한국 시간, 전화번호·계좌는 뺀다", async () => {
  const { gaonBugoText } = await import("../lib/parse-fix.mjs");
  const t = gaonBugoText({
    user: { info: { phoneNumber: "01000001111" } },
    fevent: {
      roomInfoEmbed: { name: "7호실" },
      deceasedInfo: {
        name: "홍길동 집사", age: 89, cemetery: "시흥 추모공원",
        enterance: { date: "2026-11-19T23:30:00.000Z", timeDefined: true },
        coffinIn: { date: "2026-11-21T04:00:00.000Z", timeDefined: true },
        coffinOut: { date: "2026-11-21T20:30:00.000Z", timeDefined: true },
      },
      funeralHomeInfo: { name: "시흥장례식장", address: "경기 시흥시 은행로 1", phoneNumber: "031-000-0000" },
      memberOrderList: [{ fullName: "김영희", relationType: "배우자", phoneNumber: "01022223333" }, { fullName: "홍철수", relationType: "아 들" }],
      cashAccounts: [{ account: "123-456" }],
    },
  });
  assert.match(t, /故 홍길동 집사 \(향년 89세\)/);
  assert.match(t, /장례식장: 시흥장례식장 7호실/);
  assert.match(t, /장례식장 주소: 경기 시흥시 은행로 1/);
  assert.match(t, /발인: 2026년 11월 22일 05시 30분/);   // UTC 21일 20:30 = 한국 22일 05:30
  assert.match(t, /입관: 2026년 11월 21일 13시 00분/);
  assert.match(t, /상주: 배우자 김영희, 아들 홍철수/);
  assert.doesNotMatch(t, /0100|0102|031-000|123-456/);
  assert.equal(gaonBugoText({}), "");
  assert.equal(gaonBugoText(null), "");
});

// ── 11/30 글자로 못 읽을 때: ② 페이지 원본 ③ 페이지 그림, 그리고 읽을 때마다 텔레그램 알림 ──
import { rawHangul, imageUrls } from "../lib/parse-fix.mjs";

test("원본 조각: 압축된 한글(\\u·%)과 태그 속 글자를 꺼내고 전화번호는 지운다", () => {
  const html = `<div id=app></div><script>window.__D={"a":"\\uc2e0\\ub791 \\uae40\\ubbfc\\uc218"}</script>
<img alt="더컨벤션 잠실 그랜드볼룸" src="/x.jpg"><a href="/m?q=%EC%8B%A0%EB%B6%80%20%EC%9D%B4%EC%A7%80%EC%9D%80">.</a>
<p data-t="연락처 010-1234-5678"></p><style>.가나다{}</style>`;
  const r = rawHangul(html);
  for (const s of ["신랑 김민수", "더컨벤션 잠실 그랜드볼룸", "신부 이지은"]) assert.ok(r.text.includes(s), s);
  assert.ok(!r.text.includes("010-1234-5678"));
  assert.ok(!r.text.includes("가나다"));
  assert.ok(r.hangul >= 8);
});

test("그림 주소: 대표 그림·본문 그림을 앞에서부터, 아이콘·로고·svg 는 뺀다", () => {
  const html = `<meta property="og:image" content="https://cdn.x.com/card/main.jpg">
<img src="/img/logo.png"><img data-src="/img/page2.jpg"><img src="/icons/share.png"><img src="/a.svg">
<div style="background-image:url('/bg/page3.webp')"></div>`;
  assert.deepEqual(imageUrls(html, "https://card.x.com/abc"),
    ["https://cdn.x.com/card/main.jpg", "https://card.x.com/img/page2.jpg", "https://card.x.com/bg/page3.webp"]);
});

const WEDDING_OUT = { type: "wedding", recipientName: "김민수·이지은", groomName: "김민수", brideName: "이지은", date: "2026-12-05", time: "12:00", venueName: "더컨벤션 잠실" };
async function runRoute(body, route, out = WEDDING_OUT) {
  const old = { fetch: globalThis.fetch, key: process.env.ANTHROPIC_API_KEY, tg: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID };
  const ai = [], tg = [];
  process.env.ANTHROPIC_API_KEY = "test-key"; process.env.TELEGRAM_BOT_TOKEN = "t"; process.env.TELEGRAM_CHAT_ID = "c";
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("https://api.anthropic.com/")) {
      ai.push(JSON.parse(init.body).messages[0].content);
      return new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(out) }] }), { status: 200 });
    }
    if (u.startsWith("https://api.telegram.org/")) { tg.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); }
    return route(u);
  };
  try {
    const res = mockResponse();
    await parseUrl({ method: "POST", body }, res);
    return { res, ai, tg };
  } finally {
    globalThis.fetch = old.fetch;
    for (const [k, v] of [["ANTHROPIC_API_KEY", old.key], ["TELEGRAM_BOT_TOKEN", old.tg], ["TELEGRAM_CHAT_ID", old.chat]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const htmlRes = (s) => new Response(s, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });

test("화면 글자가 없으면 페이지 원본의 압축된 글자로 읽고, 성공은 소리 없이 알린다", async () => {
  const page = `<html><body><div id="root"></div><script>self.D="\\uc2e0\\ub791 \\uae40\\ubbfc\\uc218 \\uc2e0\\ubd80 \\uc774\\uc9c0\\uc740 \\ub354\\ucee8\\ubca4\\uc158 \\uc7a0\\uc2e4"</script></body></html>`;
  const { res, ai, tg } = await runRoute({ url: "https://raw.example.com/c/1" }, () => htmlRes(page));
  assert.equal(res.statusCode, 200);
  assert.match(String(ai[0]), /\[페이지 원본에서 찾은 글자\][\s\S]*신랑 김민수/);
  assert.equal(tg.length, 1);
  assert.match(tg[0].text, /✅ 자동읽기 됨 \(raw\.example\.com\) · 페이지 원본으로/);
  assert.match(tg[0].text, /청첩장 · 김민수·이지은 · 12\/5 12:00 · 더컨벤션 잠실/);
  assert.equal(tg[0].disable_notification, true);
});

test("글자도 원본 조각도 없으면 페이지 그림을 받아 사진 읽기로 넘긴다", async () => {
  const page = `<html><head><meta property="og:image" content="https://img.example.com/card.jpg"></head><body><div id="root"></div></body></html>`;
  const jpg = new Uint8Array(20000).fill(7);
  const { res, ai, tg } = await runRoute({ url: "https://pic.example.com/c/2" }, (u) =>
    u === "https://img.example.com/card.jpg" ? new Response(jpg, { status: 200, headers: { "content-type": "image/jpeg" } }) : htmlRes(page));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.result.venueName, "더컨벤션 잠실");
  assert.equal(ai.length, 1);
  assert.equal(ai[0][0].type, "image");
  assert.equal(ai[0][0].source.media_type, "image/jpeg");
  assert.match(tg[0].text, /✅ 자동읽기 됨 \(pic\.example\.com\) · 그림 1장으로/);
});

test("셋 다 안 되면 캡처 안내, 어디까지 해 봤는지 붙여 소리 나게 알린다", async () => {
  const { res, ai, tg } = await runRoute({ url: "https://empty.example.com/c/3" }, () => htmlRes(`<html><body><div id="root"></div></body></html>`));
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.code, "thin");
  assert.equal(ai.length, 0);
  assert.match(tg[0].text, /❌ 자동읽기 못 함 \(empty\.example\.com\) · 글자 0자 · 원본 0자 · 그림 0장/);
  assert.match(tg[0].text, /화면에 읽을 글자·그림이 없음/);
  assert.equal(tg[0].disable_notification, false);
});

test("칸이 비면 일부만으로 소리 나게, 주간 점검(check)은 성공을 알리지 않는다", async () => {
  const body = `<html><body><p>${"김민수 이지은 결혼합니다 ".repeat(20)}</p></body></html>`;
  const part = await runRoute({ url: "https://part.example.com/c/4" }, () => htmlRes(body), { ...WEDDING_OUT, venueName: "" });
  assert.match(part.tg[0].text, /⚠️ 자동읽기 일부만 \(part\.example\.com\) · 글자로/);
  assert.match(part.tg[0].text, /빈 칸: 예식장/);
  assert.equal(part.tg[0].disable_notification, false);
  const chk = await runRoute({ url: "https://chk.example.com/c/5", check: true }, () => htmlRes(body));
  assert.equal(chk.res.statusCode, 200);
  assert.equal(chk.tg.length, 0);
});

test("붙여넣은 글과 캡처 사진도 매번 알린다", async () => {
  const t = await runRoute({ text: "12월 5일 12시 더컨벤션 잠실 김민수 이지은 결혼합니다" }, () => htmlRes(""));
  assert.match(t.tg[0].text, /✅ 자동읽기 됨 \(붙여넣은 글\) · 붙여넣은 글로/);
  const png = "data:image/png;base64," + Buffer.from("x".repeat(100)).toString("base64");
  const p = await runRoute({ image: png }, () => htmlRes(""));
  assert.match(p.tg[0].text, /✅ 자동읽기 됨 \(캡처 사진\) · 사진으로/);
});

test("사진 링크는 확장자 없이도 실제 그림으로 한 번만 읽는다", async () => {
  for (const [type, sig] of [["jpeg","ffd8ff"],["png","89504e470d0a1a0a"],["webp","524946460000000057454250"]]) {
    let count = 0;
    const { res, ai, tg } = await runRoute({ url:"https://pic.example.com/view?id=1" }, () => {
      count++;
      return new Response(Buffer.from(sig,"hex"),{headers:{"Content-Type":"image/"+type}});
    });
    assert.equal(count,1);
    assert.equal(res.body.result.type,"wedding");
    assert.equal(ai[0][0].source.media_type,"image/"+type);
    assert.equal(tg.length,0);
  }
});
test("잘못된 사진과 큰 파일은 그림 읽기에 보내지 않는다", async () => {
  for (const bytes of [Buffer.from("not a photo"),Buffer.alloc(3000001)]) {
    const { res, ai } = await runRoute({url:"https://pic.example.com/file.jpg"},()=>new Response(bytes,{headers:{"Content-Type":"image/jpeg"}}));
    assert.equal(res.statusCode,422);
    assert.equal(ai.length,0);
  }
});
