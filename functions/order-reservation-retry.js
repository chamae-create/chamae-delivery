const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {authorize} = require("./courier-assignment");
const {isCancelled} = require("./order-cancellation-state");

const paymentMethods = new Set([
  "Dinheiro", "Maquininha", "Maquininha - Débito à vista",
  "Maquininha - Crédito à vista", "Pagamento dividido",
]);
const reviewStatuses = new Set([
  "Revisão financeira", "Revisão de estoque", "Erro de estoque",
]);

function canReprocess(order) {
  return !isCancelled(order) && order.pixRequested !== true &&
    paymentMethods.has(order.paymentMethod) &&
    !["reserved", "finalized", "released"].includes(order.stockReservationStatus) &&
    (order.splitPayment !== true || (Array.isArray(order.paymentParts) &&
      order.paymentParts.length > 0 && order.paymentParts.every((part) => part?.method === "Dinheiro"))) &&
    (reviewStatuses.has(order.status) || (order.status === "Novo" && (
      order.financialValidationStatus === "rejected" ||
      ["error", "requires_review"].includes(order.stockReservationStatus) ||
      Boolean(order.stockReservationError)
    )));
}

/** Creates the authorized retry callable with the original reservation transaction.
 * @param {Object} db Firestore instance.
 * @param {Function} reserve Existing transactional reservation.
 * @param {Function} checkEligibility Existing customer eligibility check.
 * @return {Function} Callable.
 */
function createReservationRetry(db, reserve, checkEligibility) {
  return onCall({region: "southamerica-east1"}, async (request) => {
    const actorUid = authorize(request, ["operations_admin", "superadmin", "attendant"]);
    const orderId = request.data?.orderId;
    if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
      throw new HttpsError("invalid-argument", "Pedido inválido.");
    }

    const orderRef = db.collection("orders").doc(orderId);
    let result;
    try {
      result = await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(orderRef);
        if (!snapshot.exists) throw new HttpsError("not-found", "Pedido não encontrado.");
        const order = snapshot.data();
        if (order.status === "Novo" && order.stockReservationStatus === "reserved" &&
            order.financialValidationStatus === "validated") return {reserved: true};
        if (!canReprocess(order)) {
          throw new HttpsError("failed-precondition", "Este pedido não aceita reprocessamento da reserva.");
        }
        await checkEligibility(transaction, db, order);
        return reserve(transaction, orderRef, orderId, order.paymentMethod, actorUid);
      });
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      if (error.financeiro) throw new HttpsError("failed-precondition", error.message);
      console.error("Falha ao reprocessar reserva", {orderId, code: error.code || "unknown"});
      throw new HttpsError("internal", "Não foi possível reprocessar a reserva. Tente novamente.");
    }

    if (result?.failure) throw new HttpsError("failed-precondition", result.failure);
    if (!result?.reserved) throw new HttpsError("failed-precondition", "A reserva ainda está pendente.");
    return {reserved: true};
  });
}

module.exports = {createReservationRetry};
