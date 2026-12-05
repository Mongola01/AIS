"""Signed mission manifest schema, mirrored from the backend source.

Manifest (``MissionSigningService.sign``, schema version 1), Jackson-serialised with keys
in sorted order::

    {"geofenceVersion": str, "issuedAt": ISO-8601 instant, "missionId": UUID,
     "payload": MissionDraftRequest, "schemaVersion": 1}

``payload`` mirrors ``mission/MissionDraftRequest.java`` including its bounds. Unknown keys
are rejected at every level, the same as the backend's ``fail-on-unknown-properties``.
The manifest carries no aircraft identity, version or expiry (see the Stage 4 handover).
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictFloat, StrictInt

SUPPORTED_SCHEMA_VERSION = 1

Number = StrictFloat | StrictInt


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Coordinate(_Strict):
    lat: Number = Field(ge=-90, le=90)
    lng: Number = Field(ge=-180, le=180)


class Waypoint(_Strict):
    id: str = Field(min_length=1, max_length=64)
    lat: Number = Field(ge=-90, le=90)
    lng: Number = Field(ge=-180, le=180)
    altitude: Number = Field(ge=10, le=120)  # AGL, metres (DEVICE_API.md)
    speed: Number = Field(ge=0.1, le=50)
    loiter: Number = Field(ge=0, le=3600)
    rfStartMHz: Number = Field(ge=100, le=6000)
    rfEndMHz: Number = Field(ge=100, le=6000)


class Params(_Strict):
    spacing: Number = Field(ge=1, le=5000)
    altitude: Number = Field(ge=10, le=120)
    speed: Number = Field(ge=0.1, le=50)
    loiter: Number = Field(ge=0, le=3600)
    rfStartMHz: Number = Field(ge=100, le=6000)
    rfEndMHz: Number = Field(ge=100, le=6000)


class MissionPayload(_Strict):
    polygon: list[Coordinate] = Field(min_length=3, max_length=500)
    waypoints: list[Waypoint] = Field(max_length=5000)
    params: Params


class Manifest(_Strict):
    geofenceVersion: str = Field(min_length=1, max_length=256)
    issuedAt: datetime
    missionId: UUID
    payload: MissionPayload
    schemaVersion: Literal[1]
