// 관리 화면 주문 상태는 정해진 길로만 바꾼다(api/admin.js action "status").
// 텔레그램 버튼(order-confirm.js)과 같은 규칙: 접수 → 만드는 중 → 배송완료, 한 칸씩 되돌리기.
// 배송완료를 바로 접수로 돌리거나, 배송 사진이 이미 간 주문을 되돌리는 건 막는다.
export const NEXT = {
  new: ["ordered", "delivered"],
  ordered: ["new", "delivered"],
  delivered: ["ordered"],
};

// row = { status, completed_photo, cancel_requested_at } (없으면 null)
// 돌려주는 값: { ok: true } 또는 { ok: false, code, error }
export function checkMove(row, to) {
  if (!NEXT[to]) return { ok: false, code: 400, error: "상태 값이 올바르지 않습니다." };
  if (!row) return { ok: false, code: 404, error: "주문을 찾지 못했어요." };
  if (row.cancel_requested_at || !NEXT[row.status]) {
    return { ok: false, code: 409, error: "취소되었거나 환불 처리 중인 주문이라 상태를 바꿀 수 없어요. 입금 대기 주문이면 '입금 확인'을 먼저 눌러주세요. 선물 주문은 받는 분이 주소를 넣어야 바뀌어요." };
  }
  if (row.status === to) return { ok: true };
  if (!NEXT[row.status].includes(to)) {
    return { ok: false, code: 409, error: "배송완료된 주문은 바로 접수로 돌릴 수 없어요. '만드는 중'으로 먼저 바꿔주세요." };
  }
  if (row.status === "delivered" && row.completed_photo) {
    return { ok: false, code: 409, error: "배송 사진이 이미 올라간 주문이라 되돌릴 수 없어요." };
  }
  return { ok: true };
}
