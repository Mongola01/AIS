package com.asi.asi_backend.report;

import java.util.Base64;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

@Service
public class ReportIntegrityService {
	private final byte[] key;
	private final ObjectMapper mapper;
	public ReportIntegrityService(@Value("${asi.report.hmac-key-base64:}") String keyBase64, ObjectMapper mapper) {
		this.mapper = mapper;
		try { key = keyBase64.isBlank() ? new byte[0] : Base64.getDecoder().decode(keyBase64); }
		catch (IllegalArgumentException ex) { throw new IllegalStateException("Report HMAC key is invalid."); }
		if (key.length != 0 && key.length < 32) throw new IllegalStateException("Report HMAC key must be at least 256 bits.");
	}
	public boolean ready() { return key.length >= 32; }
	public String sign(Object report) {
		if (!ready()) throw new IllegalStateException("Report integrity key is not configured.");
		try {
			Mac mac = Mac.getInstance("HmacSHA256"); mac.init(new SecretKeySpec(key, "HmacSHA256"));
			mac.update("ASI-AIHS-REPORT-v1\n".getBytes(java.nio.charset.StandardCharsets.UTF_8));
			return Base64.getEncoder().encodeToString(mac.doFinal(mapper.writeValueAsBytes(report)));
		} catch (Exception ex) { throw new IllegalStateException("Report signing failed.", ex); }
	}
}
