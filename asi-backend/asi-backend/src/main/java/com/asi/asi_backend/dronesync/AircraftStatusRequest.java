package com.asi.asi_backend.dronesync;

import java.util.List;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

public record AircraftStatusRequest(@NotNull String linkState, Boolean armed,
	@Size(max = 64) String flightMode, @Size(max = 32) String gpsFix, Boolean batteryHealthy,
	@Size(max = 32) List<@Size(max = 64) String> failsafeFlags) { }
