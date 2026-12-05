package com.asi.asi_backend.geocoding;

import java.util.List;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import io.swagger.v3.oas.annotations.tags.Tag;

@RestController
@RequestMapping("/api/v1/places")
@Validated
@Tag(name = "Place search", description = "Operator-initiated place search; separate from aircraft route planning")
@SecurityRequirement(name = "OperatorBearer")
public class GeocodingController {
	private final GeocodingProvider provider;
	public GeocodingController(GeocodingProvider provider) { this.provider = provider; }

	@GetMapping("/search")
	@Operation(summary = "Search for a place name")
	public List<PlaceSearchResult> search(@RequestParam @NotBlank @Size(max = 150) String q) {
		return provider.search(q);
	}
}
