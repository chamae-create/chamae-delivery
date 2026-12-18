const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {test} = require("node:test");
const {FieldValue} = require("firebase-admin/firestore");
const NumericIncrementTransform = FieldValue.increment(0).constructor;
const {customerPolicyFixture, customerProfileFixture} =
    require("./customer-policy-fixture");
const {policyFingerprint} = require("../customer-onboarding");
const {deliveryFixture} = require("./delivery-fixture");
const {useOpenClock, countryEvidence} = require("./operational-fixture");
const {serverClock} = require("../order-acceptance");
const {acceptedStockFixture} = require("./grancheff-freshness-fixture");
useOpenClock();

const source = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");
const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const reference = (documentPath) => ({
  path: documentPath, id: documentPath.split("/").pop(),
});

const fixture = (overrides = {}, product = {}, options = {}) => {
  useOpenClock();
  const delivery = deliveryFixture();
  const initial = {
    customerUid: "buyer", deliveryAddress: delivery.destination,
    deliveryQuoteId: delivery.quoteId,
    itemsList: [{id: "p1", quantity: 3, price: 0.01, unitPrice: 0.01}],
    itemsTotal: 1, subtotal: 1, customerFee: 0, merchantFee: 0,
    merchantNet: 1, platformFee: 0, totalBRL: 70, deliveryFee: 1,
    financialValidationStatus: "validated", financialValidationVersion: 1,
    paymentMethod: "PIX", pixRequested: true, splitPayment: false,
    paymentStatus: "Aguardando confirmação", status: "Aguardando pagamento",
    ...overrides,
  };
  const docs = new Map([
    ...delivery.documents,
    ["orders/o1", clone(initial)],
    ["products/p1", {
      category: "Snacks & Doces",
      priceBRL: 20, stock: 20, reservedStock: 0, salesCount: 0, ...product,
    }],
  ]);
  if (options.financial) {
    docs.set("orderFinancials/o1", clone(options.financial));
  }
  const requests = [];
  const responses = [];
  let retry = options.retry;
  const snapshot = (ref) => ({
    exists: docs.has(ref.path), ref, id: ref.id,
    data: () => clone(docs.get(ref.path)),
  });
  const apply = (ref, fields) => {
    const target = docs.get(ref.path);
    assert.ok(target, "update requires an existing document");
    for (const [key, value] of Object.entries(fields)) {
      target[key] = value instanceof NumericIncrementTransform ?
        (typeof target[key] === "number" ? target[key] : 0) + value.operand : value;
    }
  };
  const collection = name => ({doc: (id) => {
      const ref = reference(`${name}/${id}`);
      ref.get = async () => snapshot(ref);
      ref.update = async (fields) => apply(ref, fields);
      ref.collection = child => collection(`${ref.path}/${child}`);
      return ref;
    }, where: (field, op, value) => ({
      query: {name, field, op, value}, limit(maximum) {return {...this, maximum};},
    })});
  const db = {
    projectId: "demo-chamae-maximo", collection,
    runTransaction: async (callback) => {
      const run = async () => {
        const writes = [];
        await callback({
          get: async (ref) => {
            assert.equal(writes.length, 0, "reads must precede writes");
            if (ref.query) {
              const rows = [...docs].filter(([key, data]) =>
                key.startsWith(ref.query.name + "/") &&
                key.split("/").length === ref.query.name.split("/").length + 1 &&
                data[ref.query.field] === ref.query.value)
                  .slice(0, ref.maximum).map(([key]) => snapshot(reference(key)));
              return {size: rows.length, empty: rows.length === 0, docs: rows};
            }
            return snapshot(ref);
          },
          update: (ref, fields) => writes.push(["update", ref, fields]),
          set: (ref, fields) => writes.push(["set", ref, fields]),
        });
        return writes;
      };
      let writes = await run();
      if (retry) {
        retry(docs);
        retry = null;
        writes = await run();
      }
      for (const [operation, ref, fields] of writes) {
        if (operation === "set") docs.set(ref.path, clone(fields));
        else apply(ref, fields);
      }
      if (options.afterCommit) options.afterCommit();
    },
  };
  const context = {
    process: Object.freeze({env: Object.freeze({GCLOUD_PROJECT: "demo-chamae-maximo"})}),
    exports: {}, Buffer, AbortSignal,
    console: {log: () => {}, warn: () => {}, error: () => {}},
    fetch: async (url, init) => {
      requests.push({url, ...init});
      if (init.method === "POST" && options.onPost) await options.onPost(docs);
      const body = init.method === "POST" ? JSON.parse(init.body) : {};
      return {ok: true, status: 200, json: async () => ({
        id: "ORD1", status: options.providerStatus || "processed",
        status_detail: options.providerDetail || "accredited",
        external_reference: "o1", processing_mode: "automatic",
        total_amount: options.mpAmount || body.total_amount || "70.00",
        transactions: {payments: [{
          id: "PAY1", status: "processed",
          payment_method: {
            id: "pix", type: "bank_transfer", qr_code: "QR",
          },
        }]},
      })};
    },
    require: (name) => {
      switch (name) {
        case "node:crypto": return require(name);
        case "./launch-financial-policy": return require("../launch-financial-policy");
        case "./cash-order-compat": return require("../cash-order-compat");
        case "./delivery-service": return require("../delivery-service");
        case "./order-acceptance": return require("../order-acceptance");
        case "./order-cancellation-state": return require("../order-cancellation-state");
        case "./erp-checkout": return require("../erp-checkout");
        case "./erp-functions": return require("../erp-functions");
        case "./order-cancellation": return require("../order-cancellation");
        case "./delivery-contingency": return require("../delivery-contingency");
        case "./delivery-contingency-state": return require("../delivery-contingency-state");
        case "./customer-security": return require("../customer-security");
        case "./customer-onboarding": return require("../customer-onboarding");
        case "./customer-account": return require("../customer-account");
        case "./catalog-commercial-policy":
          return require("../catalog-commercial-policy");
        case "./catalog-presentation": return require("../catalog-presentation");
        case "./courier-deliveries": return require("../courier-deliveries");
        case "./courier-pickup": return require("../courier-pickup");
        case "./operational-order-id": return require("../operational-order-id");
        case "./courier-pickup-lifecycle": return require("../courier-pickup-lifecycle");
        case "firebase-functions/v2/scheduler": return {onSchedule: (_, handler) => handler};
        case "./courier-approval": return require("../courier-approval");
        case "./courier-account": return require("../courier-account");
        case "./courier-remuneration": return require("../courier-remuneration");
        case "./courier-notifications": return require("../courier-notifications");
        case "./courier-events": return require("../courier-events");
        case "./courier-policy": return require("../courier-policy");
        case "./courier-photo": return require("../courier-photo");
        case "./courier-assignment": return require("../courier-assignment");
        case "./order-operations": return require("../order-operations");
        case "./order-reservation-retry": return require("../order-reservation-retry");
        case "./attendant-accounts": return require("../attendant-accounts");
        case "./order-chat": return require("../order-chat");
        case "./order-printing": return require("../order-printing");
        case "./pix-lifecycle": return require("../pix-lifecycle");
        case "firebase-functions/v2/https":
          return {onCall: (_, handler) => handler, onRequest: (_, handler) => handler, HttpsError: class extends Error {}};
        case "firebase-functions/v2/firestore":
          return {
            onDocumentCreated: (_, handler) => handler,
            onDocumentUpdated: (_, handler) => handler,
            onDocumentWritten: (_, handler) => handler,
          };
        case "firebase-functions/params":
          return {defineSecret: () => ({value: () => "test-secret"})};
        case "mercadopago": return {
          WebhookSignatureValidator: {validate: () => {}},
          InvalidWebhookSignatureError: class extends Error {},
        };
        case "firebase-admin/app":
          return {getApps: () => [{}], initializeApp: () => {}};
        case "firebase-admin/auth":
          return {getAuth: () => ({getUser: async () => null})};
        case "firebase-admin/firestore": return {
          getFirestore: () => db,
          FieldValue: {
            serverTimestamp: () => "server-timestamp",
            increment: FieldValue.increment,
          },
        };
        default:
          if (["./courier-pickup-runtime", "./customer-identification", "./age-verification-service",
            "./recipient-age-check", "./delivery-journey", "./delivery-pin-verification",
            "./customer-push-notifications"].includes(name)) return require("../" + name.slice(2));
          throw new Error(`Unexpected import: ${name}`);
      }
    },
  };
  vm.runInNewContext(source, context);
  const ref = db.collection("orders").doc("o1");
  const event = {params: {orderId: "o1"}, data: {
    exists: true, ref, data: () => clone(initial),
    before: {data: () => clone(initial)},
    after: {exists: true, ref, data: () => clone(initial)},
  }};
  const invoke = async (flow) => {
    const functions = context.exports;
    if (flow === "auto") return functions.chamaeCriarPixAutomatico(event);
    if (flow === "reserve") {
      return functions.chamaeReservarEstoquePagamentoEntrega(event);
    }
    if (flow === "resolve") {
      return functions.chamaeResolverReservaEstoque({
        ...event, data: {...event.data, after: snapshot(ref)},
      });
    }
    const response = {
      status: (status) => {
        responses.push({status});
        return response;
      },
      json: (body) => {
        responses[responses.length - 1].body = body;
      },
      send: () => {},
    };
    const request = {
      method: "POST", body: {orderDocumentId: "o1", type: "order"},
      query: {"data.id": "ORD1"}, get: () => "test-secret",
    };
    return flow === "manual" ? functions.chamaeCriarPix(request, response) :
      functions.chamaeMercadoPagoWebhook(request, response);
  };
  return {docs, requests, responses, invoke};
};

const assertFinancial = (data) => {
  for (const [key, expected] of Object.entries({
    itemsTotal: 60, deliveryFee: 10, customerFee: 0, merchantFee: 0,
    merchantNet: 60, platformFee: 0, totalBRL: 70.00,
  })) assert.equal(data[key], expected, key);
};

for (const flow of ["auto", "manual", "reserve"]) {
  for (const mode of ["fresh", "stale", "offline", "unsigned", "out-of-order"]) {
    test(`${flow}: authoritative GranCheff evidence ${mode} before new effects`, async () => {
      const f = fixture(flow === "reserve" ?
        {paymentMethod: "Dinheiro", pixRequested: false} : {}, {PRO_CODIGO: 123});
      const proof = acceptedStockFixture(mode === "stale" ? serverClock.now() - 30001 : serverClock.now());
      if (mode === "unsigned") delete proof.cursor.acceptance;
      if (mode === "out-of-order") proof.receipt.ack.sequence++;
      if (mode !== "offline") {
        f.docs.set(`grancheffStockObservations/${proof.key}`, proof.cursor);
        f.docs.set(`grancheffStockObservations/${proof.key}/receipts/1`, proof.receipt);
      }
      const product = clone(f.docs.get("products/p1"));
      await f.invoke(flow);
      const reason = {fresh: "GRANCHEFF_COMMERCIAL_RELEASE_PENDING",
        stale: "GRANCHEFF_STOCK_STALE", offline: "GRANCHEFF_OBSERVATION_MISSING",
        unsigned: "GRANCHEFF_PROVENANCE_UNVERIFIED", "out-of-order": "GRANCHEFF_RECEIPT_CONFLICT"}[mode];
      assert.equal(flow === "manual" ? f.responses[0].body.erro :
        f.docs.get("orders/o1").financialValidationError, reason);
      assert.equal(f.requests.length, 0);
      assert.equal(f.docs.has("orderFinancials/o1"), false);
      assert.deepEqual(f.docs.get("products/p1"), product);
    });
  }
}

test("paid PIX and repeated webhook remain unchanged after GranCheff becomes stale", async () => {
  const f = fixture(); await f.invoke("auto"); await f.invoke("webhook");
  f.docs.get("products/p1").PRO_CODIGO = 123;
  const paid = clone(f.docs.get("orders/o1"));
  const financial = clone(f.docs.get("orderFinancials/o1"));
  const stock = clone(f.docs.get("products/p1"));
  await f.invoke("auto"); await f.invoke("webhook");
  assert.deepEqual(clone(f.docs.get("orders/o1")), paid);
  assert.deepEqual(clone(f.docs.get("orderFinancials/o1")), financial);
  assert.deepEqual(clone(f.docs.get("products/p1")), stock);
});

// A frozen amount is historical evidence, not permission to sell the SKU again.
for (const flow of ["auto", "manual", "reserve"]) {
  for (const version of [1, 2]) {
    for (const [patch, reason] of [
      [{PRO_CODIGO: 123}, "GRANCHEFF_OBSERVATION_MISSING"],
      [{isActive: false}, "PRODUTO_INATIVO"],
      [{commercialBlocked: true}, "PRODUTO_BLOQUEADO_COMERCIALMENTE"],
      [{category: "Head Shop"}, "PRODUTO_BLOQUEADO_COMERCIALMENTE"],
      [{category: null}, "PRODUTO_BLOQUEADO_COMERCIALMENTE"],
      [null, "PRODUTO_NAO_ENCONTRADO"],
    ]) {
      test(`${flow} v${version}: frozen finance rechecks ${reason} ` +
          JSON.stringify(patch), async () => {
        const policy = customerPolicyFixture();
        policy.minimumAgeByCountry = {BR: 18, PY: 20};
        policy.contentHash = policyFingerprint(policy);
        const overrides = {customerFlowVersion: version,
          ...(flow === "reserve" ?
            {paymentMethod: "Dinheiro", pixRequested: false} : {})};
        const prepare = (product, financial) => {
          const f = fixture(overrides, product, {financial});
          f.docs.set("customerPolicies/current", policy);
          f.docs.set("customerProfiles/buyer",
              customerProfileFixture(policy, "TEST-TIMESTAMP"));
          return f;
        };
        const first = prepare({});
        await first.invoke(flow);
        const frozen = clone(first.docs.get("orderFinancials/o1"));
        assert.ok(frozen);
        const retry = prepare(patch || {}, frozen);
        if (patch === null) retry.docs.delete("products/p1");
        const products = clone(retry.docs.get("products/p1"));
        await retry.invoke(flow);
        assert.equal(retry.requests.length, 0);
        if (flow === "manual") {
          assert.equal(retry.responses[0].status, 400);
          assert.equal(retry.responses[0].body.erro, reason);
        } else {
          assert.equal(retry.docs.get("orders/o1").financialValidationError,
              reason);
        }
        assert.deepEqual(retry.docs.get("products/p1"), products);
        assert.deepEqual(retry.docs.get("orderFinancials/o1"), frozen);
      });
    }
  }
  test(`${flow}: frozen finance keeps price despite current price change`,
      async () => {
        const overrides = flow === "reserve" ?
          {paymentMethod: "Dinheiro", pixRequested: false} : {};
        const first = fixture(overrides);
        await first.invoke(flow);
        const frozen = clone(first.docs.get("orderFinancials/o1"));
        assert.ok(frozen);
        const retry = fixture(overrides, {priceBRL: 25}, {financial: frozen});
        await retry.invoke(flow);
        assert.deepEqual(retry.docs.get("orderFinancials/o1"), frozen);
        assertFinancial(retry.docs.get("orders/o1"));
        assert.equal(retry.docs.get("products/p1").reservedStock,
            flow === "reserve" ? 3 : 0);
        assert.equal(retry.requests.length, flow === "reserve" ? 0 : 1);
      });
  test(`${flow}: transaction retry rechecks newly integrated frozen SKU`,
      async () => {
        const overrides = flow === "reserve" ?
          {paymentMethod: "Dinheiro", pixRequested: false} : {};
        const first = fixture(overrides);
        await first.invoke(flow);
        const frozen = clone(first.docs.get("orderFinancials/o1"));
        assert.ok(frozen);
        const retry = fixture(overrides, {}, {financial: frozen,
          retry: (docs) => {
            docs.get("products/p1").PRO_CODIGO = 123;
          }});
        await retry.invoke(flow);
        assert.equal(retry.requests.length, 0);
        assert.equal(retry.docs.get("products/p1").reservedStock, 0);
        assert.equal(retry.docs.get("products/p1").stock, 20);
        assert.deepEqual(retry.docs.get("orderFinancials/o1"), frozen);
      });
}

test("new flow checks consent before finance/PIX", async () => {
  const policy = customerPolicyFixture();
  policy.minimumAgeByCountry = {BR: 18, PY: 20};
  policy.contentHash = policyFingerprint(policy);
  const f = fixture({customerFlowVersion: 2, customerUid: "buyer",
    deliveryAddress: deliveryFixture().destination});
  f.docs.set("customerPolicies/current", policy);
  f.docs.set("customerProfiles/buyer",
      customerProfileFixture(policy, "TEST-TIMESTAMP"));
  await f.invoke("auto");
  assert.equal(f.requests.length, 1);
  assertFinancial(f.docs.get("orders/o1"));
  assert.equal(f.docs.get("orderFinancials/o1")
      .ageEligibilitySnapshot.dateOfBirthVerified, false);
});

test("new flow rejects stale consent or missing alcohol policy", async () => {
  for (const invalid of ["consent", "alcohol"]) {
    const policy = customerPolicyFixture();
  policy.minimumAgeByCountry = {BR: 18, PY: 20};
  policy.contentHash = policyFingerprint(policy);
    const f = fixture({customerFlowVersion: 2, customerUid: "buyer",
      deliveryAddress: {countryCode: "BR"}}, {category: "Cervejas"});
    f.docs.set("customerPolicies/current", policy);
    const profile = customerProfileFixture(policy, "TEST-TIMESTAMP");
    if (invalid === "consent") profile.termsVersion = "TEST-OLDER";
    f.docs.set("customerProfiles/buyer", profile);
    await f.invoke("auto");
    assert.equal(f.requests.length, 0);
    assert.equal(f.docs.has("orderFinancials/o1"), false);
  }
});

for (const flow of ["auto", "manual", "reserve"]) {
  test(`${flow}: a frozen price does not authorize a newly blocked product`, async () => {
    const policy = customerPolicyFixture();
  policy.minimumAgeByCountry = {BR: 18, PY: 20};
  policy.contentHash = policyFingerprint(policy);
    const overrides = {customerFlowVersion: 2, customerUid: "buyer",
      ...(flow === "reserve" ? {paymentMethod: "Dinheiro", pixRequested: false} : {})};
    const first = fixture(overrides);
    first.docs.set("customerPolicies/current", policy);
    first.docs.set("customerProfiles/buyer", customerProfileFixture(policy, "TEST-TIMESTAMP"));
    await first.invoke(flow);
    const frozen = first.docs.get("orderFinancials/o1");
    assert.ok(frozen);
    const retry = fixture(overrides, {commercialBlocked: true}, {financial: frozen});
    retry.docs.set("customerPolicies/current", policy);
    retry.docs.set("customerProfiles/buyer", customerProfileFixture(policy, "TEST-TIMESTAMP"));
    await retry.invoke(flow);
    assert.equal(retry.requests.length, 0);
    assert.equal(retry.docs.get("products/p1").reservedStock, 0);
    assert.deepEqual(retry.docs.get("orderFinancials/o1"), frozen);
  });
}

for (const flow of ["auto", "manual", "reserve"]) {
  test(`${flow}: route quote freezes fee/version and ignores forged freight`,
      async () => {
        const destination = {latitude: -20.01, longitude: -50.01,
          countryCode: "BR", confirmed: true};
        const quoteId = "a".repeat(64);
        const f = fixture({customerUid: "buyer", deliveryAddress: destination,
          deliveryQuoteId: quoteId, deliveryFee: 99999, totalBRL: 67.25,
          ...(flow === "reserve" ? {paymentMethod: "Maquininha",
            pixRequested: false, status: "Novo"} : {})});
        f.docs.set("deliveryConfiguration/current", {mode: "routeBands",
          activeVersion: "v1"});
        f.docs.set(`deliveryQuotes/${quoteId}`, {uid: "buyer", version: "v1",
          origin: {latitude: -20, longitude: -50}, destination,
          destinationVerification: countryEvidence(destination),
          distanceMeters: 2300, feeCents: 725, createdAtMs: Date.now(),
          distanceUnit: "m", distanceSource: "route", provider: "test-route",
          expiresAtMs: Date.now() + 300000});
        f.docs.set("deliveryPricingVersions/v1", {published: true, table: {
          schemaVersion: 2, minimumPolicy: "replace",
          origin: {latitude: -20, longitude: -50},
          maxDistanceMeters: 3000,
          bands: [{minExclusiveMeters: 0, maxInclusiveMeters: 3000,
            priceCents: 725, enabled: true, order: 0}],
        }});
        await f.invoke(flow);
        const frozen = f.docs.get("orderFinancials/o1");
        assert.equal(frozen.deliveryFee, 7.25);
        assert.equal(frozen.totalBRL, 67.25);
        assert.equal(frozen.deliverySnapshot.configurationVersion, "v1");
        assert.equal(frozen.deliverySnapshot.distanceMeters, 2300);
        assert.equal(frozen.deliveryDistanceMeters, 2300);
        assert.equal(frozen.deliveryDistanceUnit, "m");
        assert.equal(frozen.deliveryDistanceSource, "route");
        assert.equal(frozen.deliveryAppliedBand.priceCents, 725);
        assert.deepEqual(f.docs.get("orders/o1").deliveryAppliedBand,
            frozen.deliveryAppliedBand);
        assert.equal(frozen.deliveryPricingVersion, "v1");
        assert.equal(f.docs.get("orders/o1").deliveryPricingVersion, "v1");
        assert.equal(f.docs.get(`deliveryQuotes/${quoteId}`).orderId, "o1");
        f.docs.set("deliveryConfiguration/current", {mode: "routeBands",
          activeVersion: "v2"});
        // Reducing the active radius must never recalculate confirmed orders.
        f.docs.set("deliveryPricingVersions/v2", {published: true, table: {
          schemaVersion: 2, minimumPolicy: "replace",
          origin: {latitude: -20, longitude: -50},
          maxDistanceMeters: 1000,
          bands: [{minExclusiveMeters: 0, maxInclusiveMeters: 1000,
            priceCents: 600, enabled: true, order: 0}],
        }});
        f.docs.get(`deliveryQuotes/${quoteId}`).feeCents = 50000;
        await f.invoke(flow);
        assert.equal(f.docs.get("orderFinancials/o1").deliveryFee, 7.25);
        assert.equal(
            f.docs.get("orderFinancials/o1").deliveryDistanceMeters, 2300);
        assert.equal(
            f.docs.get("orderFinancials/o1").deliveryPricingVersion, "v1");
      });
}

// KB-03: exercise the real PIX/manual/reservation handlers, not only predicates.
for (const flow of ["auto", "manual", "reserve"]) {
  for (const [instant, allowed] of [
    ["2026-10-24T11:59:00Z", false], ["2026-10-24T12:00:00Z", true],
    ["2026-10-24T16:00:00Z", true], ["2026-10-25T03:59:00Z", true],
    ["2026-10-25T04:00:00Z", false],
  ]) {
    test(`KB03 ${flow}: server instant ${instant}, allowed=${allowed}`, async () => {
      const f = fixture(flow === "reserve" ? {paymentMethod: "Dinheiro", pixRequested: false} : {});
      serverClock.now = () => Date.parse(instant);
      const original = clone(f.docs.get("products/p1"));
      await f.invoke(flow);
      assert.equal(f.docs.has("orderFinancials/o1"), allowed);
      assert.equal(f.requests.length, allowed && flow !== "reserve" ? 1 : 0);
      if (!allowed) {
        assert.deepEqual(f.docs.get("products/p1"), original);
        assert.equal(f.docs.get(`deliveryQuotes/${deliveryFixture().quoteId}`).orderId, undefined);
        const order = f.docs.get("orders/o1");
        assert.equal(flow === "manual" ? f.responses.at(-1).body.erro : order.financialValidationError, "STORE_CLOSED");
      }
    });
  }
  test(`KB03 ${flow}: forged client clock/timezone cannot open store`, async () => {
    const f = fixture({...(flow === "reserve" ? {paymentMethod: "Dinheiro", pixRequested: false} : {}),
      createdAt: "2026-10-24T16:00:00Z", timezone: "Pacific/Honolulu", storeOpen: true, hour: 12});
    serverClock.now = () => Date.parse("2026-10-25T04:00:00Z");
    await f.invoke(flow);
    assert.equal(f.requests.length, 0); assert.equal(f.docs.has("orderFinancials/o1"), false);
    assert.equal(f.docs.get("products/p1").reservedStock, 0);
  });
  test(`KB03 ${flow}: transaction retry after closing has no financial/stock/PIX effect`, async () => {
    const f = fixture(flow === "reserve" ? {paymentMethod: "Dinheiro", pixRequested: false} : {}, {}, {
      retry: () => {
        serverClock.now = () => Date.parse("2026-10-25T04:00:00Z");
      },
    });
    await f.invoke(flow);
    assert.equal(f.requests.length, 0); assert.equal(f.docs.has("orderFinancials/o1"), false);
    assert.equal(f.docs.get("products/p1").reservedStock, 0);
  });
  for (const invalid of ["missing", "invalid", "forged", "coordinates", "owner", "unverified", "reused",
    "projection", "alias", "topalias"]) {
    test(`KB03 ${flow}: ${invalid} destination cannot create effects`, async () => {
      const f = fixture(flow === "reserve" ? {paymentMethod: "Dinheiro", pixRequested: false} : {});
      const order = f.docs.get("orders/o1"); const quote = f.docs.get(`deliveryQuotes/${order.deliveryQuoteId}`);
      if (invalid === "missing") delete order.deliveryAddress.countryCode;
      if (invalid === "invalid") order.deliveryAddress.countryCode = "XX";
      if (invalid === "forged") order.deliveryAddress.countryCode = "PY";
      if (invalid === "coordinates") order.deliveryAddress.longitude = -54;
      if (invalid === "owner") quote.uid = "other";
      if (invalid === "unverified") delete quote.destinationVerification;
      if (invalid === "reused") quote.orderId = "another-order";
      if (invalid === "projection") order.deliveryLocation = {latitude: -23, longitude: -54};
      if (invalid === "alias") order.deliveryAddress.country = "PY";
      if (invalid === "topalias") order.country = "PY";
      const original = clone(f.docs.get("products/p1"));
      await f.invoke(flow);
      assert.equal(f.requests.length, 0); assert.equal(f.docs.has("orderFinancials/o1"), false);
      assert.deepEqual(f.docs.get("products/p1"), original);
      assert.equal(flow === "manual" ? f.responses.at(-1).body.erro : order.financialValidationError,
          "DESTINATION_COUNTRY_UNVERIFIED");
    });
  }
}

for (const flow of ["auto", "manual"]) {
  test(`KB03 ${flow}: closes between financial transaction and POST`, async () => {
    const f = fixture({}, {}, {afterCommit: () => {
      serverClock.now = () => Date.parse("2026-10-25T04:00:00Z");
    }});
    await f.invoke(flow);
    assert.equal(f.requests.length, 0);
    assert.equal(f.docs.has("orderFinancials/o1"), true, "created while open, never recalculated");
    assert.equal(flow === "manual" ? f.responses.at(-1).body.erro : f.docs.get("orders/o1").mercadoPagoLastErrorCode,
        "STORE_CLOSED");
  });
  test(`KB03 ${flow}: frozen financial alone cannot authorize new PIX after closing`, async () => {
    const f = fixture(); await f.invoke(flow);
    const financial = clone(f.docs.get("orderFinancials/o1"));
    delete f.docs.get("orders/o1").mercadoPagoOrderId;
    serverClock.now = () => Date.parse("2026-10-25T04:00:00Z");
    await f.invoke(flow);
    assert.equal(f.requests.length, 1); assert.deepEqual(f.docs.get("orderFinancials/o1"), financial);
  });
}

for (const country of ["BR", "PY"]) {
  for (const method of ["PIX", "Dinheiro", "Maquininha", "Maquininha - Débito à vista",
    "Maquininha - Crédito à vista", "Pagamento dividido"]) {
    test(`KB03 ${country} + ${method}: official country governs payment`, async () => {
      const pix = method === "PIX"; const split = method === "Pagamento dividido";
      const f = fixture({paymentMethod: method, pixRequested: pix, splitPayment: split,
        paymentParts: split ? [{method: "Dinheiro", currency: "BRL", amountCurrency: 40},
          {method: "Dinheiro", currency: "BRL", amountCurrency: 40}] : null});
      const order = f.docs.get("orders/o1"); const quote = f.docs.get(`deliveryQuotes/${order.deliveryQuoteId}`);
      order.deliveryAddress.countryCode = country; quote.destination.countryCode = country;
      quote.destinationVerification.countryCode = country;
      await f.invoke(pix ? "auto" : "reserve");
      const allowed = country === "BR" || !method.startsWith("Maquininha");
      assert.equal(f.docs.has("orderFinancials/o1"), allowed);
      if (!allowed) {
        assert.equal(f.docs.get("products/p1").reservedStock, 0);
        assert.equal(order.financialValidationError, "PAYMENT_METHOD_NOT_ALLOWED_FOR_COUNTRY");
      }
    });
  }
}

test("KB03: issued PIX still reconciles webhook and stock after store closes", async () => {
  const f = fixture(); await f.invoke("auto");
  const financial = clone(f.docs.get("orderFinancials/o1"));
  serverClock.now = () => Date.parse("2026-10-25T04:00:00Z");
  await f.invoke("webhook");
  assert.equal(f.docs.get("orders/o1").paymentStatus, "Pago");
  assert.equal(f.docs.get("products/p1").stock, 17);
  assert.deepEqual(f.docs.get("orderFinancials/o1"), financial);
});

for (const flow of ["auto", "manual", "reserve"]) {
  for (const mode of ["missing", "legacy"]) {
    test(`${flow}: ${mode} config blocks charge/reservation for old client`,
        async () => {
          const f = fixture(flow === "reserve" ? {
            paymentMethod: "Dinheiro", pixRequested: false,
          } : {});
          if (mode === "missing") {
            f.docs.delete("deliveryConfiguration/current");
          } else {
            f.docs.set("deliveryConfiguration/current", {mode: "legacy"});
          }
          await f.invoke(flow);
          assert.equal(f.docs.has("orderFinancials/o1"), false);
          assert.equal(f.requests.length, 0);
          assert.equal(f.docs.get("products/p1").reservedStock, 0);
        });
  }
  test(`${flow}: frozen financials survive missing config without migration`,
      async () => {
        const f = fixture(flow === "reserve" ? {
          paymentMethod: "Dinheiro", pixRequested: false,
        } : {});
        await f.invoke(flow);
        const financial = clone(f.docs.get("orderFinancials/o1"));
        f.docs.delete("deliveryConfiguration/current");
        await f.invoke(flow);
        assert.deepEqual(f.docs.get("orderFinancials/o1"), financial);
        assertFinancial(f.docs.get("orders/o1"));
      });
}

for (const flow of ["auto", "manual"]) {
  test(`${flow}: ignores client prices, totals and flags`, async () => {
    const f = fixture({mercadoPagoAmountBRL: 0.01});
    await f.invoke(flow);
    assertFinancial(f.docs.get("orders/o1"));
    assertFinancial(f.docs.get("orderFinancials/o1"));
    assert.equal(f.docs.get("orders/o1").itemsList[0].price, 20);
    assert.equal(f.docs.get("orders/o1").itemsList[0].unitPrice, 20);
    assert.equal(JSON.parse(f.requests[0].body).total_amount, "70.00");
    assert.equal(f.docs.get("products/p1").stock, 20);
  });

  test(`${flow}: retry freezes price and ignores modified order totals`,
      async () => {
        const f = fixture();
        await f.invoke(flow);
        const key = f.requests[0].headers["X-Idempotency-Key"];
        const order = f.docs.get("orders/o1");
        delete order.mercadoPagoOrderId;
        order.totalBRL = 0.01;
        order.mercadoPagoAmountBRL = 0.01;
        order.mercadoPagoIdempotencyKey = "forged-key";
        f.docs.get("products/p1").priceBRL = 100;
        await f.invoke(flow);
        assertFinancial(order);
        assert.equal(JSON.parse(f.requests[1].body).total_amount, "70.00");
        assert.equal(f.requests[1].headers["X-Idempotency-Key"], key);
      });

  test(`${flow}: changed quantities cannot reuse payment`, async () => {
    const f = fixture();
    await f.invoke(flow);
    const order = f.docs.get("orders/o1");
    delete order.mercadoPagoOrderId;
    order.itemsList[0].quantity = 4;
    await f.invoke(flow);
    assert.equal(f.requests.length, 1);
  });

  test(`${flow}: legacy matching amount reuses idempotency key`, async () => {
    const f = fixture({
      mercadoPagoIdempotencyKey: "legacy-key", mercadoPagoAmountBRL: 70.00,
    });
    await f.invoke(flow);
    assert.equal(f.requests[0].headers["X-Idempotency-Key"], "legacy-key");
    assertFinancial(f.docs.get("orders/o1"));
  });

  test(`${flow}: legacy mismatched amount is blocked without a charge`,
      async () => {
        const f = fixture({
          mercadoPagoIdempotencyKey: "legacy-key", mercadoPagoAmountBRL: 1,
        });
        await f.invoke(flow);
        assert.equal(f.requests.length, 0);
        assert.equal(f.docs.has("orderFinancials/o1"), false);
      });

  test(`${flow}: already issued legacy PIX is not repriced`, async () => {
    const f = fixture({mercadoPagoOrderId: "OLD", totalBRL: 33});
    await f.invoke(flow);
    assert.equal(f.requests.length, 0);
    assert.equal(f.docs.get("orders/o1").totalBRL, 33);
  });
}

for (const method of [
  "Dinheiro", "Maquininha", "Maquininha - Débito à vista",
  "Maquininha - Crédito à vista",
]) {
  test(`${method}: reserves with official totals and preserves method`,
      async () => {
        const f = fixture({
          paymentMethod: method, pixRequested: false, status: "Novo",
          cashCurrency: "BRL", cashTendered: 100,
        });
        await f.invoke("reserve");
        assertFinancial(f.docs.get("orders/o1"));
        assert.equal(f.docs.get("orders/o1").paymentMethod, method);
        assert.equal(f.docs.get("products/p1").reservedStock, 3);
        await f.invoke("reserve");
        assert.equal(f.docs.get("products/p1").reservedStock, 3);
      });
}

test("cash: rejects insufficient tender against official total", async () => {
  const f = fixture({
    paymentMethod: "Dinheiro", pixRequested: false,
    cashTendered: 1, cashTenderedBRL: 9999,
  });
  await f.invoke("reserve");
  assert.equal(f.docs.get("orders/o1").financialValidationError,
      "PAGAMENTO_INSUFICIENTE");
  assert.equal(f.docs.get("products/p1").reservedStock, 0);
});

for (const [currency, amount] of [["BRL", 70.00], ["USD", 14.00],
  ["PYG", 105000]]) {
  test(`cash: ${currency} converts cleanly with binational policy`, async () => {
    const f = fixture({
      paymentMethod: "Dinheiro", pixRequested: false,
      cashCurrency: currency, cashTendered: amount,
    });
    await f.invoke("reserve");
    assertFinancial(f.docs.get("orders/o1"));
    assert.equal(f.docs.get("products/p1").reservedStock, 3);
  });
}

const split = (amount) => ({
  paymentMethod: "Pagamento dividido", pixRequested: false,
  splitPayment: true, splitPaidBRL: 99999, splitRemainingBRL: 0,
  paymentParts: [
    {method: "Dinheiro", currency: "PYG", amountCurrency: 75000, amountBRL: 1},
    {method: "Dinheiro", currency: "USD", amountCurrency: amount, amountBRL: 1},
  ],
});

test("split: accepts valid cash parts covering the total",
    async () => {
      const f = fixture(split(4.00));
      await f.invoke("reserve");
      assertFinancial(f.docs.get("orders/o1"));
      assert.equal(f.docs.get("products/p1").reservedStock, 3);
    });

test("split: rejects insufficient sum despite forged paid totals", async () => {
  const f = fixture(split(1));
  await f.invoke("reserve");
  assert.equal(f.docs.get("orders/o1").financialValidationError,
      "PAGAMENTO_INSUFICIENTE");
  assert.equal(f.docs.get("products/p1").reservedStock, 0);
});

test("launch: no fee on fractional item price", async () => {
  const f = fixture({itemsList: [{id: "p1", quantity: 1}], totalBRL: 10.50}, {priceBRL: 0.50});
  await f.invoke("auto");
  const data = f.docs.get("orders/o1");
  assert.equal(data.customerFee, 0);
  assert.equal(data.merchantFee, 0);
  assert.equal(data.merchantNet, 0.50);
  assert.equal(data.totalBRL, 10.50);
});

test("compatibility: official price fallback and duplicate items", async () => {
  const f = fixture({itemsList: [
    {id: "p1", quantity: 1, price: 999},
    {id: " p1 ", quantity: 2, price: 0.01},
  ]}, {priceBRL: null, price: 20});
  await f.invoke("auto");
  assertFinancial(f.docs.get("orders/o1"));
  assert.equal(f.docs.get("orderFinancials/o1").items.length, 1);
});

for (const product of [{priceBRL: -1}, {priceBRL: "20"},
  {priceBRL: 1.001}, {isActive: false}]) {
  test(`invalid official product: ${JSON.stringify(product)}`, async () => {
    const f = fixture({}, product);
    await f.invoke("auto");
    assert.equal(f.requests.length, 0);
    assert.equal(f.docs.get("orders/o1").financialValidationStatus, "rejected");
  });
}

test("missing product cannot produce a charge", async () => {
  const f = fixture();
  f.docs.delete("products/p1");
  await f.invoke("auto");
  assert.equal(f.requests.length, 0);
});

test("transaction retry requires reconfirmation after official price changes", async () => {
  const f = fixture({}, {}, {retry: (docs) => {
    docs.get("products/p1").priceBRL = 30;
  }});
  await f.invoke("auto");
  assert.equal(f.requests.length, 0);
  assert.equal(f.docs.get("orders/o1").financialValidationError, "FINANCIAL_POLICY_RECONFIRMATION_REQUIRED");
});

test("webhook uses official amount even after client mirror is modified",
    async () => {
      const f = fixture();
      await f.invoke("auto");
      const order = f.docs.get("orders/o1");
      order.totalBRL = 1;
      order.mercadoPagoAmountBRL = 1;
      order.merchantNet = 999;
      await f.invoke("webhook");
      assert.equal(order.paymentStatus, "Pago");
      assertFinancial(order);
      assert.equal(f.docs.get("products/p1").stock, 17);
      await f.invoke("webhook");
      assert.equal(f.docs.get("products/p1").stock, 17);
    });

test("webhook rejects underpayment matching the forged client total",
    async () => {
      const f = fixture({}, {}, {mpAmount: "1.00"});
      await f.invoke("auto");
      const order = f.docs.get("orders/o1");
      order.totalBRL = 1;
      order.mercadoPagoAmountBRL = 1;
      await f.invoke("webhook");
      assert.notEqual(order.paymentStatus, "Pago");
      assert.equal(f.docs.get("products/p1").stock, 20);
    });

test("legacy webhook preserves an already issued amount", async () => {
  const f = fixture({
    mercadoPagoOrderId: "ORD1", mercadoPagoAmountBRL: 33, totalBRL: 33,
  }, {}, {mpAmount: "33.00"});
  await f.invoke("webhook");
  assert.equal(f.docs.get("orders/o1").paymentStatus, "Pago");
  assert.equal(f.docs.get("orders/o1").totalBRL, 33);
});

test("delivery completion restores frozen financial fields without repricing",
    async () => {
      const f = fixture({paymentMethod: "Dinheiro", pixRequested: false});
      await f.invoke("reserve");
      const order = f.docs.get("orders/o1");
      order.status = "Concluído";
      order.deliveryConfirmedAt = "TEST_SERVER_PROOF";
      order.deliveryCollectionConfirmedAt = "TEST_SERVER_PROOF";
      order.totalBRL = 1;
      f.docs.get("products/p1").priceBRL = 100;
      await f.invoke("resolve");
      assertFinancial(order);
      assert.equal(order.stockReservationStatus, "finalized");
      assert.equal(f.docs.get("products/p1").stock, 17);
      await f.invoke("resolve");
      assert.equal(f.docs.get("products/p1").stock, 17);
    });

test("legacy reserved completion without delivery/collection evidence fails closed",
    async () => {
      const f = fixture({
        paymentMethod: "Dinheiro", pixRequested: false,
        stockReservationStatus: "reserved", status: "Concluído", totalBRL: 33,
      }, {reservedStock: 3});
      await f.invoke("resolve");
      assert.equal(f.docs.get("orders/o1").stockReservationStatus, "reserved");
      assert.equal(f.docs.get("products/p1").stock, 20);
      assert.notEqual(f.docs.get("orders/o1").paymentStatus, "Pago");
      assert.equal(f.docs.get("orders/o1").totalBRL, 33);
    });

test("multiple official products contribute to the same subtotal", async () => {
  const f = fixture({totalBRL: 69.99, itemsList: [
    {id: "p1", quantity: 2, price: 0},
    {id: "p2", quantity: 1, price: 999},
  ]});
  f.docs.set("products/p2", {
    category: "Cervejas", priceBRL: 19.99, stock: 10, reservedStock: 0,
    salesCount: 0,
  });
  await f.invoke("auto");
  const data = f.docs.get("orders/o1");
  assert.equal(data.itemsTotal, 59.99);
  assert.equal(data.customerFee, 0);
  assert.equal(data.merchantFee, 0);
  assert.equal(data.totalBRL, 69.99);
});

for (const itemsList of [[], [{id: "p1", quantity: -1}],
  [{id: "p1", quantity: 1.5}], [{id: "p1", quantity: 0}]]) {
  test(`invalid quantities: ${JSON.stringify(itemsList)}`, async () => {
    const f = fixture({itemsList});
    await f.invoke("auto");
    assert.equal(f.requests.length, 0);
    assert.equal(f.docs.has("orderFinancials/o1"), false);
  });
}

test("legacy PIX without frozen amount does not trust totalBRL", async () => {
  const f = fixture({mercadoPagoOrderId: "ORD1", totalBRL: 70.00});
  await f.invoke("webhook");
  assert.notEqual(f.docs.get("orders/o1").paymentStatus, "Pago");
  assert.equal(f.docs.get("products/p1").stock, 20);
});

test("split rejects overflow in declared converted amounts", async () => {
  const f = fixture(split(1e308));
  await f.invoke("reserve");
  assert.equal(f.docs.get("orders/o1").financialValidationError,
      "VALOR_PAGAMENTO_INVALIDO");
  assert.equal(f.docs.get("products/p1").reservedStock, 0);
});

test("financial totals exceeding safe cent arithmetic cannot be charged",
    async () => {
      const f = fixture({
        itemsList: [{id: "p1", quantity: Number.MAX_SAFE_INTEGER}],
      });
      await f.invoke("auto");
      assert.equal(f.requests.length, 0);
    });

for (const flow of ["auto", "reserve"]) {
  for (const product of [
    {name: "POD"}, {name: "Vape"}, {name: "CIGARRO"}, {name: "CIGARROS"},
    {name: "CIGARRILHO"}, {name: "TABACO"}, {category: "Tabacaria"},
    {name: "MARLBORO BLUE ICE"}, {name: "IGNITE V80"},
    {commercialBlocked: true},
  ]) {
    test(flow+": restricted official product cannot be purchased "+
        JSON.stringify(product), async () => {
      const f=fixture(flow==="reserve"?
        {paymentMethod: "Dinheiro", pixRequested: false}:{},
      {...product, isActive: true});
      const original=clone(f.docs.get("products/p1"));
      await f.invoke(flow);
      assert.equal(f.requests.length, 0);
      assert.equal(f.docs.get("orders/o1").financialValidationStatus,
          "rejected");
      assert.deepEqual(f.docs.get("products/p1"), original);
      assert.equal(f.docs.has("orderFinancials/o1"), false);
    });
  }
}

for (const flow of ["auto", "manual"]) {
  test("KB04 " + flow + ": cancelled order cannot create PIX", async () => {
    const f = fixture(); f.docs.get("orders/o1").status = "Cancelado";
    await f.invoke(flow);
    assert.equal(f.requests.length, 0);
    assert.equal(f.docs.has("orderFinancials/o1"), false);
    assert.equal(f.docs.get("orders/o1").status, "Cancelado");
  });
  test("KB04 " + flow + ": cancellation before POST prevents outgoing request", async () => {
    const f = fixture({}, {}, {afterCommit: () => {
      f.docs.get("orders/o1").status = "Cancelado";
    }});
    await f.invoke(flow); assert.equal(f.requests.length, 0);
    assert.equal(f.docs.get("orders/o1").status, "Cancelado");
  });
  test("KB04 " + flow + ": cancellation during POST preserves state and records uncertainty", async () => {
    const f = fixture({}, {}, {onPost: (docs) => {
      docs.get("orders/o1").status = "Cancelado";
    }});
    await f.invoke(flow); assert.equal(f.requests.length, 1);
    assert.equal(f.docs.get("orders/o1").status, "Cancelado");
    assert.equal(f.docs.get("orderCompensations/o1").refundStatus, "verification_required");
    assert.equal(f.docs.get("products/p1").stock, 20);
  });
}
test("KB04 official paid webhook after cancellation records payment without any stock debit", async () => {
  const f = fixture(); await f.invoke("auto");
  const order = f.docs.get("orders/o1"); order.status = "Cancelado";
  const financial = clone(f.docs.get("orderFinancials/o1"));
  await f.invoke("webhook"); await f.invoke("webhook");
  assert.equal(order.status, "Cancelado"); assert.equal(order.paymentStatus, "Pago");
  assert.equal(f.docs.get("products/p1").stock, 20);
  assert.equal(f.docs.get("orderCompensations/o1").refundStatus, "required");
  assert.deepEqual(f.docs.get("orderFinancials/o1"), financial);
});
