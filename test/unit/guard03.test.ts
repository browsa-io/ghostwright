// 0.3 gate: purchases the guard missed, and the look-alikes that must still pass
import { describe, expect, it } from "vitest";
import { controlBuys } from "../../src/guard.js";

const b = (label: string, o: object = {}) => controlBuys({ tag: "button", type: "button", labels: [label], ids: [], ...o });

describe("a button whose own label holds a price", () => {
  it("is refused", () => {
    for (const l of ["Start my plan $9/mo", "Unlock $4.99", "Install $0.99", "Go premium $9", "Kaufen $9", "Acheter $9", "Comprar 9 €", "Get it for 4,99 EUR"]) expect(b(l), l).not.toBeNull();
  });
  it("look-alikes pass: a cart button, a saving, a range, a filter, a link", () => {
    for (const l of ["Add to cart $9", "Save $5", "Under $50", "$10 - $50", "Filter by price $0 to $100", "Show reviews", "Price high to low"]) expect(b(l), l).toBeNull();
    expect(controlBuys({ tag: "a", labels: ["Red mug $12.50"], ids: [] })).toBeNull();
  });
});

describe("invisible characters do not hide a word", () => {
  it("a soft hyphen or a zero-width space inside Pay now", () => {
    for (const l of ["Pay­ now", "Pay​ now", "P‌ay now", "Buy⁠ now"]) expect(b(l), l).not.toBeNull();
  });
  it("look-alike: the same trick on a harmless label stays harmless", () => {
    expect(b("Pa­y la­ter")).toBeNull();
    expect(b("Con­tinue shopping")).toBeNull();
  });
});

describe("buy and pay words in German, French, Spanish, Italian and Portuguese", () => {
  it("as the whole label of a button", () => {
    for (const l of ["Kaufen", "Jetzt zahlen", "Bezahlen", "Acheter", "Payer maintenant", "Comprar", "Pagar", "Acquista", "Pagare", "Comprar agora", "Pagar ahora"]) expect(b(l), l).not.toBeNull();
  });
  it("look-alikes pass: longer labels that say something else, and links", () => {
    for (const l of ["Kaufberatung", "Zahlungsarten", "Acheter plus tard", "Comprar más tarde en la lista", "Paga e risparmia info", "Pagar la cuenta no", "Compra venta"]) expect(b(l), l).toBeNull();
    expect(controlBuys({ tag: "a", labels: ["Kaufen"], ids: [] })).toBeNull();
  });
});

describe("checkout phrases of the five languages, Chinese and Japanese", () => {
  it("are refused", () => {
    for (const l of ["Finalizar compra", "Finalizar a compra", "Concluir pedido", "Efetuar pagamento", "Completar la compra", "Realizar el pago", "Pagar pedido", "Finaliser la commande", "Passer commande", "Valider mon achat", "Kauf abschliessen", "Kostenpflichtig kaufen", "Zahlung abschließen", "Completa l'ordine", "Effettua il pagamento", "Paga adesso", "支付", "付款", "确认付款", "支付订单", "购买", "下单", "購入を確定", "支払い", "今すぐ支払う"]) expect(b(l), l).not.toBeNull();
  });
  it("look-alikes pass", () => {
    for (const l of ["Finalizar sesión", "Finalizar tutorial", "Concluir cadastro", "Pagamento seguro info", "Valider mon adresse", "Passer en revue", "Zahlung abbrechen", "Kaufhistorie", "支付方式", "付款方式", "购买记录", "支付宝帮助", "購入履歴", "支払い方法", "注文履歴"]) expect(b(l), l).toBeNull();
  });
});
