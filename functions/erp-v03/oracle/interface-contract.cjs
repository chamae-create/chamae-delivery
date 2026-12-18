'use strict';
// Executable OFFLINE contract only. No Oracle driver, socket, Firebase or credentials.
const {validate,fingerprint,logicalReservationId,validId,validTimestamp}=require('../contract.cjs');
const success=new Set(['OK','ALREADY_RESERVED','ALREADY_RELEASED','ALREADY_COMMITTED','ALREADY_RESTOCKED']);
const codes=new Set([...success,'INSUFFICIENT_STOCK','INVALID_TRANSITION','COMMIT_REQUIRED',
  'PRODUCT_NOT_FOUND','PRODUCT_MAPPING_REJECTED','UNKNOWN_STOCK','UNSUPPORTED_BALANCE',
  'RESERVE_NOT_SEEN','RESERVATION_MISMATCH','COMMIT_REFERENCE_MISMATCH','UNSUPPORTED_PRODUCT']);
function request(input){
  const c=validate(input);
  if(!/^[1-9][0-9]*$/.test(c.sourceProductId))throw Error('INVALID_PRO_CODIGO');
  return c;
}
function binds(input){
  const c=request(input);
  return {p_event_id:c.eventId,p_store_id:c.storeId,p_order_id:c.orderId,
    p_chamae_product_id:c.chamaeProductId,p_source_product_id:c.sourceProductId,
    p_quantity:c.quantity,p_operation:c.operation,p_created_at:c.createdAt,
    p_correlation_id:c.correlationId,p_original_reserve_id:c.originalReserveEventId,
    p_original_commit_id:c.originalCommitEventId,p_request_hash:fingerprint(c)};
}
function resultOutcome(code){
  if(code==='OK')return 'applied';
  if(code.startsWith('ALREADY_'))return 'duplicate';
  if(code==='INSUFFICIENT_STOCK')return 'insufficient_stock';
  if(['INVALID_TRANSITION','COMMIT_REQUIRED'].includes(code))return 'invalid_transition';
  if(code==='PRODUCT_NOT_FOUND')return 'product_not_found';
  if(['UNKNOWN_STOCK','UNSUPPORTED_BALANCE','RESERVE_NOT_SEEN'].includes(code))return 'reconciliation_required';
  return 'rejected';
}
function decode(input,row){
  const c=request(input);
  if(!row||Object.keys(row).some(k=>k!==k.toUpperCase()))throw Error('INVALID_ORACLE_ACK');
  const expected={SCHEMA_VERSION:'0.3',EVENT_ID:c.eventId,STORE_ID:c.storeId,ORDER_ID:c.orderId,
    SOURCE_PRODUCT_ID:c.sourceProductId,CHAMAE_PRODUCT_ID:c.chamaeProductId,
    OPERATION:c.operation,QUANTITY:c.quantity,REQUEST_HASH:fingerprint(c),
    LOGICAL_RESERVATION_ID:logicalReservationId(c)};
  if(Object.entries(expected).some(([k,v])=>row[k]!==v)||!codes.has(row.RESULT_CODE)||
      ![0,1].includes(row.RETRYABLE)||![0,1].includes(row.REPLAYED)||![0,1].includes(row.OK)||
      row.OK!==Number(success.has(row.RESULT_CODE))||
      row.RETRYABLE!==Number(row.RESULT_CODE==='RESERVE_NOT_SEEN')||
      row.OUTCOME!==resultOutcome(row.RESULT_CODE)||!validTimestamp(row.PROCESSED_AT)||
      !Number.isSafeInteger(row.RESULT_ATTEMPT)||row.RESULT_ATTEMPT<1)throw Error('INVALID_ORACLE_ACK');
  for(const k of ['CANONICAL_RESERVE_ID','CANONICAL_COMMIT_ID','RESTOCK_EVENT_ID']){
    if(row[k]!==null&&!validId(row[k],64))throw Error('INVALID_ORACLE_ACK');
  }
  const states=new Set([null,'pending','reserved','released','committed','restocked','failed']);
  if(!states.has(row.RESERVATION_STATE)||!states.has(row.PREVIOUS_STATE))throw Error('INVALID_ORACLE_ACK');
  for(const k of ['PREVIOUS_STOCK','PHYSICAL_STOCK']){
    if(row[k]!==null&&(typeof row[k]!=='number'||!Number.isFinite(row[k])||Math.abs(row[k])>Number.MAX_SAFE_INTEGER))throw Error('INVALID_ORACLE_ACK');
  }
  if(row.BRIDGE_EFFECT_SEQUENCE!==null&&(!Number.isSafeInteger(row.BRIDGE_EFFECT_SEQUENCE)||row.BRIDGE_EFFECT_SEQUENCE<0))throw Error('INVALID_ORACLE_ACK');
  if(row.OK){
    const state={RESERVE:'reserved',RELEASE:'released',COMMIT:'committed',RESTOCK:'restocked'}[c.operation];
    if(row.RESERVATION_STATE!==state||!validId(row.CANONICAL_RESERVE_ID,64)||
      (c.operation!=='RESERVE'&&row.CANONICAL_RESERVE_ID!==c.originalReserveEventId)||
      (['COMMIT','RESTOCK'].includes(c.operation)&&!validId(row.CANONICAL_COMMIT_ID,64))||
      (c.operation==='RESTOCK'&&row.CANONICAL_COMMIT_ID!==c.originalCommitEventId)||
      (c.operation==='RESTOCK'&&!validId(row.RESTOCK_EVENT_ID,64)))throw Error('INVALID_ORACLE_ACK');
    if(row.RESULT_CODE==='OK'&&
      ((c.operation==='RESERVE'&&row.CANONICAL_RESERVE_ID!==c.eventId)||
       (c.operation==='COMMIT'&&row.CANONICAL_COMMIT_ID!==c.eventId)||
       (c.operation==='RESTOCK'&&row.RESTOCK_EVENT_ID!==c.eventId)))throw Error('INVALID_ORACLE_ACK');
    if(row.RESULT_CODE.startsWith('ALREADY_')&&row.RESULT_CODE!=='ALREADY_'+{RESERVE:'RESERVED',RELEASE:'RELEASED',COMMIT:'COMMITTED',RESTOCK:'RESTOCKED'}[c.operation])throw Error('INVALID_ORACLE_ACK');
    if(row.RESULT_CODE==='OK'){
      const delta={RESERVE:-c.quantity,RELEASE:c.quantity,COMMIT:0,RESTOCK:c.quantity}[c.operation];
      if(c.operation==='COMMIT'&&row.PREVIOUS_STOCK===null&&row.PHYSICAL_STOCK===null){}else
      if(!Number.isSafeInteger(row.PREVIOUS_STOCK)||!Number.isSafeInteger(row.PHYSICAL_STOCK)||row.PHYSICAL_STOCK!==row.PREVIOUS_STOCK+delta)throw Error('INVALID_ORACLE_ACK');
    }
  }
  return {schemaVersion:'0.3',eventId:c.eventId,fingerprint:row.REQUEST_HASH,
    logicalReservationId:row.LOGICAL_RESERVATION_ID,storeId:c.storeId,orderId:c.orderId,
    sourceProductId:c.sourceProductId,chamaeProductId:c.chamaeProductId,operation:c.operation,quantity:c.quantity,
    ok:row.OK===1,retryable:row.RETRYABLE===1,replayed:row.REPLAYED===1,code:row.RESULT_CODE,
    outcome:row.OK===1&&row.REPLAYED===1?'duplicate':row.OUTCOME,
    previousStock:row.PREVIOUS_STOCK,physicalStock:row.PHYSICAL_STOCK,
    previousState:row.PREVIOUS_STATE,state:row.RESERVATION_STATE,
    originalReserveEventId:row.CANONICAL_RESERVE_ID,originalCommitEventId:row.CANONICAL_COMMIT_ID,
    restockEventId:row.RESTOCK_EVENT_ID,productVersion:row.BRIDGE_EFFECT_SEQUENCE,
    processedAt:row.PROCESSED_AT,attempt:row.RESULT_ATTEMPT,durable:true};
}
function technicalError(number){
  const normalized=Number.isSafeInteger(number)?-Math.abs(number):null;
  const known={[-20001]:'DEDICATED_CLEAN_SESSION_REQUIRED',[-20002]:'INVALID_CONTRACT',
    [-20003]:'EVENT_ID_CONFLICT',[-20004]:'INSTANCE_OR_STORE_CONFIGURATION',
    [-20005]:'INCONSISTENT_PRODUCT',[-20006]:'UNEXPECTED_STOCK_DELTA'};
  const code=known[normalized]||'ORACLE_TECHNICAL_ERROR';
  const rejected=[-20001,-20002,-20003].includes(normalized);
  const stop=[-20004,-20005,-20006].includes(normalized);
  return {kind:'technical_error',ack:null,code,
    outcome:rejected?'rejected':stop?'reconciliation_required':'technical_error',
    uncertain:!rejected,retryable:!rejected&&!stop};
}
// Reference Firebase projection, not a publisher. reservedStockOperational is informational.
function integratedAvailability(physicalStockGrandChef){
  if(physicalStockGrandChef===null)return null;
  if(!Number.isSafeInteger(physicalStockGrandChef))throw Error('UNSUPPORTED_BALANCE');
  return Math.max(physicalStockGrandChef,0);
}
module.exports={request,binds,decode,resultOutcome,technicalError,integratedAvailability};