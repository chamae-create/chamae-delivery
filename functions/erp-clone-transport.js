"use strict";
const {GoogleAuth} = require("google-auth-library");
const {digest, fail} = require("./erp-coordinator");
function validateTarget(target) {
  let url; try {url = new URL(target?.endpoint);} catch {fail("ERP_TRANSPORT_UNPROVEN");}
  if (target.projectId !== "chamae-delivery-staging" || target.environment !== "isolated-clone" ||
      target.kind !== "private-clone-gateway-v1" || !/^[A-Za-z0-9_-]{1,100}$/.test(target.cloneId || "") ||
      !/^[a-f0-9]{64}$/.test(target.identitySha256 || "") ||
      !/^[a-f0-9]{64}$/.test(target.qualificationEvidenceSha256 || "") ||
      url.protocol !== "https:" || !url.hostname.endsWith(".run.app") ||
      url.hostname !== target.approvedHostname || url.origin !== target.endpoint ||
      target.audience !== url.origin || url.username || url.password) fail("ERP_TRANSPORT_UNPROVEN");
  return url;
}
function createCloneTransport(target, {getIdentityToken, fetchImpl = fetch, authorize} = {}) {
  const url = validateTarget(target);
  if (typeof authorize !== "function") fail("ERP_TRANSPORT_AUTHORIZATION_REQUIRED");
  const identity = getIdentityToken || (async audience => {
    const client = await new GoogleAuth().getIdTokenClient(audience);
    const headers = await client.getRequestHeaders();
    const header = typeof headers.get === "function" ? headers.get("authorization") : headers.Authorization;
    return typeof header === "string" ? header.replace(/^Bearer /, "") : null;
  });
  async function request(operation, command, replay = true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const authorization = {commercial: operation === "execute" && command.operation === "RESERVE" && !replay};
      await authorize(authorization);
      const token = await Promise.race([identity(url.origin), new Promise((_, reject) =>
        controller.signal.addEventListener("abort", () => reject(Error("IDENTITY_DEADLINE")), {once: true}))]);
      if (controller.signal.aborted || typeof token !== "string" || !token || /[\r\n]/.test(token)) fail("ERP_IDENTITY_UNAVAILABLE");
      await authorize(authorization); // Late identity completion cannot extend a write window.
      const response = await fetchImpl(url.origin + "/erp/v03/" + operation, {method: "POST", redirect: "error", signal: controller.signal,
        headers: {Authorization: "Bearer " + token, "Content-Type": "application/json"},
        body: JSON.stringify({schemaVersion: 1, cloneId: target.cloneId, identitySha256: target.identitySha256, command, fingerprint: digest(command)})});
      if (response.status !== 200) fail("ERP_GATEWAY_REJECTED");
      const body = await response.text(); if (Buffer.byteLength(body) > 32768) fail("ERP_GATEWAY_SIZE_REJECTED");
      const result = JSON.parse(body);
      if (result.schemaVersion !== 1 || result.cloneId !== target.cloneId || result.identitySha256 !== target.identitySha256 ||
          !Object.hasOwn(result, "row") || result.row !== null && result.durable !== true ||
          operation === "execute" && result.row === null) fail("ERP_GATEWAY_PROVENANCE_REJECTED");
      return result.row;
    } finally {clearTimeout(timer);}
  }
  return {readEvent: command => request("read-event", command), execute: (command, options) => request("execute", command, options?.replay === true)};
}
module.exports = {createCloneTransport, validateTarget};
