"use strict";

const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {FieldValue, Timestamp} = require("firebase-admin/firestore");
const {isCancelled, recordCancelledPayment} = require("./order-cancellation-state");

const PIX_EXPIRATION_DURATION = "PT5M";
const PIX_EXPIRATION_MS = 5 * 60 * 1000;
const PIX_EXPIRATION_GRACE_MS = 30 * 1000;

const MP_API_BASE = "https://api.mercadopago.com/v1/orders";
const VALID_ORDER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Converte Timestamp/Date/ISO/epoch para milissegundos ou null.
 * @param {*} value Valor de data.
 * @return {?number} Epoch em ms.
 */
function toMillis(value) {
  if (value == null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value.toMillis === "function") {
    const ms = value.toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value.toDate === "function") {
    const ms = value.toDate().getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "object") {
    const sec = typeof value._seconds === "number" ? value._seconds :
      (typeof value.seconds === "number" ? value.seconds : null);
    const nano = typeof value._nanoseconds === "number" ? value._nanoseconds :
      (typeof value.nanoseconds === "number" ? value.nanoseconds : 0);
    if (sec != null && Number.isFinite(sec)) {
      return sec * 1000 + Math.floor(nano / 1e6);
    }
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Calcula o Timestamp oficial de expiração (5 min) para o QR PIX.
 * Usa `date_of_expiration` da resposta do Mercado Pago se estiver dentro de
 * uma janela coerente (1..10 min); caso contrário aplica exatamente now + 5 min.
 * @param {Object} mpData Resposta da criação de order no Mercado Pago.
 * @param {number} [nowMs=Date.now()] Relógio de referência.
 * @return {Timestamp} Timestamp Firestore de expiração.
 */
function computePixExpiresAt(mpData, nowMs = Date.now()) {
  const pagamento = mpData?.transactions?.payments?.[0] || {};
  const candidates = [
    pagamento.date_of_expiration,
    pagamento.payment_method?.date_of_expiration,
    mpData?.date_of_expiration,
  ];
  for (const candidate of candidates) {
    const parsed = toMillis(candidate);
    if (parsed != null &&
        parsed >= nowMs + 60 * 1000 &&
        parsed <= nowMs + 10 * 60 * 1000) {
      return Timestamp.fromMillis(parsed);
    }
  }
  return Timestamp.fromMillis(nowMs + PIX_EXPIRATION_MS);
}

/**
 * Resolve o instante de expiração (ms) de um pedido PIX salvo no Firestore.
 * @param {Object} order Documento do pedido.
 * @return {?number} Epoch ms de expiração.
 */
function resolveOrderPixExpiresAtMs(order) {
  const explicit = toMillis(order?.pixExpiresAt);
  if (explicit != null) return explicit;
  const created = toMillis(order?.mercadoPagoCreatedAt) ?? toMillis(order?.createdAt);
  if (created != null) return created + PIX_EXPIRATION_MS;
  return null;
}

/**
 * Verifica se a resposta da API de Orders do Mercado Pago indica pagamento aprovado.
 * @param {Object} mpOrder Objeto retornado por GET /v1/orders/{id}.
 * @return {boolean} True quando o PIX foi creditado.
 */
function isMpOrderPaid(mpOrder) {
  if (!mpOrder || typeof mpOrder !== "object") return false;
  if (mpOrder.status !== "processed" || mpOrder.status_detail !== "accredited") {
    return false;
  }
  const payment = mpOrder.transactions?.payments?.[0];
  if (payment?.status && payment.status !== "processed") {
    return false;
  }
  return true;
}

/**
 * Verifica se a order no Mercado Pago já está em estado terminal não-pago.
 * @param {Object} mpOrder Objeto retornado por GET /v1/orders/{id}.
 * @return {boolean} True quando cancelada/expirada/falhada.
 */
function isMpOrderTerminalUnpaid(mpOrder) {
  if (!mpOrder || typeof mpOrder !== "object") return false;
  const status = String(mpOrder.status || "").toLowerCase();
  const detail = String(mpOrder.status_detail || "").toLowerCase();
  return ["canceled", "cancelled", "expired"].includes(status) ||
    (status === "failed" && detail === "expired");
}

/**
 * Consulta GET /v1/orders/{mpOrderId} no Mercado Pago.
 * @param {string} mpOrderId ID da order no Mercado Pago.
 * @param {string} mpToken Access Token real.
 * @param {Function} [fetchImpl=fetch] Implementação de fetch.
 * @return {Promise<{ok: boolean, status: number, data: ?Object}>} Resultado.
 */
async function fetchMercadoPagoOrder(mpOrderId, mpToken, fetchImpl = fetch) {
  const url = `${MP_API_BASE}/${encodeURIComponent(String(mpOrderId))}`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: {
      "Authorization": `Bearer ${mpToken}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(15000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }
  return {ok: res.ok, status: res.status, data};
}

/**
 * Cancela uma order em aberto no Mercado Pago (POST /v1/orders/{id}/cancel).
 * @param {string} mpOrderId ID da order no Mercado Pago.
 * @param {string} mpToken Access Token real.
 * @param {string} idempotencyKey Chave determinística de idempotência.
 * @param {Function} [fetchImpl=fetch] Implementação de fetch.
 * @return {Promise<{ok: boolean, status: number, data: ?Object}>} Resultado.
 */
async function cancelMercadoPagoOrder(mpOrderId, mpToken, idempotencyKey, fetchImpl = fetch) {
  const url = `${MP_API_BASE}/${encodeURIComponent(String(mpOrderId))}/cancel`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${mpToken}`,
      "Content-Type": "application/json",
      "X-Idempotency-Key": idempotencyKey,
    },
    signal: AbortSignal.timeout(15000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }
  return {ok: res.ok, status: res.status, data};
}

/**
 * Dispara o estorno total de uma order paga no Mercado Pago (POST /v1/orders/{id}/refund).
 * @param {string} mpOrderId ID da order no Mercado Pago.
 * @param {string} mpToken Access Token real.
 * @param {string} idempotencyKey Chave determinística de idempotência.
 * @param {Function} [fetchImpl=fetch] Implementação de fetch.
 * @return {Promise<{ok: boolean, status: number, data: ?Object, refundId: ?string}>} Resultado.
 */
async function refundMercadoPagoOrder(mpOrderId, mpToken, idempotencyKey, fetchImpl = fetch) {
  const url = `${MP_API_BASE}/${encodeURIComponent(String(mpOrderId))}/refund`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${mpToken}`,
      "Content-Type": "application/json",
      "X-Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(15000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }
  const refundId = extractRefundId(data, mpOrderId);
  return {ok: res.ok, status: res.status, data, refundId};
}

/**
 * Extrai o identificador de comprovante/estorno da resposta do Mercado Pago.
 * @param {?Object} data Payload de resposta do endpoint /refund.
 * @param {string} fallbackOrderId ID da order como fallback seguro.
 * @return {?string} ID do estorno.
 */
function extractRefundId(data, fallbackOrderId) {
  if (!data || typeof data !== "object") return null;
  const fromRefunds = data.transactions?.refunds?.[0]?.id;
  if (typeof fromRefunds === "string" && fromRefunds.trim()) return fromRefunds.trim();
  const fromPayments = data.transactions?.payments?.[0]?.refunds?.[0]?.id;
  if (typeof fromPayments === "string" && fromPayments.trim()) return fromPayments.trim();
  if (typeof data.refund_id === "string" && data.refund_id.trim()) return data.refund_id.trim();
  if (typeof data.id === "string" && data.id.trim()) return data.id.trim();
  return fallbackOrderId || null;
}

/** Resolve display fields without reopening a cancelled or advanced order. */
function paidPixAttendanceFields(order, financial, stockReady) {
  const fields = {};
  const storeId = [financial?.storeId, order.storeId]
      .find((id) => typeof id === "string" && VALID_ORDER_ID_RE.test(id)) ||
      "pitstop-v8";
  if (order.storeId !== storeId) fields.storeId = storeId;
  if (!(order.createdAt instanceof Timestamp)) {
    const original = toMillis(order.createdAt);
    fields.createdAt = original != null && original > 0 && original <= Date.now() ?
      Timestamp.fromMillis(original) : FieldValue.serverTimestamp();
  }
  const status = String(order.status ?? "").trim().toLowerCase();
  if (["", "aguardando pagamento", "pending", "novo"].includes(status)) {
    const target = stockReady ? "Novo" : "Revisão de estoque";
    if (order.status !== target) fields.status = target;
  }
  return fields;
}

/**
 * Confirma um pedido PIX pago no Firestore de forma transacional e idempotente.
 * Utilizado tanto na reconciliação de expiração (pagamento nos segundos finais)
 * quanto em consultas diretas ao Mercado Pago.
 * @param {Object} db Instância Firestore Admin.
 * @param {string} orderId Documento em orders/{orderId}.
 * @param {Object} mpOrder Resposta oficial do GET /v1/orders/{id}.
 * @param {string} origemValidacao Origem da confirmação.
 * @param {Object} helpers Helpers compartilhados de index.js.
 * @return {Promise<{confirmed: boolean, alreadyPaid?: boolean, stockProcessed?: boolean}>}
 */
async function confirmPaidPixOrderFromProvider(db, orderId, mpOrder, origemValidacao, helpers) {
  const mpOrderId = mpOrder?.id ? String(mpOrder.id) : "";
  const totalAmount = Number(mpOrder?.total_amount);
  const pagamento = mpOrder?.transactions?.payments?.[0] || {};
  const paymentMethod = pagamento.payment_method || {};
  const paymentMethodId = String(paymentMethod.id || "").toLowerCase();
  const paymentMethodType = String(paymentMethod.type || "").toLowerCase();
  if (!isMpOrderPaid(mpOrder) || !mpOrderId ||
      (mpOrder.external_reference != null && mpOrder.external_reference !== orderId) ||
      (mpOrder.processing_mode && mpOrder.processing_mode !== "automatic") ||
      paymentMethodId !== "pix" || paymentMethodType !== "bank_transfer") {
    return {confirmed: false};
  }
  const orderRef = db.collection("orders").doc(orderId);
  const outcome = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) return {confirmed: false};
    const pedido = snapshot.data() || {};
    const orderIdSalvo = pedido.mercadoPagoOrderId ? String(pedido.mercadoPagoOrderId) : "";
    if (!orderIdSalvo || orderIdSalvo !== mpOrderId || pedido.splitPayment === true) {
      return {confirmed: false};
    }
    const financeiroSnapshot = await transaction.get(
        db.collection("orderFinancials").doc(orderId),
    );
    const financeiroSalvo = financeiroSnapshot.exists ? financeiroSnapshot.data() : null;
    if (financeiroSalvo) {
      helpers.checkFinancial(pedido, financeiroSalvo);
    }
    const valorEsperado = financeiroSalvo ?
      financeiroSalvo.totalBRL : Number(pedido.mercadoPagoAmountBRL);
    if (!Number.isFinite(valorEsperado) || valorEsperado <= 0 ||
        !Number.isFinite(totalAmount) ||
        Math.round(valorEsperado * 100) !== Math.round(totalAmount * 100)) {
      return {confirmed: false};
    }
    if (pedido.paymentStatus === "Pago") {
      if (!isCancelled(pedido)) {
        const fields = paidPixAttendanceFields(
            pedido, financeiroSalvo, pedido.stockProcessed === true);
        if (Object.keys(fields).length) transaction.update(orderRef, fields);
      }
      return {confirmed: true, alreadyPaid: true, stockProcessed: pedido.stockProcessed === true};
    }
    if (isCancelled(pedido)) {
      await recordCancelledPayment(transaction, db, orderRef, pedido, {
        mercadoPagoOrderId: mpOrderId,
        mercadoPagoPaymentId: pagamento.id || null,
        mercadoPagoStatus: mpOrder.status || null,
        mercadoPagoStatusDetail: mpOrder.status_detail || null,
        mercadoPagoPaymentStatus: pagamento.status || null,
        paidAt: FieldValue.serverTimestamp(),
        mercadoPagoConfirmedAt: FieldValue.serverTimestamp(),
        paymentConfirmedBy: origemValidacao,
      }, financeiroSalvo);
      return {confirmed: false, lateAfterCancel: true};
    }

    const itens = helpers.groupStockItems(pedido.itemsList);
    const erpPayment = helpers.erp && helpers.erp.isPlan(financeiroSalvo);
    if (erpPayment) {
      await helpers.erp.requestTransitionInTx(transaction, orderRef, pedido, financeiroSalvo, "commit");
    }
    const itensValidados = [];
    let estoquePodeSerProcessado = !erpPayment;
    let motivoRevisaoEstoque = erpPayment ? "ERP_COMMIT_PENDING" : null;

    if (!itens || itens.length === 0) {
      estoquePodeSerProcessado = false;
      motivoRevisaoEstoque = itens ? "PEDIDO_SEM_ITENS" : "ITEM_PEDIDO_INVALIDO";
    }
    for (const item of erpPayment ? [] : itens || []) {
      const productRef = db.collection("products").doc(item.id);
      const productSnapshot = await transaction.get(productRef);
      if (!productSnapshot.exists) {
        estoquePodeSerProcessado = false;
        motivoRevisaoEstoque = "PRODUTO_NAO_ENCONTRADO";
        break;
      }
      const product = productSnapshot.data() || {};
      const stockAtual = Number(product.stock);
      const reservadoAtual = Number(product.reservedStock || 0);
      if (!Number.isFinite(stockAtual) || !Number.isFinite(reservadoAtual) ||
          reservadoAtual < 0 || (stockAtual - reservadoAtual) < item.quantity) {
        estoquePodeSerProcessado = false;
        motivoRevisaoEstoque = "ESTOQUE_INSUFICIENTE";
        break;
      }
      itensValidados.push({ref: productRef, quantity: item.quantity});
    }

    const atualizacao = {
      ...(financeiroSalvo ? helpers.orderFinancialFields(pedido, financeiroSalvo) : {}),
      ...paidPixAttendanceFields(pedido, financeiroSalvo, estoquePodeSerProcessado),
      paymentStatus: "Pago",
      mercadoPagoOrderId: mpOrderId,
      mercadoPagoPaymentId: pagamento.id || null,
      mercadoPagoStatus: mpOrder.status || null,
      mercadoPagoStatusDetail: mpOrder.status_detail || null,
      mercadoPagoPaymentStatus: pagamento.status || null,
      mercadoPagoPaymentStatusDetail: pagamento.status_detail || null,
      mercadoPagoConfirmedAt: FieldValue.serverTimestamp(),
      paidAt: FieldValue.serverTimestamp(),
      paymentConfirmedBy: origemValidacao,
      updatedAt: FieldValue.serverTimestamp(),
      stockProcessed: estoquePodeSerProcessado,
      stockProcessingStatus: estoquePodeSerProcessado ? "processed" : "requires_review",
      stockProcessingError: estoquePodeSerProcessado ? null : motivoRevisaoEstoque,
    };

    if (estoquePodeSerProcessado) {
      atualizacao.stockProcessedAt = FieldValue.serverTimestamp();
      atualizacao.stockProcessedBy = "mercado_pago_webhook";
      for (const item of itensValidados) {
        transaction.update(item.ref, {
          stock: FieldValue.increment(-item.quantity),
          salesCount: FieldValue.increment(item.quantity),
        });
      }
    }

    transaction.update(orderRef, atualizacao);
    return {confirmed: true, alreadyPaid: false, stockProcessed: estoquePodeSerProcessado};
  });
  if (outcome.confirmed && helpers.erp) {
    try {
      await helpers.erp.reconcile(orderId);
    } catch (_) {
      // Reconciliação ERP pode ser retomada de forma assíncrona.
    }
  }
  return outcome;
}

/**
 * Libera o lock de customerActiveOrders/{uid} dentro da transação ativa
 * apenas quando o documento ainda aponta para o pedido cancelado.
 * @param {Object} tx Transação Firestore.
 * @param {Object} db Instância Firestore Admin.
 * @param {?string} customerUid UID do cliente.
 * @param {string} orderId ID do pedido sendo encerrado.
 * @param {?Object} activeSnap Snapshot previamente lido na transação.
 */
function clearCustomerActiveOrderInTx(tx, db, customerUid, orderId, activeSnap) {
  if (!customerUid) return;
  const activeRef = db.collection("customerActiveOrders").doc(customerUid);
  const current = activeSnap && activeSnap.exists ? activeSnap.data() : null;
  if (!current || current.orderId === orderId) {
    tx.set(activeRef, {
      customerUid,
      orderId: null,
      friendlyId: null,
      status: "Cancelado",
      active: false,
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
  }
}

/**
 * Verifica um pedido PIX pendente e encerra por expiração (cancelReason: "pix_expired")
 * após a margem de segurança (~30s), consultando antes o Mercado Pago para não perder
 * pagamentos efetuados nos segundos finais.
 * @param {Object} db Firestore Admin.
 * @param {string} orderId ID do documento em orders/{orderId}.
 * @param {string} mpToken Token de produção do Mercado Pago.
 * @param {Object} helpers Helpers compartilhados de index.js.
 * @param {Object} [options] Opções (relógio e fetch para testes).
 * @return {Promise<Object>} Resultado da verificação.
 */
async function expirePixOrderIfDue(db, orderId, mpToken, helpers, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const fetchImpl = options.fetchImpl || fetch;
  const orderRef = db.collection("orders").doc(orderId);
  const initialSnap = await orderRef.get();
  if (!initialSnap.exists) return {orderId, action: "not_found"};

  const initialOrder = initialSnap.data() || {};
  if (isCancelled(initialOrder)) {
    return {orderId, action: "already_cancelled", status: initialOrder.status};
  }
  if (initialOrder.paymentStatus === "Pago") {
    return {orderId, action: "already_paid", status: initialOrder.status};
  }
  if (initialOrder.pixRequested !== true || initialOrder.status !== "Aguardando pagamento") {
    return {orderId, action: "not_waiting_pix", status: initialOrder.status};
  }

  const expiresAtMs = resolveOrderPixExpiresAtMs(initialOrder);
  if (expiresAtMs == null) {
    return {orderId, action: "no_expiration_timestamp"};
  }

  const dueAtMs = expiresAtMs + PIX_EXPIRATION_GRACE_MS;
  const mpOrderId = typeof initialOrder.mercadoPagoOrderId === "string" ?
    initialOrder.mercadoPagoOrderId.trim() : "";

  let mpFinalStatus = "expired";
  let mpFinalDetail = "expired";
  let providerAlreadyTerminal = false;

  if (mpOrderId && mpToken) {
    // Sempre consulta GET /v1/orders/{mpOrderId} antes de cancelar.
    const lookup = await fetchMercadoPagoOrder(mpOrderId, mpToken, fetchImpl);
    if (lookup.ok && lookup.data) {
      if (isMpOrderPaid(lookup.data)) {
        const paidResult = await confirmPaidPixOrderFromProvider(
            db, orderId, lookup.data, "pix_expiration_reconciliation", helpers);
        return {orderId, action: "confirmed_late_payment", ...paidResult};
      }
      if (isMpOrderTerminalUnpaid(lookup.data)) {
        providerAlreadyTerminal = true;
        mpFinalStatus = lookup.data.status || "expired";
        mpFinalDetail = lookup.data.status_detail || "expired";
      }
    } else if (!lookup.ok && lookup.status >= 500) {
      // Falha temporária do Mercado Pago: aguardar próxima execução segura.
      return {orderId, action: "retry_provider_unavailable", httpStatus: lookup.status};
    }

    if (!providerAlreadyTerminal && nowMs < dueAtMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((dueAtMs - nowMs) / 1000));
      return {
        orderId,
        action: "within_grace_window",
        expiresAtMs,
        retryAfterSeconds,
      };
    }

    if (!providerAlreadyTerminal) {
      const cancelRes = await cancelMercadoPagoOrder(
          mpOrderId, mpToken, `pix-expire-cancel-${orderId}`, fetchImpl);
      if (cancelRes.ok && cancelRes.data) {
        mpFinalStatus = cancelRes.data.status || "canceled";
        mpFinalDetail = cancelRes.data.status_detail || "expired";
      } else {
        // Re-consulta para detectar pagamento aprovado exatamente na virada.
        const recheck = await fetchMercadoPagoOrder(mpOrderId, mpToken, fetchImpl);
        if (recheck.ok && recheck.data && isMpOrderPaid(recheck.data)) {
          const paidResult = await confirmPaidPixOrderFromProvider(
              db, orderId, recheck.data, "pix_expiration_reconciliation", helpers);
          return {orderId, action: "confirmed_late_payment", ...paidResult};
        }
        if (recheck.ok && recheck.data && isMpOrderTerminalUnpaid(recheck.data)) {
          mpFinalStatus = recheck.data.status || "expired";
          mpFinalDetail = recheck.data.status_detail || "expired";
        } else if (cancelRes.status >= 500) {
          return {orderId, action: "retry_cancel_failed", httpStatus: cancelRes.status};
        }
      }
    }
  } else if (nowMs < dueAtMs) {
    const retryAfterSeconds = Math.max(1, Math.ceil((dueAtMs - nowMs) / 1000));
    return {orderId, action: "within_grace_window", expiresAtMs, retryAfterSeconds};
  }

  // Encerramento transacional seguro no Firestore + devolução de estoque + liberação de lock.
  const txResult = await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) return {action: "not_found"};
    const order = snap.data() || {};
    if (isCancelled(order)) return {action: "already_cancelled"};
    if (order.paymentStatus === "Pago") return {action: "already_paid"};
    if (order.status !== "Aguardando pagamento") {
      return {action: "status_changed", status: order.status};
    }

    const uid = typeof order.customerUid === "string" ? order.customerUid.trim() : "";
    const activeSnap = uid ? await tx.get(db.collection("customerActiveOrders").doc(uid)) : null;
    const financialSnap = await tx.get(db.collection("orderFinancials").doc(orderId));
    const financial = financialSnap.exists ? financialSnap.data() : null;
    const erpPlan = Boolean(helpers.erp && helpers.erp.isPlan(financial));

    const itens = helpers.groupStockItems(order.itemsList) || [];
    const productReads = [];
    const needsReservationRelease = !erpPlan && order.stockReservationStatus === "reserved";
    const needsStockRestock = !erpPlan && order.stockProcessed === true && order.stockRestoredOnCancel !== true;
    if (needsReservationRelease || needsStockRestock) {
      for (const item of itens) {
        const prodRef = db.collection("products").doc(item.id);
        const prodSnap = await tx.get(prodRef);
        if (prodSnap.exists) {
          productReads.push({ref: prodRef, data: prodSnap.data() || {}, quantity: item.quantity});
        }
      }
    }

    let stockAction = "none";
    if (erpPlan) {
      const transition = await helpers.erp.requestTransitionInTx(tx, orderRef, order, financial, "cancel");
      stockAction = transition?.stockAction || "erp_cancel_pending";
    } else if (needsReservationRelease) {
      for (const prod of productReads) {
        const reserved = Number(prod.data.reservedStock || 0);
        tx.update(prod.ref, {reservedStock: Math.max(0, reserved - prod.quantity)});
      }
      stockAction = "release_local_reservation";
    } else if (needsStockRestock) {
      for (const prod of productReads) {
        const currentStock = Number(prod.data.stock || 0);
        const currentSales = Number(prod.data.salesCount || 0);
        tx.update(prod.ref, {
          stock: currentStock + prod.quantity,
          salesCount: Math.max(0, currentSales - prod.quantity),
        });
      }
      stockAction = "restock_local_on_pix_expiration";
    }

    const stamp = FieldValue.serverTimestamp();
    const orderPatch = {
      status: "Cancelado",
      paymentStatus: "Cancelado",
      cancellationStatus: "cancelled",
      cancelReason: "pix_expired",
      canceledBy: "system_pix_expiration",
      canceledAt: stamp,
      cancelledAt: stamp,
      mercadoPagoStatus: mpFinalStatus,
      mercadoPagoStatusDetail: mpFinalDetail,
      compensationStatus: erpPlan ? "required" : "not_required",
      updatedAt: stamp,
      ...(needsReservationRelease ? {
        stockReservationStatus: "released",
        stockReservationError: null,
        stockReleasedAt: stamp,
        stockReleasedBy: "pix_expiration",
      } : {}),
      ...(needsStockRestock ? {
        stockRestoredOnCancel: true,
        stockRestoredAt: stamp,
        stockRestoredBy: "pix_expiration",
      } : {}),
    };

    tx.update(orderRef, orderPatch);
    clearCustomerActiveOrderInTx(tx, db, uid, orderId, activeSnap);
    tx.set(db.collection("orderCancellations").doc(orderId), {
      schemaVersion: 1,
      orderId,
      actorUid: "system_pix_expiration",
      canceledBy: "system_pix_expiration",
      reason: "pix_expired",
      previousStatus: order.status,
      previousPaymentStatus: order.paymentStatus || null,
      nextStatus: "Cancelado",
      stockAction,
      financialAction: "none",
      createdAt: stamp,
    }, {merge: true});
    return {action: "expired_and_cancelled", stockAction};
  });

  if (helpers.erp) {
    try {
      await helpers.erp.reconcile(orderId);
    } catch (_) {
      // Reconciliação ERP pode ser retomada de forma assíncrona.
    }
  }
  return {orderId, ...txResult};
}

/**
 * Varredura agendada de pedidos PIX expirados (executada a cada 1 minuto).
 * Consulta single-field `status == "Aguardando pagamento"` (sem necessidade de índice composto).
 * @param {Object} db Firestore Admin.
 * @param {string} mpToken Token de produção do Mercado Pago.
 * @param {Object} helpers Helpers compartilhados de index.js.
 * @param {Object} [options] Opções de execução.
 * @return {Promise<Object>} Resumo da execução.
 */
async function scanAndExpirePixOrders(db, mpToken, helpers, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const snap = await db.collection("orders")
      .where("status", "==", "Aguardando pagamento")
      .limit(50)
      .get();

  const summary = {scanned: snap.size, cancelled: 0, confirmedPaid: 0, skipped: 0, errors: 0};
  for (const doc of snap.docs) {
    const data = doc.data() || {};
    if (data.pixRequested !== true || data.paymentStatus === "Pago") {
      summary.skipped++;
      continue;
    }
    const expiresAtMs = resolveOrderPixExpiresAtMs(data);
    if (expiresAtMs == null || nowMs < expiresAtMs + PIX_EXPIRATION_GRACE_MS) {
      summary.skipped++;
      continue;
    }
    try {
      const res = await expirePixOrderIfDue(db, doc.id, mpToken, helpers, {
        nowMs,
        fetchImpl: options.fetchImpl,
      });
      if (res.action === "expired_and_cancelled") summary.cancelled++;
      else if (res.action === "confirmed_late_payment") summary.confirmedPaid++;
      else summary.skipped++;
    } catch (error) {
      summary.errors++;
      console.error("Falha ao processar expiração PIX.", {
        orderId: doc.id,
        erro: error.message,
      });
    }
  }
  if (summary.cancelled > 0 || summary.confirmedPaid > 0 || summary.errors > 0) {
    console.log("Varredura de expiração PIX concluída.", summary);
  }
  return summary;
}

/**
 * Cancelamento pelo próprio cliente antes do aceite da loja no Kanban.
 *
 * Regras transacionais no servidor:
 *  a) PIX ainda não pago (`status == "Aguardando pagamento"` ou `paymentStatus`
 *     aguardando pagamento/confirmação): cancela no MP, libera eventual reserva,
 *     limpa `customerActiveOrders/{uid}` e marca `Cancelado` (`canceledBy: "customer"`).
 *  b) `status == "Novo"` (aguardando aceite da loja): devolve estoque/reserva,
 *     limpa `customerActiveOrders/{uid}`, marca `Cancelado` (`canceledBy: "customer"`)
 *     e, se `paymentStatus == "Pago"` (PIX), dispara estorno automático na API do MP
 *     gravando comprovante/ID do estorno.
 *  c) Qualquer status posterior ao aceite (`Em Separação`, `Em preparo`, `Aguardando Retirada`,
 *     `Saiu para Entrega`, `Despachado`, `Concluído`, `Entregue`): rejeita com erro claro.
 *
 * @param {Object} db Firestore Admin.
 * @param {Object} request Callable request autenticado.
 * @param {string} mpToken Token de produção do Mercado Pago.
 * @param {Object} helpers Helpers compartilhados de index.js.
 * @param {Object} [options] Opções (fetch para testes).
 * @return {Promise<Object>} Resultado do cancelamento/estorno.
 */
async function cancelOrderByCustomer(db, request, mpToken, helpers, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Faça login novamente para cancelar o pedido.");
  }
  const courierDoc = await db.collection("couriers").doc(uid).get();
  if (courierDoc.exists) {
    throw new HttpsError("permission-denied", "Conta sem permissão para cancelar como cliente.");
  }

  const data = request.data && typeof request.data === "object" ? request.data : {};
  const orderId = typeof data.orderId === "string" ? data.orderId.trim() : "";
  if (!orderId || !VALID_ORDER_ID_RE.test(orderId)) {
    throw new HttpsError("invalid-argument", "Informe o identificador válido do pedido.");
  }
  const customReason = typeof data.reason === "string" ?
    data.reason.trim().slice(0, 200) : "";

  const orderRef = db.collection("orders").doc(orderId);

  // Fase 1: transação atômica serializada com o aceite da loja (chamaeIniciarSeparacaoPedido).
  const txOutcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) {
      throw new HttpsError("not-found", "Pedido não encontrado.");
    }
    const order = snap.data() || {};
    if (order.customerUid !== uid) {
      throw new HttpsError("permission-denied", "Este pedido não pertence à sua conta.");
    }

    // Idempotência: se o cliente já cancelou, retorna o estado salvo.
    if (isCancelled(order)) {
      if (order.canceledBy === "customer" || order.cancelReason === "pix_expired") {
        return {
          alreadyCancelled: true,
          mode: "already_cancelled",
          orderId,
          status: "Cancelado",
          paymentStatus: order.paymentStatus || "Cancelado",
          refundId: order.mercadoPagoRefundId || null,
          refundStatus: order.refundStatus || null,
        };
      }
      throw new HttpsError(
          "failed-precondition",
          "Este pedido já foi cancelado.",
          {reason: "ORDER_ALREADY_CANCELLED"},
      );
    }

    const currentStatus = String(order.status || "").trim();
    const currentPaymentStatus = String(order.paymentStatus || "").trim();
    const isUnpaidPixStatus = currentStatus === "Aguardando pagamento" ||
      (order.pixRequested === true &&
        ["Aguardando pagamento", "Aguardando confirmação"].includes(currentPaymentStatus));
    const isNewAwaitingAcceptance = currentStatus === "Novo";

    if (!isUnpaidPixStatus && !isNewAwaitingAcceptance) {
      throw new HttpsError(
          "failed-precondition",
          "A loja já aceitou este pedido e ele não pode mais ser cancelado pelo aplicativo. Use o chat para falar com a loja.",
          {reason: "ORDER_ALREADY_ACCEPTED", currentStatus},
      );
    }

    const activeSnap = await tx.get(db.collection("customerActiveOrders").doc(uid));
    const financialSnap = await tx.get(db.collection("orderFinancials").doc(orderId));
    const financial = financialSnap.exists ? financialSnap.data() : null;
    const erpPlan = Boolean(helpers.erp && helpers.erp.isPlan(financial));

    const itens = helpers.groupStockItems(order.itemsList) || [];
    const needsReservationRelease = !erpPlan && order.stockReservationStatus === "reserved";
    const needsStockRestock = !erpPlan &&
      order.stockProcessed === true &&
      order.stockRestoredOnCancel !== true;

    const productReads = [];
    if (needsReservationRelease || needsStockRestock) {
      for (const item of itens) {
        const prodRef = db.collection("products").doc(item.id);
        const prodSnap = await tx.get(prodRef);
        if (prodSnap.exists) {
          productReads.push({
            ref: prodRef,
            data: prodSnap.data() || {},
            quantity: item.quantity,
          });
        }
      }
    }

    let stockAction = "none";
    if (erpPlan) {
      const transition = await helpers.erp.requestTransitionInTx(
          tx, orderRef, order, financial, "cancel");
      stockAction = transition?.stockAction || "erp_cancel_pending";
    } else if (needsReservationRelease) {
      for (const prod of productReads) {
        const reserved = Number(prod.data.reservedStock || 0);
        tx.update(prod.ref, {reservedStock: Math.max(0, reserved - prod.quantity)});
      }
      stockAction = "release_local_reservation";
    } else if (needsStockRestock) {
      for (const prod of productReads) {
        const currentStock = Number(prod.data.stock || 0);
        const currentSales = Number(prod.data.salesCount || 0);
        tx.update(prod.ref, {
          stock: currentStock + prod.quantity,
          salesCount: Math.max(0, currentSales - prod.quantity),
        });
      }
      stockAction = "restock_local_customer_cancel";
    }

    const mpOrderId = typeof order.mercadoPagoOrderId === "string" ?
      order.mercadoPagoOrderId.trim() : "";
    const isPaidPix = currentPaymentStatus === "Pago" &&
      (order.paymentMethod === "PIX" || order.pixRequested === true);
    const needsRefund = isPaidPix && mpOrderId.length > 0;

    const stamp = FieldValue.serverTimestamp();
    const cancelReason = customReason ||
      (isUnpaidPixStatus ? "customer_cancelled_before_payment" : "customer_cancelled_before_acceptance");

    const orderPatch = {
      status: "Cancelado",
      paymentStatus: needsRefund ? "Estorno em processamento" : "Cancelado",
      cancellationStatus: "cancelled",
      canceledBy: "customer",
      cancelReason,
      canceledAt: stamp,
      cancelledAt: stamp,
      refundStatus: needsRefund ? "pending" : "not_required",
      compensationStatus: (needsRefund || erpPlan) ? "required" : "not_required",
      updatedAt: stamp,
      ...(needsReservationRelease ? {
        stockReservationStatus: "released",
        stockReservationError: null,
        stockReleasedAt: stamp,
        stockReleasedBy: "customer_cancellation",
      } : {}),
      ...(needsStockRestock ? {
        stockRestoredOnCancel: true,
        stockRestoredAt: stamp,
        stockRestoredBy: "customer_cancellation",
      } : {}),
    };

    tx.update(orderRef, orderPatch);
    clearCustomerActiveOrderInTx(tx, db, uid, orderId, activeSnap);

    tx.set(db.collection("orderCancellations").doc(orderId), {
      schemaVersion: 1,
      orderId,
      actorUid: uid,
      canceledBy: "customer",
      reason: cancelReason,
      previousStatus: currentStatus,
      previousPaymentStatus: currentPaymentStatus || null,
      nextStatus: "Cancelado",
      stockAction,
      financialAction: needsRefund ? "automatic_pix_refund" : "none",
      createdAt: stamp,
    }, {merge: true});

    if (needsRefund) {
      tx.set(db.collection("orderCompensations").doc(orderId), {
        schemaVersion: 1,
        orderId,
        canceledBy: "customer",
        mercadoPagoOrderId: mpOrderId,
        refundStatus: "pending",
        financialAction: "automatic_pix_refund",
        officialTotalBRL: financial?.totalBRL ?? order.totalBRL ?? null,
        stockAction,
        updatedAt: stamp,
      }, {merge: true});
    }

    return {
      alreadyCancelled: false,
      mode: needsRefund ?
        "paid_pix_refund" :
        (isUnpaidPixStatus ? "unpaid_pix" : "delivery_payment_cancel"),
      orderId,
      mpOrderId: mpOrderId || null,
      stockAction,
    };
  });

  if (txOutcome.alreadyCancelled) {
    return {ok: true, ...txOutcome};
  }

  // Fase 2: integração externa com Mercado Pago (fora da transação Firestore).
  let refundId = null;
  let refundStatus = txOutcome.mode === "paid_pix_refund" ? "pending" : "not_required";
  let refunded = false;

  if (txOutcome.mode === "unpaid_pix" && txOutcome.mpOrderId && mpToken) {
    try {
      const cancelRes = await cancelMercadoPagoOrder(
          txOutcome.mpOrderId, mpToken, `customer-cancel-${orderId}`, fetchImpl);
      if (cancelRes.ok) {
        await orderRef.update({
          mercadoPagoStatus: cancelRes.data?.status || "canceled",
          mercadoPagoStatusDetail: cancelRes.data?.status_detail || "canceled_by_customer",
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        // Verifica se o PIX foi liquidado no exato instante antes do cancelamento.
        const check = await fetchMercadoPagoOrder(txOutcome.mpOrderId, mpToken, fetchImpl);
        if (check.ok && check.data && isMpOrderPaid(check.data)) {
          txOutcome.mode = "paid_pix_refund";
          refundStatus = "pending";
        } else {
          await orderRef.update({
            mercadoPagoStatus: check.data?.status || "canceled",
            mercadoPagoStatusDetail: check.data?.status_detail || "canceled_by_customer",
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }
    } catch (error) {
      console.warn("Falha não-bloqueante ao cancelar PIX em aberto no Mercado Pago.", {
        orderId,
        erro: error.message,
      });
    }
  }

  if (txOutcome.mode === "paid_pix_refund" && txOutcome.mpOrderId && mpToken) {
    try {
      const refRes = await refundMercadoPagoOrder(
          txOutcome.mpOrderId, mpToken, `customer-refund-${orderId}`, fetchImpl);
      if (refRes.ok) {
        refunded = true;
        refundId = refRes.refundId;
        refundStatus = "refunded";
        const stamp = FieldValue.serverTimestamp();
        await orderRef.update({
          paymentStatus: "Estornado",
          refundStatus: "refunded",
          mercadoPagoRefundId: refundId,
          mercadoPagoRefundedAt: stamp,
          mercadoPagoStatus: refRes.data?.status || "refunded",
          mercadoPagoStatusDetail: refRes.data?.status_detail || "refunded",
          compensationStatus: "resolved",
          updatedAt: stamp,
        });
        await db.collection("orderCompensations").doc(orderId).set({
          refundStatus: "refunded",
          mercadoPagoRefundId: refundId,
          mercadoPagoRefundedAt: stamp,
          financialAction: "automatic_pix_refund_completed",
          updatedAt: stamp,
        }, {merge: true});
      } else {
        refundStatus = "failed_retry_required";
        const stamp = FieldValue.serverTimestamp();
        console.error("Estorno automático PIX falhou no Mercado Pago.", {
          orderId,
          mpOrderId: txOutcome.mpOrderId,
          httpStatus: refRes.status,
        });
        await orderRef.update({
          refundStatus: "failed_retry_required",
          mercadoPagoRefundErrorHttp: refRes.status,
          compensationStatus: "required",
          updatedAt: stamp,
        });
        await db.collection("orderCompensations").doc(orderId).set({
          refundStatus: "failed_retry_required",
          mercadoPagoRefundErrorHttp: refRes.status,
          updatedAt: stamp,
        }, {merge: true});
      }
    } catch (error) {
      refundStatus = "failed_retry_required";
      const stamp = FieldValue.serverTimestamp();
      console.error("Erro de comunicação ao estornar PIX no Mercado Pago.", {
        orderId,
        erro: error.message,
      });
      await orderRef.update({
        refundStatus: "failed_retry_required",
        compensationStatus: "required",
        updatedAt: stamp,
      });
    }
  }

  if (helpers.erp) {
    try {
      await helpers.erp.reconcile(orderId);
    } catch (_) {
      // Reconciliação ERP pode prosseguir de forma assíncrona.
    }
  }

  return {
    ok: true,
    alreadyCancelled: false,
    orderId,
    status: "Cancelado",
    paymentStatus: refunded ? "Estornado" :
      (refundStatus === "failed_retry_required" || refundStatus === "pending" ?
        "Estorno em processamento" : "Cancelado"),
    refunded,
    refundId,
    refundStatus,
    stockAction: txOutcome.stockAction,
  };
}

/**
 * Cria as Cloud Functions v2 de expiração automática do PIX e cancelamento pelo cliente.
 * @param {Object} db Instância Firestore Admin.
 * @param {Object} config Configuração com secrets e helpers compartilhados.
 * @return {Object} Mapa de funções exportáveis.
 */
function createPixPaymentVerification(db, {mercadoPagoToken, helpers}) {
  return onCall(
        {region: "southamerica-east1", secrets: [mercadoPagoToken], maxInstances: 10},
        async (request) => {
          const uid = request.auth?.uid;
          if (!uid) {
            throw new HttpsError("unauthenticated", "Faça login para verificar o pagamento PIX.");
          }
          const orderId = typeof request.data?.orderId === "string" ?
            request.data.orderId.trim() : "";
          if (!VALID_ORDER_ID_RE.test(orderId)) {
            throw new HttpsError("invalid-argument", "Informe o identificador válido do pedido.");
          }
          const snap = await db.collection("orders").doc(orderId).get();
          if (!snap.exists) throw new HttpsError("not-found", "Pedido não encontrado.");
          const order = snap.data();
          if (order.customerUid !== uid) {
            throw new HttpsError("permission-denied", "Este pedido não pertence à sua conta.");
          }
          if (order.pixRequested !== true || order.splitPayment === true || isCancelled(order)) {
            return {confirmed: false};
          }
          if (order.paymentStatus === "Pago" && order.stockProcessed === true &&
              Object.keys(paidPixAttendanceFields(order, null, true)).length === 0) {
            return {confirmed: true, alreadyPaid: true};
          }
          const providerId = order.mercadoPagoOrderId;
          if (typeof providerId !== "string" || !VALID_ORDER_ID_RE.test(providerId)) return {confirmed: false};
          const lookup = await fetchMercadoPagoOrder(providerId, mercadoPagoToken.value(), fetch);
          if (!lookup.ok) {
            throw new HttpsError("unavailable", "Não foi possível verificar o PIX agora.");
          }
          if (lookup.data?.external_reference !== orderId) return {confirmed: false};
          return confirmPaidPixOrderFromProvider(db, orderId, lookup.data, "app_pix_verification", helpers);
        },
  );
}

function createPixLifecycleFunctions(db, {mercadoPagoToken, helpers}) {
  return {
    chamaeVerificarPix: createPixPaymentVerification(db, {mercadoPagoToken, helpers}),
    chamaeExpirarPedidosPix: onSchedule(
        {
          schedule: "every 1 minutes",
          region: "southamerica-east1",
          secrets: [mercadoPagoToken],
          maxInstances: 2,
        },
        () => scanAndExpirePixOrders(db, mercadoPagoToken.value(), helpers),
    ),
    chamaeVerificarExpiracaoPix: onCall(
        {
          region: "southamerica-east1",
          secrets: [mercadoPagoToken],
          maxInstances: 10,
        },
        async (request) => {
          const uid = request.auth?.uid;
          if (!uid) {
            throw new HttpsError("unauthenticated", "Faça login para verificar o pagamento PIX.");
          }
          const orderId = typeof request.data?.orderId === "string" ?
            request.data.orderId.trim() : "";
          if (!orderId || !VALID_ORDER_ID_RE.test(orderId)) {
            throw new HttpsError("invalid-argument", "Informe o identificador válido do pedido.");
          }
          const snap = await db.collection("orders").doc(orderId).get();
          if (!snap.exists) {
            throw new HttpsError("not-found", "Pedido não encontrado.");
          }
          if (snap.data()?.customerUid !== uid) {
            throw new HttpsError("permission-denied", "Este pedido não pertence à sua conta.");
          }
          return expirePixOrderIfDue(db, orderId, mercadoPagoToken.value(), helpers);
        },
    ),
    chamaeCancelarPedidoCliente: onCall(
        {
          region: "southamerica-east1",
          secrets: [mercadoPagoToken],
          maxInstances: 10,
        },
        (request) => cancelOrderByCustomer(db, request, mercadoPagoToken.value(), helpers),
    ),
  };
}

module.exports = {
  PIX_EXPIRATION_DURATION,
  PIX_EXPIRATION_MS,
  PIX_EXPIRATION_GRACE_MS,
  computePixExpiresAt,
  resolveOrderPixExpiresAtMs,
  isMpOrderPaid,
  isMpOrderTerminalUnpaid,
  confirmPaidPixOrderFromProvider,
  expirePixOrderIfDue,
  scanAndExpirePixOrders,
  cancelOrderByCustomer,
  createPixPaymentVerification,
  createPixLifecycleFunctions,
};
