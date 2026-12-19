import 'package:flutter/foundation.dart' show kDebugMode;
import '../widgets/commerce_components.dart';
import '../data/binational_identity.dart';
import 'customer_identification_screen.dart';
import '../l10n/customer_localizations.dart';
import '../core/operational_order_id.dart';
import '../widgets/customer_order_history_card.dart';
import '../widgets/customer_visual.dart';
import '../widgets/customer_feedback.dart';
import '../widgets/delivery_pin_card.dart';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_storage/firebase_storage.dart';
import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import '../core/models.dart';
import '../core/theme.dart';
import 'tracking_screen.dart';
import '../data/customer_auth.dart';
import '../data/customer_account.dart';
import 'customer_account_closure_screen.dart';
import '../data/customer_onboarding.dart';
import 'legal_document_screen.dart';
import 'customer_onboarding_screen.dart';

import '../widgets/product_image.dart';

class CustomerProfileScreen extends StatefulWidget {
  final DeliveryAddress? address;
  final Future<void> Function() selectAddress;
  final CustomerAuth? auth;
  final CustomerOnboardingRepository? onboarding;
  final CustomerAccountRepository? account;
  final Set<String>? favoriteIds;
  final List<Product>? catalogProducts;
  final void Function(Product)? onAddToCart;
  final void Function(Product)? onToggleFavorite;
  const CustomerProfileScreen({
    super.key,
    this.address,
    required this.selectAddress,
    this.auth,
    this.onboarding,
    this.account,
    this.favoriteIds,
    this.catalogProducts,
    this.onAddToCart,
    this.onToggleFavorite,
  });
  @override
  State<CustomerProfileScreen> createState() => _CustomerProfileScreenState();
}

class _CustomerProfileScreenState extends State<CustomerProfileScreen> {
  late final CustomerAuth? _auth =
      widget.auth ?? (Firebase.apps.isNotEmpty ? FirebaseCustomerAuth() : null);
  late final CustomerOnboardingRepository? _repository = widget.onboarding ??
      (Firebase.apps.isNotEmpty ? FirebaseCustomerOnboarding() : null);
  late Future<CustomerOnboardingState>? _state = _repository?.load();
  bool _busy = false;
  bool _uploadingPhoto = false;
  String? _photoUrl;
  String? _error;

  @override
  void initState() {
    super.initState();
    _loadPhotoUrl();
  }

  Future<void> _loadPhotoUrl() async {
    if (Firebase.apps.isEmpty) return;
    final user = FirebaseAuth.instance.currentUser;
    if (user == null) return;
    final authPhoto = user.photoURL;
    if (authPhoto != null && authPhoto.trim().isNotEmpty && mounted) {
      setState(() => _photoUrl = authPhoto.trim());
    }
    try {
      final doc = await FirebaseFirestore.instance
          .collection('users')
          .doc(user.uid)
          .get();
      final remote = doc.data()?['photoUrl'];
      if (remote is String && remote.trim().isNotEmpty && mounted) {
        setState(() => _photoUrl = remote.trim());
      }
    } catch (_) {}
  }

  Future<void> _openPhotoOptions() async {
    if (_busy || _uploadingPhoto) return;
    final hasPhoto = (_photoUrl?.trim() ?? '').isNotEmpty;
    await showModalBottomSheet<void>(
      context: context,
      builder: (sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: const Icon(Icons.camera_alt_outlined),
              title: const Text('Tirar foto'),
              onTap: () {
                Navigator.pop(sheetContext);
                _pickAndUploadPhoto(ImageSource.camera);
              },
            ),
            ListTile(
              leading: const Icon(Icons.photo_library_outlined),
              title: const Text('Escolher da galeria'),
              onTap: () {
                Navigator.pop(sheetContext);
                _pickAndUploadPhoto(ImageSource.gallery);
              },
            ),
            if (hasPhoto)
              ListTile(
                leading: const Icon(Icons.delete_outline, color: Colors.redAccent),
                title: const Text(
                  'Remover foto',
                  style: TextStyle(color: Colors.redAccent),
                ),
                onTap: () {
                  Navigator.pop(sheetContext);
                  _removePhoto();
                },
              ),
          ],
        ),
      ),
    );
  }

  Future<void> _pickAndUploadPhoto(ImageSource source) async {
    if (Firebase.apps.isEmpty) return;
    final user = FirebaseAuth.instance.currentUser;
    if (user == null) return;
    try {
      final picked = await ImagePicker().pickImage(
        source: source,
        maxWidth: 1024,
        maxHeight: 1024,
        imageQuality: 85,
      );
      if (picked == null || !mounted) return;
      final bytes = await picked.readAsBytes();
      const maxBytes = 5 * 1024 * 1024;
      if (bytes.length > maxBytes) {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(
              content: Text('A foto excede o limite de 5 MB. Escolha outra imagem.'),
            ),
          );
        }
        return;
      }
      setState(() {
        _uploadingPhoto = true;
        _error = null;
      });
      final ref = FirebaseStorage.instance.ref('users/${user.uid}/profile.jpg');
      await ref.putData(
        bytes,
        SettableMetadata(
          contentType: 'image/jpeg',
          cacheControl: 'public, max-age=86400',
        ),
      );
      final url = await ref.getDownloadURL();
      await FirebaseFirestore.instance.collection('users').doc(user.uid).set({
        'photoUrl': url,
        'updatedAt': FieldValue.serverTimestamp(),
      }, SetOptions(merge: true));
      await user.updatePhotoURL(url);
      if (mounted) {
        setState(() => _photoUrl = url);
      }
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Não foi possível atualizar a foto de perfil. Tente novamente.'),
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _uploadingPhoto = false);
    }
  }

  Future<void> _removePhoto() async {
    if (Firebase.apps.isEmpty) return;
    final user = FirebaseAuth.instance.currentUser;
    if (user == null) return;
    setState(() {
      _uploadingPhoto = true;
      _error = null;
    });
    try {
      try {
        await FirebaseStorage.instance
            .ref('users/${user.uid}/profile.jpg')
            .delete();
      } on FirebaseException catch (e) {
        if (e.code != 'object-not-found') rethrow;
      }
      await FirebaseFirestore.instance.collection('users').doc(user.uid).set({
        'photoUrl': null,
        'updatedAt': FieldValue.serverTimestamp(),
      }, SetOptions(merge: true));
      await user.updatePhotoURL(null);
      if (mounted) {
        setState(() => _photoUrl = null);
      }
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Não foi possível remover a foto agora. Tente novamente.'),
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _uploadingPhoto = false);
    }
  }
  void _reloadProfile() {
    final state = _repository?.load();
    setState(() {
      _state = state;
    });
  }

  Future<void> _logout() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        scrollable: true,
        title: const LocalizedText('Sair da conta?'),
        content: const LocalizedText(
          'Seus pedidos e seu carrinho continuarão vinculados a esta conta.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const LocalizedText('Voltar'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const LocalizedText('Sair'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await _auth?.signOut();
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = 'Não foi possível sair agora. Tente novamente.',
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _link(CustomerProvider provider) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await _auth?.signIn(provider);
    } catch (e, st) {
      if (kDebugMode) debugPrint('Account link failed (${provider.name}): $e\n$st');
      if (mounted) {
        setState(
          () => _error = e is CustomerAuthFailure
              ? e.message
              : 'Não foi possível vincular essa identidade. Use uma conta que ainda não esteja vinculada a outro perfil.',
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _legal(CustomerPolicy policy, bool privacy) => Navigator.push(
        context,
        MaterialPageRoute(
          builder: (_) => LegalDocumentScreen(
            title: privacy ? 'Política de Privacidade' : 'Termos de Uso',
            version: privacy ? policy.privacyVersion : policy.termsVersion,
            text: privacy ? policy.privacyText : policy.termsText,
            sourceUrl: privacy ? policy.privacyUrl : policy.termsUrl,
            draft: policy.draft,
          ),
        ),
      );

  void _openFavorites(BuildContext context) {
    final ids = Set<String>.from(widget.favoriteIds ?? const <String>{});
    final all = widget.catalogProducts ?? const <Product>[];
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (sheetContext) => StatefulBuilder(
        builder: (sheetContext, setSheetState) {
          final items = all.where((p) => ids.contains(p.id)).toList();
          return SafeArea(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 16, 16, 20),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      const Icon(
                        Icons.favorite_rounded,
                        color: AppColors.darkGold,
                      ),
                      const SizedBox(width: 8),
                      const Expanded(
                        child: LocalizedText(
                          'Meus favoritos',
                          style: TextStyle(
                            fontSize: 18,
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                      ),
                      IconButton(
                        onPressed: () => Navigator.pop(sheetContext),
                        icon: const Icon(Icons.close),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  if (items.isEmpty)
                    const Padding(
                      padding: EdgeInsets.symmetric(vertical: 24),
                      child: LocalizedText(
                        'Você ainda não curtiu nenhum produto. Toque no coração nos produtos da vitrine para salvá-los aqui.',
                        textAlign: TextAlign.center,
                        style: TextStyle(color: AppColors.textSecondary),
                      ),
                    )
                  else
                    ConstrainedBox(
                      constraints: BoxConstraints(
                        maxHeight: MediaQuery.sizeOf(sheetContext).height * 0.6,
                      ),
                      child: ListView.separated(
                        shrinkWrap: true,
                        itemCount: items.length,
                        separatorBuilder: (_, __) => const Divider(height: 1),
                        itemBuilder: (_, index) {
                          final product = items[index];
                          return ListTile(
                            contentPadding:
                                const EdgeInsets.symmetric(vertical: 4),
                            leading: ClipRRect(
                              borderRadius: BorderRadius.circular(10),
                              child: SizedBox(
                                width: 48,
                                height: 48,
                                child: ProductImage(url: product.imageUrl),
                              ),
                            ),
                            title: Text(
                              product.name,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontWeight: FontWeight.w700,
                                fontSize: 13.5,
                              ),
                            ),
                            subtitle: Text(
                              'R\$ ${product.price.toStringAsFixed(2).replaceAll('.', ',')}',
                              style: const TextStyle(
                                fontWeight: FontWeight.w800,
                                color: AppColors.darkGold,
                              ),
                            ),
                            trailing: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                if (widget.onToggleFavorite != null)
                                  IconButton(
                                    tooltip: 'Remover dos favoritos',
                                    icon: const Icon(
                                      Icons.favorite_rounded,
                                      color: Colors.redAccent,
                                    ),
                                    onPressed: () {
                                      widget.onToggleFavorite!(product);
                                      setSheetState(() => ids.remove(product.id));
                                    },
                                  ),
                                if (widget.onAddToCart != null)
                                  IconButton.filled(
                                    tooltip: 'Adicionar ao carrinho',
                                    style: IconButton.styleFrom(
                                      backgroundColor: AppTheme.primaryYellow,
                                      foregroundColor: Colors.black,
                                    ),
                                    icon: const Icon(Icons.add),
                                    onPressed: () {
                                      widget.onAddToCart!(product);
                                      ScaffoldMessenger.of(sheetContext)
                                          .showSnackBar(
                                        SnackBar(
                                          content: Text(
                                            '${product.name} adicionado ao carrinho.',
                                          ),
                                          duration: const Duration(seconds: 2),
                                        ),
                                      );
                                    },
                                  ),
                              ],
                            ),
                          );
                        },
                      ),
                    ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }

  Future<void> _identify(CustomerOnboardingState state) async {
    await Navigator.push<void>(
      context,
      MaterialPageRoute(
        builder: (_) => CustomerIdentificationScreen(
          profile: state.profile,
          repository: FirebaseIdentificationRepository(),
          onComplete: () => Navigator.pop(context),
        ),
      ),
    );
    if (mounted) _reloadProfile();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        bottomNavigationBar: CommerceRouteNavigation.bar(context, 3),
        appBar: CommerceAppBar(
          title: 'Seu perfil',
          address: widget.address?.addressText,
          actions: const [LanguagePicker(compact: true)],
        ),
        body: SafeArea(
          child: FutureBuilder<CustomerOnboardingState>(
            future: _state,
            builder: (context, snapshot) {
              final identity = _auth?.current;
              final policy = snapshot.data?.policy ?? developmentCustomerPolicy;
              final profile = snapshot.data?.profile ?? <String, dynamic>{};
              final fullName = profile['fullName'] is String
                  ? profile['fullName'] as String
                  : UserSession.fullName;
              final actions = <Widget>[
                ProfileActionTile(
                  title: 'Endereço de entrega',
                  subtitle: 'Escolha seu endereço',
                  icon: Icons.location_on_outlined,
                  onTap: () async {
                    await widget.selectAddress();
                    if (context.mounted && Navigator.canPop(context)) {
                      Navigator.pop(context);
                    }
                  },
                ),
                ProfileActionTile(
                  title: context.l10n.identification,
                  icon: Icons.badge_outlined,
                  onTap: snapshot.data != null && _auth is FirebaseCustomerAuth
                      ? () => _identify(snapshot.data!)
                      : null,
                ),
                ProfileActionTile(
                  title: 'Meus favoritos',
                  subtitle: (widget.favoriteIds?.isNotEmpty ?? false)
                      ? '${widget.favoriteIds!.length} item(ns) curtido(s)'
                      : 'Nenhum item curtido',
                  icon: Icons.favorite_outline_rounded,
                  onTap: () => _openFavorites(context),
                ),
                ProfileActionTile(
                  title: 'Termos de Uso',
                  icon: Icons.description_outlined,
                  onTap: () => _legal(policy, false),
                ),
                ProfileActionTile(
                  title: 'Política de Privacidade',
                  icon: Icons.privacy_tip_outlined,
                  onTap: () => _legal(policy, true),
                ),
                ProfileActionTile(
                  title: Localizations.localeOf(context).languageCode == 'es'
                      ? 'Idioma'
                      : 'Idioma',
                  icon: Icons.language,
                  onTap: () => showModalBottomSheet<void>(
                    context: context,
                    builder: (_) => const SafeArea(
                      child: Padding(
                        padding: EdgeInsets.all(24),
                        child: LanguagePicker(),
                      ),
                    ),
                  ),
                ),
              ];
              return SingleChildScrollView(
                padding: CustomerVisual.pagePadding(context),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    CommerceProfileBanner(
                      name: fullName,
                      phone: UserSession.whatsapp,
                      email: identity?.email,
                      photoUrl: _photoUrl,
                      uploading: _uploadingPhoto,
                      onEditPhoto: _busy || _uploadingPhoto
                          ? null
                          : _openPhotoOptions,
                    ),
                    const SizedBox(height: 12),
                    LayoutBuilder(
                      builder: (context, constraints) {
                        final columns = constraints.maxWidth < 420 ||
                                MediaQuery.textScalerOf(context).scale(1) > 1.2
                            ? 1
                            : 2;
                        final width =
                            (constraints.maxWidth - (columns - 1) * 10) /
                                columns;
                        return Wrap(
                          spacing: 10,
                          runSpacing: 10,
                          children: [
                            for (final action in actions)
                              SizedBox(
                                width: width,
                                child: ConstrainedBox(
                                  constraints:
                                      const BoxConstraints(minHeight: 72),
                                  child: action,
                                ),
                              ),
                          ],
                        );
                      },
                    ),
                    if (snapshot.connectionState == ConnectionState.waiting)
                      const CustomerFeedback(
                        title: 'Buscando os dados da sua conta',
                        message: 'Seu perfil já vai aparecer por aqui.',
                        loading: true,
                      ),
                    if (snapshot.hasError)
                      CustomerFeedback(
                        title: 'Não foi possível atualizar seu perfil.',
                        message:
                            'Confira sua conexão e tente novamente. Seus dados não foram apagados.',
                        icon: Icons.cloud_off_outlined,
                        onRetry: _reloadProfile,
                      ),
                    if (snapshot.data != null &&
                        !snapshot.data!.acceptedCurrent &&
                        _repository != null)
                      TextButton(
                        onPressed: () => Navigator.push(
                          context,
                          MaterialPageRoute(
                            builder: (_) => CustomerOnboardingScreen(
                              state: snapshot.data!,
                              repository: _repository!,
                              onComplete: () {
                                Navigator.pop(context);
                                _reloadProfile();
                              },
                            ),
                          ),
                        ),
                        child: const LocalizedText(
                          'Conferir documentos atualizados',
                        ),
                      ),
                    const CustomerSectionTitle(
                      title: 'Minha conta',
                      icon: Icons.person_outline_rounded,
                      compact: true,
                    ),
                    Container(
                      decoration: CustomerVisual.panel(),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 14,
                        vertical: 8,
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          ListTile(
                            contentPadding: EdgeInsets.zero,
                            leading: const Icon(
                              Icons.login,
                              color: AppColors.darkGold,
                            ),
                            title: const LocalizedText(
                              'Método de login',
                              style: TextStyle(fontWeight: FontWeight.w700),
                            ),
                            subtitle: Text(
                              identity?.providers
                                      .map(
                                        (p) => p == 'google.com'
                                            ? 'Google'
                                            : p == 'apple.com'
                                                ? 'Apple'
                                                : 'Conta vinculada',
                                      )
                                      .join(' • ') ??
                                  'Conta Chamaê',
                            ),
                          ),
                          if (profile['birthDate'] is String) ...[
                            const Divider(height: 1),
                            ListTile(
                              contentPadding: EdgeInsets.zero,
                              leading: const Icon(
                                Icons.cake_outlined,
                                color: AppColors.darkGold,
                              ),
                              title: const LocalizedText(
                                'Data de nascimento',
                                style: TextStyle(fontWeight: FontWeight.w700),
                              ),
                              subtitle: Text(
                                'Data declarada: ${(profile['birthDate'] as String)
                                        .split('-')
                                        .reversed
                                        .join('/')}',
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                    const SizedBox(height: 12),
                    const DeliveryPinCard(allowReset: true),
                    const SizedBox(height: 12),
                    if (identity != null) ...[
                      if (!identity.providers.contains('google.com'))
                        Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: OutlinedButton.icon(
                            style: OutlinedButton.styleFrom(
                              backgroundColor: AppColors.surfaceWhite,
                              foregroundColor: AppTheme.textDark,
                              side: const BorderSide(
                                color: AppColors.borderLight,
                              ),
                            ),
                            onPressed: _busy
                                ? null
                                : () => _link(CustomerProvider.google),
                            icon: const Icon(
                              Icons.link_rounded,
                              color: AppColors.darkGold,
                            ),
                            label: const LocalizedText(
                              'Vincular Google à conta',
                              style: TextStyle(fontWeight: FontWeight.w700),
                            ),
                          ),
                        ),
                      if (!identity.providers.contains('apple.com'))
                        Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: OutlinedButton.icon(
                            style: OutlinedButton.styleFrom(
                              backgroundColor: AppColors.surfaceWhite,
                              foregroundColor: AppTheme.textDark,
                              side: const BorderSide(
                                color: AppColors.borderLight,
                              ),
                            ),
                            onPressed: _busy
                                ? null
                                : () => _link(CustomerProvider.apple),
                            icon: const Icon(
                              Icons.link_rounded,
                              color: AppColors.darkGold,
                            ),
                            label: const LocalizedText(
                              'Vincular Apple à conta',
                              style: TextStyle(fontWeight: FontWeight.w700),
                            ),
                          ),
                        ),
                    ],
                    if (_error != null)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 8),
                        child: LocalizedText(
                          _error!,
                          style: const TextStyle(color: AppColors.error),
                        ),
                      ),
                    if (_busy) const LinearProgressIndicator(),
                    ElevatedButton.icon(
                      style: ElevatedButton.styleFrom(
                        backgroundColor: AppTheme.primaryYellow,
                        foregroundColor: AppTheme.obsidianDark,
                      ),
                      onPressed: _busy || _auth == null ? null : _logout,
                      icon: const Icon(Icons.logout),
                      label: const LocalizedText('Sair da conta'),
                    ),
                    if (widget.account != null ||
                        identity != null &&
                            !identity.anonymous &&
                            _auth is FirebaseCustomerAuth) ...[
                      const SizedBox(height: 8),
                      OutlinedButton.icon(
                        style: OutlinedButton.styleFrom(
                          foregroundColor: AppColors.error,
                          side: BorderSide(
                            color: AppColors.error.withValues(alpha: 0.4),
                          ),
                        ),
                        onPressed: _busy
                            ? null
                            : () => Navigator.push(
                                  context,
                                  MaterialPageRoute(
                                    builder: (_) =>
                                        CustomerAccountClosureScreen(
                                      repository: widget.account ??
                                          FirebaseCustomerAccount(
                                            _auth as FirebaseCustomerAuth,
                                          ),
                                    ),
                                  ),
                                ),
                        icon: const Icon(
                          Icons.delete_outline,
                          color: AppColors.error,
                        ),
                        label: const LocalizedText(
                          'Excluir minha conta',
                          style: TextStyle(
                            color: AppColors.error,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ),
                    ],
                    const SizedBox(height: 12),
                    const Padding(
                      padding: EdgeInsets.symmetric(horizontal: 4, vertical: 6),
                      child: LocalizedText(
                        'Seus dados são usados apenas para preparar e entregar seus pedidos.',
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          fontSize: 11,
                          color: AppColors.textSecondary,
                        ),
                      ),
                    ),
                  ],
                ),
              );
            },
          ),
        ),
      );
}

class ProfileActionTile extends StatelessWidget {
  const ProfileActionTile({
    super.key,
    required this.title,
    required this.icon,
    this.onTap,
    this.subtitle,
  });
  final String title;
  final String? subtitle;
  final IconData icon;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) => Material(
        color: Colors.transparent,
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(16),
          child: Ink(
            decoration: CustomerVisual.panel(),
            padding: const EdgeInsets.all(10),
            child: Row(
              children: [
                Container(
                  width: 42,
                  height: 44,
                  decoration: BoxDecoration(
                    gradient: const LinearGradient(
                      begin: Alignment.topCenter,
                      end: Alignment.bottomCenter,
                      colors: [Color(0xFFFFF7D6), Color(0xFFFFE58F)],
                    ),
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(color: AppColors.borderLight),
                  ),
                  child: Icon(icon, color: AppTheme.obsidianDark, size: 22),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      LocalizedText(
                        title,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontWeight: FontWeight.w800,
                          fontSize: 14,
                          height: 1.25,
                        ),
                      ),
                      if (subtitle != null)
                        Padding(
                          padding: const EdgeInsets.only(top: 4),
                          child: LocalizedText(
                            subtitle!,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              color: AppColors.textSecondary,
                              fontSize: 12,
                              height: 1.1,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
                if (onTap != null) const Icon(Icons.chevron_right, size: 17),
              ],
            ),
          ),
        ),
      );
}

class CustomerHistoryScreen extends StatefulWidget {
  const CustomerHistoryScreen({super.key});
  @override
  State<CustomerHistoryScreen> createState() => _CustomerHistoryScreenState();
}

class _CustomerHistoryScreenState extends State<CustomerHistoryScreen> {
  late final Stream<User?> _session = FirebaseAuth.instance.idTokenChanges();
  Stream<QuerySnapshot<Map<String, dynamic>>>? _orders;
  String? _uid;
  int _limit = 50;
  void _retry() => setState(() {
        _uid = null;
        _orders = null;
      });
  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const LocalizedText('Meus pedidos')),
        body: StreamBuilder<User?>(
          stream: _session,
          builder: (context, session) {
            final uid = session.data?.uid;
            if (session.hasError) return _error();
            if (session.connectionState == ConnectionState.waiting) {
              return const Center(child: CircularProgressIndicator());
            }
            if (uid == null || uid != FirebaseAuth.instance.currentUser?.uid) {
              _uid = null;
              _orders = null;
              return const Center(
                child: LocalizedText('Conecte-se para ver seus pedidos.'),
              );
            }
            if (_uid != uid) {
              _uid = uid;
              _orders = FirebaseFirestore.instance
                  .collection('orders')
                  .where('customerUid', isEqualTo: uid)
                  .limit(_limit)
                  .snapshots();
            }
            return StreamBuilder<QuerySnapshot<Map<String, dynamic>>>(
              key: ValueKey('$uid:$_limit'),
              stream: _orders,
              builder: (context, snapshot) {
                if (snapshot.hasError) return _error();
                if (!snapshot.hasData) {
                  return const Center(child: CircularProgressIndicator());
                }
                if (FirebaseAuth.instance.currentUser?.uid != uid) {
                  return const SizedBox.shrink();
                }
                final docs = snapshot.data!.docs
                    .where((d) => d.data()['customerUid'] == uid)
                    .toList()
                  ..sort((a, b) => _date(b.data()).compareTo(_date(a.data())));
                if (docs.isEmpty) {
                  return const Center(
                    child: SingleChildScrollView(
                      child: CustomerFeedback(
                        title: 'Nenhum pedido por aqui',
                        message: 'Seus pedidos aparecerão aqui.',
                        icon: Icons.receipt_long_outlined,
                        imageAsset: 'assets/images/states/empty_orders.jpg',
                      ),
                    ),
                  );
                }
                return ListView.separated(
                  padding: const EdgeInsets.all(AppSpace.md),
                  itemCount: docs.length +
                      (snapshot.data!.docs.length >= _limit ? 1 : 0),
                  separatorBuilder: (_, __) => const SizedBox(height: 8),
                  itemBuilder: (context, index) {
                    if (index == docs.length) {
                      return TextButton(
                        onPressed: () => setState(() {
                          _limit += 50;
                          _uid = null;
                        }),
                        child: const LocalizedText('Carregar mais pedidos'),
                      );
                    }
                    final doc = docs[index], data = doc.data();
                    final id = customerOrderLabel(data);
                    final date = _date(data).toLocal();
                    final total = (data['totalBRL'] as num? ?? 0)
                        .toStringAsFixed(2)
                        .replaceAll('.', ',');
                    final rawStatus = (data['status'] ?? 'Novo').toString().trim();
                    final lowerStatus = rawStatus.toLowerCase();
                    final isActive = !const {
                      'concluído',
                      'concluido',
                      'entregue',
                      'cancelado',
                      'cancelada',
                    }.contains(lowerStatus);
                    final itemsSummary = _itemsSummary(data['itemsList']);
                    return CustomerOrderHistoryCard(
                      id: id,
                      total: total,
                      date: date,
                      status: customerStatus(rawStatus),
                      itemsSummary: itemsSummary,
                      isActive: isActive,
                      onTap: () => Navigator.push(
                        context,
                        MaterialPageRoute(
                          builder: (_) =>
                              TrackingScreen(orderId: id, documentId: doc.id),
                        ),
                      ),
                    );
                  },
                );
              },
            );
          },
        ),
      );
  DateTime _date(Map<String, dynamic> data) => data['createdAt'] is Timestamp
      ? (data['createdAt'] as Timestamp).toDate()
      : DateTime.fromMillisecondsSinceEpoch(0);
  String? _itemsSummary(dynamic raw) {
    if (raw is! List || raw.isEmpty) return null;
    final parts = <String>[];
    for (final entry in raw.whereType<Map>()) {
      final qty = (entry['quantity'] as num?)?.toInt() ?? 1;
      final name = (entry['name'] ?? '').toString().trim();
      if (name.isEmpty) continue;
      parts.add('${qty}x $name');
    }
    return parts.isEmpty ? null : parts.join(', ');
  }
  Widget _error() => Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const LocalizedText('Não foi possível carregar os pedidos.'),
            TextButton(
              onPressed: _retry,
              child: const LocalizedText('Tentar novamente'),
            ),
          ],
        ),
      );
}

String customerStatus(String? status) => switch (status) {
      'Novo' => 'Pedido recebido',
      'Em Separação' => 'Em separação',
      'Aguardando Retirada' => 'Aguardando retirada',
      'Saiu para Entrega' => 'Saiu para entrega',
      'Concluído' => 'Entregue',
      'Cancelado' => 'Pedido cancelado',
      'Aguardando pagamento' => 'Aguardando pagamento',
      _ => 'Atualizando pedido',
    };
