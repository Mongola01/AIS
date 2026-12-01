export interface MapProvider {
  id: string;
  name: string;
  url: string;
  attribution: string;
  maxZoom: number;
}

const env = import.meta.env;

export const MAP_PROVIDERS: MapProvider[] = [
  {
    id: 'dark',
    name: 'Voyager · CARTO',
    url: env.VITE_MAP_CARTO_RASTER_URL ?? 'https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
    maxZoom: 20,
  },
  {
    id: 'street',
    name: 'Street · OpenStreetMap',
    url: env.VITE_MAP_STREET_URL ?? 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: env.VITE_MAP_STREET_ATTRIBUTION ?? '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
    maxZoom: Number(env.VITE_MAP_STREET_MAX_ZOOM ?? 19),
  },
  {
    id: 'satellite',
    name: 'Satellite · Esri',
    url: env.VITE_MAP_SATELLITE_URL ?? 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: env.VITE_MAP_SATELLITE_ATTRIBUTION ?? 'Tiles &copy; Esri',
    maxZoom: Number(env.VITE_MAP_SATELLITE_MAX_ZOOM ?? 19),
  },
];

export const DEFAULT_MAP_PROVIDER = env.VITE_MAP_DEFAULT_PROVIDER === 'satellite' || env.VITE_MAP_DEFAULT_PROVIDER === 'street'
  ? env.VITE_MAP_DEFAULT_PROVIDER
  : 'dark';
