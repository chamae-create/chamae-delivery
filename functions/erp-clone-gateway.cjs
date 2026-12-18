"use strict";

const http = require("node:http");
const {OAuth2Client} = require("google-auth-library");
const {digest, oracle} = require("./erp-coordinator");

const LAB_DBID = 3132673569;
const MAX_BYTES = 16384;
const ROUTES = new Map([
  ["/erp/v03/read-event", "readEvent"],
  ["/erp/v03/execute", "execute"],
]);
const READ_EVENT = "BEGIN CHAMAE_OWNER.CB3_STOCK_API.read_event(:p_event_id, :p_store_id, :p_ack); END;";
const EXECUTE = "BEGIN CHAMAE_OWNER.CB3_STOCK_API.execute_command(:p_event_id, :p_store_id, :p_order_id, " +
  ":p_chamae_product_id, :p_source_product_id, :p_quantity, :p_operation, :p_created_at, :p_correlation_id, " +
  ":p_original_reserve_id, :p_original_commit_id, :p_request_hash, :p_ack); END;";

function settings(env) {
  const audience = new URL(env.ERP_GATEWAY_AUDIENCE || "");
  const cloneId = env.ERP_GATEWAY_CLONE_ID;
  const identitySha256 = env.ERP_GATEWAY_IDENTITY_SHA256;
  const storeId = env.ERP_GATEWAY_STORE_ID;
  const callerEmail = env.ERP_GATEWAY_CALLER_EMAIL;
  const callerSubject = env.ERP_GATEWAY_CALLER_SUBJECT;
  const connectString = env.ERP_GATEWAY_ORACLE_CONNECT_STRING;
  const notBeforeMs = Date.parse(env.ERP_GATEWAY_NOT_BEFORE_UTC);
  const notAfterMs = Date.parse(env.ERP_GATEWAY_NOT_AFTER_UTC);
  const utcTimestamp = value => typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value);
  if (env.ERP_GATEWAY_PROJECT !== "chamae-delivery-staging" ||
      env.GCLOUD_PROJECT && env.GCLOUD_PROJECT !== "chamae-delivery-staging" ||
      env.GOOGLE_CLOUD_PROJECT && env.GOOGLE_CLOUD_PROJECT !== "chamae-delivery-staging" ||
      !utcTimestamp(env.ERP_GATEWAY_NOT_BEFORE_UTC) || !utcTimestamp(env.ERP_GATEWAY_NOT_AFTER_UTC) ||
      !Number.isSafeInteger(notBeforeMs) || !Number.isSafeInteger(notAfterMs) || notAfterMs <= notBeforeMs ||
      audience.protocol !== "https:" || !audience.hostname.endsWith(".run.app") ||
      audience.origin !== env.ERP_GATEWAY_AUDIENCE ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(cloneId || "") ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(storeId || "") ||
      !/^[a-f0-9]{64}$/.test(identitySha256 || "") ||
      !/^[a-z0-9-]+@chamae-delivery-staging\.iam\.gserviceaccount\.com$/.test(callerEmail || "") ||
      !/^[0-9]{1,30}$/.test(callerSubject || "") ||
      !/^127\.0\.0\.1:[1-9][0-9]{0,4}\/[A-Za-z0-9_.-]{1,64}$/.test(connectString || "") ||
      !env.ERP_GATEWAY_ORACLE_PASSWORD) {
    throw Error("LAB_GATEWAY_CONFIGURATION_REJECTED");
  }
  return {audience: audience.origin, hostname: audience.hostname, cloneId, identitySha256,
    storeId, callerEmail, callerSubject, connectString, notBeforeMs, notAfterMs};
}

function reply(response, status, body) {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, {"Content-Type": "application/json", "Cache-Control": "no-store"});
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > MAX_BYTES) throw Error("LAB_GATEWAY_BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function createLabGateway(config, ports, {verifyToken, timeoutMs = 9000, now = Date.now} = {}) {
  const client = new OAuth2Client();
  const verify = verifyToken || (async (idToken) =>
    (await client.verifyIdToken({idToken, audience: config.audience})).getPayload());
  return async (req, res) => {
    const route = ROUTES.get(req.url);
    if (req.method !== "POST" || !route || req.headers.host !== config.hostname || req.headers.origin ||
        !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
      req.resume();
      return reply(res, 404, {code: "LAB_GATEWAY_ROUTE_REJECTED"});
    }
    const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(req.headers.authorization || "");
    if (!token) {
      req.resume();
      return reply(res, 401, {code: "LAB_GATEWAY_AUTH_REQUIRED"});
    }

    const controller = new AbortController();
    const stop = () => controller.abort();
    res.once("close", stop);
    const timer = setTimeout(() => {
      stop();
      reply(res, 504, {code: "LAB_GATEWAY_TIMEOUT"});
      req.resume();
    }, timeoutMs);
    try {
      let claims;
      try {claims = await verify(token[1]);} catch (_) {claims = null;}
      const clock = Math.floor(now() / 1000);
      if (!claims || !["accounts.google.com", "https://accounts.google.com"].includes(claims.iss) ||
          claims.aud !== config.audience || claims.email_verified !== true || claims.email !== config.callerEmail ||
          claims.sub !== config.callerSubject || !Number.isSafeInteger(claims.iat) || claims.iat > clock ||
          !Number.isSafeInteger(claims.exp) || claims.exp <= clock) {
        req.resume();
        return reply(res, 403, {code: "LAB_GATEWAY_IDENTITY_REJECTED"});
      }
      if (controller.signal.aborted) return;
      let command;
      try {
        const body = await readBody(req);
        if (Object.keys(body).length !== 5 || body.schemaVersion !== 1 || body.cloneId !== config.cloneId ||
            body.identitySha256 !== config.identitySha256 || body.fingerprint !== digest(body.command)) {
          throw Error("LAB_GATEWAY_ENVELOPE_REJECTED");
        }
        command = oracle.request(body.command);
        if (command.storeId !== config.storeId) throw Error("LAB_GATEWAY_STORE_REJECTED");
      } catch (_) {
        req.resume();
        return reply(res, 400, {code: "LAB_GATEWAY_COMMAND_REJECTED"});
      }
      controller.signal.throwIfAborted();
      const requestTime = now();
      if (!(requestTime >= config.notBeforeMs && requestTime < config.notAfterMs)) {
        return reply(res, 503, {code: "LAB_GATEWAY_WINDOW_CLOSED"});
      }
      // The same deadline applies while waiting for the pool and checking DBID.
      const cutoff = setTimeout(stop, Math.min(timeoutMs, config.notAfterMs - requestTime));
      let row;
      try {
        row = await ports[route](command, controller.signal);
      } finally {
        clearTimeout(cutoff);
      }
      controller.signal.throwIfAborted();
      if (row !== null) oracle.decode(command, row);
      if (route === "execute" && row === null) throw Error("LAB_GATEWAY_ACK_REQUIRED");
      return reply(res, 200, {schemaVersion: 1, cloneId: config.cloneId,
        identitySha256: config.identitySha256, durable: row !== null, row});
    } catch (_) {
      return reply(res, 503, {code: "LAB_GATEWAY_OUTCOME_UNCERTAIN"});
    } finally {
      clearTimeout(timer);
      res.removeListener("close", stop);
    }
  };
}

function createOraclePorts(pool, driver) {
  async function call(sql, binds, signal) {
    const connection = await pool.getConnection();
    try {
      connection.callTimeout = 2500;
      signal.throwIfAborted();
      const identity = await connection.execute(
          "SELECT DBID, SYS_CONTEXT('USERENV','SESSION_USER') AS SESSION_USER FROM SYS.V_$DATABASE",
          {}, {outFormat: driver.OUT_FORMAT_OBJECT});
      const row = identity.rows?.[0];
      if (identity.rows?.length !== 1 || row.DBID !== LAB_DBID || row.SESSION_USER !== "CHAMAE_RUNTIME") {
        throw Error("LAB_GATEWAY_ORACLE_IDENTITY_REJECTED");
      }
      signal.throwIfAborted();
      if (sql === null) return row.DBID;
      connection.callTimeout = 5000;
      const result = await connection.execute(sql, {...binds, p_ack: {dir: driver.BIND_OUT, type: driver.CURSOR}},
          {outFormat: driver.OUT_FORMAT_OBJECT, autoCommit: false});
      const cursor = result.outBinds.p_ack;
      try {
        const rows = await cursor.getRows(2);
        if (rows.length > 1) throw Error("LAB_GATEWAY_AMBIGUOUS_ACK");
        return rows[0] ?? null;
      } finally {
        await cursor.close();
      }
    } finally {
      await connection.close();
    }
  }

  return {
    verifyIdentity: signal => call(null, {}, signal),
    readEvent: (command, signal) => call(READ_EVENT, {
      p_event_id: command.eventId, p_store_id: command.storeId,
    }, signal),
    execute: (command, signal) => call(EXECUTE, oracle.binds(command), signal),
  };
}

async function main(env = process.env) {
  const config = settings(env);
  const driver = require("oracledb");
  driver.initOracleClient(env.ERP_GATEWAY_ORACLE_CLIENT_DIR ? {libDir: env.ERP_GATEWAY_ORACLE_CLIENT_DIR} : {});
  const pool = await driver.createPool({user: "CHAMAE_RUNTIME", password: env.ERP_GATEWAY_ORACLE_PASSWORD,
    connectString: config.connectString + "?connect_timeout=3", poolMin: 0, poolMax: 2,
    poolIncrement: 1, queueMax: 8, queueTimeout: 1000});
  const ports = createOraclePorts(pool, driver);
  try {
    const dbid = await ports.verifyIdentity(AbortSignal.timeout(8000));
    console.log("M141_ORACLE_DBID_VERIFIED", dbid);
  } catch (error) {
    await pool.close(0);
    throw error;
  }
  const server = http.createServer({maxHeaderSize: 12288, headersTimeout: 5000, requestTimeout: 10000},
      createLabGateway(config, ports));
  server.listen(Number(env.PORT || 8080), env.K_SERVICE ? "0.0.0.0" : "127.0.0.1");
}

module.exports = {settings, createLabGateway, createOraclePorts};
if (require.main === module) main().catch(() => {
  console.error("LAB_GATEWAY_STARTUP_REJECTED");
  process.exitCode = 1;
});
