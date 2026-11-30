package com.asi.asi_backend.identity;

public record LoginResponse(String accessToken, String tokenType, long expiresIn, String name, String role) { }
