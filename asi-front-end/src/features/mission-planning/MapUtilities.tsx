import { useState, type FormEvent } from 'react';
import { Circle, CircleMarker, Marker, ScaleControl, Tooltip, useMap, useMapEvents } from 'react-leaflet';
import { api, type PlaceSearchResult } from '../../services/api';
import { useAuthStore } from '../../store/authStore';
import { isValidLatLng } from '../../utils/geo';

export function MapUtilities() {
  const map = useMap();
  const token = useAuthStore((s) => s.accessToken);
  const [cursor, setCursor] = useState<[number, number] | null>(null);
  const [location, setLocation] = useState<{ lat: number; lng: number; accuracy: number; updatedAt: number } | null>(null);
  const [message, setMessage] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PlaceSearchResult[]>([]);
  const [selectedPlace, setSelectedPlace] = useState<PlaceSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  useMapEvents({ mousemove: (event) => setCursor([event.latlng.lat, event.latlng.lng]) });

  const locate = () => {
    if (!navigator.geolocation) { setMessage('This browser does not provide device location.'); return; }
    setMessage('Requesting your location…');
    navigator.geolocation.getCurrentPosition((position) => {
      const next = { lat: position.coords.latitude, lng: position.coords.longitude, accuracy: position.coords.accuracy, updatedAt: position.timestamp };
      setLocation(next);
      map.setView([next.lat, next.lng], Math.max(map.getZoom(), 15));
      setMessage(`Your location is shown in this browser only · ±${Math.round(next.accuracy)} m · ${new Date(next.updatedAt).toLocaleTimeString()}`);
    }, (error) => {
      const reason = error.code === error.PERMISSION_DENIED ? 'Location permission was denied.' : error.code === error.TIMEOUT ? 'Location request timed out.' : 'Device location is unavailable.';
      setMessage(reason);
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 });
  };

  const search = async (event: FormEvent) => {
    event.preventDefault();
    const term = query.trim();
    if (!term) { setMessage('Enter a place name or coordinates as latitude, longitude.'); return; }
    const coordinates = term.split(',').map((value) => Number(value.trim()));
    if (coordinates.length === 2 && coordinates.every(Number.isFinite) && isValidLatLng({ lat: coordinates[0], lng: coordinates[1] })) {
      setResults([]);
      choose({ id: `coordinates-${coordinates[0]}-${coordinates[1]}`, label: `Coordinates ${coordinates[0]}, ${coordinates[1]}`, lat: coordinates[0], lng: coordinates[1], attribution: 'WGS 84 coordinates' });
      return;
    }
    if (!token) { setMessage('Sign in to search for places.'); return; }
    setSearching(true); setMessage('Searching places…'); setResults([]);
    try {
      const found = await api.searchPlaces(term, token);
      setResults(found);
      setMessage(found.length ? `${found.length} place result${found.length === 1 ? '' : 's'} · © OpenStreetMap contributors` : 'No matching places. Try a more specific name or enter coordinates.');
    } catch (error) {
      setMessage(error instanceof Error ? `Place search unavailable: ${error.message}` : 'Place search is unavailable.');
    } finally { setSearching(false); }
  };

  const choose = (place: PlaceSearchResult) => {
    setResults([]);
    setSelectedPlace(place);
    map.flyTo([place.lat, place.lng], Math.max(map.getZoom(), 14));
    setMessage(`${place.label} · ${place.lat.toFixed(5)}, ${place.lng.toFixed(5)} · ${place.attribution}`);
  };

  const toggleFullscreen = async () => {
    const target = map.getContainer().closest('.mapwrap') as HTMLElement | null;
    if (!target) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await target.requestFullscreen();
      window.setTimeout(() => map.invalidateSize(), 100);
    } catch { setMessage('Full-screen mode is unavailable in this browser.'); }
  };

  return <>
    <ScaleControl position="bottomright" />
    {location ? <><Circle center={[location.lat, location.lng]} radius={location.accuracy} pathOptions={{ color: '#60A5FA', fillColor: '#60A5FA', fillOpacity: 0.08, weight: 1 }} />
      <CircleMarker center={[location.lat, location.lng]} radius={6} pathOptions={{ color: '#fff', fillColor: '#2563EB', fillOpacity: 1, weight: 2 }} /></> : null}
    {selectedPlace ? <Marker position={[selectedPlace.lat, selectedPlace.lng]}><Tooltip permanent>{selectedPlace.label}</Tooltip></Marker> : null}
    <div className="map-tools" role="group" aria-label="Map tools">
      <form className="map-search" onSubmit={(event) => { void search(event); }} role="search">
        <label className="sr-only" htmlFor="map-place-search">Search place or coordinates</label>
        <input id="map-place-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Place or lat, lng" maxLength={150} />
        <button className="btn small" type="submit" disabled={searching}>{searching ? 'Searching…' : 'Search'}</button>
        {results.length ? <ul className="map-search-results" aria-label="Place search results">{results.map((place) => <li key={place.id}>
          <button type="button" onClick={() => choose(place)}>{place.label}</button></li>)}</ul> : null}
      </form>
      <button className="btn small" type="button" onClick={locate}>Show my location</button>
      <button className="btn small" type="button" onClick={() => { void toggleFullscreen(); }}>Full screen</button>
      {location ? <button className="btn small" type="button" onClick={() => { setLocation(null); setMessage('Your browser location was removed from this map.'); }}>Clear location</button> : null}
    </div>
    <div className="map-coordinates" aria-live="polite">{cursor ? `${cursor[0].toFixed(5)}, ${cursor[1].toFixed(5)}` : 'Move pointer for coordinates'}</div>
    {message ? <div className="map-location-status" role="status">{message}</div> : null}
  </>;
}
