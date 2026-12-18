// Local Firestore transactions and real PIX handlers. PSP HTTP and Auth claims are test fixtures.
const {test, before, after, mock} = require("node:test");
const assert = require("node:assert/strict");
const {createHmac} = require("node:crypto");
const {EventEmitter} = require("node:events");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {getAuth} = require("firebase-admin/auth");
const {initializeTestEnvironment, assertFails} = require("@firebase/rules-unit-testing");
const {doc, getDoc, setDoc, updateDoc, serverTimestamp} = require("firebase/firestore");
const {loadBackend} = require("./backend-fixture");
const {rulesAt} = require("./operational-fixture");
const {deliveryFixture} = require("./delivery-fixture");
const {customerPolicyFixture} = require("./customer-policy-fixture");
const {acceptDocuments, policyFingerprint} = require("../customer-onboarding");
const {savePixCreation} = require("../order-cancellation-state");
let app; let db; let env; let backend; let counter = 0;
const providers = new Map();
const posts = [];
const secret = "TEST_ONLY_NO_REMOTE";
const get = async (ref) => (await ref.get()).data();
before(async () => {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8343");
  assert.equal(process.env.GCLOUD_PROJECT, "demo-chamae-rules");
  assert.equal(process.env.MERCADOPAGO_WEBHOOK_SECRET, secret);
  env = await initializeTestEnvironment({projectId: "demo-chamae-rules", firestore: {
    host: "127.0.0.1", port: 8343, rules: rulesAt(),
  }});
  app = initializeApp({projectId: "demo-chamae-rules"});
  db = getFirestore(app);
  mock.method(getAuth(), "getUser", async (uid) => ({uid, email: `${uid}@example.test`}));
  backend = loadBackend(db);
  const nativeFetch = global.fetch;
  mock.method(global, "fetch", async (url, options = {}) => {
    const target = new URL(url);
    if (target.hostname !== "api.mercadopago.com") {
      assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname), "No external network allowed");
      return nativeFetch(url, options);
    }
    let body;
    if (options.method === "POST") {
      assert.equal(target.pathname, "/v1/orders");
      const request = JSON.parse(options.body);
      posts.push(request);
      const id = `MP_${request.external_reference}`;
      body = {id, external_reference: request.external_reference, total_amount: request.total_amount,
        processing_mode: "automatic", status: "action_required", status_detail: "waiting_transfer",
        transactions: {payments: [{id: `PAY_${id}`, status: "created", status_detail: "waiting_transfer",
          payment_method: {id: "pix", type: "bank_transfer", qr_code: "TEST_ONLY_QR"}}]}};
      providers.set(id, body);
    } else {
      assert.equal(options.method, "GET");
      assert.ok(target.pathname.startsWith("/v1/orders/"));
      body = providers.get(target.pathname.split("/").at(-1));
      assert.ok(body, "Only a test provider order may be queried");
    }
    return {ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body)};
  });
});
after(async () => {
  mock.restoreAll();
  if (env) await env.cleanup();
  if (db) await db.terminate();
  if (app) await deleteApp(app);
});
async function seed() {
  const id = `pix-race-${++counter}`;
  const uid = `buyer-${id}`;
  const policy = {...customerPolicyFixture(), minimumAgeByCountry: {BR: 18}};
  policy.contentHash = policyFingerprint(policy);
  await db.doc("customerPolicies/current").set(policy);
  await acceptDocuments(db, {auth: {uid, token: {customerVerified: true, roles: [],
    firebase: {sign_in_provider: "password"}}}, data: {
    navigationAgeDeclaration: {countryCode: "BR", minimumAge: 18, declared: true},
    termsVersion: policy.termsVersion, privacyVersion: policy.privacyVersion, alcoholVersion: policy.alcoholVersion,
    policyRevision: policy.revision, policyHash: policy.contentHash,
    acceptTerms: true, acknowledgePrivacy: true, acknowledgeAlcohol: true,
  }});
  const delivery = deliveryFixture({uid, quoteId: counter.toString(16).padStart(64, "a")});
  delivery.destination.addressText = "TEST ONLY ADDRESS 123";
  for (const [path, value] of delivery.documents) await db.doc(path).set(value);
  const productRef = db.doc(`products/${id}`);
  await productRef.set({name: "TEST ONLY", category: "Snacks & Doces", priceBRL: 20,
    stock: 20, reservedStock: 0, salesCount: 0, isActive: true});
  const sdk = env.authenticatedContext(uid, {customerVerified: true, roles: [], email_verified: true,
    firebase: {sign_in_provider: "password"}}).firestore();
  await setDoc(doc(sdk, "orders", id), {id: `#${id}`, customerUid: uid, customerName: "TEST ONLY BUYER",
    customerFlowVersion: 2, address: "TEST ONLY ADDRESS 123", deliveryAddress: delivery.destination,
    deliveryQuoteId: delivery.quoteId,
    itemsList: [{id, quantity: 3, price: 20}], itemsTotal: 60, deliveryFee: 10, merchantNet: 60,
    totalBRL: 70, paymentMethod: "PIX", pixRequested: true,
    customerFee: 0, merchantFee: 0, platformFee: 0, splitPayment: false, paymentParts: null,
    status: "Aguardando pagamento", paymentStatus: "Aguardando confirmação", courierPaid: false,
    createdAt: serverTimestamp()});
  const ref = db.doc(`orders/${id}`);
  await backend.functions.chamaeCriarPixAutomatico({params: {orderId: id}, data: await ref.get()});
  const issued = await get(ref);
  assert.equal(issued.mercadoPagoOrderId, `MP_${id}`);
  assert.equal(issued.paymentStatus, "Aguardando confirmação");
  const financial = await get(db.doc(`orderFinancials/${id}`));
  assert.equal(Number(providers.get(issued.mercadoPagoOrderId).total_amount), financial.totalBRL);
  assert.equal(financial.totalBRL, 70);
  assert.equal(financial.deliveryFee, 10);
  for (const field of ["customerFee", "merchantFee", "platformFee"]) assert.equal(financial[field], 0, field);
  return {id, ref, productRef, financial, sdk, issued};
}
async function pay(item) {
  const provider = providers.get(item.issued.mercadoPagoOrderId);
  provider.status = "processed"; provider.status_detail = "accredited";
  provider.transactions.payments[0].status = "processed";
  provider.transactions.payments[0].status_detail = "accredited";
  return notify(item);
}
async function notify(item) {
  const providerId = item.issued.mercadoPagoOrderId;
  const ts = String(Date.now()); const requestId = `hook-${item.id}`;
  const hmac = createHmac("sha256", secret)
      .update(`id:${providerId.toLowerCase()};request-id:${requestId};ts:${ts};`).digest("hex");
  const res = new EventEmitter(); res.status = (code) => {res.code = code; return res;};
  res.send = (body) => {res.body = body; return res;}; res.json = res.send;
  await backend.endpoints.chamaeMercadoPagoWebhook({method: "POST", query: {"data.id": providerId},
    body: {type: "order", live_mode: false}, get: (key) => key === "x-signature" ?
      `ts=${ts},v1=${hmac}` : key === "x-request-id" ? requestId : undefined}, res);
  assert.equal(res.code, 200);
}
function latePatch(item, extra = {}) {
  return {mercadoPagoOrderId: item.issued.mercadoPagoOrderId,
    mercadoPagoPaymentId: item.issued.mercadoPagoPaymentId, mercadoPagoStatus: "action_required",
    mercadoPagoStatusDetail: "waiting_transfer", mercadoPagoPaymentStatus: "created",
    mercadoPagoPaymentStatusDetail: "waiting_transfer",
    paymentStatus: "Aguardando confirmação", mercadoPagoCreateStatus: "created", ...extra};
}
async function assertPaidIntact(item, before) {
  const current = await get(item.ref);
  for (const key of ["paymentStatus", "status", "mercadoPagoOrderId", "mercadoPagoPaymentId",
    "mercadoPagoStatus", "mercadoPagoStatusDetail", "mercadoPagoPaymentStatus",
    "mercadoPagoPaymentStatusDetail", "paidAt", "mercadoPagoConfirmedAt", "paymentConfirmedBy"]) {
    assert.deepEqual(current[key], before[key], key);
  }
  assert.deepEqual(await get(db.doc(`orderFinancials/${item.id}`)), item.financial);
  assert.equal((await get(item.productRef)).stock, 17);
  assert.equal((await get(item.productRef)).salesCount, 3);
}
test("late creation response must retain confirmed provider IDs and panel-visible payment", async () => {
  const item = await seed(); await pay(item);
  const paid = await get(item.ref);
  assert.equal(paid.paymentStatus, "Pago");
  await savePixCreation(db, item.ref, latePatch(item, {mercadoPagoOrderId: null, mercadoPagoPaymentId: null}));
  await assertPaidIntact(item, paid);
  await notify(item);
  await assertPaidIntact(item, paid);
  const panel = env.authenticatedContext("panel-test-operator", {roles: ["operations_admin"],
    firebase: {sign_in_provider: "password"}}).firestore();
  assert.equal((await getDoc(doc(panel, "orders", item.id))).data().paymentStatus, "Pago");
  await assertFails(updateDoc(doc(item.sdk, "orders", item.id), {paymentStatus: "Pago"}));
  await assertFails(setDoc(doc(item.sdk, "orderCompensations", item.id), {refundStatus: "confirmed"}));
});
test("conflicting payment ID is preserved and audited once without changing stock or official amounts", async () => {
  const item = await seed(); await pay(item); const paid = await get(item.ref);
  const patch = latePatch(item, {mercadoPagoPaymentId: "DIFFERENT_PAYMENT"});
  await Promise.all(Array.from({length: 4}, () => savePixCreation(db, item.ref, patch)));
  await assertPaidIntact(item, paid);
  const audit = await db.collection("orderCompensationAudit").where("orderId", "==", item.id).get();
  assert.equal(audit.size, 1);
  assert.equal(audit.docs[0].data().providerField, "mercadoPagoPaymentId");
  assert.equal(audit.docs[0].data().observedProviderId, "DIFFERENT_PAYMENT");
  assert.equal((await get(db.doc(`orderCompensations/${item.id}`))).providerIdConflictReviewStatus, "required");
});
test("paid cancellation retains required refund when a conflicting late creation response arrives", async () => {
  const item = await seed(); await pay(item);
  await backend.functions.chamaeCancelarPedido({auth: {uid: "panel-test-operator", token: {roles: ["superadmin"],
    firebase: {sign_in_provider: "password"}}}, data: {orderId: item.id, requestId: `cancel-${item.id}-1234567890`,
    reason: "TEST ONLY SUPERVISED CANCELLATION", confirmation: `CANCELAR ${item.id}`}});
  const paid = await get(item.ref);
  const compensationRef = db.doc(`orderCompensations/${item.id}`);
  const compensation = await get(compensationRef);
  assert.equal(compensation.refundStatus, "required");
  await savePixCreation(db, item.ref, latePatch(item, {mercadoPagoOrderId: "CONFLICTING_ORDER"}));
  await assertPaidIntact(item, paid);
  const current = await get(compensationRef);
  assert.equal(current.refundStatus, "required");
  assert.equal(current.financialAction, compensation.financialAction);
  assert.equal(current.providerIdConflictReviewStatus, "required");
});
test("concurrent creation replay and signed webhook converge to one payment and one stock debit", async () => {
  const item = await seed();
  await Promise.all([pay(item), ...Array.from({length: 5}, () => savePixCreation(db, item.ref,
    latePatch(item, {mercadoPagoPaymentId: null})))]);
  const paid = await get(item.ref);
  assert.equal(paid.paymentStatus, "Pago");
  assert.equal(paid.mercadoPagoPaymentId, item.issued.mercadoPagoPaymentId);
  await savePixCreation(db, item.ref, latePatch(item, {mercadoPagoPaymentId: null}));
  await notify(item); await assertPaidIntact(item, paid);
});
test("missing creation IDs cannot erase an already bound pending provider identity", async () => {
  const item = await seed();
  await savePixCreation(db, item.ref, latePatch(item, {mercadoPagoOrderId: null, mercadoPagoPaymentId: null}));
  const current = await get(item.ref);
  assert.equal(current.mercadoPagoOrderId, item.issued.mercadoPagoOrderId);
  assert.equal(current.mercadoPagoPaymentId, item.issued.mercadoPagoPaymentId);
  await pay(item); assert.equal((await get(item.ref)).paymentStatus, "Pago");
});
test("an ID-only retry with no new metadata is a no-op for the bound order", async () => {
  const item = await seed(); const before = await get(item.ref);
  await savePixCreation(db, item.ref, {mercadoPagoOrderId: null, mercadoPagoPaymentId: null});
  assert.deepEqual(await get(item.ref), before);
});
test("completed paid orders retain confirmation and provider identity after a late response", async () => {
  const item = await seed(); await pay(item);
  await item.ref.update({status: "Concluído"});
  const before = await get(item.ref);
  await savePixCreation(db, item.ref, latePatch(item, {status: "Aguardando pagamento", mercadoPagoPaymentId: null}));
  await assertPaidIntact(item, before);
});
test("the same conflicting provider pair on two orders cannot overwrite another order's audit", async () => {
  const refs = [db.doc("orders/audit-identity-one"), db.doc("orders/audit-identity-two")];
  for (const ref of refs) await ref.set({paymentStatus: "Aguardando confirmação", mercadoPagoOrderId: "ORIGINAL"});
  await Promise.all(refs.map(ref => savePixCreation(db, ref, {mercadoPagoOrderId: "CONFLICT"})));
  for (const ref of refs) {
    const audit = await db.collection("orderCompensationAudit").where("orderId", "==", ref.id).get();
    assert.equal(audit.size, 1); assert.equal(audit.docs[0].data().originalProviderId, "ORIGINAL");
  }
});
for (const terminal of ["canceled", "cancelled", "refunded"]) {
  test(`late creation cannot regress the ${terminal} provider state or its bound IDs`, async () => {
    const ref = db.doc(`orders/terminal-${terminal}`);
    const original = {status: "Cancelado", paymentStatus: "Aguardando confirmação", cancellationStatus: "cancelled",
      mercadoPagoOrderId: "ORIGINAL", mercadoPagoPaymentId: "ORIGINAL_PAYMENT",
      mercadoPagoStatus: terminal, mercadoPagoStatusDetail: "terminal", mercadoPagoPaymentStatus: terminal,
      mercadoPagoPaymentStatusDetail: "terminal"};
    await ref.set(original);
    await savePixCreation(db, ref, {mercadoPagoOrderId: null, mercadoPagoPaymentId: null,
      mercadoPagoStatus: "action_required", mercadoPagoStatusDetail: "pending", mercadoPagoPaymentStatus: "created"});
    const current = await get(ref);
    for (const [key, value] of Object.entries(original)) assert.deepEqual(current[key], value, key);
  });
}
