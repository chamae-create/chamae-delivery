"use strict";

const {describe, it} = require("node:test");
const assert = require("node:assert/strict");
const {Timestamp} = require("firebase-admin/firestore");
const {moveOrder} = require("../order-operations");
const {
  propose,
  listOffers,
  decide,
  ensureOpenOfferForOrder,
} = require("../courier-remuneration");

function createFakeFirestore(initialDocs = {}) {
  const store = new Map();
  for (const [path, val] of Object.entries(initialDocs)) {
    store.set(path, structuredClone(val));
  }
  const resolveVal = (v) => {
    if (v && typeof v === "object" && typeof v._methodName === "string") {
      if (v._methodName === "FieldValue.serverTimestamp") {
        return Timestamp.now();
      }
      if (v._methodName === "FieldValue.delete") {
        return "__DELETE__";
      }
    }
    return v;
  };
  const applyPatch = (base, patch) => {
    const next = {...(base || {})};
    for (const [k, raw] of Object.entries(patch)) {
      const v = resolveVal(raw);
      if (v === "__DELETE__") delete next[k];
      else next[k] = v;
    }
    return next;
  };
  const makeDocRef = (docPath) => ({
    id: docPath.split("/").pop(),
    path: docPath,
    collection(sub) {
      return makeCollection(`${docPath}/${sub}`);
    },
    async get() {
      const exists = store.has(docPath);
      return {
        id: docPath.split("/").pop(),
        exists,
        ref: makeDocRef(docPath),
        data: () => (exists ? structuredClone(store.get(docPath)) : undefined),
      };
    },
    async set(data, opts) {
      if (opts && opts.merge && store.has(docPath)) {
        store.set(docPath, applyPatch(store.get(docPath), data));
      } else {
        store.set(docPath, applyPatch({}, data));
      }
    },
    async update(patch) {
      if (!store.has(docPath)) throw new Error(`NOT_FOUND: ${docPath}`);
      store.set(docPath, applyPatch(store.get(docPath), patch));
    },
  });
  const makeQuery = (colPath, filters = []) => ({
    where(field, op, val) {
      return makeQuery(colPath, [...filters, {field, op, val}]);
    },
    orderBy() {
      return this;
    },
    limit(n) {
      return makeQuery(colPath, filters, n);
    },
    async get() {
      const docs = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(`${colPath}/`)) continue;
        const rem = k.slice(colPath.length + 1);
        if (rem.includes("/")) continue;
        const ok = filters.every(({field, op, val}) => {
          if (op === "==") return v[field] === val;
          if (op === ">") return v[field] > val;
          if (op === "in") return Array.isArray(val) && val.includes(v[field]);
          return true;
        });
        if (ok) {
          docs.push({
            id: rem,
            exists: true,
            ref: makeDocRef(k),
            data: () => structuredClone(v),
          });
        }
      }
      return {size: docs.length, empty: docs.length === 0, docs};
    },
  });
  let autoSeq = 1;
  const makeCollection = (colPath) => ({
    doc(docId = `auto_${autoSeq++}`) {
      return makeDocRef(`${colPath}/${docId}`);
    },
    where(field, op, val) {
      return makeQuery(colPath, [{field, op, val}]);
    },
    orderBy() {
      return makeQuery(colPath, []);
    },
  });

  return {
    _store: store,
    doc(p) {
      return makeDocRef(p);
    },
    collection(c) {
      return makeCollection(c);
    },
    async runTransaction(fn) {
      // Snapshot copy for atomic rollback if transaction throws
      const backup = new Map(store);
      const tx = {
        get: (refOrQuery) => refOrQuery.get(),
        create: (ref, data) => {
          if (store.has(ref.path)) throw new Error(`ALREADY_EXISTS: ${ref.path}`);
          store.set(ref.path, applyPatch({}, data));
        },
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
      try {
        return await fn(tx);
      } catch (err) {
        store.clear();
        for (const [k, v] of backup.entries()) store.set(k, v);
        throw err;
      }
    },
  };
}

function seedBase() {
  const quoteId = "a".repeat(64);
  const {policyFingerprint} = require("../courier-policy");
  const policyDoc = {
    published: true,
    draft: false,
    revision: "2026-12-07-v1",
    termsVersion: "v1.0",
    privacyVersion: "v1.0",
    termsText: "Termos oficiais do entregador parceiro Chamaê.",
    privacyText: "Política de privacidade oficial do entregador parceiro Chamaê.",
    termsUrl: "https://chamae-delivery.web.app/termos.html",
    privacyUrl: "https://chamae-delivery.web.app/privacidade-entregador.html",
  };
  const policyHash = policyFingerprint(policyDoc);
  policyDoc.contentHash = policyHash;
  return {
    "operationalCounters/V8": {lastSequence: 10},
    "courierPolicies/current": policyDoc,
    // PITSTOP V8: approved, active, NO courierMotofreteReviews doc, currently OFF
    "couriers/Oc1H8dmhBOOAatyjZy2DA7HecD23": {
      name: "PITSTOP V8",
      role: "courier",
      approvalStatus: "approved",
      administrativeState: "active",
      enabled: true,
      online: false,
      profilePhoto: "",
    },
    "courierPolicyAcceptances/Oc1H8dmhBOOAatyjZy2DA7HecD23": {
      acceptedAt: Timestamp.now(),
      acceptTerms: true,
      acknowledgePrivacy: true,
      policyRevision: "2026-12-07-v1",
      termsVersion: "v1.0",
      privacyVersion: "v1.0",
      policyHash,
    },
    // Entregador Teste Chamae: approved, active, NO courierMotofreteReviews doc, currently OFF
    "couriers/g8ZmMdKeYgUWO4eFNnXoNijvBya2": {
      name: "Entregador Teste Chamae",
      role: "courier",
      approvalStatus: "approved",
      administrativeState: "active",
      enabled: true,
      online: false,
      profilePhoto: "",
    },
    "courierPolicyAcceptances/g8ZmMdKeYgUWO4eFNnXoNijvBya2": {
      acceptedAt: Timestamp.now(),
      acceptTerms: true,
      acknowledgePrivacy: true,
      policyRevision: "2026-12-07-v1",
      termsVersion: "v1.0",
      privacyVersion: "v1.0",
      policyHash,
    },
    [`deliveryQuotes/${quoteId}`]: {
      uid: "cust1",
      orderId: "AhlVHjzMGgd4YO1c6JnX",
      provider: "google-routes",
      distanceMeters: 1450,
      destination: {latitude: -22.5361, longitude: -55.7256},
    },
    "orders/AhlVHjzMGgd4YO1c6JnX": {
      id: "#CH-AHLVHJZM",
      customerUid: "cust1",
      customerName: "Cliente Real",
      address: "Av. Brasil, 100",
      deliveryAddress: {latitude: -22.5361, longitude: -55.7256, addressText: "Av. Brasil, 100"},
      status: "Novo",
      paymentMethod: "PIX",
      pixRequested: true,
      paymentStatus: "Pago",
      financialValidationStatus: "validated",
      stockProcessingStatus: "processed",
      deliveryQuoteId: quoteId,
      itemsTotal: 37,
      deliveryFee: 7,
      customerFee: 0,
      merchantFee: 0,
      merchantNet: 37,
      platformFee: 0,
      totalBRL: 44,
    },
    "orderFinancials/AhlVHjzMGgd4YO1c6JnX": {
      items: [{id: "p1", quantity: 1, price: 37}],
      itemsTotal: 37,
      deliveryFee: 7,
      customerFee: 0,
      merchantFee: 0,
      merchantNet: 37,
      platformFee: 0,
      totalBRL: 44,
    },
  };
}

const adminRequest = (data) => ({
  auth: {
    uid: "admin_v8",
    token: {roles: ["operations_admin"], firebase: {sign_in_provider: "password"}},
  },
  data,
});

const courierRequest = (uid, data = {}) => ({
  auth: {
    uid,
    token: {email_verified: true, firebase: {sign_in_provider: "password"}},
  },
  data,
});

describe("Automatic delivery offer dispatch & COURIER_NOT_ELIGIBLE fix", () => {
  it("automatically publishes open pool offer when store accepts order (Novo -> Em Separação), even with all couriers OFF, and is idempotent", async () => {
    const db = createFakeFirestore(seedBase());

    // Store accepts order Novo -> Em Separação while BOTH couriers are OFF
    const res1 = await moveOrder(
        db,
        adminRequest({orderId: "AhlVHjzMGgd4YO1c6JnX", requestId: "req_sep_0000000001"}),
        "separate",
        async () => {},
        () => {},
    );
    assert.equal(res1.status, "Em Separação");

    const updatedOrder = db._store.get("orders/AhlVHjzMGgd4YO1c6JnX");
    assert.equal(updatedOrder.status, "Em Separação");
    assert.equal(updatedOrder.courierDispatchState, "offer_open");
    assert.equal(updatedOrder.openOfferId, "pool_AhlVHjzMGgd4YO1c6JnX");
    assert.equal(updatedOrder.openOfferAmountMinor, 700);
    assert.equal(updatedOrder.displayOrderId, "V8-0011");

    const poolOffer = db._store.get("courierOffers/pool_AhlVHjzMGgd4YO1c6JnX");
    assert.ok(poolOffer);
    assert.equal(poolOffer.pool, true);
    assert.equal(poolOffer.status, "open");
    assert.equal(poolOffer.terms.amountMinor, 700);
    assert.equal(poolOffer.distanceMeters, 1450);

    // Idempotency: re-running ensureOpenOfferForOrder does not duplicate or bump revision
    const res2 = await ensureOpenOfferForOrder(db, "AhlVHjzMGgd4YO1c6JnX");
    assert.equal(res2.published, true);
    assert.equal(res2.reused, true);
    assert.equal(db._store.get("courierOffers/pool_AhlVHjzMGgd4YO1c6JnX").revision, 1);
  });

  it("allows manual fallback offer to PITSTOP V8 even when OFF and without courierMotofreteReviews (fixing COURIER_NOT_ELIGIBLE)", async () => {
    const db = createFakeFirestore(seedBase());
    const offer = await propose(
        db,
        adminRequest({
          requestId: "req_manual_offer_0001",
          orderId: "AhlVHjzMGgd4YO1c6JnX",
          courierUid: "Oc1H8dmhBOOAatyjZy2DA7HecD23",
          mode: "perDelivery",
          offerValiditySeconds: 900,
        }),
    );
    assert.equal(offer.courierUid, "Oc1H8dmhBOOAatyjZy2DA7HecD23");
    assert.equal(offer.terms.amountMinor, 700);
    assert.equal(offer.displayOrderId, "V8-0011");
  });

  it("immediately serves open offer on Off -> On and enforces transactional single-winner acceptance across two couriers", async () => {
    const db = createFakeFirestore(seedBase());
    await moveOrder(
        db,
        adminRequest({orderId: "AhlVHjzMGgd4YO1c6JnX", requestId: "req_sep_0000000002"}),
        "separate",
        async () => {},
        () => {},
    );

    const pitstopUid = "Oc1H8dmhBOOAatyjZy2DA7HecD23";
    const testeUid = "g8ZmMdKeYgUWO4eFNnXoNijvBya2";

    // Both couriers switch Off -> On and see the open offer immediately
    const list1 = await listOffers(db, courierRequest(pitstopUid));
    const list2 = await listOffers(db, courierRequest(testeUid));
    assert.equal(list1.offers.length, 1);
    assert.equal(list2.offers.length, 1);
    assert.equal(list1.offers[0].id, "pool_AhlVHjzMGgd4YO1c6JnX");

    // Courier 1 (PITSTOP V8) accepts first
    const win = await decide(
        db,
        courierRequest(pitstopUid, {
          requestId: "req_accept_pitstop_01",
          offerId: list1.offers[0].id,
          offerRevision: list1.offers[0].revision,
          termsDigest: list1.offers[0].terms.digest,
          decision: "accept",
        }),
    );
    assert.equal(win.status, "accepted");

    // Courier 2 (Entregador Teste Chamae) tries to accept the same offer -> cleanly rejected!
    await assert.rejects(
        () => decide(
            db,
            courierRequest(testeUid, {
              requestId: "req_accept_teste_0001",
              offerId: list2.offers[0].id,
              offerRevision: list2.offers[0].revision,
              termsDigest: list2.offers[0].terms.digest,
              decision: "accept",
            }),
        ),
        (err) => err.code === "already-exists" && err.details?.reason === "OFFER_ALREADY_TAKEN",
    );

    const finalOrder = db._store.get("orders/AhlVHjzMGgd4YO1c6JnX");
    assert.equal(finalOrder.courierUid, pitstopUid);
    assert.equal(finalOrder.courierName, "PITSTOP V8");
    assert.equal(finalOrder.courierDispatchState, "assigned");
    assert.equal(db._store.get(`couriers/${pitstopUid}`).online, true);
  });

  it("auto-generates Ed25519 pickupQrPayload and records attendantName when Kanban attendant accepts order", async () => {
    const {generateKeyPairSync, randomUUID} = require("node:crypto");
    const {signTicket, parseTicket} = require("../courier-pickup");
    const {privateKey} = generateKeyPairSync("ed25519");
    const db = createFakeFirestore(seedBase());

    await moveOrder(
        db,
        {
          auth: {
            uid: "attendant_1",
            token: {
              roles: ["attendant"],
              role: "attendant",
              attendantName: "Ana Paula",
              firebase: {sign_in_provider: "password"},
            },
          },
          data: {orderId: "AhlVHjzMGgd4YO1c6JnX", requestId: "req_att_0000000001"},
        },
        "separate",
        async () => {},
        () => {},
        {
          signOpenPoolTicket: async (orderId) => signTicket({
            version: 2,
            algorithm: "Ed25519",
            keyId: "pickup-v2",
            orderId,
            assignmentId: `pool_${orderId}`,
            courierUid: "OPEN_POOL",
            packageVersion: 1,
            expiresAtMs: Date.now() + 3600000,
            nonce: randomUUID(),
          }, privateKey),
        },
    );

    const updated = db._store.get("orders/AhlVHjzMGgd4YO1c6JnX");
    assert.equal(updated.separatedByName, "Ana Paula");
    assert.ok(updated.pickupQrPayload);
    const parsed = parseTicket(updated.pickupQrPayload);
    assert.equal(parsed.orderId, "AhlVHjzMGgd4YO1c6JnX");
    assert.equal(parsed.courierUid, "OPEN_POOL");
  });

  it("permits merchant/attendant to initiate first chat message, enforces read-only after Concluído, and triggers push notifications", async () => {
    const {chatOperation} = require("../order-chat");
    const {
      notifyChatMessage,
      notifyCouriersOrderAccepted,
    } = require("../customer-push-notifications");
    const {slugify} = require("../attendant-accounts");
    assert.equal(slugify("João da Silva"), "joao-da-silva");

    const seeded = seedBase();
    seeded["users/cust1"] = {fcmToken: "cust_token_12345678901234567890"};
    seeded["couriers/Oc1H8dmhBOOAatyjZy2DA7HecD23"].online = true;
    seeded["couriers/Oc1H8dmhBOOAatyjZy2DA7HecD23"].fcmToken = "courier_on_token_12345678901234567890";
    seeded["couriers/g8ZmMdKeYgUWO4eFNnXoNijvBya2"].online = false;
    seeded["couriers/g8ZmMdKeYgUWO4eFNnXoNijvBya2"].fcmToken = "courier_off_token_12345678901234567890";
    const db = createFakeFirestore(seeded);

    // Attendant initiates chat first
    const msgRes = await chatOperation(db, {
      auth: {
        uid: "attendant_1",
        token: {
          roles: ["attendant"],
          attendantName: "Ana Paula",
          firebase: {sign_in_provider: "password"},
        },
      },
      data: {
        orderId: "AhlVHjzMGgd4YO1c6JnX",
        text: "Olá! Já estamos separando seu pedido.",
        requestId: "chat_req_0000000001",
      },
    }, true);
    assert.equal(msgRes.replayed, false);
    const mirror = db._store.get(`orders/AhlVHjzMGgd4YO1c6JnX/messages/${msgRes.messageId}`);
    assert.equal(mirror.senderType, "merchant");
    assert.equal(mirror.senderName, "Ana Paula");

    // Push to customer on store chat message
    const sentPayloads = [];
    const fakeMessaging = {
      async sendEachForMulticast(p) {
        sentPayloads.push(p);
        return {successCount: p.tokens.length, failureCount: 0, responses: []};
      },
    };
    const chatPush = await notifyChatMessage(db, {
      params: {orderId: "AhlVHjzMGgd4YO1c6JnX"},
      data: {data: () => ({senderType: "merchant", text: "Olá! Já estamos separando seu pedido."})},
    }, fakeMessaging);
    assert.equal(chatPush.sent, 1);

    // Push to ON couriers only (OFF courier excluded) when order moves Novo -> Em Separação
    const courierPush = await notifyCouriersOrderAccepted(db, {
      params: {orderId: "AhlVHjzMGgd4YO1c6JnX"},
      data: {
        before: {exists: true, data: () => ({status: "Novo"})},
        after: {exists: true, data: () => ({status: "Em Separação", courierDispatchState: "offer_open"})},
      },
    }, fakeMessaging);
    assert.equal(courierPush.sent, 1);
    assert.deepEqual(sentPayloads[1].tokens, ["courier_on_token_12345678901234567890"]);

    // Read-only after Concluído
    await db.doc("orders/AhlVHjzMGgd4YO1c6JnX").update({status: "Concluído"});
    await assert.rejects(
        () => chatOperation(db, {
          auth: {
            uid: "cust1",
            token: {firebase: {sign_in_provider: "google.com"}},
          },
          data: {
            orderId: "AhlVHjzMGgd4YO1c6JnX",
            text: "Tentativa após concluído",
            requestId: "chat_req_0000000002",
          },
        }, true),
        (err) => err.code === "failed-precondition",
    );
  });

  it("reproduces and fixes production #CH-AHLVHJZM open-pool acceptance when operationalOrderIds was absent and sanitizes deliveryArea", async () => {
    const seeded = seedBase();
    // Exact production state of #CH-AHLVHJZM: order had displayOrderId "V8-0001" without operationalOrderIds doc
    seeded["orders/AhlVHjzMGgd4YO1c6JnX"] = {
      ...seeded["orders/AhlVHjzMGgd4YO1c6JnX"],
      displayOrderId: "V8-0001",
      status: "Em Separação",
      customerPhone: "+5567999991234",
      deliveryDistanceMeters: 373,
      routingProvider: "google-routes",
      address: "Avenida Presidente Vargas, 92 - Centro",
      deliveryAddress: {
        latitude: -22.5361,
        longitude: -55.7256,
        street: "Avenida Presidente Vargas",
        number: "92",
        neighborhood: "Centro",
        district: "Centro",
        city: "Ponta Porã",
        countryCode: "BR",
        addressText: "Avenida Presidente Vargas, 92 - Centro",
      },
    };
    seeded[`deliveryQuotes/${"a".repeat(64)}`].distanceMeters = 373;
    const db = createFakeFirestore(seeded);

    const pub = await ensureOpenOfferForOrder(db, "AhlVHjzMGgd4YO1c6JnX");
    assert.equal(pub.published, true);
    assert.equal(pub.displayOrderId, "V8-0001");

    // Simulate missing operationalOrderIds doc even after offer already existed (exact production state)
    db._store.delete("operationalOrderIds/AhlVHjzMGgd4YO1c6JnX");

    const pitstopUid = "Oc1H8dmhBOOAatyjZy2DA7HecD23";
    const testeUid = "g8ZmMdKeYgUWO4eFNnXoNijvBya2";
    const listed = await listOffers(db, courierRequest(pitstopUid));
    assert.equal(listed.offers.length, 1);
    assert.equal(listed.offers[0].friendlyOrderId, "#CH-AHLVHJZM");
    assert.equal(listed.offers[0].pickupLabel, "Pit Stop V8");
    assert.equal(listed.offers[0].deliveryArea, "Centro · Ponta Porã");
    assert.equal(JSON.stringify(listed.offers[0]).includes("999991234"), false);

    // Accept using raw Firestore pool digest (as watched via watchOpenOffers snapshots)
    const rawPoolOffer = db._store.get("courierOffers/pool_AhlVHjzMGgd4YO1c6JnX");
    const res = await decide(
        db,
        courierRequest(pitstopUid, {
          requestId: "req_prod_ahlvhjzm_0001",
          offerId: "pool_AhlVHjzMGgd4YO1c6JnX",
          offerRevision: rawPoolOffer.revision,
          termsDigest: rawPoolOffer.terms.digest,
          decision: "accept",
        }),
    );
    assert.equal(res.status, "accepted");
    assert.equal(res.displayOrderId, "V8-0001");
    assert.ok(db._store.get("operationalOrderIds/AhlVHjzMGgd4YO1c6JnX"));

    const acceptedOffer = db._store.get("courierOffers/pool_AhlVHjzMGgd4YO1c6JnX");
    assert.equal(acceptedOffer.status, "accepted");
    assert.equal(acceptedOffer.courierUid, pitstopUid);
    assert.ok(acceptedOffer.acceptedAt);

    const assignedOrder = db._store.get("orders/AhlVHjzMGgd4YO1c6JnX");
    assert.equal(assignedOrder.courierUid, pitstopUid);
    assert.equal(assignedOrder.courierName, "PITSTOP V8");
    assert.ok(assignedOrder.assignedAt);

    // Second courier gets human-readable Portuguese error message
    await assert.rejects(
        () => decide(
            db,
            courierRequest(testeUid, {
              requestId: "req_prod_ahlvhjzm_0002",
              offerId: "pool_AhlVHjzMGgd4YO1c6JnX",
              offerRevision: rawPoolOffer.revision,
              termsDigest: rawPoolOffer.terms.digest,
              decision: "accept",
            }),
        ),
        (err) => err.code === "already-exists" &&
          err.details?.reason === "OFFER_ALREADY_TAKEN" &&
          err.message.includes("já foi aceita por outro entregador"),
    );
  });
});
