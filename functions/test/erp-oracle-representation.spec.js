const {test} = require("node:test");
const assert = require("node:assert/strict");
const {normalizeOracleRow, prepareQuote} = require("../erp-commercial-preparation");
const raw = () => ({PRO_CODIGO: 2, PRO_VALOR: "13", PRO_PROMO: "8", PRO_ESTOQUE: "4",
  PRO_UNIDADE: "0", PRO_PRECOCOMBO: null, observedAtMs: 1000});
test("real ODP.NET NUMBER representation becomes exact decimals without choosing price/unit or renewing time", () => {
  const input = raw(), row = normalizeOracleRow(input);
  assert.deepEqual(row, {...input, PRO_VALOR: "13.00", PRO_PROMO: "8.00", PRO_ESTOQUE: 4});
  assert.equal(input.PRO_VALOR, "13");
  assert.throws(() => prepareQuote({product: {id: "sample", category: "Refrigerantes & Sucos", isActive: true}, row, quantity: 1, nowMs: 1000}), /APPROVAL_REQUIRED/);
});
for (const [key, value] of [["PRO_VALOR", 13], ["PRO_VALOR", "13.001"], ["PRO_PROMO", "8,50"],
  ["PRO_ESTOQUE", "1.5"], ["PRO_ESTOQUE", "9007199254740992"], ["PRO_CODIGO", 0],
  ["PRO_UNIDADE", 0], ["PRO_PRECOCOMBO", 1], ["PRO_VALOR", "1e3"]]) {
  test(`unproven Oracle representation fails closed: ${key}=${value}`, () => {
    assert.throws(() => normalizeOracleRow({...raw(), [key]: value}), /ERP_ORACLE_/);
  });
}
test("negative stock and missing price are preserved for the commercial veto", () => {
  const row = normalizeOracleRow({...raw(), PRO_ESTOQUE: "-2", PRO_VALOR: null, PRO_PROMO: "8.5"});
  assert.equal(row.PRO_ESTOQUE, -2); assert.equal(row.PRO_VALOR, null); assert.equal(row.PRO_PROMO, "8.50");
});
