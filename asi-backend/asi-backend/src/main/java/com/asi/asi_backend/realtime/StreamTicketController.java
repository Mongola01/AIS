package com.asi.asi_backend.realtime;

import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;

import jakarta.validation.Valid;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import io.swagger.v3.oas.annotations.tags.Tag;

@RestController
@RequestMapping("/api/v1/stream")
@Tag(name = "Live stream", description = "Issue short-lived, single-use credentials for authenticated browser WebSockets")
@SecurityRequirement(name = "OperatorBearer")
public class StreamTicketController {
	private final StreamTicketService tickets;

	public StreamTicketController(StreamTicketService tickets) {
		this.tickets = tickets;
	}

	@PostMapping("/ticket")
	@Operation(summary = "Create a single-use mission stream ticket")
	public Map<String, Object> issue(@Valid @RequestBody StreamTicketRequest request, @AuthenticationPrincipal Jwt jwt) {
		UUID operator = UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
		StreamTicketService.IssuedTicket issued = tickets.issue(operator, request.missionId(), com.asi.asi_backend.mission.MissionAccess.canViewAll());
		return Map.of("ticket", issued.ticket(), "expiresIn", issued.expiresIn());
	}
}
