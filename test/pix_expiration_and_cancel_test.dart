import 'dart:async';

import 'package:chamae_delivery/core/theme.dart';
import 'package:chamae_delivery/screens/tracking_view.dart';
import 'package:chamae_delivery/widgets/pix_payment_dialog.dart';
import 'package:chamae_delivery/widgets/pix_payment_presentation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('PIX 5-minute countdown & expiration', () {
    test('formatCountdown formats 5:00 down to 00:00 accurately', () {
      expect(
        PixPaymentPresentation.formatCountdown(const Duration(minutes: 5)),
        '05:00',
      );
      expect(
        PixPaymentPresentation.formatCountdown(
          const Duration(minutes: 4, seconds: 59),
        ),
        '04:59',
      );
      expect(
        PixPaymentPresentation.formatCountdown(const Duration(seconds: 9)),
        '00:09',
      );
      expect(
        PixPaymentPresentation.formatCountdown(Duration.zero),
        '00:00',
      );
    });

    testWidgets(
      'displays live countdown, hides QR and Copia e Cola at 00:00, and invokes expiration check',
      (tester) async {
        var fakeNow = DateTime(2026, 12, 14, 12, 0, 0);
        final expiresAt = fakeNow.add(const Duration(seconds: 3));
        final controller = StreamController<Map<String, dynamic>?>.broadcast();
        addTearDown(controller.close);

        String? verifiedOrderId;

        await tester.pumpWidget(
          MaterialApp(
            theme: AppTheme.lightTheme,
            home: Scaffold(
              body: PixPaymentDialog(
                orderReference: null,
                orderDocumentId: 'ord-pix-1',
                orderId: '#CH-PIX00001',
                totalBRL: 32.0,
                orderStream: controller.stream,
                currentUid: () => 'uid-1',
                now: () => fakeNow,
                verifyExpirationCall: (orderId) async {
                  verifiedOrderId = orderId;
                  return {'action': 'expired_and_cancelled'};
                },
                cancelOrderCall: (orderId) async => {'ok': true},
                onPaid: () async {},
              ),
            ),
          ),
        );

        controller.add({
          'customerUid': 'uid-1',
          'status': 'Aguardando pagamento',
          'paymentStatus': 'Aguardando confirmação',
          'mercadoPagoCreateStatus': 'created',
          'mercadoPagoQrCode': '00020126580014BR.GOV.BCB.PIX0114CHAVE',
          'pixExpiresAt': expiresAt,
        });
        await tester.pump();

        expect(find.byKey(const ValueKey('pix-countdown-timer')), findsOneWidget);
        expect(find.text('Expira em 00:03'), findsOneWidget);
        expect(find.byKey(const ValueKey('pix-qr-container')), findsOneWidget);
        expect(
          find.byKey(const ValueKey('pix-copy-paste-container')),
          findsOneWidget,
        );
        expect(
          find.byKey(const ValueKey('pix-cancel-order-button')),
          findsOneWidget,
        );

        // Advance 1 second -> 00:02
        fakeNow = fakeNow.add(const Duration(seconds: 1));
        await tester.pump(const Duration(seconds: 1));
        expect(find.text('Expira em 00:02'), findsOneWidget);

        // Advance past expiration -> 00:00, hides QR & Copia e Cola, triggers server check
        fakeNow = fakeNow.add(const Duration(seconds: 2));
        await tester.pump(const Duration(seconds: 1));
        await tester.pump();

        expect(find.byKey(const ValueKey('pix-expired-state')), findsOneWidget);
        expect(find.byKey(const ValueKey('pix-qr-container')), findsNothing);
        expect(
          find.byKey(const ValueKey('pix-copy-paste-container')),
          findsNothing,
        );
        expect(verifiedOrderId, 'ord-pix-1');

        await tester.pumpWidget(const SizedBox());
      },
    );

    testWidgets(
      'customer can cancel PIX order during 5-minute window via confirmation dialog',
      (tester) async {
        final now = DateTime(2026, 12, 14, 12, 0, 0);
        final controller = StreamController<Map<String, dynamic>?>.broadcast();
        addTearDown(controller.close);

        String? cancelledOrderId;
        var onCancelledCalled = false;

        await tester.pumpWidget(
          MaterialApp(
            theme: AppTheme.lightTheme,
            home: Builder(
              builder: (context) => Scaffold(
                body: ElevatedButton(
                  onPressed: () => showDialog<void>(
                    context: context,
                    builder: (_) => PixPaymentDialog(
                      orderReference: null,
                      orderDocumentId: 'ord-pix-2',
                      orderId: '#CH-PIX00002',
                      totalBRL: 50.0,
                      orderStream: controller.stream,
                      currentUid: () => 'uid-1',
                      now: () => now,
                      cancelOrderCall: (orderId) async {
                        cancelledOrderId = orderId;
                        return {'ok': true, 'status': 'Cancelado'};
                      },
                      onCancelled: () async {
                        onCancelledCalled = true;
                      },
                      onPaid: () async {},
                    ),
                  ),
                  child: const Text('Abrir PIX'),
                ),
              ),
            ),
          ),
        );

        await tester.tap(find.text('Abrir PIX'));
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 300));

        controller.add({
          'customerUid': 'uid-1',
          'status': 'Aguardando pagamento',
          'paymentStatus': 'Aguardando confirmação',
          'mercadoPagoCreateStatus': 'created',
          'mercadoPagoQrCode': '00020126580014BR.GOV.BCB.PIX0114CHAVE',
          'pixExpiresAt': now.add(const Duration(minutes: 5)),
        });
        await tester.pump();
        await tester.pump();

        expect(find.text('Expira em 05:00'), findsOneWidget);
        await tester.tap(find.byKey(const ValueKey('pix-cancel-order-button')));
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 300));

        expect(find.text('Cancelar pedido?'), findsOneWidget);
        await tester.tap(
          find.byKey(const ValueKey('confirm-cancel-pix-button')),
        );
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 300));

        expect(cancelledOrderId, 'ord-pix-2');
        expect(onCancelledCalled, isTrue);
      },
    );
  });

  group('TrackingView customer cancel before vs after store acceptance', () {
    testWidgets(
      'shows cancel button in Novo (with refund notice for paid PIX), hides immediately when Em Separação while keeping Falar com a loja',
      (tester) async {
        final controller = StreamController<Map<String, dynamic>?>.broadcast();
        addTearDown(controller.close);
        String? cancelledId;

        await tester.pumpWidget(
          MaterialApp(
            theme: AppTheme.lightTheme,
            home: TrackingView(
              orderId: '#CH-TRACK01',
              orderStream: controller.stream,
              onBack: () {},
              cancelOrderCall: (orderId) async {
                cancelledId = orderId;
                return {
                  'ok': true,
                  'refunded': true,
                  'refundId': 'REF01TEST',
                };
              },
            ),
          ),
        );

        // 1. Order in Novo (PIX Pago, awaiting store acceptance)
        controller.add({
          '_documentId': 'doc-track-1',
          'id': '#CH-TRACK01',
          'status': 'Novo',
          'paymentMethod': 'PIX',
          'pixRequested': true,
          'paymentStatus': 'Pago',
          'financialValidationStatus': 'validated',
          'totalBRL': 48.0,
          'address': 'Rua Teste, 123',
        });
        await tester.pumpAndSettle();

        final cancelBtn = find.byKey(
          const ValueKey('tracking-cancel-order-button'),
        );
        expect(cancelBtn, findsOneWidget);
        expect(find.text('Falar com a loja'), findsOneWidget);

        // Open cancel confirmation dialog and verify paid PIX refund copy
        await tester.ensureVisible(cancelBtn);
        await tester.tap(cancelBtn);
        await tester.pumpAndSettle();
        expect(find.textContaining('estorno do PIX'), findsOneWidget);
        await tester.tap(find.text('Voltar'));
        await tester.pumpAndSettle();
        expect(cancelledId, isNull);

        // 2. Store accepts order -> status changes in real time to Em Separação
        controller.add({
          '_documentId': 'doc-track-1',
          'id': '#CH-TRACK01',
          'status': 'Em Separação',
          'paymentMethod': 'PIX',
          'pixRequested': true,
          'paymentStatus': 'Pago',
          'financialValidationStatus': 'validated',
          'totalBRL': 48.0,
          'address': 'Rua Teste, 123',
        });
        await tester.pumpAndSettle();

        expect(cancelBtn, findsNothing);
        expect(find.text('Falar com a loja'), findsOneWidget);
      },
    );

    test('canCustomerCancelOrder enforces exact server-aligned eligibility', () {
      expect(
        canCustomerCancelOrder({
          '_documentId': 'o1',
          'status': 'Aguardando pagamento',
        }),
        isTrue,
      );
      expect(
        canCustomerCancelOrder({'_documentId': 'o1', 'status': 'Novo'}),
        isTrue,
      );
      for (final accepted in [
        'Em Separação',
        'Em preparo',
        'Aguardando Retirada',
        'Saiu para Entrega',
        'Despachado',
        'Concluído',
        'Entregue',
        'Cancelado',
      ]) {
        expect(
          canCustomerCancelOrder({'_documentId': 'o1', 'status': accepted}),
          isFalse,
          reason: accepted,
        );
      }
    });
  });
}
