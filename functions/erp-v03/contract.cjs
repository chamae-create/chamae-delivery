'use strict';
const {createHash} = require('node:crypto');
const FIELDS = Object.freeze(['eventId', 'storeId', 'orderId', 'chamaeProductId',
  'sourceProductId', 'quantity', 'operation', 'createdAt', 'correlationId',
  'originalReserveEventId', 'originalCommitEventId']);
const MAX_QUANTITY = 1000000000;
class ProtocolError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function validId(value, max = 128) {
  return typeof value === 'string' && value.length <= max && /^[A-Za-z0-9_-]+$/.test(value);
}
function validTimestamp(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}
function validate(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c) ||
      Object.keys(c).length !== FIELDS.length || FIELDS.some(key => !Object.hasOwn(c, key))) {
    throw new ProtocolError('INVALID_CONTRACT');
  }
  for (const key of ['eventId', 'storeId', 'orderId', 'chamaeProductId', 'sourceProductId', 'correlationId']) {
    if (!validId(c[key], key === 'eventId' ? 64 : 128)) throw new ProtocolError('INVALID_IDENTIFIER');
  }
  if (!['RESERVE', 'RELEASE', 'COMMIT', 'RESTOCK'].includes(c.operation)) {
    throw new ProtocolError('INVALID_OPERATION');
  }
  if (!Number.isSafeInteger(c.quantity) || c.quantity < 1 || c.quantity > MAX_QUANTITY) {
    throw new ProtocolError('UNSUPPORTED_QUANTITY');
  }
  if (!validTimestamp(c.createdAt)) throw new ProtocolError('INVALID_CREATED_AT');
  if (c.operation === 'RESERVE' ? c.originalReserveEventId !== null :
    !validId(c.originalReserveEventId, 64) || c.originalReserveEventId === c.eventId) {
    throw new ProtocolError('INVALID_RESERVE_REFERENCE');
  }
  if (c.operation === 'RESTOCK' ? !validId(c.originalCommitEventId, 64) ||
      c.originalCommitEventId === c.eventId || c.originalCommitEventId === c.originalReserveEventId :
      c.originalCommitEventId !== null) throw new ProtocolError('INVALID_COMMIT_REFERENCE');
  return Object.fromEntries(FIELDS.map(key => [key, c[key]]));
}
const digest = value => createHash('sha256').update(value).digest('hex');
function fingerprint(c) { return digest(JSON.stringify(validate(c))); }
function logicalReservationId({storeId, orderId, sourceProductId}) {
  if (![storeId, orderId, sourceProductId].every(value => validId(value))) {
    throw new ProtocolError('INVALID_IDENTIFIER');
  }
  return digest(JSON.stringify([storeId, orderId, sourceProductId]));
}
function groupOrderItems(items) {
  if (!Array.isArray(items) || items.length === 0) throw new ProtocolError('INVALID_ITEMS');
  const grouped = new Map();
  for (const item of items) {
    if (!item || Object.keys(item).length !== 3 || !validId(item.sourceProductId) ||
      !validId(item.chamaeProductId) || !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 || item.quantity > MAX_QUANTITY) throw new ProtocolError('INVALID_ITEMS');
    const prior = grouped.get(item.sourceProductId);
    if (prior && prior.chamaeProductId !== item.chamaeProductId) {
      throw new ProtocolError('PRODUCT_MAPPING_REJECTED');
    }
    const quantity = (prior?.quantity || 0) + item.quantity;
    if (quantity > MAX_QUANTITY) throw new ProtocolError('UNSUPPORTED_QUANTITY');
    grouped.set(item.sourceProductId, {sourceProductId: item.sourceProductId,
      chamaeProductId: item.chamaeProductId, quantity});
  }
  return [...grouped.values()];
}
module.exports = {FIELDS, MAX_QUANTITY, ProtocolError, validate, fingerprint,
  logicalReservationId, groupOrderItems, validId, validTimestamp};
