package com.asi.asi_backend.geocoding;

import java.util.List;

public interface GeocodingProvider {
	List<PlaceSearchResult> search(String query);
}
