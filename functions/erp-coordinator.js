"use strict";
// M136 protocol promoted to runtime. Durable storage is supplied by the host;
// no filesystem, Oracle driver or SQL in the protocol itself.
const {randomUUID, createHash} = require("node:crypto");
const contract = require("./erp-v03/contract.cjs");
const oracle = require("./erp-v03/oracle/interface-contract.cjs");
const {restrictedProductIds} = require("./catalog-commercial-registry.json");
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function fail(code, retryable = false) {
  const error = Error(code); error.financeiro = true; error.erpRetryable = retryable; throw error;
}
function validateIntent(input, restockApprovalReference = null) {
  const command = oracle.request(input);
  if (command.operation === "RESERVE" && restrictedProductIds.includes(command.chamaeProductId)) fail("PRODUTO_BLOQUEADO_COMERCIALMENTE");
  if (command.operation === "RESTOCK" && (typeof restockApprovalReference !== "string" ||
      !/^[A-Za-z0-9_./:-]{1,160}$/.test(restockApprovalReference))) fail("SELLABLE_RETURN_APPROVAL_REQUIRED");
  return command;
}
async function reconcileIntent(input, record, ports, save, restockApprovalReference = null) {
  const command = validateIntent(input, restockApprovalReference), fingerprint = contract.fingerprint(command);
  if (!record || record.schemaVersion !== 1 || record.fingerprint !== fingerprint ||
      contract.fingerprint(record.command) !== fingerprint || record.restockApprovalReference !== restockApprovalReference) fail("ERP_INTENT_CONFLICT");
  if (record.status === "acknowledged") return oracle.decode(command, record.row);
  if (record.status !== "uncertain") fail("ERP_INTENT_STATE_CORRUPT");
  let row;
  try {row = await ports.readEvent(command);} catch {fail("ERP_OUTCOME_UNCERTAIN_RETRY_SAME_EVENT", true);}
  let ack = row == null ? null : oracle.decode(command, row);
  // read_event can contain a historical RESERVE_NOT_SEEN. Only that explicit
  // retryable outcome may be re-evaluated, using the SAME immutable event.
  if (!ack || ack.retryable) {
    try {row = await ports.execute(command);} catch {fail("ERP_OUTCOME_UNCERTAIN_RETRY_SAME_EVENT", true);}
    ack = oracle.decode(command, row);
  }
  if (!ack.retryable) await save({...record, status: "acknowledged", row});
  return ack;
}
class FirestoreErpCoordinator {
  constructor(db, ports, now = Date.now) {this.db = db; this.ports = ports; this.now = now;}
  async submit(input, {restockApprovalReference = null} = {}) {
    const command = validateIntent(input, restockApprovalReference), fingerprint = contract.fingerprint(command);
    const ref = this.db.collection("erpEventIntents").doc(digest([command.storeId, command.eventId]));
    const owner = randomUUID();
    const record = await this.db.runTransaction(async tx => {
      const snapshot = await tx.get(ref), old = snapshot.exists ? snapshot.data() : null;
      if (old && (old.fingerprint !== fingerprint || old.restockApprovalReference !== restockApprovalReference)) fail("ERP_INTENT_CONFLICT");
      if (old?.status === "acknowledged") return {record: old, replay: true};
      if (old?.leaseOwner && old.leaseUntilMs > this.now()) fail("ERP_EVENT_BUSY", true);
      const next = old || {schemaVersion: 1, command, fingerprint, status: "uncertain", restockApprovalReference};
      tx.set(ref, {...next, leaseOwner: owner, leaseUntilMs: this.now() + 60000});
      return {record: next, replay: !!old};
    });
    const save = next => this.db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      if (!current || current.leaseOwner !== owner || current.leaseUntilMs < this.now()) fail("ERP_EVENT_LEASE_LOST", true);
      tx.set(ref, {...next, leaseOwner: null, leaseUntilMs: 0});
    });
    const ports = {readEvent: c => this.ports.readEvent(c), execute: c => this.ports.execute(c, {replay: record.replay})};
    try {return await reconcileIntent(command, record.record, ports, save, restockApprovalReference);}
    finally {
      await this.db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data();
        if (current?.leaseOwner === owner) tx.update(ref, {leaseOwner: null, leaseUntilMs: 0});
      });
    }
  }
}
module.exports = {reconcileIntent, validateIntent, FirestoreErpCoordinator, contract, oracle, digest, fail};
