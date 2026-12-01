package com.asi.asi_backend.config;

import java.util.Arrays;
import java.util.List;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.cors.CorsConfigurationSource;
import org.springframework.web.cors.UrlBasedCorsConfigurationSource;

@Configuration
public class CorsConfiguration {
	@Bean
	CorsConfigurationSource corsConfigurationSource(@Value("${asi.web.allowed-origins:}") String configuredOrigins) {
		List<String> origins = Arrays.stream(configuredOrigins.split(",")).map(String::trim).filter(value -> !value.isEmpty()).toList();
		if (origins.contains("*") || origins.stream().anyMatch(origin -> !(origin.startsWith("https://") || origin.startsWith("http://localhost") || origin.startsWith("http://127.0.0.1")))) {
			throw new IllegalStateException("CORS origins must be explicit HTTP(S) origins.");
		}
		org.springframework.web.cors.CorsConfiguration cors = new org.springframework.web.cors.CorsConfiguration();
		cors.setAllowedOrigins(origins);
		cors.setAllowedMethods(List.of("GET", "POST", "PUT", "DELETE", "OPTIONS"));
		cors.setAllowedHeaders(List.of("Authorization", "Content-Type", "If-None-Match", "X-Device-Id", "X-Device-Timestamp", "X-Device-Signature"));
		cors.setExposedHeaders(List.of("ETag", "X-Correlation-ID"));
		cors.setAllowCredentials(false);
		UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource(); source.registerCorsConfiguration("/api/**", cors); return source;
	}
}
