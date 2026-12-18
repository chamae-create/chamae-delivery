const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const {assertFails} = require("@firebase/rules-unit-testing");
const {doc, setDoc} = require("firebase/firestore");
const {createFixture, row} = require("./erp-integration-fixture");
const {createErpCheckout} = require("../erp-checkout");
const {serverClock} = require("../order-acceptance");
const {FirestoreErpCoordinator, digest} = require("../erp-coordinator");
const {registerEmulatorTransport} = require("../erp-commercial-runtime");
const {createCloneTransport} = require("../erp-clone-transport");
const {restrictedProductIds} = require("../catalog-commercial-registry.json");
let f;
before(async () => {f = await createFixture();});
after(async () => {if (f) await f.close();});
const saga = item => f.read("erpOrderSagas/" + item.id);
const postsFor = item => f.posts.filter(p => p.request.external_reference === item.id);
test("native writer qualification is required before any reservation or PIX", async () => {
  for (const change of [proof => {delete proof.sharedStock;},
    proof => {proof.sharedStock.writers = ["erp-checkout"];},
    proof => {proof.sharedStock.cases["last-unit-native-vs-online"].result = "failed";},
    proof => {proof.sharedStock.cases["restart-replay"].evidenceSha256 = "unproven";}]) {
    const item = await f.seed();
    const oldHash = item.commercial.transport.qualificationEvidenceSha256;
    const {payload} = await f.read("erpEvidence/" + oldHash);
    change(payload); const hash = digest(payload);
    await f.db.doc("erpEvidence/" + hash).set({payload});
    await f.db.doc("erpCommercialPolicies/current").update({"transport.qualificationEvidenceSha256": hash});
    await f.start(item);
    assert.equal(postsFor(item).length, 0);
    assert.equal(f.executions.filter(command => command.orderId === item.id).length, 0);
    assert.equal(f.stock(item.products[0]), 20);
    assert.equal((await f.read(item.ref)).stockReservationStatus === "reserved", false);
  }
});
test("explicit product or order from another store blocks ERP before Oracle or PIX", async () => {
  for (const field of ["product", "order"]) {
    const item = await f.seed();
    const ref = field === "product" ? f.db.doc("products/" + item.products[0].productId) : item.ref;
    await ref.update({storeId: "unrelated-store"});
    await f.start(item);
    assert.equal(postsFor(item).length, 0);
    assert.equal(f.executions.filter(command => command.orderId === item.id).length, 0);
    assert.equal(f.stock(item.products[0]), 20);
  }
});
test("actual PIX handler reserves physically before PSP; frozen official total, stable key and no second Firebase deduction", async () => {
  const item = await f.seed(); await f.start(item);
  const order = await f.read(item.ref), financial = await f.read("orderFinancials/" + item.id);
  assert.ok(order.mercadoPagoOrderId); assert.equal(order.stockReservationStatus, "reserved");
  assert.equal(financial.totalBRL, 70); assert.equal(financial.erpPlan.lines[0].physicalQuantity, 3);
  assert.equal(f.stock(item.products[0]), 17);
  assert.equal((await f.read("products/" + item.products[0].productId)).stock, 20);
  assert.equal((await f.read("products/" + item.products[0].productId)).reservedStock, 0);
  await f.start(item); assert.equal(postsFor(item).length, 1);
  assert.equal(postsFor(item)[0].idempotencyKey, financial.pixIdempotencyKey);
});
test("checkout consumes ODP.NET invariant strings with the existing approval and stock provenance", async () => {
  const item = await f.seed();
  const ref = f.db.doc("erpPriceSources/" + item.products[0].productId);
  const source = await f.read(ref);
  Object.assign(source.row, {PRO_VALOR: "20", PRO_PROMO: "18", PRO_ESTOQUE: "20"});
  source.rowSha256 = digest(source.row); await ref.set(source);
  await f.start(item);
  assert.equal(postsFor(item).length, 1);
  assert.equal(f.stock(item.products[0]), 17);
  assert.equal((await f.read("orderFinancials/" + item.id)).totalBRL, 70);
});
test("actual authenticated payment webhook persists COMMIT, preserves physical delta zero and handles replay", async () => {
  const item = await f.seed(); await f.start(item);
  assert.equal((await f.notify(item)).code, 200);
  const before = await f.read(item.ref);
  assert.equal(before.paymentStatus, "Pago"); assert.equal(before.stockProcessed, true);
  assert.equal((await saga(item)).state, "committed"); assert.equal(f.stock(item.products[0]), 17);
  assert.equal((await f.notify(item)).code, 200);
  assert.equal(f.executions.filter(c => c.orderId === item.id && c.operation === "COMMIT").length, 1);
});
test("second SKU native rejection compensates first SKU relatively once and never calls PSP", async () => {
  const item = await f.seed({skus: 2});
  f.oracle.externalAdjustment(-20, item.products[1].code, "synthetic-store");
  await f.start(item);
  assert.equal(postsFor(item).length, 0); assert.equal((await saga(item)).state, "rejected");
  assert.equal(f.stock(item.products[0]), 20); assert.equal(f.stock(item.products[1]), 0);
  await assert.rejects(f.retry(item), /ERP_RESERVATION_REJECTED/);
  assert.equal(f.stock(item.products[0]), 20);
});
test("lost ACK after native commit survives new coordinator and retry of real automatic PIX", async () => {
  const item = await f.seed(); let lost = false;
  f.setFault(async c => {if (c.orderId === item.id && c.operation === "RESERVE" && !lost) {lost = true; throw Error("LOCAL_LOST_ACK");}});
  await f.start(item); f.setFault(null);
  assert.equal(postsFor(item).length, 0); assert.equal(f.stock(item.products[0]), 17);
  const restart = createErpCheckout(f.db);
  assert.equal(await restart.reconcile(item.id), "reserved");
  await f.retry(item);
  assert.equal(postsFor(item).length, 1); assert.equal(f.stock(item.products[0]), 17);
  assert.equal(f.executions.filter(c => c.orderId === item.id && c.operation === "RESERVE").length, 1);
});
test("concurrent orders sharing the last units get exactly one physical reservation", async () => {
  const a = await f.seed({stock: 3}), b = await f.seed({stock: 3, existingProducts: a.products});
  await Promise.all([f.start(a), f.start(b)]);
  assert.equal(postsFor(a).length + postsFor(b).length, 1);
  assert.equal(f.stock(a.products[0]), 0);
  assert.deepEqual([(await saga(a)).state, (await saga(b)).state].sort(), ["rejected", "reserved"]);
});
test("duplicate concurrent trigger preserves the same reserve intent and PSP idempotency key", async () => {
  const item = await f.seed(); await Promise.all([f.start(item), f.start(item)]);
  await f.retry(item);
  assert.equal(f.stock(item.products[0]), 17);
  assert.equal(f.executions.filter(c => c.orderId === item.id && c.operation === "RESERVE").length, 1);
  assert.equal(new Set(postsFor(item).map(p => p.idempotencyKey)).size, 1);
});
test("actual admin cancellation during reserve prevents PSP and never starts an unsent second SKU", async () => {
  const item = await f.seed({skus: 2}); let cancelled = false;
  f.setFault(async c => {if (c.orderId === item.id && c.operation === "RESERVE" && !cancelled) {cancelled = true; await f.compensate(item);}});
  await f.start(item); f.setFault(null);
  assert.equal((await f.read(item.ref)).status, "Cancelado"); assert.equal(postsFor(item).length, 0);
  assert.equal(f.stock(item.products[0]), 20); assert.equal(f.stock(item.products[1]), 20);
  assert.equal(f.executions.filter(c => c.orderId === item.id && c.operation === "RESERVE").length, 1);
});
test("cancellation and provider expiry use existing compensation and recover lost RELEASE ACK", async () => {
  const item = await f.seed(); await f.start(item); let lost = false;
  f.setFault(async c => {if (c.orderId === item.id && c.operation === "RELEASE" && !lost) {lost = true; throw Error("LOCAL_LOST_ACK");}});
  assert.equal((await f.notify(item, "canceled", "expired")).code, 200); f.setFault(null);
  assert.equal((await f.read(item.ref)).status, "Cancelado"); assert.equal(f.stock(item.products[0]), 20);
  await f.retry(item); await f.compensate(item);
  assert.equal((await saga(item)).state, "released");
  assert.equal(f.executions.filter(c => c.orderId === item.id && c.operation === "RELEASE").length, 1);
  assert.equal((await f.read("orderCompensations/" + item.id)).physicalAckConfirmed, true);
});
test("paid cancellation requires proven sellable return, RESTOCK once; terminal sync cannot reopen it", async () => {
  const item = await f.seed(); await f.start(item); await f.notify(item); await f.compensate(item);
  assert.equal(f.stock(item.products[0]), 17);
  await assert.rejects(f.compensate(item, "restock"), /INTACT_AUTHORIZED_RETURN_REQUIRED/);
  await f.db.doc("orderDeliveryIncidents/" + item.id).set({schemaVersion: 1, revision: 0, phase: "returned", returnCondition: "intact",
    returnAuthorized: true, returnedAt: new Date(), returnedBy: "LOCAL_FIXTURE_ONLY"});
  await f.db.doc("erpReturnApprovals/" + item.id).set({schemaVersion: 1, orderId: item.id, sellable: true, returnRevision: 0,
    evidenceReference: "LOCAL_FIXTURE_ONLY", validUntilMs: Date.now() + 3600000});
  await f.compensate(item, "restock"); await f.compensate(item, "restock");
  assert.equal(f.stock(item.products[0]), 20); assert.equal((await saga(item)).state, "restocked");
  await createErpCheckout(f.db).syncTerminal(item.ref);
  assert.equal((await saga(item)).state, "restocked");
  assert.equal((await f.read(item.ref)).returnStatus, "restocked");
});
test("malformed sellable return approval cannot authorize physical RESTOCK", async () => {
  const item = await f.seed(); await f.start(item); await f.notify(item); await f.compensate(item);
  await f.db.doc("orderDeliveryIncidents/" + item.id).set({schemaVersion: 1, revision: 0, phase: "returned", returnCondition: "intact",
    returnAuthorized: true, returnedAt: new Date(), returnedBy: "LOCAL_FIXTURE_ONLY"});
  const valid = {schemaVersion: 1, orderId: item.id, sellable: true, returnRevision: 0,
    evidenceReference: "LOCAL_FIXTURE_ONLY", validUntilMs: serverClock.now() + 3600000};
  for (const change of [p => {delete p.validUntilMs;}, p => {p.validUntilMs = "tomorrow";},
    p => {p.validUntilMs = String(valid.validUntilMs);}, p => {p.validUntilMs = NaN;},
    p => {p.validUntilMs = Infinity;}, p => {p.validUntilMs = serverClock.now();},
    p => {p.returnRevision = "0";}, p => {p.evidenceReference = "   ";}]) {
    const proof = {...valid}; change(proof);
    await f.db.doc("erpReturnApprovals/" + item.id).set(proof);
    await assert.rejects(f.compensate(item, "restock"), /ERP_SELLABLE_RETURN_PROOF_REQUIRED/,
        "Rejected approval: " + JSON.stringify(proof));
    assert.equal(f.stock(item.products[0]), 17);
    assert.equal((await saga(item)).state, "committed");
    assert.equal(f.executions.filter(c => c.orderId === item.id && c.operation === "RESTOCK").length, 0);
    assert.equal((await f.db.doc("orderReturns/" + item.id).get()).exists, false);
  }
  await f.db.doc("erpReturnApprovals/" + item.id).set(valid);
  await f.compensate(item, "restock"); await f.compensate(item, "restock");
  assert.equal(f.stock(item.products[0]), 20);
  assert.equal(f.executions.filter(c => c.orderId === item.id && c.operation === "RESTOCK").length, 1);
});

test("late paid webhook after release records refund obligation without COMMIT or new debit", async () => {
  const item = await f.seed(); await f.start(item); await f.compensate(item);
  assert.equal((await f.notify(item)).code, 200);
  assert.equal((await f.read(item.ref)).paymentStatus, "Pago"); assert.equal(f.stock(item.products[0]), 20);
  await createErpCheckout(f.db).syncTerminal(item.ref);
  assert.equal((await saga(item)).state, "released");
  assert.equal(f.executions.filter(c => c.orderId === item.id && c.operation === "COMMIT").length, 0);
});
for (const [label, mutate] of [
  ["commercial authorization absent", async () => f.db.doc("erpCommercialPolicies/current").delete()],
  ["transport qualification absent", async i => f.db.doc("erpEvidence/" + i.commercial.transport.qualificationEvidenceSha256).delete()],
  ["unproven price", async i => f.db.doc("erpPriceSources/" + i.products[0].productId).delete()],
  ["origin absent", async i => f.db.doc("products/" + i.products[0].productId).update({source: "digital"})],
  ["stale Oracle read", async i => f.db.doc("grancheffStockObservations/" + i.products[0].key).update({observedAtMs: 1})],
  ["negative balance", async i => f.db.doc("products/" + i.products[0].productId).update({stock: -7})],
  ["existing local reservation", async i => f.db.doc("products/" + i.products[0].productId).update({reservedStock: 1})],
]) test("real checkout fails closed before effects: " + label, async () => {
  const item = await f.seed(), before = f.executions.length; await mutate(item); await f.start(item);
  assert.equal(postsFor(item).length, 0); assert.equal(f.executions.length, before);
  assert.equal((await item.ref.get()).data().stockProcessed === true, false);
});
test("clients and panel claims cannot manufacture policy, evidence, ledger, saga, price or return proofs", async () => {
  const sdk = f.env.authenticatedContext("local-panel", {roles: ["operations_admin", "superadmin"]}).firestore();
  for (const collection of ["erpCommercialPolicies", "erpEvidence", "erpEventIntents", "erpOrderSagas", "erpPriceSources", "erpReturnApprovals"])
    await assertFails(setDoc(doc(sdk, collection, "forged"), {enabled: true}));
});
test("92 immutable IDs reject before any ERP event or transport; production cannot register a local port", async () => {
  const ports = {execute: () => assert.fail("must not execute"), readEvent: () => assert.fail("must not read")};
  const coordinator = new FirestoreErpCoordinator(f.db, ports);
  for (const chamaeProductId of restrictedProductIds) await assert.rejects(coordinator.submit({eventId: digest(chamaeProductId), storeId: "synthetic-store", orderId: "restricted-attempt",
    chamaeProductId, sourceProductId: "501", quantity: 1, operation: "RESERVE", createdAt: new Date().toISOString(), correlationId: "local-only", originalReserveEventId: null, originalCommitEventId: null}), /BLOQUEADO/);
  assert.throws(() => registerEmulatorTransport({projectId: "chamae-delivery"}, ports), /LOCAL_PORT_REJECTED/);
  assert.throws(() => createCloneTransport({endpoint: "https://production.run.app"}), /TRANSPORT_UNPROVEN/);
});
test("historical retryable negative ACK is re-evaluated with the same event after its prerequisite", async () => {
  const item = await f.seed(), p = item.products[0];
  const reserve = {eventId: digest([item.id, "reserve-direct"]), storeId: "synthetic-store", orderId: item.id,
    chamaeProductId: p.productId, sourceProductId: p.code, quantity: 1, operation: "RESERVE", createdAt: new Date().toISOString(),
    correlationId: item.id, originalReserveEventId: null, originalCommitEventId: null};
  const release = {...reserve, eventId: digest([item.id, "release-direct"]), operation: "RELEASE", originalReserveEventId: reserve.eventId};
  const ports = {readEvent: async c => {const found = f.oracle.db.prepare("SELECT receipt FROM events WHERE event_id=?").get(c.eventId); return found ? row(JSON.parse(found.receipt)) : null;},
    execute: async c => row(f.oracle.execute(c))};
  const worker = new FirestoreErpCoordinator(f.db, ports);
  assert.equal((await worker.submit(release)).retryable, true);
  await worker.submit(reserve);
  assert.equal((await worker.submit(release)).ok, true); assert.equal(f.stock(p), 20);
  assert.equal((await worker.submit(release)).ok, true); assert.equal(f.stock(p), 20);
});
test("rejected RELEASE remains pending across retries and never manufactures a released state", async () => {
  const item = await f.seed(); await f.start(item);
  const s = await saga(item); f.oracle.execute(s.lines[0].commands.COMMIT);
  assert.equal((await f.compensate(item)).erpPending, true);
  await assert.rejects(f.retry(item), /ERP_RELEASE_PENDING/);
  assert.equal((await saga(item)).state, "reserved"); assert.equal(f.stock(item.products[0]), 17);
  assert.notEqual((await f.read("orderCompensations/" + item.id)).physicalAckConfirmed, true);
});
test("commercial price revocation blocks new sales but does not block authorized RELEASE recovery", async () => {
  const item = await f.seed(); await f.start(item);
  await f.db.doc("erpCommercialPolicies/current").update({enabled: false});
  await f.db.doc("erpEvidence/" + item.commercial.priceUnitEvidenceSha256).delete();
  await f.compensate(item);
  assert.equal((await saga(item)).state, "released"); assert.equal(f.stock(item.products[0]), 20);
});
test("stale lease owner cannot overwrite a receipt recovered by a new worker", async () => {
  const item = await f.seed(), p = item.products[0]; let clock = 1000, entered, finish;
  const ready = new Promise(resolve => {entered = resolve;});
  const barrier = new Promise(resolve => {finish = resolve;});
  const command = {eventId: digest([item.id, "fencing"]), storeId: "synthetic-store", orderId: item.id,
    chamaeProductId: p.productId, sourceProductId: p.code, quantity: 1, operation: "RESERVE", createdAt: new Date().toISOString(),
    correlationId: item.id, originalReserveEventId: null, originalCommitEventId: null};
  const readEvent = async c => {const found = f.oracle.db.prepare("SELECT receipt FROM events WHERE event_id=?").get(c.eventId); return found ? row(JSON.parse(found.receipt)) : null;};
  const first = new FirestoreErpCoordinator(f.db, {readEvent, execute: async c => {const result = row(f.oracle.execute(c)); entered(); await barrier; return result;}}, () => clock);
  const pending = first.submit(command); pending.catch(() => {}); await ready;
  const next = new FirestoreErpCoordinator(f.db, {readEvent, execute: () => assert.fail("must recover durable receipt")}, () => clock);
  await assert.rejects(next.submit(command), /ERP_EVENT_BUSY/);
  clock += 60001; assert.equal((await next.submit(command)).ok, true); finish();
  await assert.rejects(pending, /ERP_EVENT_LEASE_LOST/);
  assert.equal(f.stock(p), 19); assert.equal((await next.submit(command)).ok, true);
});
