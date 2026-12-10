import 'dart:async';
import 'dart:math' as math;
import 'dart:ui' as ui;
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:google_maps_flutter/google_maps_flutter.dart';
import '../core/journey_estimate.dart';

class CustomerJourneyMap extends StatefulWidget {
  const CustomerJourneyMap({
    required this.orderId,
    required this.status,
    this.orderData,
    this.estimateLoader,
    this.illustrationBuilder,
    super.key,
  });

  final String orderId, status;
  final Map<String, dynamic>? orderData;
  final Future<Map<String, dynamic>> Function(String)? estimateLoader;
  final Widget Function(double, JourneyEstimate)? illustrationBuilder;

  @override
  State<CustomerJourneyMap> createState() => _CustomerJourneyMapState();
}

class _CustomerJourneyMapState extends State<CustomerJourneyMap> {
  JourneyEstimate? estimate;
  Timer? timer;
  BitmapDescriptor? bike;
  int generation = 0;

  @override
  void initState() {
    super.initState();
    _load();
    if (widget.illustrationBuilder == null) _icon();
  }

  @override
  void didUpdateWidget(CustomerJourneyMap old) {
    super.didUpdateWidget(old);
    if (old.orderId != widget.orderId || old.status != widget.status) {
      timer?.cancel();
      estimate = null;
      _load();
    }
  }

  Future<void> _icon() async {
    try {
      final recorder = ui.PictureRecorder(), canvas = Canvas(recorder);
      final painter = TextPainter(
        textDirection: TextDirection.ltr,
        text: TextSpan(
          text: String.fromCharCode(Icons.two_wheeler.codePoint),
          style: TextStyle(
            fontSize: 48,
            color: Colors.black,
            fontFamily: Icons.two_wheeler.fontFamily,
          ),
        ),
      );
      painter.layout();
      painter.paint(canvas, Offset.zero);
      final picture = recorder.endRecording(),
          image = await picture.toImage(64, 64);
      final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
      image.dispose();
      picture.dispose();
      if (mounted && bytes != null) {
        setState(
          () => bike = BitmapDescriptor.bytes(bytes.buffer.asUint8List()),
        );
      }
    } catch (_) {
      /* Icon failure never affects order state. */
    }
  }

  Future<void> _load() async {
    final version = ++generation;
    if (!['Em Separação', 'Saiu para Entrega'].contains(widget.status)) return;
    try {
      final Map<String, dynamic> data;
      if (widget.estimateLoader != null) {
        data = await widget.estimateLoader!(widget.orderId);
      } else {
        final response =
            await FirebaseFunctions.instanceFor(region: 'southamerica-east1')
                .httpsCallable('chamaePrevisaoEntrega')
                .call({'orderId': widget.orderId});
        data = Map<String, dynamic>.from(response.data as Map);
      }
      if (!mounted || version != generation) return;
      if (data['orderId'] != widget.orderId || data['status'] != widget.status) {
        return;
      }
      setState(() => estimate = JourneyEstimate.parse(data));
      timer = Timer.periodic(const Duration(seconds: 15), (_) {
        if (mounted) setState(() {});
      });
    } catch (_) {
      if (mounted && version == generation) setState(() => estimate = null);
    }
  }

  @override
  void dispose() {
    generation++;
    timer?.cancel();
    super.dispose();
  }

  int? get _liveEtaMinutes {
    final raw = widget.orderData?['liveEtaMinutes'];
    return raw is num && raw.isFinite && raw >= 0 ? raw.round() : null;
  }

  double? get _liveDistanceKm {
    final raw = widget.orderData?['liveDistanceKm'];
    return raw is num && raw.isFinite && raw >= 0 ? raw.toDouble() : null;
  }

  double? get _liveProgressRatio {
    final raw = widget.orderData?['liveProgressRatio'];
    return raw is num && raw.isFinite ? raw.clamp(0.0, 1.0).toDouble() : null;
  }

  bool get _hasActiveTelemetry =>
      widget.status == 'Saiu para Entrega' && _liveEtaMinutes != null;

  String _headlineText(JourneyEstimate? e, DateTime now) {
    if (_hasActiveTelemetry) {
      final eta = _liveEtaMinutes!;
      final distKm = _liveDistanceKm;
      if (distKm != null && distKm * 1000 < 80) {
        return 'Entregador próximo ao endereço';
      }
      if (eta <= 2) {
        return 'Menos de 2 min';
      }
      return 'Chegada estimada em $eta min';
    }
    if (e != null) {
      return e.overdue(now)
          ? 'Estimativa excedida; aguarde atualização da loja.'
          : 'Trajeto estimado: ${(e.durationSeconds / 60).ceil()} min${e.departure == null ? ' após a saída' : ''}';
    }
    return 'Acompanhamento da entrega';
  }

  @override
  Widget build(BuildContext context) {
    final e = estimate;
    if ((e == null && !_hasActiveTelemetry) ||
        !['Em Separação', 'Saiu para Entrega'].contains(widget.status)) {
      return const SizedBox.shrink();
    }
    final now = DateTime.now().toUtc();
    final disableAnim = MediaQuery.disableAnimationsOf(context);
    final rawProgress = _liveProgressRatio ??
        (e != null
            ? e.progress(now)
            : (widget.status == 'Saiu para Entrega' ? 0.45 : 0.12));
    final p = disableAnim ? rawProgress.clamp(0.0, 1.0) : rawProgress;

    return Card(
      color: const Color(0xFFFFFDF7),
      elevation: 0,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: const BorderSide(color: Color(0xFFEED99B)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Container(
                  padding: const EdgeInsets.all(6),
                  decoration: BoxDecoration(
                    color: const Color(0xFFFFE58C),
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: const Icon(
                    Icons.two_wheeler_rounded,
                    size: 18,
                    color: Color(0xFF1A160C),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    _headlineText(e, now),
                    style: const TextStyle(
                      fontSize: 14.5,
                      fontWeight: FontWeight.w800,
                      color: Color(0xFF1A160C),
                    ),
                  ),
                ),
                if (_hasActiveTelemetry && _liveDistanceKm != null)
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 4,
                    ),
                    decoration: BoxDecoration(
                      color: const Color(0xFFFFF4CC),
                      borderRadius: BorderRadius.circular(20),
                      border: Border.all(color: const Color(0xFFE6C24B)),
                    ),
                    child: Text(
                      '${_liveDistanceKm!.toStringAsFixed(1)} km',
                      style: const TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w700,
                        color: Color(0xFF755200),
                      ),
                    ),
                  ),
              ],
            ),
            if (!_hasActiveTelemetry)
              const Padding(
                padding: EdgeInsets.only(top: 4),
                child: Text(
                  'Moto ilustrativa — aguardando localização em tempo real do entregador.',
                  style: TextStyle(fontSize: 12, color: Color(0xFF6B6250)),
                ),
              ),
            const SizedBox(height: 10),
            ClipRRect(
              borderRadius: BorderRadius.circular(12),
              child: SizedBox(
                width: double.infinity,
                height: 220,
                child: TweenAnimationBuilder<double>(
                  tween: Tween(end: p),
                  duration: disableAnim
                      ? Duration.zero
                      : const Duration(milliseconds: 900),
                  builder: (_, value, __) {
                    if (widget.illustrationBuilder != null && e != null) {
                      return widget.illustrationBuilder!(value, e);
                    }
                    if (!kIsWeb && e != null && !_hasActiveTelemetry) {
                      final origin = LatLng(e.originLat, e.originLng);
                      final destination =
                          LatLng(e.destinationLat, e.destinationLng);
                      return GoogleMap(
                        key: ValueKey(widget.orderId),
                        initialCameraPosition:
                            CameraPosition(target: origin, zoom: 13),
                        myLocationEnabled: false,
                        myLocationButtonEnabled: false,
                        mapToolbarEnabled: false,
                        markers: {
                          Marker(
                            markerId: const MarkerId('illustrative-bike'),
                            position: LatLng(
                              e.originLat +
                                  (e.destinationLat - e.originLat) * value,
                              e.originLng +
                                  (e.destinationLng - e.originLng) * value,
                            ),
                            icon: bike ?? BitmapDescriptor.defaultMarker,
                          ),
                          Marker(
                            markerId: const MarkerId('delivery-destination'),
                            position: destination,
                          ),
                        },
                        polylines: {
                          Polyline(
                            polylineId: const PolylineId('illustration'),
                            points: [origin, destination],
                            color: Colors.amber,
                            width: 3,
                          ),
                        },
                      );
                    }
                    return _AnimatedDeliveryMapCard(
                      progress: value,
                      status: widget.status,
                      etaMinutes: _liveEtaMinutes ??
                          (e != null ? (e.durationSeconds / 60).ceil() : null),
                      distanceKm: _liveDistanceKm,
                      hasLiveTelemetry: _hasActiveTelemetry,
                      disableAnimations: disableAnim,
                    );
                  },
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _AnimatedDeliveryMapCard extends StatefulWidget {
  const _AnimatedDeliveryMapCard({
    required this.progress,
    required this.status,
    required this.etaMinutes,
    required this.distanceKm,
    required this.hasLiveTelemetry,
    required this.disableAnimations,
  });

  final double progress;
  final String status;
  final int? etaMinutes;
  final double? distanceKm;
  final bool hasLiveTelemetry;
  final bool disableAnimations;

  @override
  State<_AnimatedDeliveryMapCard> createState() =>
      _AnimatedDeliveryMapCardState();
}

class _AnimatedDeliveryMapCardState extends State<_AnimatedDeliveryMapCard>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 4),
    );
    if (!widget.disableAnimations) {
      _controller.repeat();
    }
  }

  @override
  void didUpdateWidget(_AnimatedDeliveryMapCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.disableAnimations && _controller.isAnimating) {
      _controller.stop();
    } else if (!widget.disableAnimations && !_controller.isAnimating) {
      _controller.repeat();
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final clamped = widget.progress.clamp(0.0, 1.0);
    return Container(
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [Color(0xFFFFFBF0), Color(0xFFFFF0C2)],
        ),
        border: Border.all(color: const Color(0xFFE5B82E)),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Stack(
        fit: StackFit.expand,
        children: [
          Image.asset(
            'assets/animations/delivery_tracking.gif',
            fit: BoxFit.cover,
            opacity: const AlwaysStoppedAnimation(0.28),
            errorBuilder: (_, __, ___) => const SizedBox.shrink(),
          ),
          AnimatedBuilder(
            animation: _controller,
            builder: (_, __) => CustomPaint(
              painter: _GoldenJourneyPainter(
                progress: clamped,
                phase: _controller.value,
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Row(
                  children: [
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 10,
                        vertical: 5,
                      ),
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.92),
                        borderRadius: BorderRadius.circular(20),
                        border: Border.all(color: const Color(0xFFE5C453)),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            widget.hasLiveTelemetry
                                ? Icons.sensors_rounded
                                : Icons.schedule_rounded,
                            size: 14,
                            color: const Color(0xFFB57F00),
                          ),
                          const SizedBox(width: 6),
                          Text(
                            widget.hasLiveTelemetry
                                ? 'Tempo real ativo'
                                : widget.status,
                            style: const TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w700,
                              color: Color(0xFF4A3800),
                            ),
                          ),
                        ],
                      ),
                    ),
                    const Spacer(),
                    if (widget.etaMinutes != null)
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 10,
                          vertical: 5,
                        ),
                        decoration: BoxDecoration(
                          color: const Color(0xFFFFCC00),
                          borderRadius: BorderRadius.circular(20),
                        ),
                        child: Text(
                          widget.etaMinutes! <= 2
                              ? '≤ 2 min'
                              : '~${widget.etaMinutes} min',
                          style: const TextStyle(
                            fontSize: 11.5,
                            fontWeight: FontWeight.w900,
                            color: Color(0xFF1A160C),
                          ),
                        ),
                      ),
                  ],
                ),
                LayoutBuilder(
                  builder: (_, constraints) {
                    final bikeLeft =
                        (constraints.maxWidth - 36).clamp(0.0, double.infinity) *
                            clamped;
                    return SizedBox(
                      height: 44,
                      child: Stack(
                        clipBehavior: Clip.none,
                        children: [
                          Positioned(
                            left: bikeLeft,
                            top: 4,
                            child: AnimatedBuilder(
                              animation: _controller,
                              builder: (_, child) {
                                final bob = widget.disableAnimations
                                    ? 0.0
                                    : math.sin(_controller.value * math.pi * 4) *
                                        2.0;
                                return Transform.translate(
                                  offset: Offset(0, bob),
                                  child: child,
                                );
                              },
                              child: Container(
                                width: 34,
                                height: 34,
                                decoration: BoxDecoration(
                                  color: const Color(0xFFFFCC00),
                                  shape: BoxShape.circle,
                                  border: Border.all(
                                    color: Colors.white,
                                    width: 2,
                                  ),
                                  boxShadow: const [
                                    BoxShadow(
                                      color: Color(0x33755200),
                                      blurRadius: 8,
                                      offset: Offset(0, 3),
                                    ),
                                  ],
                                ),
                                child: const Icon(
                                  Icons.two_wheeler_rounded,
                                  color: Color(0xFF1A160C),
                                  size: 19,
                                ),
                              ),
                            ),
                          ),
                        ],
                      ),
                    );
                  },
                ),
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    const Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          Icons.storefront_rounded,
                          size: 16,
                          color: Color(0xFF755200),
                        ),
                        SizedBox(width: 4),
                        Text(
                          'Loja',
                          style: TextStyle(
                            fontSize: 11.5,
                            fontWeight: FontWeight.w700,
                            color: Color(0xFF5A4500),
                          ),
                        ),
                      ],
                    ),
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          widget.distanceKm != null
                              ? 'Destino · ${widget.distanceKm!.toStringAsFixed(1)} km'
                              : 'Seu endereço',
                          style: const TextStyle(
                            fontSize: 11.5,
                            fontWeight: FontWeight.w700,
                            color: Color(0xFF5A4500),
                          ),
                        ),
                        const SizedBox(width: 4),
                        const Icon(
                          Icons.location_on_rounded,
                          size: 17,
                          color: Color(0xFFC47F00),
                        ),
                      ],
                    ),
                  ],
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _GoldenJourneyPainter extends CustomPainter {
  const _GoldenJourneyPainter({
    required this.progress,
    required this.phase,
  });

  final double progress;
  final double phase;

  @override
  void paint(Canvas canvas, Size size) {
    // Soft parallax street grid
    final gridPaint = Paint()
      ..color = const Color(0xFFEBD38C).withValues(alpha: 0.45)
      ..strokeWidth = 1.1;
    const spacing = 36.0;
    final shift = phase * spacing;
    for (double x = -spacing + shift; x < size.width + spacing; x += spacing) {
      canvas.drawLine(Offset(x, 0), Offset(x - 18, size.height), gridPaint);
    }
    for (double y = 24; y < size.height; y += spacing) {
      canvas.drawLine(Offset(0, y), Offset(size.width, y), gridPaint);
    }

    // Track line across the middle
    final start = Offset(24, size.height * 0.56);
    final end = Offset(size.width - 24, size.height * 0.56);
    final trackPaint = Paint()
      ..color = const Color(0xFFE2C97D)
      ..strokeWidth = 4
      ..strokeCap = StrokeCap.round;
    canvas.drawLine(start, end, trackPaint);

    // Active golden progress trail
    final activeEnd = Offset(
      start.dx + (end.dx - start.dx) * progress,
      start.dy,
    );
    final activePaint = Paint()
      ..shader = const LinearGradient(
        colors: [Color(0xFFFFB300), Color(0xFFFFD54F)],
      ).createShader(Rect.fromPoints(start, activeEnd))
      ..strokeWidth = 5.5
      ..strokeCap = StrokeCap.round;
    canvas.drawLine(start, activeEnd, activePaint);

    // Origin dot
    canvas.drawCircle(
      start,
      5,
      Paint()..color = const Color(0xFF755200),
    );

    // Radar pulse around destination pin
    final pulseRadius = 8 + phase * 18;
    final pulseOpacity = (1.0 - phase).clamp(0.0, 1.0) * 0.45;
    canvas.drawCircle(
      end,
      pulseRadius,
      Paint()
        ..color = const Color(0xFFFFB300).withValues(alpha: pulseOpacity)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2.0,
    );
    canvas.drawCircle(
      end,
      5.5,
      Paint()..color = const Color(0xFFC47F00),
    );
  }

  @override
  bool shouldRepaint(covariant _GoldenJourneyPainter oldDelegate) =>
      oldDelegate.progress != progress || oldDelegate.phase != phase;
}
