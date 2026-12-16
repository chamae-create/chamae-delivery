const assert = require("node:assert/strict");
const {test} = require("node:test");
const {assertCashOrderTotal, recordedCashConsent, findCashQuote} = require("../cash-order-compat");
const {launchAmounts} = require("../launch-financial-policy");
const {recalculateCashDelivery} = require("../cash-delivery-requote");
const {profileCurrent} = require("../customer-policy-contract");

const policy = {contentHash: "policy-hash", revision: "r2", termsVersion: "t2",
  privacyVersion: "p2", alcoholVersion: "a2", minimumAgeByCountry: {BR: 18}};
const destination = {latitude: -22.5, longitude: -55.7, countryCode: "BR", confirmed: true};
const order = {customerUid: "customer", paymentMethod: "Dinheiro", deliveryFee: 10,
  deliveryAddress: destination};
const received = {toMillis: () => 300_000};
const quote = {uid: "customer", destination, origin: {latitude: -22.4, longitude: -55.6},
  version: "r1", feeCents: 1000, distanceMeters: 1100, distanceUnit: "m",
  distanceSource: "route", provider: "google_routes", createdAtMs: 10_000, expiresAtMs: 310_000};

test("legacy cash pays the current fee-free total with omitted fee fields", () => {
  const amounts = launchAmounts(600, 700);
  assert.equal(amounts.totalCentavos, 1300);
  assert.doesNotThrow(() => assertCashOrderTotal({totalBRL: 13}, amounts));
  assert.throws(() => assertCashOrderTotal({totalBRL: 13.06}, amounts), /RECONFIRMATION_REQUIRED/);
  assert.throws(() => assertCashOrderTotal({totalBRL: 13, customerFee: 0.06}, amounts), /RECONFIRMATION_REQUIRED/);
});

test("uses an explicit audited consent with the active versions and age declaration", async () => {
  const audit = {acceptTerms: true, acknowledgePrivacy: true, acknowledgeAlcohol: true,
    termsVersion: "t2", privacyVersion: "p2", alcoholVersion: "a2", policyRevision: "r2",
    policyHash: "policy-hash", acceptedAt: {},
    navigationAgeDeclaration: {countryCode: "BR", minimumAge: 18, declared: true}};
  const db = {collection: (key) => ({doc: () => key})};
  const tx = {get: async (key) => {
    assert.equal(key, "customerConsentEvents/customer/events");
    return {data: () => audit};
  }};
  const profile = {displayName: "client"};
  assert.equal(profileCurrent(await recordedCashConsent(tx, db, order, profile, policy, profileCurrent), policy), true);
  audit.acknowledgePrivacy = false;
  assert.equal(await recordedCashConsent(tx, db, order, profile, policy, profileCurrent), profile);
  audit.acknowledgePrivacy = true;
  audit.policyRevision = "r1";
  assert.equal(await recordedCashConsent(tx, db, order, profile, policy, profileCurrent), profile);
});

function quoteDb(entries) {
  const quotes = {
    doc: (id) => id,
    where: () => ({limit: () => "query"}),
  };
  const docs = entries.map(([id, value]) => ({id, ref: {id}, exists: true, data: () => value}));
  return {db: {collection: () => quotes}, tx: {get: async (key) => key === "query" ?
    {docs} : (docs.find((doc) => doc.id === key) || {exists: false})}};
}

test("recovers a matching historical server quote for the legacy alias or an omitted ID", async () => {
  const id = "a".repeat(64);
  const {tx, db} = quoteDb([[id, quote]]);
  const accept = (value, snapshot, ref) => [value.feeCents, snapshot.distanceMeters, ref.id];
  assert.deepEqual(await findCashQuote(tx, db, {id: "order"}, {...order, quoteId: id}, received, accept), [1000, 1100, id]);
  assert.deepEqual(await findCashQuote(tx, db, {id: "order"}, order, received, accept), [1000, 1100, id]);
});

test("accepts a recently expired offer at receipt and preserves price and ownership", async () => {
  const id = "a".repeat(64);
  const other = "b".repeat(64);
  const used = "c".repeat(64);
  const old = "d".repeat(64);
  const {tx, db} = quoteDb([[id, {...quote, expiresAtMs: 299_000}], [other, {...quote, uid: "other"}],
    [used, {...quote, orderId: "another"}], [old, {...quote, expiresAtMs: 110_000}]]);
  const find = (quoteId, extra = {}) => findCashQuote(tx, db, {id: "order"}, {...order, quoteId, ...extra}, received,
      (value) => value.feeCents);
  assert.equal(await find(id), 1000);
  await assert.rejects(find(id, {deliveryFee: 11}), {code: "DELIVERY_FEE_CHANGED"});
  for (const invalid of [other, used, old]) await assert.rejects(find(invalid), /INVALID_OR_EXPIRED_QUOTE/);
});

test("recalculates a missing quote through verified routing and preserves the confirmed fare", async () => {
  const db = {collection: () => ({doc: (id) => ({id})})};
  const tx = {get: async () => ({exists: false})};
  const table = {minimumPolicy: "replace", origin: quote.origin,
    bands: [{fromMeters: 0, toMeters: 3000, feeCents: 1000, status: "active"}]};
  const routing = {route: async () => ({status: "ok", provider: "google_routes", distanceMeters: 1200})};
  const verify = {verify: async () => ({countryCode: "BR"})};
  const accept = (priced, snapshot, quoteRef) => ({feeCents: priced.feeCents, snapshot, quoteRef});
  const calc = (state, verifier = verify) => recalculateCashDelivery(tx, db, {id: "order"}, state,
      {activeVersion: "r1"}, table, accept, routing, verifier);
  const price = await calc(order);
  assert.equal(price.quoteToCreate.feeCents, 1000);
  assert.equal(price.quoteToCreate.destinationVerification.countryCode, "BR");
  await assert.rejects(calc({...order, deliveryFee: 9}), {code: "DELIVERY_FEE_CHANGED"});
  await assert.rejects(calc(order, {verify: async () => ({countryCode: "PY"})}), /DESTINATION_COUNTRY_UNVERIFIED/);
});
