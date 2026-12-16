const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {createHash} = require("node:crypto");
const {onDocumentUpdated, onDocumentCreated} = require("firebase-functions/v2/firestore");
const {courierAlertPayload} = require("./courier-notifications");
const {FieldValue} = require("firebase-admin/firestore");
const {getMessaging} = require("firebase-admin/messaging");

const ALLOWED_PLATFORMS = new Set(["ios", "android", "web"]);

/** Normalizes order status for comparison across variants.
 * @param {*} raw Status string.
 * @return {string} Normalized status key.
 */
function normalizeStatusKey(raw) {
  if (typeof raw !== "string") return "";
  return raw
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
}

/** Builds notification title/body for supported order status transitions.
 * @param {string} status New status label.
 * @param {string} orderId Document ID.
 * @param {*} friendlyId Optional human-readable code (e.g. #CH-...).
 * @return {?{key: string, title: string, body: string}} Notification payload or null.
 */
function buildOrderStatusNotification(status, orderId, friendlyId) {
  const key = normalizeStatusKey(status);
  const code = typeof friendlyId === "string" && friendlyId.trim() ?
    friendlyId.trim() :
    `#${String(orderId || "").slice(0, 8).toUpperCase()}`;

  if (key === "em separacao" || key === "em preparacao") {
    return {
      key: "separacao",
      title: `Pedido ${code} em separação`,
      body: "Sua solicitação foi aceita e já está sendo preparada na Pit Stop V8.",
    };
  }
  if (key === "saiu para entrega" || key === "em entrega") {
    return {
      key: "saiu_para_entrega",
      title: `Pedido ${code} saiu para entrega`,
      body: "O entregador já está a caminho do seu endereço.",
    };
  }
  if (key === "concluido" || key === "entregue" || key === "delivered") {
    return {
      key: "entregue",
      title: `Pedido ${code} entregue`,
      body: "Entrega confirmada. Obrigado por pedir no Chamaê Delivery!",
    };
  }
  if (key === "cancelado" || key === "cancelada") {
    return {
      key: "cancelado",
      title: `Pedido ${code} cancelado`,
      body: "Seu pedido foi cancelado. Abra o aplicativo para conferir os detalhes.",
    };
  }
  return null;
}

function orderStatusValue(order) {
  return [order.status, order.orderStatus, order.fulfillmentStatus]
      .find((value) => typeof value === "string" && value.trim())?.trim() || "";
}

function customerAlertPayload({title, body}, data) {
  return {
    notification: {title, body},
    data,
    android: {priority: "high", notification: {channelId: "chamae_orders_high", sound: "default"}},
    apns: {
      headers: {"apns-priority": "10", "apns-push-type": "alert"},
      payload: {aps: {alert: {title, body}, sound: "default", badge: 1, "content-available": 1}},
    },
  };
}

async function claimOrderStatusPush(db, event, orderId, stage) {
  if (!event.id) return true;
  const key = createHash("sha256").update(JSON.stringify([event.id, orderId, stage])).digest("hex");
  const receipt = db.collection("customerOrderStatusPushReceipts").doc(key);
  try {
    await receipt.create({orderId, stage, attemptedAt: FieldValue.serverTimestamp()});
    return true;
  } catch (error) {
    if (error.code === 6 || error.code === "already-exists") return false;
    throw error;
  }
}

/** Extracts valid unique FCM tokens from user and profile documents.
 * @param {Array<Object|undefined>} docs Snapshots or plain objects.
 * @return {string[]} Unique FCM registration tokens.
 */
function collectCustomerTokens(docs) {
  const seen = new Set();
  for (const doc of docs) {
    if (!doc || typeof doc !== "object") continue;
    if (typeof doc.fcmToken === "string" && doc.fcmToken.trim()) {
      seen.add(doc.fcmToken.trim());
    }
    if (Array.isArray(doc.fcmTokens)) {
      for (const token of doc.fcmTokens) {
        if (typeof token === "string" && token.trim()) {
          seen.add(token.trim());
        }
      }
    }
  }
  return Array.from(seen);
}

/** Validates caller auth and registers/updates a customer's FCM token.
 * @param {Object} db Firestore Admin SDK.
 * @param {Object} request CallableRequest.
 * @return {Promise<{registered: boolean, platform: string}>} Status.
 */
async function registerCustomerPushToken(db, request) {
  const auth = request.auth;
  const firebaseInfo = auth && auth.token && auth.token.firebase;
  if (!auth || typeof auth.uid !== "string" || !auth.uid ||
      (firebaseInfo && firebaseInfo.sign_in_provider === "anonymous")) {
    throw new HttpsError("unauthenticated", "Entre para ativar notificações.");
  }
  const data = request.data || {};
  const token = typeof data.token === "string" ? data.token.trim() : "";
  const platform = typeof data.platform === "string" ?
    data.platform.trim().toLowerCase() : "";

  if (token.length < 20 || token.length > 4096) {
    throw new HttpsError("invalid-argument", "Token de notificação inválido.");
  }
  if (!ALLOWED_PLATFORMS.has(platform)) {
    throw new HttpsError("invalid-argument", "Plataforma inválida.");
  }

  const uid = auth.uid;
  const payload = {
    fcmToken: token,
    fcmTokens: FieldValue.arrayUnion(token),
    fcmPlatform: platform,
    fcmTokenUpdatedAt: FieldValue.serverTimestamp(),
  };

  await Promise.all([
    db.collection("users").doc(uid).set(payload, {merge: true}),
    db.collection("customerProfiles").doc(uid).set(payload, {merge: true}),
  ]);

  return {registered: true, platform};
}

/** Sends FCM push when an order status moves to a tracked milestone.
 * @param {Object} db Firestore Admin SDK.
 * @param {Object} event DocumentUpdated event.
 * @param {?Object} messaging Optional messaging client for testing.
 * @return {Promise<{sent: number, failed: number, reason?: string}>} Result.
 */
async function notifyOrderStatusChange(db, event, messaging = null) {
  const change = event && event.data;
  if (!change || !change.after || !change.after.exists) {
    return {sent: 0, failed: 0, reason: "no_snapshot"};
  }
  const before = change.before && change.before.exists ?
    (change.before.data() || {}) : {};
  const after = change.after.data() || {};

  const prevStatus = normalizeStatusKey(orderStatusValue(before));
  const nextStatusRaw = orderStatusValue(after);
  const nextStatus = normalizeStatusKey(nextStatusRaw);
  if (!nextStatus || prevStatus === nextStatus) {
    return {sent: 0, failed: 0, reason: "status_unchanged"};
  }

  const orderId = (event.params && event.params.orderId) || change.after.id || "";
  const friendlyId = after.displayOrderId || after.id;
  const messageContent = buildOrderStatusNotification(
      nextStatusRaw, orderId, friendlyId);
  if (!messageContent) {
    return {sent: 0, failed: 0, reason: "untracked_status"};
  }
  const previousMilestone = buildOrderStatusNotification(prevStatus, orderId, before.id);
  if (previousMilestone?.key === messageContent.key) {
    return {sent: 0, failed: 0, reason: "status_unchanged"};
  }

  const customerUid = typeof after.customerUid === "string" ?
    after.customerUid.trim() : "";
  if (!customerUid) {
    return {sent: 0, failed: 0, reason: "missing_customer_uid"};
  }

  const [userSnap, profileSnap] = await Promise.all([
    db.collection("users").doc(customerUid).get(),
    db.collection("customerProfiles").doc(customerUid).get(),
  ]);
  const tokens = collectCustomerTokens([
    userSnap.exists ? userSnap.data() : null,
    profileSnap.exists ? profileSnap.data() : null,
  ]);
  if (tokens.length === 0) {
    if (!messaging) console.info("Order status push skipped", {orderId, stage: messageContent.key, reason: "no_tokens"});
    return {sent: 0, failed: 0, reason: "no_tokens"};
  }

  if (!await claimOrderStatusPush(db, event, orderId, messageContent.key)) {
    return {sent: 0, failed: 0, reason: "duplicate_event"};
  }
  const sender = messaging || getMessaging();
  const cancellationReason = messageContent.key === "cancelado" && typeof after.cancelReasonText === "string" ?
    after.cancelReasonText.trim().slice(0, 500) : "";
  const payload = {
    tokens,
    ...customerAlertPayload(cancellationReason ? {...messageContent, body: cancellationReason} : messageContent, {
      type: "order_status",
      orderId: String(orderId),
      friendlyId: typeof friendlyId === "string" ? friendlyId : "",
      status: nextStatusRaw,
      stage: messageContent.key,
      ...(cancellationReason ? {cancelReasonText: cancellationReason} : {}),
    }),
  };

  const response = await sender.sendEachForMulticast(payload);
  if (response.successCount > 0 && !messaging) {
    const messageIds = (response.responses || []).map((item) => item?.messageId).filter(Boolean);
    console.info("Order status push accepted by FCM", {orderId, stage: messageContent.key,
      sent: response.successCount, messageIds});
  }
  if (response.failureCount > 0 && !messaging) {
    const codes = [...new Set((response.responses || [])
        .map((item) => item?.error?.code).filter(Boolean))];
    console.warn("Order status push delivery rejected", {
      orderId, stage: messageContent.key, failed: response.failureCount, codes,
    });
  }
  const invalidTokens = [];
  if (Array.isArray(response.responses)) {
    response.responses.forEach((item, index) => {
      const code = item && item.error && item.error.code;
      if (!item.success && (
        code === "messaging/registration-token-not-registered" ||
        code === "messaging/invalid-registration-token"
      )) {
        invalidTokens.push(tokens[index]);
      }
    });
  }

  if (invalidTokens.length > 0) {
    const invalidSet = new Set(invalidTokens);
    const userData = userSnap.exists ? userSnap.data() : null;
    const profileData = profileSnap.exists ? profileSnap.data() : null;
    const buildCleanup = (docData) => {
      const cleanup = {fcmTokens: FieldValue.arrayRemove(...invalidTokens)};
      if (docData && typeof docData.fcmToken === "string" && invalidSet.has(docData.fcmToken.trim())) {
        cleanup.fcmToken = FieldValue.delete();
      }
      if (docData && typeof docData.pushToken === "string" && invalidSet.has(docData.pushToken.trim())) {
        cleanup.pushToken = FieldValue.delete();
      }
      return cleanup;
    };
    const cleanupOps = [
      db.collection("users").doc(customerUid).set(buildCleanup(userData), {merge: true}),
      db.collection("customerProfiles").doc(customerUid).set(buildCleanup(profileData), {merge: true}),
    ];
    await Promise.all(cleanupOps);
  }

  return {
    sent: response.successCount || 0,
    failed: response.failureCount || 0,
  };
}

/** Push to customer when the store writes a chat message. */
async function notifyChatMessage(db, event, messaging = null) {
  const snap = event && event.data;
  const msg = snap && snap.data ? snap.data() : null;
  if (!msg || msg.senderType !== "merchant") return {sent: 0, reason: "not_merchant"};
  const orderId = event.params.orderId;
  const order = (await db.doc(`orders/${orderId}`).get()).data() || {};
  const uid = typeof order.customerUid === "string" ? order.customerUid : "";
  if (!uid) return {sent: 0, reason: "missing_customer_uid"};
  const [u, p] = await Promise.all([
    db.collection("users").doc(uid).get(),
    db.collection("customerProfiles").doc(uid).get(),
  ]);
  const tokens = collectCustomerTokens([u.exists ? u.data() : null, p.exists ? p.data() : null]);
  if (!tokens.length) return {sent: 0, reason: "no_tokens"};
  const res = await (messaging || getMessaging()).sendEachForMulticast({
    tokens,
    notification: {title: "Nova mensagem da loja", body: String(msg.text || "").slice(0, 120)},
    data: {type: "order_chat", orderId: String(orderId)},
    android: {priority: "high", notification: {channelId: "chamae_orders_high", sound: "default"}},
    apns: {headers: {"apns-priority": "10"}, payload: {aps: {sound: "default"}}},
  });
  return {sent: res.successCount || 0, failed: res.failureCount || 0};
}

/** Push to available couriers when the order first enters the open pool. */
async function notifyCouriersOrderAccepted(db, event, messaging = null) {
  const change = event && event.data;
  if (!change || !change.after || !change.after.exists) return {sent: 0};
  const before = change.before && change.before.exists ? change.before.data() : {};
  const after = change.after.data() || {};
  const preparing = ["em separacao", "em preparacao"];
  const inPool = (order) => preparing.includes(normalizeStatusKey(order.status)) &&
    order.courierDispatchState === "offer_open" && !order.courierUid;
  if (inPool(before) || !inPool(after)) {
    return {sent: 0, reason: "not_acceptance"};
  }
  const snap = await db.collection("couriers").where("online", "==", true).get();
  const orderId = String(event.params.orderId);
  const tokens = new Set();
  for (const d of snap.docs) {
    const c = d.data() || {};
    if (c.approvalStatus !== "approved" || c.administrativeState !== "active" ||
        c.enabled === false || c.isActive === false || c.active === false || c.accountClosureStatus != null) continue;
    for (const t of collectCustomerTokens([c])) tokens.add(t);
  }
  if (!tokens.size) {
    if (!messaging) console.info("Courier offer push skipped", {orderId, reason: "no_tokens"});
    return {sent: 0, reason: "no_tokens"};
  }
  const title = "Nova entrega disponível";
  const body = "Uma corrida da Pit Stop V8 aguarda seu aceite.";
  const message = {
    ...courierAlertPayload(title, body),
    data: {
      kind: "open_offer",
      version: "2",
      orderId,
      assignmentId: `pool_${orderId}`,
    },
  };
  const recipients = Array.from(tokens);
  const sender = messaging || getMessaging();
  const summary = {sent: 0, failed: 0};
  const codes = new Set();
  const messageIds = [];
  for (let offset = 0; offset < recipients.length; offset += 500) {
    const response = await sender.sendEachForMulticast({
      ...message, tokens: recipients.slice(offset, offset + 500),
    });
    summary.sent += response.successCount || 0;
    summary.failed += response.failureCount || 0;
    for (const result of response.responses || []) {
      if (result?.error?.code) codes.add(result.error.code);
      if (result?.messageId) messageIds.push(result.messageId);
    }
  }
  if (!messaging) {
    console.info("Courier offer FCM result", {orderId, ...summary, codes: Array.from(codes), messageIds});
  }
  return summary;
}

/** Creates Firebase v2 push notification triggers and callables.
 * @param {Object} db Firestore Admin SDK.
 * @return {Object} Exported handlers.
 */
function createCustomerPushFunctions(db) {
  return {
    chamaeNotificarMensagemLoja: onDocumentCreated(
        {document: "orderChats/{orderId}/messages/{messageId}",
          region: "southamerica-east1", maxInstances: 10},
        (event) => notifyChatMessage(db, event)),
    chamaeNotificarEntregadoresAceite: onDocumentUpdated(
        {document: "orders/{orderId}", region: "southamerica-east1", maxInstances: 5},
        (event) => notifyCouriersOrderAccepted(db, event)),
    chamaeRegistrarTokenPushCliente: onCall(
        {region: "southamerica-east1", maxInstances: 10},
        (request) => registerCustomerPushToken(db, request)),
    chamaeNotificarStatusPedido: onDocumentUpdated(
        {
          document: "orders/{orderId}",
          region: "southamerica-east1",
          retry: true,
          maxInstances: 10,
        },
        (event) => notifyOrderStatusChange(db, event)),
  };
}

module.exports = {
  customerAlertPayload,
  normalizeStatusKey,
  buildOrderStatusNotification,
  collectCustomerTokens,
  registerCustomerPushToken,
  notifyOrderStatusChange,
  notifyChatMessage,
  notifyCouriersOrderAccepted,
  createCustomerPushFunctions,
};
