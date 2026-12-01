package com.asi.asi_backend.identity;

import java.io.IOException;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 2)
public class LoginRateLimitFilter extends OncePerRequestFilter {
	private static final int MAX_ENTRIES = 5_000;
	private static final int MAX_ATTEMPTS = 5;
	private static final long WINDOW_MS = 60_000;
	private final Map<String, Window> windows = new ConcurrentHashMap<>();

	@Override
	protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
		throws ServletException, IOException {
		if (!"POST".equals(request.getMethod()) || !"/api/v1/auth/login".equals(request.getRequestURI())) {
			chain.doFilter(request, response);
			return;
		}
		if (!allow(request.getRemoteAddr(), System.currentTimeMillis())) {
			response.setStatus(org.springframework.http.HttpStatus.TOO_MANY_REQUESTS.value());
			response.setContentType("application/json");
			response.getWriter().write("{\"error\":\"too_many_requests\"}");
			return;
		}
		chain.doFilter(request, response);
	}

	synchronized boolean allow(String source, long now) {
		Iterator<Map.Entry<String, Window>> iterator = windows.entrySet().iterator();
		while (iterator.hasNext()) {
			if (now - iterator.next().getValue().startedAt() >= WINDOW_MS) iterator.remove();
		}
		Window window = windows.get(source);
		if (window == null) {
			if (windows.size() >= MAX_ENTRIES) return false;
			windows.put(source, new Window(now, 1));
			return true;
		}
		if (window.attempts() >= MAX_ATTEMPTS) return false;
		windows.put(source, new Window(window.startedAt(), window.attempts() + 1));
		return true;
	}

	private record Window(long startedAt, int attempts) { }
}
