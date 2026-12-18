const assert = require("node:assert/strict");
const {before, after, test} = require("node:test");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {updatePresentation} = require("../catalog-presentation");
const registry = require("../catalog-commercial-registry.json");
const {integratedCommercialBlockReason} = require("../catalog-commercial-policy");
let app; let db; let sequence = 0;
const auth = (roles = ["catalog_admin"], uid = "manager") => ({uid,
  token: {roles, firebase: {sign_in_provider: "password"}}});
const official = {name: "Água", category: "Águas", PRO_CODIGO: 123,
  unit: "UN", priceBRL: 7.5, stock: 5, reservedStock: 1,
  isActive: false, source: "grancheff"};
const denied = (code) => (error) => error.code === code;
before(() => {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  assert.ok(host, "Local emulator required. No production fallback.");
  assert.ok(["localhost", "127.0.0.1", "[::1]"]
      .includes(new URL(`http://${host}`).hostname));
  app = initializeApp({projectId: "demo-chamae-rules"}, "catalog-presentation-tests");
  db = getFirestore(app);
});
after(async () => {
  if (db) await db.terminate();
  if (app) await deleteApp(app);
});
async function fixture(extra = {}, id = `presentation-${++sequence}`) {
  const ref = db.doc(`products/${id}`);
  await ref.set({...official, ...extra});
  const data = {productId: id, requestId: `catalog-request-${++sequence}`,
    expectedRevision: 0, changes: {description: "Foto e apresentação"}};
  return {ref, data, call: (changes = {}, identity = auth()) =>
    updatePresentation(db, {auth: identity, data: {...data, ...changes}})};
}

test("presentation and audit commit atomically, ERP fields stay unchanged; retries replay", async () => {
  const f = await fixture();
  const first = await f.call();
  assert.deepEqual(first, {ok: true, revision: 1, replayed: false});
  assert.deepEqual(await f.call(), {...first, replayed: true});
  const product = (await f.ref.get()).data();
  for (const [key, value] of Object.entries(official)) assert.equal(product[key], value);
  assert.equal(product.description, f.data.changes.description);
  assert.equal(product.presentationUpdatedBy, "manager");
  const audit = await db.collection("catalogPresentationAudit")
      .where("productId", "==", f.ref.id).get();
  assert.equal(audit.size, 1);
  assert.equal(audit.docs[0].data().actorUid, "manager");
  assert.deepEqual(audit.docs[0].data().before, {description: null});
  await assert.rejects(f.call({changes: {isOffer: true}}), denied("already-exists"));
});

test("only named catalog/superadmin identities may edit, before any database access", async () => {
  const f = await fixture();
  for (const roles of [[], ["operations_admin"], ["finance"], ["unknown"], "superadmin"]) {
    await assert.rejects(f.call({}, auth(roles)), denied("permission-denied"));
  }
  await assert.rejects(f.call({}, null), denied("unauthenticated"));
  const anonymous = auth();
  anonymous.token.firebase.sign_in_provider = "anonymous";
  await assert.rejects(f.call({}, anonymous), denied("unauthenticated"));
  await f.call({}, auth(["superadmin"], "owner"));
  assert.equal((await f.ref.get()).data().presentationUpdatedBy, "owner");
});

test("all identity, category, price, unit and stock writes are rejected, including mixed payloads", async () => {
  const f = await fixture();
  for (const key of ["id", "name", "category", "categoryId", "PRO_CODIGO",
    "unit", "price", "priceBRL", "stock", "reservedStock", "salesCount",
    "commercialBlocked", "source", "isCombo", "presentationRevision", "updatedAt"]) {
    await assert.rejects(f.call({changes: {description: "Allowed", [key]: 1}}),
        denied("invalid-argument"));
  }
  assert.deepEqual((await f.ref.get()).data(), official);
  await assert.rejects(f.call({productId: "products/nested"}), denied("invalid-argument"));
  await assert.rejects(f.call({changes: {isActive: "true"}}), denied("invalid-argument"));
  await assert.rejects(f.call({changes: {description: "x".repeat(2001)}}), denied("invalid-argument"));
});

test("all 92 immutable restricted document IDs resist spoofed labels, flags and id", async () => {
  assert.equal(registry.restrictedProductIds.length, 92);
  for (const id of registry.restrictedProductIds) {
    const f = await fixture({id: "spoof", commercialBlocked: false}, id);
    await assert.rejects(f.call({changes: {isActive: true}}), denied("failed-precondition"));
    assert.equal((await f.ref.get()).data().isActive, false);
  }
});

test("activation checks current classification, blocks, available stock; suspension always allowed", async () => {
  for (const extra of [{commercialBlocked: true}, {category: "Tabacaria"},
    {category: "Head Shop"}, {category: "unclassified"}, {category: ""},
    {stock: 0}, {stock: "5"}, {parentCategory: "Vapes"}]) {
    const f = await fixture(extra);
    await assert.rejects(f.call({changes: {isActive: true}}), denied("failed-precondition"));
    await f.call({changes: {isActive: false}});
  }
  const allowed = await fixture({reservedStock: 5});
  await allowed.call({changes: {isActive: true}});
  assert.equal((await allowed.ref.get()).data().isActive, true);
  // Visibility never changes checkout release or stock authority.
  assert.equal((await allowed.ref.get()).data().source, "grancheff");
  assert.equal(integratedCommercialBlockReason((await allowed.ref.get()).data()),
      "GRANCHEFF_COMMERCIAL_RELEASE_PENDING");
});

test("two stations racing from the same revision commit only one change and one audit", async () => {
  const f = await fixture();
  const outcomes = await Promise.allSettled([
    f.call({changes: {description: "Estação B"}}),
    f.call({requestId: "catalog-other-request-1", changes: {description: "Estação C"}},
        auth(["superadmin"], "owner")),
  ]);
  assert.equal(outcomes.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(outcomes.find((r) => r.status === "rejected").reason.code, "aborted");
  assert.equal((await f.ref.get()).data().presentationRevision, 1);
  assert.equal((await db.collection("catalogPresentationAudit")
      .where("productId", "==", f.ref.id).get()).size, 1);
});

test("delayed retry does not undo another station; latest ERP stock is rechecked", async () => {
  const f = await fixture();
  await f.call();
  await f.call({requestId: "catalog-next-request-2", expectedRevision: 1,
    changes: {description: "Nova apresentação"}});
  await f.call();
  assert.equal((await f.ref.get()).data().description, "Nova apresentação");
  await f.ref.update({stock: 0, priceBRL: 9}); // Authorized ERP writer in emulator only.
  await assert.rejects(f.call({requestId: "catalog-next-request-3", expectedRevision: 2,
    changes: {isActive: true}}), denied("failed-precondition"));
  assert.equal((await f.ref.get()).data().priceBRL, 9);
});

test("missing products never create new commercial identities", async () => {
  const f = await fixture();
  await f.ref.delete();
  await assert.rejects(f.call(), denied("not-found"));
  assert.equal((await f.ref.get()).exists, false);
});

test("HTTPS and bounded compressed JPEG work; credential URLs and active content fail", async () => {
  for (const url of ["http://example.com/a.jpg", "https://user:secret@example.com/a.jpg",
    "javascript:alert(1)", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/jpeg;base64,YWJjZA==",
    "https://example.com/" + "x".repeat(4096)]) {
    const f = await fixture();
    await assert.rejects(f.call({changes: {imageUrl: url}}), denied("invalid-argument"));
  }
  for (const url of ["", "https://example.com/a.jpg", "data:image/jpeg;base64,/9j/2Q=="]) {
    const f = await fixture();
    await f.call({changes: {imageUrl: url}});
    assert.equal((await f.ref.get()).data().imageUrl, url);
  }
});
