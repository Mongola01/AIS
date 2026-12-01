package com.asi.asi_backend.identity;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

public record LoginRequest(
	@NotBlank @Size(min = 2, max = 40) @Pattern(regexp = "[\\p{L}\\p{N} .'-]+") String username,
	@NotBlank @Size(max = 72) String password,
	@NotBlank @Pattern(regexp = "[0-9]{6}") String code
) { }
