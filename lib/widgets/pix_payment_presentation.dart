import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../core/theme.dart';

// The live dialog and local visual harness share exactly this presentation.
class PixPaymentPresentation extends StatelessWidget {
  final double totalBRL;
  final Uint8List? qrBytes;
  final String? qrCode, errorMessage;
  final String createStatus, paymentStatus;
  final bool paymentApproved;
  final VoidCallback onRetry;
  final VoidCallback? onSimulateStaging;
  final bool simulatingStaging;
  final Duration? remainingDuration;
  final bool isExpired;
  final bool isCheckingExpiration;
  final bool isCancelling;
  final VoidCallback? onCancelOrder;
  final VoidCallback? onVerifyPayment;
  final bool verifyingPayment;
  final String? verificationMessage;

  const PixPaymentPresentation({
    super.key,
    required this.totalBRL,
    this.qrBytes,
    this.qrCode,
    this.errorMessage,
    required this.createStatus,
    required this.paymentStatus,
    required this.paymentApproved,
    required this.onRetry,
    this.onSimulateStaging,
    this.simulatingStaging = false,
    this.remainingDuration,
    this.isExpired = false,
    this.isCheckingExpiration = false,
    this.isCancelling = false,
    this.onCancelOrder,
    this.onVerifyPayment,
    this.verifyingPayment = false,
    this.verificationMessage,
  });

  static String formatCountdown(Duration duration) {
    final safeSeconds = duration.inSeconds.clamp(0, 59 * 60 + 59);
    final minutes = (safeSeconds ~/ 60).toString().padLeft(2, '0');
    final seconds = (safeSeconds % 60).toString().padLeft(2, '0');
    return '$minutes:$seconds';
  }

  @override
  Widget build(BuildContext context) {
    final waitingForQr = !paymentApproved &&
        !isExpired &&
        errorMessage == null &&
        (qrCode == null || qrCode!.isEmpty);
    final isUrgent =
        remainingDuration != null && remainingDuration!.inSeconds <= 60;
    return AlertDialog(
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(20),
      ),
      title: Column(
        children: [
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(
                paymentApproved
                    ? Icons.check_circle_rounded
                    : isExpired
                        ? Icons.timer_off_outlined
                        : Icons.pix_rounded,
                color: paymentApproved
                    ? Colors.green
                    : isExpired
                        ? AppColors.error
                        : AppTheme.metallicGold,
                size: 26,
              ),
              const SizedBox(width: 8),
              Flexible(
                child: Text(
                  paymentApproved
                      ? 'PIX Aprovado!'
                      : isExpired
                          ? 'PIX Expirado'
                          : 'Pagamento via PIX',
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                    fontWeight: FontWeight.w900,
                    fontSize: 18,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            paymentApproved
                ? 'Recebimento confirmado pelo Mercado Pago'
                : isExpired
                    ? (isCheckingExpiration
                        ? 'Conferindo pagamento nos segundos finais...'
                        : 'Prazo de 5 minutos encerrado')
                    : waitingForQr
                        ? 'Gerando PIX seguro...'
                        : 'Confirmação automática ativa',
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 12,
              color: paymentApproved
                  ? Colors.green.shade800
                  : isExpired
                      ? AppColors.error
                      : AppColors.textSecondary,
              fontWeight: paymentApproved || isExpired
                  ? FontWeight.bold
                  : FontWeight.normal,
            ),
          ),
        ],
      ),
      content: SizedBox(
        width: 320,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (paymentApproved) ...[
                Container(
                  padding: const EdgeInsets.all(20),
                  decoration: const BoxDecoration(
                    color: Color(0xFFE8F5E9),
                    shape: BoxShape.circle,
                  ),
                  child: const Icon(
                    Icons.check_rounded,
                    color: AppColors.accentGreen,
                    size: 60,
                  ),
                ),
                const SizedBox(height: 14),
                const Text(
                  'Pagamento Confirmado!',
                  style: TextStyle(
                    fontSize: 18,
                    fontWeight: FontWeight.w900,
                    color: AppColors.accentGreen,
                  ),
                ),
                const SizedBox(height: 6),
                const Text(
                  'Abrindo acompanhamento do pedido...',
                  style: TextStyle(
                    fontSize: 12,
                    color: AppColors.textSecondary,
                  ),
                ),
              ] else if (isExpired) ...[
                Container(
                  key: const ValueKey('pix-expired-state'),
                  padding: const EdgeInsets.all(16),
                  decoration: BoxDecoration(
                    color: const Color(0xFFFEF2F2),
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(
                      color: AppColors.error.withValues(alpha: 0.35),
                    ),
                  ),
                  child: Column(
                    children: [
                      const Icon(
                        Icons.timer_off_outlined,
                        color: AppColors.error,
                        size: 46,
                      ),
                      const SizedBox(height: 10),
                      const Text(
                        'Tempo esgotado (00:00)',
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          fontSize: 15,
                          fontWeight: FontWeight.w900,
                          color: AppColors.error,
                        ),
                      ),
                      const SizedBox(height: 8),
                      if (isCheckingExpiration) ...[
                        const SizedBox(
                          width: 20,
                          height: 20,
                          child: CircularProgressIndicator(
                            strokeWidth: 2.2,
                            color: AppTheme.metallicGold,
                          ),
                        ),
                        const SizedBox(height: 8),
                        const Text(
                          'Conferindo no Mercado Pago se o pagamento entrou nos segundos finais...',
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 12,
                            color: AppColors.textSecondary,
                          ),
                        ),
                      ] else
                        const Text(
                          'O QR Code PIX expirou após 5 minutos e foi ocultado por segurança. Você já pode iniciar um novo pedido.',
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 12.5,
                            color: AppColors.textSecondary,
                          ),
                        ),
                    ],
                  ),
                ),
              ] else if (errorMessage != null) ...[
                const Icon(
                  Icons.error_outline_rounded,
                  color: AppColors.error,
                  size: 48,
                ),
                const SizedBox(height: 12),
                Text(
                  errorMessage!,
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w800,
                    color: AppColors.error,
                  ),
                ),
              ] else if (waitingForQr) ...[
                const SizedBox(
                  width: 34,
                  height: 34,
                  child: CircularProgressIndicator(
                    strokeWidth: 3,
                    color: AppTheme.metallicGold,
                  ),
                ),
                const SizedBox(height: 14),
                const Text(
                  'Preparando seu PIX...',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w800,
                  ),
                ),
              ] else ...[
                if (remainingDuration != null) ...[
                  Container(
                    key: const ValueKey('pix-countdown-timer'),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 14,
                      vertical: 8,
                    ),
                    decoration: BoxDecoration(
                      color: isUrgent
                          ? const Color(0xFFFEF2F2)
                          : AppTheme.obsidianDark,
                      borderRadius: BorderRadius.circular(999),
                      border: Border.all(
                        color: isUrgent
                            ? AppColors.error
                            : AppTheme.metallicGold,
                        width: 1.2,
                      ),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          Icons.timer_outlined,
                          size: 16,
                          color: isUrgent
                              ? AppColors.error
                              : AppTheme.goldChampagne,
                        ),
                        const SizedBox(width: 6),
                        Text(
                          'Expira em ${formatCountdown(remainingDuration!)}',
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w900,
                            fontFeatures: const [FontFeature.tabularFigures()],
                            color: isUrgent
                                ? AppColors.error
                                : AppTheme.goldChampagne,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 12),
                ],
                if (qrBytes != null)
                  Container(
                    key: const ValueKey('pix-qr-container'),
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: Colors.white,
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(
                        color: const Color(0xFFE6DAC0),
                        width: 1.5,
                      ),
                    ),
                    child: Image.memory(
                      qrBytes!,
                      width: 180,
                      height: 180,
                      fit: BoxFit.contain,
                    ),
                  )
                else
                  Container(
                    key: const ValueKey('pix-qr-container'),
                    width: 180,
                    height: 180,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: const Color(0xFFF4F5F7),
                      borderRadius: BorderRadius.circular(14),
                    ),
                    child: const Icon(
                      Icons.qr_code_2_rounded,
                      size: 80,
                      color: Colors.black54,
                    ),
                  ),
                const SizedBox(height: 12),
                Text(
                  'Total: R\$ ${_formatMoney(totalBRL)}',
                  style: const TextStyle(
                    fontSize: 20,
                    fontWeight: FontWeight.w900,
                    color: AppTheme.obsidianDark,
                  ),
                ),
                const SizedBox(height: 10),
                if (qrCode != null && qrCode!.isNotEmpty)
                  Container(
                    key: const ValueKey('pix-copy-paste-container'),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 10,
                      vertical: 6,
                    ),
                    decoration: BoxDecoration(
                      color: const Color(0xFFF4F5F7),
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(
                        color: Colors.grey.shade300,
                      ),
                    ),
                    child: Row(
                      children: [
                        Expanded(
                          child: Text(
                            qrCode!,
                            style: const TextStyle(
                              fontSize: 11,
                              fontWeight: FontWeight.bold,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        IconButton(
                          icon: const Icon(
                            Icons.copy_rounded,
                            size: 17,
                          ),
                          tooltip: 'Copiar PIX Copia e Cola',
                          onPressed: () {
                            Clipboard.setData(
                              ClipboardData(
                                text: qrCode!,
                              ),
                            );
                            ScaffoldMessenger.of(context).showSnackBar(
                              const SnackBar(
                                content: Text(
                                  'Código PIX Copia e Cola copiado!',
                                ),
                              ),
                            );
                          },
                        ),
                      ],
                    ),
                  ),
                const SizedBox(height: 14),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 12,
                    vertical: 8,
                  ),
                  decoration: BoxDecoration(
                    color: Colors.amber.shade50,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(
                      color: Colors.amber.shade300,
                    ),
                  ),
                  child: const Row(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: Colors.black87,
                        ),
                      ),
                      SizedBox(width: 8),
                      Flexible(
                        child: Text(
                          'Aguardando confirmação do pagamento...',
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.bold,
                            color: Colors.black87,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  paymentStatus == 'Pago'
                      ? 'Pagamento confirmado'
                      : 'Aguardando pagamento',
                  style: const TextStyle(
                    fontSize: 10,
                    color: Colors.black54,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
      actions: [
        if (verificationMessage != null && !paymentApproved && !isExpired)
          Text(verificationMessage!, textAlign: TextAlign.center),
        if (onVerifyPayment != null)
          TextButton(
            onPressed: verifyingPayment ? null : onVerifyPayment,
            child: Text(verifyingPayment ? 'Consultando PIX…' : 'Já paguei · verificar'),
          ),
        if (const String.fromEnvironment('CHAMAE_ENV') == 'STAGING' &&
            onSimulateStaging != null &&
            !paymentApproved &&
            !isExpired)
          TextButton.icon(
            key: const ValueKey('simulate-pix-staging'),
            onPressed: simulatingStaging ? null : onSimulateStaging,
            icon: simulatingStaging
                ? const SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.bolt_rounded, size: 16),
            label: Text(
              simulatingStaging
                  ? 'Confirmando Pix (Staging)...'
                  : 'Simular confirmação Pix (Staging)',
              style: const TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        if (!paymentApproved &&
            !isExpired &&
            onCancelOrder != null &&
            createStatus != 'error')
          TextButton.icon(
            key: const ValueKey('pix-cancel-order-button'),
            onPressed: isCancelling ? null : onCancelOrder,
            style: TextButton.styleFrom(
              foregroundColor: AppColors.error,
            ),
            icon: isCancelling
                ? const SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      color: AppColors.error,
                    ),
                  )
                : const Icon(Icons.cancel_outlined, size: 16),
            label: Text(
              isCancelling ? 'Cancelando...' : 'Cancelar pedido',
              style: const TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        if (errorMessage != null && !isExpired && createStatus != 'error')
          TextButton(onPressed: onRetry, child: const Text('Tentar novamente')),
        if (!paymentApproved)
          TextButton(
            onPressed: () {
              Navigator.of(context).pop();
            },
            child: const Text(
              'Fechar',
              style: TextStyle(
                color: AppColors.textSecondary,
              ),
            ),
          ),
      ],
    );
  }

  String _formatMoney(double value) {
    return value.toStringAsFixed(2).replaceAll('.', ',');
  }
}
