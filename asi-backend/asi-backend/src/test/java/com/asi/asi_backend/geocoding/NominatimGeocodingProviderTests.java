package com.asi.asi_backend.geocoding;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.springframework.web.server.ResponseStatusException;

class NominatimGeocodingProviderTests {
	@Test
	void identifiesClientParsesCoordinatesAndCachesSearch() throws Exception {
		AtomicInteger requests = new AtomicInteger();
		HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
		server.createContext("/search", exchange -> {
			requests.incrementAndGet();
			assertEquals("ASI-GCS/1 (ops@example.test)", exchange.getRequestHeaders().getFirst("User-agent"));
			byte[] body = "[{\"place_id\":\"123\",\"display_name\":\"Test Field\",\"lat\":\"-13.9\",\"lon\":\"33.7\"},{\"place_id\":\"invalid\",\"display_name\":\"Bad\",\"lat\":\"200\",\"lon\":\"0\"}]".getBytes(StandardCharsets.UTF_8);
			exchange.getResponseHeaders().add("Content-Type", "application/json");
			exchange.sendResponseHeaders(200, body.length);
			exchange.getResponseBody().write(body);
			exchange.close();
		});
		server.start();
		try {
			NominatimGeocodingProvider provider = new NominatimGeocodingProvider(new ObjectMapper(), true,
				"http://127.0.0.1:" + server.getAddress().getPort(), "ASI-GCS/1 (ops@example.test)");
			provider.validateConfiguration();
			var result = provider.search(" Test Field ");
			assertEquals(1, result.size());
			assertEquals(-13.9, result.getFirst().lat());
			assertEquals("© OpenStreetMap contributors", result.getFirst().attribution());
			assertEquals(result, provider.search("test   field"));
			assertEquals(1, requests.get());
		} finally { server.stop(0); }
	}

	@Test
	void refusesEnabledProviderWithoutAnIdentifyingUserAgent() {
		NominatimGeocodingProvider provider = new NominatimGeocodingProvider(new ObjectMapper(), true, "https://example.test", "");
		assertThrows(IllegalStateException.class, provider::validateConfiguration);
	}

	@Test
	void reportsUnavailableWhenSearchIsNotConfigured() {
		NominatimGeocodingProvider provider = new NominatimGeocodingProvider(new ObjectMapper(), false, "https://example.test", "");
		assertThrows(ResponseStatusException.class, () -> provider.search("somewhere"));
	}
}
