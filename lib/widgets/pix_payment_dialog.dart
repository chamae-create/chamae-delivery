import 'package:flutter/foundation.dart' show kDebugMode;
import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';

import '../core/order_confirmation_policy.dart';
import '../data/customer_orders.dart';
import '../data/customer_workspace.dart';
import 'pix_payment_presentation.dart';

typedef PixCallableInvoker = Future<Map<String, dynamic>> Function(
  String orderId,
);

class PixPaymentDialog extends StatefulWidget {
  final DocumentReference<Map<String, dynamic>>? orderReference;
  final String? orderDocumentId;
  final String orderId;
  final double totalBRL;
  final Future<void> Function() onPaid;
  final Future<void> Function()? onCancelled;
  final Stream<Map<String, dynamic>?>? orderStream;
  final String? Function()? currentUid;
  final PixCallableInvoker? cancelOrderCall;
  final PixCallableInvoker? verifyExpirationCall;
  final DateTime Function()? now;

  const PixPaymentDialog({
    super.key,
    required this.orderReference,
    this.orderDocumentId,
    required this.orderId,
    required this.totalBRL,
    required this.onPaid,
    this.onCancelled,
    this.orderStream,
    this.currentUid,
    this.cancelOrderCall,
    this.verifyExpirationCall,
    this.now,
  });

  @override
  State<PixPaymentDialog> createState() => PixPaymentDialogState();
}

class PixPaymentDialogState extends State<PixPaymentDialog> {
  static const bool _isStagingEnv =
      String.fromEnvironment('CHAMAE_ENV') == 'STAGING';
  static const Duration _defaultPixWindow = Duration(minutes: 5);

  Timer? _waitingTimer;
  Timer? _countdownTimer;
  Timer? _graceRetryTimer;
  StreamSubscription<Map<String, dynamic>?>? _subscription;

  String? _qrCode;
  String? _qrCodeBase64;
  String _createStatus = 'creating';
  String _paymentStatus = 'Aguardando confirmação';
  String _orderStatus = 'Aguardando pagamento';
  bool _paymentApproved = false;
  bool _finishing = false;
  bool _simulatingStaging = false;
  bool _confirmed = false;
  bool _isExpired = false;
  bool _isCheckingExpiration = false;
  bool _expirationTriggered = false;
  bool _isCancelling = false;
  bool _verifyingPayment = false;
  String? _verificationMessage;
  DateTime? _pixExpiresAt;
  Duration? _remainingDuration;
  String? _authorizedCustomerUid;
  String? _errorMessage;

  String? get _currentUid => widget.currentUid == null
      ? FirebaseAuth.instance.currentUser?.uid
      : widget.currentUid!();

  String get _resolvedDocumentId =>
      widget.orderDocumentId ?? widget.orderReference?.id ?? '';

  DateTime _now() => (widget.now ?? DateTime.now)();

  @override
  void initState() {
    super.initState();
    _listen();
  }

  DateTime? _parseTimestamp(Object? raw) {
    if (raw == null) return null;
    if (raw is DateTime) return raw;
    if (raw is Timestamp) return raw.toDate();
    if (raw is int) return DateTime.fromMillisecondsSinceEpoch(raw);
    if (raw is String && raw.trim().isNotEmpty) {
      return DateTime.tryParse(raw.trim());
    }
    return null;
  }

  void _syncExpirationCountdown(Map<String, dynamic> data) {
    final explicitExpiry = _parseTimestamp(data['pixExpiresAt']);
    final fallbackCreated =
        _parseTimestamp(data['mercadoPagoCreatedAt']) ??
        _parseTimestamp(data['createdAt']);
    final resolvedExpiry =
        explicitExpiry ??
        (fallbackCreated != null
            ? fallbackCreated.add(_defaultPixWindow)
            : (_qrCode != null && _qrCode!.isNotEmpty
                ? (_pixExpiresAt ?? _now().add(_defaultPixWindow))
                : null));
    if (resolvedExpiry == null) return;
    _pixExpiresAt = resolvedExpiry;
    _updateRemainingAndTick();
  }

  void _updateRemainingAndTick() {
    final expiresAt = _pixExpiresAt;
    if (expiresAt == null || _paymentApproved) {
      _countdownTimer?.cancel();
      _countdownTimer = null;
      return;
    }
    final remaining = expiresAt.difference(_now());
    if (remaining <= Duration.zero) {
      _countdownTimer?.cancel();
      _countdownTimer = null;
      _remainingDuration = Duration.zero;
      if (!_isExpired) {
        _isExpired = true;
      }
      if (!_expirationTriggered && _orderStatus != 'Cancelado') {
        _expirationTriggered = true;
        unawaited(_triggerExpirationCheck());
      }
      return;
    }
    _remainingDuration = remaining;
    _countdownTimer ??= Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted || _paymentApproved || _pixExpiresAt == null) {
        _countdownTimer?.cancel();
        _countdownTimer = null;
        return;
      }
      final left = _pixExpiresAt!.difference(_now());
      if (left <= Duration.zero) {
        _countdownTimer?.cancel();
        _countdownTimer = null;
        setState(() {
          _remainingDuration = Duration.zero;
          _isExpired = true;
        });
        if (!_expirationTriggered && _orderStatus != 'Cancelado') {
          _expirationTriggered = true;
          unawaited(_triggerExpirationCheck());
        }
      } else {
        setState(() {
          _remainingDuration = left;
        });
      }
    });
  }

  Future<void> _clearWorkspacePendingSafely() async {
    if (Firebase.apps.isEmpty) return;
    try {
      await FirebaseCustomerWorkspace()
          .save({'pending': null}).timeout(const Duration(seconds: 6));
    } catch (e) {
      if (kDebugMode) debugPrint('PixPaymentDialog clear pending non-fatal: $e');
    }
  }

  Future<Map<String, dynamic>> _callVerifyExpiration(String docId) async {
    if (widget.verifyExpirationCall != null) {
      return widget.verifyExpirationCall!(docId);
    }
    final response = await FirebaseFunctions.instanceFor(
      region: 'southamerica-east1',
    ).httpsCallable('chamaeVerificarExpiracaoPix').call<dynamic>({
      'orderId': docId,
    }).timeout(const Duration(seconds: 20));
    final raw = response.data;
    return raw is Map ? Map<String, dynamic>.from(raw) : <String, dynamic>{};
  }

  Future<Map<String, dynamic>> _callCancelOrder(String docId) async {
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

  Future<void> _verifyPayment() async {
    final owner = _authorizedCustomerUid;
    if (_verifyingPayment || _paymentApproved || _isExpired ||
        owner == null || _currentUid != owner || _resolvedDocumentId.isEmpty) {
      return;
    }
    setState(() {
      _verifyingPayment = true;
      _verificationMessage = null;
    });
    try {
      final response = await FirebaseFunctions.instanceFor(region: 'southamerica-east1')
          .httpsCallable('chamaeVerificarPix')
          .call<dynamic>({'orderId': _resolvedDocumentId})
          .timeout(const Duration(seconds: 15));
      if (!mounted || _currentUid != owner || _paymentApproved || _isExpired) return;
      final data = response.data;
      setState(() => _verificationMessage = data is Map && data['confirmed'] == true
          ? 'PIX recebido. Aguardando atualização do pedido.'
          : 'Ainda não recebemos a confirmação do PIX.');
    } catch (_) {
      if (mounted && _currentUid == owner && !_paymentApproved && !_isExpired) {
        setState(() => _verificationMessage = 'Não foi possível verificar o PIX agora.');
      }
    } finally {
      if (mounted) setState(() => _verifyingPayment = false);
    }
  }

  Future<void> _triggerExpirationCheck() async {
    final docId = _resolvedDocumentId;
    if (docId.isEmpty || _paymentApproved) return;
    if (mounted) {
      setState(() {
        _isCheckingExpiration = true;
      });
    }
    try {
      final result = await _callVerifyExpiration(docId);
      if (!mounted || _paymentApproved) return;
      final action = result['action']?.toString();
      if (action == 'within_grace_window') {
        final retrySeconds = (result['retryAfterSeconds'] is num)
            ? (result['retryAfterSeconds'] as num).toInt().clamp(5, 35)
            : 30;
        _graceRetryTimer?.cancel();
        _graceRetryTimer = Timer(Duration(seconds: retrySeconds), () {
          if (mounted && !_paymentApproved && _orderStatus != 'Cancelado') {
            unawaited(_triggerExpirationCheck());
          }
        });
        return;
      }
      if (action == 'expired_and_cancelled' || action == 'already_cancelled') {
        await _clearWorkspacePendingSafely();
      }
      if (mounted) {
        setState(() {
          _isCheckingExpiration = false;
        });
      }
    } catch (e) {
      if (kDebugMode) debugPrint('PixPaymentDialog expiration verification non-fatal: $e');
      if (mounted) {
        setState(() {
          _isCheckingExpiration = false;
        });
      }
    }
  }

  Future<void> _confirmAndCancelOrder() async {
    if (_isCancelling || _paymentApproved) return;
    final docId = _resolvedDocumentId;
    if (docId.isEmpty) return;

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Cancelar pedido?'),
        content: const Text(
          'Deseja cancelar este pedido PIX agora? O QR Code será invalidado e você poderá fazer um novo pedido.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('Voltar'),
          ),
          TextButton(
            key: const ValueKey('confirm-cancel-pix-button'),
            onPressed: () => Navigator.of(ctx).pop(true),
            style: TextButton.styleFrom(foregroundColor: Colors.red.shade700),
            child: const Text(
              'Confirmar cancelamento',
              style: TextStyle(fontWeight: FontWeight.w700),
            ),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;

    setState(() {
      _isCancelling = true;
      _errorMessage = null;
    });
    try {
      await _callCancelOrder(docId);
      await _clearWorkspacePendingSafely();
      if (!mounted) return;
      Navigator.of(context).pop();
      await widget.onCancelled?.call();
    } on FirebaseFunctionsException catch (e) {
      if (!mounted) return;
      setState(() {
        _errorMessage =
            e.message ?? 'Não foi possível cancelar o pedido agora.';
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _errorMessage = 'Não foi possível cancelar o pedido agora.';
      });
    } finally {
      if (mounted) {
        setState(() => _isCancelling = false);
      }
    }
  }

  void _listen() {
    _subscription?.cancel();
    _waitingTimer?.cancel();
    _waitingTimer = Timer(const Duration(seconds: 25), () {
      if (mounted && _qrCode == null && !_paymentApproved && !_isExpired) {
        setState(
          () => _errorMessage =
              'O pagamento está demorando para carregar. Confira sua conexão e tente novamente.',
        );
      }
    });
    _subscription =
        (widget.orderStream ??
                CustomerOrders(
                  auth: FirebaseAuth.instance,
                  firestore: FirebaseFirestore.instance,
                ).watchDocumentId(_resolvedDocumentId))
            .listen(
      _handleSnapshot,
      onError: (Object error) {
        if (!mounted) return;
        setState(() {
          _confirmed = false;
          _paymentApproved = false;
          _errorMessage =
              'Não foi possível acompanhar o pagamento. Tente novamente.';
        });
      },
    );
  }

  void _handleSnapshot(Map<String, dynamic>? data) {
    if (!mounted) return;
    _confirmed =
        data != null &&
        orderIsConfirmed(data) &&
        data['paymentStatus'] == 'Pago';
    if (data == null) {
      setState(() {
        _authorizedCustomerUid = null;
        _qrCode = null;
        _qrCodeBase64 = null;
        _createStatus = 'creating';
        _paymentStatus = 'Aguardando confirmação';
        _orderStatus = 'Aguardando pagamento';
        _paymentApproved = false;
      });
      return;
    }
    _authorizedCustomerUid = data['customerUid'] as String?;
    final nextQrCode = data['mercadoPagoQrCode']?.toString();
    final nextQrCodeBase64 = data['mercadoPagoQrCodeBase64']?.toString();
    final nextCreateStatus =
        data['mercadoPagoCreateStatus']?.toString() ?? 'creating';
    final nextPaymentStatus =
        data['paymentStatus']?.toString() ?? 'Aguardando confirmação';
    final nextOrderStatus =
        data['status']?.toString() ?? 'Aguardando pagamento';
    final cancelReason = data['cancelReason']?.toString();
    final mpStatus = data['mercadoPagoStatus']?.toString();
    final serverExpired =
        cancelReason == 'pix_expired' ||
        mpStatus == 'expired' ||
        (nextOrderStatus == 'Cancelado' && _isExpired);
    final serverCancelled = nextOrderStatus == 'Cancelado';

    setState(() {
      _qrCode = nextQrCode;
      _qrCodeBase64 = nextQrCodeBase64;
      _createStatus = nextCreateStatus;
      _paymentStatus = nextPaymentStatus;
      _orderStatus = nextOrderStatus;
      _errorMessage = null;
      if (!_confirmed) _paymentApproved = false;

      if (_confirmed) {
        _isExpired = false;
        _isCheckingExpiration = false;
        _countdownTimer?.cancel();
        _graceRetryTimer?.cancel();
      } else if (serverExpired) {
        _isExpired = true;
        _isCheckingExpiration = false;
        _remainingDuration = Duration.zero;
        _countdownTimer?.cancel();
        _graceRetryTimer?.cancel();
        unawaited(_clearWorkspacePendingSafely());
      } else if (serverCancelled) {
        _countdownTimer?.cancel();
        _graceRetryTimer?.cancel();
        _errorMessage = 'Este pedido foi cancelado.';
        unawaited(_clearWorkspacePendingSafely());
      } else if (nextCreateStatus == 'error') {
        _errorMessage =
            'Não foi possível gerar o PIX. Confira o pedido antes de tentar novamente.';
      } else if (const ['cancelled', 'canceled', 'rejected', 'expired']
          .contains(mpStatus)) {
        _isExpired = mpStatus == 'expired';
        if (!_isExpired) {
          _errorMessage =
              'Este PIX não pôde ser concluído. Confira o pagamento do seu pedido.';
        }
      } else {
        _syncExpirationCountdown(data);
      }
    });

    if (_confirmed && !_finishing) {
      _finalizarPagamento();
    }
  }

  Future<void> _finalizarPagamento() async {
    if (_finishing) return;
    final customerUid = _authorizedCustomerUid;
    if (customerUid == null) return;
    _finishing = true;
    _countdownTimer?.cancel();
    _graceRetryTimer?.cancel();
    if (mounted) {
      setState(() {
        _paymentApproved = true;
        _isExpired = false;
        _isCheckingExpiration = false;
        _errorMessage = null;
      });
    }
    await Future.delayed(const Duration(milliseconds: 1200));
    if (!mounted) return;
    if (_authorizedCustomerUid != customerUid ||
        _currentUid != customerUid ||
        !_confirmed) {
      _finishing = false;
      return;
    }
    Navigator.of(context).pop();
    await widget.onPaid();
  }

  Uint8List? _decodeQrCode() {
    final value = _qrCodeBase64;
    if (value == null || value.trim().isEmpty) {
      return null;
    }
    try {
      final normalized = value.replaceAll(RegExp(r'\s'), '');
      return base64Decode(normalized);
    } catch (_) {
      return null;
    }
  }

  Future<void> _simularPixStaging() async {
    if (!_isStagingEnv || _simulatingStaging || _paymentApproved) return;
    setState(() {
      _simulatingStaging = true;
      _errorMessage = null;
    });
    try {
      await FirebaseFunctions.instanceFor(region: 'southamerica-east1')
          .httpsCallable('chamaeSimularPixStaging')
          .call<Map<String, dynamic>>({
        'orderId': _resolvedDocumentId,
      });
    } on FirebaseFunctionsException catch (e) {
      if (!mounted) return;
      setState(() {
        _errorMessage =
            'Falha ao simular Pix (Staging): ${e.message ?? e.code}';
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _errorMessage = 'Falha ao simular Pix (Staging): $e';
      });
    } finally {
      if (mounted) {
        setState(() => _simulatingStaging = false);
      }
    }
  }

  @override
  void dispose() {
    _waitingTimer?.cancel();
    _countdownTimer?.cancel();
    _graceRetryTimer?.cancel();
    _subscription?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final canCancel =
        !_paymentApproved &&
        !_isExpired &&
        _orderStatus != 'Cancelado' &&
        _resolvedDocumentId.isNotEmpty;
    return PixPaymentPresentation(
      totalBRL: widget.totalBRL,
      qrBytes: _decodeQrCode(),
      qrCode: _qrCode,
      createStatus: _createStatus,
      paymentStatus: _paymentStatus,
      paymentApproved: _paymentApproved,
      onVerifyPayment: !_paymentApproved && !_isExpired &&
              !_isCancelling && _qrCode?.isNotEmpty == true && _paymentStatus != 'Pago'
          ? _verifyPayment
          : null,
      verifyingPayment: _verifyingPayment,
      verificationMessage: _verificationMessage,
      errorMessage: _errorMessage,
      simulatingStaging: _simulatingStaging,
      remainingDuration: _remainingDuration,
      isExpired: _isExpired,
      isCheckingExpiration: _isCheckingExpiration,
      isCancelling: _isCancelling,
      onCancelOrder: canCancel ? _confirmAndCancelOrder : null,
      onSimulateStaging:
          _isStagingEnv && !_paymentApproved ? _simularPixStaging : null,
      onRetry: () {
        setState(() => _errorMessage = null);
        _listen();
      },
    );
  }
}
