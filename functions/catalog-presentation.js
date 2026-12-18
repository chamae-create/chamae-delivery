const {createHash} = require("node:crypto");
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {FieldValue} = require("firebase-admin/firestore");
const {authorize} = require("./courier-assignment");
const {isCommerciallyBlocked, categoryReviewRequired} =
    require("./catalog-commercial-policy");

const fields = ["imageUrl", "description", "isOffer", "isActive"];
const fail = (code, message) => { throw new HttpsError(code, message); };

// Only delivery presentation is writable here. ERP identity, category, unit,
// price and physical/reserved stock are never accepted from the browser.
async function updatePresentation(db, request) {
  const actorUid = authorize(request, ["catalog_admin", "superadmin"]);
  const data = request.data;
  if (!data || Array.isArray(data) || typeof data !== "object" ||
      Object.keys(data).some((key) => ![
        "productId", "requestId", "expectedRevision", "changes",
      ].includes(key)) ||
      typeof data.productId !== "string" || !data.productId ||
      data.productId.includes("/") || [".", ".."].includes(data.productId) ||
      Buffer.byteLength(data.productId) > 1500 ||
      typeof data.requestId !== "string" ||
      !/^[A-Za-z0-9_-]{16,100}$/.test(data.requestId) ||
      !Number.isSafeInteger(data.expectedRevision) || data.expectedRevision < 0 ||
      !data.changes || typeof data.changes !== "object" ||
      Array.isArray(data.changes) || Object.keys(data.changes).length === 0 ||
      Object.keys(data.changes).some((key) => !fields.includes(key))) {
    fail("invalid-argument", "Alteração de apresentação inválida.");
  }
  const changes = data.changes;
  for (const key of ["isOffer", "isActive"]) {
    if (key in changes && typeof changes[key] !== "boolean") {
      fail("invalid-argument", "Disponibilidade ou destaque inválido.");
    }
  }
  for (const [key, limit] of [["imageUrl", 200000], ["description", 2000]]) {
    if (key in changes && (typeof changes[key] !== "string" ||
        changes[key].length > limit)) {
      fail("invalid-argument", "Texto de apresentação inválido.");
    }
  }
  if (changes.imageUrl?.startsWith("data:image/jpeg;base64,")) {
    const encoded = changes.imageUrl.slice("data:image/jpeg;base64,".length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
        encoded.length % 4 !== 0 ||
        !Buffer.from(encoded, "base64").subarray(0, 3)
            .equals(Buffer.from([0xff, 0xd8, 0xff]))) {
      fail("invalid-argument", "Imagem JPEG inválida.");
    }
  } else if (changes.imageUrl) {
    let url;
    try { url = new URL(changes.imageUrl); } catch (_) {
      fail("invalid-argument", "URL de imagem inválida.");
    }
    if (changes.imageUrl.length > 4096 || url.protocol !== "https:" || url.username || url.password) {
      fail("invalid-argument", "Use uma imagem HTTPS sem credenciais.");
    }
  }
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const fingerprint = digest(JSON.stringify([data.productId,
    data.expectedRevision, fields.map((key) => [key, changes[key] ?? null])]));
  const auditRef = db.doc(`catalogPresentationAudit/${digest(
      JSON.stringify([actorUid, data.requestId]))}`);
  const ref = db.doc(`products/${data.productId}`);
  return db.runTransaction(async (tx) => {
    const audit = await tx.get(auditRef);
    if (audit.exists) {
      if (audit.data().fingerprint !== fingerprint) {
        fail("already-exists", "Solicitação já utilizada para outra alteração.");
      }
      return {ok: true, revision: audit.data().revision, replayed: true};
    }
    const snapshot = await tx.get(ref);
    if (!snapshot.exists) fail("not-found", "Produto não encontrado no catálogo.");
    const product = snapshot.data();
    const revision = product.presentationRevision ?? 0;
    if (!Number.isSafeInteger(revision) || revision < 0 ||
        revision >= Number.MAX_SAFE_INTEGER) {
      fail("failed-precondition", "Revisão de apresentação inválida.");
    }
    if (revision !== data.expectedRevision) {
      fail("aborted", "Produto alterado em outra estação. Atualize o catálogo.");
    }
    // Document identity overrides any mutable id field. Recheck the latest ERP
    // snapshot in this same transaction; never lift an existing commercial block.
    if (changes.isActive === true && (
      isCommerciallyBlocked({...product, id: snapshot.id}) ||
      categoryReviewRequired(product) ||
      typeof product.stock !== "number" || !Number.isFinite(product.stock) ||
      product.stock <= 0)) {
      fail("failed-precondition", "Produto bloqueado, sem classificação ou sem estoque disponível.");
    }
    const before = Object.fromEntries(Object.keys(changes)
        .map((key) => [key, product[key] ?? null]));
    tx.update(ref, {...changes, presentationRevision: revision + 1,
      presentationUpdatedAt: FieldValue.serverTimestamp(),
      presentationUpdatedBy: actorUid});
    tx.create(auditRef, {actorUid, productId: snapshot.id, fingerprint,
      revision: revision + 1, before, after: changes,
      createdAt: FieldValue.serverTimestamp()});
    return {ok: true, revision: revision + 1, replayed: false};
  });
}

function createCatalogPresentation(db) {
  return onCall({region: "southamerica-east1", maxInstances: 5},
      (request) => updatePresentation(db, request));
}

module.exports = {updatePresentation, createCatalogPresentation};
