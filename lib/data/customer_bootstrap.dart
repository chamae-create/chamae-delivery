import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';

const Set<String> _transientFirestoreCodes = {
  'unavailable',
  'deadline-exceeded',
  'aborted',
  'internal',
  'unknown',
  'network-request-failed',
};

bool isTransientCustomerNetworkError(Object error) {
  if (error is TimeoutException) return true;
  if (error is FirebaseException) {
    return _transientFirestoreCodes.contains(error.code.trim().toLowerCase());
  }
  return false;
}

Future<T> retryTransientCustomerOp<T>(
  Future<T> Function() action, {
  int maxAttempts = 3,
}) async {
  var attempt = 0;
  while (true) {
    attempt++;
    try {
      return await action();
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientCustomerNetworkError(error)) {
        rethrow;
      }
      await Future<void>.delayed(Duration(milliseconds: 350 * attempt));
    }
  }
}

/// Logs only operation/collection/error code, without UID or document paths.
Future<T> customerAccess<T>(
  String operation,
  String path,
  String uid,
  Future<T> Function() action,
) async {
  final active = FirebaseAuth.instance.currentUser;
  if (active?.uid != uid) {
    throw StateError('Sua sessão mudou. Entre novamente.');
  }
  if (kDebugMode) {
    debugPrint(
      '[customer-bootstrap] operation=$operation '
      'collection=${path.split('/').first}',
    );
  }
  try {
    final result = await action();
    if (FirebaseAuth.instance.currentUser?.uid != uid) {
      throw StateError('Sua sessão mudou. Entre novamente.');
    }
    return result;
  } on FirebaseException catch (error) {
    if (kDebugMode) {
      debugPrint(
        '[customer-bootstrap] operation=$operation '
        'collection=${path.split('/').first} code=${error.code}',
      );
    }
    rethrow;
  }
}

/// Reads existing customer documents normally (with offline cache fallback on
/// transient network oscillations) and runs an atomic online transaction ONLY
/// when the document truly does not exist yet.
Future<Map<String, dynamic>> initializeCustomerDocument(
  DocumentReference<Map<String, dynamic>> ref,
  String uid,
  Map<String, dynamic> initial,
) =>
    customerAccess(
      'get-or-create',
      ref.path,
      uid,
      () async {
        DocumentSnapshot<Map<String, dynamic>> snapshot;
        try {
          snapshot = await retryTransientCustomerOp(
            () => ref.get().timeout(const Duration(seconds: 8)),
          );
        } catch (error) {
          if (!isTransientCustomerNetworkError(error)) rethrow;
          final cached = await ref.get(const GetOptions(source: Source.cache));
          if (cached.exists) {
            return cached.data() ?? <String, dynamic>{};
          }
          rethrow;
        }

        if (snapshot.exists) {
          return snapshot.data() ?? <String, dynamic>{};
        }

        return retryTransientCustomerOp(
          () => ref.firestore.runTransaction((tx) async {
            final txSnap = await tx.get(ref);
            if (txSnap.exists) return txSnap.data() ?? <String, dynamic>{};
            if (FirebaseAuth.instance.currentUser?.uid != uid) {
              throw StateError('Sua sessão mudou. Entre novamente.');
            }
            tx.set(ref, initial);
            // Local onboarding does not depend on unresolved server timestamps.
            return <String, dynamic>{};
          }).timeout(const Duration(seconds: 10)),
        );
      },
    );
