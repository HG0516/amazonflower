// app-band.js — 폰 첫 화면·목록 맨 위의 '꽃안부 앱' 띠(12/30). 예전 '홈 화면에 추가' 안내(pwa-install.js)를 대신한다.
// 아이폰 사파리는 애플 띠(apple-itunes-app)가 나오므로 여기서 안 띄운다. 카톡·네이버·크롬 안에서는 그게 안 나와서 이 띠를 쓴다.
// 태블릿·PC, 앱에서 온 손님, 주문 중·결제 결과 화면에는 없다. 닫으면 30일 쉰다. 스토어 주소와 기기 판정은 footer.js 의 AF_APP.
(function () {
  'use strict';
  // 크롬이 스스로 띄우는 '홈 화면에 추가' 막대는 막는다(앱 띠와 겹침)
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); });

  var app = window.AF_APP, ua = navigator.userAgent || '';
  if (!app || !app.os || app.fromApp) return;
  if (window.AF_NO_BAND) return;   // 결제 결과, 상품을 골라 바로 주문하러 온 주소(머리 스크립트가 적어 둔다)
  if (navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches)) return;
  var safari = app.os === 'ios' && /Version\/[\d.]+.*Safari\//.test(ua)
    && !/CriOS|FxiOS|EdgiOS|KAKAOTALK|NAVER|Instagram|FBAN|FBAV|Line\/|DaumApps/i.test(ua);
  if (safari) return;

  var KEY = 'af_app_band', REST = 30 * 24 * 3600 * 1000;
  try { if (Date.now() - Number(localStorage.getItem(KEY) || 0) < REST) return; } catch (e) {}

  function render() {
    if (document.querySelector('.af-app')) return;
    var st = document.createElement('style');
    st.textContent = '.af-app{background:var(--paper,#fff);border-bottom:1px solid var(--line,#dcd9cf);font-family:var(--font-body,sans-serif);}'
      + 'body.ordering .af-app,body.af-done .af-app{display:none;}'
      + '.af-app>div{display:flex;align-items:center;gap:10px;max-width:680px;margin:0 auto;padding:10px 6px 10px 16px;text-align:left;}'
      + '.af-app img{flex:none;width:42px;height:42px;border-radius:10px;}'
      + '.af-app p{flex:1;min-width:0;margin:0;font-size:14px;line-height:1.4;color:var(--ink-soft,#5a564d);white-space:nowrap;}'
      + '.af-app b{display:block;font-size:15px;color:var(--ink,#1f1d18);}'
      + '.af-app a{flex:none;display:flex;align-items:center;min-height:44px;padding:0 14px;border-radius:6px;background:var(--accent,#1f4733);color:#fff;font-size:15px;font-weight:700;text-decoration:none;white-space:nowrap;}'
      + '.af-app button{flex:none;width:40px;height:44px;padding:0;border:0;background:none;color:var(--ink-faint,#6b6358);font-size:22px;line-height:1;cursor:pointer;}';
    document.head.appendChild(st);
    var el = document.createElement('aside');
    el.className = 'af-app';
    el.setAttribute('aria-label', '꽃안부 앱');
    el.innerHTML = '<div><img src="/icons/icon-192.png" alt=""><p><b>꽃안부 앱</b>기념일을 미리 알려요</p>'
      + '<a href="' + app.url('band') + '" target="_blank" rel="noopener">앱 받기</a>'
      + '<button type="button" aria-label="닫기">&times;</button></div>';
    el.querySelector('button').onclick = function () {
      try { localStorage.setItem(KEY, String(Date.now())); } catch (e) {}
      el.remove();
    };
    document.body.insertBefore(el, document.body.firstChild);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
  else render();
})();
