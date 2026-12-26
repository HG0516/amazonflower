import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { labelOrders, orderMemberLine, providerOf } from "../lib/order-membership.mjs";
import { fetchSiteNumbers, formatDailyNumbers } from "../lib/daily-numbers.mjs";

const supabaseUrl = "https://example.test";
const env = { SUPABASE_URL:supabaseUrl, SUPABASE_SERVICE_ROLE_KEY:"test" };
const account = {id:"customer", created_at:"2026-01-01T00:00:00Z", app_metadata:{provider:"email"}, user_metadata:{provider:"naver"}};
const response = data => Response.json(data);

test("주문 알림은 인증된 주문 회원 번호만 사용하고 가입 방법이 없으면 추정하지 않는다", async () => {
  const lookup = async url => {
    assert.equal(url, supabaseUrl + "/auth/v1/admin/users/customer");
    return response(account);
  };
  assert.equal(await orderMemberLine({user_id:"customer"},env,lookup), "회원 주문 · 네이버 가입");
  assert.equal(await orderMemberLine({user_id:null,provider:"apple"},env,lookup), "비회원 주문");
  assert.equal(await orderMemberLine({},env,lookup), "회원 여부 확인 불가");
  assert.equal(await orderMemberLine({user_id:"customer"},env,async()=>{throw Error()}), "회원 주문 · 가입 방법 확인 불가");
  for (const [provider, label] of Object.entries({email:"이메일",apple:"애플",google:"구글",kakao:"카카오",unknown:"기타"}))
    assert.equal(providerOf({app_metadata:{provider}}),label);
});

test("선물 주문은 결제 원본으로 구분하고 탈퇴·수기 주문을 비회원으로 잘못 세지 않는다",async()=>{
  const orders=["gift","guest","old","deleted","bank"].map(order_id=>({order_id}));
  orders[4].user_id="customer";
  const fetchImpl = async url => {
    if(url.includes("/auth/"))return response(url.endsWith("/customer") ? account : {});
    assert.match(url,/order_data->user_id=not.is.null/);
    return response([{order_id:"gift",uid:"customer"},{order_id:"guest",uid:null},{order_id:"deleted",uid:"gone"}]);
  };
  await labelOrders(orders,{supabaseUrl,fetchImpl});
  assert.deepEqual(orders.map(o=>o.membership.text),["회원 주문 · 네이버 가입","비회원 주문","회원 여부 확인 불가","회원 주문 · 가입 방법 확인 불가","회원 주문 · 네이버 가입"]);
  assert.ok(!JSON.stringify(orders.map(o=>o.membership)).includes("customer"));
});

test("아침 요약은 주문 수와 금액을 구분하고 계정 번호를 남기지 않는다",async()=>{
  const since=Date.parse("2026-12-23T15:00:00Z"),until=since+86400000;
  const fetchImpl=async url=>{
    if(url.includes("/auth/"))return response({users:[account]});
    if(url.includes("/orders?"))return response([{order_id:"a",paid_amount:50000,user_id:"customer"},{order_id:"b",paid_amount:70000}]);
    if(url.includes("uid:order_data"))return response([{order_id:"a",uid:"customer"},{order_id:"b",uid:null}]);
    return response([]);
  };
  const site=await fetchSiteNumbers({supabaseUrl,headers:{},since,until,fetchImpl,env:{}});
  const text=formatDailyNumbers({site,since,visits:null,now:until});
  assert.match(text,/비회원 1건 70,000원, 회원 1건 50,000원/);
  assert.match(text,/네이버 1건 50,000원/);
  assert.ok(!JSON.stringify(site).includes("customer"));
});

test("주문 관리 화면 스크립트가 정상적으로 해석된다",()=>{
  const html=readFileSync(new URL("../admin-orders.html",import.meta.url),"utf8");
  const scripts=[...html.matchAll(/<script>([^]*?)<\/script>/g)];
  assert.ok(scripts.length);
  for(const m of scripts) new Script(m[1]);
});
