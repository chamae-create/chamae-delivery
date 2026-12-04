import '../l10n/customer_localizations.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import '../core/theme.dart';
import '../data/customer_auth.dart';
import '../data/customer_onboarding.dart';
import '../data/customer_sign_in_configuration.dart';
import 'customer_public_document_screen.dart';
import 'customer_access_recovery_screen.dart';

class CustomerLoginScreen extends StatefulWidget {
  final CustomerAuth auth;
  final Future<CustomerPolicy> Function()? loadPublicPolicy;
  const CustomerLoginScreen(
      {super.key, required this.auth, this.loadPublicPolicy});
  @override
  State<CustomerLoginScreen> createState() => _CustomerLoginScreenState();
}

class _CustomerLoginScreenState extends State<CustomerLoginScreen> {
  CustomerProvider? _busy;
  String? _error;
  Future<void> _login(CustomerProvider provider,
      {bool existing = false}) async {
    if (_busy != null) return;
    setState(() {
      _busy = provider;
      _error = null;
    });
    try {
      await widget.auth.signIn(provider, useExistingAccount: existing);
    } on CustomerAuthFailure catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
      if (e.existingAccount && !existing) {
        final change = await showDialog<bool>(
            context: context,
            builder: (ctx) => AlertDialog(
                    title: const LocalizedText('Conta já existente'),
                    content: LocalizedText(widget.auth.current?.anonymous ==
                            true
                        ? '${e.message}\n\nAo trocar de conta, você sairá da sessão anônima. Os pedidos, endereços e demais dados dessa sessão poderão ficar inacessíveis. Volte para manter a sessão atual.'
                        : e.message),
                    actions: [
                      TextButton(
                          onPressed: () => Navigator.pop(ctx, false),
                          child: const LocalizedText('Voltar')),
                      TextButton(
                          onPressed: () => Navigator.pop(ctx, true),
                          child: const LocalizedText('Trocar de conta')),
                    ]));
        if (!mounted) return;
        setState(() => _busy = null);
        if (change == true) await _login(provider, existing: true);
      }
    } catch (e) {
      if (mounted) {
        setState(() => _error = 'Falha na autenticação (${e.runtimeType}: $e)');
      }
    } finally {
      if (mounted) setState(() => _busy = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final providers = defaultTargetPlatform == TargetPlatform.iOS
        ? [CustomerProvider.apple, CustomerProvider.google]
        : [CustomerProvider.google, CustomerProvider.apple];
    return Scaffold(
      backgroundColor: Colors.white,
      body: Container(
        decoration: const BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [Color(0xFFFFFFFF), Color(0xFFF8F9FA)],
          ),
        ),
        child: SafeArea(
          child: LayoutBuilder(
            builder: (context, constraints) => SingleChildScrollView(
              padding: const EdgeInsets.symmetric(
                horizontal: AppSpace.lg,
                vertical: AppSpace.md,
              ),
              child: ConstrainedBox(
                constraints: BoxConstraints(
                  minHeight: constraints.maxHeight - (AppSpace.md * 2),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Align(
                          alignment: Alignment.centerLeft,
                          child: Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 10,
                              vertical: 4,
                            ),
                            decoration: BoxDecoration(
                              color: const Color(0xFFF3F4F6),
                              borderRadius: BorderRadius.circular(999),
                              border: Border.all(
                                color: const Color(0xFFE5E7EB),
                              ),
                            ),
                            child: Theme(
                              data: Theme.of(context).copyWith(
                                colorScheme: const ColorScheme.light(
                                  primary: Color(0xFF111827),
                                  onSurface: Color(0xFF111827),
                                ),
                              ),
                              child: const LanguagePicker(),
                            ),
                          ),
                        ),
                        const SizedBox(height: 20),
                        Center(
                          child: Container(
                            width: 240,
                            height: 190,
                            decoration: const BoxDecoration(
                              gradient: RadialGradient(
                                colors: [
                                  Color(0x14FED003),
                                  Color(0x00FED003),
                                ],
                                radius: 0.65,
                              ),
                            ),
                            child: Center(
                              child: Image.asset(
                                'assets/images/home/logo_transparent.png',
                                height: 156,
                                fit: BoxFit.contain,
                                semanticLabel:
                                    'Chamaê Delivery. Bebidas e conveniência.',
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(height: 20),
                        LocalizedText(
                          'Bem-vindo ao Chamaê',
                          textAlign: TextAlign.center,
                          style: Theme.of(context)
                              .textTheme
                              .headlineMedium
                              ?.copyWith(
                                color: const Color(0xFF0F172A),
                                fontWeight: FontWeight.w800,
                              ),
                        ),
                        const SizedBox(height: 10),
                        const LocalizedText(
                          'Bebidas e conveniência, do seu jeito. Entre para encontrar seus endereços e acompanhar seus pedidos.',
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            color: Color(0xFF4B5563),
                            height: 1.4,
                          ),
                        ),
                        const SizedBox(height: 28),
                        for (final provider in providers)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 12),
                            child: provider == CustomerProvider.google
                                ? OutlinedButton.icon(
                                    style: OutlinedButton.styleFrom(
                                      backgroundColor: Colors.white,
                                      foregroundColor: const Color(0xFF111827),
                                      side: const BorderSide(
                                        color: Color(0xFFD1D5DB),
                                      ),
                                      shape: RoundedRectangleBorder(
                                        borderRadius: BorderRadius.circular(14),
                                      ),
                                    ),
                                    onPressed: _busy == null &&
                                            CustomerSignInConfiguration.enabled(
                                                provider.name)
                                        ? () => _login(provider)
                                        : null,
                                    icon: _busy == provider
                                        ? const SizedBox(
                                            width: 20,
                                            height: 20,
                                            child: CircularProgressIndicator(
                                              strokeWidth: 2,
                                              color: Color(0xFF111827),
                                            ),
                                          )
                                        : const Icon(
                                            Icons.g_mobiledata,
                                            size: 28,
                                            color: Color(0xFF111827),
                                          ),
                                    label: const Padding(
                                      padding:
                                          EdgeInsets.symmetric(vertical: 14),
                                      child: LocalizedText(
                                        'Continuar com Google',
                                        style: TextStyle(
                                          fontWeight: FontWeight.w700,
                                          color: Color(0xFF111827),
                                        ),
                                      ),
                                    ),
                                  )
                                : ElevatedButton.icon(
                                    style: ElevatedButton.styleFrom(
                                      backgroundColor: const Color(0xFF111827),
                                      foregroundColor: Colors.white,
                                      disabledBackgroundColor:
                                          const Color(0xFF111827)
                                              .withValues(alpha: 0.4),
                                      elevation: 0,
                                      shape: RoundedRectangleBorder(
                                        borderRadius: BorderRadius.circular(14),
                                      ),
                                    ),
                                    onPressed: _busy == null &&
                                            CustomerSignInConfiguration.enabled(
                                                provider.name)
                                        ? () => _login(provider)
                                        : null,
                                    icon: _busy == provider
                                        ? const SizedBox(
                                            width: 20,
                                            height: 20,
                                            child: CircularProgressIndicator(
                                              strokeWidth: 2,
                                              color: Colors.white,
                                            ),
                                          )
                                        : const Icon(
                                            Icons.apple,
                                            size: 24,
                                            color: Colors.white,
                                          ),
                                    label: const Padding(
                                      padding:
                                          EdgeInsets.symmetric(vertical: 14),
                                      child: LocalizedText(
                                        'Continuar com Apple',
                                        style: TextStyle(
                                          fontWeight: FontWeight.w600,
                                          color: Colors.white,
                                        ),
                                      ),
                                    ),
                                  ),
                          ),
                        TextButton(
                          style: TextButton.styleFrom(
                            foregroundColor: const Color(0xFF111827),
                          ),
                          onPressed: _busy == null
                              ? () async {
                                  final provider =
                                      await Navigator.push<CustomerProvider>(
                                    context,
                                    MaterialPageRoute(
                                      builder: (_) =>
                                          const CustomerAccessRecoveryScreen(),
                                    ),
                                  );
                                  if (provider != null && mounted) {
                                    await _login(provider);
                                  }
                                }
                              : null,
                          child: const LocalizedText(
                            'Esqueceu a senha ou perdeu o acesso?',
                          ),
                        ),
                        if (_error != null)
                          Semantics(
                            liveRegion: true,
                            child: Container(
                              margin: const EdgeInsets.symmetric(vertical: 10),
                              padding: const EdgeInsets.all(12),
                              decoration: BoxDecoration(
                                color: const Color(0xFFFEF2F2),
                                borderRadius: BorderRadius.circular(10),
                                border: Border.all(
                                  color: const Color(0xFFFCA5A5),
                                ),
                              ),
                              child: LocalizedText(
                                _error!,
                                style: const TextStyle(
                                  color: Color(0xFFB91C1C),
                                  fontSize: 13,
                                ),
                              ),
                            ),
                          ),
                        if (CustomerProvider.values.every(
                            (p) => !CustomerSignInConfiguration.enabled(p.name)))
                          const Padding(
                            padding: EdgeInsets.only(top: 8),
                            child: LocalizedText(
                              'O acesso aguarda a configuração dos provedores neste ambiente.',
                              textAlign: TextAlign.center,
                              style: TextStyle(color: Color(0xFF4B5563)),
                            ),
                          ),
                        const Padding(
                          padding: EdgeInsets.only(top: 6),
                          child: LocalizedText(
                            'Entrada por telefone em preparação.',
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              color: Color(0xFF6B7280),
                              fontSize: 12.5,
                            ),
                          ),
                        ),
                      ],
                    ),
                    Padding(
                      padding: const EdgeInsets.only(top: 20),
                      child: Column(
                        children: [
                          const LocalizedText(
                            'Seus dados ficam vinculados à sua conta. Você poderá conferir os documentos e as informações de privacidade antes de continuar.',
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              color: Color(0xFF6B7280),
                              fontSize: 12,
                            ),
                          ),
                          const SizedBox(height: 10),
                          Wrap(
                            alignment: WrapAlignment.center,
                            spacing: 12,
                            children: [
                              for (final privacy in [false, true])
                                TextButton(
                                  style: TextButton.styleFrom(
                                    foregroundColor: const Color(0xFF374151),
                                  ),
                                  onPressed: () => Navigator.push(
                                    context,
                                    MaterialPageRoute(
                                      builder: (_) =>
                                          CustomerPublicDocumentScreen(
                                        privacy: privacy,
                                        loadPolicy: widget.loadPublicPolicy,
                                      ),
                                    ),
                                  ),
                                  child: LocalizedText(
                                    privacy
                                        ? 'Política de Privacidade'
                                        : 'Termos de Uso',
                                  ),
                                ),
                            ],
                          ),
                          const SizedBox(height: 4),
                          const LocalizedText(
                            'Loumak',
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              color: Color(0xFF9CA3AF),
                              fontSize: 12,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
