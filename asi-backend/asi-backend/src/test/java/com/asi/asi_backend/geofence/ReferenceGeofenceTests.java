package com.asi.asi_backend.geofence;

import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.jwt;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.RequestPostProcessor;

/** Reference zones (e.g. Malawi district boundaries) are shown for context and must never authorise a mission. */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class ReferenceGeofenceTests {
	@Autowired private MockMvc mvc;
	@Autowired private JdbcTemplate jdbc;
	@Autowired private GeofenceController geofences;
	@Autowired private com.fasterxml.jackson.databind.ObjectMapper mapper;

	/** Calls the controller directly: the HTTP rate-limit filter on geofence writes uses PostgreSQL-only SQL. */
	private java.util.Map<String, Object> putDistrict() throws Exception {
		org.springframework.security.oauth2.jwt.Jwt token = org.springframework.security.oauth2.jwt.Jwt.withTokenValue("t").header("alg", "none").subject("test-commander").build();
		return geofences.put("mw-test-city", mapper.readValue(DISTRICT, GeofenceRequest.class), token, new org.springframework.mock.web.MockHttpServletRequest());
	}
	private static final String DISTRICT = """
		{"name":"Lilongwe City","type":"reference","shape":"polygon","maxAltM":0,
		 "points":[{"lat":-14.05,"lng":33.70},{"lat":-13.90,"lng":33.70},{"lat":-13.90,"lng":33.85},{"lat":-14.05,"lng":33.85}],
		 "sourceAuthority":"National Statistics Office of Malawi (via OCHA HDX)","sourceVersion":"COD-AB v02 2023-04-05"}""";
	private static final String MISSION = """
		{"polygon":[{"lat":-13.99,"lng":33.76},{"lat":-13.97,"lng":33.76},{"lat":-13.97,"lng":33.78}],
		 "waypoints":[{"id":"wp-1","lat":-13.985,"lng":33.765,"altitude":40,"speed":8,"loiter":0,"rfStartMHz":2400,"rfEndMHz":2500},
		              {"id":"wp-2","lat":-13.975,"lng":33.775,"altitude":40,"speed":8,"loiter":0,"rfStartMHz":2400,"rfEndMHz":2500}],
		 "params":{"spacing":30,"altitude":40,"speed":8,"loiter":0,"rfStartMHz":2400,"rfEndMHz":2500}}""";

	private static RequestPostProcessor commander() {
		return jwt().jwt(t -> t.subject("test-commander")).authorities(new SimpleGrantedAuthority("mission:view"),
			new SimpleGrantedAuthority("mission:create"), new SimpleGrantedAuthority("geofence:manage"));
	}

	@AfterEach
	void cleanup() {
		jdbc.update("DELETE FROM geofences WHERE id IN ('mw-test-city','mw-test-forced')");
		jdbc.update("DELETE FROM missions WHERE payload_json LIKE '%-13.985%'");
	}

	@Test
	void referenceZoneIsStoredNonAuthoritativeAndListed() throws Exception {
		assertEquals(false, putDistrict().get("authoritative"));
		assertEquals(Boolean.FALSE, jdbc.queryForObject("SELECT authoritative FROM geofences WHERE id='mw-test-city'", Boolean.class));
		mvc.perform(get("/api/v1/geofences").with(commander()))
			.andExpect(jsonPath("$[?(@.id=='mw-test-city')].type").value(org.hamcrest.Matchers.hasItem("reference")));
	}

	@Test
	void referenceZoneNeverAuthorisesAMission() throws Exception {
		putDistrict();
		String body = mvc.perform(post("/api/v1/missions").with(commander()).contentType(MediaType.APPLICATION_JSON).content(MISSION))
			.andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
		String id = com.jayway.jsonpath.JsonPath.read(body, "$.id");
		mvc.perform(post("/api/v1/missions/{id}/validate", id).with(commander()))
			.andExpect(status().isOk())
			.andExpect(jsonPath("$.valid").value(false))
			.andExpect(jsonPath("$.checks[?(@.id=='airspace')].status").value(org.hamcrest.Matchers.hasItem("failed")));
	}

	@Test
	void databaseAcceptsReferenceTypeButRefusesItAsAuthoritative() {
		jdbc.update("INSERT INTO geofences (id,name,fence_type,shape,geometry_json,max_altitude_m,source_authority,source_version,authoritative,active) VALUES ('mw-test-forced','x','reference','polygon','{}',0,'a','b',FALSE,TRUE)");
		jdbc.update("DELETE FROM geofences WHERE id='mw-test-forced'");
		assertThrows(org.springframework.dao.DataIntegrityViolationException.class, () -> jdbc.update(
			"INSERT INTO geofences (id,name,fence_type,shape,geometry_json,max_altitude_m,source_authority,source_version,authoritative,active) VALUES ('mw-test-forced','x','reference','polygon','{}',0,'a','b',TRUE,TRUE)"));
	}
}
