const {recalculateCashDelivery} = require("./cash-delivery-requote");
const {isCashOrder, findCashQuote} = require("./cash-order-compat");
/* Route pricing: atomic explicit publication and server-only routing. */
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {defineString} = require("firebase-functions/params");
const {GoogleRoutesProvider} = require("./google-routes-provider");
const {createRuntimeMapsAuth} = require("./maps-runtime-auth");
const {admitDeliveryQuote, assertQuoteCaller} = require("./delivery-quote-limit");
const runtimeMapsAuth = createRuntimeMapsAuth();
const quoteTestUids = defineString("CHAMAE_DELIVERY_QUOTE_UIDS", {default: ""});
const pricingRouteMode = defineString("CHAMAE_DELIVERY_ROUTE_MODE", {default: ""});
const {GoogleDestinationCountry} = require("./destination-country");
const {verifiedQuoteCountry} = require("./order-acceptance");
const {FieldValue} = require("firebase-admin/firestore");
const {verifiedCustomerToken} = require("./customer-identity");
const {assertCustomerAccountActive} = require("./customer-account-state");
const {validateTable, canonicalTable, bandForDistance, buildQuote, validateQuote, RoutingProvider,
  fingerprint, point, DeliveryError} = require("./delivery-pricing");
const options = {region: "southamerica-east1", enforceAppCheck: false};
const denied = () => {
  throw new HttpsError("permission-denied", "Acesso restrito.");
};

function customer(request, verified = false) {
  const auth = request.auth;
  if (!auth || !auth.uid) denied();
  const roles = auth.token.roles || [];
  if (roles.length || (verified && !verifiedCustomerToken(auth.token))) denied();
  return auth.uid;
}
function administrator(request) {
  if (!request.auth || request.auth.token.firebase?.sign_in_provider === "anonymous" ||
      !Array.isArray(request.auth.token.roles) ||
      !request.auth.token.roles.includes("superadmin")) denied();
  return request.auth.uid;
}
function requestKey(request, uid) {
  if (!/^[A-Za-z0-9_-]{16,100}$/.test(request.data?.requestId || "")) {
    throw new HttpsError("invalid-argument", "Tentativa inválida.");
  }
  return fingerprint([uid, request.data.requestId]);
}
function safeError(error) {
  if (error instanceof HttpsError) throw error;
  throw new HttpsError("failed-precondition", error.code === "OUT_OF_RANGE" ?
    "Este endereço está fora da área de entrega disponível no momento." :
    "Não foi possível calcular a entrega agora. Tente novamente.",
  {reason: error.code || "DELIVERY_UNAVAILABLE"});
}

// Compatible with published versions predating the optional status field.
// An explicit inactive/draft status never authorizes new financials.
function activeTable(config, versionDoc) {
  if (!versionDoc.exists || versionDoc.data().published !== true ||
      ![undefined, "published"].includes(versionDoc.data().status) ||
      (versionDoc.data().version != null && versionDoc.data().version !== config.activeVersion)) {
    throw new Error("DELIVERY_CONFIGURATION_INVALID");
  }
  const table = versionDoc.data().table;
  validateTable(table);
  if (!point(table.origin)) throw new Error("INVALID_COORDINATES");
  return table;
}

function requireRouteConfiguration(config) {
  if (!config) throw new Error("DELIVERY_CONFIGURATION_MISSING");
  if (config.mode !== "routeBands" ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(config.activeVersion || "")) {
    throw new Error("DELIVERY_CONFIGURATION_INVALID");
  }
}

async function saveVersion(db, request) {
  const uid = administrator(request);
  if ((await db.collection("couriers").doc(uid).get()).exists) denied();
  const id = requestKey(request, uid);
  let table = request.data.table;
  if (!table || !Array.isArray(table.bands) || table.bands.length > 300 ||
      JSON.stringify(table).length > 100000 ||
      Object.keys(table).some((key) => !["bands", "minimumPolicy", "origin",
        "schemaVersion", "maxDistanceMeters"].includes(key))) {
    throw new HttpsError("invalid-argument", "Tabela inválida.");
  }
  if (table.minimumPolicy !== "replace") {
    throw new HttpsError("invalid-argument", "A tabela oficial não aplica piso adicional de R$ 8,00.");
  }
  // Strip unknown band/origin fields, keeping a versioned canonical contract.
  table = canonicalTable(table);
  table = {schemaVersion: 2, minimumPolicy: "replace", maxDistanceMeters: table.maxDistanceMeters ?? null,
    origin: point(table.origin) ? {latitude: table.origin.latitude, longitude: table.origin.longitude} : null,
    bands: table.bands.map((b) => ({minExclusiveMeters: b.minExclusiveMeters ?? null,
      maxInclusiveMeters: b.maxInclusiveMeters ?? null, priceCents: b.priceCents ?? null,
      enabled: b.enabled === true, order: b.order ?? null}))};
  const publish = request.data.publish === true;
  if (publish) {
    try {
      validateTable(table);
    } catch (e) {
      throw new HttpsError("failed-precondition", "Revise faixas, preços, sequência e alcance da tabela.");
    }
    if (!point(table.origin)) {
      throw new HttpsError("failed-precondition", "Confirme a origem real da loja.");
    }
  }
  const ref = db.collection("deliveryPricingVersions").doc(id);
  const content = fingerprint({table, publish});
  return db.runTransaction(async (tx) => {
    const currentRef = db.collection("deliveryConfiguration").doc("current");
    const current = (await tx.get(currentRef)).data() || {};
    const old = await tx.get(ref);
    if (old.exists) {
      if (old.data().fingerprint !== content) {
        throw new HttpsError("already-exists", "Tentativa já utilizada.");
      }
      // A retry must never reactivate an older, superseded publication.
      return {version: id, published: publish, active: current.activeVersion === id};
    }
    const timestamp = FieldValue.serverTimestamp();
    tx.set(ref, {table, version: id, status: publish ? "published" : "draft",
      published: publish, fingerprint: content, maxDistanceMeters: table.maxDistanceMeters,
      authorUid: uid, createdBy: uid, createdAt: timestamp, updatedAt: timestamp,
      publishedAt: publish ? timestamp : null, publishedBy: publish ? uid : null});
    if (!publish) {
      tx.set(db.collection("deliveryConfiguration").doc("draft"),
          {draftVersion: id, updatedAt: timestamp, updatedBy: uid});
    }
    if (publish) {
      // No duplicate radius field: resolve maxDistanceMeters from this version.
      tx.set(currentRef, {...current, mode: "routeBands", activeVersion: id,
        activatedAt: current.activatedAt || timestamp, updatedAt: timestamp, updatedBy: uid});
    }
    return {version: id, published: publish, active: publish};
  });
}

function resolvePricingTravelMode(config, deploymentMode) {
  const selected = Object.hasOwn(config, "travelMode") ? config.travelMode : deploymentMode;
  if (!["DRIVE", "TWO_WHEELER"].includes(selected)) throw new DeliveryError("ROUTING_PROVIDER_NOT_CONFIGURED");
  return selected;
}

async function quoteDelivery(db, request, provider = new RoutingProvider(), countryVerifier = null) {
  const uid = customer(request, true);
  await assertCustomerAccountActive(db, uid);
  if ((await db.collection("couriers").doc(uid).get()).exists) denied();
  const id = requestKey(request, uid);
  const config = (await db.collection("deliveryConfiguration").doc("current").get()).data();
  try {
    requireRouteConfiguration(config);
  } catch (e) {
    safeError({code: e.message});
  }
  const supplied = request.data.destination;
  const destination = supplied && {latitude: supplied.latitude, longitude: supplied.longitude,
    countryCode: supplied.countryCode, confirmed: supplied.confirmed};
  if (!point(destination) || destination.confirmed !== true || !["BR", "PY"].includes(destination.countryCode)) {
    throw new HttpsError("invalid-argument", "Confirme o destino da entrega.",
        {reason: "DESTINATION_COUNTRY_UNVERIFIED"});
  }
  const doc = await db.collection("deliveryPricingVersions").doc(config.activeVersion).get();
  let table;
  try {
    table = activeTable(config, doc);
  } catch (e) {
    safeError({code: e.code || e.message});
  }
  if (provider == null) {
    try {
      provider = new GoogleRoutesProvider({authHeaders: runtimeMapsAuth,
        travelMode: resolvePricingTravelMode(config, pricingRouteMode.value())});
    } catch (error) { safeError(error); }
  }
  const ref = db.collection("deliveryQuotes").doc(id);
  const hash = fingerprint([uid, config.activeVersion, destination]);
  const previous = await ref.get();
  if (previous.exists) {
    const value = previous.data();
    verifiedQuoteCountry(value, destination);
    if (value.fingerprint !== hash || value.expiresAtMs <= Date.now() ||
        value.distanceUnit !== "m" || value.distanceSource !== "route") {
      throw new HttpsError("failed-precondition", "Atualize a cotação de entrega.");
    }
    return {mode: "routeBands", quoteId: id, deliveryFee: value.feeCents / 100,
      distanceMeters: value.distanceMeters, version: value.version,
      distanceUnit: "m", distanceSource: "route",
      routingProvider: value.provider, quotedAtMs: value.createdAtMs, expiresAtMs: value.expiresAtMs};
  }
  await admitDeliveryQuote(db, uid);
  let quote;
  try {
    const verifier = countryVerifier || new GoogleDestinationCountry({authHeaders: runtimeMapsAuth});
    const destinationVerification = await verifier.verify(destination);
    quote = await buildQuote({table, provider, origin: table.origin,
      destination, uid, version: config.activeVersion});
    quote.destinationVerification = destinationVerification;
    verifiedQuoteCountry(quote, destination);
  } catch (e) {
    safeError(e);
  }
  await db.runTransaction(async (tx) => {
    await assertCustomerAccountActive(db, uid, tx);
    const active = (await tx.get(db.collection("deliveryConfiguration").doc("current"))).data();
    if (active?.mode !== "routeBands" || active.activeVersion !== config.activeVersion) {
      throw new HttpsError("failed-precondition", "Atualize a cotação de entrega.");
    }
    const current = await tx.get(ref);
    if (current.exists) {
      if (current.data().fingerprint !== hash) throw new HttpsError("already-exists", "Tentativa já utilizada.");
      verifiedQuoteCountry(current.data(), destination);
      quote = current.data();
    } else tx.set(ref, {...quote, fingerprint: hash});
  });
  return {mode: "routeBands", quoteId: id, deliveryFee: quote.feeCents / 100,
    distanceMeters: quote.distanceMeters, version: quote.version,
    distanceUnit: "m", distanceSource: "route",
    routingProvider: quote.provider, quotedAtMs: quote.createdAtMs, expiresAtMs: quote.expiresAtMs};
}

async function prepareDelivery(tx, db, orderRef, order, cashReceivedAt = null) {
  const configDoc = await tx.get(db.collection("deliveryConfiguration").doc("current"));
  const config = configDoc.exists ? configDoc.data() : null;
  requireRouteConfiguration(config);
  const active = await tx.get(db.collection("deliveryPricingVersions").doc(config.activeVersion));
  const table = activeTable(config, active);
  const acceptQuote = (quote, snapshot, ref) => {
    // Revalidate the private server quote against the active published table.
    // A changed table/origin requires a fresh route; client prices/distances never count.
    const appliedBand = bandForDistance(table, quote.distanceMeters);
    const feeCents = appliedBand.priceCents;
    if (quote.version !== config.activeVersion || feeCents !== quote.feeCents ||
        quote.origin.latitude !== table.origin?.latitude || quote.origin.longitude !== table.origin?.longitude) {
      throw new Error("DELIVERY_QUOTE_REFRESH_REQUIRED");
    }
    return {feeCents, snapshot: {...snapshot, appliedBand}, quoteRef: ref};
  };
  if (cashReceivedAt && isCashOrder(order)) {
    return findCashQuote(tx, db, orderRef, order, cashReceivedAt, acceptQuote,
        () => recalculateCashDelivery(tx, db, orderRef, order, config, table, acceptQuote));
  }
  if (!/^[a-f0-9]{64}$/.test(order.deliveryQuoteId || "")) {
    throw new Error("DELIVERY_QUOTE_REQUIRED");
  }
  const ref = db.collection("deliveryQuotes").doc(order.deliveryQuoteId);
  const quote = (await tx.get(ref)).data();
  return acceptQuote(quote, validateQuote(quote, order, orderRef.id), ref);
}

function createDeliveryFunctions(db) {
  return {
    chamaeDescartarPropostaPedido: onCall(options, (r) => discardProposal(db, r)),
    chamaeSalvarConfiguracaoEntrega: onCall(options, (r) => saveVersion(db, r)),
    chamaeCotarEntrega: onCall({...options, maxInstances: 10, concurrency: 20}, (r) => {
      assertQuoteCaller(r, quoteTestUids.value());
      return quoteDelivery(db, r, null);
    }),
    chamaeAtivarConfiguracaoEntrega: onCall(options, (r) => {
      administrator(r);
      throw new HttpsError("failed-precondition",
          "A versão ativa é definida pela publicação explícita de uma configuração válida.");
    }),
  };
}
async function discardProposal(db, request) {
  const uid = customer(request);
  if ((await db.collection("couriers").doc(uid).get()).exists) denied();
  const id = request.data?.orderDocumentId;
  if (!/^[A-Za-z0-9]{20}$/.test(id || "")) {
    throw new HttpsError("invalid-argument", "Pedido inválido.");
  }
  const orderRef = db.collection("orders").doc(id);
  const workspace = db.collection("customerWorkspaces").doc(uid);
  const cancelled = db.collection(`customerOrderCancellations/${uid}/orders`).doc(id);
  return db.runTransaction(async (tx) => {
    await assertCustomerAccountActive(db, uid, tx);
    const order = await tx.get(orderRef);
    const state = await tx.get(workspace);
    const lock = await tx.get(cancelled);
    if (order.exists) {
      if (order.data().customerUid !== uid) denied();
      return {cancelled: false, exists: true};
    }
    if (lock.exists) {
      if (state.data()?.pending?.documentId === id) {
        tx.set(workspace, {pending: null}, {merge: true});
      }
      return {cancelled: true, exists: false};
    }
    if (state.data()?.pending?.documentId !== id) {
      throw new HttpsError("failed-precondition", "Proposta indisponível.");
    }
    // This tombstone and Rules prevent a previously queued client write from
    // arriving after cancellation. It does not cancel an existing order.
    tx.set(cancelled, {uid, at: FieldValue.serverTimestamp()});
    tx.set(workspace, {pending: null}, {merge: true});
    return {cancelled: true, exists: false};
  });
}
module.exports = {resolvePricingTravelMode, customer, administrator, saveVersion, quoteDelivery,
  prepareDelivery, createDeliveryFunctions, discardProposal};
