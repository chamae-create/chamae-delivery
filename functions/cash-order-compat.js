const {createHash} = require("node:crypto");
const {validateQuote} = require("./delivery-pricing");

const quoteIdPattern = /^[a-f0-9]{64}$/;
const receiptGraceMs = 3 * 60 * 1000;

const isCashOrder = (order) => order.paymentMethod === "Dinheiro" &&
  order.pixRequested !== true && order.splitPayment !== true;

function assertCashOrderTotal(order, amounts) {
  const total = order.totalBRL;
  if (typeof total !== "number" || !Number.isFinite(total) ||
      Math.abs(total * 100 - amounts.totalCentavos) > 0.000001 ||
      ["customerFee", "merchantFee", "platformFee"].some((key) => order[key] != null && order[key] !== 0)) {
    throw new Error("FINANCIAL_POLICY_RECONFIRMATION_REQUIRED");
  }
}

async function recordedCashConsent(tx, db, order, profile, policy, profileCurrent) {
  if (!isCashOrder(order) || !policy.contentHash) return profile;
  const auditId = createHash("sha256")
      .update(JSON.stringify([order.customerUid, policy.contentHash])).digest("hex");
  const auditRef = db.collection(`customerConsentEvents/${order.customerUid}/events`).doc(auditId);
  const audit = (await tx.get(auditRef)).data();
  if (!audit || audit.acceptTerms !== true || audit.acknowledgePrivacy !== true ||
      audit.acknowledgeAlcohol !== true || !audit.acceptedAt) return profile;
  const recovered = {...profile};
  for (const field of ["termsVersion", "privacyVersion", "alcoholVersion", "policyRevision",
    "policyHash", "acceptedAt", "navigationAgeDeclaration"]) {
    if (audit[field] != null) recovered[field] = audit[field];
  }
  return profileCurrent(recovered, policy) ? recovered : profile;
}

function cashQuoteSnapshot(quote, order, orderId, receivedAt, now = Date.now()) {
  const receivedMs = receivedAt?.toMillis?.();
  const originalOffer = Number.isSafeInteger(receivedMs) && receivedMs <= now &&
    quote?.createdAtMs <= receivedMs && receivedMs - receiptGraceMs < quote?.expiresAtMs;
  const checkedAt = originalOffer ? Math.min(receivedMs, quote.expiresAtMs - 1) : now;
  const snapshot = validateQuote(quote, order, orderId, checkedAt);
  const fee = order.deliveryFee;
  if (typeof fee !== "number" || !Number.isFinite(fee) ||
      Math.abs(fee * 100 - quote.feeCents) > 0.000001) {
    const error = new Error("DELIVERY_FEE_CHANGED");
    error.code = "DELIVERY_FEE_CHANGED";
    throw error;
  }
  return snapshot;
}

async function findCashQuote(tx, db, orderRef, order, receivedAt, acceptQuote, recalculate) {
  const quotes = db.collection("deliveryQuotes");
  const id = order.deliveryQuoteId || order.quoteId;
  if (quoteIdPattern.test(id || "")) {
    const quoteDoc = await tx.get(quotes.doc(id));
    if (quoteDoc.exists) {
      const quote = quoteDoc.data();
      if (quote.uid !== order.customerUid || (quote.orderId && quote.orderId !== orderRef.id)) {
        throw new Error("INVALID_OR_EXPIRED_QUOTE");
      }
      try {
        return acceptQuote(quote, cashQuoteSnapshot(quote, order, orderRef.id, receivedAt), quoteDoc.ref);
      } catch (error) {
        if (!recalculate || !["INVALID_OR_EXPIRED_QUOTE", "DELIVERY_QUOTE_REFRESH_REQUIRED"]
            .includes(error.code || error.message)) throw error;
      }
    }
    if (recalculate) return recalculate();
    throw new Error("DELIVERY_QUOTE_REQUIRED");
  }
  const receivedMs = receivedAt?.toMillis?.();
  if (!Number.isSafeInteger(receivedMs)) throw new Error("DELIVERY_QUOTE_REQUIRED");
  const candidates = await tx.get(quotes.where("uid", "==", order.customerUid).limit(100));
  const nearby = candidates.docs.filter((doc) => doc.data().createdAtMs <= receivedMs &&
    receivedMs - receiptGraceMs < doc.data().expiresAtMs);
  nearby.sort((a, b) => b.data().createdAtMs - a.data().createdAtMs || a.id.localeCompare(b.id));
  for (const doc of nearby) {
    try {
      const quote = doc.data();
      const snapshot = cashQuoteSnapshot(quote, order, orderRef.id, receivedAt);
      return acceptQuote(quote, snapshot, doc.ref);
    } catch (error) {
      if (!["INVALID_OR_EXPIRED_QUOTE", "DELIVERY_FEE_CHANGED", "DELIVERY_QUOTE_REFRESH_REQUIRED"]
          .includes(error.code || error.message)) throw error;
    }
  }
  if (recalculate) return recalculate();
  throw new Error("DELIVERY_QUOTE_REQUIRED");
}

module.exports = {isCashOrder, assertCashOrderTotal, recordedCashConsent, cashQuoteSnapshot, findCashQuote};
