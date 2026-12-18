"use strict";
// Reads the existing receiver cursor + immutable ACK in the order transaction.
// No stock projection, reservation ledger, heartbeat or commercial release.
const {normalize, observationFingerprint, observationKey} =
    require("./grancheff-stock-observation");
const {serverClock} = require("./order-acceptance");
const {isCommerciallyBlocked, categoryReviewRequired} = require("./catalog-commercial-policy");
const positive = value => Number.isSafeInteger(value) && value > 0;
const fail = code => {
  const error = new Error(code);
  error.financeiro = true;
  throw error;
};

function managed(product) {
  return product.PRO_CODIGO != null || product.source === "grancheff";
}

// Provenance is the server receiver's verified machine context, not the hash
// alone. Client Security Rules must continue denying writes to these records.
function validateEvidence(cursor, receipt, product, projectId, nowMs) {
  const accepted = cursor.acceptance;
  const fields = ["schemaVersion", "projectId", "issuer", "audience",
    "machineEmail", "machineSubject", "maxReadAgeMs"];
  let origin;
  try { origin = new URL(accepted?.audience); }
  catch (_) { origin = null; }
  if (!accepted || accepted.schemaVersion !== 1 || accepted.projectId !== projectId ||
      !["accounts.google.com", "https://accounts.google.com"].includes(accepted.issuer) ||
      !origin || origin.protocol !== "https:" || !origin.hostname.endsWith(".run.app") ||
      origin.origin !== accepted.audience ||
      !/^[a-z0-9_-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(accepted.machineEmail) ||
      !/^[0-9]{1,30}$/.test(accepted.machineSubject) || !positive(accepted.maxReadAgeMs) ||
      !receipt.acceptance || fields.some(key => receipt.acceptance[key] !== accepted[key])) {
    fail("GRANCHEFF_PROVENANCE_UNVERIFIED");
  }
  let envelope;
  try { envelope = normalize(cursor.observation, cursor); }
  catch (_) { fail("GRANCHEFF_OBSERVATION_INVALID"); }
  const code = envelope.product.sourceProductId;
  const fingerprint = observationFingerprint(envelope);
  const ack = receipt.ack;
  if (cursor.productId !== product.id || String(code) !== String(product.PRO_CODIGO) ||
      cursor.sequence !== envelope.sequence || cursor.fingerprint !== fingerprint ||
      receipt.fingerprint !== fingerprint || receipt.receivedAtMs !== cursor.receivedAtMs ||
      !ack || ack.schemaVersion !== 1 || ack.accepted !== true || ack.sellable !== false ||
      ack.sequence !== cursor.sequence || ack.sourceProductId !== code ||
      ack.productId !== product.id || ack.fingerprint !== fingerprint || cursor.sellable !== false) {
    fail("GRANCHEFF_RECEIPT_CONFLICT");
  }
  const observedAtMs = Date.parse(envelope.product.syncedAt);
  if (!Number.isSafeInteger(nowMs) || !positive(observedAtMs) ||
      cursor.observedAtMs !== observedAtMs || !positive(cursor.receivedAtMs) ||
      observedAtMs > cursor.receivedAtMs || cursor.receivedAtMs > nowMs) {
    fail("GRANCHEFF_OBSERVATION_TIME_INVALID");
  }
  // Receipt replay, delivery time and heartbeat never renew the Oracle read.
  if (nowMs - observedAtMs > accepted.maxReadAgeMs) fail("GRANCHEFF_STOCK_STALE");
  const balance = envelope.product.rawPhysicalStock;
  const reserved = product.reservedStock ?? 0;
  if (!Number.isSafeInteger(balance) || balance < 0 ||
      !Number.isSafeInteger(product.stock) || product.stock < 0 ||
      !Number.isSafeInteger(reserved) || reserved < 0) {
    fail("GRANCHEFF_BALANCE_UNVERIFIED");
  }
  return {sequence: cursor.sequence, observedAtMs, maxReadAgeMs: accepted.maxReadAgeMs,
    fingerprint, available: Math.max(0, Math.min(product.stock, balance) - reserved)};
}

async function prepareGranCheffStock(tx, db, product, quantity) {
  if (!managed(product)) return null;
  if (isCommerciallyBlocked(product) || categoryReviewRequired(product)) {
    fail("PRODUTO_BLOQUEADO_COMERCIALMENTE");
  }
  if (product.isActive === false) fail("PRODUTO_INATIVO");
  if (!/^[1-9][0-9]{0,5}$/.test(String(product.PRO_CODIGO)) || !positive(quantity)) {
    fail("GRANCHEFF_MAPPING_REQUIRED");
  }
  const matches = await tx.get(db.collection("grancheffStockObservations")
      .where("productId", "==", product.id).limit(2));
  if (matches.size !== 1) fail(matches.empty ?
    "GRANCHEFF_OBSERVATION_MISSING" : "GRANCHEFF_OBSERVATION_AMBIGUOUS");
  const snapshot = matches.docs[0];
  const cursor = snapshot.data();
  if (snapshot.id !== observationKey(cursor.storeId, cursor.sourceId, Number(product.PRO_CODIGO))) {
    fail("GRANCHEFF_MAPPING_CONFLICT");
  }
  const receiptRef = db.collection("grancheffStockObservations").doc(snapshot.id)
      .collection("receipts").doc(String(cursor.sequence));
  const receipt = await tx.get(receiptRef);
  if (!receipt.exists) fail("GRANCHEFF_RECEIPT_MISSING");
  const evidence = validateEvidence(cursor, receipt.data(), product, db.projectId, serverClock.now());
  if (evidence.available < quantity) fail("GRANCHEFF_STOCK_INSUFFICIENT");
  return {...evidence, storeId: cursor.storeId, sourceId: cursor.sourceId};
}

module.exports = {prepareGranCheffStock, validateEvidence};
