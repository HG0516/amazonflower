// 부고장·청첩장 꽃 그림 — 받는 화면(card.html)과 만들기 화면(card-make.html)이 같은 그림을 쓴다.
// 여기만 고치면 고를 때 본 모양과 보낸 모양이 늘 같다. window.cardArt("gukhwa") → <svg> 문자열.
(function (root) {
  function n(v) { return Math.round(v * 10) / 10; }
  // 아래(0,0)에서 위로 뻗은 꽃잎. pt=1 이면 끝이 뾰족하다
  function petal(len, w, pt) {
    return "M0 0C" + n(-w) + " " + n(-len * .3) + " " + n(-w * (pt ? .8 : 1.05)) + " " + n(-len * (pt ? .72 : 1)) + " 0 " + n(-len)
      + "C" + n(w * (pt ? .8 : 1.05)) + " " + n(-len * (pt ? .72 : 1)) + " " + n(w) + " " + n(-len * .3) + " 0 0Z";
  }
  function put(d, x, y, rot, fill, line) {
    return '<path d="' + d + '" transform="translate(' + n(x) + " " + n(y) + ") rotate(" + n(rot) + ')" fill="' + fill + '"' + (line ? ' stroke="' + line + '" stroke-width=".8"' : "") + "/>";
  }
  function ring(x, y, count, len, w, off, fill, line, pt) {
    var s = "", i; for (i = 0; i < count; i++) s += put(petal(len, w, pt), x, y, off + i * 360 / count, fill, line); return s;
  }
  function dot(x, y, r, fill) { return '<circle cx="' + n(x) + '" cy="' + n(y) + '" r="' + r + '" fill="' + fill + '"/>'; }
  function stem(d, color, w) { return '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="' + (w || 1.6) + '" stroke-linecap="round"/>'; }
  function svg(w, h, body) { return '<svg class="art" viewBox="0 0 ' + w + " " + h + '" aria-hidden="true" focusable="false">' + body + "</svg>"; }

  // 겹꽃 한 송이(청첩장)
  function bloom(x, y, r, c) {
    return ring(x, y, 7, r, r * .42, 0, c[0], c[3]) + ring(x, y, 6, r * .72, r * .34, 25, c[1], c[3]) + ring(x, y, 5, r * .44, r * .22, 8, c[2], c[3]) + dot(x, y, n(r * .11), c[4]);
  }
  // 잎이 양쪽으로 달린 가지. dir=1 오른쪽, -1 왼쪽
  function sprig(x, y, dir, count, len, fill, line) {
    var s = stem("M" + x + " " + y + "q" + n(dir * count * 7) + " -3 " + n(dir * count * 13) + " -16", line, 1.2), i, t, px, py;
    for (i = 1; i <= count; i++) {
      t = i / count; px = x + dir * (2 * t * (1 - t) * count * 7 + t * t * count * 13); py = y - (2 * t * (1 - t) * 3 + t * t * 16);
      var k = len * (1.05 - t * .35);
      if (i < count) s += put(petal(k, k * .26, 1), px, py, dir * 28, fill) + put(petal(k, k * .26, 1), px, py, dir * 128, fill);
      else s += put(petal(k, k * .26, 1), px, py, dir * 70, fill);
    }
    return s;
  }
  function spray(c, leaf, line) {
    return svg(260, 104, sprig(112, 62, -1, 6, 24, leaf, line) + sprig(148, 62, 1, 6, 24, leaf, line)
      + bloom(96, 62, 21, c) + bloom(164, 62, 21, c) + bloom(130, 54, 32, c));
  }

  var ART = {
    // 흰 국화 한 송이
    gukhwa: function () {
      var L = "#cfc6ae";
      return svg(100, 112, stem("M50 50C51 74 49 92 50 110", "#87906f", 2) + put(petal(24, 7, 1), 50, 98, 62, "#9aa383") + put(petal(20, 6, 1), 50, 90, -60, "#a9b194")
        + ring(50, 44, 20, 41, 5, 0, "#fffefa", L) + ring(50, 44, 17, 32, 4.6, 9, "#fffdf6", L) + ring(50, 44, 13, 23, 4.2, 4, "#fdf9ea", L) + ring(50, 44, 9, 14, 3.4, 12, "#f7efd2", L) + dot(50, 44, 3, "#e8dba9"));
    },
    // 활짝 핀 백합과 봉오리
    lily: function () {
      var L = "#b9c6ae", s = stem("M52 48C54 74 52 94 51 112", "#7d9474", 2) + stem("M53 80C64 72 72 62 76 48", "#7d9474", 1.6), i, a;
      s += put(petal(34, 6, 1), 52, 104, -46, "#93a888") + put(petal(30, 5.5, 1), 52, 98, 58, "#a4b69a") + put(petal(28, 6.5, 1), 76, 52, 14, "#fbfcf7", L);
      s += ring(46, 44, 3, 39, 10, 60, "#f4f7ef", L, 1) + ring(46, 44, 3, 41, 12.5, 0, "#ffffff", L, 1);
      for (i = 0; i < 6; i++) { a = (i * 60 + 28) * Math.PI / 180; s += stem("M46 44L" + n(46 + Math.sin(a) * 15) + " " + n(44 - Math.cos(a) * 15), "#c3cfb4", 1) + dot(46 + Math.sin(a) * 16, 44 - Math.cos(a) * 16, 1.7, "#c89a55"); }
      return svg(100, 114, s);
    },
    // 천주교 — 십자가 아래 백합 가지
    cath: function () {
      var c = "#5d6b7a";
      return svg(120, 92, '<path d="M58 6h4v14h12v4H62v34h-4V24H46v-4h12z" fill="' + c + '"/>'
        + sprig(55, 74, -1, 5, 17, "#a4b69a", "#8a9c80") + sprig(65, 74, 1, 5, 17, "#a4b69a", "#8a9c80") + ring(60, 73, 6, 12, 4, 0, "#fff", "#b9c6ae", 1) + dot(60, 73, 1.8, "#c89a55"));
    },
    // 연꽃
    lotus: function () {
      var L = "#c79e95", s = "";
      [[-78, 38, "#efdcd6"], [78, 38, "#efdcd6"], [-56, 45, "#ebd2cb"], [56, 45, "#ebd2cb"], [-34, 50, "#e6c6be"], [34, 50, "#e6c6be"], [-15, 53, "#e0bab1"], [15, 53, "#e0bab1"], [0, 55, "#dbafa5"]]
        .forEach(function (p) { s += put(petal(p[1], 11, 1), 60, 60, p[0], p[2], L); });
      return svg(120, 74, s + stem("M34 67Q60 73 86 67", "#a9a68c", 1.4));
    },
    // 청첩장 — 대표 사진이 없을 때 빈 상자 대신
    flower: function () { return spray(["#f3d3cd", "#ecbfb8", "#e3a79f", "#d99c94", "#c98f88"], "#b7c0a4", "#98a385"); },
    pastel: function () { return spray(["#e9def8", "#f6d7e6", "#efbfd5", "#cdb4dc", "#f3cf96"], "#c5d3ea", "#a9b9d8"); },
    water: function () { return spray(["#fbdcd6", "#f8c8c6", "#f1abb0", "#eeb5b2", "#f0c27e"], "#cfdcc2", "#b2c4a2"); },
    garden: function () {
      var c = ["#ffffff", "#fdfdf8", "#f6f5e4", "#cfd8c4", "#d9c98a"];
      return svg(260, 96, sprig(122, 60, -1, 8, 27, "#a9bf9d", "#7f9a73") + sprig(138, 60, 1, 8, 27, "#a9bf9d", "#7f9a73") + bloom(113, 58, 16, c) + bloom(147, 58, 16, c) + bloom(130, 52, 22, c));
    },
    classic: function () {
      return svg(200, 44, sprig(94, 34, -1, 6, 17, "rgba(255,255,255,.85)", "rgba(255,255,255,.85)") + sprig(106, 34, 1, 6, 17, "rgba(255,255,255,.85)", "rgba(255,255,255,.85)") + dot(100, 33, 2.4, "#fff"));
    }
  };
  function cardArt(k) { return ART[k] ? ART[k]() : ""; }
  if (typeof module !== "undefined" && module.exports) module.exports = cardArt;
  root.cardArt = cardArt;
  // 인사말을 비웠을 때 — 유족이 알리는 말이라 '명복을 빕니다'는 쓰지 않는다(기독교·천주교에는 맞지도 않는다)
  var FUN_MSG = {
    "": "생전에 베풀어 주신 은혜에 감사드리며\n삼가 부고를 전해 드립니다.",
    "기독교": "하나님의 부르심을 받아\n주님 품에 안기셨습니다.\n유가족을 위해 기도해 주시면 감사하겠습니다.",
    "천주교": "하느님의 품 안에서 선종하셨습니다.\n영원한 안식을 위해\n기도해 주시면 감사하겠습니다.",
    "불교": "세상 인연을 다하고 떠나셨습니다.\n극락왕생을 함께 빌어 주시면\n감사하겠습니다."
  };
  root.cardFunMsg = function (rel) { return FUN_MSG[rel || ""] || FUN_MSG[""]; };
})(typeof window !== "undefined" ? window : globalThis);
