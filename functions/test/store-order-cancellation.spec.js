const assert = require("node:assert/strict");
const {test} = require("node:test");
const {storeCancellationInput, prepareStoreCancellation} = require("../store-order-cancellation");

test("store cancellation validates the operator and customer message", () => {
  const request = {auth: {uid: "staff", token: {roles: ["attendant"]}},
    data: {orderId: "order", reasonCode: "OUT_OF_STOCK", reasonMessage: "  Produto indisponível no momento.  "}};
  const first = storeCancellationInput(request);
  assert.equal(first.reason, "Produto indisponível no momento.");
  assert.equal(first.requestId, storeCancellationInput(request).requestId);
  assert.throws(() => storeCancellationInput({...request, auth: {uid: "client", token: {roles: []}}}),
      {code: "permission-denied"});
  assert.throws(() => storeCancellationInput({...request, data: {...request.data, reasonCode: "UNKNOWN"}}),
      {code: "invalid-argument"});
});

test("writes only matching active references and publishes the merchant message in both chat paths", async () => {
  const ref = (path) => ({path, collection: (name) => ({doc: (id) => ref(path + "/" + name + "/" + id)})});
  const snapshots = {
    "orderChats/order": {exists: false},
    "customerActiveOrders/customer": {exists: true, data: () => ({orderId: "order"})},
    "users/customer": {exists: true, data: () => ({activeOrderId: "order", currentOrderId: "different"})},
    offers: {docs: [{ref: ref("courierOffers/pool_order"), data: () => ({status: "accepted"})},
      {ref: ref("courierOffers/old"), data: () => ({status: "expired"})}]},
  };
  const writes = [];
  const db = {collection: (name) => ({doc: (id) => ref(name + "/" + id), where: () => ({limit: () => ref("offers")})})};
  const tx = {get: async (doc) => snapshots[doc.path]};
  for (const method of ["create", "set", "update", "delete"]) {
    tx[method] = (doc, data) => writes.push({method, path: doc.path, data});
  }
  const prepared = await prepareStoreCancellation(tx, db, ref("orders/order"),
      {customerUid: "customer", courierDispatchState: "assigned"},
      {orderId: "order", actorUid: "staff", reason: "Produto indisponível.", reasonCode: "OUT_OF_STOCK"});
  assert.equal(writes.length, 0);
  assert.equal(prepared.fields.canceledBy, "staff");
  prepared.write("timestamp");
  assert.equal(writes.find((x) => x.path === "orderChats/order/messages/store_cancellation").data.senderType, "merchant");
  assert.equal(writes.find((x) => x.path === "orders/order/messages/store_cancellation").data.text, "Produto indisponível.");
  assert.equal(writes.find((x) => x.path === "courierOffers/pool_order").data.status, "cancelled");
  assert.ok(!writes.some((x) => x.path === "courierOffers/old"));
  assert.equal(writes.find((x) => x.path === "customerActiveOrders/customer").method, "delete");
  assert.deepEqual(Object.keys(writes.find((x) => x.path === "users/customer").data), ["activeOrderId"]);
});
