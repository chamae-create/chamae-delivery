import 'dart:async';

import 'package:flutter/material.dart';

import '../core/catalog.dart';
import '../core/models.dart';
import '../core/restricted_catalog.dart';
import '../core/theme.dart';
import '../l10n/customer_localizations.dart';
import 'customer_visual.dart';
import 'product_image.dart';

class CommerceHeader extends StatelessWidget {
  const CommerceHeader({
    super.key,
    this.address,
    this.onAddress,
    this.onSearch,
    this.onCart,
    this.cartCount = 0,
    this.actions = const [],
  });
  final String? address;
  final VoidCallback? onAddress, onSearch, onCart;
  final int cartCount;
  final List<Widget> actions;
  @override
  Widget build(BuildContext context) => LayoutBuilder(
        builder: (context, constraints) {
          return Container(
            decoration: const BoxDecoration(
              color: AppTheme.lightBg,
              border: Border(
                bottom: BorderSide(color: AppColors.borderSubtle, width: 1),
              ),
            ),
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
            child: Row(
              children: [
                Image.asset(
                  'assets/images/home/logo_transparent.png',
                  width: constraints.maxWidth < 370 ? 60 : 72,
                  height: 48,
                  fit: BoxFit.contain,
                  semanticLabel: 'Chamaê Delivery',
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Semantics(
                    button: onAddress != null,
                    child: InkWell(
                      onTap: onAddress,
                      borderRadius: BorderRadius.circular(12),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(vertical: 8),
                        child: Row(
                          children: [
                            const Icon(
                              Icons.location_on_outlined,
                              color: AppTheme.goldDeep,
                              size: 20,
                            ),
                            const SizedBox(width: 5),
                            Expanded(
                              child: Column(
                                mainAxisSize: MainAxisSize.min,
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  if (MediaQuery.textScalerOf(context)
                                          .scale(1) <=
                                      1.3)
                                    Text(
                                      Localizations.localeOf(context)
                                                  .languageCode ==
                                              'es'
                                          ? 'Entregar en'
                                          : 'Entregar em',
                                      style: const TextStyle(
                                        fontSize: 11,
                                        color: AppTheme.textDark,
                                        fontWeight: FontWeight.w700,
                                      ),
                                    ),
                                  LocalizedText(
                                    address?.isNotEmpty == true
                                        ? address!
                                        : 'Escolha seu endereço',
                                    maxLines: 2,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(
                                      fontSize: 12,
                                      height: 1.2,
                                      color: AppColors.textSecondary,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            if (onAddress != null)
                              const Icon(
                                Icons.expand_more,
                                size: 16,
                                color: AppColors.textSecondary,
                              ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
                if (onSearch != null)
                  IconButton(
                    tooltip: localizedLabel(context, 'Buscar produtos'),
                    onPressed: onSearch,
                    icon: const Icon(
                      Icons.search_rounded,
                      size: 25,
                      color: AppTheme.textDark,
                    ),
                  ),
                if (onCart != null)
                  IconButton(
                    tooltip: localizedLabel(context, 'Carrinho'),
                    onPressed: onCart,
                    icon: Badge(
                      isLabelVisible: cartCount > 0,
                      label: Text(
                        '$cartCount',
                        style: const TextStyle(
                          fontWeight: FontWeight.w800,
                          fontSize: 10.5,
                        ),
                      ),
                      backgroundColor: AppTheme.primaryYellow,
                      textColor: AppTheme.obsidianDark,
                      child: const Icon(
                        Icons.shopping_cart_outlined,
                        size: 25,
                        color: AppTheme.textDark,
                      ),
                    ),
                  ),
                ...actions,
              ],
            ),
          );
        },
      );
}

class CommerceAppBar extends StatelessWidget implements PreferredSizeWidget {
  const CommerceAppBar({
    super.key,
    required this.title,
    this.address,
    this.actions = const [],
  });
  final String title;
  final String? address;
  final List<Widget> actions;
  @override
  Size get preferredSize => const Size.fromHeight(66);
  @override
  Widget build(BuildContext context) => AppBar(
        automaticallyImplyLeading: false,
        toolbarHeight: 66,
        titleSpacing: 0,
        title: CommerceHeader(
          address: address ?? CommerceRouteNavigation.maybeOf(context)?.address,
          onSearch: CommerceRouteNavigation.maybeOf(context)?.onSearch,
          onCart: CommerceRouteNavigation.maybeOf(context)?.onCart,
          onAddress: CommerceRouteNavigation.maybeOf(context)?.onAddress,
          cartCount: CommerceRouteNavigation.maybeOf(context)?.cartCount ?? 0,
          actions: CommerceRouteNavigation.maybeOf(context)?.onCart == null
              ? actions
              : const [],
        ),
      );
}

class CommercePageTitle extends StatelessWidget {
  const CommercePageTitle({
    super.key,
    required this.title,
    this.subtitle,
    this.onBack,
    this.trailing,
  });
  final String title;
  final String? subtitle;
  final VoidCallback? onBack;
  final Widget? trailing;
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (onBack != null) ...[
              IconButton(
                tooltip: localizedLabel(context, 'Voltar'),
                onPressed: onBack,
                style: IconButton.styleFrom(
                  backgroundColor: AppColors.surfaceWhite,
                  side: const BorderSide(color: AppColors.borderLight),
                ),
                icon: const Icon(Icons.chevron_left, size: 28),
              ),
              const SizedBox(width: 8),
            ],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  LocalizedText(
                    title,
                    style: const TextStyle(
                      fontSize: 21,
                      height: 1.1,
                      fontWeight: FontWeight.w900,
                    ),
                  ),
                  if (subtitle != null) ...[
                    const SizedBox(height: 4),
                    LocalizedText(
                      subtitle!,
                      style: const TextStyle(
                        fontSize: 12,
                        color: AppColors.textSecondary,
                      ),
                    ),
                  ],
                ],
              ),
            ),
            if (trailing != null) trailing!,
          ],
        ),
      );
}

class CommerceBottomBar extends StatelessWidget {
  const CommerceBottomBar({
    super.key,
    required this.selectedIndex,
    required this.onSelected,
  });
  final int selectedIndex;
  final ValueChanged<int> onSelected;
  @override
  Widget build(BuildContext context) => Container(
        decoration: const BoxDecoration(
          color: Color(0xFFFCF9F2),
          border: Border(
            top: BorderSide(color: AppColors.borderSubtle, width: 1.0),
          ),
          boxShadow: [
            BoxShadow(
              color: Color(0x0D1A150A),
              blurRadius: 14,
              offset: Offset(0, -3),
            ),
          ],
        ),
        child: SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(4, 7, 4, 5),
            child: Row(
              children: [
                for (var i = 0; i < 4; i++)
                  Expanded(
                    child: Semantics(
                      selected: i == selectedIndex,
                      child: InkWell(
                        onTap: () => onSelected(i),
                        borderRadius: BorderRadius.circular(14),
                        child: ConstrainedBox(
                          constraints: const BoxConstraints(minHeight: 48),
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            mainAxisAlignment: MainAxisAlignment.center,
                            children: [
                              Icon(
                                (i == selectedIndex
                                    ? const [
                                        Icons.home_rounded,
                                        Icons.grid_view_rounded,
                                        Icons.receipt_long_rounded,
                                        Icons.person_rounded,
                                      ]
                                    : const [
                                        Icons.home_outlined,
                                        Icons.grid_view_outlined,
                                        Icons.receipt_long_outlined,
                                        Icons.person_outline_rounded,
                                      ])[i],
                                size: 23,
                                color: i == selectedIndex
                                    ? AppColors.navActive
                                    : AppColors.navInactive,
                              ),
                              const SizedBox(height: 3),
                              LocalizedText(
                                const [
                                  'Início',
                                  'Categorias',
                                  'Pedidos',
                                  'Perfil',
                                ][i],
                                textAlign: TextAlign.center,
                                style: TextStyle(
                                  fontSize: 11,
                                  letterSpacing: -0.1,
                                  fontWeight: i == selectedIndex
                                      ? FontWeight.w700
                                      : FontWeight.w500,
                                  color: i == selectedIndex
                                      ? AppColors.navActive
                                      : AppColors.navInactive,
                                ),
                              ),
                              const SizedBox(height: 3),
                              Container(
                                width: 4.5,
                                height: 4.5,
                                decoration: BoxDecoration(
                                  shape: BoxShape.circle,
                                  color: i == selectedIndex
                                      ? AppColors.navActive
                                      : Colors.transparent,
                                ),
                              ),
                            ],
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

class GoldPrimaryButton extends StatelessWidget {
  const GoldPrimaryButton({
    super.key,
    required this.label,
    this.onPressed,
    this.icon = Icons.arrow_forward,
    this.busy = false,
  });
  final String label;
  final VoidCallback? onPressed;
  final IconData icon;
  final bool busy;
  @override
  Widget build(BuildContext context) => DecoratedBox(
        decoration: BoxDecoration(
          gradient: onPressed == null || busy ? null : CustomerVisual.gold,
          color: onPressed == null || busy ? AppColors.mutedSurface : null,
          borderRadius: BorderRadius.circular(24),
          border: Border.all(
            color: onPressed == null
                ? AppColors.borderLight
                : const Color(0xFFF1BA17),
          ),
          boxShadow: [
            if (onPressed != null)
              const BoxShadow(
                color: Color(0x32E0A300),
                blurRadius: 12,
                offset: Offset(0, 3),
              ),
          ],
        ),
        child: ElevatedButton.icon(
          style: ElevatedButton.styleFrom(
            backgroundColor: Colors.transparent,
            shadowColor: Colors.transparent,
            disabledBackgroundColor: Colors.transparent,
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 13),
            minimumSize: const Size(48, 52),
          ),
          onPressed: busy ? null : onPressed,
          icon: busy
              ? const SizedBox.square(
                  dimension: 20,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : Icon(icon),
          label: LocalizedText(
            label,
            textAlign: TextAlign.center,
            style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w900),
          ),
        ),
      );
}

class GoldStepper extends StatelessWidget {
  const GoldStepper({
    super.key,
    required this.value,
    required this.decrease,
    required this.increase,
    this.semanticLabel,
    this.compact = false,
  });
  final int value;
  final bool compact;
  final VoidCallback? decrease, increase;
  final String? semanticLabel;
  @override
  Widget build(BuildContext context) => Container(
        decoration: compact
            ? BoxDecoration(
                color: AppTheme.lightBg,
                borderRadius: BorderRadius.circular(14),
                border: Border.all(color: AppColors.borderLight, width: 1),
              )
            : CustomerVisual.panel(),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            IconButton(
              tooltip: localizedLabel(context, 'Diminuir quantidade'),
              constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
              padding: EdgeInsets.zero,
              onPressed: decrease,
              icon: Container(
                width: compact ? 28 : 34,
                height: compact ? 28 : 34,
                decoration: BoxDecoration(
                  color: Colors.white,
                  shape: BoxShape.circle,
                  border: Border.all(
                    color: decrease == null
                        ? AppColors.mutedSurface
                        : AppColors.borderLight,
                    width: 1,
                  ),
                ),
                child: Icon(
                  Icons.remove,
                  size: compact ? 16 : 20,
                  color: decrease == null
                      ? AppColors.textSecondary
                      : AppTheme.textDark,
                ),
              ),
            ),
            Padding(
              padding: EdgeInsets.symmetric(horizontal: compact ? 2 : 6),
              child: Semantics(
                liveRegion: true,
                label: semanticLabel ?? '$value',
                child: Text(
                  '$value',
                  style: TextStyle(
                      fontSize: compact ? 14 : 18,
                      fontWeight: FontWeight.w800,
                      color: AppTheme.textDark),
                ),
              ),
            ),
            IconButton(
              tooltip: localizedLabel(context, 'Aumentar quantidade'),
              constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
              padding: EdgeInsets.zero,
              onPressed: increase,
              icon: Container(
                width: compact ? 28 : 34,
                height: compact ? 28 : 34,
                decoration: BoxDecoration(
                  gradient: increase == null ? null : CustomerVisual.gold,
                  color: increase == null ? AppColors.mutedSurface : null,
                  shape: BoxShape.circle,
                  border: Border.all(
                    color: increase == null
                        ? AppColors.borderLight
                        : AppTheme.goldDeep,
                    width: 1,
                  ),
                ),
                child: Icon(
                  Icons.add,
                  size: compact ? 16 : 20,
                  color: AppTheme.obsidianDark,
                ),
              ),
            ),
          ],
        ),
      );
}

class CategoryBannerTile extends StatelessWidget {
  const CategoryBannerTile({
    super.key,
    required this.title,
    this.count = 0,
    required this.imageUrl,
    required this.onTap,
    this.icon = Icons.storefront_outlined,
  });
  final String title, imageUrl;
  final int count;
  final IconData icon;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) => Container(
        decoration: BoxDecoration(
          color: AppTheme.obsidianCard,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(
            color: AppColors.borderLight,
            width: 1,
          ),
          boxShadow: const [
            BoxShadow(
              color: Color(0x1F111111),
              blurRadius: 10,
              offset: Offset(0, 4),
            ),
          ],
        ),
        clipBehavior: Clip.antiAlias,
        child: Material(
          color: Colors.transparent,
          child: InkWell(
            onTap: onTap,
            child: Stack(
              fit: StackFit.expand,
              children: [
                if (imageUrl.trim().isNotEmpty)
                  ProductImage(
                    url: imageUrl,
                    darkPlaceholder: true,
                    fit: BoxFit.cover,
                  )
                else
                  Container(
                    decoration: const BoxDecoration(
                      gradient: CustomerVisual.charcoal,
                    ),
                    child: Center(
                      child: Icon(
                        icon,
                        size: 38,
                        color: AppTheme.primaryYellow.withValues(alpha: 0.72),
                      ),
                    ),
                  ),
                DecoratedBox(
                  decoration: BoxDecoration(
                    gradient: LinearGradient(
                      begin: Alignment.topCenter,
                      end: Alignment.bottomCenter,
                      colors: [
                        Colors.black.withValues(alpha: 0.28),
                        Colors.transparent,
                        Colors.black.withValues(alpha: 0.82),
                      ],
                      stops: const [0.0, 0.42, 1.0],
                    ),
                  ),
                ),
                Positioned(
                  left: 10,
                  right: 10,
                  bottom: 10,
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      Expanded(
                        child: LocalizedText(
                          title,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 13.5,
                            height: 1.15,
                            fontWeight: FontWeight.w800,
                            color: Colors.white,
                            shadows: [
                              Shadow(
                                color: Colors.black87,
                                blurRadius: 6,
                                offset: Offset(0, 1),
                              ),
                            ],
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                      Container(
                        width: 24,
                        height: 24,
                        decoration: const BoxDecoration(
                          gradient: CustomerVisual.gold,
                          shape: BoxShape.circle,
                        ),
                        child: const Icon(
                          Icons.chevron_right_rounded,
                          size: 16,
                          color: AppTheme.obsidianDark,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      );
}

/// Reflows monetary summaries for enlarged text without clipping either value.
class CommerceSummaryLine extends StatelessWidget {
  const CommerceSummaryLine(
      {super.key,
      required this.label,
      required this.value,
      this.labelStyle,
      this.valueStyle});
  final String label, value;
  final TextStyle? labelStyle, valueStyle;
  @override
  Widget build(BuildContext context) {
    final title = LocalizedText(label, style: labelStyle);
    final amount =
        LocalizedText(value, style: valueStyle, textAlign: TextAlign.end);
    if (MediaQuery.textScalerOf(context).scale(1) > 1.3) {
      return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        title,
        const SizedBox(height: 4),
        amount,
      ]);
    }
    return Row(crossAxisAlignment: CrossAxisAlignment.center, children: [
      Expanded(flex: 2, child: title),
      const SizedBox(width: 10),
      Expanded(
        flex: 3,
        child: Align(
          alignment: Alignment.centerRight,
          child: FittedBox(
            fit: BoxFit.scaleDown,
            alignment: Alignment.centerRight,
            child: amount,
          ),
        ),
      ),
    ]);
  }
}

/// Shared cart presentation. Callers retain stock validation and mutation ownership.
class CommerceCartItemCard extends StatelessWidget {
  const CommerceCartItemCard(
      {super.key,
      required this.item,
      required this.decrease,
      required this.increase,
      required this.remove});
  final CartItem item;
  final VoidCallback decrease, increase, remove;
  String money(double value) =>
      'R\$ ${value.toStringAsFixed(2).replaceAll('.', ',')}';
  @override
  Widget build(BuildContext context) => Container(
        margin: const EdgeInsets.only(bottom: 10),
        decoration: CustomerVisual.panel(),
        padding: const EdgeInsets.fromLTRB(12, 10, 8, 8),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Row(crossAxisAlignment: CrossAxisAlignment.center, children: [
            Container(
                width: 56,
                height: 56,
                decoration: BoxDecoration(
                  color: Colors.white,
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: AppColors.borderLight, width: 1),
                ),
                clipBehavior: Clip.antiAlias,
                child: ProductImage(
                  url: item.imageUrl,
                  padding: const EdgeInsets.all(4),
                )),
            const SizedBox(width: 10),
            Expanded(
                child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                  Text(item.name,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      semanticsLabel: item.name,
                      style: const TextStyle(
                          fontSize: 13.5,
                          height: 1.2,
                          fontWeight: FontWeight.w700)),
                  const SizedBox(height: 3),
                  Text('${money(item.price)} / un.',
                      style: const TextStyle(
                          fontSize: 11.5, color: AppColors.textSecondary)),
                ])),
            IconButton(
                tooltip: '${localizedLabel(context, 'Remover')} ${item.name}',
                constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                onPressed: remove,
                icon: const Icon(Icons.delete_outline, size: 20),
                color: AppColors.textSecondary),
          ]),
          const SizedBox(height: 6),
          LayoutBuilder(builder: (context, constraints) {
            final price = Text(money(item.totalPrice),
                style: const TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w900,
                    color: AppColors.darkGold));
            final stepper = GoldStepper(
                value: item.quantity,
                compact: true,
                semanticLabel: '${item.quantity} unidades',
                decrease: decrease,
                increase: increase);
            if (constraints.maxWidth < 280 ||
                MediaQuery.textScalerOf(context).scale(1) > 1.3) {
              return Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    price,
                    const SizedBox(height: 4),
                    Align(alignment: Alignment.centerRight, child: stepper),
                  ]);
            }
            return Row(children: [Expanded(child: price), stepper]);
          }),
        ]),
      );
}

/// Neutral, code-rendered campaign. No restricted advertising is embedded.
class ConvenienceCampaign extends StatefulWidget {
  const ConvenienceCampaign({super.key, this.compact = false});
  final bool compact;
  @override
  State<ConvenienceCampaign> createState() => _ConvenienceCampaignState();
}

class _ConvenienceCampaignState extends State<ConvenienceCampaign> {
  int selected = 0;
  bool _paused = false;
  final pages = PageController(viewportFraction: 1.0);
  Timer? _autoPlayTimer;

  @override
  void initState() {
    super.initState();
    _autoPlayTimer = Timer.periodic(const Duration(seconds: 6), (_) {
      if (!mounted || _paused || !pages.hasClients) return;
      final next = (selected + 1) % 2;
      pages.animateToPage(
        next,
        duration: MediaQuery.disableAnimationsOf(context)
            ? Duration.zero
            : const Duration(milliseconds: 600),
        curve: Curves.easeInOut,
      );
    });
  }

  void _pauseAutoPlay() {
    _paused = true;
  }

  void _resumeAutoPlay() {
    _paused = false;
  }

  @override
  void dispose() {
    _autoPlayTimer?.cancel();
    pages.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final es = Localizations.localeOf(context).languageCode == 'es';
    return Column(
      children: [
        ClipRRect(
          borderRadius: BorderRadius.zero,
          child: ColoredBox(
            color: const Color(0xFF111111),
            child: SizedBox(
              width: double.infinity,
              child: AspectRatio(
                aspectRatio: 2752 / 1536,
                child: Listener(
                  onPointerDown: (_) => _pauseAutoPlay(),
                  onPointerUp: (_) => _resumeAutoPlay(),
                  onPointerCancel: (_) => _resumeAutoPlay(),
                  child: PageView(
                    key: const ValueKey('premium-campaign-carousel'),
                    controller: pages,
                    onPageChanged: (value) => setState(() => selected = value),
                    children: [
                      _slide('assets/images/banners/home_hero_pitstop_v8.jpg'),
                      _slide('assets/images/banners/home_hero_kaipi_fruit.jpg'),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
        if (!widget.compact)
          SizedBox(
            height: 18,
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                for (var i = 0; i < 2; i++)
                  Semantics(
                    label:
                        es ? 'Campaña ${i + 1} de 2' : 'Campanha ${i + 1} de 2',
                    selected: selected == i,
                    child: SizedBox(
                      width: 48,
                      child: InkWell(
                        onTap: () => pages.animateToPage(
                          i,
                          duration: MediaQuery.disableAnimationsOf(context)
                              ? Duration.zero
                              : const Duration(milliseconds: 220),
                          curve: Curves.easeOut,
                        ),
                        child: Center(
                          child: Container(
                            width: selected == i ? 18 : 6,
                            height: 6,
                            decoration: BoxDecoration(
                              color: selected == i
                                  ? AppTheme.goldMid
                                  : AppColors.borderLight,
                              borderRadius: BorderRadius.circular(8),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
      ],
    );
  }

  Widget _slide(String assetPath) => ClipRect(
        child: Transform.scale(
          scale: 1.035,
          child: Image.asset(
            assetPath,
            fit: BoxFit.cover,
            width: double.infinity,
            height: double.infinity,
            errorBuilder: (_, __, ___) => const SizedBox.shrink(),
          ),
        ),
      );
}

class CommerceTrustStrip extends StatelessWidget {
  const CommerceTrustStrip({super.key});
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 14),
        child: Wrap(
          alignment: WrapAlignment.spaceEvenly,
          spacing: 12,
          runSpacing: 10,
          children: [
            for (final item in [
              (Icons.lock_outline, 'Pagamento seguro'),
              (Icons.receipt_long_outlined, 'Resumo do pedido'),
              (Icons.privacy_tip_outlined, 'Seus dados protegidos'),
            ])
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(item.$1, color: AppColors.darkGold, size: 18),
                  const SizedBox(width: 4),
                  Flexible(
                    child: LocalizedText(
                      item.$2,
                      style: const TextStyle(fontSize: 10),
                    ),
                  ),
                ],
              ),
          ],
        ),
      );
}

/// Route callbacks are supplied by Home; the cart/session remains owned there.
class CommerceRouteNavigation extends InheritedWidget {
  const CommerceRouteNavigation({
    super.key,
    required this.onSelected,
    required super.child,
    this.onSearch,
    this.onCart,
    this.onAddress,
    this.address,
    this.cartCount = 0,
  });
  final ValueChanged<int> onSelected;
  final VoidCallback? onSearch, onCart, onAddress;
  final String? address;
  final int cartCount;
  static CommerceRouteNavigation? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<CommerceRouteNavigation>();
  static Widget? bar(BuildContext context, int selectedIndex) {
    final scope = maybeOf(context);
    return scope == null
        ? null
        : CommerceBottomBar(
            selectedIndex: selectedIndex,
            onSelected: scope.onSelected,
          );
  }

  @override
  bool updateShouldNotify(CommerceRouteNavigation oldWidget) =>
      oldWidget.onSelected != onSelected;
}

class CommerceProductCard extends StatelessWidget {
  const CommerceProductCard({
    super.key,
    required this.product,
    required this.onOpen,
    this.onAdd,
    this.onRemove,
    this.quantity = 0,
    this.isFavorite = false,
    this.onToggleFavorite,
    this.compact = false,
  });
  final Product product;
  final VoidCallback onOpen;
  final VoidCallback? onAdd, onRemove, onToggleFavorite;
  final int quantity;
  final bool isFavorite;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final scale = MediaQuery.textScalerOf(context).scale(1);
    return Container(
      decoration: BoxDecoration(
        color: AppColors.surfaceWhite,
        borderRadius: BorderRadius.circular(compact ? 16 : 18),
        border: Border.all(color: AppColors.borderLight, width: 1.0),
        boxShadow: const [
          BoxShadow(
            color: AppColors.cardShadow,
            blurRadius: 12,
            offset: Offset(0, 4),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          onTap: onOpen,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Expanded(
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    ColoredBox(
                      color: Colors.white,
                      child: ProductImage(
                        url: product.imageUrl,
                        fit: BoxFit.contain,
                        padding: EdgeInsets.fromLTRB(
                          compact ? 8 : 12,
                          compact ? 10 : 12,
                          compact ? 8 : 12,
                          compact ? 4 : 6,
                        ),
                      ),
                    ),
                    if (quantity > 0)
                      Positioned(
                        left: compact ? 6 : 8,
                        top: compact ? 6 : 8,
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 7,
                            vertical: 2.5,
                          ),
                          decoration: BoxDecoration(
                            gradient: CustomerVisual.obsidian,
                            borderRadius: BorderRadius.circular(999),
                            border: Border.all(
                              color: AppColors.borderGoldMetallic,
                              width: 1.1,
                            ),
                          ),
                          child: Text(
                            '$quantity',
                            style: const TextStyle(
                              color: AppTheme.goldBright,
                              fontSize: 10.5,
                              fontWeight: FontWeight.w800,
                            ),
                          ),
                        ),
                      ),
                    Positioned(
                      right: compact ? 3 : 6,
                      top: compact ? 3 : 6,
                      child: IconButton(
                        tooltip: isFavorite
                            ? 'Remover ${product.name} dos favoritos'
                            : 'Favoritar ${product.name}',
                        constraints: BoxConstraints(
                          minWidth: compact ? 30 : 34,
                          minHeight: compact ? 30 : 34,
                        ),
                        style: IconButton.styleFrom(
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        padding: EdgeInsets.zero,
                        onPressed: onToggleFavorite,
                        icon: Container(
                          width: compact ? 25 : 30,
                          height: compact ? 25 : 30,
                          decoration: BoxDecoration(
                            color: Colors.white,
                            shape: BoxShape.circle,
                            border: Border.all(
                              color: AppColors.borderLight,
                              width: 1.0,
                            ),
                            boxShadow: const [
                              BoxShadow(
                                color: Color(0x0D1A150A),
                                blurRadius: 6,
                                offset: Offset(0, 2),
                              ),
                            ],
                          ),
                          child: Icon(
                            isFavorite
                                ? Icons.favorite_rounded
                                : Icons.favorite_border_rounded,
                            size: compact ? 13.5 : 15.5,
                            color: isFavorite
                                ? AppTheme.goldMid
                                : const Color(0xFFC4A253),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              Padding(
                padding: EdgeInsets.fromLTRB(
                  compact ? 8 : 12,
                  compact ? 4 : 6,
                  compact ? 8 : 12,
                  0,
                ),
                child: ConstrainedBox(
                  constraints: BoxConstraints(
                    minHeight: !compact && scale <= 1.25 ? 32 : 0,
                  ),
                  child: Text(
                    product.name,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: AppColors.textProduct,
                      fontSize: compact ? 11.5 : 13.5,
                      height: 1.2,
                      letterSpacing: -0.1,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ),
              Padding(
                padding: EdgeInsets.fromLTRB(
                  compact ? 8 : 12,
                  compact ? 3 : 6,
                  compact ? 6 : 10,
                  compact ? 6 : 10,
                ),
                child: LayoutBuilder(
                  builder: (context, constraints) {
                    final price = FittedBox(
                      fit: BoxFit.scaleDown,
                      alignment: Alignment.centerLeft,
                      child: Text(
                        'R\$ ${product.price.toStringAsFixed(2).replaceAll('.', ',')}',
                        maxLines: 1,
                        style: TextStyle(
                          color: AppColors.darkGold,
                          fontSize: compact ? 13.0 : 16.5,
                          letterSpacing: -0.2,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                    );
                    final btnSize = compact ? 25.0 : 32.0;
                    final add = IconButton(
                      tooltip: onAdd == null
                          ? localizedLabel(context, 'Indisponível')
                          : 'Adicionar ${product.name}',
                      constraints: BoxConstraints(
                        minWidth: btnSize,
                        minHeight: btnSize,
                      ),
                      style: IconButton.styleFrom(
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      padding: EdgeInsets.zero,
                      onPressed: onAdd,
                      icon: Container(
                        width: btnSize,
                        height: btnSize,
                        decoration: BoxDecoration(
                          gradient: onAdd == null
                              ? null
                              : (compact
                                  ? const LinearGradient(
                                      begin: Alignment.topLeft,
                                      end: Alignment.bottomRight,
                                      colors: [
                                        Color(0xFFF6E7BE),
                                        Color(0xFFE6C875),
                                      ],
                                    )
                                  : CustomerVisual.gold),
                          color: onAdd == null ? AppColors.mutedSurface : null,
                          shape: BoxShape.circle,
                          border: Border.all(
                            color: onAdd == null
                                ? AppColors.borderLight
                                : (compact
                                    ? const Color(0xFFD5B35C)
                                    : AppTheme.goldDeep),
                            width: 1.0,
                          ),
                          boxShadow: [
                            if (onAdd != null && !compact)
                              const BoxShadow(
                                color: Color(0x26B88B28),
                                blurRadius: 6,
                                offset: Offset(0, 2),
                              ),
                          ],
                        ),
                        child: Icon(
                          Icons.add_rounded,
                          size: compact ? 15.5 : 19,
                          color: compact
                              ? const Color(0xFF6B4E12)
                              : AppTheme.obsidianDark,
                        ),
                      ),
                    );
                    final removeBtn = IconButton(
                      tooltip: 'Diminuir quantidade de ${product.name}',
                      constraints: BoxConstraints(
                        minWidth: btnSize,
                        minHeight: btnSize,
                      ),
                      style: IconButton.styleFrom(
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      padding: EdgeInsets.zero,
                      onPressed: onRemove,
                      icon: Container(
                        width: btnSize,
                        height: btnSize,
                        decoration: BoxDecoration(
                          color: Colors.white,
                          shape: BoxShape.circle,
                          border: Border.all(
                            color: AppColors.borderLight,
                            width: 1.0,
                          ),
                        ),
                        child: Icon(
                          Icons.remove_rounded,
                          size: compact ? 15 : 17,
                          color: AppTheme.textDark,
                        ),
                      ),
                    );
                    final actionsRow = quantity > 0
                        ? Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              removeBtn,
                              Padding(
                                padding:
                                    const EdgeInsets.symmetric(horizontal: 4),
                                child: Text(
                                  '$quantity',
                                  style: const TextStyle(
                                    fontSize: 12,
                                    fontWeight: FontWeight.w800,
                                    color: AppTheme.textDark,
                                  ),
                                ),
                              ),
                              add,
                            ],
                          )
                        : add;
                    return (constraints.maxWidth < 116 || scale > 1.35)
                        ? Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              price,
                              const SizedBox(height: 2),
                              Align(
                                alignment: Alignment.centerRight,
                                child: actionsRow,
                              ),
                            ],
                          )
                        : Row(
                            crossAxisAlignment: CrossAxisAlignment.center,
                            children: [
                              Expanded(child: price),
                              const SizedBox(width: 4),
                              actionsRow,
                            ],
                          );
                  },
                ),
              ),
              if (onAdd == null &&
                  (!commerciallyAvailable(product) ||
                      restrictedCatalogProduct(product)))
                Padding(
                  padding: EdgeInsets.fromLTRB(
                    compact ? 8 : 12,
                    0,
                    compact ? 8 : 12,
                    6,
                  ),
                  child: const LocalizedText(
                    'Indisponível',
                    style: TextStyle(
                      fontSize: 10,
                      color: AppColors.textSecondary,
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

class CommerceOrderTimeline extends StatelessWidget {
  const CommerceOrderTimeline({super.key, required this.currentStep});
  final int currentStep;
  @override
  Widget build(BuildContext context) {
    const labels = [
      'Pedido recebido',
      'Em separação',
      'Saiu para entrega',
      'Entregue',
    ];
    const icons = [
      Icons.receipt_long_outlined,
      Icons.inventory_2_outlined,
      Icons.two_wheeler_rounded,
      Icons.home_outlined,
    ];
    return Container(
      decoration: CustomerVisual.panel(),
      padding: const EdgeInsets.all(14),
      child: LayoutBuilder(
        builder: (context, constraints) {
          final vertical = constraints.maxWidth < 310 ||
              MediaQuery.textScalerOf(context).scale(1) > 1.3;
          Widget stage(int i) {
            final active = i <= currentStep;
            final badge = Container(
              width: 38,
              height: 38,
              decoration: BoxDecoration(
                gradient: active ? CustomerVisual.gold : null,
                color: active ? null : AppColors.mutedSurface,
                shape: BoxShape.circle,
                border: Border.all(
                  color:
                      active ? AppTheme.primaryYellow : AppColors.borderLight,
                ),
              ),
              child: Icon(
                i < currentStep ? Icons.check : icons[i],
                size: 23,
                color: active ? AppTheme.darkBg : AppColors.textSecondary,
              ),
            );
            final text = LocalizedText(
              labels[i],
              textAlign: vertical ? TextAlign.start : TextAlign.center,
              style: TextStyle(
                fontSize: 11,
                height: 1.15,
                fontWeight:
                    i == currentStep ? FontWeight.w900 : FontWeight.w600,
              ),
            );
            return Semantics(
              label:
                  '${localizedLabel(context, labels[i])}: ${i < currentStep ? localizedLabel(context, 'Concluída') : i == currentStep ? localizedLabel(context, 'Etapa atual') : localizedLabel(context, 'Aguardando')}',
              excludeSemantics: true,
              child: vertical
                  ? Padding(
                      padding: const EdgeInsets.symmetric(vertical: 5),
                      child: Row(
                        children: [
                          badge,
                          const SizedBox(width: 12),
                          Expanded(child: text),
                        ],
                      ),
                    )
                  : Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [badge, const SizedBox(height: 7), text],
                    ),
            );
          }

          if (vertical) {
            return Column(
              children: [
                const LocalizedText('STATUS DO PEDIDO'),
                for (var i = 0; i < 4; i++) stage(i),
              ],
            );
          }
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const LocalizedText(
                'STATUS DO PEDIDO',
                style: TextStyle(
                  fontSize: 10,
                  color: AppColors.textSecondary,
                  fontWeight: FontWeight.w800,
                ),
              ),
              const SizedBox(height: 12),
              Stack(
                children: [
                  Positioned(
                    top: 18,
                    left: constraints.maxWidth / 8,
                    right: constraints.maxWidth / 8,
                    child: Container(height: 3, color: AppColors.borderLight),
                  ),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      for (var i = 0; i < 4; i++) Expanded(child: stage(i)),
                    ],
                  ),
                ],
              ),
            ],
          );
        },
      ),
    );
  }
}

class CommerceProfileBanner extends StatelessWidget {
  const CommerceProfileBanner({
    super.key,
    required this.name,
    this.phone,
    this.email,
    this.photoUrl,
    this.uploading = false,
    this.onEditPhoto,
  });
  final String name;
  final String? phone, email, photoUrl;
  final bool uploading;
  final VoidCallback? onEditPhoto;

  String _initials() {
    final parts = name.trim().split(RegExp(r'\s+')).where((p) => p.isNotEmpty).toList();
    if (parts.isEmpty) return '';
    if (parts.length == 1) return parts.first.substring(0, 1).toUpperCase();
    return '${parts.first[0]}${parts.last[0]}'.toUpperCase();
  }

  @override
  Widget build(BuildContext context) {
    final trimmedPhoto = photoUrl?.trim() ?? '';
    final initials = _initials();
    Widget defaultAvatar() => Container(
          color: const Color(0xFF1F2229),
          alignment: Alignment.center,
          child: initials.isNotEmpty
              ? Text(
                  initials,
                  style: const TextStyle(
                    color: AppTheme.primaryYellow,
                    fontSize: 28,
                    fontWeight: FontWeight.w900,
                  ),
                )
              : const Icon(
                  Icons.person,
                  color: Colors.white70,
                  size: 48,
                ),
        );

    return Container(
      clipBehavior: Clip.antiAlias,
      decoration: CustomerVisual.panel(dark: true).copyWith(
        borderRadius: const BorderRadius.vertical(
          top: Radius.circular(18),
          bottom: Radius.circular(28),
        ),
        image: const DecorationImage(
          image: AssetImage('assets/images/fundo_cartao_perfil.jpg'),
          fit: BoxFit.cover,
        ),
      ),
      child: Stack(
        children: [
          const Positioned.fill(
            child: DecoratedBox(
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  begin: Alignment.topLeft,
                  end: Alignment.bottomRight,
                  colors: [
                    Color(0x660B0B0B),
                    Color(0x44100E0A),
                    Color(0x880B0B0B),
                  ],
                ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 14, 16, 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    GestureDetector(
                      key: const Key('profile-avatar-edit'),
                      onTap: uploading ? null : onEditPhoto,
                      child: Stack(
                        clipBehavior: Clip.none,
                        children: [
                          Container(
                            width: 92,
                            height: 92,
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              border: Border.all(
                                color: const Color(0xFFEAB308),
                                width: 2.5,
                              ),
                            ),
                            child: ClipOval(
                              child: Stack(
                                fit: StackFit.expand,
                                children: [
                                  if (trimmedPhoto.isNotEmpty)
                                    Image.network(
                                      trimmedPhoto,
                                      fit: BoxFit.cover,
                                      errorBuilder: (_, __, ___) =>
                                          defaultAvatar(),
                                    )
                                  else
                                    defaultAvatar(),
                                  if (uploading)
                                    Container(
                                      color: Colors.black54,
                                      alignment: Alignment.center,
                                      child: const SizedBox(
                                        width: 28,
                                        height: 28,
                                        child: CircularProgressIndicator(
                                          strokeWidth: 2.5,
                                          color: Color(0xFFEAB308),
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                          ),
                          Positioned(
                            right: 0,
                            bottom: 0,
                            child: Container(
                              width: 28,
                              height: 28,
                              decoration: BoxDecoration(
                                gradient: CustomerVisual.gold,
                                shape: BoxShape.circle,
                                border: Border.all(
                                  color: AppTheme.obsidianDark,
                                  width: 2,
                                ),
                              ),
                              child: const Icon(
                                Icons.camera_alt_rounded,
                                size: 14,
                                color: AppTheme.obsidianDark,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 14),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            Localizations.localeOf(context).languageCode == 'es'
                                ? 'Hola,'
                                : 'Olá,',
                            style: const TextStyle(
                              color: Color(0xFFECE4D3),
                              fontSize: 12,
                            ),
                          ),
                          const SizedBox(height: 3),
                          Text(
                            name.isEmpty
                                ? localizedLabel(context, 'Bem-vindo ao Chamaê')
                                : name,
                            style: AppTheme.displayFont(
                              const TextStyle(
                                color: Colors.white,
                                fontSize: 22,
                                height: 1.1,
                                fontWeight: FontWeight.w900,
                              ),
                            ),
                          ),
                          if (phone?.isNotEmpty == true)
                            Padding(
                              padding: const EdgeInsets.only(top: 5),
                              child: Text(
                                phone!,
                                style: const TextStyle(
                                  color: Colors.white,
                                  fontSize: 12,
                                ),
                              ),
                            ),
                          if (email?.isNotEmpty == true)
                            Padding(
                              padding: const EdgeInsets.only(top: 3),
                              child: Text(
                                email!,
                                style: const TextStyle(
                                  color: Color(0xFFDED4BF),
                                  fontSize: 11,
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
                  decoration: BoxDecoration(
                    color: const Color(0x66000000),
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(color: const Color(0xFFB98725)),
                  ),
                  child: const Row(
                    children: [
                      Icon(
                        Icons.workspace_premium,
                        color: AppTheme.primaryYellow,
                        size: 21,
                      ),
                      SizedBox(width: 8),
                      Expanded(
                        child: LocalizedText(
                          'Cliente Chamaê',
                          style: TextStyle(
                            color: Colors.white,
                            fontWeight: FontWeight.w700,
                            fontSize: 12,
                          ),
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
  }
}
