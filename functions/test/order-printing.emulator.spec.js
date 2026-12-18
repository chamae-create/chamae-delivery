"use strict";
const {randomUUID} = require("node:crypto");
const assert = require("node:assert/strict");
const {test} = require("node:test");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {registerPrint} = require("../order-printing");

test("two stations share the initial ticket claim and an explicit reprint is independent", async () => {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8343");
  assert.equal(process.env.GCLOUD_PROJECT, "demo-chamae-rules");
  const app = initializeApp({projectId: "demo-chamae-rules"}, "print-" + randomUUID());
  try {
    const db = getFirestore(app);
    const orderId = "print-" + randomUUID();
    await db.doc("orders/" + orderId).set({customerUid: "print-test-customer", financialValidationStatus: "validated"});
    const submit = (uid, mode, part, requestId) => registerPrint(db, {
      auth: {uid, token: {roles: ["attendant"], firebase: {sign_in_provider: "password"}}},
      data: {orderId, mode, part, requestId, paperMm: 80},
    });
    const id = "thermal-initial-request";
    const initial = await Promise.all([
      submit("station-a", "initial", "both", id), submit("station-b", "initial", "both", id),
    ]);
    assert.equal(initial.filter(result => result.printAuthorized).length, 1);
    const replay = await submit("station-c", "initial", "delivery", "thermal-delivery-request");
    assert.equal(replay.printAuthorized, false);
    const manualId = "thermal-explicit-reprint";
    assert.equal((await submit("station-a", "reprint", "both", manualId)).printAuthorized, true);
    assert.equal((await submit("station-a", "reprint", "both", manualId)).printAuthorized, false);
    assert.equal((await db.doc("orderPrintStats/" + orderId).get()).data().count, 2);
  } finally {
    await deleteApp(app);
  }
});
