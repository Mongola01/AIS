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
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		when(jdbc.queryForObject(anyString(), eq(Integer.class), eq(missionId), eq(operatorId))).thenReturn(1);
		StreamTicketService service = new StreamTicketService(jdbc);

		StreamTicketService.IssuedTicket issued = service.issue(operatorId, missionId);

		assertEquals(30, issued.expiresIn());
		assertTrue(service.consume(issued.ticket(), missionId));
		assertFalse(service.consume(issued.ticket(), missionId));
	}

	@Test
	void rejectsTicketForDifferentMissionAndDoesNotAllowReplay() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		when(jdbc.queryForObject(anyString(), eq(Integer.class), eq(missionId), eq(operatorId))).thenReturn(1);
		StreamTicketService service = new StreamTicketService(jdbc);
		String ticket = service.issue(operatorId, missionId).ticket();

		assertFalse(service.consume(ticket, UUID.randomUUID()));
		assertFalse(service.consume(ticket, missionId));
	}

	@Test
	void refusesToIssueTicketForMissionOwnedByAnotherOperator() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		when(jdbc.queryForObject(anyString(), eq(Integer.class), eq(missionId), eq(operatorId))).thenReturn(0);
		StreamTicketService service = new StreamTicketService(jdbc);

		ResponseStatusException error = assertThrows(ResponseStatusException.class, () -> service.issue(operatorId, missionId));

		assertEquals(HttpStatus.NOT_FOUND, error.getStatusCode());
	}
}
