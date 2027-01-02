// Shared by the order form, address collection and server validation.
(function (root) {
  const province = /^(?:대한민국\s+)?(?:서울(?:특별시|시)?|(?:부산|대구|인천|광주|대전|울산)(?:광역시|시)?|세종(?:특별자치시|시)?|경기(?:도)?|(?:강원|제주)(?:특별자치도|도)?|전북(?:특별자치도)?|(?:충청|전라|경상)[남북]도|[충경][남북]|전남)\s+[가-힣]/;
  function koreanAddress(value) {
    const address = String(value || "").trim().replace(/^\(?\d{5}\)?\s+/, "");
    return province.test(address) && /[가-힣](?:시|군|구|읍|면|동|로|길|리|가)(?:\s|$|,)/.test(address);
  }
  function internationalPhone(value) {
    const phone = String(value || "").trim().replace(/[\s().-]/g, "");
    return /^\+[1-9]\d{6,14}$/.test(phone) ? phone : "";
  }
  root.afDelivery = { koreanAddress, internationalPhone };
})(globalThis);
