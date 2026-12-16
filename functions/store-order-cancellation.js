const {createHash} = require("node:crypto");
const {FieldValue} = require("firebase-admin/firestore");
const {HttpsError} = require("firebase-functions/v2/https");
const {authorize} = require("./courier-assignment");

const reasons = new Set([
  "OUT_OF_STOCK", "NO_COURIER", "ADDRESS_UNAVAILABLE", "CUSTOMER_REQUEST", "STORE_OPERATIONS", "OTHER",
]);
const activeOfferStatuses = new Set(["open", "offered", "pending", "accepted"]);

function storeCancellationInput(request) {
  const actorUid = authorize(request, ["operations_admin", "superadmin", "attendant"]);
  const {orderId, reasonCode, reasonMessage} = request.data || {};
  const reason = typeof reasonMessage === "string" ? reasonMessage.trim() : "";
  if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(orderId) ||
      !reasons.has(reasonCode) || reason.length < 10 || reason.length > 500) {
    throw new HttpsError("invalid-argument", "Informe o pedido e a mensagem do cancelamento.");
  }
  const token = request.auth.token;
  return {orderId, actorUid, reason, reasonCode, storeCancellation: true,
    privileged: (Array.isArray(token.roles) && token.roles.includes("superadmin")) || token.role === "superadmin",
    requestId: createHash("sha256").update(JSON.stringify([orderId, reasonCode, reason])).digest("hex"),
    senderName: typeof token.attendantName === "string" ? token.attendantName.trim().slice(0, 80) : ""};
}

function activeOrderId(value) {
  return typeof value === "string" ? value : value?.orderId || value?.documentId || value?.orderDocumentId;
}

async function prepareStoreCancellation(tx, db, orderRef, order, command) {
  const {orderId, actorUid, reasonCode, reason, senderName} = command;
  if (typeof order.customerUid !== "string" || !order.customerUid || order.customerUid.includes("/") ||
      order.personalDataRedactedAt) {
    throw new HttpsError("failed-precondition", "O pedido está sem um chat de cliente disponível.");
  }

  const chatRef = db.collection("orderChats").doc(orderId);
  const lockRef = db.collection("customerActiveOrders").doc(order.customerUid);
  const userRef = db.collection("users").doc(order.customerUid);
  const [chat, lock, user, offers] = await Promise.all([
    tx.get(chatRef), tx.get(lockRef), tx.get(userRef),
    tx.get(db.collection("courierOffers").where("orderId", "==", orderId).limit(101)),
  ]);
  if (offers.docs.length > 100) {
    throw new HttpsError("failed-precondition", "O pedido tem ofertas demais para cancelamento automático.");
  }
  const messageId = "store_cancellation";
  const message = {senderType: "merchant", senderUid: actorUid,
    ...(senderName ? {senderName} : {}), kind: "store_cancellation", text: reason};
  const userFields = user.exists ? user.data() : {};
  const clear = Object.fromEntries(["activeOrder", "activeOrderId", "activeOrderDocumentId", "currentOrderId"]
      .filter((field) => activeOrderId(userFields[field]) === orderId)
      .map((field) => [field, FieldValue.delete()]));

  return {
    fields: {cancelReasonCode: reasonCode, cancelReasonText: reason, canceledBy: actorUid,
      canceledAt: FieldValue.serverTimestamp(), ...(order.courierDispatchState ? {courierDispatchState: "cancelled"} : {})},
    write(stamp) {
      const payload = {...message, createdAt: stamp};
      tx.create(chatRef.collection("messages").doc(messageId), payload);
      tx.set(orderRef.collection("messages").doc(messageId), payload);
      tx.set(chatRef, {orderId, customerUid: order.customerUid, status: "closed", closedAt: stamp,
        lastMessageAt: stamp, lastSenderType: "merchant", lastMessageText: reason.slice(0, 180),
        unreadMerchant: 0, unreadCustomer: FieldValue.increment(1), ...(chat.exists ? {} : {createdAt: stamp})}, {merge: true});
      for (const offer of offers.docs) {
        if (activeOfferStatuses.has(offer.data().status)) {
          tx.update(offer.ref, {status: "cancelled", cancelReasonCode: reasonCode, closedAt: stamp, updatedAt: stamp});
        }
      }
      if (lock.exists && activeOrderId(lock.data()) === orderId) tx.delete(lockRef);
      if (Object.keys(clear).length) tx.update(userRef, clear);
    },
  };
}

module.exports = {storeCancellationInput, prepareStoreCancellation};
