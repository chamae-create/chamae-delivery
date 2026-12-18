"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {createStagingStockEndpoint} = require("../grancheff-staging-endpoint");
const index = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");
const block = index.split("// BEGIN A4_A5_STAGING_EXPORT")[1]
    .split("// END A4_A5_STAGING_EXPORT")[0];
function discover(env, config) {
  const result = {};
  vm.runInNewContext(block, {process: {env}, __dirname: path.join(__dirname, ".."),
    exports: result, db: {projectId: "chamae-delivery-staging"},
    require: name => {
      if (name === "node:fs") return {existsSync: () => !!config};
      if (name === "node:path") return path;
      if (name === "./grancheff-staging-approved.json") return config;
      if (name === "./grancheff-staging-endpoint") return {createStagingStockEndpoint};
      throw Error("UNEXPECTED_IMPORT");
    }});
  return result;
}
const disabled = {projectId: "chamae-delivery-staging", region: "southamerica-east1", enabled: false,
  machineEmail: "bridge-a45@chamae-delivery-staging.iam.gserviceaccount.com",
  runtimeServiceAccount: "receiver-a45@chamae-delivery-staging.iam.gserviceaccount.com"};
test("production, missing project and conflicting project never export A5 even with config", () => {
  for (const env of [{}, {GCLOUD_PROJECT: "chamae-delivery"},
    {GCLOUD_PROJECT: "chamae-delivery-staging", GOOGLE_CLOUD_PROJECT: "chamae-delivery"}]) {
    assert.deepEqual(Object.keys(discover(env, disabled)), []);
  }
});
test("STAGING without approved artifact exports nothing", () => {
  assert.deepEqual(Object.keys(discover({GCLOUD_PROJECT: "chamae-delivery-staging"})), []);
});
test("explicit disabled bootstrap discovers a private endpoint and handles no observations", async () => {
  const {chamaeStockObservationA5: endpoint} = discover({GCLOUD_PROJECT: "chamae-delivery-staging"}, disabled);
  assert.deepEqual(endpoint.__endpoint.httpsTrigger.invoker, [disabled.machineEmail]);
  let status, body;
  await endpoint({headers: {}, method: "POST"}, {on() {}, set() {},
    status(code) {status = code; return this;}, json(value) {body = value;}});
  assert.equal(status, 503);
  assert.equal(body.code, "STAGING_RECEIVER_NOT_AUTHORIZED");
});
test("malformed approved configuration fails discovery instead of publishing a fallback", () => {
  assert.throws(() => discover({GCLOUD_PROJECT: "chamae-delivery-staging"}, {...disabled, machineEmail: null}),
      /STAGING_ENDPOINT_CONFIGURATION_REQUIRED/);
});
