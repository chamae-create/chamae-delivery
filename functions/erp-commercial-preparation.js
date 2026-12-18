"use strict";
// Internal preparation only. No network, Oracle driver, writes or cloud export.
// An approved interpretation is mandatory; column names never choose a price.
const {isCommerciallyBlocked, categoryReviewRequired} = require("./catalog-commercial-policy");
const fail = code => {throw Error(code);};
const positive = n => Number.isSafeInteger(n) && n > 0;
// Observed PRO_PRECOCOMBO is CHAR(1), not a monetary column. Never infer
// a box price from that flag; use an explicitly qualified numeric rule.
const columns = new Set(["PRO_VALOR", "PRO_PROMO"]);
const reference = value => typeof value === "string" && /^[A-Za-z0-9_./:-]{1,160}$/.test(value);

// ODP.NET represents NUMBER as invariant strings (e.g. "13", "4").
// Normalize representation only: do not choose promotion, decode unit flags,
// round fractions, invent missing values or refresh the observation timestamp.
function normalizeOracleRow(row) {
  if (!row || typeof row.PRO_UNIDADE !== "string" || row.PRO_UNIDADE.length !== 1 ||
      row.PRO_PRECOCOMBO != null && (typeof row.PRO_PRECOCOMBO !== "string" || row.PRO_PRECOCOMBO.length !== 1)) fail("ERP_ORACLE_ROW_REJECTED");
  const integer = value => {
    if (typeof value === "string" && /^-?(0|[1-9][0-9]*)$/.test(value)) value = Number(value);
    if (!Number.isSafeInteger(value)) fail("ERP_ORACLE_INTEGER_REQUIRED");
    return value;
  };
  const decimal = value => {
    if (value == null) return value;
    if (typeof value !== "string" || !/^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$/.test(value)) fail("ERP_ORACLE_DECIMAL_REQUIRED");
    const [whole, fraction = ""] = value.split(".");
    const normalized = whole + "." + fraction.padEnd(2, "0");
    if (!Number.isSafeInteger(Number(normalized.replace(".", "")))) fail("ERP_ORACLE_DECIMAL_RANGE");
    return normalized;
  };
  const code = integer(row.PRO_CODIGO);
  if (code <= 0 || code > 999999) fail("ERP_ORACLE_ID_REQUIRED");
  return {...row, PRO_CODIGO: code, PRO_ESTOQUE: integer(row.PRO_ESTOQUE),
    PRO_VALOR: decimal(row.PRO_VALOR), PRO_PROMO: decimal(row.PRO_PROMO)};
}

function moneyCents(value) {
  // Oracle NUMBER must be represented as a decimal string by the future driver.
  // Reject implicit float rounding, exponent, comma and unsupported precision.
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)\.[0-9]{2}$/.test(value)) fail("ERP_PRICE_DECIMAL_REQUIRED");
  const cents = Number(value.replace(".", ""));
  if (!positive(cents)) fail("ERP_PRICE_RANGE_REJECTED");
  return cents;
}

function prepareQuote({product, row, approval, quantity, nowMs}) {
  if (!product || isCommerciallyBlocked(product) || categoryReviewRequired(product)) fail("PRODUTO_BLOQUEADO_COMERCIALMENTE");
  if (product.isActive !== true) fail("PRODUTO_INATIVO");
  if (!approval || approval.schemaVersion !== 1 || approval.environment !== "isolated-staging" ||
      !reference(approval.evidenceReference) || !reference(approval.ruleVersion) ||
      approval.productId !== product.id || !/^[1-9][0-9]{0,5}$/.test(approval.sourceProductId) ||
      String(product.PRO_CODIGO) !== approval.sourceProductId ||
      String(row?.PRO_CODIGO) !== approval.sourceProductId ||
      approval.currency !== "BRL" || approval.saleUnit !== "UN" ||
      !positive(approval.physicalUnitsPerSale) || !positive(approval.priceDivisor) ||
      !columns.has(approval.selectedPriceColumn) ||
      typeof approval.nativeUnit !== "string" || !approval.nativeUnit || row.PRO_UNIDADE !== approval.nativeUnit ||
      !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(approval.validFromMs) ||
      !Number.isSafeInteger(approval.validUntilMs) || approval.validFromMs >= approval.validUntilMs ||
      nowMs < approval.validFromMs || nowMs >= approval.validUntilMs ||
      !positive(approval.maxReadAgeMs) || !Number.isSafeInteger(row.observedAtMs) ||
      row.observedAtMs < approval.validFromMs || row.observedAtMs > nowMs ||
      nowMs - row.observedAtMs > approval.maxReadAgeMs) fail("ERP_PRICE_UNIT_APPROVAL_REQUIRED");
  if (!positive(quantity) || !Number.isSafeInteger(row.PRO_ESTOQUE) || row.PRO_ESTOQUE < 0) fail("ERP_BALANCE_OR_QUANTITY_REJECTED");
  const selected = moneyCents(row[approval.selectedPriceColumn]);
  if (selected % approval.priceDivisor !== 0) fail("ERP_PRICE_ROUNDING_UNQUALIFIED");
  const unitPriceCents = selected / approval.priceDivisor;
  const physicalQuantity = quantity * approval.physicalUnitsPerSale;
  const totalCents = quantity * unitPriceCents;
  if (!positive(unitPriceCents) || !positive(physicalQuantity) || !positive(totalCents)) fail("ERP_QUOTE_OVERFLOW");
  if (physicalQuantity > row.PRO_ESTOQUE) fail("ERP_STOCK_INSUFFICIENT");
  return {schemaVersion: 1, productId: product.id, sourceProductId: approval.sourceProductId,
    currency: "BRL", unitPriceCents, totalCents, quantity, physicalQuantity,
    ruleVersion: approval.ruleVersion, evidenceReference: approval.evidenceReference,
    observedAtMs: row.observedAtMs, commercialRelease: false};
}

// The physical snapshot is already NET of ERP RESERVE. Firestore reservations
// are not deducted again. This helper cannot authorize a stock projection.
function netPhysicalAvailability(balance) {
  if (!Number.isSafeInteger(balance) || balance < 0) fail("ERP_BALANCE_UNVERIFIED");
  return balance;
}
module.exports = {moneyCents, prepareQuote, netPhysicalAvailability, normalizeOracleRow};
