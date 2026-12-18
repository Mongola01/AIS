package com.asi.asi_backend.geocoding;

public record PlaceSearchResult(String id, String label, double lat, double lng, String attribution) { }
