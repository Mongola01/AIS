package com.asi.asi_backend.telemetry;

import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

public final class ManualDetectionRequests {
	private ManualDetectionRequests() { }

	public record Radio(@NotNull @DecimalMin("100") @DecimalMax("6000") Double freqMHz,
		@NotNull @DecimalMin("-160") @DecimalMax("30") Double dbm,
		@NotNull @DecimalMin("-90") @DecimalMax("90") Double lat,
		@NotNull @DecimalMin("-180") @DecimalMax("180") Double lng,
		@NotNull @DecimalMin("946684800000") Long t,
		@NotNull @DecimalMin("0") @DecimalMax("1") Double confidence,
		@NotBlank @Size(max = 120) String classification) { }

	public record Camera(@NotBlank @Pattern(regexp = "Human|Antenna|Obstacle|Structure|Radio equipment") String label,
		@NotNull @DecimalMin("0") @DecimalMax("1") Double confidence,
		@NotNull @DecimalMin("-90") @DecimalMax("90") Double lat,
		@NotNull @DecimalMin("-180") @DecimalMax("180") Double lng,
		@NotNull @DecimalMin("946684800000") Long t) { }
}
