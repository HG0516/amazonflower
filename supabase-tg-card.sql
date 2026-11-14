-- 텔레그램 주문 카드(2026-11, lib/tg-card.mjs).
-- 새 주문 알림 메시지 번호·본문을 주문에 저장해, 발주·사진·배송 때 새 메시지 대신 그 카드를 고친다.
-- 이 칸이 없어도 코드는 예전처럼 동작한다(lib/schema-compat OPTIONAL_ORDER_COLUMNS).
alter table public.orders add column if not exists tg_card jsonb;
