package com.asi.asi_backend;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;

@SpringBootTest
@ActiveProfiles("test")
class AsiBackendApplicationTests {
	@Autowired
	private JdbcTemplate jdbcTemplate;

	@Test
	void contextLoads() {
	}

	@Test
	void versionedSchemaIsApplied() {
		Integer missions = jdbcTemplate.queryForObject("SELECT COUNT(*) FROM missions", Integer.class);
		org.junit.jupiter.api.Assertions.assertEquals(0, missions);
	}

}
