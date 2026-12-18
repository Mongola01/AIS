package com.asi.asi_backend.api;

import java.io.IOException;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.filter.OncePerRequestFilter;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 3)
public class SensitiveRequestRateLimitFilter extends OncePerRequestFilter {
	private final JdbcTemplate jdbc;
	public SensitiveRequestRateLimitFilter(JdbcTemplate jdbc) { this.jdbc = jdbc; }

	@Override
	protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain) throws ServletException, IOException {
		int limit = limit(request);
		if (limit == 0) { chain.doFilter(request, response); return; }
		String key = request.getRemoteAddr() + ":" + operation(request);
		if (!allow(key, operation(request), limit)) {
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

	boolean allow(String key, String operation, int limit) {
		int changed = jdbc.update("INSERT INTO api_rate_limits (bucket_key,operation,window_start,request_count) VALUES (?,?,date_trunc('minute',CURRENT_TIMESTAMP),1) ON CONFLICT (bucket_key,operation) DO UPDATE SET request_count=CASE WHEN api_rate_limits.window_start < date_trunc('minute',CURRENT_TIMESTAMP) THEN 1 ELSE api_rate_limits.request_count+1 END,window_start=date_trunc('minute',CURRENT_TIMESTAMP) WHERE api_rate_limits.window_start < date_trunc('minute',CURRENT_TIMESTAMP) OR api_rate_limits.request_count < ?", key, operation, limit);
		return changed == 1;
	}
}
