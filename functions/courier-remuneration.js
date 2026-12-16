"use strict";
const {createHash, randomUUID} = require("node:crypto");
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {onDocumentWritten} = require("firebase-functions/v2/firestore");
const {Timestamp, FieldValue} = require("firebase-admin/firestore");
const core = require("./courier-offer-contract.cjs");
const {authorize, readyForDispatch} = require("./courier-assignment");
const {
  requireCourierAdministrator,
  requireCourierIdentity,
  requireApprovedCourier,
  isApprovedCourierProfile,
} = require("./courier-authorization");
const {assertCustomerAccountActive} = require("./customer-account-state");
const {assertCurrentCourierAcceptance} = require("./courier-policy");
const {prepareOperationalId} = require("./operational-order-id");
const {planCourierDelivery, writeCourierDelivery} = require("./courier-deliveries");
const {enqueueNotice} = require("./courier-notifications");

const OPEN_POOL_TARGET = "OPEN_POOL";
const PICKUP_STORE_LABEL = "Pit Stop V8";
const DEFAULT_OPEN_OFFER_VALIDITY_SECONDS = 8 * 60 * 60; // 8h
const PICKUP_DEADLINE_MS = 15 * 60 * 1000;

const REASON_MESSAGES = {
  INVALID_REQUEST: "Solicitação de corrida inválida. Atualize o aplicativo.",
  REQUEST_ID_REQUIRED: "Identificador de confirmação inválido. Tente novamente.",
  REQUEST_REUSED: "Solicitação em duplicidade. Atualize a lista de corridas.",
  OFFER_NOT_FOUND: "Esta oferta não foi encontrada ou já foi encerrada.",
  OFFER_NOT_OWNED: "Esta oferta foi direcionada a outro entregador.",
  OFFER_ALREADY_TAKEN: "Esta corrida já foi aceita por outro entregador.",
  OFFER_NOT_CURRENT: "Esta oferta expirou ou foi atualizada. Atualize a lista.",
  TERMS_CHANGED: "Os dados da corrida mudaram. Atualize a lista e tente novamente.",
  COURIER_NOT_ELIGIBLE: "Seu cadastro de entregador não está habilitado para aceitar corridas.",
  ORDER_ALREADY_ASSIGNED: "Este pedido já possui um entregador atribuído.",
  ORDER_NOT_ELIGIBLE: "Este pedido não está mais disponível para entrega.",
  DELIVERY_PROJECTION_INVALID: "Endereço do pedido pendente de revisão pela loja.",
  DISTANCE_NOT_VERIFIED: "Distância da entrega pendente de validação.",
  FINANCIAL_CONTRACT_INVALID: "Resumo financeiro do pedido pendente de validação.",
};

const digest = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const id = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const reject = (reason, code = "failed-precondition") => {
  throw new HttpsError(code, REASON_MESSAGES[reason] || reason, {reason});
};
function fields(d, allowed) {
  if (!d || typeof d !== "object" || Array.isArray(d) ||
      Object.keys(d).some((k) => !allowed.includes(k))) {
    reject("INVALID_REQUEST", "invalid-argument");
  }
}
function text(v, max = 500) {
  if (typeof v !== "string" || v.trim().length < 3 || v.length > max) {
    reject("TEXT_REQUIRED", "invalid-argument");
  }
  return v.trim();
}
function requestId(d) {
  if (!id(d.requestId) || d.requestId.length < 16) {
    reject("REQUEST_ID_REQUIRED", "invalid-argument");
  }
}
function table(input) {
  fields(input, ["bands", "granularityMeters", "mode", "conditions", "offerValiditySeconds"]);
  if (![1, 100].includes(input.granularityMeters) ||
      !["perDelivery", "shiftClosing"].includes(input.mode) ||
      !Number.isSafeInteger(input.offerValiditySeconds) ||
      input.offerValiditySeconds <= 0 || input.offerValiditySeconds > 86400 ||
      !Array.isArray(input.bands) || !input.bands.length || input.bands.length > 300) {
    reject("INVALID_TABLE", "invalid-argument");
  }
  let end = 0;
  const bands = input.bands.map((b) => {
    fields(b, ["fromMeters", "toMeters", "amountMinor"]);
    if (!Number.isSafeInteger(b.fromMeters) || !Number.isSafeInteger(b.toMeters) ||
        b.fromMeters !== end || b.toMeters <= end || b.toMeters > 30000 ||
        b.fromMeters % input.granularityMeters || b.toMeters % input.granularityMeters ||
        !Number.isSafeInteger(b.amountMinor) || b.amountMinor < 0) {
      reject("INVALID_BAND", "invalid-argument");
    }
    end = b.toMeters;
    return {...b};
  });
  return {
    bands,
    granularityMeters: input.granularityMeters,
    mode: input.mode,
    conditions: text(input.conditions, 2000),
    offerValiditySeconds: input.offerValiditySeconds,
  };
}
function calculate(t, distance) {
  const checked = table({
    bands: t.bands,
    granularityMeters: t.granularityMeters,
    mode: t.mode,
    conditions: t.conditions,
    offerValiditySeconds: t.offerValiditySeconds,
  });
  if (!Number.isSafeInteger(distance) || distance < 0) reject("DISTANCE_NOT_VERIFIED");
  const band = checked.bands.find(
      (b, i) => (distance > b.fromMeters || i === 0 && distance === 0) && distance <= b.toMeters,
  );
  if (!band) reject("REMUNERATION_OUT_OF_RANGE");
  return band.amountMinor;
}
async function admin(db, tx, r, superOnly = false) {
  const uid = superOnly ? requireCourierAdministrator(r) :
    authorize(r, ["operations_admin", "superadmin", "attendant"]);
  await assertCustomerAccountActive(db, uid, tx);
  if ((await tx.get(db.doc("couriers/" + uid))).exists) {
    reject("ADMIN_ACCOUNT_REQUIRED", "permission-denied");
  }
  return uid;
}
async function receipt(tx, db, uid, d, operation) {
  const ref = db.doc("courierRemunerationRequests/" + digest([uid, d.requestId]));
  const old = (await tx.get(ref)).data();
  const fingerprint = digest([operation, d]);
  if (old && old.fingerprint !== fingerprint) reject("REQUEST_REUSED", "already-exists");
  return {ref, fingerprint, result: old?.result};
}
function done(tx, rec, result) {
  tx.create(rec.ref, {
    fingerprint: rec.fingerprint,
    result,
    createdAt: FieldValue.serverTimestamp(),
  });
  return result;
}
function motofrete(review, now) {
  return review?.status === "verified" &&
    review.payerCnpj === core.PAYER &&
    id(review.reviewedBy) &&
    typeof review.evidenceRef === "string" &&
    review.evidenceRef.length >= 3 &&
    Number.isSafeInteger(review.validUntilMs) &&
    review.validUntilMs > now;
}

/**
 * Elegibilidade operacional para receber/aceitar ofertas de entrega:
 * - Perfil ativo e aprovado (`isApprovedCourierProfile`).
 * - NÃO bloqueia entregadores `Off` (`online !== true`) na criação/envio de ofertas.
 * - NÃO exige documento separado `courierMotofreteReviews` quando o perfil já foi
 *   aprovado administrativamente (bloqueia apenas se houver revisão explicitamente rejeitada/revogada).
 * @param {?Object} courierProfile Documento `couriers/{uid}`.
 * @param {?Object} review Documento opcional `courierMotofreteReviews/{uid}`.
 * @return {boolean} True quando elegível.
 */
function isCourierEligibleForOffer(courierProfile, review = null) {
  if (!isApprovedCourierProfile(courierProfile)) return false;
  if (review && ["rejected", "revoked", "blocked"].includes(String(review.status || "").toLowerCase())) {
    return false;
  }
  return true;
}

async function saveTable(db, r) {
  requireCourierAdministrator(r);
  const d = r.data;
  fields(d, ["requestId", "expectedVersion", "table", "reason"]);
  requestId(d);
  const next = table(d.table);
  const reason = text(d.reason);
  return db.runTransaction(async (tx) => {
    const uid = await admin(db, tx, r, true);
    const rec = await receipt(tx, db, uid, d, "table");
    if (rec.result) return rec.result;
    const ref = db.doc("courierRemunerationConfig/current");
    const old = (await tx.get(ref)).data();
    if ((old?.version ?? null) !== d.expectedVersion) reject("TABLE_CHANGED", "aborted");
    const version = digest([uid, d.requestId]);
    const record = {
      ...next,
      version,
      payerCnpj: core.PAYER,
      approvedBy: uid,
      reason,
      createdAt: Timestamp.now(),
    };
    tx.create(db.doc("courierRemunerationVersions/" + version), record);
    tx.set(ref, record);
    return done(tx, rec, {version});
  });
}
async function getTable(db, r) {
  requireCourierAdministrator(r);
  return db.runTransaction(async (tx) => {
    await admin(db, tx, r, true);
    const current = (await tx.get(db.doc("courierRemunerationConfig/current"))).data();
    const history = await tx.get(
        db.collection("courierRemunerationVersions").orderBy("createdAt", "desc").limit(30),
    );
    return {current: current ?? null, history: history.docs.map((x) => x.data())};
  });
}
async function reviewDocuments(db, r) {
  requireCourierAdministrator(r);
  const d = r.data;
  fields(d, ["requestId", "courierUid", "evidenceRef", "validUntilMs", "reason", "checks"]);
  requestId(d);
  if (!id(d.courierUid) || !Number.isSafeInteger(d.validUntilMs) || d.validUntilMs <= Date.now()) {
    reject("DOCUMENT_REVIEW_INVALID");
  }
  fields(d.checks, ["identityLicense", "professionalRequirements", "vehicleEquipment", "localRules"]);
  if (!["identityLicense", "professionalRequirements", "vehicleEquipment", "localRules"]
      .every((k) => d.checks[k] === true)) {
    reject("DOCUMENT_REVIEW_INCOMPLETE");
  }
  const evidenceRef = text(d.evidenceRef);
  const reason = text(d.reason);
  return db.runTransaction(async (tx) => {
    const uid = await admin(db, tx, r, true);
    const rec = await receipt(tx, db, uid, d, "documents");
    if (rec.result) return rec.result;
    const courier = (await tx.get(db.doc("couriers/" + d.courierUid))).data();
    if (!courier) reject("COURIER_NOT_FOUND");
    const record = {
      courierUid: d.courierUid,
      status: "verified",
      payerCnpj: core.PAYER,
      evidenceRef,
      reason,
      checks: d.checks,
      validUntilMs: d.validUntilMs,
      reviewedBy: uid,
      reviewedAt: Timestamp.now(),
    };
    tx.set(db.doc("courierMotofreteReviews/" + d.courierUid), record);
    tx.create(db.doc("courierMotofreteReviewHistory/" + digest([uid, d.requestId])), record);
    return done(tx, rec, {status: "verified"});
  });
}

function routeDistance(quote, order, orderId) {
  if (quote &&
      quote.uid === order.customerUid &&
      quote.orderId === orderId &&
      quote.provider === "google-routes" &&
      Number.isSafeInteger(quote.distanceMeters) &&
      quote.distanceMeters >= 0 &&
      quote.destination &&
      quote.destination.latitude === order.deliveryAddress?.latitude &&
      quote.destination.longitude === order.deliveryAddress?.longitude) {
    return quote.distanceMeters;
  }
  if (Number.isSafeInteger(order?.deliveryDistanceMeters) &&
      order.deliveryDistanceMeters >= 0 &&
      order.routingProvider === "google-routes") {
    return order.deliveryDistanceMeters;
  }
  reject("DISTANCE_NOT_VERIFIED");
}

function resolveVerifiedDistanceMeters(quote, order, orderId) {
  try {
    return routeDistance(quote, order, orderId);
  } catch (_) {
    if (Number.isSafeInteger(order?.deliveryDistanceMeters) &&
        order.deliveryDistanceMeters >= 0) {
      return order.deliveryDistanceMeters;
    }
    if (Number.isSafeInteger(order?.deliverySnapshot?.distanceMeters) &&
        order.deliverySnapshot.distanceMeters >= 0) {
      return order.deliverySnapshot.distanceMeters;
    }
    return null;
  }
}

function sanitizeAreaSegment(raw, maxLen = 44) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.length > maxLen) return "";
  if (/@|https?:\/\/|www\.|wa\.me|whats?app|telefone|\d{4,}/iu.test(cleaned)) {
    return "";
  }
  return cleaned;
}

/**
 * Gera resumo regional não sensível (`Bairro · Cidade`) para o card de oferta
 * antes do aceite, sem nunca expor rua, número, complemento, telefone ou WhatsApp.
 * @param {?Object} order Documento do pedido.
 * @return {string} Resumo regional sanitizado.
 */
function buildSanitizedDeliveryArea(order) {
  const addr = order && typeof order.deliveryAddress === "object" &&
      !Array.isArray(order.deliveryAddress) ? order.deliveryAddress : {};
  const neighborhood = sanitizeAreaSegment(addr.neighborhood || addr.district);
  const city = sanitizeAreaSegment(addr.city) || (
    addr.countryCode === "PY" || addr.country === "PY" ?
      "Pedro Juan Caballero" : "Ponta Porã"
  );
  if (neighborhood && city &&
      neighborhood.toLowerCase() !== city.toLowerCase()) {
    return `${neighborhood} · ${city}`;
  }
  return neighborhood || city || "Ponta Porã";
}

function finance(order, official) {
  const keys = [
    "itemsTotal", "deliveryFee", "customerFee",
    "merchantFee", "merchantNet", "platformFee", "totalBRL",
  ];
  if (!official || keys.some((k) =>
    typeof official[k] !== "number" ||
    !Number.isFinite(official[k]) ||
    official[k] < 0 ||
    typeof order[k] !== "number" ||
    !Number.isFinite(order[k]) ||
    Math.round(official[k] * 100) !== Math.round(order[k] * 100))) {
    reject("FINANCIAL_CONTRACT_INVALID");
  }
}

const RULE = "deliveryFee100-v1";
const CONDITIONS =
  "Chamaê Delivery 1.0: repasse de 100% do frete autoritativo da entrega concluída normalmente. " +
  "Retenção R$ 0,00; sem desconto de R$ 1,00 e sem fundo de investimento. " +
  "Pit Stop V8 responsável pelo acerto. Cancelamentos, retornos e execução parcial sujeitos à revisão, sem cálculo arbitrário.";

function freightMinor(order, official) {
  finance(order, official);
  const value = official.deliveryFee;
  if (!Number.isFinite(value) || value < 0 || !/^\d+(?:\.\d{1,2})?$/.test(String(value))) {
    reject("INVALID_DELIVERY_FEE");
  }
  const [whole, fraction = ""] = String(value).split(".");
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(minor)) reject("INVALID_DELIVERY_FEE");
  return minor;
}

function offerOptions(d) {
  if (!["perDelivery", "shiftClosing"].includes(d.mode) ||
      !Number.isSafeInteger(d.offerValiditySeconds) ||
      d.offerValiditySeconds < 1 ||
      d.offerValiditySeconds > 86400) {
    reject("OFFER_OPTIONS_REQUIRED");
  }
}

function offerView(o, viewerUid = null) {
  const resolvedCourier = o.pool === true ?
    (viewerUid || o.courierUid || OPEN_POOL_TARGET) :
    o.courierUid;
  const normalizedTerms = viewerUid && o.pool === true ?
    {...o.terms, courierUid: viewerUid} :
    o.terms;
  return {
    id: o.id,
    orderId: o.orderId,
    pool: o.pool === true,
    courierUid: resolvedCourier,
    displayOrderId: o.displayOrderId,
    friendlyOrderId: o.friendlyOrderId || null,
    pickupLabel: o.pickupLabel || PICKUP_STORE_LABEL,
    deliveryArea: o.deliveryArea || null,
    amountMinor: typeof o.amountMinor === "number" ?
      o.amountMinor : (o.terms?.amountMinor ?? null),
    distanceMeters: o.distanceMeters,
    revision: o.revision,
    status: o.status === "open" ? "offered" : o.status,
    rawStatus: o.status,
    expiresAtMs: o.expiresAtMs,
    terms: normalizedTerms,
  };
}

function buildApprovedTerms({
  offerId,
  revision = 1,
  orderId,
  courierUid,
  amountMinor,
  mode = "perDelivery",
  validUntilMs,
  approvedBy,
  distanceMeters,
  quoteId,
}) {
  const terms = {
    id: offerId,
    revision,
    orderId,
    courierUid,
    amountMinor,
    currency: "BRL",
    mode,
    conditions: CONDITIONS,
    payerCnpj: core.PAYER,
    validUntilMs,
    status: "approved",
    approvedBy,
    approvalEvidenceId: RULE,
    tableVersion: RULE,
    remunerationRule: RULE,
    sourceDeliveryFeeMinor: amountMinor,
    retentionMinor: 0,
    distanceMeters,
    quoteId: quoteId || null,
  };
  terms.digest = core.termsDigest(terms);
  return terms;
}

/**
 * Prepara (somente leituras na fase 1 da transação) a publicação idempotente
 * de uma oferta aberta (`courierOffers/pool_{orderId}`) quando a loja aceita o pedido
 * (`Novo` -> `Em Separação`). Não exige entregadores `On` no momento.
 *
 * @param {Object} tx Transação Firestore.
 * @param {Object} db Firestore Admin.
 * @param {string} orderId ID do pedido.
 * @param {Object} order Dados atuais do pedido.
 * @param {Object} officialFinancial Dados de `orderFinancials/{orderId}`.
 * @param {string} actorUid Operador ou identificador de sistema.
 * @param {Object} [opts] Opções (`mode`, `offerValiditySeconds`, `forceRefresh`).
 * @return {Promise<Object>} Plano de escrita atômica (`.write()`) e metadados do pedido.
 */
async function prepareOpenOfferInTx(tx, db, orderId, order, officialFinancial, actorUid, opts = {}) {
  const offerId = `pool_${orderId}`;
  const offerRef = db.doc(`courierOffers/${offerId}`);
  const existingOfferSnap = await tx.get(offerRef);
  const existingRemunSnap = await tx.get(db.doc(`courierRemunerationOrders/${orderId}`));

  const quoteId = typeof order.deliveryQuoteId === "string" &&
      /^[a-f0-9]{64}$/.test(order.deliveryQuoteId) ? order.deliveryQuoteId : null;
  const quoteSnap = quoteId ? await tx.get(db.doc(`deliveryQuotes/${quoteId}`)) : null;
  const quoteData = quoteSnap && quoteSnap.exists ? quoteSnap.data() : null;
  const identity = await prepareOperationalId(tx, db, orderId, order);

  if (order.courierUid || order.h03OfferId || existingRemunSnap.exists ||
      typeof officialFinancial?.deliveryFee !== "number") {
    return {
      skipped: true,
      offerId,
      displayOrderId: order.displayOrderId || identity.displayOrderId,
      orderPatch: {},
      write() {
        identity.write();
      },
    };
  }

  const resolvedDistance = resolveVerifiedDistanceMeters(quoteData, order, orderId);
  const distanceMeters = resolvedDistance ?? 0;

  const amountMinor = freightMinor(order, officialFinancial);
  const deliveryArea = buildSanitizedDeliveryArea(order);
  const now = Date.now();
  const validitySec = Number.isSafeInteger(opts.offerValiditySeconds) &&
      opts.offerValiditySeconds > 0 ?
    opts.offerValiditySeconds : DEFAULT_OPEN_OFFER_VALIDITY_SECONDS;
  const mode = ["perDelivery", "shiftClosing"].includes(opts.mode) ? opts.mode : "perDelivery";

  const existing = existingOfferSnap.exists ? existingOfferSnap.data() : null;
  const isAlreadyActive = existing &&
      ["open", "offered"].includes(existing.status) &&
      Number.isFinite(existing.expiresAtMs) &&
      existing.expiresAtMs > now &&
      !opts.forceRefresh;

  if (isAlreadyActive) {
    return {
      skipped: false,
      reused: true,
      offerId,
      amountMinor: existing.terms?.amountMinor ?? amountMinor,
      displayOrderId: existing.displayOrderId || identity.displayOrderId,
      offer: existing,
      orderPatch: {
        ...(order.displayOrderId ? {} : {displayOrderId: identity.displayOrderId}),
        courierDispatchState: "offer_open",
        openOfferId: offerId,
        openOfferAmountMinor: existing.terms?.amountMinor ?? amountMinor,
      },
      write() {
        identity.write();
      },
    };
  }

  const nextRevision = (existing?.revision || 0) + 1;
  const validUntilMs = now + validitySec * 1000;
  const approvedActor = id(actorUid) ? actorUid : "store_auto_dispatch";
  const terms = buildApprovedTerms({
    offerId,
    revision: nextRevision,
    orderId,
    courierUid: OPEN_POOL_TARGET,
    amountMinor,
    mode,
    validUntilMs,
    approvedBy: approvedActor,
    distanceMeters,
    quoteId,
  });

  const offerRecord = {
    id: offerId,
    orderId,
    pool: true,
    courierUid: OPEN_POOL_TARGET,
    targetCourierUid: null,
    status: "open",
    revision: nextRevision,
    expiresAtMs: validUntilMs,
    displayOrderId: identity.displayOrderId,
    friendlyOrderId: typeof order.id === "string" ? order.id : null,
    pickupLabel: PICKUP_STORE_LABEL,
    deliveryArea,
    amountMinor,
    distanceMeters,
    declinedBy: [],
    terms,
    createdBy: approvedActor,
    createdAt: existing?.createdAt || Timestamp.fromMillis(now),
    updatedAt: Timestamp.fromMillis(now),
  };

  return {
    skipped: false,
    reused: false,
    offerId,
    amountMinor,
    displayOrderId: identity.displayOrderId,
    offer: offerRecord,
    orderPatch: {
      ...(order.displayOrderId ? {} : {displayOrderId: identity.displayOrderId}),
      courierDispatchState: "offer_open",
      openOfferId: offerId,
      openOfferAmountMinor: amountMinor,
      openOfferPublishedAt: FieldValue.serverTimestamp(),
    },
    write() {
      identity.write();
      tx.set(offerRef, offerRecord);
      tx.set(
          db.doc(`courierOfferAudit/${digest([offerId, nextRevision, "open"])}`),
          {
            offerId,
            orderId,
            pool: true,
            type: "open_pool_published",
            actorUid: approvedActor,
            revision: nextRevision,
            amountMinor,
            at: Timestamp.fromMillis(now),
          },
      );
    },
  };
}

/**
 * Garante de forma transacional que um pedido já em `Em Separação` possua
 * oferta aberta publicada na fila dos entregadores.
 * @param {Object} db Firestore Admin.
 * @param {string} orderId ID do pedido.
 * @param {string} [actorUid="store_auto_dispatch"] Autor.
 * @return {Promise<Object>} Resultado.
 */
async function ensureOpenOfferForOrder(db, orderId, actorUid = "store_auto_dispatch", opts = {}) {
  if (!id(orderId)) return {published: false, reason: "INVALID_ORDER_ID"};
  return db.runTransaction(async (tx) => {
    const orderRef = db.doc(`orders/${orderId}`);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) return {published: false, reason: "ORDER_NOT_FOUND"};
    const order = orderSnap.data() || {};
    if (order.status !== "Em Separação" || order.courierUid || !readyForDispatch(order)) {
      return {published: false, reason: "ORDER_NOT_WAITING_OFFER"};
    }
    const finSnap = await tx.get(db.doc(`orderFinancials/${orderId}`));
    if (!finSnap.exists) return {published: false, reason: "FINANCIAL_MISSING"};
    const plan = order.h03OfferId ? null :
      await prepareOpenOfferInTx(tx, db, orderId, order, finSnap.data(), actorUid);
    if (plan?.skipped) return {published: false, reason: "ALREADY_ASSIGNED"};
    let preSignedQrPayload = null;
    if (!order.pickupQrPayload && typeof opts.signOpenPoolTicket === "function") {
      preSignedQrPayload = await opts.signOpenPoolTicket(orderId);
      if (typeof preSignedQrPayload !== "string" || !preSignedQrPayload) throw new Error("PICKUP_QR_UNAVAILABLE");
    }
    plan?.write();
    const patch = {
      ...plan?.orderPatch,
      ...(preSignedQrPayload ? {
        pickupQrPayload: preSignedQrPayload,
        pickupTicketIssuedAt: FieldValue.serverTimestamp(),
      } : {}),
    };
    if (Object.keys(patch).length > 0) {
      tx.update(orderRef, {...patch, updatedAt: FieldValue.serverTimestamp()});
    }
    return {
      published: true,
      reused: !plan || plan.reused === true,
      offerId: plan?.offerId || order.h03OfferId,
      displayOrderId: plan?.displayOrderId,
      amountMinor: plan?.amountMinor,
      qrIssued: Boolean(preSignedQrPayload || order.pickupQrPayload),
    };
  });
}

async function propose(db, r) {
  authorize(r, ["operations_admin", "superadmin", "attendant"]);
  const d = r.data || {};
  fields(d, ["requestId", "orderId", "courierUid", "mode", "offerValiditySeconds"]);
  requestId(d);
  offerOptions(d);
  if (!id(d.orderId)) reject("INVALID_REQUEST");
  const rawTarget = d.courierUid == null || d.courierUid === "" ?
    OPEN_POOL_TARGET : d.courierUid;
  const isPoolOffer = rawTarget === OPEN_POOL_TARGET;
  if (!isPoolOffer && !id(rawTarget)) reject("INVALID_REQUEST");

  return db.runTransaction(async (tx) => {
    const uid = await admin(db, tx, r);
    const rec = await receipt(tx, db, uid, d, "offer");
    if (rec.result) return rec.result;

    const orderRef = db.doc("orders/" + d.orderId);
    const order = (await tx.get(orderRef)).data();
    if (!order || order.courierUid || order.h03OfferId || order.courierPaid ||
        order.courierSettlementId || order.courierPickedUpAt) {
      reject("ORDER_ALREADY_ASSIGNED");
    }
    if (!readyForDispatch(order) || !["Novo", "Em Separação"].includes(order.status)) {
      reject("ORDER_NOT_ELIGIBLE");
    }
    if ((await tx.get(db.doc("courierRemunerationOrders/" + d.orderId))).exists) {
      reject("ORDER_REMUNERATION_REQUIRES_REVIEW");
    }
    const officialFin = (await tx.get(db.doc("orderFinancials/" + d.orderId))).data();

    if (isPoolOffer) {
      const plan = await prepareOpenOfferInTx(tx, db, d.orderId, order, officialFin, uid, {
        mode: d.mode,
        offerValiditySeconds: d.offerValiditySeconds,
        forceRefresh: true,
      });
      plan.write();
      tx.update(orderRef, {...plan.orderPatch, updatedAt: FieldValue.serverTimestamp()});
      return done(tx, rec, offerView(plan.offer));
    }

    const c = (await tx.get(db.doc("couriers/" + rawTarget))).data();
    const review = (await tx.get(db.doc("courierMotofreteReviews/" + rawTarget))).data();
    const now = Date.now();
    await assertCustomerAccountActive(db, rawTarget, tx);
    await assertCurrentCourierAcceptance(db, rawTarget, tx);
    // Não bloqueia por c.online !== true nem exige courierMotofreteReviews separado para entregador aprovado.
    if (!isCourierEligibleForOffer(c, review)) {
      reject("COURIER_NOT_ELIGIBLE");
    }
    const quote = /^[a-f0-9]{64}$/.test(order.deliveryQuoteId || "") ?
      (await tx.get(db.doc("deliveryQuotes/" + order.deliveryQuoteId))).data() : null;
    const distanceMeters = resolveVerifiedDistanceMeters(quote, order, d.orderId);
    if (distanceMeters === null) reject("DISTANCE_NOT_VERIFIED");
    const amountMinor = freightMinor(order, officialFin);
    const deliveryArea = buildSanitizedDeliveryArea(order);
    const identity = await prepareOperationalId(tx, db, d.orderId, order);
    const offerId = digest([uid, d.requestId]);
    const terms = buildApprovedTerms({
      offerId,
      revision: 1,
      orderId: d.orderId,
      courierUid: rawTarget,
      amountMinor,
      mode: d.mode,
      validUntilMs: now + d.offerValiditySeconds * 1000,
      approvedBy: uid,
      distanceMeters,
      quoteId: order.deliveryQuoteId,
    });
    const input = {order: {...order, id: d.orderId, revision: 1}, terms};
    const planned = core.propose(
        input,
        {
          uid,
          authenticated: true,
          anonymous: false,
          canOfferForPitStop: true,
          existingDispatchGuardsPassed: true,
          currentPolicyAccepted: true,
          courierApproved: true,
          motofreteVerified: true,
          available: true,
        },
        {
          requestId: d.requestId,
          offerId,
          orderId: d.orderId,
          courierUid: rawTarget,
          termsId: offerId,
          expectedOrderRevision: 1,
        },
        now,
    );
    const offer = {
      ...planned.result,
      pool: false,
      displayOrderId: identity.displayOrderId,
      friendlyOrderId: typeof order.id === "string" ? order.id : null,
      pickupLabel: PICKUP_STORE_LABEL,
      deliveryArea,
      amountMinor,
      distanceMeters,
      createdBy: uid,
      ...(typeof r.auth?.token?.attendantName === "string" &&
        r.auth.token.attendantName.trim() ?
        {createdByName: r.auth.token.attendantName.trim()} : {}),
      createdAt: Timestamp.now(),
    };
    identity.write();
    tx.create(db.doc("courierOffers/" + offerId), offer);
    tx.create(db.doc("courierOfferAudit/" + digest([offerId, "offered"])), {
      offerId,
      type: "offered",
      actorUid: uid,
      targetCourierUid: rawTarget,
      courierWasOnline: c.online === true,
      at: Timestamp.now(),
    });
    tx.update(orderRef, {
      ...(order.displayOrderId ? {} : {displayOrderId: identity.displayOrderId}),
      courierDispatchState: "offer_open",
      updatedAt: FieldValue.serverTimestamp(),
    });
    return done(tx, rec, offerView(offer));
  });
}

async function listOffers(db, r) {
  const uid = requireCourierIdentity(r);
  return db.runTransaction(async (tx) => {
    await assertCustomerAccountActive(db, uid, tx);
    const courierSnap = await tx.get(db.doc("couriers/" + uid));
    const reviewSnap = await tx.get(db.doc("courierMotofreteReviews/" + uid));
    if (!courierSnap.exists || !isCourierEligibleForOffer(courierSnap.data(), reviewSnap.data())) {
      return {offers: []};
    }
    const now = Date.now();
    // Consultas single-field sem necessidade de índice composto no Firestore.
    const targetedSnap = await tx.get(
        db.collection("courierOffers").where("courierUid", "==", uid).limit(100),
    );
    const openPoolSnap = await tx.get(
        db.collection("courierOffers").where("status", "==", "open").limit(100),
    );

    const byOrder = new Map();
    for (const doc of openPoolSnap.docs) {
      const o = doc.data();
      if (!o || o.status !== "open" || !(o.expiresAtMs > now)) continue;
      if (o.courierUid && o.courierUid !== OPEN_POOL_TARGET && o.courierUid !== uid) continue;
      if (Array.isArray(o.declinedBy) && o.declinedBy.includes(uid)) continue;
      byOrder.set(o.orderId, offerView(o, uid));
    }
    for (const doc of targetedSnap.docs) {
      const o = doc.data();
      if (!o || !["offered", "open"].includes(o.status) || !(o.expiresAtMs > now)) continue;
      // Oferta nominal direcionada tem precedência sobre oferta de pool do mesmo pedido.
      byOrder.set(o.orderId, offerView(o, uid));
    }

    const offers = [...byOrder.values()].sort((a, b) => a.expiresAtMs - b.expiresAtMs);
    return {offers};
  });
}

async function decide(db, r, defaultDecision = null) {
  const uid = requireCourierIdentity(r);
  const rawData = r.data && typeof r.data === "object" && !Array.isArray(r.data) ? r.data : null;
  if (!rawData) reject("INVALID_REQUEST", "invalid-argument");
  const d = defaultDecision && rawData.decision === undefined ?
    {...rawData, decision: defaultDecision} : rawData;
  fields(d, ["requestId", "offerId", "decision", "offerRevision", "termsDigest"]);
  requestId(d);
  if (!id(d.offerId) || !["accept", "decline"].includes(d.decision)) {
    reject("INVALID_REQUEST", "invalid-argument");
  }
  if (d.offerRevision !== undefined &&
      (!Number.isSafeInteger(d.offerRevision) || d.offerRevision < 1)) {
    reject("INVALID_REQUEST", "invalid-argument");
  }
  return db.runTransaction(async (tx) => {
    await assertCustomerAccountActive(db, uid, tx);
    const rec = await receipt(tx, db, uid, d, "decision");
    if (rec.result) return rec.result;

    const ref = db.doc("courierOffers/" + d.offerId);
    const offer = (await tx.get(ref)).data();
    if (!offer) reject("OFFER_NOT_FOUND", "not-found");

    const isPoolOffer = offer.pool === true ||
      !offer.courierUid ||
      offer.courierUid === OPEN_POOL_TARGET;
    if (!isPoolOffer && offer.courierUid !== uid) {
      reject("OFFER_NOT_OWNED", "permission-denied");
    }

    const now = Date.now();
    if (!["offered", "open"].includes(offer.status) || offer.expiresAtMs <= now) {
      if (offer.status === "accepted" &&
          (offer.acceptedByUid && offer.acceptedByUid !== uid ||
            offer.courierUid && offer.courierUid !== uid && offer.courierUid !== OPEN_POOL_TARGET)) {
        reject("OFFER_ALREADY_TAKEN", "already-exists");
      }
      reject("OFFER_NOT_CURRENT");
    }
    if (d.offerRevision !== undefined && offer.revision !== d.offerRevision) {
      reject("OFFER_NOT_CURRENT", "aborted");
    }

    // Verifica integridade do digest (aceita tanto digest original de pool quanto digest projetado ao viewer).
    const canonicalDigest = core.termsDigest(offer.terms);
    const viewerDigest = isPoolOffer ?
      core.termsDigest({...offer.terms, courierUid: uid}) : canonicalDigest;
    if (d.termsDigest !== undefined &&
        d.termsDigest !== "" &&
        d.termsDigest !== canonicalDigest &&
        d.termsDigest !== viewerDigest) {
      reject("TERMS_CHANGED");
    }

    // Recusa: em oferta aberta de pool, apenas oculta para este entregador sem encerrar a oferta para os demais.
    if (d.decision === "decline") {
      if (isPoolOffer) {
        const declinedBy = Array.isArray(offer.declinedBy) ?
          [...new Set([...offer.declinedBy, uid])] : [uid];
        tx.update(ref, {
          declinedBy,
          updatedAt: Timestamp.fromMillis(now),
        });
      } else {
        tx.update(ref, {
          status: "declined",
          revision: offer.revision + 1,
          decidedAt: Timestamp.fromMillis(now),
        });
      }
      tx.create(db.doc("courierOfferAudit/" + digest([uid, d.requestId])), {
        offerId: offer.id,
        pool: isPoolOffer,
        type: "decline",
        actorUid: uid,
        at: Timestamp.fromMillis(now),
        termsDigest: canonicalDigest,
      });
      return done(tx, rec, {status: "declined", offerId: offer.id});
    }

    // Aceite transacional protegido contra concorrência entre entregadores.
    const orderRef = db.doc("orders/" + offer.orderId);
    const order = (await tx.get(orderRef)).data();
    const c = await requireApprovedCourier(db, r, tx);
    await assertCurrentCourierAcceptance(db, uid, tx);
    const review = (await tx.get(db.doc("courierMotofreteReviews/" + uid))).data();
    if (!isCourierEligibleForOffer(c.profile, review)) {
      reject("COURIER_NOT_ELIGIBLE");
    }

    const remunOrderRef = db.doc("courierRemunerationOrders/" + offer.orderId);
    if ((await tx.get(remunOrderRef)).exists || !order || order.courierUid || order.h03OfferId) {
      reject("OFFER_ALREADY_TAKEN", "already-exists");
    }
    if (!readyForDispatch(order) || !["Novo", "Em Separação"].includes(order.status)) {
      reject("ORDER_NOT_ELIGIBLE");
    }
    if (offer.terms.remunerationRule !== RULE ||
        offer.terms.tableVersion !== RULE ||
        offer.terms.retentionMinor !== 0 ||
        offer.terms.sourceDeliveryFeeMinor !== offer.terms.amountMinor) {
      reject("TERMS_CHANGED");
    }
    if (offer.terms.quoteId) {
      const quote = (await tx.get(db.doc("deliveryQuotes/" + offer.terms.quoteId))).data();
      const verifiedDistance = resolveVerifiedDistanceMeters(quote, order, offer.orderId);
      if (order.deliveryQuoteId !== offer.terms.quoteId ||
          (verifiedDistance ?? 0) !== offer.distanceMeters) {
        reject("TERMS_CHANGED");
      }
    }
    const officialFin = (await tx.get(db.doc("orderFinancials/" + offer.orderId))).data();
    if (freightMinor(order, officialFin) !== offer.terms.amountMinor) {
      reject("TERMS_CHANGED");
    }

    const poolOfferId = `pool_${offer.orderId}`;
    const poolOfferRef = db.doc(`courierOffers/${poolOfferId}`);
    const poolOfferSnap = offer.id === poolOfferId ? null : await tx.get(poolOfferRef);

    const identity = await prepareOperationalId(tx, db, offer.orderId, order);
    const previous = (await tx.get(db.doc("courierDeliveries/" + offer.orderId))).data();
    let plan = planCourierDelivery({
      orderId: offer.orderId,
      order: {...order, displayOrderId: identity.displayOrderId},
      previous: previous || {},
      exists: !!previous,
      registered: true,
      now: Timestamp.fromMillis(now),
      binding: {courierUid: uid, status: order.status},
    });
    if (plan.revoked) {
      // Fallback defensivo se o cliente cadastrou e-mail como nome ou telefone na referência:
      // remove PII dos campos livres da projeção sem bloquear o aceite legítimo do entregador.
      const fallbackCustomerName = typeof order.customerName === "string" &&
          order.customerName.includes("@") ?
        (order.customerName.split("@")[0].replace(/[^A-Za-zÀ-ÿ0-9 ._-]/g, "").trim() || "Cliente Chamaê") :
        "Cliente Chamaê";
      plan = planCourierDelivery({
        orderId: offer.orderId,
        order: {
          ...order,
          displayOrderId: identity.displayOrderId,
          customerName: fallbackCustomerName,
          complement: "",
          reference: "",
          deliveryAddress: order.deliveryAddress && typeof order.deliveryAddress === "object" ? {
            ...order.deliveryAddress,
            complement: "",
            reference: "",
          } : order.deliveryAddress,
        },
        previous: previous || {},
        exists: !!previous,
        registered: true,
        now: Timestamp.fromMillis(now),
        binding: {courierUid: uid, status: order.status},
      });
    }
    if (plan.revoked) reject("DELIVERY_PROJECTION_INVALID");

    const assignmentId = randomUUID();
    const acceptedAtTs = Timestamp.fromMillis(now);
    const acceptedTerms = buildApprovedTerms({
      offerId: offer.id,
      revision: offer.terms.revision,
      orderId: offer.orderId,
      courierUid: uid,
      amountMinor: offer.terms.amountMinor,
      mode: offer.terms.mode,
      validUntilMs: offer.terms.validUntilMs,
      approvedBy: offer.terms.approvedBy,
      distanceMeters: offer.distanceMeters,
      quoteId: offer.terms.quoteId,
    });

    // Se o entregador acabou de virar Off -> On no app, garante online: true atomicamente.
    const activeCourierProfile = {...c.profile, online: true};
    if (c.profile.online !== true) {
      tx.update(db.doc("couriers/" + uid), {
        online: true,
        updatedAt: acceptedAtTs,
      });
    }

    identity.write();
    tx.update(ref, {
      status: "accepted",
      courierUid: uid,
      acceptedByUid: uid,
      acceptedAt: acceptedAtTs,
      terms: acceptedTerms,
      revision: offer.revision + 1,
      decidedAt: acceptedAtTs,
      updatedAt: acceptedAtTs,
    });
    if (poolOfferSnap && poolOfferSnap.exists &&
        ["open", "offered"].includes(poolOfferSnap.data()?.status)) {
      tx.update(poolOfferRef, {
        status: "superseded",
        supersededByOfferId: offer.id,
        revision: (poolOfferSnap.data().revision || 1) + 1,
        updatedAt: acceptedAtTs,
      });
    }

    tx.create(db.doc("courierOfferAudit/" + digest([uid, d.requestId])), {
      offerId: offer.id,
      pool: isPoolOffer,
      type: "accept",
      actorUid: uid,
      at: acceptedAtTs,
      termsDigest: acceptedTerms.digest,
    });

    tx.update(orderRef, {
      courierUid: uid,
      courierName: c.profile.name,
      courierPhoto: c.profile.profilePhoto || "",
      displayOrderId: identity.displayOrderId,
      assignedAt: acceptedAtTs,
      courierAssignedAt: acceptedAtTs,
      acceptedAt: acceptedAtTs,
      expectedPickupBy: Timestamp.fromMillis(now + PICKUP_DEADLINE_MS),
      courierAssignmentId: assignmentId,
      courierAssignmentExpiresAt: Timestamp.fromMillis(now + 8 * 60 * 60 * 1000),
      courierPickupState: "accepted",
      courierDispatchState: "assigned",
      h03OfferId: offer.id,
      updatedAt: acceptedAtTs,
    });
    tx.create(db.doc("courierPickupAssignments/" + assignmentId), {
      orderId: offer.orderId,
      courierUid: uid,
      status: "active",
      createdAt: acceptedAtTs,
    });
    tx.create(remunOrderRef, {
      orderId: offer.orderId,
      offerId: offer.id,
      courierUid: uid,
      assignmentId,
      amountMinor: acceptedTerms.amountMinor,
      termsDigest: acceptedTerms.digest,
      acceptedAt: acceptedAtTs,
    });
    tx.create(db.doc("courierRemunerationAgreements/" + offer.id), {
      offerId: offer.id,
      orderId: offer.orderId,
      courierUid: uid,
      assignmentId,
      displayOrderId: identity.displayOrderId,
      terms: acceptedTerms,
      distanceMeters: offer.distanceMeters,
      acceptedAt: acceptedAtTs,
      status: "accepted",
    });
    writeCourierDelivery(tx, {
      plan,
      deliveryRef: db.doc("courierDeliveries/" + offer.orderId),
      auditRef: db.collection("courierDeliveryAudit").doc(),
      orderId: offer.orderId,
      previous: previous || {},
      actorUid: uid,
    });
    enqueueNotice(tx, db, offer.orderId, assignmentId, uid, activeCourierProfile);

    return done(tx, rec, {
      status: "accepted",
      offerId: offer.id,
      orderId: offer.orderId,
      assignmentId,
      displayOrderId: identity.displayOrderId,
    });
  });
}

// Immutable, minimal server-observed stages. Trigger retry uses the event ID.
async function observe(db, orderId, eventId, order) {
  if (!id(orderId) || !order?.h03OfferId) return;
  const offerId = order.h03OfferId;
  return db.runTransaction(async (tx) => {
    const ref = db.doc("courierRemunerationAgreements/" + offerId);
    const a = (await tx.get(ref)).data();
    const eventRef = db.doc("courierRemunerationStages/" + digest([orderId, eventId]));
    if (!a || (await tx.get(eventRef)).exists) return;
    const stage = {
      offerId,
      orderId,
      courierUid: a.courierUid,
      assignmentId: a.assignmentId,
      status: order.status || null,
      pickupState: order.courierPickupState || null,
      phase: order.courierDeliveryPhase || null,
      serverAcknowledged: true,
      observedAt: Timestamp.now(),
    };
    for (const k of ["courierPickedUpAt", "courierArrivedAt", "completedAt", "courierAssignedAt", "dispatchedAt"]) {
      if (order[k] instanceof Timestamp) stage[k] = order[k];
    }
    tx.create(eventRef, stage);
    if (/cancel/i.test(order.status || "") ||
        order.deliveryIncidentStatus && order.deliveryIncidentStatus !== "resolved" ||
        order.courierUid !== a.courierUid) {
      tx.set(db.doc("courierRemunerationReviews/" + offerId), {
        offerId,
        orderId,
        courierUid: a.courierUid,
        status: "pendingRulesAndReview",
        amountMinor: null,
        calculationEnabled: false,
        reason: "Ocorrência operacional autoritativa",
        updatedAt: Timestamp.now(),
      }, {merge: true});
    }
  });
}

async function incident(db, r) {
  const uid = requireCourierIdentity(r);
  const d = r.data;
  fields(d, ["requestId", "offerId", "kind", "reason"]);
  requestId(d);
  if (!id(d.offerId) || !["cancellation", "return"].includes(d.kind)) reject("INVALID_REQUEST");
  const reason = text(d.reason);
  return db.runTransaction(async (tx) => {
    await assertCustomerAccountActive(db, uid, tx);
    const rec = await receipt(tx, db, uid, d, "incident");
    if (rec.result) return rec.result;
    const a = (await tx.get(db.doc("courierRemunerationAgreements/" + d.offerId))).data();
    if (!a) reject("AGREEMENT_NOT_FOUND");
    if (a.courierUid !== uid) await admin(db, tx, r);
    const order = (await tx.get(db.doc("orders/" + a.orderId))).data();
    if (!order || a.settlementId) reject("REVIEW_NOT_AVAILABLE");
    const event = {
      offerId: d.offerId,
      orderId: a.orderId,
      courierUid: a.courierUid,
      kind: d.kind,
      reason,
      actorUid: uid,
      at: Timestamp.now(),
      status: "reportedPendingVerification",
    };
    tx.create(db.doc("courierRemunerationIncidentEvents/" + digest([uid, d.requestId])), event);
    tx.set(db.doc("courierRemunerationReviews/" + d.offerId), {
      ...event,
      status: "pendingRulesAndReview",
      amountMinor: null,
      deductionsMinor: null,
      calculationEnabled: false,
    }, {merge: true});
    return done(tx, rec, {status: "pendingRulesAndReview"});
  });
}

async function cash(db, r) {
  authorize(r, ["superadmin", "finance", "operations_admin"]);
  return db.runTransaction(async (tx) => {
    const actor = authorize(r, ["superadmin", "finance", "operations_admin"]);
    await assertCustomerAccountActive(db, actor, tx);
    if ((await tx.get(db.doc("couriers/" + actor))).exists) reject("ADMIN_ACCOUNT_REQUIRED");
    const agreements = await tx.get(
        db.collection("courierRemunerationAgreements").orderBy("acceptedAt", "desc").limit(100),
    );
    const receipts = await tx.get(
        db.collection("courierRemunerationSettlements").orderBy("createdAt", "desc").limit(30),
    );
    const rows = [];
    for (const doc of agreements.docs) {
      const a = doc.data();
      const o = (await tx.get(db.doc("orders/" + a.orderId))).data();
      const review = (await tx.get(db.doc("courierRemunerationReviews/" + doc.id))).data();
      rows.push({
        ...a,
        review: review ?? null,
        orderStatus: o?.status ?? null,
        eligible: !!o && o.status === "Concluído" && o.paymentStatus === "Pago" && !review && !a.settlementId,
      });
    }
    return {agreements: rows, receipts: receipts.docs.map((d) => ({id: d.id, ...d.data()}))};
  });
}

async function reviewDetail(db, r) {
  authorize(r, ["superadmin", "finance", "operations_admin"]);
  fields(r.data, ["offerId"]);
  if (!id(r.data.offerId)) reject("INVALID_REQUEST");
  return db.runTransaction(async (tx) => {
    const uid = authorize(r, ["superadmin", "finance", "operations_admin"]);
    await assertCustomerAccountActive(db, uid, tx);
    if ((await tx.get(db.doc("couriers/" + uid))).exists) reject("ADMIN_ACCOUNT_REQUIRED");
    const a = (await tx.get(db.doc("courierRemunerationAgreements/" + r.data.offerId))).data();
    if (!a) reject("AGREEMENT_NOT_FOUND");
    const review = (await tx.get(db.doc("courierRemunerationReviews/" + r.data.offerId))).data();
    const result = {agreement: a, review: review ?? null, calculationEnabled: false};
    for (const [key, collection] of [["stages", "courierRemunerationStages"], ["reports", "courierRemunerationIncidentEvents"]]) {
      const rows = await tx.get(db.collection(collection).where("offerId", "==", r.data.offerId).limit(201));
      result[key] = rows.docs.slice(0, 200).map((d) => ({id: d.id, ...d.data()}));
      result[key + "Truncated"] = rows.size > 200;
    }
    return result;
  });
}

async function settle(db, r) {
  authorize(r, ["superadmin", "finance"]);
  const d = r.data;
  fields(d, ["requestId", "offerIds", "proofReference", "reason", "confirmExternalPayment"]);
  requestId(d);
  if (d.confirmExternalPayment !== true || !Array.isArray(d.offerIds) ||
      !d.offerIds.length || d.offerIds.length > 100 || !d.offerIds.every(id) ||
      new Set(d.offerIds).size !== d.offerIds.length) {
    reject("INVALID_SETTLEMENT");
  }
  const proofReference = text(d.proofReference);
  const reason = text(d.reason);
  return db.runTransaction(async (tx) => {
    const uid = authorize(r, ["superadmin", "finance"]);
    await assertCustomerAccountActive(db, uid, tx);
    if ((await tx.get(db.doc("couriers/" + uid))).exists) reject("ADMIN_ACCOUNT_REQUIRED");
    const rec = await receipt(tx, db, uid, d, "settlement");
    if (rec.result) return rec.result;
    let courierUid;
    let mode;
    let totalMinor = 0;
    const lines = [];
    for (const offerId of d.offerIds) {
      const a = (await tx.get(db.doc("courierRemunerationAgreements/" + offerId))).data();
      if (!a || a.settlementId) reject("ALREADY_SETTLED_OR_MISSING");
      const o = (await tx.get(db.doc("orders/" + a.orderId))).data();
      const review = await tx.get(db.doc("courierRemunerationReviews/" + offerId));
      const ledger = (await tx.get(db.doc("courierRemunerationOrders/" + a.orderId))).data();
      if (ledger && (ledger.settlementId || ledger.offerId !== offerId ||
          ledger.courierUid !== a.courierUid || ledger.assignmentId !== a.assignmentId ||
          ledger.termsDigest !== a.terms.digest) ||
          a.terms.remunerationRule === RULE && !ledger ||
          lines.some((l) => l.orderId === a.orderId)) {
        reject("ORDER_REMUNERATION_REQUIRES_REVIEW");
      }
      if (review.exists || !o || o.h03OfferId !== offerId ||
          o.courierUid !== a.courierUid || o.courierAssignmentId !== a.assignmentId ||
          o.status !== "Concluído" || o.paymentStatus !== "Pago" ||
          !(o.completedAt instanceof Timestamp) || o.courierPaid ||
          o.courierSettlementId ||
          o.deliveryIncidentStatus && o.deliveryIncidentStatus !== "resolved") {
        reject("SETTLEMENT_REQUIRES_REVIEW");
      }
      if (a.terms.digest !== core.termsDigest(a.terms) ||
          a.terms.payerCnpj !== core.PAYER ||
          !Number.isSafeInteger(a.terms.amountMinor) ||
          a.terms.amountMinor < 0) {
        reject("REMUNERATION_INVALID");
      }
      if (courierUid && courierUid !== a.courierUid || mode && mode !== a.terms.mode) {
        reject("MIXED_SETTLEMENT");
      }
      courierUid = a.courierUid;
      mode = a.terms.mode;
      totalMinor += a.terms.amountMinor;
      if (!Number.isSafeInteger(totalMinor)) reject("TOTAL_INVALID");
      lines.push({
        offerId,
        orderId: a.orderId,
        displayOrderId: a.displayOrderId,
        amountMinor: a.terms.amountMinor,
        termsDigest: a.terms.digest,
        tableVersion: a.terms.tableVersion,
      });
    }
    const c = (await tx.get(db.doc("couriers/" + courierUid))).data();
    if (!c) reject("COURIER_NOT_FOUND");
    if (mode === "shiftClosing" && c.online !== false) reject("SHIFT_NOT_CLOSED");
    const settlementId = digest([uid, d.requestId]);
    const record = {
      id: settlementId,
      payerCnpj: core.PAYER,
      courierUid,
      mode,
      totalMinor,
      currency: "BRL",
      lines,
      proofReference,
      reason,
      recordedBy: uid,
      createdAt: Timestamp.now(),
      status: "externalPaymentRecorded",
      transferExecuted: false,
    };
    for (const line of lines) {
      tx.update(db.doc("courierRemunerationAgreements/" + line.offerId), {
        settlementId,
        status: "settled",
      });
      tx.set(db.doc("courierRemunerationOrders/" + line.orderId), {
        orderId: line.orderId,
        offerId: line.offerId,
        courierUid,
        settlementId,
        amountMinor: line.amountMinor,
        termsDigest: line.termsDigest,
        settledAt: Timestamp.now(),
      }, {merge: true});
    }
    tx.create(db.doc("courierRemunerationSettlements/" + settlementId), record);
    return done(tx, rec, {settlementId});
  });
}

async function ownAgreements(db, r) {
  const uid = requireCourierIdentity(r);
  await assertCustomerAccountActive(db, uid);
  const rows = await db.collection("courierRemunerationAgreements")
      .where("courierUid", "==", uid)
      .limit(200)
      .get();
  return {
    agreements: rows.docs.map((d) => {
      const a = d.data();
      return {
        offerId: d.id,
        displayOrderId: a.displayOrderId,
        amountMinor: a.terms.amountMinor,
        mode: a.terms.mode,
        status: a.status,
      };
    }),
  };
}

function createCourierRemuneration(db) {
  const options = {region: "southamerica-east1", maxInstances: 10};
  const methods = {
    chamaeObterRemuneracaoMotoboy: getTable,
    chamaeSalvarRemuneracaoMotoboy: saveTable,
    chamaeVerificarDocumentosMotofrete: reviewDocuments,
    chamaeOfertarEntrega: propose,
    chamaeMinhasOfertas: listOffers,
    chamaeResponderOferta: decide,
    chamaeAceitarOfertaEntrega: (firestoreDb, req) => decide(firestoreDb, req, "accept"),
    chamaeMeusAcertosRemuneracao: ownAgreements,
    chamaeRegistrarOcorrenciaRemuneracao: incident,
    chamaeCaixaRemuneracao: cash,
    chamaeDetalharRevisaoRemuneracao: reviewDetail,
    chamaeRegistrarAcertoRemuneracao: settle,
  };
  const exports = {};
  for (const [fnName, fn] of Object.entries(methods)) {
    exports[fnName] = onCall(options, async (r) => {
      try {
        return await fn(db, r);
      } catch (e) {
        if (e instanceof HttpsError) throw e;
        throw new HttpsError("failed-precondition", e.code || "H03_OPERATION_BLOCKED");
      }
    });
  }
  exports.chamaeRegistrarEtapasRemuneracao = onDocumentWritten(
      {document: "orders/{orderId}", region: "southamerica-east1", retry: true},
      (e) => e.data?.after.exists ? observe(db, e.params.orderId, e.id, e.data.after.data()) : null,
  );
  return exports;
}

module.exports = {
  OPEN_POOL_TARGET,
  PICKUP_STORE_LABEL,
  buildSanitizedDeliveryArea,
  resolveVerifiedDistanceMeters,
  freightMinor,
  RULE,
  table,
  calculate,
  routeDistance,
  motofrete,
  isCourierEligibleForOffer,
  prepareOpenOfferInTx,
  ensureOpenOfferForOrder,
  saveTable,
  getTable,
  reviewDocuments,
  propose,
  listOffers,
  decide,
  observe,
  incident,
  cash,
  reviewDetail,
  settle,
  createCourierRemuneration,
};
