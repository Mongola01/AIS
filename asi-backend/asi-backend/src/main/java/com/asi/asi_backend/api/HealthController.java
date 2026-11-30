package com.asi.asi_backend.api;

import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;

@RestController
@Tag(name = "System", description = "Service health")
public class HealthController {

	@GetMapping("/api/v1/health")
	@Operation(summary = "Check service health", description = "Public liveness endpoint. Returns UP when the application is serving requests.")
	public Map<String, String> health() {
		return Map.of("status", "UP");
	}
}
