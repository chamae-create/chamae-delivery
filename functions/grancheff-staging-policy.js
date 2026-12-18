"use strict";
// Capabilities exist only inside this process; request JSON cannot grant one.
const contexts = new WeakMap();
const PROJECT = "chamae-delivery-staging";
const token = v => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const principal = v => typeof v === "string" &&
  /^[a-z0-9_-]+@chamae-delivery-staging\.iam\.gserviceaccount\.com$/.test(v);
const fail = () => {throw Error("STAGING_OBSERVATION_POLICY_REJECTED");};
function emulator(db) {
  return process.env.FIRESTORE_EMULATOR_HOST === "127.0.0.1:8341" &&
    process.env.GCLOUD_PROJECT === "demo-chamae-maximo" && db.projectId === "demo-chamae-maximo";
}
function validateStagingPolicy(config) {
  if (!config || config.schemaVersion !== 1 || config.enabled !== true ||
      config.projectId !== PROJECT || config.commercialRelease !== false ||
      config.mode !== "observation-only" || !token(config.sourceId) || !token(config.storeId) ||
      !token(config.authorizationReference) || !token(config.serviceName) ||
      !principal(config.machineEmail) || !principal(config.runtimeServiceAccount) ||
      config.machineEmail === config.runtimeServiceAccount || !/^[0-9]{1,30}$/.test(config.machineSubject) ||
      !/^[a-f0-9]{64}$/.test(config.a1EvidenceSha256 || "") ||
      !Number.isSafeInteger(config.maxReadAgeMs) || config.maxReadAgeMs < 1 ||
      ![config.notBeforeUtc, config.notAfterUtc].every(v => typeof v === "string" &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/.test(v) && Number.isFinite(Date.parse(v))) ||
      Date.parse(config.notAfterUtc) <= Date.parse(config.notBeforeUtc) ||
      config.region !== "southamerica-east1") fail();
  let url;
  try {url = new URL(config.audience);} catch (_) {fail();}
  if (url.protocol !== "https:" || !url.hostname.endsWith(".run.app") || url.origin !== config.audience) fail();
  if (!config.cohort || Object.keys(config.cohort).sort().join(",") !== "452,916,945") fail();
  const ids = new Set();
  for (const row of Object.values(config.cohort)) {
    if (!token(row.productId) || /^hml-/i.test(row.productId) || ids.has(row.productId) ||
        typeof row.name !== "string" || !row.name || row.name.length > 512 ||
        /\b(kit|caixa|fardo|pack|tabacaria|head\s*shop)\b/i.test(row.name) ||
        !/^\d{13}$/.test(row.barcode || "")) fail();
    ids.add(row.productId);
  }
  const identities = {452: ["GUARANA ANTARCTICA LT 350ML", "7891991000826"],
    916: ["PEPSI LT 350ML", "7892840800079"], 945: ["PEPSI BLACK LT 350ML", "7892840813505"]};
  for (const [code, [name, barcode]] of Object.entries(identities)) {
    if (config.cohort[code].name !== name || config.cohort[code].barcode !== barcode) fail();
  }
  return JSON.parse(JSON.stringify(config));
}
function assertEnvironment(db, config, nowMs) {
  if (!emulator(db) && (process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST ||
      process.env.GCLOUD_PROJECT !== PROJECT || process.env.GOOGLE_CLOUD_PROJECT && process.env.GOOGLE_CLOUD_PROJECT !== PROJECT ||
      db.projectId !== PROJECT || process.env.K_SERVICE !== config.serviceName || !process.env.K_REVISION)) fail();
  if (!Number.isSafeInteger(nowMs) || nowMs < Date.parse(config.notBeforeUtc) || nowMs >= Date.parse(config.notAfterUtc)) fail();
}
function createStagingContext(db, input, nowMs = Date.now()) {
  const config = validateStagingPolicy(input);
  assertEnvironment(db, config, nowMs);
  const context = Object.freeze({});
  contexts.set(context, {db, config});
  return context;
}
function assertObservationRuntime(db, policy) {
  if (policy?.runtimeContext) {
    const entry = contexts.get(policy.runtimeContext);
    if (!entry || entry.db !== db) fail();
    assertEnvironment(db, entry.config, policy.nowMs);
    const c = entry.config;
    if (policy.sourceId !== c.sourceId || policy.storeId !== c.storeId || policy.maxReadAgeMs !== c.maxReadAgeMs ||
        policy.machine?.machineEmail !== c.machineEmail || policy.machine?.machineSubject !== c.machineSubject ||
        policy.machine?.audience !== c.audience || !["accounts.google.com", "https://accounts.google.com"].includes(policy.machine?.issuer)) fail();
    return c;
  }
  if (!emulator(db)) throw Error("LOCAL_OBSERVATION_EMULATOR_ONLY");
  return null;
}
module.exports = {createStagingContext, assertObservationRuntime, validateStagingPolicy, emulator};
