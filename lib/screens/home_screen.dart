import 'product_detail_screen.dart';
import '../core/restricted_catalog.dart';
import '../l10n/customer_localizations.dart';
import '../widgets/customer_visual.dart';
import '../data/restore_customer_cart.dart';

import 'dart:async';

import 'package:flutter/services.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../core/models.dart';
import '../core/catalog.dart';
import '../core/catalog_commercial_policy.dart';
import '../core/theme.dart';
import '../core/store_hours.dart';
import '../widgets/product_image.dart';
import 'cart_screen.dart';
import 'customer_profile_screen.dart';
import '../widgets/commerce_components.dart';
import 'address_destination_screen.dart';
import '../data/customer_workspace.dart';
import '../data/delivery_quote.dart';
import '../data/customer_verification.dart';
import '../data/customer_orders.dart';
import '../data/order_notifications.dart';
import 'checkout_screen.dart';
import 'tracking_screen.dart';

class DeliveryHomeScreen extends StatefulWidget {
  final Stream<List<Product>>? products;
  final Stream<List<Map<String, dynamic>>>? activeOrders;
  final DeliveryAddress? initialAddress;
  final CustomerWorkspace? workspace;
  final DeliveryQuoter? quoter;
  const DeliveryHomeScreen({
    super.key,
    this.products,
    this.activeOrders,
    this.initialAddress,
    this.workspace,
    this.quoter,
  });
  @override
  State<DeliveryHomeScreen> createState() => _DeliveryHomeScreenState();
}

class _DeliveryHomeScreenState extends State<DeliveryHomeScreen> {
  bool _categoryOverview = false;
  String _selectedCategory = 'Todos';
  String _searchQuery = '';
  bool _filterOnlyOffers = false;
  bool _filterOnlyCombos = false;
  final TextEditingController _searchCtrl = TextEditingController();
  final ScrollController _categoryScrollCtrl = ScrollController();
  final FocusNode _searchFocus = FocusNode();
  final ScrollController _homeScrollCtrl = ScrollController();
  final GlobalKey _searchAnchor = GlobalKey();
  final GlobalKey _catalogAnchor = GlobalKey();
  bool _searchVisible = false;
  final Map<String, CartItem> _cart = {};
  final Set<String> _favorites = {};
  DeliveryAddress? _deliveryAddress;
  DeliveryQuoteController? _deliveryQuote;
  final String _selectedCurrency = 'BRL';
  Timer? _hoursTimer;
  late bool _storeWasOpen;
  CustomerWorkspace? _workspace;
  bool _workspaceReady = true;
  String? _persistenceError;
  String? _cartNotice;
  Future<void>? _cartRestore;
  late Stream<List<Product>> _productsStream;
  Stream<List<Map<String, dynamic>>>? _activeOrdersStream;
  Map<String, Product> _latestProducts = {};
  @override
  void initState() {
    super.initState();
    _deliveryAddress = widget.initialAddress;
    if (widget.products == null || widget.quoter != null) {
      _deliveryQuote = DeliveryQuoteController(
        widget.quoter ?? FirebaseDeliveryQuoter(),
      );
      if (_canQuoteAddress(_deliveryAddress)) {
        _deliveryQuote!.refresh(_deliveryAddress!);
      }
    }
    if (widget.products == null || widget.workspace != null) {
      _workspace = widget.workspace ?? FirebaseCustomerWorkspace();
      _workspaceReady = false;
      unawaited(_loadLocalFavorites());
      _restoreCart();
    }
    _productsStream = widget.products ??
        FirebaseFirestore.instance
            .collection('products')
            .snapshots()
            .map((s) => s.docs.map(Product.fromFirestore).toList());
    if (widget.activeOrders != null) {
      _activeOrdersStream = widget.activeOrders;
    } else if (widget.products == null && Firebase.apps.isNotEmpty) {
      _activeOrdersStream = CustomerOrders(
        auth: FirebaseAuth.instance,
        firestore: FirebaseFirestore.instance,
      ).watchActiveOrders();
      unawaited(_initPushNotifications());
    }
    _storeWasOpen = isStoreOpen();
    _hoursTimer = Timer.periodic(const Duration(minutes: 1), (_) {
      final open = isStoreOpen();
      if (mounted && open != _storeWasOpen) {
        setState(() => _storeWasOpen = open);
      }
    });
  }

  Future<void> _initPushNotifications() async {
    await FirebaseCustomerPushNotifications.instance.initializeAndSyncToken(
      onOrderOpened: _openTrackingFromOrderId,
      onForegroundMessage: (title, body, orderId) {
        if (!mounted) return;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            behavior: SnackBarBehavior.floating,
            backgroundColor: AppTheme.obsidianDark,
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (title.isNotEmpty)
                  Text(
                    title,
                    style: const TextStyle(
                      color: AppTheme.primaryYellow,
                      fontWeight: FontWeight.w800,
                    ),
                  ),
                if (body.isNotEmpty)
                  Text(
                    body,
                    style: const TextStyle(color: Colors.white),
                  ),
              ],
            ),
            action: orderId != null && orderId.isNotEmpty
                ? SnackBarAction(
                    label: 'Acompanhar',
                    textColor: AppTheme.primaryYellow,
                    onPressed: () => _openTrackingFromOrderId(orderId),
                  )
                : null,
          ),
        );
      },
    );
    final pending = FirebaseCustomerPushNotifications.pendingOrderId;
    if (mounted && pending != null && pending.isNotEmpty) {
      FirebaseCustomerPushNotifications.pendingOrderId = null;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _openTrackingFromOrderId(pending);
      });
    }
  }

  void _openTrackingFromOrderId(String rawOrderId, {String? documentId}) {
    if (!mounted) return;
    final cleanId = rawOrderId.trim();
    if (cleanId.isEmpty && (documentId == null || documentId.isEmpty)) return;
    final resolvedDocId = documentId ?? (cleanId.startsWith('#') ? null : cleanId);
    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => TrackingScreen(
          orderId: cleanId.isNotEmpty ? cleanId : documentId!,
          documentId: resolvedDocId,
        ),
      ),
    );
  }

  // Display BRL until a real commercial FX contract is configured.
  String _formatMoney(double valueBRL) =>
      'R\$ ${valueBRL.toStringAsFixed(2).replaceAll('.', ',')}';

  final List<String> _categories = [
    'Todos',
    'Cervejas',
    'Destilados',
    'Kaipi Fruit',
    'Energéticos',
    'Vinhos',
    'Refrigerantes & Sucos',
    'Snacks & Doces',
    'Gelo & Conveniência',
  ];
  @override
  void dispose() {
    _deliveryQuote?.dispose();
    _hoursTimer?.cancel();
    _searchCtrl.dispose();
    _searchFocus.dispose();
    _homeScrollCtrl.dispose();
    _categoryScrollCtrl.dispose();
    super.dispose();
  }

  Future<void> _restoreCart() =>
      _cartRestore ??= _readCart().whenComplete(() => _cartRestore = null);
  Future<void> _readCart() async {
    try {
      final data = await _workspace!.read();
      final restored = await restoreCustomerCart(
        data['cart'] as List? ?? [],
        lookup: widget.products != null
            ? null
            : (id) async => (await FirebaseFirestore.instance
                    .collection('products')
                    .doc(id)
                    .get(const GetOptions(source: Source.server))
                    .timeout(const Duration(seconds: 8)))
                .data(),
      );
      if (!mounted) return;
      setState(() {
        if (restored.items.isNotEmpty || _cart.isEmpty) {
          _cart
            ..clear()
            ..addAll(restored.items);
        }
        _cartNotice = restored.notices.isEmpty
            ? null
            : restored.notices.toSet().join('\n');
        final favs = data['favorites'];
        if (favs is List) {
          _favorites.addAll(favs.whereType<String>());
          unawaited(_saveLocalFavorites());
        }
        final contact = data['contact'];
        if (contact is Map) {
          if (UserSession.fullName.isEmpty) {
            UserSession.fullName = contact['name']?.toString() ?? '';
          }
          final savedPhone = contact['phone']?.toString() ?? '';
          if (UserSession.whatsapp.isEmpty && savedPhone.isNotEmpty) {
            UserSession.whatsapp = savedPhone;
          }
        }
        _workspaceReady = true;
        _persistenceError = null;
      });
    } catch (_) {
      if (mounted) {
        setState(
          () => _persistenceError =
              'Não foi possível recuperar seu carrinho. Confira a conexão e tente novamente.',
        );
      }
    }
  }

  void _persistCart() {
    if (_workspace == null || !_workspaceReady) return;
    if (mounted && _persistenceError != null) {
      setState(() => _persistenceError = null);
    }
    _workspace!.save({
      'cart': _cart.values
          .map(
            (i) => {
              'id': i.id,
              'name': i.name,
              'price': i.price,
              'imageUrl': i.imageUrl,
              'quantity': i.quantity,
              'category': i.category,
              'isAlcoholic': i.isAlcoholic,
              'requiresAgeCheck': i.requiresAgeCheck,
              'commercialBlocked': i.commercialBlocked,
            },
          )
          .toList(),
    }).catchError((Object _) {
      if (mounted) {
        setState(
          () => _persistenceError =
              'Sem confirmação de conexão. O carrinho foi mantido; tente sincronizar novamente.',
        );
      }
    });
  }

  String _favoritesStorageKey() {
    final uid = Firebase.apps.isNotEmpty
        ? FirebaseAuth.instance.currentUser?.uid
        : null;
    return 'chamae.favorites.${uid ?? 'guest'}';
  }

  Future<void> _loadLocalFavorites() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final saved = prefs.getStringList(_favoritesStorageKey());
      if (!mounted || saved == null || saved.isEmpty) return;
      setState(() => _favorites.addAll(saved));
    } catch (_) {}
  }

  Future<void> _saveLocalFavorites() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setStringList(_favoritesStorageKey(), _favorites.toList());
    } catch (_) {}
  }

  void _toggleFavorite(Product product) {
    HapticFeedback.selectionClick();
    setState(() {
      if (!_favorites.add(product.id)) {
        _favorites.remove(product.id);
      }
    });
    unawaited(_saveLocalFavorites());
    if (_workspace != null && _workspaceReady) {
      _workspace!.save({'favorites': _favorites.toList()}).catchError((Object _) {});
    }
  }

  void _addToCart(Product product) {
    if (!_workspaceReady) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: LocalizedText(
            'Aguarde a recuperação do carrinho ou tente novamente.',
          ),
        ),
      );
      return;
    }
    if (!commerciallyAvailable(product) || restrictedCatalogProduct(product)) {
      return;
    }
    if ((_cart[product.id]?.quantity ?? 0) >= product.stock) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: LocalizedText('Você já adicionou a quantidade disponível.'),
        ),
      );
      return;
    }
    HapticFeedback.selectionClick();
    setState(() {
      if (_cart.containsKey(product.id)) {
        if (_cart[product.id]!.quantity < product.stock) {
          _cart[product.id]!.quantity++;
        }
      } else {
        _cart[product.id] = CartItem(
          id: product.id,
          category: product.category,
          commercialBlocked: product.commercialBlocked,
          isAlcoholic: product.isAlcoholic,
          requiresAgeCheck: product.requiresAgeCheck,
          name: product.name,
          price: product.price,
          imageUrl: product.imageUrl,
          quantity: 1,
        );
      }
    });
    _persistCart();
  }

  void _removeFromCart(String id) {
    setState(() {
      if (!_cart.containsKey(id)) return;
      if (_cart[id]!.quantity > 1) {
        _cart[id]!.quantity--;
      } else {
        _cart.remove(id);
      }
    });
    _persistCart();
  }

  int get _totalItemsCount {
    return _cart.values.fold(
      0,
      (accumulated, item) => accumulated + item.quantity,
    );
  }

  double get _subtotalPrice {
    return _cart.values.fold(
      0.0,
      (accumulated, item) => accumulated + item.totalPrice,
    );
  }


  void _pruneRestrictedCart() {
    final removed = <String>[];
    for (final item in _cart.values) {
      final latest = _latestProducts[item.id];
      if (restrictedCartItem(item) ||
          (latest != null && restrictedCatalogProduct(latest)) ||
          isCommerciallyBlocked({
            'id': item.id,
            'name': latest?.name ?? item.name,
            'category': latest?.category ?? item.category,
            'commercialBlocked':
                latest?.commercialBlocked ?? item.commercialBlocked,
          })) {
        removed.add(item.id);
      }
    }
    if (removed.isNotEmpty) {
      setState(() {
        for (final id in removed) {
          _cart.remove(id);
        }
      });
      _persistCart();
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: LocalizedText(
            'Itens fora de venda foram removidos do carrinho.',
          ),
        ),
      );
    }
  }

  Future<void> _openCart() async {
    if (_workspace != null) await _restoreCart();
    if (!mounted) return;
    _pruneRestrictedCart();
    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => _commerceRoute(
          CartScreen(
            notice: _cartNotice,
            destination: _deliveryAddress,
            quoter: widget.quoter,
            activeOrders: _activeOrdersStream,
            items: () => _cart.values.toList(),
            change: (id, delta) {
              if (delta > 0) {
                final product = _latestProducts[id];
                if (product != null) _addToCart(product);
              } else {
                for (var i = 0; i < -delta; i++) {
                  _removeFromCart(id);
                }
              }
            },
            checkout: () {
              Navigator.pop(context);
              _openCheckout();
            },
          ),
        ),
      ),
    );
  }

  void _showProduct(Product product) {
    if (restrictedCatalogProduct(product)) return;
    Navigator.push<void>(
      context,
      MaterialPageRoute(
        builder: (_) => _commerceRoute(
          ProductDetailScreen(
            product: product,
            recommendations:
                visibleCatalogProducts(_latestProducts.values.toList())
                    .where(
                      (p) =>
                          p.id != product.id &&
                          p.category.trim().toLowerCase() ==
                              product.category.trim().toLowerCase() &&
                          !restrictedCatalogProduct(p) &&
                          commerciallyAvailable(p),
                    )
                    .take(8)
                    .toList(),
            onRecommendation: _showProduct,
            onAddRecommendation: (rec) {
              if (!_workspaceReady ||
                  !commerciallyAvailable(rec) ||
                  restrictedCatalogProduct(rec)) {
                return;
              }
              _addToCart(rec);
            },
            remaining: () => product.stock - (_cart[product.id]?.quantity ?? 0),
            add: (quantity) {
              final current = _latestProducts[product.id];
              if (!_workspaceReady ||
                  current == null ||
                  !commerciallyAvailable(current) ||
                  restrictedCatalogProduct(current) ||
                  quantity > current.stock - (_cart[current.id]?.quantity ?? 0)) {
                return false;
              }
              for (var i = 0; i < quantity; i++) {
                _addToCart(current);
              }
              return true;
            },
          ),
        ),
      ),
    );
  }

  Future<void> _openCheckout() async {
    if (_workspace != null) await _restoreCart();
    if (!mounted || !_workspaceReady) return;
    _pruneRestrictedCart();
    if (!isStoreOpen()) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: LocalizedText(storeHoursLabel())));
      return;
    }
    if (_cart.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: LocalizedText('Sua sacola está vazia.')),
      );
      return;
    }

    if (_deliveryAddress == null) {
      await _selectDeliveryLocation();

      if (!mounted || _deliveryAddress == null) return;
    }

    if (!mounted) return;

    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (context) => _commerceRoute(
          CheckoutScreen(
            cartItems: _cart.values.toList(),
            deliveryAddress: _deliveryAddress!,
            initialCurrency: _selectedCurrency,
            quoter: widget.quoter ?? FirebaseDeliveryQuoter(),
            workspace: _workspace,
            activeOrders: _activeOrdersStream,
            verification: ConfiguredAccountVerification(),
            onCartCleared: () {},
            onOrderConfirmed: (consumed) {
              if (!mounted) return;
              setState(() {
                for (final row in consumed) {
                  final item = _cart[row['id']];
                  if (item == null) continue;
                  item.quantity -= (row['quantity'] as num).toInt();
                  if (item.quantity <= 0) _cart.remove(item.id);
                }
              });
              _persistCart();
            },
          ),
        ),
      ),
    );
  }

  void _selectCategory(String category) {
    setState(() {
      _categoryOverview = false;
      _selectedCategory = category;
      _filterOnlyOffers = false;
      _filterOnlyCombos = false;
    });
  }

  void _showOffers() {
    setState(() {
      _categoryOverview = false;
      _filterOnlyOffers = !_filterOnlyOffers;
      _filterOnlyCombos = false;
      _selectedCategory = 'Todos';
    });
  }

  void _showCombos() {
    setState(() {
      _categoryOverview = false;
      _filterOnlyCombos = !_filterOnlyCombos;
      _filterOnlyOffers = false;
      _selectedCategory = 'Todos';
    });
  }

  Future<void> _selectDeliveryLocation() async {
    final address = await Navigator.push<DeliveryAddress>(
      context,
      MaterialPageRoute(
        builder: (_) =>
            AddressDestinationScreen(onboarding: false, workspace: _workspace),
      ),
    );
    if (!mounted || address == null) return;
    setState(() => _deliveryAddress = address);
    if (_canQuoteAddress(address)) {
      _deliveryQuote?.refresh(address);
    } else {
      _deliveryQuote?.clear();
    }
  }

  bool _canQuoteAddress(DeliveryAddress? address) {
    if (address == null) return false;
    final normalized = normalizeBorderDestination(address);
    return normalized.confirmed &&
        normalized.hasCoordinates &&
        ['BR', 'PY'].contains(normalized.countryCode);
  }

  void _abrirMenuApple() {
    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => _commerceRoute(
          CustomerProfileScreen(
            address: _deliveryAddress,
            selectAddress: _selectDeliveryLocation,
            favoriteIds: Set<String>.from(_favorites),
            catalogProducts: _latestProducts.values.toList(),
            onAddToCart: _addToCart,
            onToggleFavorite: _toggleFavorite,
          ),
        ),
      ),
    );
  }

  bool _isRestrictedCategory(String category) {
    final normalized = category.trim().toLowerCase();
    return normalized.contains('tabacaria') ||
        normalized.contains('head shop') ||
        normalized.contains('headshop');
  }

  String _categoryImageAsset(String category, String fallbackUrl) {
    final normalized = category.trim().toLowerCase();
    if (normalized.contains('cervej')) {
      return 'assets/images/categories/cat_cervejas.jpg';
    }
    if (normalized.contains('destilad')) {
      return 'assets/images/categories/cat_destilados.jpg';
    }
    if (normalized.contains('vinh')) {
      return 'assets/images/categories/cat_vinhos.jpg';
    }
    if (normalized.contains('kaipi')) {
      return 'assets/images/categories/cat_kaipi_fruit.jpg';
    }
    if (normalized.contains('refrigerant') || normalized.contains('suco')) {
      return 'assets/images/categories/cat_refrigerantes.jpg';
    }
    if (normalized.contains('conven') || normalized.contains('promo')) {
      return 'assets/images/categories/cat_conveniencia.jpg';
    }
    if (normalized.contains('água') ||
        normalized.contains('agua') ||
        normalized.contains('gelo')) {
      return 'assets/images/categories/cat_agua_gelo.jpg';
    }
    if (normalized.contains('energ')) {
      return 'assets/images/categories/cat_energeticos.jpg';
    }
    if (normalized.contains('snack') || normalized.contains('doce')) {
      return 'assets/images/categories/cat_snacks.jpg';
    }
    return fallbackUrl;
  }

  IconData _categoryIcon(String category) {
    switch (category) {
      case 'Todos':
        return Icons.grid_view_rounded;
      case 'Cervejas':
        return Icons.sports_bar_outlined;
      case 'Destilados':
        return Icons.liquor_outlined;
      case 'Kaipi Fruit':
        return Icons.local_bar_outlined;
      case 'Energéticos':
        return Icons.bolt_rounded;
      case 'Vinhos':
        return Icons.wine_bar_outlined;
      case 'Refrigerantes & Sucos':
        return Icons.local_drink_outlined;
      case 'Snacks & Doces':
        return Icons.cookie_outlined;
      case 'Gelo & Conveniência':
        return Icons.ac_unit_rounded;
      default:
        return Icons.category_outlined;
    }
  }

  void _openSearch() {
    setState(() => _searchVisible = true);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _searchFocus.requestFocus();
      final anchor = _searchAnchor.currentContext;
      if (anchor != null) {
        Scrollable.ensureVisible(
          anchor,
          duration: const Duration(milliseconds: 220),
          alignment: .1,
        );
      }
    });
  }

  Future<void> _showAllProducts() async {
    while (mounted && _homeScrollCtrl.hasClients) {
      final object = _catalogAnchor.currentContext?.findRenderObject();
      if (object is RenderBox && object.hasSize) {
        await Scrollable.ensureVisible(
          _catalogAnchor.currentContext!,
          duration: const Duration(milliseconds: 220),
          alignment: 0,
        );
        return;
      }
      final position = _homeScrollCtrl.position;
      final next = (position.pixels + position.viewportDimension * .7).clamp(
        position.minScrollExtent,
        position.maxScrollExtent,
      );
      if (next <= position.pixels) return;
      await _homeScrollCtrl.animateTo(
        next,
        duration: const Duration(milliseconds: 180),
        curve: Curves.easeOut,
      );
    }
  }

  Widget _buildHeader() => CommerceHeader(
        address: _deliveryAddress?.readableAddress,
        onAddress: _selectDeliveryLocation,
        onSearch: _openSearch,
        onCart: _openCart,
        cartCount: _totalItemsCount,
      );

  String _canonicalCategoryName(String raw) {
    final trimmed = raw.trim();
    final key = trimmed.toLowerCase();
    for (final known in _categories) {
      if (known.toLowerCase() == key) return known;
    }
    return trimmed;
  }

  Widget _buildCategoryOverview(List<Product> catalog) {
    final products = visibleCatalogProducts(catalog)
        .where((p) => !restrictedCatalogProduct(p))
        .toList();
    final seenKeys = <String>{};
    final categories = <String>[];
    for (final p in products) {
      final canonical = _canonicalCategoryName(p.category);
      final key = canonical.toLowerCase();
      if (key.isEmpty || _isRestrictedCategory(canonical) || !seenKeys.add(key)) {
        continue;
      }
      if (_searchQuery.isEmpty ||
          key.contains(_searchQuery) ||
          products.any(
            (item) =>
                item.category.trim().toLowerCase() == key &&
                item.name.toLowerCase().contains(_searchQuery),
          )) {
        categories.add(canonical);
      }
    }
    if (categories.isEmpty) {
      return const Padding(
        padding: EdgeInsets.all(24),
        child: LocalizedText('Nenhuma categoria disponível.'),
      );
    }
    return LayoutBuilder(
      builder: (context, constraints) => GridView.builder(
        shrinkWrap: true,
        physics: const NeverScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
        gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
          crossAxisCount: constraints.maxWidth < 360 ||
                  MediaQuery.textScalerOf(context).scale(1) > 1.3
              ? 1
              : constraints.maxWidth > 850
                  ? 3
                  : 2,
          mainAxisExtent: _categoryGridHeight(
            context,
            constraints.maxWidth,
            categories,
            products,
          ),
          crossAxisSpacing: 10,
          mainAxisSpacing: 10,
        ),
        itemCount: categories.length,
        itemBuilder: (context, index) {
          final category = categories[index];
          final key = category.trim().toLowerCase();
          final matching = products
              .where((p) => p.category.trim().toLowerCase() == key)
              .toList();
          return CategoryBannerTile(
            key: ValueKey('category-$category'),
            title: category,
            count: matching.length,
            icon: _categoryIcon(category),
            imageUrl: _categoryImageAsset(
              category,
              matching.isNotEmpty ? matching.first.imageUrl : '',
            ),
            onTap: () => _selectCategory(category),
          );
        },
      ),
    );
  }

  double _categoryGridHeight(
    BuildContext context,
    double width,
    List<String> categories,
    List<Product> products,
  ) {
    final scale = MediaQuery.textScalerOf(context).scale(1);
    return 126 + 34 * (scale - 1).clamp(0.0, 1.5);
  }

  Widget _sectionTitle(
    String title,
    IconData icon, {
    String? subtitle,
    String? action,
    VoidCallback? onAction,
    Key? key,
  }) =>
      Padding(
        key: key,
        padding: const EdgeInsets.fromLTRB(16, 12, 10, 8),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            Icon(icon, color: AppTheme.goldDeep, size: 21),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  LocalizedText(
                    title,
                    style: const TextStyle(
                      color: AppTheme.textDark,
                      fontSize: 18.5,
                      height: 1.15,
                      letterSpacing: -0.25,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  if (subtitle != null) ...[
                    const SizedBox(height: 2),
                    LocalizedText(
                      subtitle,
                      style: const TextStyle(
                        color: AppColors.textSecondary,
                        fontSize: 12,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ],
                ],
              ),
            ),
            if (action != null)
              TextButton(
                onPressed: onAction,
                style: TextButton.styleFrom(
                  foregroundColor: AppColors.darkGold,
                  minimumSize: const Size(44, 38),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    LocalizedText(
                      action,
                      style: const TextStyle(
                        color: AppColors.darkGold,
                        fontSize: 12.5,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(width: 1),
                    const Icon(
                      Icons.chevron_right_rounded,
                      size: 17,
                      color: AppColors.darkGold,
                    ),
                  ],
                ),
              ),
          ],
        ),
      );

  Widget _buildOfferCard(Product product, {bool isHighlight = false}) {
    final scale = MediaQuery.textScalerOf(context).scale(1);
    final badgeLabel = isHighlight ? 'DESTAQUE' : 'OFERTA DO DIA';
    return Semantics(
      button: true,
      label: 'Ver oferta de ${product.name}',
      child: Container(
        decoration: BoxDecoration(
          gradient: CustomerVisual.obsidian,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(
            color: AppColors.borderGoldMetallic,
            width: 1.2,
          ),
          boxShadow: const [
            BoxShadow(
              color: Color(0x2811100E),
              blurRadius: 14,
              offset: Offset(0, 5),
            ),
          ],
        ),
        clipBehavior: Clip.antiAlias,
        child: Material(
          color: Colors.transparent,
          child: InkWell(
            onTap: () => _showProduct(product),
            child: LayoutBuilder(
              builder: (context, constraints) {
                final showBottle = constraints.maxWidth >= 148 && scale <= 1.5;
                final bottleWidth = (constraints.maxWidth * 0.37).clamp(
                  52.0,
                  76.0,
                );
                return Stack(
                  fit: StackFit.expand,
                  children: [
                    // Warm amber-golden glow behind the product bottle on the right
                    Positioned(
                      right: -18,
                      top: 8,
                      bottom: 4,
                      width: bottleWidth + 56,
                      child: const IgnorePointer(
                        child: DecoratedBox(
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            gradient: RadialGradient(
                              colors: [
                                Color(0x55D49B27),
                                Color(0x20B88B28),
                                Colors.transparent,
                              ],
                              stops: [0.0, 0.55, 1.0],
                            ),
                          ),
                        ),
                      ),
                    ),
                    if (showBottle)
                      Positioned(
                        top: 12,
                        bottom: 10,
                        right: 4,
                        width: bottleWidth,
                        child: ExcludeSemantics(
                          child: ProductImage(
                            url: product.imageUrl,
                            darkPlaceholder: true,
                            fit: BoxFit.contain,
                          ),
                        ),
                      ),
                    Padding(
                      padding: EdgeInsets.fromLTRB(
                        12,
                        12,
                        showBottle ? bottleWidth + 2 : 12,
                        11,
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          LocalizedText(
                            badgeLabel,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              color: AppTheme.goldChampagne,
                              fontSize: 10,
                              letterSpacing: 1.0,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                          const SizedBox(height: 6),
                          Expanded(
                            child: Text(
                              product.name,
                              maxLines: scale > 1.3 ? 2 : 3,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                color: Colors.white,
                                fontSize: 13.5,
                                height: 1.16,
                                letterSpacing: -0.1,
                                fontWeight: FontWeight.w800,
                              ),
                            ),
                          ),
                          const SizedBox(height: 4),
                          FittedBox(
                            fit: BoxFit.scaleDown,
                            alignment: Alignment.centerLeft,
                            child: LocalizedText(
                              _formatMoney(product.price),
                              maxLines: 1,
                              style: const TextStyle(
                                color: AppTheme.goldBright,
                                fontSize: 18.5,
                                letterSpacing: -0.3,
                                fontWeight: FontWeight.w800,
                              ),
                            ),
                          ),
                          const SizedBox(height: 8),
                          Container(
                            constraints: const BoxConstraints(minHeight: 30),
                            padding: const EdgeInsets.fromLTRB(11, 5, 7, 5),
                            decoration: BoxDecoration(
                              gradient: CustomerVisual.gold,
                              borderRadius: BorderRadius.circular(999),
                              border: Border.all(
                                color: AppTheme.goldBright,
                                width: 0.8,
                              ),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Flexible(
                                  child: LocalizedText(
                                    commerciallyAvailable(product)
                                        ? 'Aproveitar'
                                        : 'Indisponível',
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(
                                      color: AppTheme.obsidianDark,
                                      fontWeight: FontWeight.w800,
                                      fontSize: 11.5,
                                    ),
                                  ),
                                ),
                                const SizedBox(width: 1),
                                const Icon(
                                  Icons.chevron_right_rounded,
                                  color: AppTheme.obsidianDark,
                                  size: 16,
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }

  Widget _productGrid(List<Product> products) => SliverPadding(
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
        sliver: SliverLayoutBuilder(
          builder: (context, constraints) => SliverGrid(
            gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
              crossAxisCount: constraints.crossAxisExtent > 1100
                  ? 5
                  : constraints.crossAxisExtent > 850
                      ? 4
                      : constraints.crossAxisExtent > 600
                          ? 3
                          : 2,
              crossAxisSpacing: 12,
              mainAxisSpacing: 12,
              mainAxisExtent:
                  256 + 185 * (MediaQuery.textScalerOf(context).scale(1) - 1),
            ),
            delegate: SliverChildBuilderDelegate(
              (context, index) => _buildProductCard(products[index]),
              childCount: products.length,
            ),
          ),
        ),
      );

  List<Widget> _buildCatalogContent(List<Product> source) {
    if (_categoryOverview) {
      return [SliverToBoxAdapter(child: _buildCategoryOverview(source))];
    }
    final products = visibleCatalogProducts(
      source,
      query: _searchQuery,
      category: _selectedCategory,
      onlyOffers: _filterOnlyOffers,
      onlyCombos: _filterOnlyCombos,
    );
    if (products.isEmpty) {
      return [
        const SliverToBoxAdapter(
          child: Padding(
            padding: EdgeInsets.fromLTRB(24, 35, 24, 80),
            child: Column(
              children: [
                Icon(
                  Icons.search_off_rounded,
                  size: 45,
                  color: AppColors.textSecondary,
                ),
                SizedBox(height: 10),
                LocalizedText(
                  'Nenhum produto encontrado.',
                  textAlign: TextAlign.center,
                ),
              ],
            ),
          ),
        ),
      ];
    }
    final landing = _selectedCategory == 'Todos' &&
        !_filterOnlyOffers &&
        !_filterOnlyCombos &&
        _searchQuery.isEmpty;
    if (!landing) {
      final title = _filterOnlyOffers
          ? 'Ofertas do Dia'
          : _filterOnlyCombos
              ? 'Combos Festa'
              : _selectedCategory != 'Todos'
                  ? _selectedCategory
                  : 'Resultados da busca';
      return [
        SliverToBoxAdapter(
          child: _sectionTitle(
            title,
            Icons.storefront_outlined,
            action: 'Ver todos',
            onAction: () => setState(() {
              _selectedCategory = 'Todos';
              _filterOnlyOffers = false;
              _filterOnlyCombos = false;
              _searchQuery = '';
              _searchCtrl.clear();
            }),
          ),
        ),
        _productGrid(products),
      ];
    }
    final rawOffers = visibleCatalogProducts(source, onlyOffers: true);
    final promoEntries = <({Product product, bool isHighlight})>[
      for (final p in rawOffers) (product: p, isHighlight: false),
    ];
    if (promoEntries.length == 1) {
      final firstId = promoEntries.first.product.id;
      final candidates = products
          .where((p) => p.id != firstId && commerciallyAvailable(p))
          .toList()
        ..sort((a, b) => b.salesCount.compareTo(a.salesCount));
      if (candidates.isNotEmpty) {
        promoEntries.add((product: candidates.first, isHighlight: true));
      }
    }
    final popular = products.where((p) => p.salesCount > 0).take(8).toList();
    final favProducts =
        products.where((p) => _favorites.contains(p.id)).toList();
    return [
      if (promoEntries.isNotEmpty) ...[
        SliverToBoxAdapter(
          child: _sectionTitle(
            'Promoções do dia',
            Icons.local_fire_department_outlined,
            action: 'Ver todas',
            onAction: _showOffers,
          ),
        ),
        SliverToBoxAdapter(
          child: LayoutBuilder(
            builder: (context, constraints) {
              final scale = MediaQuery.textScalerOf(context).scale(1);
              final availWidth = constraints.maxWidth;
              final twoUp = availWidth >= 340 && scale <= 1.35;
              final cardWidth = twoUp
                  ? ((availWidth - 32 - 12) / 2).clamp(150.0, 290.0)
                  : (availWidth - 48).clamp(170.0, 310.0);
              final height = 198 + 165 * (scale - 1).clamp(0.0, 1.4);
              return SizedBox(
                height: height,
                child: ListView.separated(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  itemCount: promoEntries.length,
                  separatorBuilder: (context, index) =>
                      const SizedBox(width: 12),
                  itemBuilder: (context, i) => SizedBox(
                    width: cardWidth,
                    child: _buildOfferCard(
                      promoEntries[i].product,
                      isHighlight: promoEntries[i].isHighlight,
                    ),
                  ),
                ),
              );
            },
          ),
        ),
      ],
      if (favProducts.isNotEmpty) ...[
        SliverToBoxAdapter(
          child: _sectionTitle(
            'Seus favoritos',
            Icons.favorite_border_rounded,
            action: 'Ver todos',
            onAction: _abrirMenuApple,
          ),
        ),
        SliverToBoxAdapter(
          child: LayoutBuilder(
            builder: (context, constraints) {
              final scale = MediaQuery.textScalerOf(context).scale(1);
              final cardWidth = scale > 1.35
                  ? ((constraints.maxWidth - 44) / 2.2).clamp(124.0, 176.0)
                  : ((constraints.maxWidth - 32 - 20) / 3.22).clamp(
                      100.0,
                      144.0,
                    );
              return SizedBox(
                height: 184 + 170 * (scale - 1),
                child: ListView.separated(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  itemCount: favProducts.length,
                  separatorBuilder: (context, index) =>
                      const SizedBox(width: 10),
                  itemBuilder: (context, i) => SizedBox(
                    width: cardWidth,
                    child: _buildProductCard(favProducts[i], compact: true),
                  ),
                ),
              );
            },
          ),
        ),
      ],
      if (popular.isNotEmpty) ...[
        SliverToBoxAdapter(
          child: _sectionTitle(
            'Mais pedidos',
            Icons.workspace_premium_outlined,
            action: 'Ver todos',
            onAction: _showAllProducts,
          ),
        ),
        SliverToBoxAdapter(
          child: LayoutBuilder(
            builder: (context, constraints) {
              final scale = MediaQuery.textScalerOf(context).scale(1);
              final cardWidth = scale > 1.35
                  ? ((constraints.maxWidth - 44) / 2.2).clamp(124.0, 176.0)
                  : ((constraints.maxWidth - 32 - 20) / 3.22).clamp(
                      100.0,
                      144.0,
                    );
              return SizedBox(
                height: 184 + 170 * (scale - 1),
                child: ListView.separated(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  itemCount: popular.length,
                  separatorBuilder: (context, index) =>
                      const SizedBox(width: 10),
                  itemBuilder: (context, i) => SizedBox(
                    width: cardWidth,
                    child: _buildProductCard(popular[i], compact: true),
                  ),
                ),
              );
            },
          ),
        ),
      ],
      SliverToBoxAdapter(
        child: _sectionTitle(
          'Todos os produtos',
          Icons.shopping_bag_outlined,
          subtitle: 'Encontre o que precisa',
          key: _catalogAnchor,
        ),
      ),
      _productGrid(products),
    ];
  }

  Widget _buildSearch() {
    return Container(
      constraints: const BoxConstraints(minHeight: 54),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: AppColors.borderLight),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.04),
            blurRadius: 12,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      key: _searchAnchor,
      child: TextField(
        focusNode: _searchFocus,
        controller: _searchCtrl,
        onChanged: (value) {
          setState(() {
            _searchQuery = value.trim().toLowerCase();
          });
        },
        decoration: localizedDecoration(
          context,
          InputDecoration(
            enabledBorder: InputBorder.none,
            focusedBorder: InputBorder.none,
            hintText: _categoryOverview
                ? 'Buscar categorias...'
                : 'Buscar bebidas e conveniência',
            hintStyle: const TextStyle(color: AppColors.textSecondary, fontSize: 12),
            prefixIcon: const Icon(
              Icons.search_rounded,
              color: Colors.black,
              size: 25,
            ),
            suffixIcon: const Icon(Icons.tune_rounded, color: Colors.black, size: 21),
            border: InputBorder.none,
            contentPadding: const EdgeInsets.symmetric(vertical: 17),
          ),
        ),
      ),
    );
  }

  Widget _buildCategories() {
    if (_categoryOverview) {
      return const SizedBox.shrink();
    }
    final scale = MediaQuery.textScalerOf(context).scale(1);
    final eligible = visibleCatalogProducts(_latestProducts.values.toList())
        .where((p) => !restrictedCatalogProduct(p))
        .toList();
    final seenKeys = <String>{'todos'};
    final uniqueCategories = <String>[];
    for (final c in _categories) {
      final key = c.trim().toLowerCase();
      if (c != 'Todos' &&
          !_isRestrictedCategory(c) &&
          eligible.any((p) => p.category.trim().toLowerCase() == key) &&
          seenKeys.add(key)) {
        uniqueCategories.add(c);
      }
    }
    for (final p in eligible) {
      final canonical = _canonicalCategoryName(p.category);
      final key = canonical.toLowerCase();
      if (key.isNotEmpty &&
          !_isRestrictedCategory(canonical) &&
          seenKeys.add(key)) {
        uniqueCategories.add(canonical);
      }
    }
    final shortcuts = [
      'Todos',
      ...uniqueCategories,
      if (eligible.any((p) => p.isOffer)) 'Ofertas do Dia',
      if (eligible.any((p) => p.isCombo)) 'Combos Festa',
    ];
    final cardHeight = 76 + 26 * (scale - 1).clamp(0.0, 1.5);
    return SizedBox(
      height: cardHeight + 14,
      child: ListView.separated(
        controller: _categoryScrollCtrl,
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 7),
        itemCount: shortcuts.length,
        separatorBuilder: (_, __) => const SizedBox(width: 10),
        itemBuilder: (context, index) {
          final category = shortcuts[index];
          final offer = category == 'Ofertas do Dia';
          final combo = category == 'Combos Festa';
          final selected = offer
              ? _filterOnlyOffers
              : combo
                  ? _filterOnlyCombos
                  : !_filterOnlyOffers &&
                      !_filterOnlyCombos &&
                      category == _selectedCategory;
          final iconData = category == 'Todos'
              ? Icons.grid_view_rounded
              : offer
                  ? Icons.local_offer_outlined
                  : combo
                      ? Icons.inventory_2_outlined
                      : _categoryIcon(category);
          final chipWidth = category.length > 13 ? 102.0 : 84.0;
          return Semantics(
            button: true,
            selected: selected,
            child: InkWell(
              onTap: () {
                if (offer) {
                  _showOffers();
                } else if (combo) {
                  _showCombos();
                } else {
                  _selectCategory(category);
                }
              },
              borderRadius: BorderRadius.circular(16),
              child: Container(
                width: chipWidth,
                height: cardHeight,
                padding:
                    const EdgeInsets.symmetric(horizontal: 7, vertical: 7),
                decoration: BoxDecoration(
                  gradient: selected ? CustomerVisual.obsidian : null,
                  color: selected ? null : AppColors.surfaceWhite,
                  borderRadius: BorderRadius.circular(16),
                  border: Border.all(
                    color: selected
                        ? AppColors.borderGoldMetallic
                        : AppColors.borderLight,
                    width: selected ? 1.2 : 1.0,
                  ),
                  boxShadow: [
                    BoxShadow(
                      color: selected
                          ? const Color(0x26171512)
                          : AppColors.cardShadow,
                      blurRadius: selected ? 11 : 10,
                      offset: const Offset(0, 3),
                    ),
                  ],
                ),
                child: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: [
                    Icon(
                      iconData,
                      size: 21,
                      color: selected
                          ? AppTheme.goldChampagne
                          : const Color(0xFF4A4235),
                    ),
                    const SizedBox(height: 5),
                    LocalizedText(
                      category,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 10.5,
                        height: 1.12,
                        letterSpacing: -0.1,
                        fontWeight:
                            selected ? FontWeight.w700 : FontWeight.w600,
                        color: selected
                            ? AppTheme.goldChampagne
                            : AppTheme.textDark,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          );
        },
      ),
    );
  }

  Widget _buildProductCard(Product product, {bool compact = false}) =>
      CommerceProductCard(
        product: product,
        compact: compact,
        quantity: _cart[product.id]?.quantity ?? 0,
        isFavorite: _favorites.contains(product.id),
        onToggleFavorite: () => _toggleFavorite(product),
        onOpen: () => _showProduct(product),
        onAdd:
            commerciallyAvailable(product) ? () => _addToCart(product) : null,
        onRemove: () => _removeFromCart(product.id),
      );

  Widget _commerceRoute(Widget child) => CommerceRouteNavigation(
        address: _deliveryAddress?.readableAddress,
        cartCount: _totalItemsCount,
        onSearch: () {
          Navigator.of(context).popUntil((route) => route.isFirst);
          _openSearch();
        },
        onCart: () {
          Navigator.of(context).popUntil((route) => route.isFirst);
          _openCart();
        },
        onAddress: () {
          Navigator.of(context).popUntil((route) => route.isFirst);
          _selectDeliveryLocation();
        },
        onSelected: (index) {
          Navigator.of(context).popUntil((route) => route.isFirst);
          if (index == 0) _selectCategory('Todos');
          if (index == 1) {
            setState(() {
              _categoryOverview = true;
              _searchVisible = false;
            });
          }
          if (index == 2) {
            Navigator.push(
              context,
              MaterialPageRoute(builder: (_) => const CustomerHistoryScreen()),
            );
          }
          if (index == 3) _abrirMenuApple();
          if (index < 2 && _homeScrollCtrl.hasClients) {
            _homeScrollCtrl.jumpTo(0);
          }
        },
        child: child,
      );

  Widget _buildActiveOrderBanner() {
    final stream = _activeOrdersStream;
    if (stream == null) return const SizedBox.shrink();
    return StreamBuilder<List<Map<String, dynamic>>>(
      stream: stream,
      builder: (context, snapshot) {
        final active = snapshot.data ?? const [];
        if (active.isEmpty) return const SizedBox.shrink();
        final order = active.first;
        final docId = order['_documentId']?.toString();
        final friendlyId =
            order['id']?.toString().trim().isNotEmpty == true
                ? order['id'].toString().trim()
                : (docId ?? '');
        final status =
            order['status']?.toString().trim().isNotEmpty == true
                ? order['status'].toString().trim()
                : 'Em andamento';
        return Padding(
          padding: const EdgeInsets.fromLTRB(14, 8, 14, 2),
          child: Material(
            color: Colors.transparent,
            child: InkWell(
              borderRadius: BorderRadius.circular(18),
              onTap: () => _openTrackingFromOrderId(
                friendlyId,
                documentId: docId,
              ),
              child: Ink(
                padding:
                    const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                decoration: BoxDecoration(
                  gradient: const LinearGradient(
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                    colors: [Color(0xFF19150E), Color(0xFF0E0E0E)],
                  ),
                  borderRadius: BorderRadius.circular(18),
                  border: Border.all(
                    color: AppTheme.primaryYellow.withValues(alpha: 0.7),
                  ),
                  boxShadow: [
                    BoxShadow(
                      color: AppTheme.primaryYellow.withValues(alpha: 0.16),
                      blurRadius: 14,
                      offset: const Offset(0, 6),
                    ),
                  ],
                ),
                child: Row(
                  children: [
                    Container(
                      width: 38,
                      height: 38,
                      decoration: BoxDecoration(
                        gradient: const LinearGradient(
                          colors: [
                            Color(0xFFFFE047),
                            Color(0xFFF5A623),
                          ],
                        ),
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: const Icon(
                        Icons.delivery_dining_rounded,
                        color: Color(0xFF111111),
                        size: 20,
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            active.length > 1
                                ? '${active.length} pedidos em andamento • $friendlyId'
                                : 'Pedido $friendlyId',
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              color: AppTheme.primaryYellow,
                              fontWeight: FontWeight.w800,
                              fontSize: 12.5,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            'Status: $status • Toque para acompanhar',
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              color: Colors.white,
                              fontWeight: FontWeight.w600,
                              fontSize: 12,
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 8),
                    Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 10, vertical: 6),
                      decoration: BoxDecoration(
                        color: AppTheme.primaryYellow,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: const LocalizedText(
                        'Acompanhar',
                        style: TextStyle(
                          color: Color(0xFF111111),
                          fontWeight: FontWeight.w800,
                          fontSize: 11.5,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    );
  }

  Widget _buildBottomNavigation() => CommerceBottomBar(
        selectedIndex: _categoryOverview ? 1 : 0,
        onSelected: (index) {
          switch (index) {
            case 0:
              _selectCategory('Todos');
              _homeScrollCtrl.jumpTo(0);
            case 1:
              setState(() {
                _categoryOverview = true;
                _searchVisible = false;
                _searchQuery = '';
                _searchCtrl.clear();
              });
              _homeScrollCtrl.jumpTo(0);
            case 2:
              Navigator.push(
                context,
                MaterialPageRoute(
                    builder: (_) => const CustomerHistoryScreen()),
              );
            case 3:
              _abrirMenuApple();
          }
        },
      );

  List<Widget> _catalogSlivers(AsyncSnapshot<List<Product>> snapshot) {
    if (snapshot.hasError) {
      return [
        SliverToBoxAdapter(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              children: [
                const LocalizedText('Não foi possível carregar os produtos.'),
                TextButton(
                  onPressed: () => setState(() {
                    _productsStream = widget.products ??
                        FirebaseFirestore.instance
                            .collection('products')
                            .snapshots()
                            .map(
                              (s) => s.docs.map(Product.fromFirestore).toList(),
                            );
                  }),
                  child: const LocalizedText('Tentar novamente'),
                ),
              ],
            ),
          ),
        ),
      ];
    }
    if (!snapshot.hasData) {
      return [
        const SliverToBoxAdapter(
          child: Padding(
            padding: EdgeInsets.all(40),
            child: Center(
              child: CircularProgressIndicator(color: AppTheme.primaryYellow),
            ),
          ),
        ),
      ];
    }

    return _buildCatalogContent(
      snapshot.data!.where((p) => !restrictedCatalogProduct(p)).toList(),
    );
  }

  double _catalogBottomClearance(BuildContext context) {
    final bottomInset = MediaQuery.paddingOf(context).bottom;
    if (_cart.isEmpty) return 28 + bottomInset;
    final textScale =
        MediaQuery.textScalerOf(context).scale(1).clamp(1.0, 2.0);
    return 116 + (textScale - 1.0) * 40 + bottomInset;
  }

  @override
  Widget build(BuildContext context) {
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: AppTheme.lightStatusBarOverlay,
      child: Scaffold(
        backgroundColor: AppTheme.lightBg,
      body: SafeArea(
        bottom: false,
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 1200),
            child: StreamBuilder<List<Product>>(
              key: const ValueKey('catalog-stream'),
              stream: _productsStream,
              builder: (context, snapshot) {
                if (snapshot.hasData) {
                  _latestProducts = {for (final p in snapshot.data!) p.id: p};
                }
                return CustomScrollView(
                  controller: _homeScrollCtrl,
                  physics: const BouncingScrollPhysics(),
                  slivers: [
                    if (_cartNotice != null)
                      SliverToBoxAdapter(
                        child: Padding(
                          padding: const EdgeInsets.all(16),
                          child: LocalizedText(
                            _cartNotice!,
                            style: const TextStyle(color: AppColors.error),
                          ),
                        ),
                      ),
                    if (_persistenceError != null)
                      SliverToBoxAdapter(
                        child: MaterialBanner(
                          content: LocalizedText(_persistenceError!),
                          actions: [
                            TextButton(
                              onPressed:
                                  _workspaceReady ? _persistCart : _restoreCart,
                              child: const LocalizedText('Tentar novamente'),
                            ),
                          ],
                        ),
                      ),
                    SliverToBoxAdapter(child: _buildHeader()),
                    if (_activeOrdersStream != null)
                      SliverToBoxAdapter(child: _buildActiveOrderBanner()),
                    if (!_categoryOverview)
                      const SliverToBoxAdapter(child: ConvenienceCampaign()),
                    if (_categoryOverview)
                      const SliverToBoxAdapter(
                        child: Padding(
                          padding: EdgeInsets.fromLTRB(14, 2, 14, 4),
                          child: CustomerSectionTitle(
                            title: 'Categorias',
                            subtitle: 'Encontre o que precisa.',
                            icon: Icons.grid_view_rounded,
                            compact: true,
                          ),
                        ),
                      ),
                    if (_searchVisible)
                      SliverToBoxAdapter(
                        child: Padding(
                          padding: const EdgeInsets.fromLTRB(14, 3, 14, 4),
                          child: _buildSearch(),
                        ),
                      ),
                    SliverToBoxAdapter(child: _buildCategories()),
                    ..._catalogSlivers(snapshot),
                    SliverToBoxAdapter(
                      child: SizedBox(height: _catalogBottomClearance(context)),
                    ),
                  ],
                );
              },
            ),
          ),
        ),
      ),
      bottomNavigationBar: _buildBottomNavigation(),
      floatingActionButton: _cart.isNotEmpty
          ? Hero(
              tag: 'chamae_cart_button',
              child: Semantics(
                button: true,
                label: localizedLabel(context, 'Carrinho'),
                child: Tooltip(
                  message: localizedLabel(context, 'Carrinho'),
                  child: Container(
                    decoration: BoxDecoration(
                      gradient: CustomerVisual.obsidian,
                      borderRadius: BorderRadius.circular(22),
                      border: Border.all(
                        color: AppColors.borderGoldMetallic,
                        width: 1.2,
                      ),
                      boxShadow: const [
                        BoxShadow(
                          color: Color(0x3D11100E),
                          blurRadius: 18,
                          offset: Offset(0, 8),
                        ),
                        BoxShadow(
                          color: Color(0x1EC89F3D),
                          blurRadius: 10,
                          offset: Offset(0, 2),
                        ),
                      ],
                    ),
                    clipBehavior: Clip.antiAlias,
                    child: Material(
                      color: Colors.transparent,
                      child: InkWell(
                        onTap: _openCart,
                        borderRadius: BorderRadius.circular(22),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 18,
                            vertical: 13,
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const Icon(
                                Icons.shopping_bag_rounded,
                                color: AppTheme.primaryYellow,
                                size: 20,
                              ),
                              const SizedBox(width: 9),
                              LocalizedText(
                                '$_totalItemsCount • ${_formatMoney(_subtotalPrice)}',
                                style: const TextStyle(
                                  color: AppTheme.goldBright,
                                  fontWeight: FontWeight.w800,
                                  letterSpacing: 0.1,
                                  fontSize: 13.5,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            )
          : null,
      ),
    );
  }
}
