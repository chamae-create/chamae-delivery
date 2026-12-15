const {prepareOperationalId} = require("./operational-order-id");
const {enqueueNotice} = require("./courier-notifications");
const {requireContingency, auditContingency} =
    require("./operational-contingency");
const {createHash, randomUUID} = require("node:crypto");
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {Timestamp, FieldValue, FieldPath} = require("firebase-admin/firestore");
const {courierUid, isAssignableCourier, planCourierDelivery,
  writeCourierDelivery} = require("./courier-deliveries");

/**
 * Rejeita anônimos e roles desconhecidas antes de qualquer acesso a dados.
 * @param {Object} request CallableRequest verificada pelo Firebase.
 * @param {string[]} acceptedRoles Backend-controlled roles.
 * @return {string} UID do operador autorizado.
 */
function authorize(request, acceptedRoles = [
  "operations_admin", "superadmin",
]) {
  const auth = request.auth;
  const token = (auth && auth.token) || {};
  if (!auth || typeof auth.uid !== "string" || !auth.uid ||
      (token.firebase &&
       token.firebase.sign_in_provider === "anonymous")) {
    throw new HttpsError("unauthenticated", "Entre para continuar.");
  }
  const roles = Array.isArray(token.roles) ? token.roles :
    (typeof token.role === "string" ? [token.role] : []);
  if (!roles.some((role) => acceptedRoles.includes(role))) {
    throw new HttpsError("permission-denied", "Ação não autorizada.");
  }
  return auth.uid;
}

/**
 * IDs documentais não são nomes ou caminhos enviados pelo navegador.
 * @param {*} id ID a validar.
 * @return {string} ID validado.
 */
function orderId(id) {
  if (typeof id !== "string" || !id || id.includes("/") ||
      id === "." || id === ".." || Buffer.byteLength(id) > 1500) {
    throw new HttpsError("invalid-argument", "Pedido inválido.");
  }
  return id;
}

/**
 * Mesmo limite operacional das Rules existentes, sem alterar pagamentos.
 * @param {Object} order Pedido atual.
 * @return {boolean} Pedido está liberado para despacho.
 */
function readyForDispatch(order) {
  const financial = order.financialValidationStatus === "validated";
  if (!financial ||
      order.deliveryIncidentStatus != null &&
      order.deliveryIncidentStatus !== "resolved" ||
      ["requires_review", "error", "released"].includes(
          order.stockReservationStatus) ||
      order.stockProcessingStatus === "requires_review" ||
      order.stockProcessingError != null ||
      order.stockReservationError != null) {
    return false;
  }
  const pix = (value) => typeof value === "string" && /pix/i.test(value);
  const hasPix = order.pixRequested === true || pix(order.paymentMethod) ||
    (Array.isArray(order.paymentParts) && order.paymentParts.some((part) =>
      part && [part.method, part.paymentMethod, part.type].some(pix)));
  return hasPix ? order.paymentStatus === "Pago" &&
    order.stockProcessingStatus === "processed" :
    order.stockReservationRequired !== true ||
    ["reserved", "finalized"].includes(order.stockReservationStatus);
}

/**
 * Atribuição, remoção e despacho usam uma transação e um ledger de reexecução.
 * @param {Object} db Firestore Admin SDK.
 * @param {Object} request CallableRequest.
 * @param {string} operation assign ou dispatch.
 * @return {Promise<Object>} Resultado sem dados do cliente.
 */
async function changeCourier(db, request, operation = "assign") {
  const actorUid = authorize(request);
  const reason = requireContingency(request);
  const data = request.data;
  const allowed = operation === "assign" ?
    ["orderId", "courierUid", "expectedCourierUid", "requestId",
      "contingencyReason", "confirmation"] :
    ["orderId", "expectedCourierUid", "requestId",
      "contingencyReason", "confirmation"];
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      Object.keys(data).some((key) => !allowed.includes(key))) {
    throw new HttpsError("invalid-argument", "Solicitação inválida.");
  }
  const id = orderId(data.orderId);
  const target = data.courierUid == null ? "" : data.courierUid;
  if (operation === "assign" && (!Object.hasOwn(data, "courierUid") ||
      (target !== "" && !courierUid(target)))) {
    throw new HttpsError("invalid-argument", "Motoboy inválido.");
  }
  const expected = data.expectedCourierUid;
  if (expected !== undefined && expected !== "" && !courierUid(expected)) {
    throw new HttpsError("invalid-argument", "Vínculo esperado inválido.");
  }
  const requestId = data.requestId === undefined ?
    randomUUID() : data.requestId;
  if (typeof requestId !== "string" ||
      !/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) {
    throw new HttpsError("invalid-argument", "Identificador inválido.");
  }
  const fingerprint = createHash("sha256").update(JSON.stringify({
    operation, reason, orderId: id, courierUid: target,
    expectedCourierUid: expected === undefined ? null : expected,
  })).digest("hex");
  const ledgerId = createHash("sha256")
      .update(`${actorUid}:${requestId}`).digest("hex");
  const ledgerRef = db.collection("courierAssignmentRequests").doc(ledgerId);
  const orderRef = db.collection("orders").doc(id);
  const deliveryRef = db.collection("courierDeliveries").doc(id);
  const auditRef = db.collection("courierDeliveryAudit").doc();
  const contingencyRef = db.collection("operationalContingencyAudit").doc();
  return db.runTransaction(async (transaction) => {
    const receipt = await transaction.get(ledgerRef);
    if (receipt.exists) {
      if (receipt.data().fingerprint !== fingerprint) {
        throw new HttpsError("already-exists", "Tentativa já utilizada.");
      }
      return {orderId: id, courierUid: receipt.data().courierUid,
        changed: false, replayed: true};
    }
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) {
      throw new HttpsError("not-found", "Pedido não existe.");
    }
    const source = snapshot.data();
    if (source.deliveryIncidentStatus != null &&
        source.deliveryIncidentStatus !== "resolved") {
      throw new HttpsError("failed-precondition",
          "DELIVERY_INCIDENT_PENDING");
    }
    if (source.financialValidationStatus !== "validated") {
      throw new HttpsError("failed-precondition",
          "Pedido sem validação financeira oficial. Histórico não operável.");
    }
    const oldUid = courierUid(source.courierUid);
    const uid = operation === "dispatch" ? oldUid : target;
    const projection = await transaction.get(deliveryRef);
    const previous = projection.exists ? projection.data() : {};
    if (expected !== undefined && expected !== oldUid) {
      throw new HttpsError("aborted", "A atribuição do pedido mudou.");
    }
    if (operation === "assign" &&
        (!["Novo", "Em Separação"].includes(source.status) ||
         source.courierPaid === true || source.courierSettlementId != null ||
    source.courierPickedUpAt)) {
      throw new HttpsError("failed-precondition",
          "Atribuição só pode mudar antes da saída e do acerto.");
    }
    let courier = null;
    if (uid) {
      const profile = await transaction.get(db.collection("couriers").doc(uid));
      if (!profile.exists) {
        throw new HttpsError("not-found", "Motoboy não encontrado.");
      }
      courier = profile.data();
      if (!isAssignableCourier(courier)) {
        throw new HttpsError("failed-precondition", "Motoboy não habilitado.");
      }
    }
    if (operation === "dispatch" && (!uid ||
        !["Em Separação", "Saiu para Entrega"].includes(source.status) ||
        !readyForDispatch(source))) {
      throw new HttpsError("failed-precondition",
          "Confira a liberação do pedido e atribua um motoboy ativo.");
    }
    {
      const financial = await transaction.get(
          db.collection("orderFinancials").doc(id));
      const official = financial.exists ? financial.data() : {};
      const fields = ["itemsTotal", "deliveryFee", "customerFee",
        "merchantFee", "merchantNet", "platformFee", "totalBRL"];
      if (!financial.exists || fields.some((field) =>
        typeof official[field] !== "number" ||
        !Number.isFinite(official[field]) ||
        official[field] < 0 || source[field] !== official[field])) {
        throw new HttpsError("failed-precondition",
            "Validação financeira oficial ausente ou divergente.");
      }
    }
    const identityPlan = await prepareOperationalId(transaction, db, id,
        source);
    const now = Timestamp.now();
    const plan = planCourierDelivery({
      orderId: id, order: {...source, displayOrderId:
    identityPlan.displayOrderId}, previous, exists: projection.exists,
      registered: !!courier, now, binding: {
        courierUid: uid,
        status: operation === "dispatch" ? "Saiu para Entrega" : source.status,
      },
    });
    if (uid && plan.revoked) {
      throw new HttpsError("failed-precondition",
          "Nome ou rota inválidos. Confira os dados do pedido.");
    }
    const patch = source.displayOrderId ? {} : {displayOrderId:
    identityPlan.displayOrderId};
    const name = courier ? courier.name.trim() : "";
    const photo = courier && typeof courier.profilePhoto === "string" ? courier.profilePhoto : "";
    if (source.courierUid !== uid || source.courierName !== name || (source.courierPhoto || "") !== photo) {
      patch.courierUid = uid;
      patch.courierName = name;
      patch.courierPhoto = photo;
    }
    if (operation === "assign") {
      if (uid && (uid !== oldUid ||
          !(source.courierAssignedAt instanceof Timestamp))) {
        patch.courierAssignedAt = FieldValue.serverTimestamp();
      } else if (!uid && (Object.keys(patch).length ||
          Object.hasOwn(source, "courierAssignedAt"))) {
        patch.courierAssignedAt = FieldValue.delete();
        patch.courierUnassignedAt = FieldValue.serverTimestamp();
      }
    } else if (source.status !== "Saiu para Entrega") {
      patch.status = "Saiu para Entrega";
      patch.dispatchedAt = FieldValue.serverTimestamp();
    }
    if (uid && (uid !== oldUid || !source.courierAssignmentId)) {
      patch.courierAssignmentId = randomUUID();
      patch.courierPickupState = "assigned";
      for (const field of ["acceptedAt", "expectedPickupBy",
        "pickupReminderAt", "pickupConfirmationRequestedAt",
        "pickupOverdueAt", "pickupExtensionCount",
        "pickupAdminExtensionCount"]) patch[field] = FieldValue.delete();
      transaction.create(db.collection("courierPickupAssignments")
          .doc(patch.courierAssignmentId),
      {orderId: id, courierUid: uid, status: "active", createdAt: now});
      if (oldUid && source.courierAssignmentId) {
        transaction.set(db.collection("courierPickupAssignments")
            .doc(source.courierAssignmentId),
        {orderId: id, courierUid: oldUid, status: "revoked", revokedAt:
    now}, {merge: true});
        transaction.create(db.collection("courierReliabilityEvents")
            .doc(`${patch.courierAssignmentId}-old-revoked`),
        {type: "assignmentRevoked", orderId: id,
          assignmentId: source.courierAssignmentId, courierUid: oldUid,
          actorUid, at: now});
        transaction.create(db.collection("courierReliabilityEvents")
            .doc(`${patch.courierAssignmentId}-reassigned`),
        {type: "assignmentReassigned", orderId: id, assignmentId:
    patch.courierAssignmentId,
        previousAssignmentId: source.courierAssignmentId, courierUid:
    uid, actorUid, at: now});
      }
      patch.courierAssignmentExpiresAt = Timestamp.fromMillis(
          now.toMillis() + 8 * 60 * 60 * 1000);
      enqueueNotice(transaction, db, id, patch.courierAssignmentId, uid,
          courier);
    } else if (!uid && oldUid) {
      if (source.courierAssignmentId) {
        transaction.set(db.collection("courierPickupAssignments")
            .doc(source.courierAssignmentId),
        {orderId: id, courierUid: oldUid, status: "revoked", revokedAt:
    now}, {merge: true});
        transaction.set(db.doc(`courierReliabilityEvents/${ledgerId}-revoked`),
            {type: "assignmentRevoked", orderId: id, assignmentId:
    source.courierAssignmentId,
            courierUid: oldUid, actorUid, at: now});
      }
      patch.courierAssignmentId = FieldValue.delete();
      patch.courierAssignmentExpiresAt = FieldValue.delete();
    }
    identityPlan.write();
    const changed = Object.keys(patch).length > 0;
    if (changed) {
      patch.updatedAt = FieldValue.serverTimestamp();
      transaction.update(orderRef, patch);
    }
    writeCourierDelivery(transaction, {
      plan, deliveryRef, auditRef, orderId: id, previous, actorUid,
    });
    if (changed) {
      auditContingency(transaction, contingencyRef, request,
          operation, source, patch);
    }
    transaction.create(ledgerRef, {
      actorUid, orderId: id, courierUid: uid, operation, fingerprint,
      createdAt: FieldValue.serverTimestamp(),
    });
    return {orderId: id, courierUid: uid, changed: changed || plan.changed};
  });
}

/**
 * Lista paginada mínima para operadores sem acesso livre à coleção couriers.
 * @param {Object} db Firestore Admin SDK.
 * @param {Object} request CallableRequest.
 * @return {Promise<Object>} Somente UID e nome, sem presença inventada.
 */
async function listCouriers(db, request) {
  authorize(request);
  const data = request.data || {};
  if (typeof data !== "object" || Array.isArray(data) ||
      Object.keys(data).some((key) => key !== "cursor") ||
      (data.cursor !== undefined && !courierUid(data.cursor))) {
    throw new HttpsError("invalid-argument", "Página inválida.");
  }
  let query = db.collection("couriers")
      .where("administrativeState", "==", "active")
      .orderBy(FieldPath.documentId()).limit(51);
  if (data.cursor) query = query.startAfter(data.cursor);
  const snapshot = await query.get();
  return {
    couriers: snapshot.docs.slice(0, 50)
        .filter((row) => courierUid(row.id) && isAssignableCourier(row.data()))
        .map((row) => ({uid: row.id, name: row.data().name.trim()})),
    nextCursor: snapshot.size > 50 ? snapshot.docs[49].id : null,
  };
}

/**
 * Factory sem secrets ou endpoints públicos de escrita Firestore.
 * @param {Object} db Firestore Admin SDK.
 * @return {Object} Callables registradas na mesma região do painel.
 */
function createCourierAssignmentFunctions(db) {
  const options = {region: "southamerica-east1", maxInstances: 10};
  return {
    chamaeAtribuirMotoboy: onCall(options,
        (request) => changeCourier(db, request)),
    chamaeDespacharPedido: onCall(options,
        (request) => changeCourier(db, request, "dispatch")),
    chamaeListarMotoboysAtribuiveis: onCall(options,
        (request) => listCouriers(db, request)),
  };
}

/**
 * Atribuição automática FIFO para pedidos recém-validados sem motoboy.
 * @param {Object} db Firestore Admin SDK.
 * @param {string} orderId ID do pedido.
 * @return {Promise<Object>} Resultado da atribuição automática.
 */
async function autoAssignNextCourier(db, orderId, pickupPorts = null) {
  if (!orderId || typeof orderId !== "string") return {assigned: false};
  const onlineSnap = await db.collection("couriers")
      .where("administrativeState", "==", "active")
      .where("approvalStatus", "==", "approved")
      .where("online", "==", true)
      .limit(50)
      .get();
  const candidates = onlineSnap.docs
      .filter((doc) => courierUid(doc.id) && isAssignableCourier(doc.data()))
      .sort((a, b) => {
        const da = a.data();
        const dbData = b.data();
        const ta = da.lastDeliveryCompletedAt?.toMillis?.() ??
            da.onlineSince?.toMillis?.() ??
            da.updatedAt?.toMillis?.() ?? 0;
        const tb = dbData.lastDeliveryCompletedAt?.toMillis?.() ??
            dbData.onlineSince?.toMillis?.() ??
            dbData.updatedAt?.toMillis?.() ?? 0;
        return ta - tb;
      });
  if (!candidates.length) return {assigned: false, reason: "NO_ONLINE_COURIER"};
  let chosen = null;
  for (const cand of candidates) {
    const busy = await db.collection("courierPickupAssignments")
        .where("courierUid", "==", cand.id)
        .where("status", "in", ["active", "pickedUp"])
        .limit(1)
        .get();
    if (busy.empty) {
      chosen = cand;
      break;
    }
  }
  if (!chosen) return {assigned: false, reason: "ALL_COURIERS_BUSY"};
  const uid = chosen.id;
  const result = await db.runTransaction(async (transaction) => {
    const orderRef = db.collection("orders").doc(orderId);
    const deliveryRef = db.collection("courierDeliveries").doc(orderId);
    const orderDoc = await transaction.get(orderRef);
    if (!orderDoc.exists) return {assigned: false, reason: "ORDER_MISSING"};
    const source = orderDoc.data();
    if (source.courierUid || source.financialValidationStatus !== "validated" ||
        !["Novo", "Em Separação"].includes(source.status)) {
      return {assigned: false, reason: "ORDER_NOT_ELIGIBLE"};
    }
    const financial = await transaction.get(
        db.collection("orderFinancials").doc(orderId));
    const fields = ["itemsTotal", "deliveryFee", "customerFee",
      "merchantFee", "merchantNet", "platformFee", "totalBRL"];
    const official = financial.exists ? financial.data() : {};
    if (!financial.exists || fields.some((field) =>
      typeof official[field] !== "number" ||
      !Number.isFinite(official[field]) ||
      official[field] < 0 || source[field] !== official[field])) {
      return {assigned: false, reason: "FINANCIAL_NOT_READY"};
    }
    const profileDoc = await transaction.get(db.collection("couriers").doc(uid));
    if (!profileDoc.exists || !isAssignableCourier(profileDoc.data()) ||
        profileDoc.data().online !== true) {
      return {assigned: false, reason: "COURIER_UNAVAILABLE"};
    }
    const courier = profileDoc.data();
    const deliverySnap = await transaction.get(deliveryRef);
    const previous = deliverySnap.exists ? deliverySnap.data() : {};
    const identityPlan = await prepareOperationalId(
        transaction, db, orderId, source);
    const now = Timestamp.now();
    const plan = planCourierDelivery({
      orderId,
      order: {...source, displayOrderId: identityPlan.displayOrderId},
      previous,
      exists: deliverySnap.exists,
      registered: true,
      now,
      binding: {courierUid: uid, status: source.status},
    });
    if (plan.revoked) return {assigned: false, reason: "DELIVERY_PLAN_REVOKED"};
    const assignmentId = randomUUID();
    const expiresAtMs = now.toMillis() + 8 * 60 * 60 * 1000;
    let pickupQrPayload = null;
    if (pickupPorts && typeof pickupPorts.sign === "function") {
      try {
        pickupQrPayload = await pickupPorts.sign({
          version: 2,
          algorithm: "Ed25519",
          keyId: pickupPorts.keyId || "pickup-v2",
          orderId,
          assignmentId,
          courierUid: uid,
          packageVersion: 1,
          expiresAtMs,
          nonce: randomUUID(),
        });
      } catch (error) {
        console.warn("Auto-assign pickup ticket sign skipped:", error?.message || error);
      }
    }
    const name = courier.name.trim();
    const photo = typeof courier.profilePhoto === "string"
        ? courier.profilePhoto : "";
    const patch = {
      ...(source.displayOrderId ? {} :
        {displayOrderId: identityPlan.displayOrderId}),
      courierUid: uid,
      courierName: name,
      courierPhoto: photo,
      courierAssignedAt: FieldValue.serverTimestamp(),
      ...(source.acceptedAt instanceof Timestamp ? {} :
        {acceptedAt: FieldValue.serverTimestamp()}),
      courierAssignmentId: assignmentId,
      courierAssignmentExpiresAt: Timestamp.fromMillis(expiresAtMs),
      courierPickupState: "assigned",
      ...(pickupQrPayload ? {
        pickupQrPayload,
        pickupTicketIssuedAt: FieldValue.serverTimestamp(),
      } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.create(
        db.collection("courierPickupAssignments").doc(assignmentId),
        {orderId, courierUid: uid, status: "active", createdAt: now},
    );
    identityPlan.write();
    transaction.update(orderRef, patch);
    writeCourierDelivery(transaction, {
      plan, deliveryRef,
      auditRef: db.collection("courierDeliveryAudit").doc(),
      orderId, previous, actorUid: "fifo-auto-queue",
    });
    enqueueNotice(transaction, db, orderId, assignmentId, uid, courier);
    return {assigned: true, orderId, courierUid: uid, assignmentId};
  });
  if (result?.assigned && pickupPorts && typeof pickupPorts.preparePackage === "function") {
    try {
      await pickupPorts.preparePackage({
        auth: {
          uid: "fifo-auto-queue",
          token: {roles: ["operations_admin"], firebase: {sign_in_provider: "custom"}},
        },
        data: {orderId},
      });
    } catch (error) {
      console.warn("Auto-assign preparePackage skipped:", error?.message || error);
    }
  }
  return result;
}

module.exports = {
  authorize, changeCourier, listCouriers, readyForDispatch,
  createCourierAssignmentFunctions, autoAssignNextCourier,
};
