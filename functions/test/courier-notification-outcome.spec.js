const assert = require("node:assert/strict");
const {test} = require("node:test");
const {deliverNotice} = require("../courier-notifications");

function fixture() {
  const patches = [];
  const notice = {kind: "courier_assignment", orderId: "order", assignmentId: "assignment", courierUid: "courier"};
  const values = {
    "courierNotificationOutbox/assignment": notice,
    "couriers/courier": {role: "courier", approvalStatus: "approved", administrativeState: "active",
      enabled: true, online: true},
    "orders/order": {courierUid: "courier", courierAssignmentId: "assignment", status: "Em Separação",
      courierAssignmentExpiresAt: {toMillis: () => Date.now() + 60_000}},
  };
  return {patches, db: {doc: (path) => ({get: async () => ({data: () => values[path]}),
    update: async (patch) => { patches.push(patch); Object.assign(notice, patch); }})}};
}

test("outbox records failure when FCM accepts no messages", async () => {
  const {db, patches} = fixture();
  const codes = ["messaging/third-party-auth-error"];
  assert.equal(await deliverNotice(db, "assignment", {send: async () => ({sent: 0, failed: 1, codes})}), false);
  assert.ok(patches[0].failedAt);
  assert.equal(patches[0].failureReason, "fcm_rejected");
  assert.deepEqual(patches[0].failureCodes, codes);
  assert.equal(patches[0].sentAt, undefined);
});

test("outbox marks success on provider acceptance and deduplicates completed notices", async () => {
  const {db, patches} = fixture();
  let attempts = 0;
  const transport = {send: async () => { attempts++; return {sent: 1, failed: 0}; }};
  assert.equal(await deliverNotice(db, "assignment", transport), true);
  assert.equal(await deliverNotice(db, "assignment", transport), false);
  assert.equal(attempts, 1);
  assert.ok(patches[0].sentAt);
});
