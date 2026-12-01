package com.asi.asi_backend.signing;

import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/signing")
public class SigningKeyController {
	private final MissionSigningService signing;
	public SigningKeyController(MissionSigningService signing) { this.signing = signing; }
	@GetMapping("/keys")
	public Map<String, String> keys() { return signing.publicKey(); }
}
