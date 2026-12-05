package com.asi.asi_backend.geofence;

import java.util.List;
import jakarta.validation.Valid;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

public record GeofenceRequest(@NotBlank @Size(max = 120) String name,
	@NotNull String type, @NotNull String shape, @Size(max = 250) List<@Valid Point> points,
	@Valid Point center, @DecimalMin("1.0") @DecimalMax("1000000.0") Double radiusM,
	@DecimalMin("0.0") @DecimalMax("10000.0") @NotNull Double maxAltM,
	@NotBlank @Size(max = 120) String sourceAuthority,
	@NotBlank @Size(max = 64) String sourceVersion) {
	public record Point(@DecimalMin("-90.0") @DecimalMax("90.0") @NotNull Double lat,
		@DecimalMin("-180.0") @DecimalMax("180.0") @NotNull Double lng) { }

	/** Reference zones (administrative boundaries) are informational: never authoritative, never used in validation. */
	public boolean isReference() { return "reference".equals(type); }

	public void validateGeometry() {
		if (!type.equals("authorized") && !type.equals("restricted") && !type.equals("reference")) throw new IllegalArgumentException("Invalid geofence type.");
		if (shape.equals("polygon")) {
			if (points == null || points.size() < 3 || points.contains(null) || center != null || radiusM != null) throw new IllegalArgumentException("Invalid polygon geometry.");
		} else if (shape.equals("circle")) {
			if (center == null || radiusM == null || points != null) throw new IllegalArgumentException("Invalid circle geometry.");
		} else throw new IllegalArgumentException("Invalid geofence shape.");
	}
}
