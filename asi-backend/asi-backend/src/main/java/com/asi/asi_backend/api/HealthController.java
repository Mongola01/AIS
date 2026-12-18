package com.asi.asi_backend.api;

import java.util.Map;

import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;

@RestController
@Tag(name = "System", description = "Service health")
public class HealthController {
	private final JdbcTemplate jdbc;

	public HealthController(JdbcTemplate jdbc) { this.jdbc = jdbc; }

	@GetMapping("/api/v1/health")
	@Operation(summary = "Check service health", description = "Public liveness endpoint. Returns UP when the application is serving requests.")
	public Map<String, String> health() {
		return Map.of("status", "UP");
	}

	@GetMapping("/api/v1/health/ready")
	@Operation(summary = "Check protected application and database readiness")
	public ResponseEntity<Map<String, Object>> readiness() {
		try {
			jdbc.queryForObject("SELECT 1", Integer.class);
			return ResponseEntity.ok(Map.of("status", "UP", "checks", Map.of("database", "UP")));
		} catch (DataAccessException ex) {
			return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
				.body(Map.of("status", "DOWN", "checks", Map.of("database", "DOWN")));
		}
	}
}
