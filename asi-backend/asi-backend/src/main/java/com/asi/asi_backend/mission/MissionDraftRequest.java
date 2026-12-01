package com.asi.asi_backend.mission;

import java.util.List;

import jakarta.validation.Valid;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

public record MissionDraftRequest(
	@NotNull @Size(min = 3, max = 500) List<@Valid Coordinate> polygon,
	@NotNull @Size(max = 5000) List<@Valid Waypoint> waypoints,
	@NotNull @Valid Params params) {
	public record Coordinate(@DecimalMin("-90.0") @DecimalMax("90.0") @NotNull Double lat,
		@DecimalMin("-180.0") @DecimalMax("180.0") @NotNull Double lng) { }
	public record Waypoint(@NotNull @Size(min = 1, max = 64) String id,
		@DecimalMin("-90.0") @DecimalMax("90.0") @NotNull Double lat,
		@DecimalMin("-180.0") @DecimalMax("180.0") @NotNull Double lng,
		@DecimalMin("10.0") @DecimalMax("120.0") @NotNull Double altitude,
		@DecimalMin("0.1") @DecimalMax("50.0") @NotNull Double speed,
		@DecimalMin("0.0") @DecimalMax("3600.0") @NotNull Double loiter,
		@DecimalMin("100.0") @DecimalMax("6000.0") @NotNull Double rfStartMHz,
		@DecimalMin("100.0") @DecimalMax("6000.0") @NotNull Double rfEndMHz) { }
	public record Params(@DecimalMin("1.0") @DecimalMax("5000.0") @NotNull Double spacing,
		@DecimalMin("10.0") @DecimalMax("120.0") @NotNull Double altitude,
		@DecimalMin("0.1") @DecimalMax("50.0") @NotNull Double speed,
		@DecimalMin("0.0") @DecimalMax("3600.0") @NotNull Double loiter,
		@DecimalMin("100.0") @DecimalMax("6000.0") @NotNull Double rfStartMHz,
		@DecimalMin("100.0") @DecimalMax("6000.0") @NotNull Double rfEndMHz) { }
}
