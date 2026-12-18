"use strict";
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const {generateKeyPairSync, sign, createHash} = require("node:crypto");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {OAuth2Client} = require("google-auth-library");
const {createAuthenticatedStagingHandler} = require("../grancheff-shadow-handler");
const {validateStagingPolicy, createStagingContext} = require("../grancheff-staging-policy");
const {createStagingStockEndpoint} = require("../grancheff-staging-endpoint");
const {receiveObservation, observationKey} = require("../grancheff-stock-observation");
const {prepareGranCheffStock} = require("../grancheff-stock-freshness");
const {serverClock} = require("../order-acceptance");
const {restrictedProductIds} = require("../catalog-commercial-registry.json");
const {integratedCommercialBlockReason} = require("../catalog-commercial-policy");
const bridge = "C:/Users/DELL/chamae-stock-bridge/chamae-stock-bridge-poc";
const {privateHttpsSender, DurableObservations} = require(bridge + "/ReadOnlyDelivery.cjs");
const {createMachineIdentityProvider} = require(bridge + "/StagingMachineIdentity.cjs");
const fs = require("node:fs"), path = require("node:path");
assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8341");
assert.equal(process.env.GCLOUD_PROJECT, "demo-chamae-maximo");
const {privateKey, publicKey} = generateKeyPairSync("rsa", {modulusLength: 2048});
const verifier = new OAuth2Client();
verifier.getFederatedSignonCertsAsync = async () => ({certs: {"a45-local-test": publicKey.export({type: "spki", format: "pem"})}, format: "PEM"});
let db, app, counter = 0, offset = 0;
const originalClock = serverClock.now;
const now = () => Date.now() + offset;
const cohort = {452: {productId: "a45-fixture-452", name: "GUARANA ANTARCTICA LT 350ML", barcode: "7891991000826"},
  916: {productId: "a45-fixture-916", name: "PEPSI LT 350ML", barcode: "7892840800079"},
  945: {productId: "a45-fixture-945", name: "PEPSI BLACK LT 350ML", barcode: "7892840813505"}};
function policy() {
  return {schemaVersion: 1, enabled: true, projectId: "chamae-delivery-staging", mode: "observation-only", commercialRelease: false,
    sourceId: "a45-source-" + (++counter), storeId: "a45-demo-store", authorizationReference: "SIMULATION_NOT_REAL_A5",
    serviceName: "a45-private-test", audience: "https://a45-private-test.run.app", region: "southamerica-east1",
    machineEmail: "bridge-a45@chamae-delivery-staging.iam.gserviceaccount.com", machineSubject: "1234567890123456789",
    runtimeServiceAccount: "receiver-a45@chamae-delivery-staging.iam.gserviceaccount.com", a1EvidenceSha256: "a".repeat(64),
    maxReadAgeMs: 30000, notBeforeUtc: new Date(Date.now()-60000).toISOString(), notAfterUtc: new Date(Date.now()+600000).toISOString(),
    cohort: JSON.parse(JSON.stringify(cohort))};
}
function jwt(config, changes = {}) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const raw = encode({alg: "RS256", kid: "a45-local-test", typ: "JWT"}) + "." + encode({iss: "https://accounts.google.com",
    aud: config.audience, email: config.machineEmail, email_verified: true, sub: config.machineSubject,
    iat: Math.floor(Date.now()/1000)-1, exp: Math.floor(Date.now()/1000)+3600, ...changes});
  return raw + "." + sign("RSA-SHA256", Buffer.from(raw), privateKey).toString("base64url");
}
const verifyToken = async (token, audience) => (await verifier.verifyIdToken({idToken: token, audience})).getPayload();
function observation(c, sequence = 1, code = 452, at = now()) {
  return {schemaVersion: 1, sourceId: c.sourceId, storeId: c.storeId, sequence,
    product: {sourceProductId: code, name: cohort[code].name, barcode: cohort[code].barcode,
      rawPhysicalStock: 9, availablePhysicalStock: 9, source: "grancheff", syncedAt: new Date(at).toISOString()}};
}
function request(c, body, token = jwt(c)) {
  return {method: "POST", query: {}, headers: {"content-type": "application/json", authorization: "Bearer " + token}, body};
}
async function fixture() {
  offset = 0;
  // Each case owns a clean cursor namespace for the same nominal test products.
  const old = await db.collection("grancheffStockObservations")
      .where("productId", "in", Object.values(cohort).map(p => p.productId)).get();
  for (const doc of old.docs) await db.recursiveDelete(doc.ref);
  const c = policy();
  for (const [code, p] of Object.entries(cohort)) await db.doc("products/"+p.productId).set({id: p.productId, ...p, PRO_CODIGO: Number(code),
    category: "Refrigerantes & Sucos", isActive: true, stock: 10, reservedStock: 2, priceBRL: 7});
  const handle = createAuthenticatedStagingHandler(db, {...c, verifyToken, now});
  const cursor = db.doc("grancheffStockObservations/" + observationKey(c.storeId, c.sourceId, 452));
  return {c, handle, cursor};
}
before(async () => {
  app = initializeApp({projectId: "demo-chamae-maximo"}, "a45-only"); db = getFirestore(app); serverClock.now = now;
  await db.doc("orders/a45-paid").set({status: "Pago", paymentStatus: "approved", paymentId: "LOCAL_ONLY", stockCommitted: true});
  await db.doc("orders/a45-pending").set({status: "Aguardando pagamento", reservedStock: 1});
  await db.doc("payments/a45-payment").set({status: "approved", amount: 7});
  await db.doc("reservations/a45-reservation").set({quantity: 1});
});
after(async () => {serverClock.now = originalClock; await db.terminate(); await deleteApp(app);});
test("STAGING policy refuses disabled, production, ambiguous principals, missing A1, and incomplete cohort", () => {
  for (const change of [{enabled: false}, {projectId: "chamae-delivery"}, {a1EvidenceSha256: null}, {machineSubject: null},
    {machineEmail: "allUsers"}, {audience: "https://a45.run.app/path"}, {cohort: {}}, {maxReadAgeMs: null}]) {
    assert.throws(() => validateStagingPolicy({...policy(), ...change}), /POLICY_REJECTED/);
  }
});
test("cloud guard requires exact staging project and service, never production or forged JSON capability", async () => {
  assert.throws(() => createStagingContext({projectId: "chamae-delivery"}, policy()), /POLICY_REJECTED/);
  await assert.rejects(receiveObservation(db, observation(policy()), {runtimeContext: {}, nowMs: now()}), /POLICY_REJECTED/);
  const old = {...process.env};
  try {
    delete process.env.FIRESTORE_EMULATOR_HOST; process.env.GCLOUD_PROJECT = "chamae-delivery-staging";
    process.env.GOOGLE_CLOUD_PROJECT = "chamae-delivery-staging"; delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    process.env.K_SERVICE = "a45-private-test"; process.env.K_REVISION = "a45-local-proof-no-cloud";
    const c = policy(); const fake = {projectId: "chamae-delivery-staging"};
    assert(createStagingContext(fake, c));
    assert.throws(() => createAuthenticatedStagingHandler(fake, {...c, verifyToken}), /TEST_ADAPTER_REJECTED/);
    process.env.K_SERVICE = "other"; assert.throws(() => createStagingContext(fake, c), /POLICY_REJECTED/);
  } finally {for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];Object.assign(process.env, old);}
});
test("endpoint has private invoker, separate runtime account, and guarded STAGING export", () => {
  const c = policy(), endpoint = createStagingStockEndpoint(db, c);
  assert.deepEqual(endpoint.__endpoint.httpsTrigger.invoker, [c.machineEmail]);
  assert.equal(endpoint.__endpoint.serviceAccountEmail, c.runtimeServiceAccount);
  const index = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");
  assert(index.includes("// BEGIN A4_A5_STAGING_EXPORT"));
  assert(index.includes('process.env.GCLOUD_PROJECT === "chamae-delivery-staging"'));
});
test("private disabled bootstrap and wrong runtime return 503 without database or token access", async () => {
  const http = require("node:http");
  const c = policy();
  for (const config of [{...c,enabled:false,audience:null},c]) {
    const endpoint = createStagingStockEndpoint({projectId:"chamae-delivery",collection:()=>{throw Error("MUST_NOT_ACCESS_DB");}},config);
    const server = http.createServer((req,res)=>{
      req.query={};res.set=(k,v)=>{res.setHeader(k,v);return res;};res.status=code=>{res.statusCode=code;return res;};
      res.json=value=>res.end(JSON.stringify(value));endpoint(req,res);
    });
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    try {
      const response = await fetch("http://127.0.0.1:"+server.address().port,{method:"POST"});
      assert.equal(response.status,503);assert.equal((await response.json()).code,"STAGING_RECEIVER_NOT_AUTHORIZED");
    } finally {await new Promise(resolve=>server.close(resolve));}
  }
});
test("existing Security Rules deny clients and panel claims access to observation cursors and receipts", async () => {
  const {initializeTestEnvironment, assertFails} = require("@firebase/rules-unit-testing");
  const {doc, getDoc, setDoc} = require("firebase/firestore");
  const env = await initializeTestEnvironment({projectId:"demo-chamae-maximo",firestore:{host:"127.0.0.1",port:8341}});
  try {
    for (const client of [env.unauthenticatedContext(),env.authenticatedContext("a45-client"),
      env.authenticatedContext("a45-panel",{role:"superadmin",superadmin:true})]) {
      for (const file of ["grancheffStockObservations/a45-denied","grancheffStockObservations/a45-denied/receipts/1"]) {
        await assertFails(setDoc(doc(client.firestore(),file),{sequence:1}));
        await assertFails(getDoc(doc(client.firestore(),file)));
      }
    }
  } finally {await env.cleanup();}
});
test("Google verifier with local RSA cert authenticates sender and feeds existing authoritative gate", async () => {
  const f = await fixture();
  const sender = privateHttpsSender({projectId: f.c.projectId, endpoint: f.c.audience, approvedHostname: new URL(f.c.audience).hostname,
    getIdentityToken: async () => jwt(f.c), fetchImpl: async (_url, init) => {
      const result = await f.handle({method: init.method, query: {}, headers: {authorization: init.headers.Authorization,
        "content-type": init.headers["Content-Type"]}, body: JSON.parse(init.body)});
      return {status: result.status, text: async () => JSON.stringify(result.body)};
    }});
  const ack = await sender(observation(f.c));assert.equal(ack.accepted, true);assert.equal(ack.sellable, false);
  const product = (await db.doc("products/"+cohort[452].productId).get()).data();
  const evidence = await db.runTransaction(tx => prepareGranCheffStock(tx, db, product, 1));
  assert.equal(evidence.available, 7);assert.equal(integratedCommercialBlockReason(product), "GRANCHEFF_COMMERCIAL_RELEASE_PENDING");
});
test("bad signature, user identity, wrong audience/subject/issuer and expired token never create cursor", async () => {
  const f = await fixture(), payload = observation(f.c);
  const good = jwt(f.c), parts = good.split(".");parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
  const tokens = [parts.join("."), jwt(f.c, {email: "human@example.test"}), jwt(f.c, {sub: "999"}),
    jwt(f.c, {aud: "https://wrong.run.app"}), jwt(f.c, {iss: "https://securetoken.google.com/staging"}),
    jwt(f.c, {iat: Math.floor(Date.now()/1000)+3600}), jwt(f.c, {exp: Math.floor(Date.now()/1000)-3600})];
  for (const token of tokens) assert([401,403].includes((await f.handle(request(f.c,payload,token))).status));
  assert.equal((await f.cursor.get()).exists, false);
});
test("wrong store/source, unapproved product, identity drift, extra fields, stale and future observations fail closed", async () => {
  const f = await fixture();
  const variants = [o => {o.sourceId = "other";}, o => {o.storeId = "other";}, o => {o.product.sourceProductId = 999;},
    o => {o.product.barcode = "0000000000000";}, o => {o.product.name = "KIT";}, o => {o.runtimeContext = {};},
    o => {o.product.syncedAt = new Date(now()-30001).toISOString();}, o => {o.product.syncedAt = new Date(now()+60000).toISOString();}];
  for (const change of variants) {const body = observation(f.c);change(body);assert.equal((await f.handle(request(f.c,body))).status,409);}
  assert.equal((await f.cursor.get()).exists, false);
});
test("concurrent duplicate and lost ACK reuse immutable receipt without renewing freshness", async () => {
  const f = await fixture(), body = observation(f.c);
  const both = await Promise.all([f.handle(request(f.c,body)),f.handle(request(f.c,body))]);
  assert(both.every(r => r.status === 200));assert.equal(both.filter(r => r.body.replayed).length,1);
  const before = (await f.cursor.get()).data();offset = 31000;
  assert.equal((await f.handle(request(f.c,body))).status,200);
  assert.deepEqual((await f.cursor.get()).data(),before);assert.equal((await f.cursor.collection("receipts").get()).size,1);
  const product = (await db.doc("products/"+cohort[452].productId).get()).data();
  await assert.rejects(db.runTransaction(tx => prepareGranCheffStock(tx,db,product,1)),/STOCK_STALE/);
});
test("sequence conflict, unseen out of order, and time regression cannot replace cursor", async () => {
  const f = await fixture(), first = observation(f.c,3);
  assert.equal((await f.handle(request(f.c,first))).status,200);
  const before = (await f.cursor.get()).data();
  const conflict = structuredClone(first);conflict.product.rawPhysicalStock = 8;conflict.product.availablePhysicalStock = 8;
  for (const body of [conflict,observation(f.c,2),observation(f.c,4,452,Date.parse(first.product.syncedAt)-1)]) {
    assert.equal((await f.handle(request(f.c,body))).status,409);
  }
  assert.deepEqual((await f.cursor.get()).data(),before);
});
test("paused, Head Shop and all 92 immutable restricted identities remain rejected in staging", async () => {
  const f = await fixture(), productRef = db.doc("products/"+cohort[452].productId);
  await productRef.update({isActive: false});assert.equal((await f.handle(request(f.c,observation(f.c)))).status,409);
  await productRef.update({isActive: true, category: "Head Shop"});assert.equal((await f.handle(request(f.c,observation(f.c)))).status,409);
  await productRef.delete();assert.equal(restrictedProductIds.length,92);
  for (const id of restrictedProductIds) {
    const c = policy();c.cohort[452].productId = id;
    const ref = db.doc("products/"+id);await ref.set({...cohort[452],id,PRO_CODIGO:452,category:"Refrigerantes & Sucos",isActive:true,stock:10,reservedStock:0});
    const handler = createAuthenticatedStagingHandler(db,{...c,verifyToken,now});
    assert.equal((await handler(request(c,observation(c)))).status,409);await ref.delete();
  }
  assert.equal((await f.cursor.get()).exists,false);
});
test("observation, expiry and offline freshness leave product, paid order, payments and reservations unchanged", async () => {
  const f = await fixture();
  const paths = ["products/"+cohort[452].productId,"orders/a45-paid","orders/a45-pending","payments/a45-payment","reservations/a45-reservation"];
  const read = async () => Promise.all(paths.map(async p => (await db.doc(p).get()).data()));const before = await read();
  assert.equal((await f.handle(request(f.c,observation(f.c)))).status,200);offset = 31000;
  const product = (await db.doc(paths[0]).get()).data();
  await assert.rejects(db.runTransaction(tx => prepareGranCheffStock(tx,db,product,1)),/STOCK_STALE/);
  offset = 700000;assert.equal((await f.handle(request(f.c,observation(f.c,2)))).status,409);
  assert.deepEqual(await read(),before);
});
test("existing durable queue resumes lost ACK and reconciles unchanged stock with new read time", async () => {
  const f = await fixture(), out = process.env.A45_TEST_OUTPUT;assert(out);
  const queue = new DurableObservations(fs.mkdtempSync(path.join(out,"outbox-")),{sourceId:f.c.sourceId,storeId:f.c.storeId,
    mapping:{452:cohort[452].productId},pollMs:5000,reconcileMs:10000,staleMs:30000,maxQueue:30,maxAttempts:3,backoffMs:1000,maxBackoffMs:5000});
  const initial = observation(f.c);await queue.enqueue([initial.product],now());
  await queue.flush(async o => {const r = await f.handle(request(f.c,o));assert.equal(r.status,200);throw Error("SIMULATED_ACK_LOSS");},now(),{random:()=>0});
  offset = 2000;const replay = await queue.flush(async o => (await f.handle(request(f.c,o))).body,now());assert.equal(replay.sent,1);
  const first = (await f.cursor.get()).data();
  offset = 11000;await queue.enqueue([observation(f.c).product],now());
  await queue.flush(async o => (await f.handle(request(f.c,o))).body,now());
  const second = (await f.cursor.get()).data();assert.equal(second.sequence,2);assert(second.observedAtMs>first.observedAtMs);
  assert.equal(queue.health(now()).stale,false);
});
test("keyless provider uses approved WIF plus generateIdToken, with no user ADC/key or token log", async () => {
  const c = policy(), doc = {type:"external_account",audience:"//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/providers/oidc",
    subject_token_type:"urn:ietf:params:oauth:token-type:jwt",token_url:"https://sts.googleapis.com/v1/token",
    credential_source:{file:"C:/authorized-short-lived-subject.jwt",format:{type:"text"}}};
  const raw = Buffer.from(JSON.stringify(doc));
  const config = {schemaVersion:1,projectId:c.projectId,authorizationReference:"SIMULATED",machineEmail:c.machineEmail,machineSubject:c.machineSubject,
    audience:c.audience,externalAccountPath:"C:/authorized-wif.json",externalAccountSha256:createHash("sha256").update(raw).digest("hex"),workloadAudience:doc.audience};
  let calls = 0;const minted=jwt(c);
  const {GoogleAuth} = require("google-auth-library");
  const library = {GoogleAuth,
    Impersonated:class {constructor(options){assert.equal(options.targetPrincipal,c.machineEmail);assert.equal(options.sourceClient.constructor.name,"IdentityPoolClient");}
      async fetchIdToken(aud,options){calls++;assert.equal(options.includeEmail,true);assert.equal(aud,c.audience);return minted;}}};
  const provider = createMachineIdentityProvider(config,{library,readFile:()=>raw,checkFile:p=>p});
  assert.equal(await provider(c.audience),minted);assert.equal(calls,1);
  await assert.rejects(provider("https://other.run.app"),/IDENTITY_UNAVAILABLE/);assert.equal(calls,1);
  const controller = new AbortController();controller.abort();await assert.rejects(provider(c.audience,{signal:controller.signal}),/IDENTITY_UNAVAILABLE/);
  for(const bad of [{type:"service_account",private_key:"SIMULATION"},{...doc,token_url:"https://evil.test"},
    {...doc,credential_source:{executable:{command:"NEVER_EXECUTE"}}},{...doc,service_account_impersonation_url:"https://evil.test"}]) {
    const bytes=Buffer.from(JSON.stringify(bad));const p=createMachineIdentityProvider({...config,externalAccountSha256:createHash("sha256").update(bytes).digest("hex")},
      {library,readFile:()=>bytes,checkFile:x=>x});await assert.rejects(p(c.audience),/IDENTITY_UNAVAILABLE/);
  }
});
