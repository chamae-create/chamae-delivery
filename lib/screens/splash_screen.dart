import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'customer_session_gate.dart';

class SplashScreen extends StatefulWidget {
  static const artwork = 'assets/Cartaz Chamaê Delivery em Degradê.png';
  static const artworkSize = Size(941, 1672);
  final Future<void> Function() initialize;
  final Widget destination;

  const SplashScreen({
    super.key,
    required this.initialize,
    this.destination = const CustomerSessionGate(),
  });

  @override
  State<SplashScreen> createState() => _SplashScreenState();
}

class _SplashScreenState extends State<SplashScreen>
    with SingleTickerProviderStateMixin {
  static const _overlayStyle = SystemUiOverlayStyle(
    statusBarColor: Colors.transparent,
    statusBarIconBrightness: Brightness.light,
    statusBarBrightness: Brightness.dark,
    systemNavigationBarColor: Colors.transparent,
    systemNavigationBarDividerColor: Colors.transparent,
    systemNavigationBarIconBrightness: Brightness.light,
  );

  final _minimumVisible = Completer<void>();
  Timer? _minimumTimer;
  late final AnimationController _controller;
  late final Animation<double> _fade;
  late final Animation<double> _zoom;
  bool _failed = false;
  bool _initializing = false;
  bool _animationStarted = false;

  @override
  void initState() {
    super.initState();
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    SystemChrome.setSystemUIOverlayStyle(_overlayStyle);
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 2400),
    );
    _fade = _controller.drive(
      Tween<double>(begin: 0.0, end: 1.0).chain(
        CurveTween(curve: const Interval(0.0, 0.24, curve: Curves.easeOutCubic)),
      ),
    );
    _zoom = _controller.drive(
      Tween<double>(
        begin: 1.042,
        end: 1.0,
      ).chain(CurveTween(curve: Curves.easeOutCubic)),
    );
    // Count from the first presented frame, in parallel with initialization.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _minimumTimer = Timer(const Duration(seconds: 3), () {
        if (!_minimumVisible.isCompleted) _minimumVisible.complete();
      });
    });
    _start();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      _controller.value = 1;
    } else if (!_animationStarted) {
      _controller.forward();
    }
    _animationStarted = true;
  }

  Future<void> _start() async {
    if (_initializing) return;
    _initializing = true;
    final recovering = _failed;
    if (_failed) setState(() => _failed = false);
    try {
      await widget.initialize();
      if (!mounted) return;
      // Errors/recovery are never held behind the presentation deadline.
      if (!recovering) await _minimumVisible.future;
      if (!mounted) return;
      Navigator.of(context).pushReplacement(
        PageRouteBuilder<void>(
          transitionDuration: MediaQuery.disableAnimationsOf(context)
              ? Duration.zero
              : const Duration(milliseconds: 260),
          pageBuilder: (_, __, ___) => widget.destination,
          transitionsBuilder: (_, animation, __, child) =>
              FadeTransition(opacity: animation, child: child),
        ),
      );
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      _initializing = false;
    }
  }

  @override
  void dispose() {
    _minimumTimer?.cancel();
    if (!_minimumVisible.isCompleted) _minimumVisible.complete();
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final reduced = MediaQuery.disableAnimationsOf(context);
    final bottomInset = MediaQuery.paddingOf(context).bottom;

    final composition = LayoutBuilder(
      builder: (context, constraints) {
        final viewport = constraints.biggest;
        return ClipRect(
          child: Stack(
            fit: StackFit.expand,
            children: [
              Positioned.fill(
                child: Container(
                  key: const ValueKey('splash-responsive-background'),
                  decoration: BoxDecoration(
                    gradient: SplashBackdrop.gradientFor(
                      viewport,
                      Offset.zero & viewport,
                    ),
                  ),
                ),
              ),
              Positioned.fill(
                child: RepaintBoundary(
                  child: ScaleTransition(
                    key: const ValueKey('splash-artwork-scale'),
                    alignment: const Alignment(0, 0.12),
                    scale: reduced ? const AlwaysStoppedAnimation(1.0) : _zoom,
                    child: SizedBox.expand(
                      child: Image.asset(
                        SplashScreen.artwork,
                        fit: BoxFit.cover,
                        alignment: Alignment.center,
                        opacity: reduced
                            ? const AlwaysStoppedAnimation(1.0)
                            : _fade,
                        filterQuality: FilterQuality.medium,
                        gaplessPlayback: true,
                        semanticLabel:
                            'Chamaê Delivery. Bebidas e conveniência.',
                      ),
                    ),
                  ),
                ),
              ),
              if (!reduced)
                Positioned.fill(
                  child: IgnorePointer(
                    child: RepaintBoundary(
                      child: CustomPaint(
                        key: const ValueKey('splash-golden-lights'),
                        painter: _LuxurySplashLightPainter(
                          animation: _controller,
                          bottomSafeInset: bottomInset,
                        ),
                      ),
                    ),
                  ),
                ),
              if (!_failed)
                Semantics(
                  liveRegion: true,
                  label: 'Iniciando aplicativo. Loumak Tecnologia.',
                  child: const SizedBox.shrink(),
                ),
            ],
          ),
        );
      },
    );

    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: _overlayStyle,
      child: Scaffold(
        extendBody: true,
        extendBodyBehindAppBar: true,
        backgroundColor: SplashBackdrop.edgeColors.first,
        body: !_failed
            ? composition
            : Column(
                children: [
                  Expanded(child: composition),
                  // Failure feedback gets its own layout space; it cannot hide Loumak.
                  ColoredBox(
                    color: const Color(0xFF11100E),
                    child: ConstrainedBox(
                      constraints: BoxConstraints(
                        maxHeight: MediaQuery.sizeOf(context).height * .45,
                      ),
                      child: SafeArea(
                        top: false,
                        child: SingleChildScrollView(
                          padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
                          child: Container(
                            decoration: BoxDecoration(
                              color: const Color(0xFFFAF6EE),
                              borderRadius: BorderRadius.circular(18),
                              border: Border.all(
                                color: const Color(0xFFC89F3D),
                                width: 1.2,
                              ),
                            ),
                            padding: const EdgeInsets.all(16),
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                const Text(
                                  'Não foi possível conectar. Confira sua internet e tente novamente.',
                                  textAlign: TextAlign.center,
                                  style: TextStyle(
                                    color: Color(0xFF1A1815),
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                const SizedBox(height: 10),
                                ElevatedButton(
                                  onPressed: _start,
                                  style: ElevatedButton.styleFrom(
                                    backgroundColor: const Color(0xFF171512),
                                    foregroundColor: const Color(0xFFE8C670),
                                    side: const BorderSide(
                                      color: Color(0xFFC89F3D),
                                      width: 1.2,
                                    ),
                                  ),
                                  child: const Text('Tentar novamente'),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
      ),
    );
  }
}

/// Finite luxury golden halo, diagonal metallic shimmer sweep, and warm glints.
/// Keeps the bottom Loumak Tecnologia signature untouched and crisp.
class _LuxurySplashLightPainter extends CustomPainter {
  final Animation<double> animation;
  final double bottomSafeInset;

  _LuxurySplashLightPainter({
    required this.animation,
    required this.bottomSafeInset,
  }) : super(repaint: animation);

  @override
  void paint(Canvas canvas, Size size) {
    final t = animation.value;
    if (t <= 0.04 || t >= 1.0 || size.isEmpty) return;

    final protectedBottom = (size.height * 0.82 - bottomSafeInset * 0.35)
        .clamp(size.height * 0.65, size.height);
    final envelope = math.sin(math.pi * ((t - 0.04) / 0.96).clamp(0.0, 1.0));

    canvas.save();
    canvas.clipRect(Rect.fromLTWH(0, 0, size.width, protectedBottom));

    // 1. Soft pulsing amber-gold halo behind the Chamaê Delivery emblem.
    final pulse = 0.92 + 0.10 * math.sin(t * math.pi * 1.5);
    final emblemCenter = Offset(size.width * 0.50, size.height * 0.43);
    final haloRadius = size.shortestSide * 0.56 * pulse;
    final haloRect = Rect.fromCircle(center: emblemCenter, radius: haloRadius);
    canvas.drawOval(
      haloRect,
      Paint()
        ..blendMode = BlendMode.screen
        ..shader = RadialGradient(
          colors: [
            const Color(0xFFFFF4B8).withValues(alpha: 0.24 * envelope),
            const Color(0xFFFFC93C).withValues(alpha: 0.14 * envelope),
            const Color(0xFFD49B1A).withValues(alpha: 0.05 * envelope),
            const Color(0x00D49B1A),
          ],
          stops: const [0.0, 0.38, 0.72, 1.0],
        ).createShader(haloRect),
    );

    // 2. Diagonal metallic gold light sweep (shimmer) across the composition.
    final sweepProgress = Curves.easeInOutCubic.transform(
      ((t - 0.12) / 0.74).clamp(0.0, 1.0),
    );
    if (t > 0.12 && t < 0.88) {
      final sweepEnvelope = math.sin(
        math.pi * ((t - 0.12) / 0.76).clamp(0.0, 1.0),
      );
      final diagonalSpan = size.width * 1.85;
      final sweepCenterX = -size.width * 0.42 + diagonalSpan * sweepProgress;
      final bandWidth = size.width * 0.42;

      canvas.save();
      canvas.translate(sweepCenterX, size.height * 0.42);
      canvas.rotate(-0.42); // ~ -24 degrees luxury diagonal sweep
      final bandRect = Rect.fromCenter(
        center: Offset.zero,
        width: bandWidth,
        height: size.height * 1.35,
      );
      canvas.drawRect(
        bandRect,
        Paint()
          ..blendMode = BlendMode.screen
          ..shader = LinearGradient(
            begin: Alignment.centerLeft,
            end: Alignment.centerRight,
            colors: [
              const Color(0x00FFD54F),
              const Color(0xFFFFE082).withValues(alpha: 0.09 * sweepEnvelope),
              const Color(0xFFFFFAEB).withValues(alpha: 0.25 * sweepEnvelope),
              const Color(0xFFFFD54F).withValues(alpha: 0.10 * sweepEnvelope),
              const Color(0x00FFD54F),
            ],
            stops: const [0.0, 0.30, 0.50, 0.70, 1.0],
          ).createShader(bandRect),
      );
      canvas.restore();
    }

    // 3. Eight deterministic golden glints gently rising around the emblem.
    for (var i = 0; i < 8; i++) {
      final x = size.width * (0.12 + ((i * 0.133 + t * 0.028) % 0.76));
      final y = size.height * (0.22 + (i % 4) * 0.13 - t * 0.036);
      final twinkle = (0.22 + 0.18 * math.sin(i * 1.3 + t * math.pi * 2))
          .clamp(0.0, 1.0);
      final alpha = (envelope * twinkle).clamp(0.0, 0.42);
      canvas.drawCircle(
        Offset(x, y),
        i.isEven ? 1.5 : 0.95,
        Paint()..color = const Color(0xFFFFF6C4).withValues(alpha: alpha),
      );
    }

    canvas.restore();
  }

  @override
  bool shouldRepaint(_LuxurySplashLightPainter oldDelegate) =>
      oldDelegate.animation != animation ||
      oldDelegate.bottomSafeInset != bottomSafeInset;
}

/// Samples of the original outer left/right edges, averaged at each height.
abstract final class SplashBackdrop {
  static const edgePositions = [
    0.0,
    .05,
    .1,
    .2,
    .3,
    .4,
    .5,
    .6,
    .7,
    .8,
    .9,
    1.0,
  ];
  static const edgeColors = [
    Color(0xFFFDD707),
    Color(0xFFFED003),
    Color(0xFFFDBF02),
    Color(0xFFEDA202),
    Color(0xFFC37F01),
    Color(0xFF835401),
    Color(0xFF543501),
    Color(0xFF2F1C01),
    Color(0xFF140B01),
    Color(0xFF030100),
    Colors.black,
    Colors.black,
  ];

  static Rect artworkRect(Size viewport, [EdgeInsets padding = EdgeInsets.zero]) =>
      Offset.zero & viewport;

  static LinearGradient gradientFor(Size viewport, Rect artwork) =>
      LinearGradient(
        begin: Alignment.topCenter,
        end: Alignment.bottomCenter,
        colors: [edgeColors.first, ...edgeColors, edgeColors.last],
        stops: [
          0,
          for (final y in edgePositions)
            viewport.height == 0
                ? y
                : ((artwork.top + y * artwork.height) / viewport.height).clamp(
                    0.0,
                    1.0,
                  ),
          1,
        ],
      );
}
