package com.asi.asi_backend.geocoding;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class NominatimGeocodingProvider implements GeocodingProvider {
	private static final Logger LOGGER = LoggerFactory.getLogger(NominatimGeocodingProvider.class);
	private static final long CACHE_TTL_SECONDS = 86_400;
	private static final int CACHE_MAX = 500;
	private final boolean enabled;
	private final String endpoint;
	private final String userAgent;
	private final ObjectMapper mapper;
	private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4)).build();
	private final Map<String, Cached> cache = new ConcurrentHashMap<>();
	private Instant lastRequest = Instant.EPOCH;

	public NominatimGeocodingProvider(ObjectMapper mapper,
		@Value("${asi.geocoding.enabled:false}") boolean enabled,
		@Value("${asi.geocoding.url:https://nominatim.openstreetmap.org}") String endpoint,
		@Value("${asi.geocoding.user-agent:}") String userAgent) {
		this.mapper = mapper;
		this.enabled = enabled;
		this.endpoint = endpoint.replaceAll("/+$", "");
		this.userAgent = userAgent.trim();
	}

	@PostConstruct
	void validateConfiguration() {
		if (enabled && (userAgent.isBlank() || userAgent.length() < 8)) {
			throw new IllegalStateException("ASI_GEOCODING_USER_AGENT must identify this application when Nominatim is enabled.");
		}
	}

	@Override
	public synchronized List<PlaceSearchResult> search(String query) {
		if (!enabled) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Place search is not configured.");
		String normalized = query.trim().replaceAll("\\s+", " ").toLowerCase(Locale.ROOT);
		Cached cached = cache.get(normalized);
		if (cached != null && cached.expiresAt().isAfter(Instant.now())) return cached.results();
		cache.entrySet().removeIf(entry -> !entry.getValue().expiresAt().isAfter(Instant.now()));
		if (cache.size() >= CACHE_MAX) cache.clear();
		waitForRateLimit();
		String encoded = URLEncoder.encode(query.trim(), StandardCharsets.UTF_8);
		URI uri = URI.create(endpoint + "/search?format=jsonv2&limit=5&q=" + encoded);
		HttpRequest request = HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(8))
			.header("User-Agent", userAgent).header("Accept", "application/json").GET().build();
		try {
			lastRequest = Instant.now();
			HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
			if (response.statusCode() < 200 || response.statusCode() >= 300) {
				LOGGER.warn("Place search provider returned HTTP {}", response.statusCode());
				throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "Place search provider is unavailable.");
			}
			List<PlaceSearchResult> results = parse(response.body());
			cache.put(normalized, new Cached(Instant.now().plusSeconds(CACHE_TTL_SECONDS), results));
			return results;
		} catch (InterruptedException ex) {
			Thread.currentThread().interrupt();
			throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Place search was interrupted.");
		} catch (IOException | IllegalArgumentException ex) {
			LOGGER.warn("Place search provider request failed: {}", ex.getClass().getSimpleName());
			throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "Place search provider returned an invalid response.");
		}
	}

	private void waitForRateLimit() {
		long waitMillis = Duration.between(Instant.now(), lastRequest.plusSeconds(1)).toMillis();
		if (waitMillis <= 0) return;
		try { Thread.sleep(waitMillis); }
		catch (InterruptedException ex) { Thread.currentThread().interrupt(); throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Place search was interrupted."); }
	}

	private List<PlaceSearchResult> parse(String body) throws IOException {
		JsonNode root = mapper.readTree(body);
		if (!root.isArray()) throw new IOException("Expected place result array.");
		List<PlaceSearchResult> results = new ArrayList<>();
		for (JsonNode item : root) {
			if (!item.hasNonNull("place_id") || !item.hasNonNull("display_name") || !item.hasNonNull("lat") || !item.hasNonNull("lon")) continue;
			double lat = item.path("lat").asDouble(Double.NaN), lng = item.path("lon").asDouble(Double.NaN);
			if (!Double.isFinite(lat) || !Double.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) continue;
			results.add(new PlaceSearchResult(item.path("place_id").asText(), item.path("display_name").asText(), lat, lng, "© OpenStreetMap contributors"));
		}
		return List.copyOf(results);
	}

	private record Cached(Instant expiresAt, List<PlaceSearchResult> results) { }
}
