"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const {createHash} = require("node:crypto");
const {digest, oracle} = require("../erp-coordinator");
const {validateStagingPolicy} = require("../grancheff-staging-policy");

const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
function prepareA5(input, evidence, expectedHash, output) {
  const hash = createHash("sha256").update(fs.readFileSync(evidence)).digest("hex");
  assert.match(expectedHash || "", /^[a-f0-9]{64}$/);
  assert.equal(hash, expectedHash, "A1 hash mismatch");
  const metadata = read(input);
  const keys = new Set(["schemaVersion", "enabled", "projectId", "commercialRelease", "mode",
    "sourceId", "storeId", "authorizationReference", "serviceName", "machineEmail",
    "runtimeServiceAccount", "machineSubject", "a1EvidenceSha256", "maxReadAgeMs",
    "notBeforeUtc", "notAfterUtc", "region", "audience", "cohort"]);
  assert.ok(Object.keys(metadata).every(key => keys.has(key)), "Unknown A5 metadata field");
  assert.ok(Object.values(metadata.cohort || {}).every(product =>
    Object.keys(product).every(key => ["productId", "name", "barcode"].includes(key))),
  "Unknown A5 cohort field");
  const approved = validateStagingPolicy({...metadata, a1EvidenceSha256: hash});
  assert.ok(Date.parse(approved.notAfterUtc) > Date.now(), "A5 approval expired");
  fs.writeFileSync(output, JSON.stringify(approved, null, 2) + "\n", {flag: "wx", mode: 0o600});
  console.log("A5_STAGING_CANDIDATE_VALIDATED", hash);
}

function gateway(route, envelope) {
  const audience = new URL(process.env.ERP_GATEWAY_AUDIENCE || "");
  assert.ok(audience.protocol === "https:" && audience.hostname.endsWith(".run.app") &&
    audience.origin === process.env.ERP_GATEWAY_AUDIENCE);
  const port = Number(process.env.PORT || 8080);
  assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535);
  const token = process.env.M141_PROBE_ID_TOKEN;
  assert.match(token || "", /^[A-Za-z0-9_.-]{1,8192}$/);
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(envelope);
    const req = http.request({hostname: "127.0.0.1", port, method: "POST", path: "/erp/v03/" + route,
      signal: AbortSignal.timeout(10000), headers: {Host: audience.hostname, Authorization: "Bearer " + token,
        "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data)}}, res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(Error("M141_GATEWAY_HTTP_" + res.statusCode));
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        body += chunk;
        if (Buffer.byteLength(body) > 32768) req.destroy(Error("M141_GATEWAY_RESPONSE_TOO_LARGE"));
      });
      res.on("error", reject);
      res.on("end", () => {
        try {resolve(JSON.parse(body));} catch (error) {reject(error);}
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

async function probe(eventFile, replay) {
  const command = oracle.request(read(eventFile));
  const envelope = {schemaVersion: 1, cloneId: process.env.ERP_GATEWAY_CLONE_ID,
    identitySha256: process.env.ERP_GATEWAY_IDENTITY_SHA256, command, fingerprint: digest(command)};
  const readAck = async route => {
    const response = await gateway(route, envelope);
    assert.equal(response.schemaVersion, 1);
    assert.equal(response.cloneId, envelope.cloneId);
    assert.equal(response.identitySha256, envelope.identitySha256);
    if (response.row === null) return null;
    assert.equal(response.durable, true);
    return oracle.decode(command, response.row);
  };
  const existing = await readAck("read-event");
  console.log("M141_READ_EVENT_OK", existing?.code || "NOT_FOUND");
  if (!replay) return;
  assert.ok(existing?.ok && !existing.retryable, "A final successful receipt is required before replay");
  const repeated = await readAck("execute");
  assert.ok(repeated?.ok && repeated.replayed && repeated.physicalStock === existing.physicalStock &&
    repeated.productVersion === existing.productVersion, "Execution did not return the same durable effect");
  console.log("M141_EXECUTE_REPLAY_OK", command.eventId);
}

async function main([mode, ...args]) {
  if (mode === "a5" && args.length === 4) return prepareA5(...args);
  if (mode === "probe" && (args.length === 1 || args.length === 2 && args[1] === "--replay")) {
    return probe(args[0], args.length === 2);
  }
  throw Error("Usage: a5 <approved-metadata.json> <original-a1.json> <approved-sha256> <output> | probe <event.json> [--replay]");
}
main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
