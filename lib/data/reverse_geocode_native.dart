import 'package:geocoding/geocoding.dart';
import 'geocoded_address.dart';

Future<GeocodedPoint> searchAddress(String query) async {
  final locations = await Geocoding()
      .locationFromAddress(query)
      .timeout(const Duration(seconds: 12));
  if (locations.isEmpty) throw StateError('Endereço não encontrado');
  return GeocodedPoint(locations.first.latitude, locations.first.longitude);
}

Future<GeocodedAddress> reverseGeocode(double lat, double lng) async {
  final places = await Geocoding()
      .placemarkFromCoordinates(lat, lng)
      .timeout(const Duration(seconds: 12));
  if (places.isEmpty) return const GeocodedAddress('', null);
  final p = places.first;
  final street = (p.thoroughfare?.trim().isNotEmpty == true
          ? p.thoroughfare
          : p.street)
      ?.trim() ??
      '';
  final number = p.subThoroughfare?.trim() ?? '';
  final district = p.subLocality?.trim() ?? '';
  final city = (p.locality?.trim().isNotEmpty == true
          ? p.locality
          : p.subAdministrativeArea)
      ?.trim() ??
      '';
  final streetPart = [street, number].where((s) => s.isNotEmpty).join(', ');
  final readable = streetPart.isNotEmpty
      ? (district.isNotEmpty ? '$streetPart - $district' : streetPart)
      : [p.street, p.subLocality, p.locality, p.administrativeArea]
          .whereType<String>()
          .where((s) => s.trim().isNotEmpty)
          .join(', ');
  return GeocodedAddress(
    readable,
    p.isoCountryCode?.toUpperCase(),
    street: street,
    number: number,
    district: district,
    city: city,
  );
}
