import 'package:flutter/foundation.dart' show kDebugMode;
import 'dart:async';
import 'dart:typed_data';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_storage/firebase_storage.dart';
import 'package:flutter/material.dart';

import '../core/operational_order_id.dart';
import '../core/theme.dart';
import '../data/customer_workspace.dart';
import '../data/order_notifications.dart';
import '../l10n/customer_localizations.dart';
import '../widgets/commerce_components.dart';
import '../widgets/customer_chat_entry.dart';
import '../widgets/customer_feedback.dart';
import '../widgets/customer_journey_map.dart';
import '../widgets/customer_visual.dart';
import '../widgets/delivery_pin_card.dart';
import '../widgets/order_confirmation.dart';
import '../widgets/pix_payment_dialog.dart';
import 'customer_profile_screen.dart';

bool canCustomerCancelOrder(Map<String, dynamic> data) {
  final docId = data['_documentId'];
  if (docId is! String || docId.trim().isEmpty) return false;
  final status = (data['status'] ?? '').toString().trim();
  if (status == 'Aguardando pagamento') return true;
  if (status == 'Novo') return true;
  return false;
}

class TrackingView extends StatefulWidget {
  final String orderId;

  final Stream<Map<String, dynamic>?> orderStream;
  final VoidCallback onBack;
  final VoidCallback? onRetry;
  final bool showConfirmation;
  final Future<Map<String, dynamic>> Function(String orderId)? cancelOrderCall;
  const TrackingView({
    super.key,
    required this.orderId,
    required this.orderStream,
    required this.onBack,
    this.onRetry,
    this.showConfirmation = false,
    this.cancelOrderCall,
  });

  @override
  State<TrackingView> createState() => _TrackingViewState();
}

class _TrackingViewState extends State<TrackingView> {
  bool _confirmationDismissed = false;
  Timer? _unvalidatedTimer;
  bool _unvalidatedEscapeReady = false;
  bool _cancellingAttempt = false;
  bool _cancellingOrder = false;
  String get orderId => widget.orderId;
  VoidCallback get onBack => widget.onBack;
  VoidCallback? get onRetry => widget.onRetry;

  @override
  void initState() {
    super.initState();
    if (Firebase.apps.isNotEmpty) {
      unawaited(FirebaseCustomerPushNotifications.ensureRegisteredSilently());
    }
  }

  @override
  void didUpdateWidget(TrackingView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.orderId != widget.orderId) {
      _confirmationDismissed = false;
      _unvalidatedTimer?.cancel();
      _unvalidatedTimer = null;
      _unvalidatedEscapeReady = false;
    }
  }

  @override
  void dispose() {
    _unvalidatedTimer?.cancel();
    super.dispose();
  }

  bool _shouldShowEscape(bool pendingValidation, Map<String, dynamic> data) {
    if (!pendingValidation) {
      _unvalidatedTimer?.cancel();
      _unvalidatedTimer = null;
      return false;
    }
    if (_unvalidatedEscapeReady) return true;
    final createdAt = data['createdAt'];
    if (createdAt is Timestamp &&
        DateTime.now().difference(createdAt.toDate()) >=
            const Duration(seconds: 30)) {
      return true;
    }
    _unvalidatedTimer ??= Timer(const Duration(seconds: 30), () {
      if (mounted) {
        setState(() => _unvalidatedEscapeReady = true);
      }
    });
    return false;
  }

  Future<void> _cancelUnvalidatedAttempt(Map<String, dynamic> data) async {
    if (_cancellingAttempt) return;
    setState(() => _cancellingAttempt = true);
    try {
      final docId = data['_documentId'];
      if (Firebase.apps.isNotEmpty && docId is String && docId.isNotEmpty) {
        try {
          await FirebaseFunctions.instanceFor(region: 'southamerica-east1')
              .httpsCallable('chamaeDescartarPropostaPedido')
              .call({'orderDocumentId': docId}).timeout(
                  const Duration(seconds: 8));
        } catch (e) {
          if (kDebugMode) debugPrint('Tracking cancel attempt discard non-fatal: $e');
        }
        try {
          await FirebaseCustomerWorkspace()
              .save({'pending': null}).timeout(const Duration(seconds: 6));
        } catch (e) {
          if (kDebugMode) debugPrint('Tracking cancel attempt workspace non-fatal: $e');
        }
      }
      if (!mounted) return;
      onBack();
    } finally {
      if (mounted) setState(() => _cancellingAttempt = false);
    }
  }

  Future<Map<String, dynamic>> _invokeCustomerCancel(String docId) async {
    if (widget.cancelOrderCall != null) {
      return widget.cancelOrderCall!(docId);
    }
    final response = await FirebaseFunctions.instanceFor(
      region: 'southamerica-east1',
    ).httpsCallable('chamaeCancelarPedidoCliente').call<dynamic>({
      'orderId': docId,
    }).timeout(const Duration(seconds: 20));
    final raw = response.data;
    return raw is Map ? Map<String, dynamic>.from(raw) : <String, dynamic>{};
  }

  Future<void> _confirmAndCancelOrder(Map<String, dynamic> data) async {
    if (_cancellingOrder) return;
    final docId = data['_documentId'];
    if (docId is! String || docId.trim().isEmpty) return;

    final isPaidPix = data['paymentStatus'] == 'Pago' &&
        (data['pixRequested'] == true || data['paymentMethod'] == 'PIX');

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const LocalizedText('Cancelar pedido?'),
        content: LocalizedText(
          isPaidPix
              ? 'A loja ainda não aceitou este pedido. Ao cancelar, o estorno do PIX será solicitado automaticamente no Mercado Pago.'
              : 'Tem certeza que deseja cancelar este pedido? Se mudar de ideia, você poderá fazer um novo pedido.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const LocalizedText('Voltar'),
          ),
          TextButton(
            key: const ValueKey('confirm-cancel-order-button'),
            onPressed: () => Navigator.of(ctx).pop(true),
            style: TextButton.styleFrom(foregroundColor: AppColors.error),
            child: const LocalizedText(
              'Confirmar cancelamento',
              style: TextStyle(fontWeight: FontWeight.w700),
            ),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;

    setState(() => _cancellingOrder = true);
    try {
      final result = await _invokeCustomerCancel(docId.trim());
      if (Firebase.apps.isNotEmpty) {
        try {
          await FirebaseCustomerWorkspace()
              .save({'pending': null}).timeout(const Duration(seconds: 6));
        } catch (e) {
          if (kDebugMode) debugPrint('Tracking cancel workspace clear non-fatal: $e');
        }
      }
      if (!mounted) return;
      final refunded = result['refunded'] == true;
      final refundId = result['refundId']?.toString();
      final msg = refunded
          ? 'Pedido cancelado. Estorno PIX confirmado${refundId != null && refundId.isNotEmpty ? ' ($refundId)' : ''}.'
          : isPaidPix
              ? 'Pedido cancelado. Estorno PIX em processamento.'
              : 'Pedido cancelado com sucesso.';
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(msg)),
      );
    } on FirebaseFunctionsException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            e.message ??
                'Não foi possível cancelar o pedido. Confira o status atual.',
          ),
          backgroundColor: AppColors.error,
        ),
      );
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text(
            'Não foi possível cancelar o pedido agora. Tente novamente.',
          ),
          backgroundColor: AppColors.error,
        ),
      );
    } finally {
      if (mounted) setState(() => _cancellingOrder = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: const CommerceAppBar(title: 'Acompanhar pedido'),
      bottomNavigationBar: CommerceRouteNavigation.bar(context, 2),
      body: StreamBuilder<Map<String, dynamic>?>(
        stream: widget.orderStream,
        builder: (context, snapshot) {
          if (snapshot.hasError) {
            return Center(
              child: SingleChildScrollView(
                child: CustomerFeedback(
                  title: 'Não foi possível acompanhar o pedido.',
                  message:
                      'Confira sua conexão e tente novamente. Essa falha não confirma o cancelamento do pedido.',
                  icon: Icons.cloud_off_outlined,
                  onRetry: onRetry,
                ),
              ),
            );
          }
          if (snapshot.connectionState == ConnectionState.waiting) {
            return const Center(
              child: SingleChildScrollView(
                child: CustomerFeedback(
                  title: 'Buscando seu pedido',
                  message: 'Só um instante para conferir as novidades.',
                  loading: true,
                ),
              ),
            );
          }
          final data = snapshot.data;
          if (data == null) {
            return Center(
              child: SingleChildScrollView(
                child: CustomerFeedback(
                  title: 'Pedido indisponível para esta sessão.',
                  message:
                      'Confira se você entrou com a conta usada na compra.',
                  icon: Icons.receipt_long_outlined,
                  onRetry: onRetry,
                ),
              ),
            );
          }

          final status = (data['status'] ?? 'Novo').toString();
          if (widget.showConfirmation &&
              !_confirmationDismissed &&
              canPresentOrderConfirmation(data)) {
            return OrderConfirmationView(
              orderId: orderId,
              data: data,
              statusLabel: customerStatus(status),
              onTrack: () => setState(() => _confirmationDismissed = true),
            );
          }
          final pendingValidation =
              data['financialValidationStatus'] != 'validated' &&
                  ['Novo', 'Aguardando pagamento'].contains(status);
          final needsReview = data['financialValidationStatus'] == 'rejected' ||
              ['Revisão financeira', 'Revisão de estoque'].contains(status);
          final courier = data['courierUid'] is String &&
                  (data['courierUid'] as String).trim().isNotEmpty &&
                  data['courierName'] is String &&
                  (data['courierName'] as String).trim().isNotEmpty
              ? (data['courierName'] as String).trim()
              : [
                  'Novo',
                  'Em Separação',
                  'Aguardando Retirada',
                  'Aguardando pagamento',
                ].contains(status)
                  ? 'Aguardando atribuição'
                  : 'Entregador não informado';
          final address = data['address']?.toString().trim().isNotEmpty == true
              ? data['address'].toString()
              : 'Endereço não informado';
          final total =
              data['totalBRL'] is num && (data['totalBRL'] as num).isFinite
                  ? (data['totalBRL'] as num).toDouble()
                  : null;

          final currentStep = pendingValidation || needsReview
              ? -1
              : switch (status) {
                  'Novo' => 0,
                  'Em Separação' || 'Aguardando Retirada' => 1,
                  'Saiu para Entrega' => 2,
                  'Concluído' => 3,
                  _ => -1,
                };

          return SingleChildScrollView(
            padding: CustomerVisual.pagePadding(context)
                .add(const EdgeInsets.only(top: 10)),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                CommercePageTitle(
                  title: 'Acompanhar pedido',
                  subtitle: 'Confira as etapas da sua entrega.',
                  onBack: onBack,
                  trailing: onRetry == null
                      ? null
                      : IconButton(
                          tooltip: localizedLabel(context, 'Atualizar'),
                          onPressed: onRetry,
                          icon: const Icon(Icons.refresh),
                        ),
                ),
                Semantics(
                  liveRegion: true,
                  child: CustomerHero(
                    title: needsReview
                        ? 'Vamos conferir seu pedido'
                        : pendingValidation && status == 'Novo'
                            ? 'Conferindo seu pedido'
                            : customerStatus(status),
                    subtitle: 'Pedido ${customerOrderLabel(data, orderId)}',
                    icon: status == 'Concluído'
                        ? Icons.check_circle_outline
                        : status == 'Cancelado'
                            ? Icons.cancel_outlined
                            : Icons.two_wheeler_rounded,
                  ),
                ),
                const SizedBox(height: 12),
                if (pendingValidation || needsReview)
                  CustomerFeedback(
                    title: needsReview
                        ? 'Seu pedido precisa de atenção'
                        : 'Estamos conferindo os detalhes',
                    message: needsReview
                        ? 'A confirmação não foi concluída. Confira o pagamento e fale com a loja pelo pedido quando essa opção estiver disponível.'
                        : 'Aguarde a confirmação por aqui antes de fazer outro pedido.',
                    icon: Icons.receipt_long_outlined,
                  ),
                if (_shouldShowEscape(pendingValidation, data))
                  Padding(
                    padding: const EdgeInsets.only(bottom: 10),
                    child: Center(
                      child: TextButton.icon(
                        onPressed: _cancellingAttempt
                            ? null
                            : () => _cancelUnvalidatedAttempt(data),
                        style: TextButton.styleFrom(
                          foregroundColor: AppColors.textSecondary,
                          textStyle: const TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        icon: _cancellingAttempt
                            ? const SizedBox(
                                width: 14,
                                height: 14,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : const Icon(Icons.close_rounded, size: 17),
                        label: const LocalizedText('Cancelar tentativa'),
                      ),
                    ),
                  ),
                Container(
                  decoration: CustomerVisual.panel(),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 14,
                    vertical: 10,
                  ),
                  child: LayoutBuilder(
                    builder: (context, constraints) {
                      const labelWidget = LocalizedText(
                        'Total do pedido',
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                          color: AppColors.textSecondary,
                        ),
                      );
                      final valueWidget = LocalizedText(
                        total == null || pendingValidation
                            ? 'Em confirmação'
                            : customerMoney(total),
                        style: const TextStyle(
                          fontSize: 16,
                          fontWeight: FontWeight.w900,
                          color: AppColors.darkGold,
                        ),
                      );
                      final largeText =
                          MediaQuery.textScalerOf(context).scale(1) > 1.3 ||
                              constraints.maxWidth < 250;
                      if (largeText) {
                        return Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            labelWidget,
                            const SizedBox(height: 4),
                            valueWidget,
                          ],
                        );
                      }
                      return Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          const Expanded(child: labelWidget),
                          const SizedBox(width: 8),
                          Flexible(
                            child: FittedBox(
                              fit: BoxFit.scaleDown,
                              alignment: Alignment.centerRight,
                              child: valueWidget,
                            ),
                          ),
                        ],
                      );
                    },
                  ),
                ),
                const SizedBox(height: 10),
                if (status != 'Cancelado' && status != 'Aguardando pagamento')
                  CommerceOrderTimeline(currentStep: currentStep),
                const SizedBox(height: 10),
                Container(
                  padding: const EdgeInsets.all(14),
                  decoration: CustomerVisual.panel(),
                  child: Row(
                    children: [
                      Container(
                        padding: const EdgeInsets.all(10),
                        decoration: const BoxDecoration(
                          gradient: CustomerVisual.gold,
                          shape: BoxShape.circle,
                        ),
                        child: const Icon(
                          Icons.location_on_outlined,
                          size: 22,
                          color: AppTheme.obsidianDark,
                        ),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            const LocalizedText(
                              'Endereço de entrega',
                              style: TextStyle(
                                fontSize: 11,
                                color: AppColors.textSecondary,
                              ),
                            ),
                            Text(
                              address,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontWeight: FontWeight.w800,
                                fontSize: 13.5,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 10),
                CustomerOrderSummary(data: data),
                if (data['_documentId'] is String &&
                    data['_hasPendingWrites'] != true)
                  CustomerJourneyMap(
                    orderId: data['_documentId'],
                    status: status,
                    orderData: data,
                  ),
                if (status == 'Cancelado')
                  Padding(
                    padding: const EdgeInsets.only(bottom: 10),
                    child: CustomerFeedback(
                      title: data['cancelReason'] == 'pix_expired'
                          ? 'PIX expirado'
                          : 'Pedido cancelado',
                      message: data['cancelReason'] == 'pix_expired'
                          ? 'O prazo de 5 minutos para pagamento PIX encerrou e o pedido foi cancelado automaticamente.'
                          : data['paymentStatus'] == 'Estornado'
                              ? 'Pedido cancelado antes do aceite da loja. Estorno PIX confirmado${data['mercadoPagoRefundId'] != null ? ' (${data['mercadoPagoRefundId']})' : ''}.'
                              : data['paymentStatus'] ==
                                      'Estorno em processamento'
                                  ? 'Pedido cancelado antes do aceite da loja. O estorno PIX está em processamento.'
                                  : 'Este pedido foi cancelado e você já pode fazer um novo pedido.',
                      icon: Icons.cancel_outlined,
                    ),
                  ),
                if (data['pixRequested'] == true &&
                    data['paymentStatus'] != 'Pago' &&
                    status != 'Cancelado' &&
                    total != null &&
                    data['_documentId'] is String)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 10),
                    child: ElevatedButton.icon(
                      icon: const Icon(Icons.pix),
                      label: const LocalizedText('Ver pagamento PIX'),
                      onPressed: () => showDialog<void>(
                        context: context,
                        builder: (_) => PixPaymentDialog(
                          orderReference: FirebaseFirestore.instance
                              .collection('orders')
                              .doc(data['_documentId']),
                          orderId: orderId,
                          totalBRL: total,
                          onPaid: () async {},
                        ),
                      ),
                    ),
                  ),
                if (canCustomerCancelOrder(data))
                  Padding(
                    padding: const EdgeInsets.only(bottom: 10),
                    child: OutlinedButton.icon(
                      key: const ValueKey('tracking-cancel-order-button'),
                      style: OutlinedButton.styleFrom(
                        foregroundColor: AppColors.error,
                        side: BorderSide(
                          color: AppColors.error.withValues(alpha: 0.65),
                        ),
                      ),
                      icon: _cancellingOrder
                          ? const SizedBox(
                              width: 15,
                              height: 15,
                              child: CircularProgressIndicator(
                                strokeWidth: 2,
                                color: AppColors.error,
                              ),
                            )
                          : const Icon(Icons.cancel_outlined, size: 18),
                      label: LocalizedText(
                        _cancellingOrder
                            ? 'Cancelando pedido...'
                            : 'Cancelar pedido',
                      ),
                      onPressed: _cancellingOrder
                          ? null
                          : () => _confirmAndCancelOrder(data),
                    ),
                  ),
                if (data['_documentId'] is String &&
                    (data['financialValidationStatus'] == 'validated' ||
                        (status == 'Cancelado' &&
                            data['canceledBy'] is String &&
                            data['cancelReasonText'] is String &&
                            (data['cancelReasonText'] as String)
                                .trim()
                                .isNotEmpty)))
                  Padding(
                    padding: const EdgeInsets.only(bottom: 10),
                    child: CustomerChatEntry(order: data),
                  ),
                if (!['Cancelado', 'Concluído'].contains(status))
                  const Padding(
                    padding: EdgeInsets.only(bottom: 10),
                    child: DeliveryPinCard(compact: true),
                  ),

                // Card do Entregador
                Container(
                  padding: const EdgeInsets.all(14),
                  decoration: CustomerVisual.panel(),
                  child: Row(
                    children: [
                      _CourierAvatar(
                        photoReference: data['courierPhoto'] is String
                            ? (data['courierPhoto'] as String).trim()
                            : '',
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            const LocalizedText(
                              'Entrega',
                              style: TextStyle(
                                fontSize: 11,
                                color: AppColors.textSecondary,
                              ),
                            ),
                            LocalizedText(
                              courier,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontWeight: FontWeight.w800,
                                fontSize: 13.5,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          );
        },
      ),
    );
  }
}

class _CourierAvatar extends StatefulWidget {
  final String photoReference;
  const _CourierAvatar({required this.photoReference});
  @override
  State<_CourierAvatar> createState() => _CourierAvatarState();
}

class _CourierAvatarState extends State<_CourierAvatar> {
  Future<Uint8List?>? _bytesFuture;

  @override
  void initState() {
    super.initState();
    _loadIfNeeded();
  }

  @override
  void didUpdateWidget(covariant _CourierAvatar oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.photoReference != widget.photoReference) {
      _loadIfNeeded();
    }
  }

  void _loadIfNeeded() {
    final ref = widget.photoReference;
    if (ref.startsWith('courier-photos/') && Firebase.apps.isNotEmpty) {
      _bytesFuture = FirebaseStorage.instance
          .ref(ref)
          .getData(512 * 1024)
          .catchError((_) => null);
    } else {
      _bytesFuture = null;
    }
  }

  Widget _fallback() => Image.asset(
        'assets/images/states/tracking_moto.jpg',
        fit: BoxFit.cover,
        errorBuilder: (_, __, ___) => Container(
          padding: const EdgeInsets.all(10),
          decoration: const BoxDecoration(
            gradient: CustomerVisual.gold,
            shape: BoxShape.circle,
          ),
          child: const Icon(
            Icons.two_wheeler_rounded,
            size: 22,
            color: AppTheme.obsidianDark,
          ),
        ),
      );

  @override
  Widget build(BuildContext context) {
    final ref = widget.photoReference;
    Widget child;
    if (ref.startsWith('https://') || ref.startsWith('http://')) {
      child = Image.network(
        ref,
        fit: BoxFit.cover,
        errorBuilder: (_, __, ___) => _fallback(),
      );
    } else if (_bytesFuture != null) {
      child = FutureBuilder<Uint8List?>(
        future: _bytesFuture,
        builder: (_, snapshot) {
          final bytes = snapshot.data;
          if (bytes == null) return _fallback();
          return Image.memory(
            bytes,
            fit: BoxFit.cover,
            errorBuilder: (_, __, ___) => _fallback(),
          );
        },
      );
    } else {
      child = _fallback();
    }
    return ClipOval(
      child: SizedBox(width: 44, height: 44, child: child),
    );
  }
}
