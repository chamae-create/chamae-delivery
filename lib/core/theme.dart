import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:google_fonts/google_fonts.dart';

class AppTheme {
  static final SystemUiOverlayStyle lightStatusBarOverlay =
      SystemUiOverlayStyle.dark.copyWith(
    statusBarColor: Colors.transparent,
    statusBarIconBrightness: Brightness.dark,
    statusBarBrightness: Brightness.light,
  );
  static const Color primaryYellow = Color(0xFFD4AF37);
  static const Color goldBright = Color(0xFFE8C670);
  static const Color goldChampagne = Color(0xFFE5C167);
  static const Color goldMid = Color(0xFFC89F3D);
  static const Color goldDeep = Color(0xFFB88B28);
  static const Color obsidianDark = Color(0xFF171512);
  static const Color obsidianCard = Color(0xFF221E18);
  static const Color darkBg = Color(0xFF11100E);
  static const Color lightBg = Color(0xFFFAF6EE);
  static const Color metallicGold = Color(0xFFC89F3D);
  static const Color textDark = Color(0xFF1A1815);
  static const Color productTitleDark = Color(0xFF1F1C18);

  static bool get _isTestEnvironment =>
      WidgetsBinding.instance.runtimeType.toString().contains('Test');

  static TextStyle displayFont(TextStyle base) {
    if (_isTestEnvironment) return base;
    GoogleFonts.config.allowRuntimeFetching = true;
    return GoogleFonts.plusJakartaSans(textStyle: base);
  }

  static ThemeData get lightTheme {
    final isTest = _isTestEnvironment;
    if (isTest) {
      GoogleFonts.config.allowRuntimeFetching = false;
    }
    final baseTheme = ThemeData.light(useMaterial3: true);
    final bodyTextTheme = isTest
        ? baseTheme.textTheme.apply(
            bodyColor: textDark,
            displayColor: textDark,
          )
        : GoogleFonts.plusJakartaSansTextTheme(baseTheme.textTheme).apply(
            bodyColor: textDark,
            displayColor: textDark,
          );
    return ThemeData(
      useMaterial3: true,
      scaffoldBackgroundColor: lightBg,
      textTheme: bodyTextTheme.copyWith(
        headlineLarge: displayFont(
          const TextStyle(
            fontSize: 28,
            fontWeight: FontWeight.w800,
            letterSpacing: -0.4,
            color: textDark,
          ),
        ),
        headlineMedium: displayFont(
          const TextStyle(
            fontSize: 22,
            fontWeight: FontWeight.w700,
            letterSpacing: -0.3,
            color: textDark,
          ),
        ),
        titleLarge: displayFont(
          const TextStyle(
            fontSize: 19,
            fontWeight: FontWeight.w700,
            letterSpacing: -0.2,
            color: textDark,
          ),
        ),
      ),
      colorScheme: ColorScheme.fromSeed(
        seedColor: primaryYellow,
        primary: primaryYellow,
        secondary: obsidianDark,
        onPrimary: obsidianDark,
        surface: AppColors.surfaceWhite,
      ),
      visualDensity: VisualDensity.standard,
      cardTheme: CardThemeData(
        color: AppColors.surfaceWhite,
        surfaceTintColor: Colors.transparent,
        shadowColor: AppColors.cardShadow,
        elevation: 1,
        margin: const EdgeInsets.symmetric(vertical: AppSpace.xs),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AppRadius.md),
          side: const BorderSide(color: AppColors.borderLight, width: 1),
        ),
      ),
      chipTheme: ChipThemeData(
        backgroundColor: AppColors.surfaceWhite,
        selectedColor: obsidianDark,
        secondarySelectedColor: obsidianDark,
        labelStyle: const TextStyle(
          fontSize: 12,
          color: textDark,
          fontWeight: FontWeight.w600,
        ),
        secondaryLabelStyle: const TextStyle(
          fontSize: 12,
          color: goldChampagne,
          fontWeight: FontWeight.w700,
        ),
        side: const BorderSide(color: AppColors.borderLight, width: 1),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AppRadius.sm),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          foregroundColor: AppColors.darkGold,
          minimumSize: const Size(48, 48),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: textDark,
          side: const BorderSide(color: AppColors.borderLight, width: 1),
          minimumSize: const Size(48, 48),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AppRadius.md),
          ),
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: AppColors.surfaceWhite,
        floatingLabelStyle: WidgetStateTextStyle.resolveWith((states) {
          if (states.contains(WidgetState.error)) {
            return const TextStyle(color: AppColors.error);
          }
          if (states.contains(WidgetState.disabled)) {
            return const TextStyle(color: AppColors.textSecondary);
          }
          return const TextStyle(color: textDark);
        }),
        contentPadding:
            const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(AppRadius.md),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(AppRadius.md),
          borderSide: const BorderSide(color: AppColors.borderLight, width: 1),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(AppRadius.md),
          borderSide: const BorderSide(color: metallicGold, width: 1.4),
        ),
      ),
      elevatedButtonTheme: ElevatedButtonThemeData(
        style: ElevatedButton.styleFrom(
          backgroundColor: primaryYellow,
          foregroundColor: obsidianDark,
          minimumSize: const Size(48, 48),
          elevation: 1,
          textStyle: const TextStyle(
            fontSize: 15,
            fontWeight: FontWeight.w700,
            letterSpacing: -0.1,
          ),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AppRadius.md),
          ),
        ),
      ),
      snackBarTheme: SnackBarThemeData(
        behavior: SnackBarBehavior.floating,
        backgroundColor: obsidianDark,
        contentTextStyle: const TextStyle(
          color: Color(0xFFFAF6EE),
          fontWeight: FontWeight.w600,
        ),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AppRadius.md),
          side: const BorderSide(color: metallicGold, width: 1),
        ),
      ),
      dividerTheme: const DividerThemeData(
        color: AppColors.borderLight,
        thickness: 1,
      ),
      appBarTheme: AppBarTheme(
        backgroundColor: lightBg,
        surfaceTintColor: Colors.transparent,
        scrolledUnderElevation: 0,
        elevation: 0,
        systemOverlayStyle: lightStatusBarOverlay,
        iconTheme: const IconThemeData(color: textDark),
        titleTextStyle: displayFont(
          const TextStyle(
            color: textDark,
            fontWeight: FontWeight.w800,
            letterSpacing: -0.2,
            fontSize: 20,
          ),
        ),
      ),
    );
  }
}

abstract final class AppSpace {
  static const double xs = 4, sm = 8, md = 16, lg = 24, xl = 32;
}

abstract final class AppRadius {
  static const double sm = 12, md = 16, lg = 22;
}

class AppColors {
  static const Color error = Color(0xFFB3261E);
  static const Color mutedSurface = Color(0xFFF3ECE0);
  static const Color primaryGold = AppTheme.primaryYellow;
  static const Color deepBlack = AppTheme.obsidianDark;

  static const Color accentGreen = Color(0xFF2E7D32);
  static const Color surfaceWhite = Color(0xFFFFFFFF);
  static const Color borderLight = Color(0xFFE6DAC0);
  static const Color borderSubtle = Color(0xFFEAE0CC);
  static const Color borderGoldMetallic = Color(0xFFC89F3D);
  static const Color cardShadow = Color(0x0F1A150A);
  static const Color textMain = AppTheme.textDark;
  static const Color textProduct = AppTheme.productTitleDark;
  static const Color textSecondary = Color(0xFF6B645B);
  static const Color navInactive = Color(0xFF5A554E);
  static const Color navActive = Color(0xFFB88B28);
  static const Color backgroundLight = AppTheme.lightBg;
  static const Color lightGold = Color(0xFFF7ECCE);
  static const Color darkGold = Color(0xFF9E741B);
  static const Color bronzePrice = Color(0xFFAD8020);
}
