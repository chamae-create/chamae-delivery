import 'dart:async';
import 'dart:math';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/foundation.dart';

import '../core/models.dart';

class DeliveryQuoteException implements Exception {
  final String message;
  const DeliveryQuoteException(this.message);
}

bool isWithinTwinCityBorderRegion(double latitude, double longitude) =>
    latitude.isFinite &&
    longitude.isFinite &&
    latitude >= -22.85 &&
    latitude <= -22.20 &&
    longitude >= -56.05 &&
    longitude <= -55.40;

String inferBorderCountryCode({
  required double latitude,
  required double longitude,
  String text = '',
  String city = '',
}) {
  final normalized = '${city.trim()} ${text.trim()}'.toLowerCase();
  if (normalized.contains('pedro juan') ||
      normalized.contains('pjc') ||
      normalized.contains('paraguay') ||
      normalized.contains('paraguai') ||
      normalized.contains('amambay')) {
    return 'PY';
  }
  if (normalized.contains('ponta porã') ||
      normalized.contains('ponta pora') ||
      normalized.contains('mato grosso do sul') ||
      normalized.contains('brasil') ||
      normalized.contains('brazil')) {
    return 'BR';
  }
  // Diagonal approximation of Linha Internacional (Av. Internacional / Dr. Francia)
  // separating Ponta Porã (east, BR) and Pedro Juan Caballero (west, PY).
  final borderLongitude = -55.7342 + (latitude - (-22.5360)) * (-0.82);
  return longitude < borderLongitude ? 'PY' : 'BR';
}

DeliveryAddress normalizeBorderDestination(DeliveryAddress destination) {
  final raw = destination.countryCode?.trim();
  if (raw == null || raw.isEmpty) {
    return destination;
  }
  final upper = raw.toUpperCase();
  if (upper == 'BR' || upper == 'PY') {
    return upper == destination.countryCode
        ? destination
        : destination.copyWith(countryCode: upper);
  }
  final lower = raw.toLowerCase();
  if (lower == 'brasil' || lower == 'brazil') {
    return destination.copyWith(countryCode: 'BR');
  }
  if (lower == 'paraguai' || lower == 'paraguay') {
    return destination.copyWith(countryCode: 'PY');
  }
  return destination;
}

DeliveryAddress resolveBorderDestinationForQuote(DeliveryAddress destination) {
  final normalized = normalizeBorderDestination(destination);
  if (normalized.countryCode == 'BR' || normalized.countryCode == 'PY') {
    return normalized;
  }
  if (normalized.confirmed &&
      normalized.hasCoordinates &&
      isWithinTwinCityBorderRegion(
        normalized.latitude,
        normalized.longitude,
      )) {
    final inferred = inferBorderCountryCode(
      latitude: normalized.latitude,
      longitude: normalized.longitude,
      text: normalized.addressText,
      city: normalized.city,
    );
    return normalized.copyWith(countryCode: inferred);
  }
  return normalized;
}

class DeliveryQuote {
  final double fee;
  final String? id;
  final String mode;
  final double? distanceMeters;
  final String? version, routingProvider;
  final int? quotedAtMs, expiresAtMs;
  final String? verifiedCountryCode;

  const DeliveryQuote(
    this.fee,
    this.id,
    this.mode, {
    this.distanceMeters,
    this.version,
    this.routingProvider,
    this.quotedAtMs,
    this.expiresAtMs,
    this.verifiedCountryCode,
  });

  bool isFresh({int? nowMs}) =>
      mode == 'routeBands' &&
      id != null &&
      RegExp(r'^[a-f0-9]{64}$').hasMatch(id!) &&
      version?.isNotEmpty == true &&
      routingProvider?.isNotEmpty == true &&
      fee.isFinite &&
      fee >= 0 &&
      distanceMeters != null &&
      distanceMeters!.isFinite &&
      distanceMeters! >= 0 &&
      distanceMeters! <= 30000 &&
      quotedAtMs != null &&
      expiresAtMs != null &&
      expiresAtMs! > quotedAtMs! &&
      expiresAtMs! > (nowMs ?? DateTime.now().millisecondsSinceEpoch);

  factory DeliveryQuote.fromMap(dynamic data, {String? verifiedCountryCode}) {
    if (data is! Map) throw StateError('Cotação de entrega incompleta.');
    final fee = data['deliveryFee'];
    final distance = data['distanceMeters'];
    final created = data['quotedAtMs'], expires = data['expiresAtMs'];
    if (data['mode'] != 'routeBands' ||
        fee is! num ||
        !fee.isFinite ||
        fee < 0 ||
        distance is! num ||
        !distance.isFinite ||
        distance < 0 ||
        distance > 30000 ||
        data['quoteId'] is! String ||
        !RegExp(r'^[a-f0-9]{64}$').hasMatch(data['quoteId']) ||
        data['version'] is! String ||
        (data['version'] as String).isEmpty ||
        data['distanceUnit'] != 'm' ||
        data['distanceSource'] != 'route' ||
        data['routingProvider'] is! String ||
        (data['routingProvider'] as String).isEmpty ||
        created is! int ||
        expires is! int ||
        expires <= created ||
        expires <= DateTime.now().millisecondsSinceEpoch) {
      throw StateError('Cotação de entrega inválida ou expirada.');
    }
    return DeliveryQuote(
      fee.toDouble(),
      data['quoteId'],
      'routeBands',
      distanceMeters: distance.toDouble(),
      version: data['version'],
      routingProvider: data['routingProvider'],
      quotedAtMs: created,
      expiresAtMs: expires,
      verifiedCountryCode: verifiedCountryCode,
    );
  }
}

// Widget-lifetime reuse only; never a financial authority or offline quote.
class DeliveryQuoteCache {
  DeliveryQuote? _value;
  DeliveryAddress? _destination;
  DeliveryQuote? forDestination(DeliveryAddress address, {int? nowMs}) {
    final previous = _destination;
    if (previous == null ||
        !address.confirmed ||
        !address.hasCoordinates ||
        !['BR', 'PY'].contains(address.countryCode) ||
        previous.latitude != address.latitude ||
        previous.longitude != address.longitude ||
        previous.countryCode != address.countryCode ||
        _value?.isFresh(nowMs: nowMs) != true) {
      return null;
    }
    return _value;
  }

  void remember(DeliveryAddress address, DeliveryQuote quote) {
    _destination = address;
    _value = quote;
  }

  void clear() {
    _value = null;
    _destination = null;
  }
}

abstract class DeliveryQuoter {
  Future<DeliveryQuote> quote(DeliveryAddress destination);
}

class FirebaseDeliveryQuoter implements DeliveryQuoter {
  static const Set<String> _transientCodes = {
    'unavailable',
    'deadline-exceeded',
    'aborted',
    'internal',
  };

  static String _newRequestId() => List.generate(
        24,
        (_) => Random.secure().nextInt(16).toRadixString(16),
      ).join();

  Future<HttpsCallableResult<dynamic>> _callServer(
    DeliveryAddress target,
  ) async {
    var attempt = 0;
    while (true) {
      attempt++;
      final requestId = _newRequestId();
      try {
        return await FirebaseFunctions.instanceFor(
          region: 'southamerica-east1',
        ).httpsCallable('chamaeCotarEntrega').call({
          'destination': target.toMap(),
          'requestId': requestId,
        }).timeout(const Duration(seconds: 30));
      } on TimeoutException {
        if (attempt >= 2) {
          throw const DeliveryQuoteException(
            'Não foi possível calcular a entrega agora. Confira sua conexão e tente novamente.',
          );
        }
        await Future<void>.delayed(const Duration(milliseconds: 450));
      } on FirebaseFunctionsException catch (error) {
        if (attempt < 2 &&
            _transientCodes.contains(error.code.trim().toLowerCase())) {
          await Future<void>.delayed(const Duration(milliseconds: 450));
          continue;
        }
        rethrow;
      }
    }
  }

  @override
  Future<DeliveryQuote> quote(DeliveryAddress destination) async {
    final normalized = resolveBorderDestinationForQuote(destination);
    try {
      final result = await _callServer(normalized);
      return DeliveryQuote.fromMap(
        result.data,
        verifiedCountryCode: normalized.countryCode,
      );
    } on DeliveryQuoteException {
      rethrow;
    } on FirebaseFunctionsException catch (error) {
      final details = error.details;
      final reason = details is Map ? details['reason']?.toString() : null;
      if (reason == 'OUT_OF_RANGE') {
        throw const DeliveryQuoteException(
          'Este endereço está fora da área de entrega disponível no momento.',
        );
      }
      // On the Ponta Porã (BR) / Pedro Juan Caballero (PY) border street,
      // device geocoding can guess the opposite side of Linha Internacional
      // compared to server-side Google Geocoding v4. Reconcile once with the
      // alternate twin-city country so server quote & order stay 100% aligned.
      if (reason == 'DESTINATION_COUNTRY_UNVERIFIED' &&
          normalized.confirmed &&
          normalized.hasCoordinates &&
          ['BR', 'PY'].contains(normalized.countryCode) &&
          isWithinTwinCityBorderRegion(
            normalized.latitude,
            normalized.longitude,
          )) {
        final altCountry = normalized.countryCode == 'PY' ? 'BR' : 'PY';
        try {
          final reconciled = await _callServer(
            normalized.copyWith(countryCode: altCountry),
          );
          return DeliveryQuote.fromMap(
            reconciled.data,
            verifiedCountryCode: altCountry,
          );
        } on FirebaseFunctionsException catch (retryError) {
          final retryDetails = retryError.details;
          if (retryDetails is Map &&
              retryDetails['reason'] == 'OUT_OF_RANGE') {
            throw const DeliveryQuoteException(
              'Este endereço está fora da área de entrega disponível no momento.',
            );
          }
          if (kDebugMode) {
            debugPrint(
            'chamaeCotarEntrega border retry failed (${retryError.code}): ${retryError.message}',
          );
          }
        } catch (retryError) {
          if (kDebugMode) debugPrint('chamaeCotarEntrega border retry failed: $retryError');
        }
      }
      if (kDebugMode) debugPrint('chamaeCotarEntrega error (${error.code}): ${error.message}');
      throw DeliveryQuoteException(deliveryQuoteErrorMessage(error));
    }
  }
}

// A destination change invalidates the previous quote immediately. Results from
// older requests cannot overwrite a newer destination, even if they arrive last.
class DeliveryQuoteController extends ChangeNotifier {
  final DeliveryQuoter quoter;
  DeliveryQuoteController(this.quoter);
  DeliveryAddress? destination;
  DeliveryQuote? value;
  String? error;
  bool loading = false, _disposed = false;
  int _generation = 0;
  Timer? _expiry;

  void clear() {
    if (_disposed) return;
    _generation++;
    _expiry?.cancel();
    destination = null;
    value = null;
    error = null;
    loading = false;
    notifyListeners();
  }

  Future<void> refresh(DeliveryAddress address) async {
    if (_disposed) return;
    final generation = ++_generation;
    _expiry?.cancel();
    final normalized = normalizeBorderDestination(address);
    destination = normalized;
    value = null;
    error = null;
    loading = true;
    notifyListeners();
    try {
      if (!normalized.confirmed ||
          !normalized.hasCoordinates ||
          !['BR', 'PY'].contains(normalized.countryCode)) {
        throw const DeliveryQuoteException('Confirme o destino da entrega.');
      }
      final result = await quoter.quote(normalized);
      if (_disposed || generation != _generation) return;
      if (!result.isFresh()) {
        throw const DeliveryQuoteException(
          'Cotacao expirada. Calcule a entrega novamente.',
        );
      }
      if (result.verifiedCountryCode != null &&
          ['BR', 'PY'].contains(result.verifiedCountryCode)) {
        destination = normalized.copyWith(
          countryCode: result.verifiedCountryCode,
        );
      }
      value = result;
      _expiry = Timer(
        Duration(
          milliseconds:
              result.expiresAtMs! - DateTime.now().millisecondsSinceEpoch,
        ),
        () {
          if (generation != _generation) return;
          value = null;
          error = 'Cotacao expirada. Calcule a entrega novamente.';
          notifyListeners();
        },
      );
    } catch (e) {
      if (_disposed || generation != _generation) return;
      error = e is DeliveryQuoteException
          ? e.message
          : 'Não foi possível calcular a entrega agora. Tente novamente.';
    } finally {
      if (!_disposed && generation == _generation) {
        loading = false;
        notifyListeners();
      }
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _expiry?.cancel();
    _generation++;
    super.dispose();
  }
}

// Public error categories only; never surface provider messages or request data.
String deliveryQuoteErrorMessage(FirebaseFunctionsException error) {
  final details = error.details;
  final reason = details is Map ? details['reason']?.toString() : null;
  if (reason == 'OUT_OF_RANGE') {
    return 'Este endereço está fora da área de entrega disponível no momento.';
  }
  if (reason == 'DESTINATION_COUNTRY_UNVERIFIED') {
    return 'Não foi possível calcular a entrega agora. Tente novamente.';
  }
  return switch (error.code) {
    'permission-denied' =>
      'Esta conta não está autorizada a calcular a entrega. Contate o suporte.',
    'unauthenticated' =>
      'Entre novamente na sua conta para calcular a entrega.',
    'resource-exhausted' =>
      'Limite de cotações atingido. Aguarde antes de tentar novamente.',
    'failed-precondition' =>
      'Não foi possível calcular a entrega agora. Tente novamente.',
    _ =>
      'Não foi possível calcular a entrega agora. Confira sua conexão e tente novamente.',
  };
}
