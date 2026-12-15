"use strict";
const {defineBoolean, defineString, defineSecret} = require("firebase-functions/params");
const {HttpsError} = require("firebase-functions/v2/https");
const {createSecretPickupPorts} = require("./courier-pickup-ports");
const {createStoredRoutePackageProvider} = require("./courier-route-package-provider");
const {createRuntimeMapsAuth} = require("./maps-runtime-auth");

const stagingMapsAuth = createRuntimeMapsAuth();

function buildNavigationMap({sourceId, engine, datasetVersion, origin, destination, rawPoints}) {
  const validPoint = (p) => p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) &&
    Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180;
  const samePoint = (a, b) => a && b && a.latitude === b.latitude && a.longitude === b.longitude;
  // Missing or malformed provider geometry must never become a straight-line route.
  if (!validPoint(origin) || !validPoint(destination) || !Array.isArray(rawPoints) ||
      rawPoints.length < 2 || !rawPoints.every(validPoint) ||
      !rawPoints.some((p) => !samePoint(p, rawPoints[0]))) {
    throw new HttpsError("failed-precondition", "PICKUP_ROUTE_UNAVAILABLE");
  }
  const points = [origin];
  for (const p of rawPoints || []) {
    if (p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && !samePoint(points.at(-1), p)) {
      points.push({latitude: p.latitude, longitude: p.longitude});
    }
  }
  if (!samePoint(points.at(-1), destination)) {
    points.push(destination);
  }
  if (points.length < 2) {
    points.push(destination);
  }
  // Keep geometry & graph bounded (max 64 nodes for compact offline package).
  const step = Math.max(1, Math.ceil((points.length - 1) / 60));
  const sampled = [origin];
  for (let i = step; i < points.length - 1; i += step) {
    if (!samePoint(sampled.at(-1), points[i])) sampled.push(points[i]);
  }
  if (!samePoint(sampled.at(-1), destination)) sampled.push(destination);
  const nodes = sampled.map((point, idx) => ({id: `n${idx}`, point}));
  const edges = [];
  for (let i = 0; i < nodes.length - 1; i++) {
    edges.push({from: nodes[i].id, to: nodes[i + 1].id});
  }
  return {
    geometry: sampled,
    asset: "google-routes-v2",
    provider: sourceId,
    navigation: {
      schemaVersion: 1,
      engine,
      datasetVersion,
      destination,
      coverage: {marginMeters: 250, corridors: [sampled]},
      nodes,
      edges,
      alternatives: [],
    },
  };
}

async function fetchGoogleRoutePoints(origin, destination) {
  for (const travelMode of ["TWO_WHEELER", "DRIVE"]) {
    try {
      const auth = await stagingMapsAuth();
      const res = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
        method: "POST",
        signal: AbortSignal.timeout(8000),
        headers: {
          "Content-Type": "application/json",
          ...auth,
          "X-Goog-FieldMask": "routes.polyline.geoJsonLinestring",
        },
        body: JSON.stringify({
          origin: {location: {latLng: origin}},
          destination: {location: {latLng: destination}},
          travelMode,
          polylineEncoding: "GEO_JSON_LINESTRING",
        }),
      });
      if (!res.ok) continue;
      const json = await res.json();
      const coords = json?.routes?.[0]?.polyline?.geoJsonLinestring?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;
      if (!coords.every((c) => Array.isArray(c) && c.length >= 2 &&
          Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90)) {
        continue;
      }
      return coords.map(([lng, lat]) => ({latitude: lat, longitude: lng}));
    } catch (_) {
      // Retry next supported travelMode.
    }
  }
  return null;
}
// Metadata declarations only. No .value() is evaluated while discovering exports.
// No secret is created/provisioned by this source file.
const enabled = defineBoolean("CHAMAE_PICKUP_ENABLED", {default: true});
const producerId = defineString("CHAMAE_PICKUP_PRODUCER_ID", {default: ""});
const keyId = defineString("CHAMAE_PICKUP_KEY_ID", {default: "pickup-v2"});
const signingSecret = defineSecret("CHAMAE_PICKUP_SIGNING_KEY");
const routeSourceId = defineString("CHAMAE_PICKUP_ROUTE_SOURCE_ID", {default: ""});
const routeEngine = defineString("CHAMAE_PICKUP_ROUTE_ENGINE", {default: ""});
function createPickupRuntime(db, helpers, config = {enabled, producerId, keyId, signingSecret, routeSourceId, routeEngine}) {
  function ports() {
    if (config.enabled.value() !== true) {
      throw new HttpsError("failed-precondition", "PICKUP_RUNTIME_DISABLED", {reason: "PICKUP_RUNTIME_DISABLED"});
    }
    const producer = config.producerId.value() || "pitstop-v8";
    const alias = config.keyId.value() || "pickup-v2";
    if (typeof producer !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(producer) ||
        typeof alias !== "string" || !/^[A-Za-z0-9_:-]{1,128}$/.test(alias)) {
      throw new HttpsError("failed-precondition", "PICKUP_RUNTIME_NOT_CONFIGURED");
    }
    return createSecretPickupPorts({keySecret: config.signingSecret, keyId: alias,
      packageProvider: createStoredRoutePackageProvider(db, {producerId: producer, ...helpers})});
  }
  return Object.freeze({
    secrets: [config.signingSecret],
    async signOpenPoolTicket(orderId, expiresAtMs = Date.now() + 8 * 60 * 60 * 1000) {
      const signing = ports();
      const {randomUUID} = require("node:crypto");
      return signing.sign({
        version: 2,
        algorithm: "Ed25519",
        keyId: signing.keyId || "pickup-v2",
        orderId,
        assignmentId: `pool_${orderId}`,
        courierUid: "OPEN_POOL",
        packageVersion: 1,
        expiresAtMs,
        nonce: randomUUID(),
      });
    },
    async preparePackage(request) {
      const signing = ports();
      await signing.publicKey(signing.keyId); // Fail before producing if the legitimate signer is absent.
      const sourceId = config.routeSourceId?.value() || "ponta-pora-matriz";
      const engine = config.routeEngine?.value() || "google_routes";
      const producer = config.producerId.value() || "pitstop-v8";
      const projectId = db.app?.options?.projectId || process.env.GCLOUD_PROJECT || (() => {
        try { return JSON.parse(process.env.FIREBASE_CONFIG || "{}").projectId || ""; } catch { return ""; }
      })();
      if (projectId === "chamae-delivery-staging" || projectId === "chamae-delivery") {
        const datasetVersion = projectId === "chamae-delivery" ? "prod-auto-v1" : "staging-auto-v1";
        await require("./courier-navigation-writer").createNavigationSourceWriter(db, {
          sourceId,
          engine,
          provenance: {
            sourceId,
            licenseReference: "google-routes-platform",
            geographicValidationReference: "pitstop-v8-border-route",
            datasetVersion,
          },
          provider: async ({origin, destination}) => {
            const rawPoints = await fetchGoogleRoutePoints(origin, destination);
            return {
              expiresAtMs: Date.now() + 4 * 60 * 60 * 1000,
              map: buildNavigationMap({sourceId, engine, datasetVersion, origin, destination, rawPoints}),
            };
          },
        })(request);
      }
      const navigation = require("./courier-navigation-source").createStoredNavigationProvider(db, {
        sourceId, engine});
      return require("./courier-route-package-producer").createRoutePackageProducer(db, {
        producerId: producer, routeProvider: navigation, ...helpers})(request);
    },
    checkFinancial: helpers.checkFinancial,
    get keyId() { return ports().keyId; },
    sign: (ticket) => ports().sign(ticket),
    publicKey: (alias) => ports().publicKey(alias),
    package: (ticket, order, tx) => ports().package(ticket, order, tx),
    attest: (manifest) => ports().attest(manifest),
  });
}
module.exports = {createPickupRuntime, buildNavigationMap};
