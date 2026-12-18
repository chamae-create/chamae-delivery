"use strict";
// Prepared endpoint factory only. Deliberately not imported/exported by index.js.
const {onRequest} = require("firebase-functions/v2/https");
const {createAuthenticatedStagingHandler} = require("./grancheff-shadow-handler");
const {validateStagingPolicy} = require("./grancheff-staging-policy");
function createStagingStockEndpoint(db, config) {
  // Bootstrap can be deployed privately in disabled state to obtain its URL.
  // Disabled mode has no receiver, token verifier or Firestore access.
  const principal = value => /^[a-z0-9_-]+@chamae-delivery-staging\.iam\.gserviceaccount\.com$/.test(value || "");
  if (!config || config.projectId !== "chamae-delivery-staging" || config.region !== "southamerica-east1" ||
      !principal(config.machineEmail) || !principal(config.runtimeServiceAccount) ||
      config.machineEmail === config.runtimeServiceAccount || ![true, false].includes(config.enabled)) {
    throw Error("STAGING_ENDPOINT_CONFIGURATION_REQUIRED");
  }
  config = config.enabled ? validateStagingPolicy(config) : JSON.parse(JSON.stringify(config));
  // Firebase discovers metadata outside the serving environment. The actual
  // project/service/window guard runs on invocation, never weakened for discovery.
  return onRequest({region: config.region, invoker: [config.machineEmail],
    serviceAccount: config.runtimeServiceAccount, cors: false, timeoutSeconds: 30,
    minInstances: 0, maxInstances: 1, concurrency: 10, cpu: 1, memory: "256MiB"},
  async (request, response) => {
    let result;
    try {
      if (!config.enabled) throw Error("DISABLED");
      const handle = createAuthenticatedStagingHandler(db, config);
      result = await handle(request);
    } catch (_) {
      result = {status: 503, body: {code: "STAGING_RECEIVER_NOT_AUTHORIZED"}};
    }
    response.set("Cache-Control", "no-store");
    response.status(result.status).json(result.body);
  });
}
module.exports = {createStagingStockEndpoint};
