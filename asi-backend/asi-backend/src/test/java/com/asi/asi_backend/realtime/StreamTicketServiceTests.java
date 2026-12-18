package com.asi.asi_backend.realtime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.server.ResponseStatusException;

class StreamTicketServiceTests {
	private final UUID operatorId = UUID.randomUUID();
	private final UUID missionId = UUID.randomUUID();

	@Test
	void issuesMissionBoundSingleUseTicketOnlyForOwnedMission() {
		JdbcTemplate jdbc = mockJdbc();
		when(jdbc.queryForObject(anyString(), eq(Integer.class), eq(missionId), eq(operatorId))).thenReturn(1);
		StreamTicketService service = new StreamTicketService(jdbc);

		StreamTicketService.IssuedTicket issued = service.issue(operatorId, missionId);

		assertEquals(30, issued.expiresIn());
		assertTrue(service.consume(issued.ticket(), missionId));
		assertFalse(service.consume(issued.ticket(), missionId));
	}

	@Test
	void rejectsTicketForDifferentMissionAndDoesNotAllowReplay() {
		JdbcTemplate jdbc = mockJdbc();
		when(jdbc.queryForObject(anyString(), eq(Integer.class), eq(missionId), eq(operatorId))).thenReturn(1);
		StreamTicketService service = new StreamTicketService(jdbc);
		String ticket = service.issue(operatorId, missionId).ticket();

		assertFalse(service.consume(ticket, UUID.randomUUID()));
		assertTrue(service.consume(ticket, missionId));
		assertFalse(service.consume(ticket, missionId));
	}

	@Test
	void refusesToIssueTicketForMissionOwnedByAnotherOperator() {
		JdbcTemplate jdbc = mockJdbc();
		when(jdbc.queryForObject(anyString(), eq(Integer.class), eq(missionId), eq(operatorId))).thenReturn(0);
		StreamTicketService service = new StreamTicketService(jdbc);

		ResponseStatusException error = assertThrows(ResponseStatusException.class, () -> service.issue(operatorId, missionId));

		assertEquals(HttpStatus.NOT_FOUND, error.getStatusCode());
	}

	private JdbcTemplate mockJdbc() {
		java.util.concurrent.atomic.AtomicInteger consumes = new java.util.concurrent.atomic.AtomicInteger();
		return mock(JdbcTemplate.class, invocation -> {
			if (!invocation.getMethod().getName().equals("update")) return org.mockito.Answers.RETURNS_DEFAULTS.answer(invocation);
			String sql = invocation.getArgument(0);
			if (sql.startsWith("INSERT INTO stream_tickets")) return 1;
			if (sql.startsWith("DELETE FROM stream_tickets WHERE token_hash")) {
				UUID requestedMission = invocation.getArgument(2);
				return requestedMission.equals(missionId) && consumes.getAndIncrement() == 0 ? 1 : 0;
			}
			return 0;
		});
	}
}
