@TestOn('vm')
library;

import 'dart:async';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:chamae_delivery/screens/splash_screen.dart';

void main() {
  for (final size in [
    const Size(360, 640),
    const Size(375, 812),
    const Size(390, 844),
    const Size(432, 960),
  ]) {
    testWidgets(
      'edge-to-edge splash covers 100% of viewport under safe areas at $size',
      (tester) async {
        tester.view.physicalSize = size * 2;
        tester.view.devicePixelRatio = 2;
        tester.view.padding = const FakeViewPadding(top: 48, bottom: 48);
        tester.view.viewPadding = const FakeViewPadding(top: 48, bottom: 48);
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);
        addTearDown(tester.view.resetPadding);
        addTearDown(tester.view.resetViewPadding);
        await tester.pumpWidget(
          RepaintBoundary(
            key: const ValueKey('two-layer-capture'),
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              home: SplashScreen(initialize: () => Completer<void>().future),
            ),
          ),
        );
        final background = find.byKey(
          const ValueKey('splash-responsive-background'),
        );
        expect(tester.getRect(background), Offset.zero & size);
        final decoration =
            tester.widget<Container>(background).decoration! as BoxDecoration;
        expect(decoration.image, isNull);
        final gradient = decoration.gradient! as LinearGradient;
        expect(gradient.begin, Alignment.topCenter);
        expect(gradient.end, Alignment.bottomCenter);
        expect(gradient.colors.first, SplashBackdrop.edgeColors.first);
        expect(gradient.colors.last, Colors.black);
        // Smooth zoom-in entrance starts above 1.0 and settles at 1.0.
        expect(tester.widget<Image>(find.byType(Image)).opacity!.value, 0);
        expect(
          tester
              .widget<ScaleTransition>(
                find.byKey(const ValueKey('splash-artwork-scale')),
              )
              .scale
              .value,
          closeTo(1.042, 0.001),
        );
        expect(
          find.byKey(const ValueKey('splash-golden-lights')),
          findsOneWidget,
        );
        await tester.runAsync(
          () => precacheImage(
            tester.widget<Image>(find.byType(Image)).image,
            tester.element(find.byType(Image)),
          ),
        );
        await tester.pump(const Duration(milliseconds: 2450));
        final image = tester.widget<Image>(find.byType(Image));
        expect(image.fit, BoxFit.cover);
        expect((image.image as AssetImage).assetName, SplashScreen.artwork);
        final frame = tester.getRect(find.byType(Image));
        // Zero black bar at top or bottom: fills 100% of viewport edge-to-edge.
        expect(frame.left, closeTo(0, 0.01));
        expect(frame.top, closeTo(0, 0.01));
        expect(frame.right, closeTo(size.width, 0.01));
        expect(frame.bottom, closeTo(size.height, 0.01));
        expect(
          tester
              .widget<ScaleTransition>(
                find.byKey(const ValueKey('splash-artwork-scale')),
              )
              .scale
              .value,
          1,
        );
        expect(tester.takeException(), isNull);
        if (const bool.fromEnvironment('SPLASH_FINAL_CAPTURE')) {
          await tester.runAsync(() async {
            final boundary = tester.firstRenderObject<RenderRepaintBoundary>(
              find.byKey(const ValueKey('two-layer-capture')),
            );
            final bitmap = await boundary.toImage(pixelRatio: 2);
            final bytes = await bitmap.toByteData(
              format: ui.ImageByteFormat.png,
            );
            final directory = Directory(
              'C:/Users/DELL/chamae_admin/docs/sprint100_visual_2026-11-09/screenshots',
            )..createSync(recursive: true);
            File(
              '${directory.path}/SPLASH_FINAL_${size.width.toInt()}x${size.height.toInt()}.png',
            ).writeAsBytesSync(bytes!.buffer.asUint8List());
            bitmap.dispose();
          });
        }
        await tester.pumpWidget(const SizedBox());
      },
    );
  }

  testWidgets('failure feedback cannot cover brand composition', (tester) async {
    tester.view.physicalSize = const Size(320, 640);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final ready = Completer<void>();
    await tester.pumpWidget(
      MaterialApp(home: SplashScreen(initialize: () => ready.future)),
    );
    ready.completeError(StateError('local offline fixture'));
    await tester.pumpAndSettle();
    final image = tester.getRect(find.byType(Image));
    final retry = tester.getRect(find.text('Tentar novamente'));
    expect(image.top, 0);
    expect(image.bottom, lessThan(retry.top));
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox());
  });
}
