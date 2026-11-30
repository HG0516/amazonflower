// 배송 사진 리본 글자 대조(11/30, api/order-photo.js checkRibbon). AI 는 가짜로 바꿔 끼운다.
import test from "node:test";
import assert from "node:assert/strict";
import { checkRibbon, ribbonWarnText } from "../api/order-photo.js";

const buf = Buffer.from("jpeg");
const load = (row) => async () => row;
const ask = (json, seen = []) => async (req) => { seen.push(req); return { ok: true, text: JSON.stringify(json) }; };

test("리본 없는 주문은 AI 를 부르지 않는다", async () => {
  const seen = [];
  assert.equal(await checkRibbon(buf, "", "", "AF1", { load: load(null), ask: ask({}, seen) }), null);
  assert.equal(seen.length, 0);
});

test("주문서 리본을 AI 에게 주고, 다르면 mismatch 와 다른 곳을 돌려준다", async () => {
  const seen = [];
  const r = await checkRibbon(buf, "", "", "AF2", {
    load: load({ who: "주식회사 꽃안부 대표 김철수", words: "삼가 고인의 명복을 빕니다", whole: "" }),
    ask: ask({ seen: true, read: "주식회사 꽃안부 대표 김철구 / 삼가 고인의 명복을 빕니다", mismatch: true, diff: "김철수 → 김철구" }, seen),
  });
  assert.equal(r.mismatch, true);
  assert.equal(r.diff, "김철수 → 김철구");
  assert.match(seen[0].content[1].text, /보내는 분: 주식회사 꽃안부 대표 김철수\n문구: 삼가 고인의 명복을 빕니다/);
  assert.equal(seen[0].content[0].type, "image");
  const t = ribbonWarnText("AF2", r);
  assert.match(t, /^🎗 리본 글자 확인 필요 — 주문 AF2/);
  assert.match(t, /다른 곳: 김철수 → 김철구/);
});

test("리본이 안 보이거나 AI 가 실패하면 조용히 넘어간다", async () => {
  const row = load({ who: "", words: "", whole: "축 결혼 / 홍길동" });
  assert.equal(await checkRibbon(buf, "", "", "AF3", { load: row, ask: ask({ seen: false }) }), null);
  assert.equal(await checkRibbon(buf, "", "", "AF3", { load: row, ask: async () => ({ ok: false }) }), null);
  const same = await checkRibbon(buf, "", "", "AF3", { load: row, ask: ask({ seen: true, read: "祝 結婚 홍길동", mismatch: false, diff: "" }) });
  assert.equal(same.mismatch, false);
});
