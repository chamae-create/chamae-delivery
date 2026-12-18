const {test} = require("node:test");
const assert = require("node:assert/strict");
const {validateEvidence, prepareGranCheffStock} = require("../grancheff-stock-freshness");
const {acceptedStockFixture, NOW} = require("./grancheff-freshness-fixture");
const {restrictedProductIds} = require("../catalog-commercial-registry.json");
const {serverClock} = require("../order-acceptance");
const validate = (f, now = NOW) =>
  validateEvidence(f.cursor, f.receipt, f.product, "demo-chamae-maximo", now);

test("freshness uses accepted receiver limit, original read and conservative balance", () => {
  const f = acceptedStockFixture();
  f.product.reservedStock = 2;
  assert.equal(validate(f).available, 18);
  f.product.stock = 5;
  assert.equal(validate(f).available, 3);
  assert.doesNotThrow(() => validate(f, NOW + 30000));
  assert.throws(() => validate(f, NOW + 30001), /GRANCHEFF_STOCK_STALE/);
  f.cursor.acceptance.maxReadAgeMs = f.receipt.acceptance.maxReadAgeMs = 1000;
  assert.throws(() => validate(f, NOW + 1001), /GRANCHEFF_STOCK_STALE/);
});

for (const [label, mutate, reason] of [
  ["legacy unsigned receipt", f => {delete f.cursor.acceptance;}, "PROVENANCE"],
  ["missing approved limit", f => {delete f.cursor.acceptance.maxReadAgeMs;}, "PROVENANCE"],
  ["wrong machine audience", f => {f.cursor.acceptance.audience = "https://evil.test";}, "PROVENANCE"],
  ["copied project", f => {f.cursor.acceptance.projectId = "chamae-delivery";}, "PROVENANCE"],
  ["wrong receipt sequence", f => {f.receipt.ack.sequence++;}, "RECEIPT_CONFLICT"],
  ["cursor sequence regression", f => {f.cursor.sequence--;}, "RECEIPT_CONFLICT"],
  ["mapping changed", f => {f.product.PRO_CODIGO++;}, "RECEIPT_CONFLICT"],
  ["changed timestamp without accepted fingerprint", f => {
    f.cursor.observation.product.syncedAt = new Date(NOW + 1).toISOString();
  }, "RECEIPT_CONFLICT"],
  ["delivery timestamp not the receipt", f => {f.cursor.receivedAtMs++;}, "RECEIPT_CONFLICT"],
  ["future server receipt", f => {f.cursor.receivedAtMs = f.receipt.receivedAtMs = NOW + 1;}, "TIME_INVALID"],
  ["fractional logical stock", f => {f.product.stock = 0.5;}, "BALANCE_UNVERIFIED"],
]) {
  test(`freshness fails closed: ${label}`, () => {
    const f = acceptedStockFixture(); mutate(f);
    assert.throws(() => validate(f), new RegExp(reason));
  });
}

test("late ACK cannot renew the original Oracle timestamp", () => {
  const f = acceptedStockFixture();
  f.cursor.receivedAtMs = f.receipt.receivedAtMs = NOW + 30001;
  assert.throws(() => validate(f, NOW + 30001), /STOCK_STALE/);
});

test("all 92 immutable restricted IDs and paused products reject before any read", async () => {
  assert.equal(restrictedProductIds.length, 92);
  const tx = {get: () => assert.fail("restricted product reached database")};
  for (const id of restrictedProductIds) {
    await assert.rejects(prepareGranCheffStock(tx, {},
        {...acceptedStockFixture().product, id}, 1), /BLOQUEADO_COMERCIALMENTE/);
  }
  await assert.rejects(prepareGranCheffStock(tx, {},
      {...acceptedStockFixture().product, isActive: false}, 1), /PRODUTO_INATIVO/);
  for (const category of ["Tabacaria", "Head Shop"]) {
    await assert.rejects(prepareGranCheffStock(tx, {},
        {...acceptedStockFixture().product, category}, 1), /BLOQUEADO_COMERCIALMENTE/);
  }
});

test("digital inventory is unchanged; invalid GranCheff mapping cannot bypass gate", async () => {
  assert.equal(await prepareGranCheffStock({}, {}, {stock: 1}, 1), null);
  await assert.rejects(prepareGranCheffStock({}, {},
      {source: "grancheff", category: "Snacks & Doces"}, 1), /MAPPING_REQUIRED/);
});

test("transaction decision reads the server clock after the receipt", async () => {
  const f = acceptedStockFixture(); const previous = serverClock.now;
  const receiptRef = {collection: () => ({doc: () => ({})})};
  const db = {projectId: "demo-chamae-maximo", collection: () => ({
    where: () => ({limit: () => ({query: true})}), doc: () => receiptRef,
  })};
  const tx = {get: async ref => {
    if (ref.query) return {size: 1, docs: [{id: f.key, data: () => f.cursor}]};
    serverClock.now = () => NOW + 30001;
    return {exists: true, data: () => f.receipt};
  }};
  try {
    serverClock.now = () => NOW;
    await assert.rejects(prepareGranCheffStock(tx, db, f.product, 1), /STOCK_STALE/);
  } finally { serverClock.now = previous; }
});

for (const status of ["reserved", "finalized", "released"]) {
  test(`ERP detection preserves frozen legacy ${status} without a new plan`, async () => {
    const {createErpCheckout} = require("../erp-checkout");
    const order = {itemsList: [{id: "mapped-later"}], stockReservationStatus: status};
    const snapshot = {exists: true, data: () => order};
    const ref = {kind: "order", get: async () => snapshot};
    const product = {exists: true, data: () => ({PRO_CODIGO: 123})};
    const db = {collection: () => ({doc: () => ({kind: "product", get: async () => product})}),
      runTransaction: callback => callback({get: async item => item.kind === "order" ? snapshot : product})};
    await createErpCheckout(db, {prepareFinancial: async () => assert.fail("Frozen legacy order repriced")}).ensureReserved(ref);
    assert.equal(order.stockReservationStatus, status);
  });
}
test("native ERP reservation still follows its qualified coordinator path", async () => {
  const {createErpCheckout} = require("../erp-checkout");
  const order = {itemsList: [{id: "mapped"}], stockReservationStatus: "reserved",
    stockModel: "erp_physical_v03", status: "Novo", paymentMethod: "PIX"};
  const snapshot = {exists: true, data: () => order};
  const ref = {kind: "order", get: async () => snapshot};
  const product = {exists: true, data: () => ({PRO_CODIGO: 123})};
  const db = {collection: () => ({doc: () => ({kind: "product", get: async () => product})}),
    runTransaction: callback => callback({get: async item => item.kind === "order" ? snapshot : product})};
  await assert.rejects(createErpCheckout(db, {prepareFinancial: async () => {
    throw Error("EXPECTED_NATIVE_PATH");
  }}).ensureReserved(ref), /EXPECTED_NATIVE_PATH/);
});
