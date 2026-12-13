import 'package:flutter/material.dart';

import '../core/theme.dart';

class ProductImage extends StatefulWidget {
  static const Color fallbackBackground = Color(0xFFFFFFFF);

  final String url;
  final bool darkPlaceholder;
  final BoxFit fit;
  final EdgeInsetsGeometry padding;

  const ProductImage({
    super.key,
    required this.url,
    this.darkPlaceholder = false,
    this.fit = BoxFit.contain,
    this.padding = EdgeInsets.zero,
  });

  @override
  State<ProductImage> createState() => _ProductImageState();
}

class _ProductImageState extends State<ProductImage> {
  ImageProvider? _image;

  @override
  void initState() {
    super.initState();
    _resolve();
  }

  @override
  void didUpdateWidget(ProductImage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.url != widget.url) _resolve();
  }

  void _resolve() {
    _image = null;
    final url = widget.url.trim();
    if (url.startsWith('data:image/')) {
      try {
        final data = UriData.fromUri(Uri.parse(url));
        final bytes = data.contentAsBytes();
        if (bytes.isNotEmpty && bytes.length <= 8 * 1024 * 1024) {
          _image = MemoryImage(bytes);
        }
      } catch (_) {
        // A malformed image must not take the catalog down.
      }
    } else if (url.startsWith('assets/')) {
      _image = AssetImage(url);
    } else if (['http', 'https'].contains(Uri.tryParse(url)?.scheme)) {
      _image = NetworkImage(url);
    }
  }

  Widget _placeholder({bool loading = false}) => Semantics(
        label: loading
            ? 'Carregando imagem do produto'
            : 'Imagem do produto indisponível',
        child: ColoredBox(
          color: widget.darkPlaceholder
              ? Colors.transparent
              : ProductImage.fallbackBackground,
          child: Center(
            child: Icon(
              Icons.local_drink_rounded,
              size: widget.darkPlaceholder ? 28 : 38,
              color: widget.darkPlaceholder
                  ? const Color(0xB3E5C167)
                  : AppTheme.metallicGold,
            ),
          ),
        ),
      );

  @override
  Widget build(BuildContext context) {
    if (_image == null) {
      return AspectRatio(
        aspectRatio: 1.0,
        child: _placeholder(),
      );
    }
    return AspectRatio(
      aspectRatio: 1.0,
      child: ColoredBox(
        color: widget.darkPlaceholder
            ? Colors.transparent
            : ProductImage.fallbackBackground,
        child: Padding(
          padding: widget.padding,
          child: LayoutBuilder(
            builder: (context, constraints) {
              final width = constraints.hasBoundedWidth
                  ? (constraints.maxWidth *
                          MediaQuery.devicePixelRatioOf(context))
                      .ceil()
                      .clamp(1, 1600)
                  : 720;
              return Image(
                image: ResizeImage.resizeIfNeeded(width, null, _image!),
                fit: widget.fit,
                alignment: Alignment.center,
                width: double.infinity,
                height: double.infinity,
                frameBuilder: (_, child, frame, sync) => frame != null || sync
                    ? child
                    : _placeholder(loading: true),
                errorBuilder: (_, __, ___) => _placeholder(),
              );
            },
          ),
        ),
      ),
    );
  }
}
