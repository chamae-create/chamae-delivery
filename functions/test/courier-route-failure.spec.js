"use strict";
// Local geometry regression. No Maps, Oracle, PSP or Firebase connection is made.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {buildNavigationMap} = require("../courier-pickup-runtime");
const origin = {latitude: -25.5, longitude: -54.6};
const destination = {latitude: -25.501, longitude: -54.601};
const input = {sourceId: "test-only", engine: "google_routes", datasetVersion: "unit-only",
  origin, destination};
for (const [name, rawPoints] of [
  ["missing provider response", null], ["empty geometry", []],
  ["single point", [origin]], ["degenerate route", [origin, {...origin}]],
  ["invalid latitude", [origin, {latitude: 91, longitude: 0}]],
  ["invalid longitude", [origin, {latitude: 0, longitude: 181}]],
  ["non finite coordinate", [origin, {latitude: NaN, longitude: 0}]],
  ["malformed point between valid points", [origin, null, destination]],
]) {
  test(`route fails closed: ${name}`, () => {
    assert.throws(() => buildNavigationMap({...input, rawPoints}), (error) => {
      assert.equal(error.code, "failed-precondition");
      assert.equal(error.message, "PICKUP_ROUTE_UNAVAILABLE");
      assert.equal(error.details, undefined);
      return true;
    });
  });
}
test("invalid endpoints fail closed even with provider geometry", () => {
  for (const endpoints of [{origin: null}, {destination: {latitude: 0, longitude: Infinity}}]) {
    assert.throws(() => buildNavigationMap({...input, ...endpoints, rawPoints: [origin, destination]}),
        {message: "PICKUP_ROUTE_UNAVAILABLE"});
  }
});
test("valid provider geometry keeps the bounded package contract", () => {
  const rawPoints = Array.from({length: 1001}, (_, i) => ({
    latitude: origin.latitude + (destination.latitude - origin.latitude) * i / 1000,
    longitude: origin.longitude + (destination.longitude - origin.longitude) * i / 1000,
  }));
  const map = buildNavigationMap({...input, rawPoints});
  assert.equal(map.asset, "google-routes-v2");
  assert.deepEqual(map.geometry[0], origin);
  assert.deepEqual(map.geometry.at(-1), destination);
  assert.ok(map.navigation.nodes.length >= 2 && map.navigation.nodes.length <= 64);
  assert.equal(map.navigation.edges.length, map.navigation.nodes.length - 1);
  assert.equal(map.navigation.schemaVersion, 1);
  assert.deepEqual(map.navigation.coverage.corridors, [map.geometry]);
});
