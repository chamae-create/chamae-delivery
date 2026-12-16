const assert = require("node:assert/strict");
const {test} = require("node:test");
const {notifyCouriersOrderAccepted} = require("../customer-push-notifications");

test("an open offer reaches every eligible courier in FCM-sized batches", async () => {
  const approved = {approvalStatus: "approved", administrativeState: "active", online: true};
  const profiles = Array.from({length: 501}, (_, i) => ({...approved, fcmToken: `rider-${i}-${"x".repeat(40)}`}));
  profiles.push(profiles[0], {...approved, isActive: false, fcmToken: "z".repeat(45)});
  const db = {collection: () => ({where: () => ({get: async () => ({
    docs: profiles.map((profile) => ({data: () => profile})),
  })})})};
  const payloads = [];
  const messaging = {sendEachForMulticast: async (payload) => {
    payloads.push(payload);
    return {successCount: payload.tokens.length, failureCount: 0, responses: []};
  }};
  const result = await notifyCouriersOrderAccepted(db, {
    params: {orderId: "order123"},
    data: {before: {exists: true, data: () => ({status: "Novo"})},
      after: {exists: true, data: () => ({status: "Em Separação", courierDispatchState: "offer_open"})}},
  }, messaging);
  assert.deepEqual(result, {sent: 501, failed: 0});
  assert.deepEqual(payloads.map((payload) => payload.tokens.length), [500, 1]);
  for (const payload of payloads) {
    assert.equal(payload.data.assignmentId, "pool_order123");
    assert.equal(payload.android.notification.channelId, "chamae_offers_high");
    assert.equal(payload.apns.headers["apns-priority"], "10");
  }
});
