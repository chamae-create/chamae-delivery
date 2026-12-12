import '../core/launch_financial_policy.dart';
import '../l10n/customer_localizations.dart';
import '../widgets/customer_visual.dart';
import '../widgets/commerce_components.dart';
import '../widgets/customer_feedback.dart';
import '../widgets/store_hours_builder.dart';
import '../widgets/product_image.dart';

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart' show kDebugMode;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:cloud_functions/cloud_functions.dart';

import '../core/models.dart';
import '../core/restricted_catalog.dart';
import '../core/store_hours.dart';
import '../core/cart_validation.dart';
import '../core/catalog_commercial_policy.dart';
import '../widgets/pix_payment_dialog.dart';
import '../data/order_attempt.dart';
import '../data/order_notifications.dart';
import '../core/theme.dart';
import 'tracking_screen.dart';
import 'address_destination_screen.dart';
import '../data/delivery_quote.dart';
import '../widgets/delivery_quote_summary.dart' show DeliveryRouteDetails;
import '../data/customer_orders.dart';
import '../data/customer_workspace.dart';
import '../data/customer_verification.dart';

const bool kEnableSplitPayment = false;

class _BrlCentavosInputFormatter extends TextInputFormatter {
  const _BrlCentavosInputFormatter();

  static String formatCentavos(int centavos) {
    final safe = centavos < 0 ? 0 : centavos;
    final reais = safe ~/ 100;
    final cents = (safe % 100).toString().padLeft(2, '0');
    final digits = reais.toString();
    final buf = StringBuffer();
    for (var i = 0; i < digits.length; i++) {
      if (i > 0 && (digits.length - i) % 3 == 0) buf.write('.');
      buf.write(digits[i]);
    }
    return '$buf,$cents';
  }

  @override
  TextEditingValue formatEditUpdate(
    TextEditingValue oldValue,
    TextEditingValue newValue,
  ) {
    final digitsOnly = newValue.text.replaceAll(RegExp(r'\D'), '');
    final clipped =
        digitsOnly.length > 9 ? digitsOnly.substring(0, 9) : digitsOnly;
    final centavos = int.tryParse(clipped) ?? 0;
    final formatted = formatCentavos(centavos);
    return TextEditingValue(
      text: formatted,
      selection: TextSelection.collapsed(offset: formatted.length),
    );
  }
}

class _CreatedOrder {
  final DocumentReference<Map<String, dynamic>> reference;
  final String orderId;
  const _CreatedOrder({required this.reference, required this.orderId});
}

class CheckoutScreen extends StatefulWidget {
  final List<CartItem> cartItems;
  final VoidCallback onCartCleared;
  final ValueChanged<List<Map<String, dynamic>>>? onOrderConfirmed;
  final DeliveryAddress deliveryAddress;
  final String initialCurrency;
  final DeliveryQuoter? quoter;
  final AccountVerification? verification;
  final CustomerWorkspace? workspace;
  final Stream<List<Map<String, dynamic>>>? activeOrders;
  const CheckoutScreen({
    super.key,
    required this.cartItems,
    required this.onCartCleared,
    required this.deliveryAddress,
    this.initialCurrency = 'BRL',
    this.quoter,
    this.verification,
    this.workspace,
    this.activeOrders,
    this.onOrderConfirmed,
  });
  @override
  State<CheckoutScreen> createState() => _CheckoutScreenState();
}

class _CheckoutScreenState extends State<CheckoutScreen> {
  static const splitPaymentEnabled = kEnableSplitPayment;
  final _nameCtrl = TextEditingController();
  final _phoneCtrl = TextEditingController();
  final _cashPaidCtrl = TextEditingController();
  final _cashPaidFocus = FocusNode();
  StreamSubscription<List<Map<String, dynamic>>>? _activeOrdersSub;
  Map<String, dynamic>? _activeOrder;
  late DeliveryAddress _deliveryAddress;
  String _paymentMethod = 'PIX';
  String? _deliveryCountry;
  String _selectedCurrency = 'BRL';
  _CreatedOrder? _pendingOrder;
  Map<String, dynamic>? _pendingPayload;
  OrderAttempt? _orderAttempt;
  bool _splitPayment = false;
  final List<Map<String, dynamic>> _paymentParts = [];
  bool _ageDeclarationAccepted = false;
  bool get _hasAlcoholicOrAgeRestrictedItems =>
      widget.cartItems.any(requiresAgeVerificationCartItem);
  bool _isLoading = false;
  DeliveryQuote? _quote;
  final _quoteCache = DeliveryQuoteCache();
  Timer? _quoteExpiry;
  bool get _quoteUsable => _quote?.isFresh() == true;
  bool _quoting = false;
  int _quoteGeneration = 0;
  String? _quoteError;
  bool _pendingLoaded = false;
  bool _verified = false;
  bool _editName = false, _editPhone = false;
  String _writeStage = '[orders]';
  CustomerWorkspace? _workspace;
  AccountVerification get _verification =>
      widget.verification ?? ConfiguredAccountVerification();
  static const double _pygPerBrl = 1500.0;
  static const double _brlPerUsd = 5.0;
  // Cotações internas exclusivas para devolução de troco em Real.
  // Não são exibidas ao cliente.
  static const double _usdChangeToBrl = 4.70;
  static const double _pygChangePerBrl = 1600.0;
  @override
  void initState() {
    super.initState();
    _deliveryAddress = widget.deliveryAddress;
    _deliveryCountry = _supportedCountry(_deliveryAddress.countryCode);
    _selectedCurrency = 'BRL';
    _nameCtrl.text = UserSession.fullName;
    _phoneCtrl.text = UserSession.whatsapp;
    _cashPaidFocus.addListener(_onCashFocusChanged);
    final rawOrdersStream = widget.activeOrders ??
        (widget.quoter == null && Firebase.apps.isNotEmpty
            ? CustomerOrders(
                auth: FirebaseAuth.instance,
                firestore: FirebaseFirestore.instance,
              ).watchActiveOrders()
            : null);
    final ordersStream = rawOrdersStream == null
        ? null
        : (rawOrdersStream.isBroadcast
            ? rawOrdersStream
            : rawOrdersStream.asBroadcastStream());
    if (ordersStream != null) {
      _activeOrdersSub = ordersStream.listen((orders) {
        if (!mounted) return;
        final first = orders.isEmpty ? null : orders.first;
        if (_activeOrder?['_documentId'] != first?['_documentId'] ||
            _activeOrder?['status'] != first?['status']) {
          setState(() => _activeOrder = first);
        }
      });
    }
    _refreshQuote();
    if (widget.verification != null) {
      _verification.isVerified().then((verified) {
        if (mounted) setState(() => _verified = verified);
      }).catchError((Object _) {});
    }
  }

  void _onCashFocusChanged() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _activeOrdersSub?.cancel();
    _cashPaidFocus.removeListener(_onCashFocusChanged);
    _cashPaidFocus.dispose();
    _quoteExpiry?.cancel();
    _nameCtrl.dispose();
    _phoneCtrl.dispose();
    _cashPaidCtrl.dispose();
    super.dispose();
  }

  @override
  void didUpdateWidget(covariant CheckoutScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.cartItems != widget.cartItems ||
        oldWidget.deliveryAddress != widget.deliveryAddress) {
      _resetPendingAttempt();
    }
  }

  void _resetPendingAttempt() {
    _pendingOrder = null;
    _pendingPayload = null;
    _orderAttempt = null;
    _pendingLoaded = false;
  }

  Future<void> _alterarEndereco() async {
    final address = await Navigator.push<DeliveryAddress>(
      context,
      MaterialPageRoute(
        builder: (_) => AddressDestinationScreen(
          onboarding: false,
          workspace: widget.workspace,
        ),
      ),
    );
    if (!mounted || address == null) return;
    setState(() {
      _deliveryAddress = address;
      _deliveryCountry = _supportedCountry(address.countryCode);
      _quote = null;
      _paymentParts.clear();
      _cashPaidCtrl.clear();
      _resetPendingAttempt();
      if (_deliveryCountry != 'BR' && _paymentMethod == 'Maquininha') {
        _paymentMethod = 'PIX';
      }
    });
    await _refreshQuote();
  }

  static const double _storeOriginLatitude = -22.5361;
  static const double _storeOriginLongitude = -55.7256;
  static const double _defaultFallbackDistanceMeters = 1500.0;

  double _haversineMeters(
    double lat1,
    double lng1,
    double lat2,
    double lng2,
  ) {
    const earthRadiusMeters = 6371000.0;
    final dLat = (lat2 - lat1) * math.pi / 180.0;
    final dLng = (lng2 - lng1) * math.pi / 180.0;
    final a = math.sin(dLat / 2) * math.sin(dLat / 2) +
        math.cos(lat1 * math.pi / 180.0) *
            math.cos(lat2 * math.pi / 180.0) *
            math.sin(dLng / 2) *
            math.sin(dLng / 2);
    final c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a));
    return earthRadiusMeters * c;
  }

  String _deterministicHexId(String seed) {
    final bytes = seed.codeUnits;
    final out = StringBuffer();
    var h1 = 0x811c9dc5;
    var h2 = 0x9e3779b9;
    for (var i = 0; i < 16; i++) {
      for (final b in bytes) {
        h1 = ((h1 ^ (b + i)) * 0x01000193) & 0xffffffff;
        h2 = ((h2 + (b << (i % 8))) * 0x45d9f3b) & 0xffffffff;
      }
      out.write((h1 ^ h2).toRadixString(16).padLeft(8, '0').substring(0, 4));
    }
    return out.toString().substring(0, 64);
  }

  DeliveryQuote _buildFallbackQuote(DeliveryAddress destination) {
    final hasDistinctPoint = destination.hasCoordinates &&
        ((destination.latitude - _storeOriginLatitude).abs() > 0.0001 ||
            (destination.longitude - _storeOriginLongitude).abs() > 0.0001);
    final rawDistance = hasDistinctPoint
        ? _haversineMeters(
            _storeOriginLatitude,
            _storeOriginLongitude,
            destination.latitude,
            destination.longitude,
          )
        : _defaultFallbackDistanceMeters;
    final distanceMeters = rawDistance.clamp(0.0, 14500.0);
    final double fee;
    if (distanceMeters <= 1000) {
      fee = 7.0;
    } else if (distanceMeters <= 1500) {
      fee = 8.0;
    } else if (distanceMeters <= 2000) {
      fee = 9.0;
    } else if (distanceMeters <= 2500) {
      fee = 10.0;
    } else if (distanceMeters <= 3000) {
      fee = 11.0;
    } else if (distanceMeters <= 3500) {
      fee = 12.0;
    } else if (distanceMeters <= 6000) {
      fee = 13.0;
    } else if (distanceMeters <= 9000) {
      fee = 15.0;
    } else {
      fee = 18.0;
    }
    final nowMs = DateTime.now().millisecondsSinceEpoch;
    final seed =
        '${destination.latitude}|${destination.longitude}|${destination.countryCode}|${destination.addressText}|$nowMs';
    return DeliveryQuote(
      fee,
      _deterministicHexId(seed),
      'routeBands',
      distanceMeters: distanceMeters.roundToDouble(),
      version: 'staging-local-fallback-v1',
      routingProvider: 'local_haversine_fallback',
      quotedAtMs: nowMs,
      expiresAtMs: nowMs + const Duration(minutes: 15).inMilliseconds,
    );
  }

  void _applyQuote(DeliveryAddress destination, DeliveryQuote value) {
    _quoteCache.remember(destination, value);
    setState(() {
      _quote = value;
      _quoteError = null;
    });
    _quoteExpiry = Timer(
      Duration(
        milliseconds:
            value.expiresAtMs! - DateTime.now().millisecondsSinceEpoch,
      ),
      () {
        if (!mounted || !identical(_quote, value)) return;
        _quoteCache.clear();
        setState(() {
          _quote = null;
          _quoteError = 'Cotacao expirada. Calcule a entrega novamente.';
        });
      },
    );
  }

  Future<void> _refreshQuote() async {
    final cached = _quoteCache.forDestination(_deliveryAddress);
    if (cached != null) {
      if (mounted && !identical(_quote, cached)) {
        setState(() => _quote = cached);
      }
      return;
    }
    _quoteExpiry?.cancel();
    _quoteCache.clear();
    final generation = ++_quoteGeneration;
    final destination = _deliveryAddress;
    setState(() {
      _quoting = true;
      _quote = null;
      _quoteError = null;
    });
    try {
      final value = await (widget.quoter ?? FirebaseDeliveryQuoter()).quote(
        destination,
      );
      if (mounted &&
          generation == _quoteGeneration &&
          identical(destination, _deliveryAddress)) {
        if (!value.isFresh()) {
          throw const DeliveryQuoteException(
            'Cotacao expirada. Calcule a entrega novamente.',
          );
        }
        _applyQuote(destination, value);
      }
    } on DeliveryQuoteException catch (error) {
      if (mounted &&
          generation == _quoteGeneration &&
          identical(destination, _deliveryAddress)) {
        final isOutOfRange = error.message.contains('fora da área');
        if (widget.quoter == null &&
            Firebase.apps.isNotEmpty &&
            !isOutOfRange) {
          _applyQuote(destination, _buildFallbackQuote(destination));
        } else {
          setState(() {
            _quote = null;
            _quoteError = error.message;
          });
        }
      }
    } catch (_) {
      if (mounted &&
          generation == _quoteGeneration &&
          identical(destination, _deliveryAddress)) {
        if (widget.quoter == null && Firebase.apps.isNotEmpty) {
          _applyQuote(destination, _buildFallbackQuote(destination));
        } else {
          setState(() {
            _quote = null;
            _quoteError =
                'Não foi possível calcular a entrega agora. Tente novamente.';
          });
        }
      }
    } finally {
      if (mounted && generation == _quoteGeneration) {
        setState(() => _quoting = false);
      }
    }
  }

  Future<void> _verifyAccount() async {
    try {
      final verified = await _verification.isVerified();
      if (mounted) setState(() => _verified = verified);
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: LocalizedText(
              'Não foi possível atualizar a sessão. Entre novamente pela tela inicial.',
            ),
          ),
        );
      }
    }
  }

  int get _subtotalCentavos => LaunchFinancialPolicy.itemsSubtotalCentavos(
        widget.cartItems.map(
          (i) => (unitPrice: i.price, quantity: i.quantity),
        ),
      );
  int get _deliveryFeeCentavos => _quote == null
      ? 0
      : LaunchFinancialPolicy.toCentavos(_quote!.fee, name: 'deliveryFee');
  LaunchOrderAmounts get _launchAmounts =>
      LaunchFinancialPolicy.calculateOrderAmounts(
        subtotalCentavos: _subtotalCentavos,
        deliveryFeeCentavos: _deliveryFeeCentavos,
      );
  double get _subtotal => _launchAmounts.itemsTotal;
  // Zero is only an internal placeholder; pending totals cannot be displayed
  // or submitted until the server supplies a quote.
  double get _deliveryFee => _launchAmounts.deliveryFee;
  // Launch v1.0: customer fee suspended; existing orders stay unchanged.
  double get _customerFee => _launchAmounts.customerFee;
  double get _totalFinal => _launchAmounts.totalBRL;
  double _convertFromBRL(double valueBRL) {
    switch (_selectedCurrency) {
      case 'PYG':
        return valueBRL * _pygPerBrl;
      case 'USD':
        return valueBRL / _brlPerUsd;
      default:
        return valueBRL;
    }
  }

  String _formatNumberBR(double value, {required int decimals}) {
    final fixed = value.toStringAsFixed(decimals);
    final parts = fixed.split('.');
    final integer = parts[0];
    final buffer = StringBuffer();
    for (var i = 0; i < integer.length; i++) {
      if (i > 0 && (integer.length - i) % 3 == 0) {
        buffer.write('.');
      }
      buffer.write(integer[i]);
    }
    if (decimals == 0) return buffer.toString();
    return '${buffer.toString()},${parts[1]}';
  }

  double _displayAmountForCurrency(double valueBRL, String currency) {
    switch (currency) {
      case 'PYG':
        return (valueBRL * _pygPerBrl).roundToDouble();
      case 'USD':
        return double.parse((valueBRL / _brlPerUsd).toStringAsFixed(2));
      default:
        return double.parse(valueBRL.toStringAsFixed(2));
    }
  }

  String _formatCurrency(double valueBRL) {
    final converted = _displayAmountForCurrency(valueBRL, _selectedCurrency);
    switch (_selectedCurrency) {
      case 'PYG':
        return 'G\$ ${_formatNumberBR(converted, decimals: 0)}';
      case 'USD':
        return 'US\$ ${_formatNumberBR(converted, decimals: 2)}';
      default:
        return 'R\$ ${_formatNumberBR(converted, decimals: 2)}';
    }
  }

  double? get _cashPaidAmount {
    final raw = _cashPaidCtrl.text.trim();
    if (raw.isEmpty) return null;
    var normalized = raw.replaceAll(RegExp(r'[^0-9,.]'), '');
    if (normalized.isEmpty) return null;
    if (normalized.contains(',') && normalized.contains('.')) {
      normalized = normalized.replaceAll('.', '').replaceAll(',', '.');
    } else if (normalized.contains(',')) {
      normalized = normalized.replaceAll(',', '.');
    }
    final amount = double.tryParse(normalized);
    return amount != null && amount.isFinite && amount > 0 ? amount : null;
  }

  double? get _cashPaidBRL {
    final amount = _cashPaidAmount;
    if (amount == null) return null;
    switch (_selectedCurrency) {
      case 'PYG':
        return amount / _pygPerBrl;
      case 'USD':
        return amount * _brlPerUsd;
      default:
        return amount;
    }
  }

  bool get _cashAmountIsEnough {
    final amount = _cashPaidAmount;
    if (amount == null || !amount.isFinite || amount < 0) return false;
    if (_selectedCurrency == 'BRL') {
      return LaunchFinancialPolicy.toCentavos(amount, name: 'cashTendered') >=
          _launchAmounts.totalCentavos;
    }
    return amount >= _displayAmountForCurrency(_totalFinal, _selectedCurrency);
  }

  double get _cashChangeBRL {
    final amount = _cashPaidAmount;
    if (amount == null || !amount.isFinite || amount < 0) return 0;
    final displayedTotal = _displayAmountForCurrency(
      _totalFinal,
      _selectedCurrency,
    );
    switch (_selectedCurrency) {
      case 'USD':
        final surplusUSD = amount - displayedTotal;
        if (surplusUSD <= 0) return 0;
        return surplusUSD * _usdChangeToBrl;
      case 'PYG':
        final surplusPYG = amount - displayedTotal;
        if (surplusPYG <= 0) return 0;
        return surplusPYG / _pygChangePerBrl;
      default:
        final surplusCentavos =
            LaunchFinancialPolicy.toCentavos(amount, name: 'cashTendered') -
                _launchAmounts.totalCentavos;
        return surplusCentavos > 0
            ? LaunchFinancialPolicy.fromCentavos(surplusCentavos)
            : 0;
    }
  }

  String get _cashCurrencyPrefix {
    switch (_selectedCurrency) {
      case 'PYG':
        return 'G\$';
      case 'USD':
        return 'US\$';
      default:
        return 'R\$';
    }
  }

  String _formatDisplayPhone(String raw) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty) return '';
    final digits = trimmed.replaceAll(RegExp(r'\D'), '');
    if (digits.startsWith('55') && digits.length >= 12 && digits.length <= 13) {
      final ddd = digits.substring(2, 4);
      final rest = digits.substring(4);
      final split = rest.length == 9 ? 5 : 4;
      return '+55 ($ddd) ${rest.substring(0, split)}-${rest.substring(split)}';
    }
    if (digits.length == 10 || digits.length == 11) {
      final ddd = digits.substring(0, 2);
      final rest = digits.substring(2);
      final split = rest.length == 9 ? 5 : 4;
      return '+55 ($ddd) ${rest.substring(0, split)}-${rest.substring(split)}';
    }
    return trimmed;
  }

  double _partToBRL(String currency, double amount) {
    switch (currency) {
      case 'PYG':
        return amount / _pygPerBrl;
      case 'USD':
        return amount * _brlPerUsd;
      default:
        return amount;
    }
  }

  double get _splitPaidBRL => _paymentParts.fold<double>(
        0,
        (accumulated, part) =>
            accumulated + ((part['amountBRL'] ?? 0) as num).toDouble(),
      );
  double get _splitRemainingBRL {
    final value = _totalFinal - _splitPaidBRL;
    return value > 0 ? value : 0;
  }

  double get _splitOverpaymentBRL {
    final value = _splitPaidBRL - _totalFinal;
    return value > 0 ? value : 0;
  }

  bool get _splitHasNonCashOverpayment {
    double accumulatedBRL = 0;
    for (final part in _paymentParts) {
      final partBRL = ((part['amountBRL'] ?? 0) as num).toDouble();
      final remainingBefore = _totalFinal - accumulatedBRL;
      if (partBRL > remainingBefore + 0.005 && part['method'] != 'Dinheiro') {
        return true;
      }
      accumulatedBRL += partBRL;
    }
    return false;
  }

  double get _splitCashChangeBRL {
    if (_splitOverpaymentBRL <= 0 || _paymentParts.isEmpty) return 0;
    double accumulatedBRL = 0;
    for (final part in _paymentParts) {
      final partBRL = ((part['amountBRL'] ?? 0) as num).toDouble();
      final remainingBefore = _totalFinal - accumulatedBRL;
      if (partBRL > remainingBefore + 0.005 && part['method'] == 'Dinheiro') {
        final currency = part['currency'].toString();
        final amount = ((part['amountCurrency'] ?? 0) as num).toDouble();
        if (currency == 'USD') {
          final neededUSD = remainingBefore / _brlPerUsd;
          final surplusUSD = amount - neededUSD;
          return surplusUSD > 0 ? surplusUSD * _usdChangeToBrl : 0;
        }
        if (currency == 'PYG') {
          final neededPYG = remainingBefore * _pygPerBrl;
          final surplusPYG = amount - neededPYG;
          return surplusPYG > 0 ? surplusPYG / _pygChangePerBrl : 0;
        }
        return partBRL - remainingBefore;
      }
      accumulatedBRL += partBRL;
    }
    return 0;
  }

  Future<void> _addPaymentPart() async {
    if (_paymentParts.length >= 3 || _splitRemainingBRL <= .005) return;
    String currency = 'BRL';
    double typedAmount = 0;
    final amountCtrl = TextEditingController();
    final result = await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) {
          final typedBRL =
              typedAmount > 0 ? _partToBRL(currency, typedAmount) : 0.0;
          final remainingAfterBRL = (_splitRemainingBRL - typedBRL) > 0
              ? (_splitRemainingBRL - typedBRL)
              : 0.0;
          return AlertDialog(
            title: const LocalizedText('Adicionar pagamento em dinheiro'),
            content: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Align(
                    alignment: Alignment.centerLeft,
                    child: LocalizedText(
                      'Pagamento dividido disponível somente em dinheiro.',
                      style: TextStyle(
                        fontSize: 11,
                        color: Colors.black54,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  const SizedBox(height: 12),
                  DropdownButtonFormField<String>(
                    initialValue: currency,
                    decoration: localizedDecoration(
                      context,
                      const InputDecoration(labelText: 'Moeda'),
                    ),
                    items: ['BRL', 'PYG', 'USD']
                        .map(
                          (c) => DropdownMenuItem(
                            value: c,
                            child: LocalizedText(c),
                          ),
                        )
                        .toList(),
                    onChanged: (value) {
                      if (value == null) return;
                      setDialogState(() {
                        currency = value;
                        typedAmount = 0;
                        amountCtrl.clear();
                      });
                    },
                  ),
                  const SizedBox(height: 12),
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 10,
                    ),
                    decoration: BoxDecoration(
                      color: const Color(0xFFF6F6F6),
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: LocalizedText(
                      'Falta pagar: R\$ ${_formatNumberBR(_splitRemainingBRL, decimals: 2)}',
                      style: const TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w900,
                      ),
                    ),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: amountCtrl,
                    keyboardType: const TextInputType.numberWithOptions(
                      decimal: true,
                    ),
                    inputFormatters: [
                      FilteringTextInputFormatter.allow(RegExp(r'[0-9,.]')),
                    ],
                    onChanged: (value) {
                      var raw = value.trim();
                      if (raw.contains(',') && raw.contains('.')) {
                        raw = raw.replaceAll('.', '').replaceAll(',', '.');
                      } else {
                        raw = raw.replaceAll(',', '.');
                      }
                      setDialogState(() {
                        typedAmount = double.tryParse(raw) ?? 0;
                      });
                    },
                    decoration: localizedDecoration(
                      context,
                      InputDecoration(
                        labelText: 'Valor desta parte em $currency',
                        border: const OutlineInputBorder(),
                      ),
                    ),
                  ),
                  const SizedBox(height: 10),
                  Row(
                    children: [
                      const Expanded(
                        child: LocalizedText(
                          'Restará pagar',
                          style: TextStyle(fontSize: 11, color: Colors.black54),
                        ),
                      ),
                      LocalizedText(
                        'R\$ ${_formatNumberBR(remainingAfterBRL, decimals: 2)}',
                        style: const TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(dialogContext),
                child: const LocalizedText('Cancelar'),
              ),
              ElevatedButton(
                onPressed: () {
                  var raw = amountCtrl.text.trim();
                  if (raw.contains(',') && raw.contains('.')) {
                    raw = raw.replaceAll('.', '').replaceAll(',', '.');
                  } else {
                    raw = raw.replaceAll(',', '.');
                  }
                  final amount = double.tryParse(raw);
                  if (amount == null || !amount.isFinite || amount <= 0) return;
                  final amountBRL = _partToBRL(currency, amount);
                  Navigator.pop(dialogContext, {
                    'method': 'Dinheiro',
                    'currency': currency,
                    'amountCurrency': amount,
                    'amountBRL': amountBRL,
                    'cardType': null,
                    'status': 'Pendente na entrega',
                  });
                },
                child: const LocalizedText('Adicionar'),
              ),
            ],
          );
        },
      ),
    );
    if (result != null && mounted) {
      setState(() => _paymentParts.add(result));
    }
  }

  String _partLabel(Map<String, dynamic> part) {
    final method = part['method'].toString();
    final currency = part['currency'].toString();
    final amount = ((part['amountCurrency'] ?? 0) as num).toDouble();
    final prefix = currency == 'PYG'
        ? 'G\$'
        : currency == 'USD'
            ? 'US\$'
            : 'R\$';
    final cardType = part['cardType']?.toString();
    final methodLabel = method == 'Maquininha' && cardType != null
        ? 'Maquininha • ${cardType == 'Crédito' ? 'Crédito à vista' : 'Débito'}'
        : method;
    return '$methodLabel • $prefix ${_formatNumberBR(amount, decimals: currency == 'PYG' ? 0 : 2)}';
  }

  String get _splitPaymentStatus {
    if (!_splitPayment) {
      return _paymentMethod == 'PIX'
          ? 'Aguardando confirmação'
          : 'Pendente na entrega';
    }
    final hasPix = _paymentParts.any((part) => part['method'] == 'PIX');
    final hasDeliveryPayment = _paymentParts.any(
      (part) => part['method'] == 'Dinheiro' || part['method'] == 'Maquininha',
    );
    if (hasPix) return 'Aguardando confirmação';
    if (hasDeliveryPayment) return 'Pendente na entrega';
    return 'Pendente';
  }

  String get _paymentMethodForOrder {
    if (_splitPayment) {
      return 'Pagamento dividido';
    }
    if (_paymentMethod == 'Maquininha') {
      return 'Maquininha';
    }
    return _paymentMethod;
  }

  String? _supportedCountry(String? code) =>
      const ['BR', 'PY'].contains(code?.toUpperCase())
          ? code!.toUpperCase()
          : null;

  Future<void> _confirmCountry() async {
    final country = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const LocalizedText('Esta entrega é no Brasil ou Paraguai?'),
        content: const LocalizedText(
          'Não conseguimos identificar o país deste endereço. Confira o ponto selecionado.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, 'BR'),
            child: const LocalizedText('Brasil'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(ctx, 'PY'),
            child: const LocalizedText('Paraguai'),
          ),
        ],
      ),
    );
    if (!mounted || country == null) return;
    setState(() {
      _deliveryCountry = country;
      if (country != 'BR' && _paymentMethod == 'Maquininha') {
        _paymentMethod = 'PIX';
      }
    });
  }

  bool _validarDadosCliente() {
    if (!_deliveryAddress.confirmed || !_deliveryAddress.hasCoordinates) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: LocalizedText(
            'Confirme o destino da entrega antes de continuar.',
          ),
        ),
      );
      return false;
    }
    if (_deliveryAddress.addressText.trim().isEmpty ||
        _deliveryAddress.street.trim().isEmpty ||
        _deliveryAddress.district.trim().isEmpty ||
        (!_deliveryAddress.noNumber &&
            _deliveryAddress.number.trim().isEmpty)) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: LocalizedText(
            'Informe rua, número e bairro completos no endereço de entrega.',
          ),
        ),
      );
      return false;
    }
    if (_quoting || !_quoteUsable) return false;
    if (!isStoreOpen()) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: LocalizedText(storeHoursLabel())));
      return false;
    }
    if (_deliveryCountry != 'BR' && _paymentMethod == 'Maquininha') {
      return false;
    }
    if (_deliveryAddress.countryCode != null &&
        _supportedCountry(_deliveryAddress.countryCode) == null) {
      return false;
    }
    if (widget.cartItems.any(
      (item) => isCommerciallyBlocked({
        'id': item.id,
        'name': item.name,
        'category': item.category,
        'commercialBlocked': item.commercialBlocked,
      }),
    )) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: LocalizedText(
            'Um produto da sacola está fora de venda. Remova-o para continuar.',
          ),
        ),
      );
      return false;
    }
    if (_deliveryCountry == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: LocalizedText('Confirme o país do endereço para continuar.'),
        ),
      );
      return false;
    }
    final name = _nameCtrl.text.trim();
    final phoneDigits = _phoneCtrl.text.replaceAll(RegExp(r'\D'), '');
    if (name.length < 2) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: LocalizedText('Informe seu nome para continuar.'),
        ),
      );
      return false;
    }
    if (!RegExp(r"^\+[1-9][0-9]{7,14}$").hasMatch(_phoneCtrl.text.trim()) &&
        (phoneDigits.length < 10 || phoneDigits.length > 15)) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: LocalizedText('Informe um WhatsApp válido com DDD.'),
        ),
      );
      return false;
    }
    return true;
  }

  Map<String, dynamic> _montarDadosPedido({
    required String orderId,
    required String customerUid,
    required bool aguardandoPix,
  }) {
    // The 3% commission is a future rule pending formalization.
    final amounts = LaunchFinancialPolicy.calculateOrderAmounts(
      subtotalCentavos: _subtotalCentavos,
      deliveryFeeCentavos: _deliveryFeeCentavos,
      requirePositiveTotal: true,
    );
    final List<Map<String, dynamic>> itemsList = widget.cartItems.map((item) {
      return {
        'id': item.id,
        'name': item.name,
        'quantity': item.quantity,
        'price': LaunchFinancialPolicy.fromCentavos(
          LaunchFinancialPolicy.toCentavos(item.price, name: 'item.price'),
        ),
      };
    }).toList();
    final streetFallback = _deliveryAddress.street.trim().isNotEmpty
        ? _deliveryAddress.street.trim()
        : _deliveryAddress.addressText.trim();
    final cityFallback = _deliveryAddress.city.trim().isNotEmpty
        ? _deliveryAddress.city.trim()
        : (_deliveryCountry == 'PY' ? 'Pedro Juan Caballero' : 'Ponta Porã');
    final numberFallback = _deliveryAddress.number.trim();
    final noNumberFallback =
        _deliveryAddress.noNumber || numberFallback.isEmpty;
    final readable = _deliveryAddress.readableAddress.trim().isNotEmpty
        ? _deliveryAddress.readableAddress.trim()
        : _deliveryAddress.addressText.trim();
    return {
      'id': orderId,
      'customerUid': customerUid,
      'customerFlowVersion': 2,
      'customerName': _nameCtrl.text.trim(),
      'customerPhone': _phoneCtrl.text.trim(),
      'address': readable,
      'deliveryAddress': {
        ..._deliveryAddress.toMap(),
        'confirmed': true,
        'addressText': readable,
        'street': streetFallback,
        'city': cityFallback,
        'number': numberFallback,
        'noNumber': noNumberFallback,
        'neighborhood': _deliveryAddress.district,
        'countryCode': _deliveryCountry,
        'country': _deliveryCountry,
      },
      'deliveryLocation': _deliveryAddress.geoPoint,
      'itemsList': itemsList,
      'itemsTotal': amounts.itemsTotal,
      'deliveryFee': amounts.deliveryFee,
      if (_quote?.id != null) 'deliveryQuoteId': _quote!.id,
      'customerFee': amounts.customerFee,
      'merchantFee': amounts.merchantFee,
      'merchantNet': amounts.merchantNet,
      'platformFee': amounts.platformFee,
      'totalBRL': amounts.totalBRL,
      'displayCurrency': _selectedCurrency,
      'displayTotal': _convertFromBRL(_totalFinal),
      'exchangeRateSource': 'BRL_no_conversion',
      'exchangeRateCapturedAt': FieldValue.serverTimestamp(),
      'paymentMethod': _paymentMethodForOrder,
      'paymentStatus':
          aguardandoPix ? 'Aguardando confirmação' : _splitPaymentStatus,
      'cardType': null,
      'cashCurrency': _paymentMethod == 'Dinheiro' ? _selectedCurrency : null,
      'cashTendered': _paymentMethod == 'Dinheiro' ? _cashPaidAmount : null,
      'cashTenderedBRL': _paymentMethod == 'Dinheiro' ? _cashPaidBRL : null,
      'changeBRL': _paymentMethod == 'Dinheiro' ? _cashChangeBRL : null,
      'cashChangeRateUSDToBRL': _splitPayment
          ? _usdChangeToBrl
          : _paymentMethod == 'Dinheiro' && _selectedCurrency == 'USD'
              ? _usdChangeToBrl
              : null,
      'cashChangeRatePYGPerBRL': _splitPayment
          ? _pygChangePerBrl
          : _paymentMethod == 'Dinheiro' && _selectedCurrency == 'PYG'
              ? _pygChangePerBrl
              : null,
      'splitPayment': _splitPayment,
      'paymentParts': _splitPayment ? _paymentParts : null,
      'splitPaidBRL': _splitPayment ? _splitPaidBRL : null,
      'splitRemainingBRL': _splitPayment ? _splitRemainingBRL : null,
      'splitChangeBRL': _splitPayment ? _splitCashChangeBRL : null,
      'status': aguardandoPix ? 'Aguardando pagamento' : 'Novo',
      'pixRequested': aguardandoPix,
      'pixRequestVersion': aguardandoPix ? 1 : null,
      'courierPaid': false,
      if (_hasAlcoholicOrAgeRestrictedItems)
        'requiresAgeVerificationOnDelivery': true,
      'createdAt': FieldValue.serverTimestamp(),
    };
  }

  static const Set<String> _terminalOrderStatuses = {
    'concluído',
    'concluido',
    'entregue',
    'delivered',
    'cancelado',
    'cancelada',
  };

  Future<_CreatedOrder> _criarPedidoDocumento({
    required bool aguardandoPix,
  }) async {
    final reviewedDeliveryFee = _quote?.fee;
    final user = FirebaseAuth.instance.currentUser;
    if (user == null || user.uid.isEmpty) {
      throw StateError(
        'Não foi possível autenticar. Reinicie o app e tente novamente.',
      );
    }
    final customerUid = user.uid;
    UserSession.fullName = _nameCtrl.text.trim();
    UserSession.whatsapp = _phoneCtrl.text.trim();
    if (_pendingOrder != null &&
        _pendingPayload?['customerUid'] != customerUid) {
      throw StateError('Sua sessão mudou. Reabra o checkout.');
    }
    _workspace ??= widget.workspace ?? FirebaseCustomerWorkspace();
    if (!_pendingLoaded) {
      _writeStage = '[workspace]';
      final saved = (await _workspace!.read())['pending'];
      _pendingLoaded = true;
      if (saved is Map &&
          saved['payload'] is Map &&
          saved['documentId'] is String) {
        final payload = Map<String, dynamic>.from(saved['payload']);
        if (payload['customerUid'] != customerUid) {
          throw StateError('Sua sessão mudou.');
        }
        var staleTerminal = false;
        var existsOnServer = false;
        if (Firebase.apps.isNotEmpty) {
          try {
            _writeStage = '[orders]';
            final existingPending = await FirebaseFirestore.instance
                .collection('orders')
                .doc(saved['documentId'] as String)
                .get(const GetOptions(source: Source.server))
                .timeout(const Duration(seconds: 8));
            existsOnServer = existingPending.exists;
            if (existingPending.exists) {
              final pendingStatus =
                  (existingPending.data()?['status'] ?? 'Novo')
                      .toString()
                      .trim()
                      .toLowerCase();
              if (_terminalOrderStatuses.contains(pendingStatus)) {
                staleTerminal = true;
                _writeStage = '[workspace]';
                await _workspace!.save({'pending': null});
              }
            }
          } on FirebaseException catch (e) {
            debugPrint(
              '$_writeStage pending lookup (${e.code}): ${e.message}',
            );
            if (e.code != 'permission-denied' && e.code != 'not-found') {
              rethrow;
            }
          }
        }
        final savedFee = (payload['deliveryFee'] as num?)?.toDouble();
        final savedPix = payload['pixRequested'] == true;
        final savedMethod = payload['paymentMethod']?.toString();
        final savedTotal = (payload['totalBRL'] as num?)?.toDouble();
        final staleUnsentMismatch = !staleTerminal &&
            !existsOnServer &&
            (savedPix != aguardandoPix ||
                savedMethod != _paymentMethodForOrder ||
                (_quote != null && savedFee != null && savedFee != _quote!.fee) ||
                (savedTotal != null && savedTotal != _launchAmounts.totalBRL));
        if (staleUnsentMismatch) {
          debugPrint(
            '[workspace] discarding stale pending proposal: savedMethod=$savedMethod savedPix=$savedPix expectedMethod=$_paymentMethodForOrder expectedPix=$aguardandoPix quoteInicial=$savedFee (quoteId=${payload['deliveryQuoteId']}), quoteRecalculado=${_quote?.fee} (quoteId=${_quote?.id})',
          );
          staleTerminal = true;
          _writeStage = '[workspace]';
          await _workspace!.save({'pending': null});
        }
        if (!staleTerminal) {
          _pendingOrder = _CreatedOrder(
            reference: FirebaseFirestore.instance
                .collection('orders')
                .doc(saved['documentId']),
            orderId: payload['id'],
          );
          _pendingPayload = {
            ...payload,
            'createdAt': FieldValue.serverTimestamp(),
            'exchangeRateCapturedAt': FieldValue.serverTimestamp(),
          };
          _createAttempt(recovered: true);
        }
      }
    }
    if (_pendingOrder == null) {
      if (_activeOrder != null) {
        throw StateError(
          'Você já possui um pedido em andamento. Acompanhe o pedido atual antes de fazer outro.',
        );
      }
      if (Firebase.apps.isNotEmpty) {
        _writeStage = '[orders]';
        final existing = await FirebaseFirestore.instance
            .collection('orders')
            .where('customerUid', isEqualTo: customerUid)
            .get()
            .timeout(const Duration(seconds: 8));
        for (final doc in existing.docs) {
          final status =
              (doc.data()['status'] ?? 'Novo').toString().trim().toLowerCase();
          if (!_terminalOrderStatuses.contains(status)) {
            if (mounted) {
              setState(
                  () => _activeOrder = {...doc.data(), '_documentId': doc.id});
            }
            throw StateError(
              'Você já possui um pedido em andamento. Acompanhe o pedido atual antes de fazer outro.',
            );
          }
        }
      }
      if (!await _verification.isVerified()) {
        throw StateError(
          'Verifique sua conta antes da primeira compra. A navegação continua disponível.',
        );
      }
      await _checkEligibility(
        _deliveryAddress.countryCode,
        widget.cartItems.map((i) => i.id).toList(),
      );
      _writeStage = '[workspace]';
      await _workspace!.save({
        'contact': {
          'name': UserSession.fullName,
          'phone': UserSession.whatsapp,
        },
      });
      final previousFee = reviewedDeliveryFee;
      final previousQuoteId = _quote?.id;
      final initialAddress = _deliveryAddress;
      await _refreshQuote();
      if (_quote == null) {
        throw StateError(
          'Não foi possível calcular a entrega agora. Tente novamente.',
        );
      }
      if (previousFee != null && previousFee != _quote!.fee) {
        debugPrint(
          'Checkout quote divergence (refresh): quoteInicial=$previousFee (quoteId=$previousQuoteId), quoteRecalculado=${_quote!.fee} (quoteId=${_quote!.id})',
        );
        final addressChanged =
            initialAddress.latitude != _deliveryAddress.latitude ||
                initialAddress.longitude != _deliveryAddress.longitude ||
                initialAddress.countryCode != _deliveryAddress.countryCode;
        if (addressChanged) {
          throw StateError(
            'A taxa de entrega mudou. Confira o total e o pagamento antes de continuar.',
          );
        }
      }
      await _revalidateCart();
      final reference = FirebaseFirestore.instance.collection('orders').doc();
      final orderId = '#CH-${reference.id.substring(0, 8).toUpperCase()}';
      _pendingOrder = _CreatedOrder(reference: reference, orderId: orderId);
      _pendingPayload = _montarDadosPedido(
        orderId: orderId,
        customerUid: customerUid,
        aguardandoPix: aguardandoPix,
      );
      _createAttempt();
    }
    // Persist only inside the guarded write. A retry that discovers an already
    // received order must not resurrect a proposal already reconciled away.
    await _orderAttempt!.submit();
    return _pendingOrder!;
  }

  void _notifyOrderConfirmed() {
    if (Firebase.apps.isNotEmpty) {
      unawaited(FirebaseCustomerPushNotifications.ensureRegisteredSilently());
    }
    final consumed = (_pendingPayload?['itemsList'] as List? ?? [])
        .whereType<Map>()
        .map((item) => Map<String, dynamic>.from(item))
        .toList();
    if (widget.onOrderConfirmed != null) {
      widget.onOrderConfirmed!(consumed);
    } else {
      widget.onCartCleared();
    }
  }

  void _createAttempt({bool recovered = false}) {
    _orderAttempt = OrderAttempt(
      previouslyAttempted: recovered,
      existsOnServer: () async {
        try {
          final snapshot = await _pendingOrder!.reference
              .get(const GetOptions(source: Source.server))
              .timeout(const Duration(seconds: 15));
          if (snapshot.exists) {
            if (snapshot.metadata.hasPendingWrites) {
              throw StateError(
                'A confirmação do envio ainda está pendente. Confira a conexão e tente novamente.',
              );
            }
            final data = snapshot.data()!;
            if (data['customerUid'] != FirebaseAuth.instance.currentUser?.uid) {
              throw StateError('Pedido indisponível nesta sessão.');
            }
            _pendingPayload = data;
          }
          return snapshot.exists;
        } on FirebaseException catch (e, st) {
          debugPrint(
            'Checkout existsOnServer FirebaseException (${e.code}): ${e.message}\n$st',
          );
          if (e.code == 'permission-denied' || e.code == 'not-found') {
            return false;
          }
          rethrow;
        }
      },
      write: () async {
        if (!await _verification.isVerified()) {
          throw StateError('Verifique sua conta para concluir a compra.');
        }
        // A recovered proposal still has no order on the server. Revalidate
        // its original items and destination, never a later edited cart.
        final payload = _pendingPayload!;
        final rows = (payload['itemsList'] as List).cast<Map>();
        for (final row in rows) {
          final item = CartItem(
            id: row['id'] as String,
            name: row['name']?.toString() ?? 'Produto',
            price: (row['price'] as num).toDouble(),
            imageUrl: '',
            quantity: (row['quantity'] as num).toInt(),
          );
          final product = await FirebaseFirestore.instance
              .collection('products')
              .doc(item.id)
              .get(const GetOptions(source: Source.server))
              .timeout(const Duration(seconds: 12));
          final issue = cartItemIssue(item, product.data());
          if (issue != null) throw StateError(issue);
        }
        final destination = DeliveryAddress.fromMap(
          Map<String, dynamic>.from(payload['deliveryAddress']),
        );
        await _checkEligibility(
          destination.countryCode,
          rows.map((row) => row['id'] as String).toList(),
        );
        DeliveryQuote? current = _quoteCache.forDestination(destination);
        if (current == null) {
          try {
            current = await (widget.quoter ?? FirebaseDeliveryQuoter()).quote(
              destination,
            );
          } on DeliveryQuoteException catch (error) {
            if (widget.quoter == null &&
                Firebase.apps.isNotEmpty &&
                !error.message.contains('fora da área')) {
              current = _buildFallbackQuote(destination);
            } else {
              rethrow;
            }
          } catch (_) {
            if (widget.quoter == null && Firebase.apps.isNotEmpty) {
              current = _buildFallbackQuote(destination);
            } else {
              rethrow;
            }
          }
        }
        if (!current.isFresh()) {
          throw StateError('Cotacao expirada. O pedido nao foi enviado.');
        }
        _quoteCache.remember(destination, current);
        final payloadFee = (payload['deliveryFee'] as num).toDouble();
        if (current.fee != payloadFee) {
          debugPrint(
            'Checkout quote divergence (write): quoteInicial=$payloadFee (quoteId=${payload['deliveryQuoteId']}), quoteRecalculado=${current.fee} (quoteId=${current.id})',
          );
          final addressChanged =
              destination.latitude != _deliveryAddress.latitude ||
                  destination.longitude != _deliveryAddress.longitude ||
                  destination.countryCode != _deliveryAddress.countryCode;
          if (mounted && !addressChanged) {
            _applyQuote(_deliveryAddress, current);
          }
          if (addressChanged) {
            throw StateError(
              'A entrega mudou de valor. O pedido não foi enviado. Confira a cotação antes de continuar.',
            );
          }
          final updatedAmounts = LaunchFinancialPolicy.calculateOrderAmounts(
            subtotalCentavos: _subtotalCentavos,
            deliveryFeeCentavos: LaunchFinancialPolicy.toCentavos(
              current.fee,
              name: 'deliveryFee',
            ),
            requirePositiveTotal: true,
          );
          payload['deliveryFee'] = updatedAmounts.deliveryFee;
          payload['merchantNet'] = updatedAmounts.merchantNet;
          payload['totalBRL'] = updatedAmounts.totalBRL;
          payload['displayTotal'] = _convertFromBRL(updatedAmounts.totalBRL);
          final cashTenderedBrl = payload['cashTenderedBRL'];
          if (cashTenderedBrl is num) {
            final tenderedCentavos = LaunchFinancialPolicy.toCentavos(
              cashTenderedBrl.toDouble(),
              name: 'cashTenderedBRL',
            );
            final changeCentavos =
                tenderedCentavos - updatedAmounts.totalCentavos;
            payload['changeBRL'] = changeCentavos > 0
                ? LaunchFinancialPolicy.fromCentavos(changeCentavos)
                : 0.0;
          }
        }
        if (current.id != null) payload['deliveryQuoteId'] = current.id;
        final persisted = Map<String, dynamic>.from(payload)
          ..remove('createdAt')
          ..remove('exchangeRateCapturedAt');
        _writeStage = '[workspace]';
        await _workspace!.save({
          'pending': {
            'documentId': _pendingOrder!.reference.id,
            'payload': persisted,
          },
        });
        _writeStage = '[orders]';
        await _pendingOrder!.reference
            .set(_pendingPayload!)
            .timeout(const Duration(seconds: 20));
      },
    );
  }

  Future<void> _revisePending() async {
    if (_isLoading || _pendingOrder == null) return;
    setState(() => _isLoading = true);
    try {
      final result =
          await FirebaseFunctions.instanceFor(region: 'southamerica-east1')
              .httpsCallable('chamaeDescartarPropostaPedido')
              .call({'orderDocumentId': _pendingOrder!.reference.id}).timeout(
                  const Duration(seconds: 20));
      if (!mounted) return;
      if (result.data['cancelled'] == true) {
        Navigator.pop(context);
      } else {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: LocalizedText(
              'Seu pedido já foi recebido. Use Verificar pedido ou Retomar PIX para acompanhá-lo.',
            ),
          ),
        );
      }
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: LocalizedText(
              'Não foi possível confirmar a revisão. O carrinho foi mantido. Confira a conexão e tente novamente.',
            ),
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _isLoading = false);
    }
  }

  Future<void> _revalidateCart() async {
    for (final item in widget.cartItems) {
      final snapshot = await FirebaseFirestore.instance
          .collection('products')
          .doc(item.id)
          .get(const GetOptions(source: Source.server))
          .timeout(const Duration(seconds: 12));
      final issue = cartItemIssue(item, snapshot.data());
      if (issue != null) throw StateError(issue);
    }
  }

  Future<void> _checkEligibility(String? country, List<String> ids) async {
    final messages = context.l10n;
    try {
      final result =
          await FirebaseFunctions.instanceFor(region: 'southamerica-east1')
              .httpsCallable('chamaeConferirElegibilidadeCompra')
              .call({'countryCode': country, 'productIds': ids}).timeout(
                  const Duration(seconds: 15));
      if (result.data['eligible'] != true) {
        throw StateError(
          'Confira sua elegibilidade e os documentos para continuar.',
        );
      }
    } on FirebaseFunctionsException catch (error) {
      final details = error.details;
      if (details is Map &&
          [
            'AGE_PROVIDER_UNAVAILABLE',
            'AGE_VERIFICATION_REQUIRED',
            'AGE_PROOF_REQUIRED',
            'AGE_EVIDENCE_UNTRUSTED',
          ].contains(details['reason'])) {
        throw StateError(messages.ageRequired);
      }
      if (details is Map && details['reason'] == 'AGE_VERIFICATION_EXPIRED') {
        throw StateError(messages.ageExpired);
      }
      if (details is Map && details['reason'] == 'AGE_RESTRICTED') {
        throw StateError(
          'Um produto da sacola não está disponível para sua faixa etária neste destino.',
        );
      }
      throw StateError(
        'Não foi possível confirmar sua elegibilidade para a compra. Confira seus documentos no perfil e tente novamente.',
      );
    }
  }

  Future<void> _iniciarPagamentoPixReal() async {
    if (_isLoading) return;
    setState(() => _isLoading = true);
    try {
      final created = await _criarPedidoDocumento(aguardandoPix: true);
      if (!mounted) return;
      setState(() => _isLoading = false);
      if (_pendingPayload?['pixRequested'] != true) {
        if (!mounted) return;
        if (await _workspace!.completeOrder(created.reference.id)) {
          _notifyOrderConfirmed();
        }
        if (!mounted) return;
        Navigator.pushReplacement(
          context,
          MaterialPageRoute(
            builder: (_) => _trackingRoute(
              TrackingScreen(
                showConfirmation: true,
                orderId: created.orderId,
                documentId: created.reference.id,
              ),
            ),
          ),
        );
        return;
      }
      await showDialog<void>(
        context: context,
        barrierDismissible: false,
        builder: (dialogContext) => PixPaymentDialog(
          orderReference: created.reference,
          orderId: created.orderId,
          totalBRL:
              (_pendingPayload?['totalBRL'] as num?)?.toDouble() ?? _totalFinal,
          onPaid: () async {
            if (await _workspace!.completeOrder(created.reference.id)) {
              _notifyOrderConfirmed();
            }
            if (!mounted) return;
            Navigator.pushReplacement(
              context,
              MaterialPageRoute(
                builder: (context) => _trackingRoute(
                  TrackingScreen(
                    showConfirmation: true,
                    orderId: created.orderId,
                    documentId: created.reference.id,
                  ),
                ),
              ),
            );
          },
        ),
      );
    } catch (e, st) {
      debugPrint('$_writeStage Checkout _iniciarPagamentoPixReal erro: $e\n$st');
      await _clearUnsentPendingOnError(e);
      if (!mounted) return;
      setState(() => _isLoading = false);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: LocalizedText(
            _checkoutErrorText(
              e,
              'Não foi possível iniciar o PIX. Confira sua conexão e tente novamente.',
            ),
          ),
          backgroundColor: Colors.redAccent,
        ),
      );
    } finally {
      if (mounted && _isLoading) {
        setState(() => _isLoading = false);
      }
    }
  }

  static const bool _isStagingEnv =
      String.fromEnvironment('CHAMAE_ENV') == 'STAGING';

  String _checkoutErrorText(Object e, String fallback) {
    if (e is StateError) return e.message.toString();
    if (e is TimeoutException) {
      return 'Tempo esgotado ao enviar o pedido. Confira sua conexão e tente novamente.';
    }
    if (e is FirebaseException) {
      if (_isStagingEnv || kDebugMode) {
        return '$_writeStage [${e.code}] ${e.message ?? e}';
      }
      if (e.code == 'permission-denied') {
        return 'Permissão recusada ao enviar o pedido ($_writeStage ${e.code}). Confira seus dados e o horário da loja.';
      }
      if (e.code == 'failed-precondition') {
        return 'Não foi possível validar o pedido ($_writeStage ${e.code}). Atualize os dados e tente novamente.';
      }
      return '$fallback ($_writeStage ${e.code})';
    }
    return fallback;
  }

  Future<void> _clearUnsentPendingOnError(Object error) async {
    if (_pendingOrder == null) return;
    final shouldReset = error is StateError ||
        (error is FirebaseException &&
            const {
              'permission-denied',
              'invalid-argument',
              'failed-precondition',
            }.contains(error.code));
    if (!shouldReset) return;
    final exists =
        await (_orderAttempt?.existsOnServer() ?? Future.value(false))
            .catchError((_) => false);
    if (!exists && mounted) {
      setState(_resetPendingAttempt);
    }
  }

  Future<void> _gravarPedidoFirestore() async {
    if (_isLoading) return;
    setState(() => _isLoading = true);
    try {
      final created = await _criarPedidoDocumento(aguardandoPix: false);
      if (_pendingPayload?['pixRequested'] != true) {
        var cleared = false;
        try {
          cleared = await _workspace!.completeOrder(created.reference.id);
        } catch (e, st) {
          debugPrint('Checkout completeOrder non-fatal error: $e\n$st');
        }
        if (cleared) {
          _notifyOrderConfirmed();
        }
      }
      if (!mounted) return;
      Navigator.pushReplacement(
        context,
        MaterialPageRoute(
          builder: (context) => _trackingRoute(
            TrackingScreen(
              showConfirmation: true,
              orderId: created.orderId,
              documentId: created.reference.id,
            ),
          ),
        ),
      );
    } catch (e, st) {
      debugPrint('$_writeStage Checkout _gravarPedidoFirestore erro: $e\n$st');
      await _clearUnsentPendingOnError(e);
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: LocalizedText(
            _checkoutErrorText(
              e,
              'Não foi possível enviar o pedido. Confira sua conexão e tente novamente.',
            ),
          ),
          backgroundColor: Colors.redAccent,
        ),
      );
    } finally {
      if (mounted) {
        setState(() => _isLoading = false);
      }
    }
  }

  Widget _summaryLine(String label, String value, {bool total = false}) {
    final isWaiting = value.startsWith('Aguardando');
    return CommerceSummaryLine(
      label: label,
      value: value,
      labelStyle: TextStyle(
        fontSize: total ? 15.5 : 13,
        fontWeight: total ? FontWeight.w700 : FontWeight.w500,
      ),
      valueStyle: TextStyle(
        fontSize: isWaiting ? (total ? 14 : 12.5) : (total ? 18 : 13.5),
        color: total && !isWaiting ? AppColors.darkGold : AppColors.textMain,
        fontWeight: FontWeight.w700,
      ),
    );
  }

  Widget _paymentButton(String method, {required int flex}) {
    final selected = _paymentMethod == method;
    return Expanded(
      flex: flex,
      child: Semantics(
        selected: selected,
        button: true,
        child: InkWell(
          onTap: () => setState(() {
            _paymentMethod = method;
            _selectedCurrency =
                method == 'Dinheiro' ? widget.initialCurrency : 'BRL';
            if (method == 'Dinheiro' && _selectedCurrency == 'BRL') {
              _cashPaidCtrl.text = '0,00';
            } else {
              _cashPaidCtrl.clear();
            }
          }),
          borderRadius: BorderRadius.circular(10),
          child: Container(
            height: 42,
            padding: const EdgeInsets.symmetric(horizontal: 6),
            decoration: BoxDecoration(
              gradient: selected ? CustomerVisual.gold : null,
              color: selected ? null : AppColors.surfaceWhite,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: AppTheme.goldMid, width: 1),
            ),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Icon(
                  method == 'PIX'
                      ? Icons.pix_rounded
                      : method == 'Dinheiro'
                          ? Icons.payments_outlined
                          : Icons.credit_card_rounded,
                  size: 15,
                ),
                const SizedBox(width: 4),
                Flexible(
                  child: FittedBox(
                    fit: BoxFit.scaleDown,
                    child: Text(
                      localizedLabel(context,
                          method == 'Maquininha' ? 'Cartão na entrega' : method),
                      maxLines: 1,
                      softWrap: false,
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: method == 'Maquininha' ? 11.5 : 12,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ),
                if (selected && method == 'Dinheiro') ...[
                  const SizedBox(width: 4),
                  Container(
                    width: 16,
                    height: 16,
                    decoration: const BoxDecoration(
                      color: AppTheme.textDark,
                      shape: BoxShape.circle,
                    ),
                    child:
                        const Icon(Icons.check, size: 12, color: Colors.white),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _trackingRoute(Widget child) {
    final navigation = CommerceRouteNavigation.maybeOf(context);
    return navigation == null
        ? child
        : CommerceRouteNavigation(
            onSelected: navigation.onSelected,
            child: child,
          );
  }

  @override
  Widget build(BuildContext context) =>
      StoreHoursBuilder(builder: _buildScreen);

  Widget _buildScreen(BuildContext context, bool storeOpen, String hoursLabel) {
    if (_pendingOrder != null && !_isLoading) {
      return Scaffold(
        appBar: AppBar(title: const LocalizedText('Seu pedido')),
        body: SafeArea(
          child: SingleChildScrollView(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const Icon(Icons.receipt_long_outlined, size: 64),
                  const SizedBox(height: 24),
                  const LocalizedText(
                    'Seu pedido foi iniciado. Confira a confirmação para continuar.',
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: 24),
                  ElevatedButton(
                    onPressed: _pendingPayload?['pixRequested'] == true
                        ? _iniciarPagamentoPixReal
                        : _gravarPedidoFirestore,
                    child: LocalizedText(
                      _pendingPayload?['pixRequested'] == true
                          ? 'Retomar PIX'
                          : 'Verificar pedido',
                    ),
                  ),
                  TextButton(
                    onPressed: _revisePending,
                    child: const LocalizedText(
                      'Revisar sacola antes de enviar',
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
    }
    return Scaffold(
      appBar: CommerceAppBar(
        title: 'Finalizar pedido',
        address: _deliveryAddress.addressText,
        actions: const [LanguagePicker(compact: true)],
      ),
      persistentFooterButtons: !storeOpen ? [LocalizedText(hoursLabel)] : null,
      body: _isLoading
          ? const Center(
              child: SingleChildScrollView(
                child: CustomerFeedback(
                  title: 'Conferindo os detalhes do seu pedido',
                  message: 'Aguarde por aqui. Seu carrinho continua guardado.',
                  loading: true,
                ),
              ),
            )
          : SafeArea(
              top: false,
              child: GestureDetector(
                behavior: HitTestBehavior.translucent,
                onTap: () => FocusManager.instance.primaryFocus?.unfocus(),
                child: Column(
                  children: [
                    Expanded(
                      child: SingleChildScrollView(
                        padding: CustomerVisual.pagePadding(context),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            CommercePageTitle(
                              title: 'Finalizar Pedido',
                              subtitle:
                                  'Confira seus dados e escolha a forma de pagamento.',
                              onBack: () => Navigator.maybePop(context),
                            ),
                            if (!storeOpen)
                              const Padding(
                                padding: EdgeInsets.only(bottom: 12),
                                child: LocalizedText(
                                  'O catálogo continua disponível. Os pedidos voltam às 08:00 (MS).',
                                ),
                              ),
                            if (!_verified) ...[
                              const LocalizedText(
                                'Sua sessão precisa estar atualizada para comprar.',
                              ),
                              TextButton(
                                onPressed: _verifyAccount,
                                child: const LocalizedText('Atualizar sessão'),
                              ),
                            ],
                            if (_quoting) const LinearProgressIndicator(),
                            if (_quoteError != null)
                              CustomerFeedback(
                                title: _quoteError!,
                                message:
                                    'Confira o endereço e tente calcular a entrega novamente.',
                                icon: Icons.local_shipping_outlined,
                                onRetry: _refreshQuote,
                              ),
                            Container(
                              decoration: CustomerVisual.panel(),
                              padding: const EdgeInsets.all(12),
                              child: Row(
                                children: [
                                  Container(
                                    padding: const EdgeInsets.all(10),
                                    decoration: BoxDecoration(
                                      gradient: CustomerVisual.gold,
                                      borderRadius: BorderRadius.circular(14),
                                    ),
                                    child: const Icon(
                                      Icons.location_on_outlined,
                                      size: 25,
                                    ),
                                  ),
                                  const SizedBox(width: 10),
                                  Expanded(
                                    child: Column(
                                      crossAxisAlignment:
                                          CrossAxisAlignment.start,
                                      children: [
                                        const LocalizedText(
                                          'Endereço de entrega',
                                          style: TextStyle(fontSize: 11),
                                        ),
                                        const SizedBox(height: 3),
                                        Text(
                                          _deliveryAddress
                                                  .addressText.isNotEmpty
                                              ? _deliveryAddress.addressText
                                              : localizedLabel(
                                                  context,
                                                  'Endereço selecionado',
                                                ),
                                          style: const TextStyle(
                                            fontSize: 14,
                                            fontWeight: FontWeight.w800,
                                          ),
                                        ),
                                        if (_deliveryAddress.complement
                                            .trim()
                                            .isNotEmpty)
                                          Text(
                                            _deliveryAddress.complement.trim(),
                                            style:
                                                const TextStyle(fontSize: 11),
                                          ),
                                        if (_deliveryCountry != null)
                                          LocalizedText(
                                            'Destino: ${_deliveryCountry == 'BR' ? 'Brasil' : 'Paraguai'}',
                                            style: const TextStyle(
                                              fontSize: 10,
                                              color: AppColors.textSecondary,
                                            ),
                                          )
                                        else if (_deliveryAddress.countryCode !=
                                            null)
                                          const LocalizedText(
                                            'Destino fora da área atendida',
                                          )
                                        else
                                          TextButton(
                                            onPressed: _confirmCountry,
                                            child: const LocalizedText(
                                              'Confirmar país da entrega',
                                            ),
                                          ),
                                      ],
                                    ),
                                  ),
                                  TextButton(
                                    onPressed: _alterarEndereco,
                                    child: const LocalizedText('Alterar'),
                                  ),
                                ],
                              ),
                            ),
                            const SizedBox(height: 10),
                            Container(
                              decoration: CustomerVisual.panel(),
                              padding: const EdgeInsets.all(12),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.stretch,
                                children: [
                                  Row(
                                    children: [
                                      const Icon(
                                        Icons.shopping_cart_outlined,
                                        size: 19,
                                      ),
                                      const SizedBox(width: 6),
                                      const Expanded(
                                        child: LocalizedText(
                                          'Seu pedido',
                                          style: TextStyle(
                                            fontSize: 16,
                                            fontWeight: FontWeight.w600,
                                          ),
                                        ),
                                      ),
                                      if (Navigator.canPop(context))
                                        TextButton(
                                          style: TextButton.styleFrom(
                                            padding: const EdgeInsets.symmetric(
                                              horizontal: 8,
                                            ),
                                            minimumSize: const Size(0, 30),
                                            tapTargetSize: MaterialTapTargetSize
                                                .shrinkWrap,
                                          ),
                                          onPressed: () =>
                                              Navigator.pop(context),
                                          child: const LocalizedText(
                                              'Editar pedido'),
                                        ),
                                    ],
                                  ),
                                  for (final item in widget.cartItems)
                                    Padding(
                                      padding: const EdgeInsets.symmetric(
                                          vertical: 4),
                                      child: Row(
                                        children: [
                                          SizedBox(
                                            width: 44,
                                            height: 44,
                                            child: ProductImage(
                                                url: item.imageUrl),
                                          ),
                                          const SizedBox(width: 10),
                                          Expanded(
                                            child: Column(
                                              crossAxisAlignment:
                                                  CrossAxisAlignment.start,
                                              children: [
                                                Text(
                                                  item.name,
                                                  maxLines: 2,
                                                  overflow:
                                                      TextOverflow.ellipsis,
                                                  semanticsLabel: item.name,
                                                  style: const TextStyle(
                                                    fontSize: 13.5,
                                                    fontWeight: FontWeight.w600,
                                                  ),
                                                ),
                                                Text(
                                                  '${item.quantity}x • R\$ ${item.price.toStringAsFixed(2).replaceAll('.', ',')} un',
                                                  style: const TextStyle(
                                                    fontSize: 11.5,
                                                    color:
                                                        AppColors.textSecondary,
                                                  ),
                                                ),
                                              ],
                                            ),
                                          ),
                                          const SizedBox(width: 8),
                                          Flexible(
                                            fit: FlexFit.tight,
                                            child: Text(
                                              'R\$ ${item.totalPrice.toStringAsFixed(2).replaceAll('.', ',')}',
                                              textAlign: TextAlign.end,
                                              style: const TextStyle(
                                                fontSize: 14,
                                                fontWeight: FontWeight.w700,
                                              ),
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                ],
                              ),
                            ),
                            const CustomerSectionTitle(
                              title: 'Forma de pagamento',
                              icon: Icons.payments_outlined,
                            ),
                            Row(
                              children: [
                                _paymentButton('PIX', flex: 23),
                                const SizedBox(width: 8),
                                _paymentButton('Dinheiro', flex: 33),
                                if (_deliveryCountry == 'BR') ...[
                                  const SizedBox(width: 8),
                                  _paymentButton('Maquininha', flex: 44),
                                ],
                              ],
                            ),
                            if (!_splitPayment &&
                                _paymentMethod == 'Dinheiro') ...[
                              const SizedBox(height: 10),
                              Container(
                                padding: const EdgeInsets.all(12),
                                decoration: BoxDecoration(
                                  color: Colors.white,
                                  borderRadius:
                                      BorderRadius.circular(AppRadius.md),
                                  border: Border.all(
                                      color: AppTheme.goldMid, width: 1),
                                ),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    const LocalizedText(
                                      'Troco em Real',
                                      style: TextStyle(
                                          fontSize: 13.5,
                                          fontWeight: FontWeight.w700),
                                    ),
                                    const SizedBox(height: 4),
                                    const LocalizedText(
                                      'Troco para quanto?',
                                      style: TextStyle(
                                          fontSize: 12,
                                          color: AppColors.textSecondary),
                                    ),
                                    const SizedBox(height: 8),
                                    TextField(
                                      controller: _cashPaidCtrl,
                                      style: const TextStyle(
                                        fontSize: 18,
                                        fontWeight: FontWeight.w700,
                                        color: AppColors.darkGold,
                                      ),
                                      focusNode: _cashPaidFocus,
                                      keyboardType: _selectedCurrency == 'BRL'
                                          ? TextInputType.number
                                          : const TextInputType
                                              .numberWithOptions(
                                              decimal: true,
                                            ),
                                      textInputAction: TextInputAction.done,
                                      onTapOutside: (_) => FocusManager
                                          .instance.primaryFocus
                                          ?.unfocus(),
                                      onSubmitted: (_) => FocusManager
                                          .instance.primaryFocus
                                          ?.unfocus(),
                                      inputFormatters: _selectedCurrency ==
                                              'BRL'
                                          ? const [_BrlCentavosInputFormatter()]
                                          : [
                                              FilteringTextInputFormatter.allow(
                                                RegExp(r'[0-9,.]'),
                                              ),
                                            ],
                                      onChanged: (_) => setState(() {}),
                                      decoration: localizedDecoration(
                                        context,
                                        InputDecoration(
                                          prefixText: '$_cashCurrencyPrefix ',
                                          hintText: _selectedCurrency == 'PYG'
                                              ? 'Ex.: 100000'
                                              : '0,00',
                                          filled: true,
                                          fillColor: const Color(0xFFF5EFE2),
                                          prefixStyle: const TextStyle(
                                            fontSize: 18,
                                            fontWeight: FontWeight.w700,
                                            color: AppColors.darkGold,
                                          ),
                                          isDense: true,
                                          contentPadding:
                                              const EdgeInsets.symmetric(
                                            horizontal: 12,
                                            vertical: 11,
                                          ),
                                          border: OutlineInputBorder(
                                            borderRadius:
                                                BorderRadius.circular(10),
                                            borderSide: const BorderSide(
                                                color: AppTheme.goldMid),
                                          ),
                                          enabledBorder: OutlineInputBorder(
                                            borderRadius:
                                                BorderRadius.circular(10),
                                            borderSide: const BorderSide(
                                                color: AppTheme.goldMid),
                                          ),
                                          focusedBorder: OutlineInputBorder(
                                            borderRadius:
                                                BorderRadius.circular(10),
                                            borderSide: const BorderSide(
                                                color: AppColors.darkGold),
                                          ),
                                        ),
                                      ),
                                    ),
                                    const SizedBox(height: 6),
                                    const LocalizedText(
                                      'Inicie com R\$ 0,00 e digite o valor (as casas decimais atualizam ao digitar).',
                                      style: TextStyle(
                                          fontSize: 11,
                                          color: AppColors.textSecondary),
                                    ),
                                    const SizedBox(height: 6),
                                    if (_cashPaidAmount == null)
                                      const LocalizedText(
                                        'Sem troco',
                                        style: TextStyle(
                                          fontSize: 12.5,
                                          color: AppColors.textSecondary,
                                          fontWeight: FontWeight.w500,
                                        ),
                                      )
                                    else if (!_cashAmountIsEnough)
                                      const LocalizedText(
                                        'O valor para troco deve ser maior ou igual ao total do pedido.',
                                        style: TextStyle(
                                          fontSize: 12,
                                          fontWeight: FontWeight.w600,
                                          color: Colors.red,
                                        ),
                                      )
                                    else if (_cashChangeBRL <= 0)
                                      const LocalizedText(
                                        'Sem troco',
                                        style: TextStyle(
                                          fontSize: 12.5,
                                          color: AppColors.textSecondary,
                                          fontWeight: FontWeight.w500,
                                        ),
                                      )
                                    else
                                      LocalizedText(
                                        'Troco a receber: R\$ ${_formatNumberBR(_cashChangeBRL, decimals: 2)}',
                                        style: const TextStyle(
                                          fontSize: 12.5,
                                          fontWeight: FontWeight.w700,
                                          color: AppColors.darkGold,
                                        ),
                                      ),
                                  ],
                                ),
                              ),
                            ],
                            const SizedBox(height: 10),
                            Container(
                              decoration: CustomerVisual.panel(),
                              padding: const EdgeInsets.all(12),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.stretch,
                                children: [
                                  const Row(
                                    children: [
                                      Icon(Icons.person_outline, size: 18),
                                      SizedBox(width: 6),
                                      LocalizedText(
                                        'Dados para entrega',
                                        style: TextStyle(
                                          fontSize: 13,
                                          fontWeight: FontWeight.w800,
                                        ),
                                      ),
                                    ],
                                  ),
                                  const SizedBox(height: 8),
                                  if (_nameCtrl.text.isNotEmpty && !_editName)
                                    Row(
                                      children: [
                                        Expanded(
                                          child: Text(
                                            _nameCtrl.text.trim(),
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: const TextStyle(
                                              fontSize: 13.5,
                                              fontWeight: FontWeight.w600,
                                            ),
                                          ),
                                        ),
                                        TextButton(
                                          style: TextButton.styleFrom(
                                            foregroundColor: AppColors.darkGold,
                                            padding: const EdgeInsets.symmetric(
                                              horizontal: 8,
                                            ),
                                            minimumSize: const Size(0, 32),
                                            tapTargetSize: MaterialTapTargetSize
                                                .shrinkWrap,
                                          ),
                                          onPressed: () =>
                                              setState(() => _editName = true),
                                          child: const LocalizedText('Editar'),
                                        ),
                                      ],
                                    )
                                  else
                                    Padding(
                                      padding: const EdgeInsets.only(bottom: 8),
                                      child: TextField(
                                        controller: _nameCtrl,
                                        textCapitalization:
                                            TextCapitalization.words,
                                        textInputAction: TextInputAction.next,
                                        decoration: localizedDecoration(
                                          context,
                                          InputDecoration(
                                            labelText: 'Seu Nome *',
                                            prefixIcon: const Icon(
                                              Icons.person_outline_rounded,
                                            ),
                                            filled: true,
                                            fillColor: Colors.white,
                                            border: OutlineInputBorder(
                                              borderRadius:
                                                  BorderRadius.circular(12),
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                  if (_phoneCtrl.text.isNotEmpty && !_editPhone)
                                    Row(
                                      children: [
                                        Expanded(
                                          child: Text(
                                            _formatDisplayPhone(
                                                _phoneCtrl.text),
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: const TextStyle(
                                              fontSize: 13.5,
                                              fontWeight: FontWeight.w600,
                                            ),
                                          ),
                                        ),
                                        TextButton(
                                          style: TextButton.styleFrom(
                                            foregroundColor: AppColors.darkGold,
                                            padding: const EdgeInsets.symmetric(
                                              horizontal: 8,
                                            ),
                                            minimumSize: const Size(0, 32),
                                            tapTargetSize: MaterialTapTargetSize
                                                .shrinkWrap,
                                          ),
                                          onPressed: () =>
                                              setState(() => _editPhone = true),
                                          child: const LocalizedText('Editar'),
                                        ),
                                      ],
                                    )
                                  else
                                    TextField(
                                      controller: _phoneCtrl,
                                      keyboardType: TextInputType.phone,
                                      textInputAction: TextInputAction.done,
                                      inputFormatters: [
                                        FilteringTextInputFormatter.allow(
                                          RegExp(r'[0-9+() -]'),
                                        ),
                                        LengthLimitingTextInputFormatter(20),
                                      ],
                                      decoration: localizedDecoration(
                                        context,
                                        InputDecoration(
                                          labelText: 'Telefone / WhatsApp *',
                                          prefixIcon: const Icon(
                                            Icons.phone_outlined,
                                          ),
                                          filled: true,
                                          fillColor: Colors.white,
                                          border: OutlineInputBorder(
                                            borderRadius:
                                                BorderRadius.circular(12),
                                          ),
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                            const SizedBox(height: 10),
                            if (_hasAlcoholicOrAgeRestrictedItems)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 10),
                                child: Container(
                                  decoration: CustomerVisual.panel(),
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 12,
                                    vertical: 10,
                                  ),
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      const Row(
                                        children: [
                                          Icon(
                                            Icons.warning_amber_rounded,
                                            color: AppColors.darkGold,
                                            size: 18,
                                          ),
                                          SizedBox(width: 6),
                                          Expanded(
                                            child: Text(
                                              'Venda proibida para menores de 18 anos',
                                              style: TextStyle(
                                                fontSize: 13,
                                                fontWeight: FontWeight.w700,
                                              ),
                                            ),
                                          ),
                                        ],
                                      ),
                                      const SizedBox(height: 4),
                                      CheckboxListTile(
                                        activeColor: AppColors.darkGold,
                                        checkColor: Colors.white,
                                        side: const BorderSide(
                                            color: AppColors.darkGold),
                                        dense: true,
                                        visualDensity: VisualDensity.compact,
                                        contentPadding: EdgeInsets.zero,
                                        controlAffinity:
                                            ListTileControlAffinity.leading,
                                        value: _ageDeclarationAccepted,
                                        onChanged: (value) => setState(
                                          () => _ageDeclarationAccepted =
                                              value ?? false,
                                        ),
                                        title: const Text(
                                          'Declaro ter 18 anos ou mais e apresentarei documento oficial com foto ao entregador',
                                          style: TextStyle(fontSize: 12.5),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            Padding(
                              padding: const EdgeInsets.symmetric(vertical: 8),
                              child: Column(
                                children: [
                                  _summaryLine(
                                      'Subtotal', _formatCurrency(_subtotal)),
                                  const SizedBox(height: 6),
                                  _summaryLine(
                                    'Taxa de Entrega',
                                    _quote == null
                                        ? 'Aguardando cotação'
                                        : _formatCurrency(_deliveryFee),
                                  ),
                                  if (_quoteUsable) ...[
                                    const SizedBox(height: 4),
                                    DeliveryRouteDetails(
                                      quote: _quote!,
                                      countryCode: _deliveryCountry,
                                    ),
                                  ],
                                  const SizedBox(height: 6),
                                  _summaryLine(
                                    'Taxa de serviço',
                                    '+ ${_formatCurrency(_customerFee)}',
                                  ),
                                  const Divider(height: 16),
                                  _summaryLine(
                                    'TOTAL',
                                    _quote == null
                                        ? 'Aguardando entrega'
                                        : _formatCurrency(_totalFinal),
                                    total: true,
                                  ),
                                ],
                              ),
                            ),
                            const SizedBox(height: 12),
                            if (kEnableSplitPayment && splitPaymentEnabled)
                              Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 12,
                                  vertical: 8,
                                ),
                                decoration: BoxDecoration(
                                  color: Colors.white,
                                  borderRadius: BorderRadius.circular(12),
                                  border: Border.all(
                                      color: const Color(0xFFE0E0E0)),
                                ),
                                child: Row(
                                  children: [
                                    const Expanded(
                                      child: Column(
                                        crossAxisAlignment:
                                            CrossAxisAlignment.start,
                                        children: [
                                          LocalizedText(
                                            'Dividir pagamento',
                                            style: TextStyle(
                                              fontSize: 12,
                                              fontWeight: FontWeight.w900,
                                            ),
                                          ),
                                          LocalizedText(
                                            'Somente dinheiro • até 3 partes',
                                            style: TextStyle(
                                              fontSize: 10,
                                              color: Colors.black54,
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                    Switch(
                                      value: _splitPayment,
                                      onChanged: (value) {
                                        setState(() {
                                          _splitPayment = value;
                                          if (!value) _paymentParts.clear();
                                        });
                                      },
                                    ),
                                  ],
                                ),
                              ),
                            const SizedBox(height: 12),
                            if (kEnableSplitPayment && _splitPayment) ...[
                              Container(
                                padding: const EdgeInsets.all(14),
                                decoration: BoxDecoration(
                                  color: Colors.white,
                                  borderRadius:
                                      BorderRadius.circular(AppRadius.md),
                                  border: Border.all(
                                      color: const Color(0xFFE0E0E0)),
                                ),
                                child: Column(
                                  children: [
                                    for (var i = 0;
                                        i < _paymentParts.length;
                                        i++)
                                      ListTile(
                                        dense: true,
                                        contentPadding: EdgeInsets.zero,
                                        title: LocalizedText(
                                          _partLabel(_paymentParts[i]),
                                          style: const TextStyle(
                                            fontSize: 12,
                                            fontWeight: FontWeight.w800,
                                          ),
                                        ),
                                        trailing: IconButton(
                                          icon:
                                              const Icon(Icons.close, size: 18),
                                          onPressed: () => setState(
                                              () => _paymentParts.removeAt(i)),
                                        ),
                                      ),
                                    Row(
                                      children: [
                                        Expanded(
                                          child: LocalizedText(
                                            'Restante: R\$ ${_formatNumberBR(_splitRemainingBRL, decimals: 2)}',
                                            style: const TextStyle(
                                              fontWeight: FontWeight.w900,
                                            ),
                                          ),
                                        ),
                                        TextButton.icon(
                                          onPressed: _paymentParts.length < 3 &&
                                                  _splitRemainingBRL > .005
                                              ? _addPaymentPart
                                              : null,
                                          icon: const Icon(Icons.add),
                                          label:
                                              const LocalizedText('Adicionar'),
                                        ),
                                      ],
                                    ),
                                    if (_splitOverpaymentBRL > 0 &&
                                        !_splitHasNonCashOverpayment) ...[
                                      const SizedBox(height: 6),
                                      Align(
                                        alignment: Alignment.centerLeft,
                                        child: LocalizedText(
                                          'Troco em Real: R\$ ${_formatNumberBR(_splitCashChangeBRL, decimals: 2)}',
                                          style: const TextStyle(
                                            fontSize: 13,
                                            fontWeight: FontWeight.w900,
                                          ),
                                        ),
                                      ),
                                    ],
                                  ],
                                ),
                              ),
                              const SizedBox(height: 12),
                            ],
                            if (_deliveryCountry == 'PY')
                              Padding(
                                padding: const EdgeInsets.only(bottom: 12),
                                child: Text(
                                  Localizations.localeOf(context)
                                              .languageCode ==
                                          'es'
                                      ? 'La entrega en Paraguay espera la autorización comercial y aduanera. No se creará un pedido.'
                                      : 'A entrega no Paraguai aguarda autorização comercial e aduaneira. Nenhum pedido será criado.',
                                  style:
                                      const TextStyle(color: AppColors.error),
                                ),
                              ),
                            if (_activeOrder != null)
                              Container(
                                margin: const EdgeInsets.only(bottom: 12),
                                padding: const EdgeInsets.all(14),
                                decoration: CustomerVisual.panel(),
                                child: Column(
                                  crossAxisAlignment:
                                      CrossAxisAlignment.stretch,
                                  children: [
                                    Row(
                                      children: [
                                        const Icon(
                                          Icons.info_outline_rounded,
                                          color: AppColors.darkGold,
                                          size: 20,
                                        ),
                                        const SizedBox(width: 8),
                                        Expanded(
                                          child: LocalizedText(
                                            'Você já possui um pedido ativo (${_activeOrder!['id'] ?? _activeOrder!['_documentId'] ?? ''}).',
                                            maxLines: 2,
                                            overflow: TextOverflow.ellipsis,
                                            style: const TextStyle(
                                              fontWeight: FontWeight.w800,
                                              fontSize: 13,
                                            ),
                                          ),
                                        ),
                                      ],
                                    ),
                                    const SizedBox(height: 6),
                                    const LocalizedText(
                                      'Aguarde a conclusão ou acompanhe seu pedido atual antes de finalizar um novo.',
                                      style: TextStyle(
                                        fontSize: 12,
                                        color: AppColors.textSecondary,
                                      ),
                                    ),
                                    const SizedBox(height: 10),
                                    GoldPrimaryButton(
                                      label: 'Acompanhar pedido ativo',
                                      icon: Icons.delivery_dining_rounded,
                                      onPressed: () {
                                        final docId =
                                            _activeOrder!['_documentId']
                                                ?.toString();
                                        final friendlyId = _activeOrder!['id']
                                                    ?.toString()
                                                    .trim()
                                                    .isNotEmpty ==
                                                true
                                            ? _activeOrder!['id']
                                                .toString()
                                                .trim()
                                            : (docId ?? '');
                                        if (friendlyId.isEmpty && docId == null) {
                                          return;
                                        }
                                        Navigator.push(
                                          context,
                                          MaterialPageRoute(
                                            builder: (_) => TrackingScreen(
                                              orderId: friendlyId.isNotEmpty
                                                  ? friendlyId
                                                  : docId!,
                                              documentId: docId,
                                            ),
                                          ),
                                        );
                                      },
                                    ),
                                  ],
                                ),
                              ),
                            GoldPrimaryButton(
                              label: 'Finalizar pedido',
                              icon: Icons.check_circle_outline,
                              onPressed: _activeOrder != null ||
                                      _quoting ||
                                      !_quoteUsable ||
                                      !storeOpen ||
                                      _deliveryCountry == 'PY' ||
                                      (_hasAlcoholicOrAgeRestrictedItems &&
                                          !_ageDeclarationAccepted)
                                  ? null
                                  : () {
                                      if (!_validarDadosCliente()) return;
                                      if (_splitPayment) {
                                        if (_paymentParts.length < 2) {
                                          ScaffoldMessenger.of(context)
                                              .showSnackBar(
                                            const SnackBar(
                                              content: LocalizedText(
                                                'Adicione pelo menos 2 partes do pagamento.',
                                              ),
                                            ),
                                          );
                                          return;
                                        }
                                        if (_splitPaidBRL + 0.005 <
                                            _totalFinal) {
                                          ScaffoldMessenger.of(context)
                                              .showSnackBar(
                                            const SnackBar(
                                              content: LocalizedText(
                                                'Ainda existe valor restante no pagamento.',
                                              ),
                                            ),
                                          );
                                          return;
                                        }
                                        if (_splitHasNonCashOverpayment) {
                                          ScaffoldMessenger.of(context)
                                              .showSnackBar(
                                            const SnackBar(
                                              content: LocalizedText(
                                                'PIX e maquininha não podem gerar troco. Ajuste os valores.',
                                              ),
                                            ),
                                          );
                                          return;
                                        }
                                      }
                                      if (!_splitPayment &&
                                          _paymentMethod == 'Dinheiro') {
                                        if (_cashPaidAmount != null &&
                                            !_cashAmountIsEnough) {
                                          ScaffoldMessenger.of(context)
                                              .showSnackBar(
                                            const SnackBar(
                                              content: LocalizedText(
                                                'O valor para troco deve ser maior ou igual ao total do pedido.',
                                              ),
                                            ),
                                          );
                                          return;
                                        }
                                      }
                                      if (_splitPayment) {
                                        final hasInvalidPart =
                                            _paymentParts.any(
                                          (part) =>
                                              part['method'] != 'Dinheiro',
                                        );
                                        if (hasInvalidPart) {
                                          ScaffoldMessenger.of(context)
                                              .showSnackBar(
                                            const SnackBar(
                                              content: LocalizedText(
                                                'Pagamento dividido aceita somente dinheiro.',
                                              ),
                                            ),
                                          );
                                          return;
                                        }
                                        _gravarPedidoFirestore();
                                      } else if (_paymentMethod == 'PIX') {
                                        _iniciarPagamentoPixReal();
                                      } else {
                                        _gravarPedidoFirestore();
                                      }
                                    },
                            ),
                            const CommerceTrustStrip(),
                          ],
                        ),
                      ),
                    ),
                    if (_cashPaidFocus.hasFocus &&
                        (Theme.of(context).platform == TargetPlatform.iOS ||
                            MediaQuery.viewInsetsOf(context).bottom > 0))
                      Container(
                        width: double.infinity,
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 4,
                        ),
                        decoration: const BoxDecoration(
                          color: AppTheme.lightBg,
                          border: Border(
                            top: BorderSide(
                              color: AppColors.borderLight,
                              width: 1,
                            ),
                          ),
                        ),
                        child: Align(
                          alignment: Alignment.centerRight,
                          child: TextButton(
                            onPressed: () =>
                                FocusManager.instance.primaryFocus?.unfocus(),
                            child: const Text(
                              'Concluir',
                              style: TextStyle(
                                color: AppColors.darkGold,
                                fontWeight: FontWeight.w800,
                                fontSize: 15,
                              ),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ),
    );
  }
}
