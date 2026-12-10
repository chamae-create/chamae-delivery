import '../l10n/customer_localizations.dart';
import '../data/binational_identity.dart';
import 'package:flutter/material.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import '../core/models.dart';
import '../data/customer_auth.dart';
import '../data/customer_onboarding.dart';
import '../data/customer_workspace.dart';
import '../data/customer_local_privacy.dart';
import 'customer_login_screen.dart';
import 'customer_onboarding_screen.dart';
import 'address_destination_screen.dart';
import 'home_screen.dart';

class CustomerSessionGate extends StatefulWidget {
  final CustomerAuth? auth;
  final CustomerOnboardingRepository Function(String uid)? onboarding;
  final CustomerWorkspace Function(String uid)? workspace;
  final IdentificationRepository Function(String uid)? identification;
  final Widget Function(DeliveryAddress? address)? catalog;
  final Widget Function(ValueChanged<DeliveryAddress?> complete)? destination;
  const CustomerSessionGate(
      {super.key,
      this.auth,
      this.onboarding,
      this.workspace,
      this.identification,
      this.catalog,
      this.destination});
  @override
  State<CustomerSessionGate> createState() => _CustomerSessionGateState();
}

class _CustomerSessionGateState extends State<CustomerSessionGate>
    with WidgetsBindingObserver {
  late final CustomerAuth _auth = widget.auth ?? FirebaseCustomerAuth();
  Stream<CustomerIdentity?> _dedupedSession() => _auth.changes.distinct(
        (a, b) => a?.uid == b?.uid && a?.anonymous == b?.anonymous,
      );
  late Stream<CustomerIdentity?> _session = _dedupedSession();
  CustomerOnboardingRepository? _repository;
  CustomerWorkspace? _workspace;
  String? _sessionKey;
  Future<_Journey>? _future;
  _Journey? _last;
  int _generation = 0;
  String? _developmentPolicy;
  bool _onboardingComplete(CustomerOnboardingState state) =>
      state.acceptedCurrent ||
      (state.policy.allowsDevelopmentOnboarding() &&
          _developmentPolicy == state.policy.developmentSessionKey);

  void _completeOnboarding() {
    final policy = _last?.onboarding.policy;
    if (policy != null && policy.allowsDevelopmentOnboarding()) {
      _developmentPolicy = policy.developmentSessionKey;
    }
    _reload();
  }

  bool _enteredCatalog = false;
  DeliveryAddress? _chosenAddress;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed &&
        _auth.current?.anonymous == false) {
      _recheck();
    }
  }

  Future<void> _recheck() async {
    final generation = _generation;
    try {
      await _auth.refresh();
      final current = await _repository?.load();
      if (!mounted || generation != _generation || current == null) return;
      if (!_onboardingComplete(current) ||
          _last?.onboarding.policy.contentHash != current.policy.contentHash) {
        _reload();
      }
    } catch (_) {
      // Transient network/token refresh errors on app resume must not wipe
      // the active cart or checkout form.
    }
  }

  void _reload() {
    setState(() {
      _generation++;
      _last = null;
      _future = _load();
    });
  }

  void _restartSession() => setState(() {
        _generation++;
        _sessionKey = null;
        _developmentPolicy = null;
        _future = null;
        _last = null;
        _session = _dedupedSession();
      });

  Future<_Journey> _load() async {
    final generation = _generation;
    await _auth.refresh();
    final onboarding = _repository!, workspace = _workspace!;
    final results =
        await Future.wait<Object>([onboarding.load(), workspace.read()]);
    final journey = _Journey(results[0] as CustomerOnboardingState,
        results[1] as Map<String, dynamic>);
    if (generation == _generation) _last = journey;
    return journey;
  }

  @override
  Widget build(BuildContext context) => ValueListenableBuilder<
          LocalClosureCleanup>(
      valueListenable: CustomerLocalPrivacy.state,
      builder: (context, cleanup, _) {
        if (cleanup == LocalClosureCleanup.idle) return _sessionView(context);
        _generation++;
        _last = null;
        _future = null;
        _repository = null;
        _workspace = null;
        _chosenAddress = null;
        _sessionKey = null;
        _developmentPolicy = null;
        _enteredCatalog = false;
        return Scaffold(
            body: SafeArea(
                child: Center(
                    child: Padding(
                        padding: const EdgeInsets.all(24),
                        child:
                            Column(mainAxisSize: MainAxisSize.min, children: [
                          const LocalizedText('Conta excluída'),
                          if (cleanup == LocalClosureCleanup.cleaning) ...[
                            const CircularProgressIndicator(),
                            const LocalizedText(
                                'Encerrando sessão e limpando os dados deste aparelho…'),
                          ] else if (cleanup == LocalClosureCleanup.failed) ...[
                            const LocalizedText(
                                'A exclusão no serviço foi concluída, mas a limpeza deste aparelho está pendente.'),
                            TextButton(
                                onPressed: () async {
                                  try {
                                    await CustomerLocalPrivacy.retry();
                                  } catch (_) {
                                    /* State already reports the pending cleanup. */
                                  }
                                },
                                child: const LocalizedText(
                                    'Tentar limpeza novamente')),
                          ] else
                            const LocalizedText(
                                'Limpeza local concluída. Feche e abra o app (ou recarregue a página) para continuar.'),
                        ])))));
      });

  Widget _sessionView(BuildContext context) => StreamBuilder<CustomerIdentity?>(
      stream: _session,
      initialData: _auth.current,
      builder: (context, snapshot) {
        if (snapshot.hasError) return _error();
        if (snapshot.connectionState == ConnectionState.waiting &&
            !snapshot.hasData) {
          return _loading();
        }
        final user = snapshot.data;
        if (user == null || user.anonymous) {
          _developmentPolicy = null;
          _enteredCatalog = false;
          _chosenAddress = null;
          _sessionKey = null;
          _last = null;
          _generation++;
          _future = null;
          _workspace = null;
          _repository = null;
          UserSession.clearPersonalData();
          return CustomerLoginScreen(auth: _auth);
        }
        if (_sessionKey != user.uid) {
          _developmentPolicy = null;
          _enteredCatalog = false;
          _chosenAddress = null;
          _sessionKey = user.uid;
          _generation++;
          _last = null;
          UserSession.clearPersonalData();
          UserSession.fullName = user.name;
          _repository =
              widget.onboarding?.call(user.uid) ?? FirebaseCustomerOnboarding();
          _workspace =
              widget.workspace?.call(user.uid) ?? FirebaseCustomerWorkspace();
          _future = _load();
        }
        return FutureBuilder<_Journey>(
            future: _future,
            builder: (context, state) {
              if (state.hasError) return _error(state.error);
              if (state.connectionState != ConnectionState.done ||
                  !state.hasData) {
                return _loading();
              }
              final data = state.data!;
              // All authenticated routes live in this navigator. Logout/account
              // changes dispose the complete private route stack, including dialogs.
              return Navigator(
                  key: ValueKey('${user.uid}:$_generation'),
                  onGenerateRoute: (_) => MaterialPageRoute(builder: (_) {
                        if (!_onboardingComplete(data.onboarding)) {
                          return CustomerOnboardingScreen(
                              state: data.onboarding,
                              repository: _repository!,
                              onComplete: _completeOnboarding,
                              onRetry: _reload,
                              onSignOut: () => _auth.signOut());
                        }
                        // Identification/contact are requested only by their operational flow.
                        UserSession.fullName =
                            data.onboarding.profile["fullName"] as String? ??
                                user.name;
                        UserSession.whatsapp =
                            data.onboarding.profile["phone"] as String? ??
                                UserSession.whatsapp;
                        final address = _chosenAddress ?? data.address;
                        if (address != null || _enteredCatalog) {
                          return widget.catalog?.call(address) ??
                              DeliveryHomeScreen(
                                  initialAddress: address,
                                  workspace: _workspace);
                        }
                        void complete(DeliveryAddress? address) => setState(() {
                              _chosenAddress = address;
                              _enteredCatalog = true;
                              _generation++;
                            });
                        return widget.destination?.call(complete) ??
                            AddressDestinationScreen(
                                workspace: _workspace, onComplete: complete);
                      }));
            });
      });
  Widget _loading() => const Scaffold(
      body: SafeArea(child: Center(child: CircularProgressIndicator())));
  Widget _error([Object? error]) => Scaffold(
      body: SafeArea(
          child: Center(
              child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: Column(mainAxisSize: MainAxisSize.min, children: [
                    LocalizedText(
                        (error is FirebaseException &&
                                    error.code == 'permission-denied') ||
                                (error?.toString().contains('permission-denied') ??
                                    false)
                            ? 'Sua conta entrou, mas não tem permissão para acessar o perfil de cliente. Contas de motoboy ou em encerramento não operam como cliente; saia e entre com outra conta.'
                            : 'Não foi possível preparar sua conta. Confira a conexão e tente novamente.',
                        textAlign: TextAlign.center),
                    TextButton(
                        onPressed: _restartSession,
                        child: const LocalizedText('Tentar novamente')),
                    TextButton(
                        onPressed: () => _auth.signOut(),
                        child: const LocalizedText('Sair da conta')),
                  ])))));
}

class _Journey {
  final CustomerOnboardingState onboarding;
  final Map<String, dynamic> workspace;
  _Journey(this.onboarding, this.workspace);
  DeliveryAddress? get address {
    final saved = workspace['lastAddress'] ?? workspace['defaultAddress'];
    if (saved is! Map) return null;
    try {
      final address = DeliveryAddress.fromMap(Map<String, dynamic>.from(saved));
      return address.label != 'Não salvar' &&
              address.confirmed &&
              address.hasCoordinates &&
              ['BR', 'PY'].contains(address.countryCode)
          ? address
          : null;
    } catch (_) {
      return null;
    }
  }
}
