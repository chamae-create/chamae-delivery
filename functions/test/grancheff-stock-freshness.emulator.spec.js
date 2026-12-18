const {before, after, beforeEach, test, mock} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {initializeTestEnvironment, assertFails} = require("@firebase/rules-unit-testing");
const {doc, setDoc} = require("firebase/firestore");
const {serverClock} = require("../order-acceptance");
const {deliveryFixture} = require("./delivery-fixture");
const {NOW} = require("./grancheff-freshness-fixture");
const commercial = require("../catalog-commercial-policy");
const {createAuthenticatedShadowHandler} = require("../grancheff-shadow-handler");
const {observationKey} = require("../grancheff-stock-observation");
const {prepareGranCheffStock} = require("../grancheff-stock-freshness");
const {restrictedProductIds} = require("../catalog-commercial-registry.json");
let app, db, env, reserve, receive, count = 0;
let isolateCommercialBlockForTest = false;
const audience = "https://synthetic-freshness.run.app";
const machineEmail = "synthetic@demo-shadow.iam.gserviceaccount.com";
const originalCommercialBlock = commercial.integratedCommercialBlockReason;
const get = async ref => (await ref.get()).data();
before(async () => {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8341");
  assert.equal(process.env.GCLOUD_PROJECT, "demo-chamae-maximo");
  app = initializeApp({projectId: "demo-chamae-maximo"}); db = getFirestore(app);
  // TEST PROCESS ONLY: isolate the independent launch veto in selected tests
  // so the real reservation transaction can exercise the fresh-stock gate.
  // No release switch, override or commercial activation exists in runtime code.
  mock.method(commercial, "integratedCommercialBlockReason", product =>
    isolateCommercialBlockForTest ? null : originalCommercialBlock(product));
  reserve = require("../index").chamaeReservarEstoquePagamentoEntrega.run;
  receive = createAuthenticatedShadowHandler(db, {audience, machineEmail,
    machineSubject: "123456789", sourceId: "synthetic", storeId: "synthetic-store",
    maxReadAgeMs: 30000, // TEST ONLY, not an operational threshold.
    now: () => serverClock.now(), verifyToken: async () => ({
      iss: "https://accounts.google.com", aud: audience, email_verified: true,
      email: machineEmail, sub: "123456789", exp: Math.floor(serverClock.now() / 1000) + 60,
    })});
  env = await initializeTestEnvironment({projectId: "demo-chamae-maximo", firestore: {
    host: "127.0.0.1", port: 8341,
    rules: fs.readFileSync(path.join(__dirname, "../../firestore.rules"), "utf8"),
  }});
  await env.clearFirestore(); // Explicit demo emulator only; no cloud fallback.
});
beforeEach(() => {serverClock.now = () => NOW; isolateCommercialBlockForTest = false;});
after(async () => {
  mock.restoreAll();
  if (env) await env.cleanup();
  if (db) await db.terminate();
  if (app) await deleteApp(app);
});

const send = envelope => receive({method: "POST", query: {},
  headers: {"content-type": "application/json", authorization: "Bearer synthetic.token"},
  body: envelope});
async function order(productId, suffix = "a") {
  const orderId = `fresh-${count}-${suffix}`;
  const delivery = deliveryFixture({uid: `buyer-${orderId}`,
    quoteId: `${count}${suffix}`.padStart(64, "d")});
  for (const [key, value] of delivery.documents) await db.doc(key).set(value);
  const ref = db.doc(`orders/${orderId}`);
  await ref.set({customerUid: `buyer-${orderId}`, customerFlowVersion: 1,
    deliveryAddress: delivery.destination, deliveryQuoteId: delivery.quoteId,
    itemsList: [{id: productId, quantity: 1}], totalBRL: 30,
    customerFee: 0, merchantFee: 0, platformFee: 0,
    paymentMethod: "Dinheiro", pixRequested: false,
    paymentStatus: "Pendente na entrega", status: "Novo"});
  return ref;
}
async function seed(observe = true, forcedId) {
  count++;
  const id = forcedId || `freshness-local-${count}`;
  const code = 500000 + count;
  const productRef = db.doc(`products/${id}`);
  await productRef.set({category: "Snacks & Doces", isActive: true,
    PRO_CODIGO: code, priceBRL: 20, stock: 1, reservedStock: 0, salesCount: 0});
  const envelope = {schemaVersion: 1, sourceId: "synthetic", storeId: "synthetic-store",
    sequence: 1, product: {sourceProductId: code, barcode: null, name: null,
      rawPhysicalStock: 1, availablePhysicalStock: 1, source: "grancheff",
      syncedAt: new Date(NOW).toISOString()}};
  const cursorRef = db.doc(`grancheffStockObservations/${observationKey("synthetic-store", "synthetic", code)}`);
  if (observe) assert.equal((await send(envelope)).status, 200);
  return {id, code, productRef, envelope, cursorRef, orderRef: await order(id)};
}
const invoke = async ref => reserve({params: {orderId: ref.id}, data: await ref.get()});

test("fresh receipt validates transaction evidence but never qualifies ERP cash", async () => {
  const f = await seed(); isolateCommercialBlockForTest = true;
  const evidence = await db.runTransaction(async tx => {
    const product = await tx.get(f.productRef);
    return prepareGranCheffStock(tx, db, {...product.data(), id: product.id}, 1);
  });
  assert.equal(evidence.available, 1);
  await invoke(f.orderRef);
  assert.equal((await get(f.orderRef)).financialValidationError, "ERP_PAYMENT_METHOD_NOT_QUALIFIED");
  assert.equal((await get(f.productRef)).reservedStock, 0);
  const cursor = await get(f.cursorRef);
  assert.equal(cursor.acceptance.maxReadAgeMs, 30000);
  assert.equal(cursor.acceptance.machineEmail, machineEmail);
});

test("freshness never removes the real GranCheff commercial release veto", async () => {
  const f = await seed(); await invoke(f.orderRef);
  assert.equal((await get(f.orderRef)).financialValidationError,
      "GRANCHEFF_COMMERCIAL_RELEASE_PENDING");
  assert.equal((await get(f.productRef)).reservedStock, 0);
});

for (const mode of ["stale", "offline", "receipt-missing", "receipt-conflict"]) {
  test(`${mode}: actual backend rejects new reservation without stock effects`, async () => {
    const f = await seed(mode !== "offline"); isolateCommercialBlockForTest = true;
    if (mode === "stale") serverClock.now = () => NOW + 30001;
    if (mode === "receipt-missing") await f.cursorRef.collection("receipts").doc("1").delete();
    if (mode === "receipt-conflict") await f.cursorRef.collection("receipts").doc("1")
        .update({"ack.sequence": 99});
    const beforeStock = await get(f.productRef);
    await invoke(f.orderRef);
    assert.equal((await get(f.orderRef)).financialValidationError, {
      stale: "GRANCHEFF_STOCK_STALE", offline: "GRANCHEFF_OBSERVATION_MISSING",
      "receipt-missing": "GRANCHEFF_RECEIPT_MISSING", "receipt-conflict": "GRANCHEFF_RECEIPT_CONFLICT",
    }[mode]);
    assert.deepEqual(await get(f.productRef), beforeStock);
    assert.equal((await db.doc(`orderFinancials/${f.orderRef.id}`).get()).exists, false);
  });
}

test("out-of-order snapshot and lost-ACK replay cannot refresh or replace latest cursor", async () => {
  const f = await seed(); serverClock.now = () => NOW + 1;
  const next = {...f.envelope, sequence: 3,
    product: {...f.envelope.product, syncedAt: new Date(NOW + 1).toISOString()}};
  assert.equal((await send(next)).status, 200);
  const latest = await get(f.cursorRef);
  serverClock.now = () => NOW + 2;
  assert.equal((await send({...f.envelope, sequence: 2})).status, 409);
  assert.equal((await send({...f.envelope, sequence: 4})).status, 409);
  assert.deepEqual(await get(f.cursorRef), latest);
  serverClock.now = () => NOW + 40000;
  assert.equal((await send(f.envelope)).status, 200); // ACK replay only.
  assert.deepEqual(await get(f.cursorRef), latest);
  assert.equal((await send({...f.envelope, sequence: 4})).status, 409);
  assert.deepEqual(await get(f.cursorRef), latest);
  isolateCommercialBlockForTest = true;
  await invoke(f.orderRef);
  assert.equal((await get(f.orderRef)).financialValidationError, "GRANCHEFF_STOCK_STALE");
});

test("concurrent unqualified ERP cash orders have no reservation or financial effect", async () => {
  const f = await seed(); const second = await order(f.id, "b");
  isolateCommercialBlockForTest = true;
  await Promise.all([invoke(f.orderRef), invoke(second)]);
  const results = [await get(f.orderRef), await get(second)];
  assert.equal(results.filter(value => value.stockReservationStatus === "reserved").length, 0);
  assert.equal(results.filter(value => value.financialValidationError === "ERP_PAYMENT_METHOD_NOT_QUALIFIED").length, 2);
  assert.equal((await get(f.productRef)).reservedStock, 0);
  for (const ref of [f.orderRef, second]) assert.equal((await db.doc(`orderFinancials/${ref.id}`).get()).exists, false);
});

for (const paid of [false, true]) {
  test(`staleness preserves already reserved order, paid=${paid}, on trigger replay`, async () => {
    const f = await seed(); isolateCommercialBlockForTest = true;
    // A historical, already frozen digital reservation, created before the
    // product acquired an ERP mapping. Never manufacture a new ERP cash sale.
    await f.orderRef.update({stockReservationStatus: "reserved", stockReservationRequired: true,
      financialValidationStatus: "validated"});
    await f.productRef.update({reservedStock: 1});
    await db.doc(`orderFinancials/${f.orderRef.id}`).set({orderId: f.orderRef.id,
      totalBRL: 30, subtotalBRL: 20, deliveryFee: 10, customerFee: 0, merchantFee: 0, platformFee: 0});
    if (paid) await f.orderRef.update({paymentStatus: "Pago"});
    const orderBefore = await get(f.orderRef), productBefore = await get(f.productRef);
    const financialRef = db.doc(`orderFinancials/${f.orderRef.id}`);
    const financialBefore = await get(financialRef);
    serverClock.now = () => NOW + 40000;
    await invoke(f.orderRef); await invoke(f.orderRef);
    assert.deepEqual(await get(f.orderRef), orderBefore);
    assert.deepEqual(await get(f.productRef), productBefore);
    assert.deepEqual(await get(financialRef), financialBefore);
  });
}

test("paused and restricted products cannot be authorized by fresh evidence", async () => {
  for (const patch of [{isActive: false}, {category: "Tabacaria"}, {category: "Head Shop"}]) {
    const f = await seed(); await f.productRef.update(patch);
    isolateCommercialBlockForTest = true; await invoke(f.orderRef);
    assert.equal((await get(f.productRef)).reservedStock, 0);
    assert.match((await get(f.orderRef)).financialValidationError, /PRODUTO_INATIVO|BLOQUEADO_COMERCIALMENTE/);
  }
  const f = await seed(false, restrictedProductIds[0]);
  assert.equal((await send(f.envelope)).status, 409);
  await invoke(f.orderRef);
  assert.equal((await get(f.productRef)).reservedStock, 0);
});

test("Firestore clients including Firebase admin claims cannot fabricate receipts", async () => {
  const f = await seed(); const cursor = await get(f.cursorRef);
  const client = env.authenticatedContext("synthetic-client", {roles: ["superadmin", "admin"]}).firestore();
  await assertFails(setDoc(doc(client, f.cursorRef.path), cursor));
  await assertFails(setDoc(doc(client, `${f.cursorRef.path}/receipts/999`), {accepted: true}));
  // A client timestamp on the order is never read as freshness evidence.
  await f.orderRef.update({syncedAt: new Date(NOW + 40000).toISOString(),
    stockObservedAtMs: NOW + 40000, maxReadAgeMs: Number.MAX_SAFE_INTEGER});
  serverClock.now = () => NOW + 40000;
  await assert.rejects(db.runTransaction(async tx => {
    const product = await tx.get(f.productRef);
    return prepareGranCheffStock(tx, db, {...product.data(), id: product.id}, 1);
  }), /STOCK_STALE/);
});
