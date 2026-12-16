const {buildQuote, fingerprint, point} = require("./delivery-pricing");
const {GoogleRoutesProvider} = require("./google-routes-provider");
const {GoogleDestinationCountry} = require("./destination-country");
const {createRuntimeMapsAuth} = require("./maps-runtime-auth");
const {cashQuoteSnapshot} = require("./cash-order-compat");

const authHeaders = createRuntimeMapsAuth();

async function recalculateCashDelivery(tx, db, orderRef, order, config, table, acceptQuote,
    routing, countryVerifier) {
  const address = order.deliveryAddress;
  if (!point(address) || address.confirmed !== true || !["BR", "PY"].includes(address.countryCode)) {
    throw new Error("DESTINATION_COUNTRY_UNVERIFIED");
  }
  const destination = {latitude: address.latitude, longitude: address.longitude,
    countryCode: address.countryCode, confirmed: true};
  const travelMode = config.travelMode ?? "DRIVE";
  const quoteId = fingerprint(["cash-delivery-requote", order.customerUid, orderRef.id,
    config.activeVersion, travelMode, destination]);
  const ref = db.collection("deliveryQuotes").doc(quoteId);
  const prior = await tx.get(ref);
  if (prior.exists) {
    const quote = prior.data();
    return acceptQuote(quote, cashQuoteSnapshot(quote, order, orderRef.id, null), ref);
  }
  const verifier = countryVerifier || new GoogleDestinationCountry({authHeaders});
  const provider = routing || new GoogleRoutesProvider({authHeaders, travelMode});
  const destinationVerification = await verifier.verify(destination);
  if (destinationVerification.countryCode !== destination.countryCode) {
    throw new Error("DESTINATION_COUNTRY_UNVERIFIED");
  }
  const quote = await buildQuote({table, provider, origin: table.origin, destination,
    uid: order.customerUid, version: config.activeVersion});
  quote.destinationVerification = destinationVerification;
  const snapshot = cashQuoteSnapshot(quote, order, orderRef.id, null);
  return {...acceptQuote(quote, snapshot, ref), quoteToCreate: quote};
}

module.exports = {recalculateCashDelivery};
