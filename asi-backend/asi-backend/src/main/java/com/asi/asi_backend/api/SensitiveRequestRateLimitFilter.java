package com.asi.asi_backend.api;

import java.io.IOException;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 3)
public class SensitiveRequestRateLimitFilter extends OncePerRequestFilter {
	private static final int MAX_BUCKETS = 5_000;
	private static final long WINDOW_MILLIS = 60_000;
	private final Map<String, Bucket> buckets = new ConcurrentHashMap<>();

	@Override
	protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain) throws ServletException, IOException {
		int limit = limit(request);
		if (limit == 0) { chain.doFilter(request, response); return; }
		String key = request.getRemoteAddr() + ":" + operation(request);
		if (!allow(key, limit, System.currentTimeMillis())) {
			response.setStatus(HttpStatus.TOO_MANY_REQUESTS.value()); response.setContentType("application/json");
			response.getWriter().write("{\"error\":\"too_many_requests\"}"); return;
		}
		chain.doFilter(request, response);
	}

	private int limit(HttpServletRequest request) {
		String method = request.getMethod(), path = request.getRequestURI();
		if ("POST".equals(method) && "/api/v1/commands".equals(path)) return 20;
		if ("POST".equals(method) && path.matches("/api/v1/reports/[0-9a-fA-F-]{36}/export")) return 10;
		if (("PUT".equals(method) || "DELETE".equals(method)) && path.matches("/api/v1/geofences(?:/[A-Za-z0-9._-]{1,64})?")) return 30;
		if ("POST".equals(method) && path.matches("/api/v1/missions/[0-9a-fA-F-]{36}/(?:submit|assign)")) return 10;
		return 0;
	}

	private String operation(HttpServletRequest request) {
		String path = request.getRequestURI();
		if (path.startsWith("/api/v1/reports/")) return "report-export";
		if (path.startsWith("/api/v1/geofences")) return "geofence-write";
		if (path.startsWith("/api/v1/missions/")) return "mission-approval";
		return "command-write";
	}

	synchronized boolean allow(String key, int limit, long now) {
		Iterator<Map.Entry<String, Bucket>> iterator = buckets.entrySet().iterator();
		while (iterator.hasNext()) if (now - iterator.next().getValue().startedAt() >= WINDOW_MILLIS) iterator.remove();
		Bucket bucket = buckets.get(key);
		if (bucket == null) {
			if (buckets.size() >= MAX_BUCKETS) return false;
			buckets.put(key, new Bucket(now, 1)); return true;
		}
		if (bucket.count() >= limit) return false;
		buckets.put(key, new Bucket(bucket.startedAt(), bucket.count() + 1)); return true;
	}

	private record Bucket(long startedAt, int count) { }
}
