package com.asi.asi_backend.realtime;

import java.util.UUID;

import jakarta.validation.constraints.NotNull;

public record StreamTicketRequest(@NotNull UUID missionId) { }
