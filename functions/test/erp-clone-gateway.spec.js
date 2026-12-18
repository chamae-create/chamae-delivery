"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {Readable} = require("node:stream");
const {createLabGateway, createOraclePorts, settings} = require("../erp-clone-gateway.cjs");
const {digest} = require("../erp-coordinator");

const config = {audience: "https://lab-gateway.run.app", hostname: "lab-gateway.run.app",
  cloneId: "test-clone", identitySha256: "a".repeat(64), storeId: "test-store",
  callerEmail: "gateway-caller@chamae-delivery-staging.iam.gserviceaccount.com", callerSubject: "42",
  notBeforeMs: 900000, notAfterMs: 1100000};
const command = {eventId: "event", storeId: config.storeId, orderId: "order",
  chamaeProductId: "test-product", sourceProductId: "452", quantity: 1, operation: "RESERVE",
  createdAt: "2026-12-17T00:00:00.000Z", correlationId: "corr",
  originalReserveEventId: null, originalCommitEventId: null};
const envelope = {schemaVersion: 1, cloneId: config.cloneId, identitySha256: config.identitySha256,
  command, fingerprint: digest(command)};
const claims = {iss: "https://accounts.google.com", aud: config.audience, email_verified: true,
  email: config.callerEmail, sub: config.callerSubject, iat: 800, exp: 1200};

async function request(handler, {url = "/erp/v03/read-event", body = envelope, headers = {}} = {}) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {method: "POST", url,
    headers: {host: config.hostname, "content-type": "application/json", authorization: "Bearer test", ...headers}});
  const response = new EventEmitter();
  response.writeHead = (status) => {response.status = status;};
  response.end = body => {response.body = JSON.parse(body); response.writableEnded = true;};
  await handler(req, response);
  return {status: response.status, body: response.body};
}

test("the lab gateway accepts only the pinned machine, clone and store", async () => {
  let reads = 0;
  const ports = {readEvent: async data => {assert.deepEqual(data, command); reads++; return null;}};
  const handler = createLabGateway(config, ports, {verifyToken: async () => claims, now: () => 1000000});
  assert.equal((await request(handler)).status, 200);
  assert.equal((await request(handler, {url: "/erp/v03/read-event?x=1"})).status, 404);
  assert.equal((await request(handler, {headers: {origin: config.audience}})).status, 404);
  assert.equal((await request(handler, {headers: {authorization: ""}})).status, 401);
  assert.equal((await request(handler, {body: {...envelope, cloneId: "other"}})).status, 400);
  const wrong = {...command, storeId: "other"};
  assert.equal((await request(handler, {body: {...envelope, command: wrong, fingerprint: digest(wrong)}})).status, 400);
  const otherMachine = createLabGateway(config, ports, {verifyToken: async () => ({...claims, sub: "43"}), now: () => 1000000});
  assert.equal((await request(otherMachine)).status, 403);
  const expired = createLabGateway({...config, notAfterMs: 999999}, ports,
      {verifyToken: async () => claims, now: () => 1000000});
  assert.equal((await request(expired)).body.code, "LAB_GATEWAY_WINDOW_CLOSED");
  assert.equal(reads, 1);
});

test("an identity response after deadline never invokes Oracle", async () => {
  let resume;
  const verifyToken = () => new Promise(resolve => {resume = resolve;});
  const gateway = createLabGateway(config, {execute: () => assert.fail("late write")}, {verifyToken, timeoutMs: 10});
  const pending = request(gateway, {url: "/erp/v03/execute"});
  await new Promise(resolve => setTimeout(resolve, 30));
  resume(claims);
  assert.equal((await pending).status, 504);
});

test("runtime SQL refuses production DBID before dispatch and closes the session", async () => {
  let calls = 0;
  let closed = false;
  const connection = {execute: async sql => {
    calls++;
    assert.match(sql, /SYS.V_\$DATABASE/);
    return {rows: [{DBID: 3031748872, SESSION_USER: "CHAMAE_RUNTIME"}]};
  }, close: async () => {closed = true;}};
  const ports = createOraclePorts({getConnection: async () => connection}, {});
  await assert.rejects(ports.execute(command, new AbortController().signal), /ORACLE_IDENTITY_REJECTED/);
  assert.equal(calls, 1);
  assert.equal(closed, true);
});

test("runtime dispatches bound values to the package and closes its cursor", async () => {
  const row = {RESULT_CODE: "receipt-fixture"};
  let cursorClosed = false;
  const driver = {BIND_OUT: 1, CURSOR: 2, OUT_FORMAT_OBJECT: 3};
  const pool = {getConnection: async () => ({
    execute: async (sql, binds, options) => {
      if (sql.startsWith("SELECT")) return {rows: [{DBID: 3132673569, SESSION_USER: "CHAMAE_RUNTIME"}]};
      assert.match(sql, /CHAMAE_OWNER\.CB3_STOCK_API\.execute_command/);
      assert.equal(binds.p_store_id, config.storeId);
      assert.equal(binds.p_source_product_id, "452");
      assert.deepEqual(binds.p_ack, {dir: 1, type: 2});
      assert.equal(options.autoCommit, false);
      return {outBinds: {p_ack: {getRows: async () => [row], close: async () => {cursorClosed = true;}}}};
    }, close: async () => {},
  })};
  assert.equal(await createOraclePorts(pool, driver).execute(command, new AbortController().signal), row);
  assert.equal(cursorClosed, true);
});

test("gateway startup rejects the production project and Oracle routes outside loopback", () => {
  const env = {ERP_GATEWAY_PROJECT: "chamae-delivery-staging", ERP_GATEWAY_AUDIENCE: config.audience,
    ERP_GATEWAY_CLONE_ID: config.cloneId, ERP_GATEWAY_IDENTITY_SHA256: config.identitySha256,
    ERP_GATEWAY_STORE_ID: config.storeId, ERP_GATEWAY_CALLER_EMAIL: config.callerEmail,
    ERP_GATEWAY_CALLER_SUBJECT: config.callerSubject, ERP_GATEWAY_ORACLE_CONNECT_STRING: "127.0.0.1:1521/XE",
    ERP_GATEWAY_ORACLE_PASSWORD: "synthetic-only", ERP_GATEWAY_NOT_BEFORE_UTC: "2026-12-17T00:00:00Z",
    ERP_GATEWAY_NOT_AFTER_UTC: "2026-12-17T00:15:00Z"};
  assert.equal(settings(env).connectString, "127.0.0.1:1521/XE");
  assert.throws(() => settings({...env, ERP_GATEWAY_PROJECT: "chamae-delivery"}), /CONFIGURATION_REJECTED/);
  assert.throws(() => settings({...env, ERP_GATEWAY_ORACLE_CONNECT_STRING: "oracle:1521/XE"}), /CONFIGURATION_REJECTED/);
});
