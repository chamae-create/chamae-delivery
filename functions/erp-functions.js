"use strict";
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {authorize} = require("./courier-assignment");
const {assertEnvironment, managed} = require("./erp-commercial-runtime");
const {isCancelled} = require("./order-cancellation-state");
function createErpFunctions(db, checkout, retryCheckout, retryOptions) {
  async function authorized(request) {
    assertEnvironment(db);
    const uid = authorize(request, ["operations_admin", "superadmin"]);
    if (!request.data || Object.keys(request.data).join(",") !== "orderId" ||
        typeof request.data.orderId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(request.data.orderId))
      throw new HttpsError("invalid-argument", "Informe um pedido.");
    if ((await db.collection("couriers").doc(uid).get()).exists) throw new HttpsError("permission-denied", "Perfil sem permissão.");
    return db.collection("orders").doc(request.data.orderId);
  }
  return {
    chamaeStatusIntegracaoErp: onCall({region: "southamerica-east1"}, async request => {
      const ref = await authorized(request);
      const doc = await db.collection("erpOrderSagas").doc(ref.id).get();
      if (!doc.exists) return {orderId: ref.id, state: "not_started", commercialAcceptance: false};
      const s = doc.data();
      return {orderId: ref.id, state: s.state, desired: s.desired, lastError: s.lastError || null, commercialAcceptance: false};
    }),
    chamaeRetomarIntegracaoErp: onCall({region: "southamerica-east1", ...retryOptions}, async request => {
      const ref = await authorized(request), snapshot = await ref.get();
      if (!snapshot.exists) throw new HttpsError("not-found", "Pedido não encontrado.");
      const order = snapshot.data();
      if (isCancelled(order)) return {orderId: ref.id, state: await checkout.syncTerminal(ref)};
      if (order.paymentStatus === "Pago") return {orderId: ref.id, state: await checkout.reconcile(ref.id)};
      let count = 0;
      for (const item of order.itemsList || []) {
        const p = await db.collection("products").doc(item.id).get(); if (p.exists && managed(p.data())) count++;
      }
      if (!count) throw new HttpsError("failed-precondition", "Pedido sem integração ERP.");
      await checkout.ensureReserved(ref);
      await retryCheckout(ref);
      return {orderId: ref.id, state: "reserved"};
    }),
  };
}
module.exports = {createErpFunctions};
