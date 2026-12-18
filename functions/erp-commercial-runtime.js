"use strict";
const {prepareQuote, normalizeOracleRow} = require("./erp-commercial-preparation");
const {prepareGranCheffStock} = require("./grancheff-stock-freshness");
const {createCloneTransport, validateTarget} = require("./erp-clone-transport");
const {digest, fail} = require("./erp-coordinator");
const emulatorPorts = new WeakMap();
const sha = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const managed = product => product.PRO_CODIGO != null || product.source === "grancheff";
function local(db) {
  return db.projectId === "demo-chamae-rules" && process.env.GCLOUD_PROJECT === db.projectId &&
    process.env.FIRESTORE_EMULATOR_HOST === "127.0.0.1:8343";
}
function assertEnvironment(db) {
  if (!local(db) && (db.projectId !== "chamae-delivery-staging" ||
      process.env.GCLOUD_PROJECT !== db.projectId || process.env.FIRESTORE_EMULATOR_HOST ||
      process.env.GOOGLE_CLOUD_PROJECT && process.env.GOOGLE_CLOUD_PROJECT !== db.projectId)) fail("GRANCHEFF_COMMERCIAL_RELEASE_PENDING");
}
function registerEmulatorTransport(db, ports) {
  if (!local(db) || typeof ports?.execute !== "function" || typeof ports?.readEvent !== "function") fail("ERP_LOCAL_PORT_REJECTED");
  emulatorPorts.set(db, ports);
}
async function readPolicy(tx, db, now, recovery = false) {
  assertEnvironment(db);
  const snapshot = await tx.get(db.collection("erpCommercialPolicies").doc("current"));
  const p = snapshot.exists ? snapshot.data() : null;
  if (!p || p.schemaVersion !== 1 || p.environment !== "isolated-staging" || p.projectId !== db.projectId ||
      typeof p.version !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(p.storeId || "") ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(p.sourceId || "") || !p.transport ||
      !sha(p.transport.identitySha256) || !sha(p.transport.qualificationEvidenceSha256) ||
      !sha(p.authorizationEvidenceSha256) || !sha(p.priceUnitEvidenceSha256) ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(p.transport.cloneId || "") || p.transport.environment !== "isolated-clone" || p.transport.projectId !== db.projectId ||
      !Number.isSafeInteger(now) || !Number.isSafeInteger(p.notBeforeMs) || now < p.notBeforeMs ||
      !Number.isSafeInteger(p.notAfterMs) || !Number.isSafeInteger(p.recoveryNotAfterMs) ||
      (recovery ? now >= p.recoveryNotAfterMs : p.enabled !== true || p.commercialRelease !== true || now >= p.notAfterMs)) fail("GRANCHEFF_COMMERCIAL_RELEASE_PENDING");
  if (local(db)) {
    if (p.transport.kind !== "local-fixture" || !emulatorPorts.has(db)) fail("ERP_TRANSPORT_UNPROVEN");
  } else validateTarget(p.transport);
  const proofs = [];
  for (const [kind, hash] of [["checkout-erp-isolated", p.authorizationEvidenceSha256],
    ...(!recovery ? [["price-unit-qualification", p.priceUnitEvidenceSha256]] : []), ["transport-qualification", p.transport.qualificationEvidenceSha256]]) {
    const doc = await tx.get(db.collection("erpEvidence").doc(hash));
    const payload = doc.exists ? doc.data().payload : null;
    if (!payload || digest(payload) !== hash || payload.kind !== kind || payload.approved !== true ||
        payload.projectId !== db.projectId || payload.cloneId !== p.transport.cloneId ||
        payload.identitySha256 !== p.transport.identitySha256 || typeof payload.approvedBy !== "string" || !payload.approvedBy ||
        !Number.isSafeInteger(payload.validUntilMs) || payload.validUntilMs <= now) fail("ERP_QUALIFICATION_EVIDENCE_REQUIRED");
    proofs.push(payload);
  }
  // Serializing online reservations alone does not protect against the native
  // counter sale writer. Require qualification of BOTH writers before reserves.
  // Recovery of an already approved intent must remain possible after revocation.
  if (!recovery) {
    const shared = proofs.find(proof => proof.kind === "transport-qualification")?.sharedStock;
    if (!shared || shared.schemaVersion !== 1 || !sha(shared.mechanismSha256) ||
        !Array.isArray(shared.writers) || !["native-counter", "erp-checkout"].every(writer => shared.writers.includes(writer)) ||
        ["last-unit-native-vs-online", "cancel-vs-native-sale", "restart-replay"].some(name =>
          shared.cases?.[name]?.result !== "passed" || !sha(shared.cases[name].evidenceSha256))) {
      fail("ERP_NATIVE_STOCK_CONCURRENCY_UNPROVEN");
    }
  }
  return {...p, priceProof: proofs.find(proof => proof.kind === "price-unit-qualification") || null, targetFingerprint: digest([p.storeId, p.sourceId,
    p.transport.cloneId, p.transport.identitySha256, p.transport.qualificationEvidenceSha256])};
}
async function productQuote(tx, db, product, quantity, now) {
  if (!managed(product)) return null;
  const p = await readPolicy(tx, db, now);
  // Legacy V8 products can omit storeId. An explicit binding must match the
  // policy, and the Oracle observation must always prove both store and source.
  if (product.storeId != null && product.storeId !== p.storeId) fail("ERP_PRODUCT_STORE_MISMATCH");
  if (product.source !== "grancheff" || !/^[1-9][0-9]{0,5}$/.test(String(product.PRO_CODIGO))) fail("ERP_SOURCE_MAPPING_REQUIRED");
  if ((product.reservedStock ?? 0) !== 0) fail("ERP_LEGACY_RESERVATION_REVIEW_REQUIRED");
  const doc = await tx.get(db.collection("erpPriceSources").doc(product.id));
  const s = doc.exists ? doc.data() : null;
  const mapping = p.priceProof.products?.[product.id];
  if (!s || !mapping || s.schemaVersion !== 1 || s.provenance?.projectId !== db.projectId ||
      s.provenance.cloneId !== p.transport.cloneId || s.provenance.sourceId !== p.sourceId || s.provenance.storeId !== p.storeId ||
      s.provenance.priceUnitEvidenceSha256 !== p.priceUnitEvidenceSha256 || digest(s.row) !== s.rowSha256 ||
      ["sourceProductId", "selectedPriceColumn", "nativeUnit", "physicalUnitsPerSale", "priceDivisor", "ruleVersion", "currency", "saleUnit"]
        .some(key => mapping[key] !== s.approval?.[key])) fail("ERP_PRICE_SOURCE_UNPROVEN");
  const row = normalizeOracleRow(s.row);
  const quote = prepareQuote({product, row, approval: s.approval, quantity, nowMs: now});
  const fresh = await prepareGranCheffStock(tx, db, product, quote.physicalQuantity);
  if (fresh.storeId !== p.storeId || fresh.sourceId !== p.sourceId) fail("ERP_OBSERVATION_STORE_SOURCE_MISMATCH");
  if (s.provenance.observationFingerprint !== fresh.fingerprint || quote.observedAtMs !== fresh.observedAtMs ||
      row.PRO_ESTOQUE !== fresh.available) fail("ERP_PRICE_STOCK_PROVENANCE_CONFLICT");
  return {...quote, policyVersion: p.version, storeId: p.storeId, targetFingerprint: p.targetFingerprint};
}
async function transportFor(db, now, expectedTarget) {
  const authorize = async ({commercial = false} = {}) => {
    const p = await db.runTransaction(tx => readPolicy(tx, db, now(), !commercial));
    if (p.targetFingerprint !== expectedTarget) fail("ERP_TARGET_CHANGED_RECONCILIATION_REQUIRED");
    return p;
  };
  const p = await authorize();
  if (local(db)) {
    const ports = emulatorPorts.get(db);
    return {readEvent: async command => {await authorize(); return ports.readEvent(command);},
      execute: async (command, options) => {await authorize({commercial: command.operation === "RESERVE" && !options?.replay}); return ports.execute(command, options);}};
  }
  return createCloneTransport(p.transport, {authorize});
}
module.exports = {managed, productQuote, readPolicy, transportFor, registerEmulatorTransport, assertEnvironment};
