/**
 * Interactive Global Map & Great Circle Arc Visualizer
 * Powered by Leaflet & Geodesic Arc Math
 */
import { AIRPORTS, getAirport, getGreatCircleArc } from '../data/airports.js';
import { AIRLINES } from '../data/aircraft.js';
import { escapeHtml } from './sanitize.js';
import { getFlightYear } from './parser.js';

export class FlightMap {
  constructor(containerId) {
    this.containerId = containerId;
    this.map = null;
    this.tileLayer = null;
    this.labelLayer = null;
    this.routeLayerGroup = null;
    this.airportLayerGroup = null;
    this.currentTheme = 'dark';
    this.currentBasemap = 'dark'; // 'dark', 'light', 'osm'
    this.routeColorMode = 'airline'; // 'airline', 'cyan', 'frequency'
    this.airportMetricMode = 'detailed'; // 'detailed', 'departures'
    this.activeFilter = {
      year: 'all',
      airline: 'all',
      aircraft: 'all',
      search: ''
    };
    this.flights = [];
    this.isInitialized = false;
  }

  init(initialTheme = 'dark') {
    const container = document.getElementById(this.containerId);
    if (this.isInitialized || !container) return;
    this.currentTheme = initialTheme;
    this.currentBasemap = initialTheme === 'light' ? 'light' : 'dark';

    if (typeof L === 'undefined') {
      console.warn('Leaflet library (L) is not available yet; rendering offline map notice.');
      container.innerHTML = `
        <div class="map-offline-fallback">
          <div class="map-offline-card">
            <div class="map-offline-icon">🗺️</div>
            <h3>Map Tiles Unavailable</h3>
            <p>The interactive map library couldn't load (you may be offline or on a restricted network). All your flights, analytics, and tools still work normally.</p>
            <button class="btn btn-secondary btn-sm mt-3" onclick="window.location.reload()">🔄 Retry Map</button>
          </div>
        </div>
      `;
      return;
    }

    // Clear any offline fallback markup before Leaflet mounts
    container.innerHTML = '';

    // Initialize Leaflet map with bounded global view and fractional zoom support
    this.map = L.map(this.containerId, {
      center: [25, 0],
      zoom: 2.25,
      minZoom: 2,
      maxZoom: 12,
      zoomSnap: 0.25,
      zoomDelta: 0.5,
      maxBounds: [[-85, -180], [85, 180]],
      maxBoundsViscosity: 0.85,
      worldCopyJump: false,
      zoomControl: false,
      attributionControl: false
    });

    // Subtle attribution control (respects Esri & OpenStreetMap license terms)
    L.control.attribution({ position: 'bottomleft', prefix: false }).addTo(this.map);

    // Mount primary basemap (Esri World Dark/Light Gray Canvas with automatic OSM fallback)
    this.mountBasemapLayers(this.currentBasemap);

    // Zoom control at bottom right
    L.control.zoom({ position: 'bottomright' }).addTo(this.map);

    // Layer groups for clean updates
    this.routeLayerGroup = L.layerGroup().addTo(this.map);
    this.airportLayerGroup = L.layerGroup().addTo(this.map);

    this.isInitialized = true;
    this._wasCompact = window.innerWidth <= 768;
    
    // Invalidate size on window resize and re-render if crossing mobile/desktop breakpoint
    window.addEventListener('resize', () => {
      if (!this.map) return;
      this.map.invalidateSize();
      const nowCompact = window.innerWidth <= 768;
      if (nowCompact !== this._wasCompact) {
        this._wasCompact = nowCompact;
        this.render();
      }
    });
  }

  getBasemapConfig(basemap) {
    switch (basemap) {
      case 'light':
        return {
          baseUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
          labelUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
          maxZoom: 16,
          attribution: 'Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ'
        };
      case 'osm':
        return {
          baseUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
          labelUrl: null,
          maxZoom: 19,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
        };
      case 'dark':
      default:
        return {
          baseUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
          labelUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
          maxZoom: 16,
          attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, FAO, NOAA, USGS'
        };
    }
  }

  mountBasemapLayers(basemap) {
    if (!this.map) return;

    if (this.tileLayer) {
      this.map.removeLayer(this.tileLayer);
      this.tileLayer = null;
    }
    if (this.labelLayer) {
      this.map.removeLayer(this.labelLayer);
      this.labelLayer = null;
    }

    const cfg = this.getBasemapConfig(basemap);
    const tileBounds = [[-85, -180], [85, 180]];

    this.tileErrorCount = 0;
    this.tileLayer = L.tileLayer(cfg.baseUrl, {
      maxZoom: cfg.maxZoom,
      noWrap: true,
      bounds: tileBounds,
      attribution: cfg.attribution
    }).addTo(this.map);

    // Automatic fallback to OpenStreetMap if Esri tiles fail repeatedly
    this.tileLayer.on('tileerror', () => {
      this.tileErrorCount++;
      if (this.tileErrorCount === 4 && this.currentBasemap !== 'osm') {
        console.warn('Primary basemap tiles failed; falling back to OpenStreetMap tiles.');
        this.setBasemap('osm');
      }
    });

    // Optional reference label overlay for Esri Dark/Light Gray Canvas
    if (cfg.labelUrl) {
      this.labelLayer = L.tileLayer(cfg.labelUrl, {
        maxZoom: cfg.maxZoom,
        noWrap: true,
        bounds: tileBounds,
        opacity: 0.85,
        pane: 'tilePane'
      }).addTo(this.map);
    }

    // Apply dark CSS tile filter only when rendering OSM fallback in dark theme
    const container = this.map.getContainer();
    if (container) {
      container.classList.toggle('osm-dark-tiles', basemap === 'osm' && this.currentTheme === 'dark');
    }
  }

  setTheme(theme) {
    this.currentTheme = theme;
    this.currentBasemap = theme === 'light' ? 'light' : 'dark';
    if (!this.map) return;

    this.mountBasemapLayers(this.currentBasemap);
    this.render();
  }

  setBasemap(basemap) {
    this.currentBasemap = basemap;
    if (!this.map) return;
    this.mountBasemapLayers(basemap);
  }

  setRouteColorMode(mode) {
    this.routeColorMode = mode;
    this.render();
  }

  setAirportMetricMode(mode) {
    this.airportMetricMode = mode;
    this.render();
  }

  setFlights(flights) {
    this.flights = flights;
    this.render();
  }

  setFilter(filter) {
    this.activeFilter = { ...this.activeFilter, ...filter };
    this.render();
  }

  getFilteredFlights() {
    return this.flights.filter(f => {
      if (this.activeFilter.year !== 'all') {
        if (this.activeFilter.year === 'future') {
          if (!f.isFuture) return false;
        } else {
          const flightYear = getFlightYear(f.date);
          if (flightYear !== this.activeFilter.year) return false;
        }
      }
      if (this.activeFilter.airline !== 'all') {
        const matchesAirline = f.airlineCode === this.activeFilter.airline || 
          (f.airlineRaw && f.airlineRaw.includes(this.activeFilter.airline));
        if (!matchesAirline) return false;
      }
      if (this.activeFilter.aircraft !== 'all' && f.aircraftCode !== this.activeFilter.aircraft) {
        return false;
      }
      if (this.activeFilter.search) {
        const q = this.activeFilter.search.toLowerCase();
        const matches = 
          (f.flightNumber && f.flightNumber.toLowerCase().includes(q)) ||
          (f.fromCode && f.fromCode.toLowerCase().includes(q)) ||
          (f.toCode && f.toCode.toLowerCase().includes(q)) ||
          (f.fromAirport && f.fromAirport.city.toLowerCase().includes(q)) ||
          (f.toAirport && f.toAirport.city.toLowerCase().includes(q)) ||
          (f.airlineRaw && f.airlineRaw.toLowerCase().includes(q)) ||
          (f.note && f.note.toLowerCase().includes(q));
        if (!matches) return false;
      }
      return true;
    });
  }

  render() {
    if (!this.isInitialized || !this.map) return;

    this.routeLayerGroup.clearLayers();
    this.airportLayerGroup.clearLayers();

    // Filter flights according to active filter
    const filteredFlights = this.getFilteredFlights();
    const isCompact = window.innerWidth <= 768;
    const isLight = this.currentTheme === 'light';

    // Aggregate routes to determine route frequency & styles
    const routeMap = new Map();
    const airportStats = new Map();

    for (const f of filteredFlights) {
      if (!f.fromCode || !f.toCode) continue;

      const fromAp = getAirport(f.fromCode);
      const toAp = getAirport(f.toCode);

      if (!fromAp || !toAp || (!fromAp.lat && !fromAp.lon) || (!toAp.lat && !toAp.lon)) continue;

      // Bidirectional route key for visual consolidation
      const routeKey = [f.fromCode, f.toCode].sort().join('-');
      
      if (!routeMap.has(routeKey)) {
        routeMap.set(routeKey, {
          fromCode: f.fromCode,
          toCode: f.toCode,
          fromAirport: fromAp,
          toAirport: toAp,
          count: 0,
          flights: [],
          distanceKm: f.distanceKm,
          distanceMiles: f.distanceMiles
        });
      }
      const rEntry = routeMap.get(routeKey);
      rEntry.count++;
      rEntry.flights.push(f);

      // Airport operations stats
      if (!airportStats.has(f.fromCode)) airportStats.set(f.fromCode, { code: f.fromCode, airport: fromAp, deps: 0, arrs: 0, total: 0 });
      if (!airportStats.has(f.toCode)) airportStats.set(f.toCode, { code: f.toCode, airport: toAp, deps: 0, arrs: 0, total: 0 });

      airportStats.get(f.fromCode).deps++;
      airportStats.get(f.fromCode).total++;
      airportStats.get(f.toCode).arrs++;
      airportStats.get(f.toCode).total++;
    }

    // Draw less-frequent routes first so high-frequency flagship routes stay sharp on top
    const sortedRoutes = Array.from(routeMap.values()).sort((a, b) => a.count - b.count);
    const routeDensity = sortedRoutes.length;
    const densityAttenuation = routeDensity > 35 ? 0.84 : routeDensity > 18 ? 0.92 : 1;

    for (const r of sortedRoutes) {
      const arcPoints = getGreatCircleArc(
        r.fromAirport.lat, r.fromAirport.lon,
        r.toAirport.lat, r.toAirport.lon,
        64
      );

      // Crisp, slender line scaling — avoids fuzzy overlapping soup on mobile screens
      const rawWeight = isCompact
        ? Math.min(1.05 + Math.log2(r.count + 1) * 0.58, 2.6)
        : Math.min(1.25 + Math.log2(r.count + 1) * 0.72, 3.4);
      const weight = Number((rawWeight * densityAttenuation).toFixed(2));
      const baseOpacity = isLight
        ? Math.min(0.68 + Math.log2(r.count + 1) * 0.08, 0.94)
        : Math.min(0.62 + Math.log2(r.count + 1) * 0.1, 0.95);
      const opacity = Number((baseOpacity * (routeDensity > 45 && r.count === 1 ? 0.82 : 1)).toFixed(2));
      
      // Determine route color based on selected routeColorMode
      let primaryColor = '#38bdf8'; // Default cyan
      if (this.routeColorMode === 'airline') {
        if (r.flights[0] && r.flights[0].airlineCode && AIRLINES[r.flights[0].airlineCode]) {
          primaryColor = AIRLINES[r.flights[0].airlineCode].color || '#38bdf8';
        }
      } else if (this.routeColorMode === 'frequency') {
        if (r.count >= 8) primaryColor = '#f59e0b'; // Gold for ultra-frequent
        else if (r.count >= 3) primaryColor = '#a855f7'; // Purple for moderate
        else primaryColor = '#38bdf8'; // Cyan for standard
      } else {
        primaryColor = isLight ? '#0284c7' : '#38bdf8';
      }

      // Subtle tight casing/sheen (non-interactive, no heavy blurry halo)
      const casingPolyline = L.polyline(arcPoints, {
        color: isLight ? '#ffffff' : primaryColor,
        weight: weight + (isCompact ? 1.2 : 1.6),
        opacity: isLight ? 0.55 : (r.count >= 3 ? 0.14 : 0.07),
        smoothFactor: 0.5,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
        className: 'geodesic-flight-casing'
      });

      // Core razor-sharp geodesic path
      const polyline = L.polyline(arcPoints, {
        color: primaryColor,
        weight: weight,
        opacity: opacity,
        smoothFactor: 0.5,
        lineCap: 'round',
        lineJoin: 'round',
        className: 'geodesic-flight-arc'
      });

      // Invisible wide touch/click target so slim lines stay effortless to tap on phones
      const hitTarget = L.polyline(arcPoints, {
        color: primaryColor,
        weight: isCompact ? 14 : 10,
        opacity: 0,
        smoothFactor: 1,
        interactive: true,
        className: 'geodesic-flight-hit'
      });

      // Popup Content
      const popupHtml = `
        <div class="map-popup-card">
          <div class="map-popup-header">
            <span class="route-badge">${escapeHtml(r.fromAirport.city)} (${escapeHtml(r.fromCode)}) ➔ ${escapeHtml(r.toAirport.city)} (${escapeHtml(r.toCode)})</span>
          </div>
          <div class="map-popup-stats">
            <div class="popup-stat">
              <span class="stat-lbl">Flights Flown</span>
              <span class="stat-val highlight">${r.count}x</span>
            </div>
            <div class="popup-stat">
              <span class="stat-lbl">Distance</span>
              <span class="stat-val">${(r.distanceKm || 0).toLocaleString()} km (${(r.distanceMiles || 0).toLocaleString()} mi)</span>
            </div>
          </div>
          <div class="map-popup-flights">
            <div class="popup-flights-title">Recent Flights:</div>
            <div class="popup-flight-list">
              ${r.flights.slice(0, 4).map(f => `
                <div class="popup-flight-row">
                  <span class="flight-date">${escapeHtml(f.date)}</span>
                  <span class="flight-no">${escapeHtml(f.flightNumber)}</span>
                  <span class="flight-carrier">${escapeHtml(f.airlineCode || f.airlineRaw)}</span>
                  <span class="flight-dur">${escapeHtml(f.durationRaw)}</span>
                </div>
              `).join('')}
              ${r.flights.length > 4 ? `<div class="popup-more">+ ${r.flights.length - 4} more flights</div>` : ''}
            </div>
          </div>
        </div>
      `;

      hitTarget.bindPopup(popupHtml, { className: 'custom-map-popup' });
      polyline.bindPopup(popupHtml, { className: 'custom-map-popup' });

      // Crisp hover highlight via hitTarget or polyline
      const highlightRoute = () => {
        polyline.setStyle({ weight: weight + 1.8, opacity: 1, color: '#f59e0b' });
        polyline.bringToFront();
      };
      const resetRoute = () => {
        polyline.setStyle({ weight: weight, opacity: opacity, color: primaryColor });
      };
      hitTarget.on('mouseover', highlightRoute);
      hitTarget.on('mouseout', resetRoute);
      polyline.on('mouseover', highlightRoute);
      polyline.on('mouseout', resetRoute);

      this.routeLayerGroup.addLayer(casingPolyline);
      this.routeLayerGroup.addLayer(polyline);
      this.routeLayerGroup.addLayer(hitTarget);
    }

    // Draw spoke airports first, major hubs cleanly on top
    const sortedAirports = Array.from(airportStats.values()).sort((a, b) => a.total - b.total);

    for (const stat of sortedAirports) {
      const code = stat.code;
      const ap = stat.airport;
      if (!ap || (!ap.lat && !ap.lon)) continue;

      const metricVal = this.airportMetricMode === 'departures' ? stat.deps : stat.total;
      const radius = isCompact
        ? Math.min(2.6 + Math.log2(metricVal + 1) * 1.15, 6.8)
        : Math.min(3.2 + Math.log2(metricVal + 1) * 1.5, 8.8);
      const isHub = stat.deps >= 10 || stat.total >= 15;

      // Subtle outer ring on hubs only (prevents cluttered overlapping rings on mobile)
      let ringMarker = null;
      if (isHub) {
        ringMarker = L.circleMarker([ap.lat, ap.lon], {
          radius: radius + (isCompact ? 2.2 : 2.8),
          color: '#f59e0b',
          weight: 1.1,
          opacity: 0.42,
          fillColor: 'transparent',
          fillOpacity: 0,
          interactive: false
        });
      }

      // Core crisp airport pin
      const marker = L.circleMarker([ap.lat, ap.lon], {
        radius: radius,
        fillColor: isHub ? '#f59e0b' : (isLight ? '#0284c7' : '#38bdf8'),
        color: isLight ? '#0f172a' : '#0b1120',
        weight: isCompact ? 1.1 : 1.4,
        opacity: 0.92,
        fillOpacity: 0.95
      });

      const roleBadge = stat.deps > stat.arrs && stat.deps >= 10
        ? '<span class="role-badge hub">🏠 Home Hub</span>'
        : stat.deps > 0 && stat.arrs > 0
          ? '<span class="role-badge transit">🔄 Transit & Hub</span>'
          : '<span class="role-badge dest">📍 Destination</span>';

      const safeCode = escapeHtml(code);
      const safeCity = escapeHtml(ap.city);
      const airportPopup = `
        <div class="map-popup-card airport-card">
          <div class="map-popup-header">
            <div class="flex justify-between items-center">
              <span class="airport-code-badge">${safeCode}</span>
              ${roleBadge}
            </div>
            <div class="airport-titles mt-1">
              <strong>${safeCity}</strong>
              <small>${escapeHtml(ap.name)}</small>
              <span class="country-tag">${escapeHtml(ap.country)}</span>
            </div>
          </div>
          <div class="map-popup-stats">
            <div class="popup-stat">
              <span class="stat-lbl">Departures Flown</span>
              <span class="stat-val highlight">${stat.deps}</span>
            </div>
            <div class="popup-stat">
              <span class="stat-lbl">Arrivals Logged</span>
              <span class="stat-val">${stat.arrs}</span>
            </div>
            <div class="popup-stat" style="grid-column: span 2; border-top: 1px dashed rgba(255,255,255,0.1); padding-top: 4px;">
              <span class="stat-lbl">Total Operations (Touchdowns)</span>
              <span class="stat-val">${stat.total} flights involved</span>
            </div>
          </div>
        </div>
      `;

      marker.bindPopup(airportPopup, { className: 'custom-map-popup' });

      // Disambiguated Hover tooltip: Shows both Departures and Arrivals clearly!
      let tooltipContent = '';
      if (this.airportMetricMode === 'departures') {
        tooltipContent = `<strong>${safeCode}</strong> - ${safeCity} • <strong>${stat.deps} Departures</strong>`;
      } else {
        tooltipContent = `<strong>${safeCode}</strong> (${safeCity}): <strong>${stat.deps} Dep</strong> • <strong>${stat.arrs} Arr</strong> (${stat.total} total visits)`;
      }

      marker.bindTooltip(tooltipContent, {
        direction: 'top',
        className: 'custom-map-tooltip',
        offset: [0, -radius]
      });

      if (ringMarker) this.airportLayerGroup.addLayer(ringMarker);
      this.airportLayerGroup.addLayer(marker);
    }
  }

  fitAll() {
    if (!this.map || typeof L === 'undefined') return;
    const filteredFlights = this.getFilteredFlights();
    const activeAirports = [];
    for (const f of filteredFlights) {
      const fromAp = f.fromAirport?.lat ? f.fromAirport : getAirport(f.fromCode);
      const toAp = f.toAirport?.lat ? f.toAirport : getAirport(f.toCode);
      if (fromAp && (fromAp.lat || fromAp.lon)) activeAirports.push([fromAp.lat, fromAp.lon]);
      if (toAp && (toAp.lat || toAp.lon)) activeAirports.push([toAp.lat, toAp.lon]);
    }
    if (activeAirports.length > 0) {
      this.map.fitBounds(L.latLngBounds(activeAirports).pad(0.15), { animate: true, duration: 1 });
    }
  }

  zoomToAirport(iataCode) {
    const ap = getAirport(iataCode);
    if (ap && ap.lat && this.map) {
      this.map.flyTo([ap.lat, ap.lon], 6, { duration: 1.2 });
    }
  }
}
