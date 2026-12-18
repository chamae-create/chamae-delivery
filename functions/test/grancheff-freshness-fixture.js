// TEST ONLY: fabricated local machine evidence, not a production attestation.
const {observationKey, observationFingerprint} = require("../grancheff-stock-observation");
const NOW = Date.parse("2026-10-24T16:00:00Z");
function acceptedStockFixture(nowMs = NOW) {
  const product = {id: "p1", category: "Snacks & Doces", isActive: true,
    PRO_CODIGO: 123, stock: 20, reservedStock: 0, priceBRL: 20};
  const observation = {schemaVersion: 1, sourceId: "synthetic", storeId: "synthetic-store",
    sequence: 1, product: {sourceProductId: 123, barcode: null, name: null,
      rawPhysicalStock: 20, availablePhysicalStock: 20, source: "grancheff",
      syncedAt: new Date(nowMs).toISOString()}};
  const fingerprint = observationFingerprint(observation);
  const acceptance = {schemaVersion: 1, projectId: "demo-chamae-maximo",
    issuer: "https://accounts.google.com", audience: "https://synthetic.run.app",
    machineEmail: "synthetic@demo-shadow.iam.gserviceaccount.com",
    machineSubject: "123456789", maxReadAgeMs: 30000}; // TEST limit only.
  const cursor = {sourceId: observation.sourceId, storeId: observation.storeId,
    productId: product.id, sequence: 1, observedAtMs: nowMs, receivedAtMs: nowMs,
    observation, fingerprint, sellable: false, acceptance};
  const receipt = {fingerprint, receivedAtMs: nowMs, acceptance: {...acceptance},
    ack: {schemaVersion: 1, sequence: 1, sourceProductId: 123, productId: product.id,
      fingerprint, accepted: true, sellable: false, issues: []}};
  return {product, cursor, receipt, nowMs,
    key: observationKey(observation.storeId, observation.sourceId, 123)};
}
module.exports = {acceptedStockFixture, NOW};
