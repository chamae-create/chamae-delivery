import '../l10n/customer_localizations.dart';

import 'package:flutter/material.dart';

import '../core/theme.dart';

/// Luxury Obsidian + Champagne Ivory + Metallic Gold presentation tokens.
abstract final class CustomerVisual {
  static const gold = LinearGradient(
    begin: Alignment.topLeft,
    end: Alignment.bottomRight,
    colors: [
      Color(0xFFE5C167),
      Color(0xFFD4AF37),
      Color(0xFFB88B28),
    ],
    stops: [0.0, 0.52, 1.0],
  );

  static const softGoldCircle = LinearGradient(
    begin: Alignment.topLeft,
    end: Alignment.bottomRight,
    colors: [
      Color(0xFFEDD282),
      Color(0xFFD7B247),
      Color(0xFFBE922B),
    ],
  );

  static const obsidian = LinearGradient(
    begin: Alignment.topLeft,
    end: Alignment.bottomRight,
    colors: [
      Color(0xFF221E18),
      Color(0xFF171512),
      Color(0xFF11100E),
    ],
    stops: [0.0, 0.55, 1.0],
  );

  static const charcoal = obsidian;

  static BoxDecoration panel({bool dark = false, double radius = 18}) =>
      BoxDecoration(
        color: dark ? null : AppColors.surfaceWhite,
        gradient: dark ? obsidian : null,
        borderRadius: BorderRadius.circular(radius),
        border: Border.all(
          color: dark ? AppColors.borderGoldMetallic : AppColors.borderLight,
          width: dark ? 1.2 : 1.0,
        ),
        boxShadow: [
          BoxShadow(
            color: dark ? const Color(0x2E11100E) : AppColors.cardShadow,
            blurRadius: dark ? 16 : 12,
            offset: const Offset(0, 4),
          ),
        ],
      );

  static EdgeInsets pagePadding(BuildContext context, {double maxWidth = 880}) {
    final width = MediaQuery.sizeOf(context).width;
    final inset = width > maxWidth ? (width - maxWidth) / 2 + 16 : 16.0;
    return EdgeInsets.fromLTRB(inset, 4, inset, 20);
  }
}

class CustomerSectionTitle extends StatelessWidget {
  final String title;
  final String? subtitle;
  final IconData icon;
  final bool compact;
  const CustomerSectionTitle({
    super.key,
    required this.title,
    required this.icon,
    this.subtitle,
    this.compact = false,
  });
  @override
  Widget build(BuildContext context) => Padding(
        padding: EdgeInsets.symmetric(vertical: compact ? 4 : 8),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            Icon(icon, color: AppTheme.goldDeep, size: compact ? 20 : 23),
            SizedBox(width: compact ? 8 : 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  LocalizedText(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: compact ? 16 : 19,
                      height: 1.15,
                      letterSpacing: -0.2,
                      color: AppTheme.textDark,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  if (subtitle != null) ...[
                    SizedBox(height: compact ? 2 : 4),
                    LocalizedText(
                      subtitle!,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: compact ? 12 : 13,
                        color: AppColors.textSecondary,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      );
}

class CustomerHero extends StatelessWidget {
  final String title;
  final bool localizeTitle;
  final String subtitle;
  final IconData icon;
  final Widget? trailing;
  const CustomerHero({
    super.key,
    required this.title,
    required this.subtitle,
    required this.icon,
    this.trailing,
    this.localizeTitle = true,
  });
  @override
  Widget build(BuildContext context) => Container(
        clipBehavior: Clip.antiAlias,
        decoration: CustomerVisual.panel(dark: true),
        child: PremiumAtmosphere(
          child: Padding(
            padding: const EdgeInsets.all(18),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Container(
                  padding: const EdgeInsets.all(12),
                  decoration: const BoxDecoration(
                    gradient: CustomerVisual.gold,
                    shape: BoxShape.circle,
                  ),
                  child: Icon(icon, color: AppTheme.obsidianDark, size: 30),
                ),
                const SizedBox(width: 16),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        localizeTitle ? localizedLabel(context, title) : title,
                        style: const TextStyle(
                          color: AppTheme.goldBright,
                          fontSize: 22,
                          height: 1.15,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                      const SizedBox(height: 8),
                      LocalizedText(
                        subtitle,
                        style:
                            const TextStyle(color: Colors.white, height: 1.4),
                      ),
                      if (trailing != null) ...[
                        const SizedBox(height: 12),
                        trailing!,
                      ],
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      );
}

/// Decorative lighting and ribbons, separate from catalog photographs.
class PremiumAtmosphere extends StatelessWidget {
  const PremiumAtmosphere({super.key, required this.child});
  final Widget child;
  @override
  Widget build(BuildContext context) => DecoratedBox(
        decoration: const BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: [Color(0xFF221E18), Color(0xFF171512), Color(0xFF11100E)],
          ),
        ),
        child: CustomPaint(
          painter: const _PremiumRibbonPainter(),
          child: child,
        ),
      );
}

class _PremiumRibbonPainter extends CustomPainter {
  const _PremiumRibbonPainter();
  @override
  void paint(Canvas canvas, Size size) {
    final bounds = Offset.zero & size;
    canvas.drawRect(
      bounds,
      Paint()
        ..shader = const RadialGradient(
          center: Alignment(.75, -.8),
          radius: 1,
          colors: [Color(0x668C6418), Color(0x008C6418)],
        ).createShader(bounds),
    );
    final ribbon = Path()
      ..moveTo(0, size.height * .94)
      ..cubicTo(
        size.width * .26,
        size.height * .42,
        size.width * .7,
        size.height * 1.2,
        size.width,
        size.height * .62,
      );
    canvas.drawPath(
      ribbon,
      Paint()
        ..color = const Color(0x557E5614)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 9
        ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 12),
    );
    canvas.drawPath(
      ribbon,
      Paint()
        ..color = const Color(0x88D4AF37)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.2,
    );
    for (var i = 0; i < 16; i++) {
      final position = Offset(
        size.width * ((i * 37 % 97) / 97),
        size.height * ((i * 29 % 89) / 89),
      );
      canvas.drawCircle(
        position,
        i % 3 == 0 ? 1.4 : .65,
        Paint()..color = const Color(0x44E8C670),
      );
    }
  }

  @override
  bool shouldRepaint(_PremiumRibbonPainter oldDelegate) => false;
}
