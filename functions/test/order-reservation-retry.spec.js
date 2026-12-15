const assert = require("node:assert/strict");
const {test} = require("node:test");
const {HttpsError} = require("firebase-functions/v2/https");
const {createReservationRetry} = require("../order-reservation-retry");

const request = {
  auth: {uid: "operator", token: {roles: ["attendant"]}},
  data: {orderId: "cash-order"},
};

function fixture(fields = {}, {checkEligibility, outcome} = {}) {
  const order = {status: "Revisão financeira", paymentMethod: "Dinheiro",
    financialValidationStatus: "rejected", stockReservationStatus: "error", ...fields};
  const ref = {id: "cash-order"};
  let reservations = 0;
  const db = {
    collection: () => ({doc: () => ref}),
    runTransaction: (fn) => fn({get: async () => ({exists: true, data: () => order})}),
  };
  const handler = createReservationRetry(db, async (tx, actualRef, id, method, actor) => {
    assert.equal(actualRef, ref);
    assert.equal(id, ref.id);
    assert.equal(method, "Dinheiro");
    assert.equal(actor, "operator");
    reservations++;
    if (outcome) return outcome;
    Object.assign(order, {status: "Novo", financialValidationStatus: "validated",
      stockReservationStatus: "reserved"});
    return {reserved: true};
  }, checkEligibility || (async () => {}));
  return {handler, reservations: () => reservations};
}

test("authenticated attendant can retry an eligible order without duplicating the reservation", async () => {
  const {handler, reservations} = fixture();
  assert.deepEqual(await handler.run(request), {reserved: true});
  assert.deepEqual(await handler.run(request), {reserved: true});
  assert.equal(reservations(), 1);
});

test("missing current consent blocks the retry before reserving", async () => {
  const {handler, reservations} = fixture({}, {checkEligibility: async () => {
    throw new HttpsError("failed-precondition", "Confira os documentos atualizados antes de comprar.");
  }});
  await assert.rejects(handler.run(request), {code: "failed-precondition", message: /documentos atualizados/});
  assert.equal(reservations(), 0);
});

test("unavailable stock is returned as an operational reason", async () => {
  const {handler} = fixture({}, {outcome: {failure: "ESTOQUE_INSUFICIENTE"}});
  await assert.rejects(handler.run(request), {code: "failed-precondition", message: "ESTOQUE_INSUFICIENTE"});
});

test("clients, cancelled orders and PIX cannot retry payment-at-delivery stock", async () => {
  const normal = fixture();
  await assert.rejects(normal.handler.run({...request, auth: {uid: "customer", token: {}}}),
      {code: "permission-denied"});
  for (const fields of [{status: "Cancelado"}, {paymentMethod: "PIX"}, {stockReservationStatus: "released"}]) {
    const {handler, reservations} = fixture(fields);
    await assert.rejects(handler.run(request), {code: "failed-precondition"});
    assert.equal(reservations(), 0);
  }
});
