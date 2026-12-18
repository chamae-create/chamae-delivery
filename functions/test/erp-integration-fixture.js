// Local integration fixture: real Firestore/Auth Rules + SQLite v0.3 ACID
// adapter. It is NOT an Oracle clone, PSP acceptance or app-origin proof.
const fs = require("node:fs"), path = require("node:path");
const assert = require("node:assert/strict");
const {mock} = require("node:test");
const {EventEmitter} = require("node:events");
const {createHmac} = require("node:crypto");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {getAuth} = require("firebase-admin/auth");
const {initializeTestEnvironment} = require("@firebase/rules-unit-testing");
const {doc, setDoc, serverTimestamp} = require("firebase/firestore");
const {rulesAt, useOpenClock} = require("./operational-fixture");
const {deliveryFixture} = require("./delivery-fixture");
const {customerPolicyFixture} = require("./customer-policy-fixture");
const {acceptDocuments, policyFingerprint} = require("../customer-onboarding");
const {acceptedStockFixture} = require("./grancheff-freshness-fixture");
const {observationKey, observationFingerprint} = require("../grancheff-stock-observation");
const {serverClock} = require("../order-acceptance");
const {registerEmulatorTransport} = require("../erp-commercial-runtime");
const {digest} = require("../erp-coordinator");
const {loadBackend} = require("./backend-fixture");
const candidate = path.resolve(__dirname, "../../../chamae-stock-bridge/chamae-stock-bridge-poc/v0.3");
const {OfflineOracle} = require(path.join(candidate, "offline.cjs"));
const {resultOutcome} = require(path.join(candidate, "oracle/interface-contract.cjs"));
function row(a) {
  return {SCHEMA_VERSION: a.schemaVersion, EVENT_ID: a.eventId, STORE_ID: a.storeId, ORDER_ID: a.orderId,
    SOURCE_PRODUCT_ID: a.sourceProductId, CHAMAE_PRODUCT_ID: a.chamaeProductId, OPERATION: a.operation,
    QUANTITY: a.quantity, REQUEST_HASH: a.fingerprint, LOGICAL_RESERVATION_ID: a.logicalReservationId,
    RESULT_CODE: a.code, OK: Number(a.ok), OUTCOME: resultOutcome(a.code), RETRYABLE: Number(a.retryable),
    REPLAYED: Number(a.replayed), CANONICAL_RESERVE_ID: a.originalReserveEventId, CANONICAL_COMMIT_ID: a.originalCommitEventId,
    RESTOCK_EVENT_ID: a.restockEventId, PREVIOUS_STATE: a.previousState, RESERVATION_STATE: a.state,
    PREVIOUS_STOCK: a.previousStock, PHYSICAL_STOCK: a.physicalStock, BRIDGE_EFFECT_SEQUENCE: a.productVersion,
    PROCESSED_AT: a.processedAt, RESULT_ATTEMPT: a.attempt};
}
async function createFixture() {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8343");
  assert.equal(process.env.GCLOUD_PROJECT, "demo-chamae-rules");
  useOpenClock();
  const app = initializeApp({projectId: "demo-chamae-rules"}), db = getFirestore(app);
  const env = await initializeTestEnvironment({projectId: db.projectId, firestore: {host: "127.0.0.1", port: 8343, rules: rulesAt()}});
  const out = fs.mkdtempSync(path.resolve(__dirname, "../../tool/mission137-2026-12-08/sqlite-fixture-"));
  const oracle = new OfflineOracle(path.join(out, "native-synthetic.sqlite"), {initialize: true});
  const executions = [], posts = [], providers = new Map(); let fault = null, counter = 0;
  registerEmulatorTransport(db, {
    readEvent: async c => {const r = oracle.db.prepare("SELECT receipt FROM events WHERE event_id=?").get(c.eventId); return r ? row(JSON.parse(r.receipt)) : null;},
    execute: async c => {executions.push(c); const result = row(oracle.execute(c)); if (fault) await fault(c); return result;},
  });
  mock.method(getAuth(), "getUser", async uid => ({uid, email: uid + "@example.test"}));
  const nativeFetch = global.fetch;
  mock.method(global, "fetch", async (url, options = {}) => {
    const u = new URL(url);
    if (u.hostname !== "api.mercadopago.com") {assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)); return nativeFetch(url, options);}
    let value;
    if (options.method === "POST") {
      const request = JSON.parse(options.body), id = "MP_" + request.external_reference;
      posts.push({request, idempotencyKey: options.headers["X-Idempotency-Key"]});
      value = providers.get(id) || {id, external_reference: request.external_reference, total_amount: request.total_amount,
        status: "action_required", status_detail: "waiting_transfer", transactions: {payments: [{id: "PAY_" + id,
          status: "created", status_detail: "waiting_transfer", payment_method: {id: "pix", type: "bank_transfer", qr_code: "LOCAL_FIXTURE_ONLY"}}]}};
      providers.set(id, value);
    } else value = providers.get(u.pathname.split("/").at(-1));
    assert.ok(value); return {ok: true, status: 200, json: async () => value, text: async () => JSON.stringify(value)};
  });
  const backend = loadBackend(db);
  const operator = {uid: "local-operator", token: {roles: ["superadmin"], firebase: {sign_in_provider: "password"}}};
  async function seed({skus = 1, stock = 20, existingProducts = null} = {}) {
    useOpenClock(); const now = serverClock.now(), index = ++counter, id = "erp-local-" + index;
    const uid = "buyer-" + id;
    const policy = {...customerPolicyFixture(), minimumAgeByCountry: {BR: 18}};
    policy.contentHash = policyFingerprint(policy); await db.doc("customerPolicies/current").set(policy);
    await acceptDocuments(db, {auth: {uid, token: {customerVerified: true, roles: [], firebase: {sign_in_provider: "password"}}}, data: {
      navigationAgeDeclaration: {countryCode: "BR", minimumAge: 18, declared: true},
      termsVersion: policy.termsVersion, privacyVersion: policy.privacyVersion, alcoholVersion: policy.alcoholVersion,
      policyRevision: policy.revision, policyHash: policy.contentHash, acceptTerms: true, acknowledgePrivacy: true, acknowledgeAlcohol: true}});
    const delivery = deliveryFixture({uid, quoteId: index.toString(16).padStart(64, "a")});
    delivery.destination.addressText = "LOCAL FIXTURE ADDRESS 123";
    for (const [name, value] of delivery.documents) await db.doc(name).set(value);
    const products = existingProducts || [];
    if (!existingProducts) for (let i = 0; i < skus; i++) {
      const productId = id + "-p" + i, code = String(500 + index * 10 + i), f = acceptedStockFixture(now);
      Object.assign(f.product, {id: productId, PRO_CODIGO: Number(code), source: "grancheff", stock, priceBRL: 20, isActive: true});
      Object.assign(f.cursor.observation.product, {sourceProductId: Number(code), rawPhysicalStock: stock, availablePhysicalStock: Math.max(0, stock)});
      const fingerprint = observationFingerprint(f.cursor.observation);
      Object.assign(f.cursor, {productId, fingerprint}); f.cursor.acceptance.projectId = db.projectId;
      Object.assign(f.receipt, {fingerprint, acceptance: {...f.cursor.acceptance}});
      Object.assign(f.receipt.ack, {productId, sourceProductId: Number(code), fingerprint});
      const key = observationKey(f.cursor.storeId, f.cursor.sourceId, Number(code));
      await db.doc("products/" + productId).set(f.product);
      await db.doc("grancheffStockObservations/" + key).set(f.cursor);
      await db.doc("grancheffStockObservations/" + key + "/receipts/1").set(f.receipt);
      const approval = {schemaVersion: 1, environment: "isolated-staging", evidenceReference: "LOCAL_FIXTURE_ONLY", ruleVersion: "LOCAL_RULE_1",
        productId, sourceProductId: code, currency: "BRL", saleUnit: "UN", nativeUnit: "0", physicalUnitsPerSale: 1,
        priceDivisor: 1, selectedPriceColumn: "PRO_VALOR", validFromMs: now - 1000, validUntilMs: now + 3600000, maxReadAgeMs: 30000};
      products.push({productId, code, approval, fingerprint, key});
      oracle.seedProduct({storeId: "synthetic-store", sourceProductId: code, chamaeProductId: productId, stock});
    }
    const identitySha256 = "a".repeat(64), cloneId = "LOCAL_SQLITE_FIXTURE_NOT_ORACLE";
    const productsProof = Object.fromEntries(products.map(p => [p.productId, Object.fromEntries(["sourceProductId", "selectedPriceColumn", "nativeUnit", "physicalUnitsPerSale", "priceDivisor", "ruleVersion", "currency", "saleUnit"].map(k => [k, p.approval[k]]))]));
    const proof = async (kind, extra = {}) => {
      const payload = {kind, projectId: db.projectId, cloneId, identitySha256, approved: true, approvedBy: "LOCAL_FIXTURE_ONLY", validUntilMs: now + 3600000, ...extra};
      const key = digest(payload); await db.doc("erpEvidence/" + key).set({payload}); return key;
    };
    const priceHash = await proof("price-unit-qualification", {products: productsProof});
    const commercial = {schemaVersion: 1, version: "LOCAL_ONLY_V1", environment: "isolated-staging", projectId: db.projectId,
      enabled: true, commercialRelease: true, sourceId: "synthetic", storeId: "synthetic-store", notBeforeMs: now - 1000,
      notAfterMs: now + 1800000, recoveryNotAfterMs: now + 3600000, authorizationEvidenceSha256: await proof("checkout-erp-isolated"), priceUnitEvidenceSha256: priceHash,
      transport: {kind: "local-fixture", environment: "isolated-clone", projectId: db.projectId, cloneId, identitySha256,
        qualificationEvidenceSha256: await proof("transport-qualification", {sharedStock: {
          schemaVersion: 1, mechanismSha256: digest("LOCAL_SQLITE_FIXTURE_ONLY"), writers: ["native-counter", "erp-checkout"],
          cases: Object.fromEntries(["last-unit-native-vs-online", "cancel-vs-native-sale", "restart-replay"].map(name =>
            [name, {result: "passed", evidenceSha256: digest("SYNTHETIC_LOCAL_ONLY_" + name)}])),
        }})}};
    await db.doc("erpCommercialPolicies/current").set(commercial);
    for (const p of products) {
      const row = {PRO_CODIGO: Number(p.code), PRO_UNIDADE: "0", PRO_VALOR: "20.00", PRO_PROMO: "18.00", PRO_PRECOCOMBO: "1", PRO_ESTOQUE: stock, observedAtMs: now};
      await db.doc("erpPriceSources/" + p.productId).set({schemaVersion: 1, row, rowSha256: digest(row), approval: p.approval,
        provenance: {projectId: db.projectId, cloneId, sourceId: "synthetic", storeId: "synthetic-store", priceUnitEvidenceSha256: priceHash, observationFingerprint: p.fingerprint}});
    }
    const sdk = env.authenticatedContext(uid, {customerVerified: true, roles: [], email_verified: true, firebase: {sign_in_provider: "password"}}).firestore();
    const itemsTotal = products.length * 60;
    await setDoc(doc(sdk, "orders", id), {id: "#" + id, customerUid: uid, customerName: "LOCAL FIXTURE ONLY", customerFlowVersion: 2,
      address: "LOCAL FIXTURE ADDRESS 123", deliveryAddress: delivery.destination, deliveryQuoteId: delivery.quoteId,
      itemsList: products.map(p => ({id: p.productId, quantity: 3, price: 20})), itemsTotal, deliveryFee: 10, merchantNet: itemsTotal,
      totalBRL: itemsTotal + 10, paymentMethod: "PIX", pixRequested: true, customerFee: 0, merchantFee: 0, platformFee: 0,
      splitPayment: false, paymentParts: null, status: "Aguardando pagamento", paymentStatus: "Aguardando confirmação", courierPaid: false, createdAt: serverTimestamp()});
    return {id, ref: db.doc("orders/" + id), products, commercial, sdk};
  }
  const read = async ref => (await (typeof ref === "string" ? db.doc(ref) : ref).get()).data();
  const start = async item => backend.functions.chamaeCriarPixAutomatico({data: await item.ref.get(), params: {orderId: item.id}});
  const retry = item => backend.functions.chamaeRetomarIntegracaoErp({auth: operator, data: {orderId: item.id}});
  const compensate = (item, operation = "cancel") => backend.functions[operation === "cancel" ? "chamaeCancelarPedido" : "chamaeAutorizarDevolucaoPedido"]({auth: operator,
    data: {orderId: item.id, requestId: "local-request-" + operation + "-" + item.id, reason: "Local integration test only.", confirmation: (operation === "cancel" ? "CANCELAR " : "DEVOLVER ") + item.id}});
  async function notify(item, status = "processed", detail = "accredited") {
    const order = await read(item.ref), providerId = order.mercadoPagoOrderId, p = providers.get(providerId);
    p.status = status; p.status_detail = detail; p.transactions.payments[0].status = status; p.transactions.payments[0].status_detail = detail;
    const ts = String(Date.now()), requestId = "hook-" + item.id;
    const signature = createHmac("sha256", process.env.MERCADOPAGO_WEBHOOK_SECRET).update(`id:${providerId.toLowerCase()};request-id:${requestId};ts:${ts};`).digest("hex");
    const res = new EventEmitter(); res.status = code => {res.code = code; return res;}; res.send = body => {res.body = body; return res;}; res.json = res.send;
    await backend.endpoints.chamaeMercadoPagoWebhook({method: "POST", query: {"data.id": providerId}, body: {type: "order", live_mode: false},
      get: key => key === "x-signature" ? `ts=${ts},v1=${signature}` : key === "x-request-id" ? requestId : undefined}, res);
    return res;
  }
  return {db, env, oracle, backend, operator, posts, executions, seed, start, retry, compensate, read, notify,
    setFault: value => {fault = value;}, stock: p => oracle.product(p.code, "synthetic-store").stock,
    close: async () => {mock.restoreAll(); oracle.close(); await env.cleanup(); await db.terminate(); await deleteApp(app);}};
}
module.exports = {createFixture, row};
