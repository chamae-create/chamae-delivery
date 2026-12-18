"use strict";
const {randomUUID} = require("node:crypto");
const {FieldValue} = require("firebase-admin/firestore");
const {serverClock} = require("./order-acceptance");
const {isCancelled, assertPurchasable} = require("./order-cancellation-state");
const {FirestoreErpCoordinator, digest, fail} = require("./erp-coordinator");
const {managed, productQuote, transportFor} = require("./erp-commercial-runtime");
const sagaRef = (db, id) => db.collection("erpOrderSagas").doc(id);
const isPlan = financial => financial?.erpPlan?.schemaVersion === 1;
function createErpCheckout(db, {prepareFinancial} = {}) {
  const now = () => serverClock.now();
  async function assertReserved(tx, orderRef, financial) {
    if (!isPlan(financial)) return;
    const doc = await tx.get(sagaRef(db, orderRef.id)), saga = doc.exists ? doc.data() : null;
    if (!saga || saga.planHash !== financial.erpPlan.planHash || saga.desired !== "reserve" || saga.state !== "reserved") fail("ERP_RESERVATION_PENDING", true);
  }
  async function ensureReserved(orderRef) {
    // Detection is not authorization. Keep digital orders on their original
    // transaction path; the positive ERP path re-reads everything atomically.
    const detection = await orderRef.get();
    if (!detection.exists) return;
    let found = false;
    for (const item of detection.data().itemsList || []) {
      if (typeof item?.id !== "string" || !item.id || item.id.includes("/")) continue;
      const p = await db.collection("products").doc(item.id).get();
      if (p.exists && managed(p.data())) {found = true; break;}
    }
    if (!found) return;
    const staged = await db.runTransaction(async tx => {
      const snapshot = await tx.get(orderRef); if (!snapshot.exists) return null;
      const order = snapshot.data();
      // A historical digital reservation must not enter a new ERP plan merely
      // because its product acquired a mapping. Keep the frozen legacy effect.
      if (order.stockModel !== "erp_physical_v03" &&
          ["reserved", "finalized", "released"].includes(order.stockReservationStatus)) return null;
      const items = Array.isArray(order.itemsList) ? order.itemsList : [];
      let count = 0;
      for (const item of items) {
        if (typeof item?.id !== "string" || !item.id || item.id.includes("/")) fail("ITEM_PEDIDO_INVALIDO");
        const product = await tx.get(db.collection("products").doc(item.id));
        if (product.exists && managed(product.data())) count++;
      }
      if (!count) return null;
      if (items.length > 10) fail("ERP_COHORT_TOO_LARGE");
      assertPurchasable(order);
      if (count !== items.length) fail("ERP_MIXED_ORDER_NOT_QUALIFIED");
      const financial = await prepareFinancial(tx, orderRef, order, true);
      if (order.paymentMethod !== "PIX" || order.splitPayment === true) fail("ERP_PAYMENT_METHOD_NOT_QUALIFIED");
      if (!isPlan(financial.dados)) fail("ERP_OFFICIAL_PLAN_REQUIRED");
      const ref = sagaRef(db, orderRef.id), doc = await tx.get(ref);
      if (doc.exists) {
        if (doc.data().planHash !== financial.dados.erpPlan.planHash) fail("ERP_ORDER_INTENT_CONFLICT");
        return true;
      }
      const plan = financial.dados.erpPlan;
      if (order.storeId != null && order.storeId !== plan.storeId) fail("ERP_ORDER_STORE_MISMATCH");
      const createdAt = new Date(now()).toISOString();
      const lines = plan.lines.map(line => ({...line, commands: Object.fromEntries(["RESERVE", "RELEASE", "COMMIT", "RESTOCK"].map(operation => {
        const eventId = digest([plan.storeId, orderRef.id, line.sourceProductId, operation]);
        return [operation, {eventId, storeId: plan.storeId, orderId: orderRef.id,
          chamaeProductId: line.productId, sourceProductId: line.sourceProductId, quantity: line.physicalQuantity,
          operation, createdAt, correlationId: orderRef.id,
          originalReserveEventId: operation === "RESERVE" ? null : digest([plan.storeId, orderRef.id, line.sourceProductId, "RESERVE"]),
          originalCommitEventId: operation === "RESTOCK" ? digest([plan.storeId, orderRef.id, line.sourceProductId, "COMMIT"]) : null}];
      })), receipts: {}}));
      if (financial.novo) {
        tx.set(financial.ref, financial.dados);
        if (financial.quoteRef) tx.update(financial.quoteRef, {orderId: orderRef.id});
      }
      tx.update(orderRef, {erpIntegrationStatus: "pending"});
      tx.create(ref, {schemaVersion: 1, orderId: orderRef.id, planHash: plan.planHash,
        targetFingerprint: plan.targetFingerprint, lines, state: "pending", desired: "reserve", leaseOwner: null, leaseUntilMs: 0});
      return true;
    });
    if (staged) {
      const state = await reconcile(orderRef.id, {allowReserve: true});
      if (state !== "reserved") fail(state === "rejected" ? "ERP_RESERVATION_REJECTED" : "ERP_RESERVATION_PENDING", state !== "rejected");
    }
  }
  async function requestTransitionInTx(tx, orderRef, order, financial, operation, context = {}) {
    if (!isPlan(financial)) return null;
    const ref = sagaRef(db, orderRef.id), doc = await tx.get(ref);
    const saga = doc.exists ? doc.data() : null;
    if (!saga || saga.planHash !== financial.erpPlan.planHash) fail("ERP_SAGA_MISSING_REVIEW_REQUIRED");
    if (operation === "cancel" && ["released", "rejected", "restocked"].includes(saga.state))
      return {state: saga.state, desired: saga.desired, stockAction: "erp_" + saga.state};
    if (operation === "commit" && (saga.desired === "cancel" || !["reserved", "committed"].includes(saga.state))) fail("ERP_RESERVATION_NOT_CONFIRMED");
    let restockApprovalReference = saga.restockApprovalReference || null;
    if (operation === "restock") {
      const proof = await tx.get(db.collection("erpReturnApprovals").doc(orderRef.id));
      const p = proof.exists ? proof.data() : null;
      if (saga.state !== "committed" && saga.state !== "restocked" || !p || p.schemaVersion !== 1 || p.sellable !== true ||
          p.orderId !== orderRef.id || !Number.isSafeInteger(p.validUntilMs) || p.validUntilMs <= now() ||
          !Number.isSafeInteger(p.returnRevision) || p.returnRevision < 0 || p.returnRevision !== context.returnRevision ||
          typeof p.evidenceReference !== "string" || !p.evidenceReference.trim()) fail("ERP_SELLABLE_RETURN_PROOF_REQUIRED");
      restockApprovalReference = context.requestId;
    }
    // A repeated paid event cannot reopen a cancelled saga or regress a terminal.
    const paidCancellation = operation === "cancel" && saga.desired !== "cancel" && (saga.state === "committed" || saga.desired === "commit" || order.paymentStatus === "Pago");
    const desired = paidCancellation ? "commit" : operation;
    tx.update(ref, {desired, restockApprovalReference});
    return {state: saga.state, desired, stockAction: paidCancellation ? "erp_committed_return_required" : "erp_" + operation + "_pending"};
  }
  async function reconcile(orderId, {allowReserve = false} = {}) {
    const ref = sagaRef(db, orderId), orderRef = db.collection("orders").doc(orderId), owner = randomUUID();
    const initial = await db.runTransaction(async tx => {
      const doc = await tx.get(ref); if (!doc.exists) return null;
      const saga = doc.data();
      if (saga.leaseOwner && saga.leaseUntilMs > now()) fail("ERP_ORDER_BUSY", true);
      tx.update(ref, {leaseOwner: owner, leaseUntilMs: now() + 120000}); return saga;
    });
    if (!initial) return null;
    const update = async change => db.runTransaction(async tx => {
      const doc = await tx.get(ref), current = doc.data();
      if (!current || current.leaseOwner !== owner || current.leaseUntilMs < now()) fail("ERP_ORDER_LEASE_LOST", true);
      tx.update(ref, change); return current;
    });
    try {
      const ports = await transportFor(db, now, initial.targetFingerprint);
      const coordinator = new FirestoreErpCoordinator(db, ports, now);
      let saga = (await ref.get()).data();
      const send = async (index, operation) => {
        const line = saga.lines[index];
        const ack = await coordinator.submit(line.commands[operation], {restockApprovalReference: operation === "RESTOCK" ? saga.restockApprovalReference : null});
        if (ack.retryable) fail("ERP_" + operation + "_PENDING", true);
        line.receipts[operation] = ack;
        await update({lines: saga.lines}); return ack;
      };
      if (saga.desired === "reserve") {
        for (let i = 0; i < saga.lines.length; i++) {
          const latestOrder = (await orderRef.get()).data();
          const latest = (await ref.get()).data();
          if (isCancelled(latestOrder) || latest.desired !== "reserve") {await update({desired: "cancel"}); break;}
          if (!saga.lines[i].receipts.RESERVE) {
            const command = saga.lines[i].commands.RESERVE;
            const existing = await db.collection("erpEventIntents").doc(digest([command.storeId, command.eventId])).get();
            if (!existing.exists) {
              if (!allowReserve) break;
              await db.runTransaction(async tx => {
                const currentOrder = await tx.get(orderRef);
                await prepareFinancial(tx, orderRef, currentOrder.data(), true);
              });
            }
          }
          const ack = saga.lines[i].receipts.RESERVE || await send(i, "RESERVE");
          if (!ack.ok) {
            if (ack.retryable) fail("ERP_RESERVATION_PENDING", true);
            await update({desired: "cancel", rejection: ack.code}); break;
          }
        }
      }
      saga = (await ref.get()).data();
      if (saga.desired === "cancel") {
        for (let i = 0; i < saga.lines.length; i++) {
          const line = saga.lines[i];
          if (!line.receipts.RESERVE) {
            const event = await db.collection("erpEventIntents").doc(digest([line.commands.RESERVE.storeId, line.commands.RESERVE.eventId])).get();
            if (!event.exists) continue; // Never start an unsent SKU during compensation.
            await send(i, "RESERVE"); // Recover an uncertain persisted intent first.
          }
          if (line.receipts.RESERVE?.ok) {
            const ack = line.receipts.RELEASE || await send(i, "RELEASE"); if (!ack.ok) fail("ERP_RELEASE_PENDING", true);
          }
        }
        await update({state: saga.rejection ? "rejected" : "released"});
      } else if (saga.desired === "commit" || saga.desired === "restock") {
        const operation = saga.desired === "commit" ? "COMMIT" : "RESTOCK";
        for (let i = 0; i < saga.lines.length; i++) {
          if (!saga.lines[i].receipts.RESERVE?.ok) fail("ERP_RESERVATION_NOT_CONFIRMED");
          const ack = saga.lines[i].receipts[operation] || await send(i, operation);
          if (!ack.ok) fail("ERP_" + operation + "_PENDING", true);
        }
        await update({state: operation === "COMMIT" ? "committed" : "restocked"});
      } else if (saga.desired === "reserve" && saga.lines.every(l => l.receipts.RESERVE?.ok)) await update({state: "reserved"});
      await project(orderRef, owner);
      return (await ref.get()).data().state;
    } catch (error) {
      await update({lastError: error.erpRetryable ? error.message : "ERP_RECONCILIATION_REQUIRED"}).catch(() => {});
      throw error;
    } finally {
      await db.runTransaction(async tx => {
        const doc = await tx.get(ref); if (doc.exists && doc.data().leaseOwner === owner) tx.update(ref, {leaseOwner: null, leaseUntilMs: 0});
      });
    }
  }
  async function project(orderRef, owner) {
    await db.runTransaction(async tx => {
      const doc = await tx.get(sagaRef(db, orderRef.id)), snapshot = await tx.get(orderRef);
      const compensation = await tx.get(db.collection("orderCompensations").doc(orderRef.id));
      const returned = await tx.get(db.collection("orderReturns").doc(orderRef.id));
      const saga = doc.data(), order = snapshot.data();
      if (!saga || !order || saga.leaseOwner !== owner) fail("ERP_ORDER_LEASE_LOST", true);
      const sales = [];
      if (saga.state === "committed" && saga.salesProjected !== true) for (const line of saga.lines) {
        const product = await tx.get(db.collection("products").doc(line.productId));
        if (product.exists) sales.push({ref: product.ref, quantity: line.quantity});
      }
      const terminal = ["committed", "released", "restocked"].includes(saga.state);
      // Never mutate products.stock or products.reservedStock for ERP orders.
      const patch = {erpIntegrationStatus: saga.state};
      if (saga.state === "reserved" && !isCancelled(order) && saga.desired === "reserve") Object.assign(patch,
        {stockReservationStatus: "reserved", stockReservedBy: "erp_coordinator_v1", stockReservationRequired: true, stockModel: "erp_physical_v03"});
      if (terminal) Object.assign(patch, {stockReservationStatus: saga.state === "committed" ? "finalized" : "released",
        stockProcessed: saga.state === "committed", stockProcessingStatus: saga.state === "committed" ? "processed" : "released",
        stockProcessedBy: "erp_coordinator_v1", stockFinalized: saga.state === "committed", stockReservationError: null, stockProcessingError: null});
      if (saga.state === "restocked") {
        patch.returnStatus = "restocked";
        if (order.returnStatus !== "restocked") patch.returnedAt = FieldValue.serverTimestamp();
      }
      if (terminal && compensation.exists) tx.update(compensation.ref, {inventoryState: saga.state,
        stockAction: "erp_" + saga.state, physicalAckConfirmed: true});
      if (terminal && compensation.exists && compensation.data().refundStatus === "not_required" && compensation.data().financialAction === "none") patch.compensationStatus = "not_required";
      if (saga.state === "restocked" && returned.exists) tx.update(returned.ref, {inventoryState: "restocked", physicalAckConfirmed: true});
      tx.update(orderRef, patch);
      for (const sale of sales) tx.update(sale.ref, {salesCount: FieldValue.increment(sale.quantity)});
      tx.update(doc.ref, {lastError: saga.rejection || null, ...(saga.state === "committed" ? {salesProjected: true} : {})});
    });
  }
  async function inventoryInTx(tx, orderRef, financial) {
    const doc = await tx.get(sagaRef(db, orderRef.id));
    if (!doc.exists || doc.data().planHash !== financial.erpPlan.planHash) fail("ERP_SAGA_MISSING_REVIEW_REQUIRED");
    const state = doc.data().state;
    return ["reserved", "committed", "released", "restocked"].includes(state) ? state : "pending";
  }
  async function syncTerminal(orderRef) {
    await db.runTransaction(async tx => {
      const order = await tx.get(orderRef), financial = await tx.get(db.collection("orderFinancials").doc(orderRef.id));
      if (!order.exists || !financial.exists || !isPlan(financial.data())) return;
      if (isCancelled(order.data())) await requestTransitionInTx(tx, orderRef, order.data(), financial.data(), "cancel");
    });
    return reconcile(orderRef.id);
  }
  function makePlan(quotes) {
    const first = quotes[0];
    if (quotes.some(q => q.storeId !== first.storeId || q.targetFingerprint !== first.targetFingerprint)) fail("ERP_COHORT_TARGET_CONFLICT");
    const lines = quotes.map(q => ({productId: q.productId, sourceProductId: q.sourceProductId,
      quantity: q.quantity, physicalQuantity: q.physicalQuantity, unitPriceCents: q.unitPriceCents, ruleVersion: q.ruleVersion}))
      .sort((a, b) => a.sourceProductId.localeCompare(b.sourceProductId));
    return {schemaVersion: 1, storeId: first.storeId, targetFingerprint: first.targetFingerprint, lines,
      planHash: digest([first.storeId, first.targetFingerprint, lines])};
  }
  return {ensureReserved, assertReserved, reconcile, requestTransitionInTx, inventoryInTx, syncTerminal, makePlan, isPlan,
    prepareProduct: (tx, product, quantity) => productQuote(tx, db, product, quantity, now())};
}
module.exports = {createErpCheckout, isPlan};
