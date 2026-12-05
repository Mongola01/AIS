import type { GeofenceResponse } from '../services/api';

/**
 * Map styling for backend geofences. Reference zones (administrative boundaries such as Malawi districts) are drawn
 * as thin, unfilled outlines so they read as context, never as airspace an aircraft may or may not enter.
 */
export function geofenceStyle(zone: Pick<GeofenceResponse, 'type' | 'authoritative'>, scale = 1) {
  if (zone.type === 'reference') return { color: '#6f4aa8', weight: 1.5, dashArray: '5 4', fillOpacity: 0, interactive: true };
  return {
    color: zone.type === 'restricted' ? '#c4314b' : '#1f8a4c',
    weight: (zone.authoritative ? 2 : 1) * scale,
    dashArray: zone.authoritative ? undefined : '6 5',
    fillOpacity: 0.1 * scale,
  };
}

export function geofenceLabel(zone: GeofenceResponse) {
  if (zone.type === 'reference') return `${zone.name} · REFERENCE BOUNDARY (not airspace) · ${zone.sourceAuthority} ${zone.sourceVersion}`;
  return `${zone.name} · ${zone.type.toUpperCase()} · ${zone.authoritative ? 'AUTHORITATIVE' : 'NON-AUTHORITATIVE'} · ${zone.sourceAuthority} ${zone.sourceVersion}`;
}

export const GEOFENCE_TYPE_LABEL: Record<GeofenceResponse['type'], string> = {
  authorized: 'Authorised', restricted: 'Restricted', reference: 'Reference',
};
