/**
 * Interactive Global Map & Great Circle Arc Visualizer
 * Powered by Leaflet & Geodesic Arc Math
 */
import { AIRPORTS, getAirport, getGreatCircleArc } from '../data/airports.js';
import { AIRLINES } from '../data/aircraft.js';
import { escapeHtml } from './sanitize.js';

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
    
    // Invalidate size on window resize
    window.addEventListener('resize', () => {
      if (this.map) this.map.invalidateSize();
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
        const flightYear = new Date(f.date).getFullYear().toString();
        if (flightYear !== this.activeFilter.year) return false;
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

    // Render Routes (Curved Great Circles)
    const boundsCoords = [];

    for (const [key, r] of routeMap.entries()) {
      const arcPoints = getGreatCircleArc(
        r.fromAirport.lat, r.fromAirport.lon,
        r.toAirport.lat, r.toAirport.lon,
        45
      );

      // Scale line weight and opacity by frequency
      const weight = Math.min(1.5 + Math.log2(r.count + 1) * 1.5, 6);
      const opacity = Math.min(0.4 + (r.count / 20) * 0.5, 0.95);
      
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
        primaryColor = '#38bdf8';
      }

      // Outer glow line
      const glowPolyline = L.polyline(arcPoints, {
        color: primaryColor,
        weight: weight + 3,
        opacity: 0.18,
        smoothFactor: 1,
        lineCap: 'round'
      });

      // Core crisp path
      const polyline = L.polyline(arcPoints, {
        color: primaryColor,
        weight: weight,
        opacity: opacity,
        smoothFactor: 1,
        className: 'geodesic-flight-arc'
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

      polyline.bindPopup(popupHtml, { className: 'custom-map-popup' });
      glowPolyline.bindPopup(popupHtml, { className: 'custom-map-popup' });

      // Hover effects
      polyline.on('mouseover', function() {
        this.setStyle({ weight: weight + 2.5, opacity: 1, color: '#f59e0b' });
      });
      polyline.on('mouseout', function() {
        this.setStyle({ weight: weight, opacity: opacity, color: primaryColor });
      });

      this.routeLayerGroup.addLayer(glowPolyline);
      this.routeLayerGroup.addLayer(polyline);

      boundsCoords.push([r.fromAirport.lat, r.fromAirport.lon]);
      boundsCoords.push([r.toAirport.lat, r.toAirport.lon]);
    }

    // Render Airport Markers
    for (const [code, stat] of airportStats.entries()) {
      const ap = stat.airport;
      if (!ap || (!ap.lat && !ap.lon)) continue;

      // Scale marker radius by operations or departures depending on mode
      const metricVal = this.airportMetricMode === 'departures' ? stat.deps : stat.total;
      const radius = Math.min(4 + Math.log2(metricVal + 1) * 2.8, 14);
      const isHub = stat.deps >= 10 || stat.total >= 15;

      // Outer ripple / ring marker
      const ringMarker = L.circleMarker([ap.lat, ap.lon], {
        radius: radius + 3,
        color: isHub ? '#f59e0b' : '#38bdf8',
        weight: 1.5,
        opacity: 0.4,
        fillColor: 'transparent',
        fillOpacity: 0
      });

      // Core airport marker
      const marker = L.circleMarker([ap.lat, ap.lon], {
        radius: radius,
        fillColor: isHub ? '#f59e0b' : '#38bdf8',
        color: '#ffffff',
        weight: 1.5,
        opacity: 0.9,
        fillOpacity: 0.85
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
      ringMarker.bindPopup(airportPopup, { className: 'custom-map-popup' });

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

      this.airportLayerGroup.addLayer(ringMarker);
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
