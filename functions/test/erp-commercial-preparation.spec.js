const {test} = require("node:test");
const assert = require("node:assert/strict");
const {prepareQuote, moneyCents, netPhysicalAvailability} = require("../erp-commercial-preparation");
const {integratedCommercialBlockReason} = require("../catalog-commercial-policy");
const {restrictedProductIds} = require("../catalog-commercial-registry.json");
function fixture() {
  return {product: {id: "local-only-soda", PRO_CODIGO: 916, category: "Refrigerantes & Sucos", isActive: true},
    row: {PRO_CODIGO: 916, PRO_UNIDADE: "0", PRO_VALOR: "4.00", PRO_PROMO: "3.00", PRO_PRECOCOMBO: "1", PRO_ESTOQUE: 20, observedAtMs: 1000},
    approval: {schemaVersion: 1, environment: "isolated-staging", evidenceReference: "TEST_ONLY", ruleVersion: "TEST_ONLY_V1",
      productId: "local-only-soda", sourceProductId: "916", currency: "BRL", saleUnit: "UN", nativeUnit: "0",
      physicalUnitsPerSale: 1, priceDivisor: 1, selectedPriceColumn: "PRO_VALOR", validFromMs: 1000, validUntilMs: 2000, maxReadAgeMs: 100},
    quantity: 2, nowMs: 1000};
}
test("normal/promotion/box use only explicit approved selection and integral cents", () => {
  const f = fixture();
  assert.equal(prepareQuote(f).totalCents, 800);
  f.approval.selectedPriceColumn = "PRO_PROMO";
  assert.equal(prepareQuote(f).totalCents, 600);
  f.approval.selectedPriceColumn = "PRO_VALOR"; f.row.PRO_VALOR = "36.00"; f.approval.priceDivisor = 12;
  assert.equal(prepareQuote(f).unitPriceCents, 300);
  f.approval.physicalUnitsPerSale = 12;
  assert.throws(() => prepareQuote(f), /STOCK_INSUFFICIENT/);
  f.quantity = 1;
  assert.equal(prepareQuote(f).physicalQuantity, 12);
  assert.equal(prepareQuote(f).commercialRelease, false);
});
for (const [name, edit, code] of [
  ["missing approval", f => {f.approval = null;}, "APPROVAL_REQUIRED"],
  ["expired", f => {f.nowMs = 2000;}, "APPROVAL_REQUIRED"],
  ["stale", f => {f.nowMs = 1101;}, "APPROVAL_REQUIRED"],
  ["future", f => {f.row.observedAtMs = 1001;}, "APPROVAL_REQUIRED"],
  ["unknown native unit", f => {f.row.PRO_UNIDADE = "U";}, "APPROVAL_REQUIRED"],
  ["combo flag is not money", f => {f.approval.selectedPriceColumn = "PRO_PRECOCOMBO";}, "APPROVAL_REQUIRED"],
  ["wrong mapping", f => {f.row.PRO_CODIGO = 945;}, "APPROVAL_REQUIRED"],
  ["production", f => {f.approval.environment = "production";}, "APPROVAL_REQUIRED"],
  ["negative", f => {f.row.PRO_ESTOQUE = -7;}, "BALANCE_OR_QUANTITY"],
  ["unknown", f => {f.row.PRO_ESTOQUE = null;}, "BALANCE_OR_QUANTITY"],
  ["fractional", f => {f.row.PRO_ESTOQUE = 1.5;}, "BALANCE_OR_QUANTITY"],
  ["rounding", f => {f.approval.priceDivisor = 3;}, "ROUNDING_UNQUALIFIED"],
  ["overflow", f => {f.quantity = Number.MAX_SAFE_INTEGER;}, "OVERFLOW"],
]) test(`price/unit fails closed: ${name}`, () => {
  const f = fixture(); edit(f); assert.throws(() => prepareQuote(f), new RegExp(code));
});
test("all 92 immutable IDs reject despite renamed category/activation", () => {
  assert.equal(restrictedProductIds.length, 92);
  for (const id of restrictedProductIds) {
    const f = fixture(); f.product.id = f.approval.productId = id;
    assert.throws(() => prepareQuote(f), /BLOQUEADO/);
  }
});
test("origin without mapping remains commercially blocked; digital catalog unchanged", () => {
  assert.equal(integratedCommercialBlockReason({source: "grancheff"}), "GRANCHEFF_COMMERCIAL_RELEASE_PENDING");
  assert.equal(integratedCommercialBlockReason({PRO_CODIGO: 916}), "GRANCHEFF_COMMERCIAL_RELEASE_PENDING");
  assert.equal(integratedCommercialBlockReason({source: "digital"}), null);
});
test("decimal parsing rejects floats/coercion; net snapshot has no second reservation deduction", () => {
  for (const value of [4, "4", "4,00", "1e2", "4.001", "-4.00", "0.00", "900719925474099.99"])
    assert.throws(() => moneyCents(value), /ERP_PRICE/);
  assert.equal(netPhysicalAvailability(7), 7);
  for (const value of [-7, null, 1.5, NaN]) assert.throws(() => netPhysicalAvailability(value), /UNVERIFIED/);
});
