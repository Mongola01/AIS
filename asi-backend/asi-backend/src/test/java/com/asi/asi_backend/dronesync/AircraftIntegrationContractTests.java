package com.asi.asi_backend.dronesync;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.contains;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import com.asi.asi_backend.mission.MissionController;
import com.asi.asi_backend.realtime.TelemetrySocketHandler;
import com.asi.asi_backend.signing.MissionSigningService;
import com.asi.asi_backend.telemetry.TelemetryBatchRequest;
import com.asi.asi_backend.telemetry.TelemetryController;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.validation.Validation;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.env.YamlPropertySourceLoader;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.security.core.Authentication;

/** Regression tests for the aircraft integration defects found during Stage 4 agent verification. */
class AircraftIntegrationContractTests {
	private static final String AIRCRAFT = "aircraft-01";

	// ---- D1: telemetry without a mission must not fail after commit ------------------------------------------
	@Test
	void nullMissionTelemetryAndCameraDataAreStoredWithoutStreamPublication() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class, invocation ->
			invocation.getMethod().getName().equals("update") ? 1 : org.mockito.Answers.RETURNS_DEFAULTS.answer(invocation));
		TelemetrySocketHandler socket = mock(TelemetrySocketHandler.class);
		TelemetryController controller = new TelemetryController(jdbc, socket, Validation.buildDefaultValidatorFactory().getValidator(), new com.asi.asi_backend.mission.MissionAccess(jdbc));
		MockHttpServletRequest request = new MockHttpServletRequest(); request.setAttribute("verifiedPayloadSha256", new byte[32]);
		long now = Instant.now().toEpochMilli();
		var record = new TelemetryBatchRequest.Telemetry(now, now, 47.39, 8.54, 12.0, "HOME_RELATIVE", null, null, null, null, null, null, "live");
		var camera = new TelemetryBatchRequest.VisualDetection("cam-1", "Antenna", 0.8, 47.39, 8.54, now);
		var event = new TelemetryBatchRequest.OperationalEvent(UUID.randomUUID(), now, "warn", "link: connected -> disconnected");
		Map<String, Object> result = controller.ingest(new TelemetryBatchRequest(null, List.of(record), List.of(), List.of(camera), List.of(event)), auth(), request);
		assertEquals(1, result.get("telemetryInserted")); assertEquals(1, result.get("cameraInserted"));
		verify(socket, never()).publish(any(), any());
	}

	// ---- D2: legacy ASI_DEVICE_n_* settings must reach the device registry -----------------------------------
	@Test
	void legacyDeviceEnvironmentSettingsBindToTheRegistry() throws Exception {
		byte[] key = new byte[32]; key[0] = 7;
		MockEnvironment environment = new MockEnvironment()
			.withProperty("ASI_DEVICE_0_ID", "asi-drone-001").withProperty("ASI_DEVICE_0_HMAC_KEY_BASE64", Base64.getEncoder().encodeToString(key));
		new YamlPropertySourceLoader().load("application", new ClassPathResource("application.yaml"))
			.forEach(source -> environment.getPropertySources().addLast(source));
		DeviceRegistry registry = Binder.get(environment).bind("asi", DeviceRegistry.class).get();
		registry.afterPropertiesSet();
		assertEquals(java.util.Set.of("asi-drone-001"), registry.activeKeys().keySet());
	}

	// ---- C1: public key served even when only the private key is configured ----------------------------------
	@Test
	void publicKeyIsDerivedFromThePrivateKeyAndMismatchesFailFast() throws Exception {
		KeyPair pair = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
		String privateKey = Base64.getEncoder().encodeToString(pair.getPrivate().getEncoded());
		MissionSigningService derived = new MissionSigningService(privateKey, hmac(), "k1", "", new ObjectMapper());
		assertEquals(Base64.getEncoder().encodeToString(pair.getPublic().getEncoded()), derived.publicKey().get("publicKey"));
		MissionSigningService matching = new MissionSigningService(privateKey, hmac(), "k1", Base64.getEncoder().encodeToString(pair.getPublic().getEncoded()), new ObjectMapper());
		assertEquals("Ed25519", matching.publicKey().get("algorithm"));
		String otherPublic = Base64.getEncoder().encodeToString(KeyPairGenerator.getInstance("Ed25519").generateKeyPair().getPublic().getEncoded());
		assertThrows(IllegalStateException.class, () -> new MissionSigningService(privateKey, hmac(), "k1", otherPublic, new ObjectMapper()));
	}

	// ---- C2: signed assignment (aircraft, version, expiry) and signed commands in sync ------------------------
	@Test
	@SuppressWarnings("unchecked")
	void syncCarriesVerifiableAssignmentsAndCommandAuthorisations() throws Exception {
		KeyPair pair = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
		MissionSigningService signing = new MissionSigningService(Base64.getEncoder().encodeToString(pair.getPrivate().getEncoded()), hmac(), "k1", "", new ObjectMapper());
		signing.setAssignmentTtl(java.time.Duration.ofHours(2));
		UUID missionId = UUID.randomUUID(), commandId = UUID.randomUUID();
		String manifest = "{\"missionId\":\"" + missionId + "\",\"schemaVersion\":1}";
		Instant assignedAt = Instant.parse("2026-12-05T08:00:00Z");
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		when(jdbc.query(contains("FROM missions m JOIN mission_assignments a ON a.mission_id=m.id WHERE a.aircraft_id=? AND m.status='submitted'"), any(RowMapper.class), any()))
			.thenAnswer(invocation -> List.of(((RowMapper<Object>) invocation.getArgument(1)).mapRow(missionRow(missionId, manifest, assignedAt), 0)));
		when(jdbc.query(contains("FROM commands WHERE aircraft_id=?"), any(RowMapper.class), any()))
			.thenAnswer(invocation -> List.of(((RowMapper<Object>) invocation.getArgument(1)).mapRow(commandRow(commandId, missionId), 0)));
		MissionController controller = new MissionController(jdbc, new ObjectMapper(), signing, registry());
		Map<String, Object> body = controller.sync(auth(), null).getBody();
		Map<String, Object> mission = ((List<Map<String, Object>>) body.get("missions")).getFirst();
		Map<String, Object> assignment = (Map<String, Object>) mission.get("assignment");
		assertTrue(verifies(pair, (String) assignment.get("document"), (String) assignment.get("signature")));
		Map<String, Object> document = new ObjectMapper().readValue((String) assignment.get("document"), Map.class);
		assertEquals(AIRCRAFT, document.get("aircraftId")); assertEquals(missionId.toString(), document.get("missionId"));
		assertEquals(5, ((Number) document.get("missionVersion")).intValue());
		assertEquals("2026-12-05T10:00:00Z", document.get("expiresAt"));
		assertEquals(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(manifest.getBytes(StandardCharsets.UTF_8))), document.get("manifestSha256"));
		Map<String, Object> command = ((List<Map<String, Object>>) body.get("commands")).getFirst();
		Map<String, Object> authorisation = (Map<String, Object>) command.get("authorization");
		// Commands are signed with the separate command key, never the mission key.
		assertTrue(!verifies(pair, (String) authorisation.get("document"), (String) authorisation.get("signature")));
		assertEquals("k1-cmd", authorisation.get("keyId"));
		assertTrue(verifies(commandPublicKey(signing), (String) authorisation.get("document"), (String) authorisation.get("signature")));
		assertTrue(((String) authorisation.get("document")).contains("\"commandType\":\"rtl\""));
		// Deterministic: a second sync yields the same ETag, so If-None-Match keeps working.
		assertEquals(304, controller.sync(auth(), controller.sync(auth(), null).getHeaders().getETag()).getStatusCode().value());
	}

	@Test
	@SuppressWarnings("unchecked")
	void syncWithoutSigningKeysSendsNoAuthorisationRatherThanFailing() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		MissionController controller = new MissionController(jdbc, new ObjectMapper(), mock(MissionSigningService.class), registry());
		assertNotNull(controller.sync(auth(), null).getBody());
	}

	// ---- Ack: repeated failure reports must not create duplicate events -------------------------------------
	@Test
	void repeatedMissionFailureReportsAreIdempotent() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		DroneController controller = new DroneController(jdbc, registry(), mock(TelemetrySocketHandler.class));
		UUID missionId = UUID.randomUUID();
		controller.acknowledge(new AircraftAckRequest(null, null, null, null, null, List.of(new AircraftAckRequest.MissionLoadFailure(missionId, "bad_signature"))), auth());
		verify(jdbc).update(org.mockito.ArgumentMatchers.argThat((String sql) -> sql.contains("NOT EXISTS (SELECT 1 FROM mission_events WHERE mission_id=? AND event_text=? AND source='aircraft')")),
			any(Object[].class));
	}

	// ---- C3: 429 tells the aircraft when to retry ----------------------------------------------------------
	@Test
	void rateLimitedDeviceRequestCarriesRetryAfter() throws Exception {
		byte[] key = new byte[32]; key[1] = 3;
		DeviceRegistry registry = new DeviceRegistry(); DeviceRegistry.Device device = new DeviceRegistry.Device();
		device.setId(AIRCRAFT); device.setHmacKeyBase64(Base64.getEncoder().encodeToString(key));
		registry.setDevices(List.of(device)); registry.afterPropertiesSet();
		JdbcTemplate jdbc = mock(JdbcTemplate.class); // update() returns 0: the rate-limit window is full
		DeviceAuthenticationFilter filter = new DeviceAuthenticationFilter(registry, jdbc);
		String ts = String.valueOf(Instant.now().getEpochSecond()), nonce = "nonce_0123456789abcdef";
		MockHttpServletRequest request = new MockHttpServletRequest("GET", "/api/v1/missions/sync");
		javax.crypto.Mac mac = javax.crypto.Mac.getInstance("HmacSHA256"); mac.init(new javax.crypto.spec.SecretKeySpec(key, "HmacSHA256"));
		String signature = Base64.getEncoder().encodeToString(mac.doFinal((ts + "\n" + nonce + "\nGET\n/api/v1/missions/sync\n\n").getBytes(StandardCharsets.UTF_8)));
		request.addHeader("X-Device-Id", AIRCRAFT); request.addHeader("X-Device-Timestamp", ts); request.addHeader("X-Device-Nonce", nonce); request.addHeader("X-Device-Signature", signature);
		MockHttpServletResponse response = new MockHttpServletResponse();
		filter.doFilter(request, response, (req, res) -> { throw new AssertionError("must not reach the controller"); });
		assertEquals(429, response.getStatus());
		int retryAfter = Integer.parseInt(response.getHeader("Retry-After"));
		assertTrue(retryAfter >= 1 && retryAfter <= 60, "Retry-After=" + retryAfter);
	}

	// ---- Stage 6: key purpose separation and abort -------------------------------------------------------
	@Test
	@SuppressWarnings("unchecked")
	void commandKeyIsSeparateFromTheMissionKeyAndPublishedWithItsPurpose() throws Exception {
		KeyPair pair = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
		String privateKey = Base64.getEncoder().encodeToString(pair.getPrivate().getEncoded());
		MissionSigningService derived = new MissionSigningService(privateKey, hmac(), "k1", "", new ObjectMapper());
		List<Map<String, Object>> keys = (List<Map<String, Object>>) derived.publicKey().get("keys");
		assertEquals(List.of("mission", "command"), keys.stream().map(k -> k.get("purpose")).toList());
		assertEquals("k1-cmd", keys.get(1).get("keyId"));
		assertTrue(!keys.get(0).get("publicKey").equals(keys.get(1).get("publicKey")));
		assertEquals("mission", derived.publicKey().get("purpose")); // unchanged top-level contract + purpose
		// An explicitly provisioned command key is used as-is.
		KeyPair commandPair = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
		MissionSigningService configured = new MissionSigningService(privateKey, hmac(), "k1", "", new ObjectMapper());
		configured.setCommandPrivateKey(Base64.getEncoder().encodeToString(commandPair.getPrivate().getEncoded()));
		configured.setCommandKeyId("cmd-2026");
		var signed = configured.signCommandDocument(Map.of("type", "asi.command"));
		assertEquals("cmd-2026", signed.keyId());
		assertTrue(verifies(commandPair, signed.json(), signed.signatureBase64()));
		// Re-using the mission key or key id for commands is refused.
		MissionSigningService sameKey = new MissionSigningService(privateKey, hmac(), "k1", "", new ObjectMapper());
		sameKey.setCommandPrivateKey(privateKey); sameKey.setCommandKeyId("other");
		assertThrows(IllegalStateException.class, sameKey::canSignCommands);
		MissionSigningService sameId = new MissionSigningService(privateKey, hmac(), "k1", "", new ObjectMapper());
		sameId.setCommandKeyId("k1");
		assertThrows(IllegalStateException.class, sameId::canSignCommands);
	}

	@Test
	void acknowledgedAbortEndsTheMissionWithoutALoadedReport() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		UUID commandId = UUID.randomUUID(), missionId = UUID.randomUUID();
		when(jdbc.query(contains("FROM commands WHERE id=? AND aircraft_id=? AND command_status='delivered'"), any(RowMapper.class), any(Object[].class)))
			.thenReturn(List.of(Map.of("missionId", missionId, "type", "abort")));
		DroneController controller = new DroneController(jdbc, registry(), mock(TelemetrySocketHandler.class));
		controller.acknowledge(new AircraftAckRequest(null, List.of(commandId), null, null, null, null), auth());
		verify(jdbc).update(org.mockito.ArgumentMatchers.argThat((String sql) -> sql.startsWith("UPDATE missions SET status=?") && !sql.contains("loaded_at IS NOT NULL")),
			any(Object[].class));
	}

	// ---- helpers -------------------------------------------------------------------------------------------
	private static KeyPair commandPublicKey(MissionSigningService signing) throws Exception {
		@SuppressWarnings("unchecked")
		List<Map<String, Object>> keys = (List<Map<String, Object>>) signing.publicKey().get("keys");
		byte[] spki = Base64.getDecoder().decode((String) keys.get(1).get("publicKey"));
		return new KeyPair(KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(spki)), null);
	}

	private static boolean verifies(KeyPair pair, String document, String signature) throws Exception {
		Signature verifier = Signature.getInstance("Ed25519");
		verifier.initVerify(KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(pair.getPublic().getEncoded())));
		verifier.update(document.getBytes(StandardCharsets.UTF_8));
		return verifier.verify(Base64.getDecoder().decode(signature));
	}

	private static java.sql.ResultSet missionRow(UUID id, String manifest, Instant assignedAt) throws Exception {
		java.sql.ResultSet rs = mock(java.sql.ResultSet.class);
		when(rs.getObject("id", UUID.class)).thenReturn(id); when(rs.getString("manifest_json")).thenReturn(manifest);
		when(rs.getBytes("manifest_signature")).thenReturn(new byte[64]); when(rs.getBytes("manifest_hmac")).thenReturn(new byte[32]);
		when(rs.getString("signature_key_id")).thenReturn("k1"); when(rs.getLong("version")).thenReturn(5L);
		when(rs.getTimestamp("assigned_at")).thenReturn(java.sql.Timestamp.from(assignedAt));
		return rs;
	}

	private static java.sql.ResultSet commandRow(UUID id, UUID missionId) throws Exception {
		java.sql.ResultSet rs = mock(java.sql.ResultSet.class);
		when(rs.getObject("id", UUID.class)).thenReturn(id); when(rs.getObject("mission_id", UUID.class)).thenReturn(missionId);
		when(rs.getString("command_type")).thenReturn("rtl"); when(rs.getString("command_status")).thenReturn("queued"); when(rs.getInt("priority")).thenReturn(10);
		when(rs.getTimestamp("created_at")).thenReturn(java.sql.Timestamp.from(Instant.parse("2026-12-05T08:00:00Z")));
		when(rs.getTimestamp("expires_at")).thenReturn(java.sql.Timestamp.from(Instant.parse("2026-12-05T08:00:30Z")));
		return rs;
	}

	private static String hmac() { return Base64.getEncoder().encodeToString(new byte[32]); }

	private static Authentication auth() {
		Authentication authentication = mock(Authentication.class); when(authentication.getName()).thenReturn(AIRCRAFT); return authentication;
	}

	private static DeviceRegistry registry() {
		DeviceRegistry registry = new DeviceRegistry(); DeviceRegistry.Device device = new DeviceRegistry.Device();
		device.setId(AIRCRAFT); device.setHmacKeyBase64(Base64.getEncoder().encodeToString(new byte[32]));
		registry.setDevices(List.of(device)); registry.afterPropertiesSet(); return registry;
	}

	@org.junit.jupiter.api.Test
	void aircraftFailsafeFlagsAreAJsonArrayNotADriverObject() {
		assertEquals(java.util.List.of("battery_low", "rc_lost"),
			com.asi.asi_backend.api.AircraftController.failsafeFlags("[\"battery_low\", \"rc_lost\"]"));
		assertEquals(java.util.List.of(), com.asi.asi_backend.api.AircraftController.failsafeFlags(null));
		assertEquals(java.util.List.of(), com.asi.asi_backend.api.AircraftController.failsafeFlags("{\"x\":1}"));
		assertEquals(java.util.List.of(), com.asi.asi_backend.api.AircraftController.failsafeFlags("not json"));
	}

	@org.junit.jupiter.api.Test
	void streamTicketBindsAPostgresCompatibleTimestamp() {
		// H2 accepts java.time.Instant but the PostgreSQL driver does not (live defect found in
		// Stage 7: every ticket failed with 500). Assert the bound type, not just success.
		org.springframework.jdbc.core.JdbcTemplate jdbc = org.mockito.Mockito.mock(org.springframework.jdbc.core.JdbcTemplate.class);
		org.mockito.Mockito.when(jdbc.queryForObject(org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.eq(Integer.class), org.mockito.ArgumentMatchers.any(Object[].class))).thenReturn(1);
		java.util.UUID mission = java.util.UUID.randomUUID();
		var issued = new com.asi.asi_backend.realtime.StreamTicketService(jdbc).issue(java.util.UUID.randomUUID(), mission);
		assertEquals(30, issued.expiresIn());
		org.mockito.ArgumentCaptor<Object> args = org.mockito.ArgumentCaptor.forClass(Object.class);
		org.mockito.Mockito.verify(jdbc).update(org.mockito.ArgumentMatchers.startsWith("INSERT INTO stream_tickets"), args.capture(), args.capture(), args.capture());
		assertEquals(mission, args.getAllValues().get(1));
		assertTrue(args.getAllValues().get(2) instanceof java.time.OffsetDateTime, "expires_at must be OffsetDateTime");
	}
}
