"use strict";

const {describe, it} = require("node:test");
const assert = require("node:assert/strict");
const {Timestamp} = require("firebase-admin/firestore");
const {
  PIX_EXPIRATION_DURATION,
  PIX_EXPIRATION_MS,
  PIX_EXPIRATION_GRACE_MS,
  computePixExpiresAt,
  confirmPaidPixOrderFromProvider,
  expirePixOrderIfDue,
  cancelOrderByCustomer,
} = require("../pix-lifecycle");

function createFakeDb(seed = {}) {
  const store = new Map();
  for (const [col, docs] of Object.entries(seed)) {
    for (const [id, data] of Object.entries(docs)) {
      store.set(`${col}/${id}`, structuredClone(data));
    }
  }
  const applyPatch = (current, patch) => {
    const next = {...(current || {})};
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === "object" && v.constructor?.name === "NumericIncrementTransform") {
        next[k] = Number(next[k] || 0) + v.operand;
      } else if (v && typeof v === "object" && typeof v._methodName === "string") {
        if (v._methodName === "FieldValue.increment") {
          next[k] = Number(next[k] || 0) + Number(v._operand || 0);
        } else if (v._methodName === "FieldValue.serverTimestamp") {
          next[k] = Timestamp.fromMillis(Date.now());
        } else {
          next[k] = v;
        }
      } else {
        next[k] = v;
      }
    }
    return next;
  };
  const makeRef = (col, id) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      async get() {
        const exists = store.has(path);
        return {
          id,
          exists,
          data: () => (exists ? structuredClone(store.get(path)) : undefined),
        };
      },
      async set(data, opts) {
        if (opts && opts.merge && store.has(path)) {
          store.set(path, applyPatch(store.get(path), data));
        } else {
          store.set(path, applyPatch({}, data));
        }
      },
      async update(patch) {
        if (!store.has(path)) throw new Error(`NOT_FOUND: ${path}`);
        store.set(path, applyPatch(store.get(path), patch));
      },
    };
  };
  const db = {
    _store: store,
    collection(col) {
      return {
        doc(id) {
          return makeRef(col, id);
        },
        where(field, op, val) {
          return {
            limit() {
              return {
                async get() {
                  const docs = [];
                  for (const [k, v] of store.entries()) {
                    if (!k.startsWith(`${col}/`)) continue;
                    const docId = k.slice(col.length + 1);
                    if (op === "==" && v[field] === val) {
                      docs.push({id: docId, exists: true, data: () => structuredClone(v)});
                    }
                  }
                  return {size: docs.length, docs};
                },
              };
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, opts) => {
          if (opts && opts.merge && store.has(ref.path)) {
            store.set(ref.path, applyPatch(store.get(ref.path), data));
          } else {
            store.set(ref.path, applyPatch({}, data));
          }
        },
        update: (ref, patch) => {
          if (!store.has(ref.path)) throw new Error(`NOT_FOUND: ${ref.path}`);
          store.set(ref.path, applyPatch(store.get(ref.path), patch));
        },
      };
      return fn(tx);
    },
  };
  return db;
}

const sharedHelpers = {
  groupStockItems: (list) => (Array.isArray(list) ? list.map((i) => ({id: i.id, quantity: i.quantity})) : []),
  checkFinancial: () => {},
  orderFinancialFields: (_p, fin) => ({totalBRL: fin.totalBRL, financialValidationStatus: "validated"}),
  erp: null,
};

describe("PIX 5-minute expiration & customer cancellation", () => {
  it("uses PT5M and computes a 5-minute pixExpiresAt timestamp", () => {
    assert.equal(PIX_EXPIRATION_DURATION, "PT5M");
    const now = 1700000000000;
    const ts = computePixExpiresAt({}, now);
    assert.equal(ts.toMillis(), now + PIX_EXPIRATION_MS);
  });

  it("respects the 30s grace window before cancelling an unpaid PIX", async () => {
    const now = 1700000000000;
    const db = createFakeDb({
      orders: {
        ord1: {
          customerUid: "cust1",
          status: "Aguardando pagamento",
          paymentMethod: "PIX",
          paymentStatus: "Aguardando confirmação",
          pixRequested: true,
          mercadoPagoOrderId: "ORD01TEST1",
          pixExpiresAt: Timestamp.fromMillis(now - 10_000), // 10s past 5m (< 30s grace)
          itemsList: [{id: "prod1", quantity: 1}],
        },
      },
      customerActiveOrders: {
        cust1: {active: true, orderId: "ord1", status: "Aguardando pagamento"},
      },
    });
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push(`${opts.method} ${url}`);
      return {
        ok: true,
        status: 200,
        json: async () => ({id: "ORD01TEST1", status: "action_required", status_detail: "waiting_transfer"}),
      };
    };

    const res = await expirePixOrderIfDue(db, "ord1", "tok", sharedHelpers, {nowMs: now, fetchImpl});
    assert.equal(res.action, "within_grace_window");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^GET /);
    assert.equal(db._store.get("orders/ord1").status, "Aguardando pagamento");
  });

  it("confirms order normally if payment arrived in the final seconds during expiration check", async () => {
    const now = 1700000000000;
    const db = createFakeDb({
      orders: {
        ord2: {
          customerUid: "cust1",
          status: "Aguardando pagamento",
          paymentMethod: "PIX",
          paymentStatus: "Aguardando confirmação",
          pixRequested: true,
          mercadoPagoOrderId: "ORD01LATE",
          mercadoPagoAmountBRL: 32,
          pixExpiresAt: Timestamp.fromMillis(now - PIX_EXPIRATION_GRACE_MS - 5000),
          itemsList: [{id: "prod1", quantity: 2}],
        },
      },
      orderFinancials: {
        ord2: {totalBRL: 32, items: [{id: "prod1", quantity: 2, price: 16}]},
      },
      products: {
        prod1: {stock: 10, reservedStock: 0, salesCount: 1},
      },
    });
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id: "ORD01LATE",
        status: "processed",
        status_detail: "accredited",
        total_amount: "32.00",
        external_reference: "ord2",
        transactions: {
          payments: [{
            id: "PAY01LATE",
            status: "processed",
            status_detail: "accredited",
            payment_method: {id: "pix", type: "bank_transfer"},
          }],
        },
      }),
    });

    const res = await expirePixOrderIfDue(db, "ord2", "tok", sharedHelpers, {nowMs: now, fetchImpl});
    assert.equal(res.action, "confirmed_late_payment");
    assert.equal(res.confirmed, true);
    const saved = db._store.get("orders/ord2");
    assert.equal(saved.status, "Novo");
    assert.equal(saved.paymentStatus, "Pago");
    assert.equal(saved.storeId, "pitstop-v8");
    assert.ok(saved.createdAt);
    assert.equal(db._store.get("products/prod1").stock, 8);
    db._store.set("orders/ord2", {...saved, status: "Em Separação"});
    const provider = await (await fetchImpl()).json();
    const replay = await confirmPaidPixOrderFromProvider(
        db, "ord2", provider, "webhook", sharedHelpers);
    assert.equal(replay.alreadyPaid, true);
    assert.equal(db._store.get("orders/ord2").status, "Em Separação");
    assert.equal(db._store.get("products/prod1").stock, 8);
  });

  it("cancels expired unpaid PIX on MP, releases stock and clears customerActiveOrders", async () => {
    const now = 1700000000000;
    const db = createFakeDb({
      orders: {
        ord3: {
          customerUid: "cust1",
          status: "Aguardando pagamento",
          paymentMethod: "PIX",
          paymentStatus: "Aguardando confirmação",
          pixRequested: true,
          mercadoPagoOrderId: "ORD01EXP",
          stockReservationStatus: "reserved",
          pixExpiresAt: Timestamp.fromMillis(now - PIX_EXPIRATION_GRACE_MS - 1000),
          itemsList: [{id: "prod1", quantity: 3}],
        },
      },
      products: {
        prod1: {stock: 10, reservedStock: 3},
      },
      customerActiveOrders: {
        cust1: {active: true, orderId: "ord3", status: "Aguardando pagamento"},
      },
    });
    const methods = [];
    const fetchImpl = async (url, opts) => {
      methods.push(`${opts.method} ${url}`);
      if (opts.method === "GET") {
        return {ok: true, status: 200, json: async () => ({id: "ORD01EXP", status: "action_required", status_detail: "waiting_transfer"})};
      }
      return {ok: true, status: 200, json: async () => ({id: "ORD01EXP", status: "canceled", status_detail: "expired"})};
    };

    const res = await expirePixOrderIfDue(db, "ord3", "tok", sharedHelpers, {nowMs: now, fetchImpl});
    assert.equal(res.action, "expired_and_cancelled");
    assert.equal(methods.length, 2);
    assert.match(methods[1], /^POST .*\/cancel$/);
    const saved = db._store.get("orders/ord3");
    assert.equal(saved.status, "Cancelado");
    assert.equal(saved.paymentStatus, "Cancelado");
    assert.equal(saved.cancelReason, "pix_expired");
    assert.equal(db._store.get("products/prod1").reservedStock, 0);
    assert.equal(db._store.get("customerActiveOrders/cust1").active, false);
    assert.equal(db._store.get("customerActiveOrders/cust1").orderId, null);
  });

  it("allows customer to cancel paid PIX while status is Novo, restores stock and triggers MP refund", async () => {
    const db = createFakeDb({
      orders: {
        ordPaid: {
          customerUid: "cust1",
          status: "Novo",
          paymentMethod: "PIX",
          paymentStatus: "Pago",
          pixRequested: true,
          mercadoPagoOrderId: "ORD01PAID",
          stockProcessed: true,
          totalBRL: 45,
          itemsList: [{id: "prod1", quantity: 2}],
        },
      },
      products: {
        prod1: {stock: 8, reservedStock: 0, salesCount: 5},
      },
      customerActiveOrders: {
        cust1: {active: true, orderId: "ordPaid", status: "Novo"},
      },
    });
    let refundHeader = null;
    const fetchImpl = async (url, opts) => {
      assert.match(url, /\/v1\/orders\/ORD01PAID\/refund$/);
      refundHeader = opts.headers["X-Idempotency-Key"];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "ORD01PAID",
          status: "refunded",
          status_detail: "refunded",
          transactions: {refunds: [{id: "REF01XYZ"}]},
        }),
      };
    };

    const res = await cancelOrderByCustomer(
        db,
        {auth: {uid: "cust1"}, data: {orderId: "ordPaid"}},
        "tok",
        sharedHelpers,
        {fetchImpl},
    );
    assert.equal(res.ok, true);
    assert.equal(res.refunded, true);
    assert.equal(res.refundId, "REF01XYZ");
    assert.equal(refundHeader, "customer-refund-ordPaid");
    const saved = db._store.get("orders/ordPaid");
    assert.equal(saved.status, "Cancelado");
    assert.equal(saved.canceledBy, "customer");
    assert.equal(saved.paymentStatus, "Estornado");
    assert.equal(saved.mercadoPagoRefundId, "REF01XYZ");
    assert.equal(db._store.get("products/prod1").stock, 10);
    assert.equal(db._store.get("products/prod1").salesCount, 3);
    assert.equal(db._store.get("customerActiveOrders/cust1").active, false);
  });

  it("rejects customer cancellation once store has accepted the order (Em Separação)", async () => {
    const db = createFakeDb({
      orders: {
        ordPrep: {
          customerUid: "cust1",
          status: "Em Separação",
          paymentMethod: "Dinheiro",
          paymentStatus: "Pendente na entrega",
          itemsList: [{id: "prod1", quantity: 1}],
        },
      },
    });

    await assert.rejects(
        () => cancelOrderByCustomer(
            db,
            {auth: {uid: "cust1"}, data: {orderId: "ordPrep"}},
            "tok",
            sharedHelpers,
        ),
        (err) => err.code === "failed-precondition" &&
          err.details?.reason === "ORDER_ALREADY_ACCEPTED" &&
          /loja já aceitou/i.test(err.message),
    );
    assert.equal(db._store.get("orders/ordPrep").status, "Em Separação");
  });
});
