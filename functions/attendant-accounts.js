"use strict";
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {FieldValue} = require("firebase-admin/firestore");
const {getAuth} = require("firebase-admin/auth");

const options = {region: "southamerica-east1", maxInstances: 5};
const DOMAIN = "atendente.chamae.local";

/** Deterministic slug used in the hidden internal login e-mail.
 * @param {string} name Attendant display name.
 * @return {string} Slug.
 */
function slugify(name) {
  return String(name || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
      .slice(0, 40);
}

/** Only operations admins and superadmins manage attendants.
 * @param {Object} request Callable request.
 * @return {string} Actor UID.
 */
function requireManager(request) {
  const auth = request.auth;
  const roles = auth && auth.token && auth.token.roles;
  if (!auth || (auth.token.firebase || {}).sign_in_provider === "anonymous" ||
      !Array.isArray(roles) ||
      !roles.some((r) => ["operations_admin", "superadmin"].includes(r))) {
    throw new HttpsError("permission-denied", "Ação não autorizada.");
  }
  return auth.uid;
}

/** Validates name/password.
 * @param {*} name Name.
 * @param {*} password Password.
 * @param {boolean} needPassword Password required.
 * @return {string} Slug.
 */
function validate(name, password, needPassword) {
  const slug = slugify(name);
  if (typeof name !== "string" || name.trim().length < 2 ||
      name.trim().length > 60 || !slug) {
    throw new HttpsError("invalid-argument", "Informe um nome válido.");
  }
  if (needPassword && (typeof password !== "string" || password.length < 6 ||
      password.length > 128)) {
    throw new HttpsError("invalid-argument", "Senha de 6 a 128 caracteres.");
  }
  return slug;
}

/** Builds attendant callables.
 * @param {Object} db Firestore.
 * @return {Object} Exports.
 */
function createAttendantAccounts(db) {
  const claims = (name) => ({roles: ["attendant"], role: "attendant",
    attendantName: name});
  return {
    chamaeListarAtendentes: onCall(options, async (request) => {
      requireManager(request);
      const snap = await db.collection("attendants").limit(200).get();
      return {attendants: snap.docs.map((d) => ({uid: d.id,
        name: d.data().name, active: d.data().active !== false}))};
    }),
    chamaeCriarAtendente: onCall(options, async (request) => {
      const actor = requireManager(request);
      const {name, password} = request.data || {};
      const slug = validate(name, password, true);
      const email = `${slug}@${DOMAIN}`;
      let user;
      try {
        user = await getAuth().createUser({email, password,
          displayName: name.trim(), emailVerified: true});
      } catch (e) {
        if (e.code === "auth/email-already-exists") {
          throw new HttpsError("already-exists", "Já existe atendente com este nome.");
        }
        throw new HttpsError("internal", "Não foi possível criar o atendente.");
      }
      await getAuth().setCustomUserClaims(user.uid, claims(name.trim()));
      await db.doc(`attendants/${user.uid}`).set({name: name.trim(), slug,
        active: true, createdBy: actor, createdAt: FieldValue.serverTimestamp()});
      return {uid: user.uid, name: name.trim()};
    }),
    chamaeAlterarStatusAtendente: onCall(options, async (request) => {
      requireManager(request);
      const {uid, active} = request.data || {};
      if (typeof uid !== "string" || !uid || typeof active !== "boolean") {
        throw new HttpsError("invalid-argument", "Solicitação inválida.");
      }
      const ref = db.doc(`attendants/${uid}`);
      if (!(await ref.get()).exists) {
        throw new HttpsError("not-found", "Atendente não encontrado.");
      }
      await getAuth().updateUser(uid, {disabled: !active});
      if (!active) await getAuth().revokeRefreshTokens(uid);
      await ref.update({active, updatedAt: FieldValue.serverTimestamp()});
      return {uid, active};
    }),
    chamaeRedefinirSenhaAtendente: onCall(options, async (request) => {
      requireManager(request);
      const {uid, password} = request.data || {};
      if (typeof uid !== "string" || !uid ||
          typeof password !== "string" || password.length < 6 ||
          password.length > 128) {
        throw new HttpsError("invalid-argument", "Senha de 6 a 128 caracteres.");
      }
      if (!(await db.doc(`attendants/${uid}`).get()).exists) {
        throw new HttpsError("not-found", "Atendente não encontrado.");
      }
      await getAuth().updateUser(uid, {password});
      await getAuth().revokeRefreshTokens(uid);
      return {uid, reset: true};
    }),
  };
}

module.exports = {createAttendantAccounts, slugify, DOMAIN};
