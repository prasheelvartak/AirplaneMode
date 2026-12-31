import { store } from './modules/storage.js';
import { FlightMap } from './modules/map.js';
import { calculateFlightStats } from './modules/stats.js';
import { FlightLogManager } from './modules/flights.js';
import { AircraftRegistryView } from './modules/aircraftView.js';
import { SmartIngestEngine } from './modules/smartIngest.js';
import { CloudSyncService, normalizeSlug } from './modules/cloudSync.js';
import { escapeHtml, escapeJsAttr, sanitizeColor } from './modules/sanitize.js';
import { decodeBoardingPassFromCanvas, warmupBarcodeScanner } from './modules/bcbp.js';
import { FlightRecapController } from './modules/recap.js';
import { parseFlightradarCSV, exportToFlightradarCSV, formatMinutes, getFlightYear, isFutureFlightDate, SEAT_TYPES, FLIGHT_CLASSES, FLIGHT_REASONS } from './modules/parser.js';
import { AIRPORTS, getAirport, calculateDistance, extractAirportCode, searchAirports, hydrateFlightAirports } from './data/airports.js';
import { AIRLINES, AIRCRAFT_MODELS, KNOWN_REGISTRATIONS, getAircraftInfo, extractAircraftCode, extractAirlineCode } from './data/aircraft.js';
import { lookupFlightSchedule } from './data/flightSchedules.js';

class SkyLogApp {
  constructor() {
    this.store = store;
    this.currentTab = 'map';
    this.map = new FlightMap('flight-map-view');
    this.flightManager = new FlightLogManager('flights-table-body', 'flights-pagination', this.store);
    this.aircraftView = new AircraftRegistryView('aircraft-registry-container');
    this.smartIngest = new SmartIngestEngine(this.store, this);
    this.cloudSync = new CloudSyncService(this.store);
    this.recap = new FlightRecapController(this);
    
    this.editingFlightId = null;
    this.deferredPwaPrompt = null;
    this.activeHomeYear = 'all';
    this._toastTimer = null;
    this.activeSmartFiles = [];
    this.activeSmartModalFiles = [];
    this.currentSmartExtracted = [];
    this.scannerStream = null;
    this.scannerContext = null;
    this.scannerTimer = null;
    this.scannerBusy = false;
    this.scannerCanvas = null;
    this.lastScannedRaw = '';
    this.lastScannedAt = 0;
    this.isReadOnlyShareMode = false;
    this.sharedDashboard = null;
    this.authModalMode = 'signin';
    this.setupGlobalHandlers();
  }

  getActiveFlights() {
    if (this.isReadOnlyShareMode && this.sharedDashboard) {
      return this.sharedDashboard.flights || [];
    }
    return this.store.getFlights();
  }

  init() {
    const settings = this.store.getSettings();
    const currentTheme = settings.theme || 'dark';
    document.documentElement.setAttribute('data-theme', currentTheme);
    this.updateThemeButtonIcon(currentTheme);

    // Initialize map safely with current theme (never let map init errors block the rest of the app)
    try {
      this.map.init(currentTheme);
    } catch (err) {
      console.error('Map initialization failed:', err);
    }

    // If Leaflet loads asynchronously via fallback CDN, mount the map seamlessly
    window.addEventListener('leaflet:loaded', () => {
      if (!this.map.isInitialized) {
        try {
          const activeTheme = document.documentElement.getAttribute('data-theme') || currentTheme;
          this.map.init(activeTheme);
          this.map.setFlights(this.getActiveFlights());
        } catch (err) {
          console.error('Deferred map initialization failed:', err);
        }
      }
    });
    
    // Subscribe to store updates
    this.store.subscribe((flights, updatedSettings) => {
      if (!this.isReadOnlyShareMode) {
        this.onDataUpdated(flights, updatedSettings);
        this.cloudSync.scheduleSync(flights, updatedSettings);
      }
    });

    // Subscribe to cloud auth & sync state updates
    this.cloudSync.subscribe((state) => {
      this.onCloudStateChanged(state);
    });

    // Check if opened via a public ?share=<slug> or ?recap=<year> link
    const params = new URLSearchParams(window.location.search);
    const shareSlug = params.get('share');
    const recapParam = params.get('recap');

    if (shareSlug) {
      this.isReadOnlyShareMode = true;
      this.cloudSync.setReadOnlyMode(true);
      this.applyReadOnlyShareChrome(true, 'Loading shared dashboard...');
    } else {
      // Initial render with local data immediately
      this.onDataUpdated(this.store.getFlights(), settings);
      if (recapParam) {
        setTimeout(() => this.openRecapModal(recapParam), 250);
      }
    }

    // Setup DOM Event Listeners
    this.attachEventListeners();
    this.setupAirportAutocomplete('flight-from-input', 'flight-from-suggestions');
    this.setupAirportAutocomplete('flight-to-input', 'flight-to-suggestions');
    this.setupSmartIngestDropzones();

    // Initialize Firebase Cloud Sync & handle share link loading asynchronously
    this.initCloudAndShare(shareSlug, recapParam);

    // Register Service Worker for PWA
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').then(reg => {
          console.log('AirplaneMode PWA ServiceWorker registered');
        }).catch(err => {
          console.warn('PWA SW registration note:', err);
        });
      });
    }

    // PWA Install prompt listener
    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      this.deferredPwaPrompt = e;
      const nativeTrigger = document.getElementById('pwa-native-install-trigger');
      if (nativeTrigger) nativeTrigger.style.display = 'block';
    });
  }

  async initCloudAndShare(shareSlug, recapParam = null) {
    await this.cloudSync.init();

    if (shareSlug) {
      const result = await this.cloudSync.loadSharedDashboard(shareSlug);
      if (result.error) {
        this.sharedDashboard = { slug: shareSlug, displayName: 'Unavailable Dashboard', flights: [] };
        this.applyReadOnlyShareChrome(true, `⚠️ ${result.error}`);
        this.onDataUpdated([], this.store.getSettings());
      } else {
        const healedFlights = (result.flights || []).map(f => hydrateFlightAirports(f).flight);
        this.sharedDashboard = { ...result, flights: healedFlights };
        this.applyReadOnlyShareChrome(true, `🌐 Viewing ${result.displayName} (Read-Only)`);
        this.onDataUpdated(healedFlights, this.store.getSettings());
        setTimeout(() => this.map.fitAll(), 250);
        if (recapParam) {
          setTimeout(() => this.openRecapModal(recapParam), 350);
        }
      }
    }
  }

  applyReadOnlyShareChrome(active, bannerMessage = '') {
    document.body.classList.toggle('share-readonly-mode', Boolean(active));
    this.flightManager.setReadOnly(Boolean(active));

    const banner = document.getElementById('share-readonly-banner');
    const msgEl = document.getElementById('share-banner-message');
    if (banner) banner.style.display = active ? 'flex' : 'none';
    if (msgEl && bannerMessage) msgEl.textContent = bannerMessage;
  }

  exitSharedDashboard() {
    window.location.href = window.location.origin + window.location.pathname;
  }

  setupGlobalHandlers() {
    window.app = this;
  }

  toggleTheme() {
    const currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    
    document.documentElement.setAttribute('data-theme', newTheme);
    this.updateThemeButtonIcon(newTheme);
    this.store.updateSettings({ theme: newTheme });
    this.map.setTheme(newTheme);
  }

  updateThemeButtonIcon(theme) {
    const btn = document.getElementById('theme-toggle-btn');
    if (btn) {
      btn.innerHTML = theme === 'light' ? '🌙' : '☀️';
      btn.setAttribute('title', theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode');
    }
  }

  setAirportMetricMode(mode) {
    this.map.setAirportMetricMode(mode);
    document.querySelectorAll('.metric-mode-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });
  }

  setRouteColorMode(mode) {
    this.map.setRouteColorMode(mode);
    document.querySelectorAll('.route-color-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });
  }

  toggleMobileMapControls(forceState) {
    const overlay = document.getElementById('map-control-overlay');
    if (!overlay) return;
    if (typeof forceState === 'boolean') {
      overlay.classList.toggle('expanded', forceState);
    } else {
      overlay.classList.toggle('expanded');
    }
  }

  populateMapAirlineFilter(flights) {
    const select = document.getElementById('map-airline-select');
    if (!select) return;

    const currentVal = select.value;
    const airlineCounts = new Map();

    for (const f of flights) {
      const code = f.airlineCode || extractAirlineCode(f.airlineRaw) || 'Other';
      const name = f.airlineRaw ? f.airlineRaw.split('(')[0].trim() : code;
      const key = code !== 'Other' ? code : name;
      
      if (!airlineCounts.has(key)) {
        airlineCounts.set(key, { code: key, name: name, count: 0 });
      }
      airlineCounts.get(key).count++;
    }

    const sortedAirlines = Array.from(airlineCounts.values()).sort((a, b) => b.count - a.count);

    let html = `<option value="all">✈️ All Airlines (${flights.length} Flights)</option>`;
    for (const a of sortedAirlines) {
      html += `<option value="${escapeHtml(a.code)}">${escapeHtml(a.name)} (${a.count} flights)</option>`;
    }

    select.innerHTML = html;
    if (currentVal && Array.from(select.options).some(o => o.value === currentVal)) {
      select.value = currentVal;
    }
  }

  populateYearFilters(flights) {
    const yearCounts = new Map();
    let futureCount = 0;

    for (const f of flights || []) {
      if (f.isFuture) futureCount++;
      const key = getFlightYear(f.date);
      if (key) {
        yearCounts.set(key, (yearCounts.get(key) || 0) + 1);
      }
    }

    const years = Array.from(yearCounts.keys()).sort((a, b) => Number(b) - Number(a));

    // Reset activeHomeYear to 'all' if previously selected year no longer exists
    if (
      this.activeHomeYear !== 'all' &&
      this.activeHomeYear !== 'future' &&
      !yearCounts.has(this.activeHomeYear)
    ) {
      this.activeHomeYear = 'all';
      this.map.setFilter({ year: 'all' });
      this.flightManager.setYearFilter('all');
    }

    // 1. Dynamically populate Flight Log #filter-year-select
    const logSelect = document.getElementById('filter-year-select');
    if (logSelect) {
      let opts = `<option value="all">All Years (${(flights || []).length})</option>`;
      if (futureCount > 0) {
        opts += `<option value="future">📅 Scheduled / Future (${futureCount})</option>`;
      }
      for (const yr of years) {
        opts += `<option value="${escapeHtml(yr)}">${escapeHtml(yr)} (${yearCounts.get(yr)})</option>`;
      }
      logSelect.innerHTML = opts;
      logSelect.value = this.activeHomeYear;
    }

    // 2. Render Home Page Floating Year Filter Bar on Map tab
    const bar = document.getElementById('map-year-filter-bar');
    if (bar) {
      const recapTarget = (this.activeHomeYear !== 'all' && this.activeHomeYear !== 'future')
        ? this.activeHomeYear
        : (years[0] || 'all');
      const recapBtnLabel = recapTarget === 'all' ? '✨ Recap' : `✨ ${recapTarget} Wrapped`;

      const pills = [
        `<button type="button" class="year-pill-btn ${this.activeHomeYear === 'all' ? 'active' : ''}" data-year="all" onclick="window.app.setHomeYearFilter('all')">All <span class="yp-cnt">${(flights || []).length}</span></button>`,
        ...years.map(yr => `
          <button type="button" class="year-pill-btn ${this.activeHomeYear === yr ? 'active' : ''}" data-year="${escapeHtml(yr)}" onclick="window.app.setHomeYearFilter('${escapeHtml(yr)}')">${escapeHtml(yr)} <span class="yp-cnt">${yearCounts.get(yr)}</span></button>
        `),
        futureCount > 0
          ? `<button type="button" class="year-pill-btn ${this.activeHomeYear === 'future' ? 'active' : ''}" data-year="future" onclick="window.app.setHomeYearFilter('future')">Upcoming <span class="yp-cnt">${futureCount}</span></button>`
          : '',
        `<span class="year-pill-divider" aria-hidden="true"></span>`,
        `<button type="button" class="year-pill-btn year-pill-recap" onclick="window.app.openRecapModal('${escapeJsAttr(recapTarget)}')">${escapeHtml(recapBtnLabel)}</button>`
      ].join('');

      bar.innerHTML = pills;
    }
  }

  setHomeYearFilter(year = 'all', fitMap = true) {
    this.activeHomeYear = year || 'all';
    this.map.setFilter({ year: this.activeHomeYear });
    this.flightManager.setYearFilter(this.activeHomeYear);

    const logSelect = document.getElementById('filter-year-select');
    if (logSelect && Array.from(logSelect.options).some(o => o.value === this.activeHomeYear)) {
      logSelect.value = this.activeHomeYear;
    }

    const allFlights = this.getActiveFlights();
    this.populateYearFilters(allFlights);

    const mapVisibleFlights = this.map.getFilteredFlights();
    this.updateMapCountPills(mapVisibleFlights.length);
    this.updateHeaderSummary(mapVisibleFlights);

    if (fitMap && this.currentTab === 'map' && mapVisibleFlights.length > 0) {
      this.map.fitAll();
    }
  }

  updateMapCountPills(count) {
    const pillEl = document.getElementById('map-active-routes-pill');
    const mobilePillEl = document.getElementById('map-mobile-pill');
    const yearSuffix = this.activeHomeYear === 'all'
      ? ''
      : (this.activeHomeYear === 'future' ? ' · Upcoming' : ` · ${this.activeHomeYear}`);
    const text = `${count} Flight${count === 1 ? '' : 's'}${yearSuffix}`;
    if (pillEl) pillEl.textContent = text;
    if (mobilePillEl) mobilePillEl.textContent = text;
  }

  onMapAirlineFilterChanged(airlineVal) {
    this.map.setFilter({ airline: airlineVal });

    const clearBtn = document.getElementById('map-airline-clear-btn');
    const visibleFlights = this.map.getFilteredFlights();

    if (clearBtn) clearBtn.style.display = airlineVal === 'all' ? 'none' : 'inline';
    this.updateMapCountPills(visibleFlights.length);
    this.updateHeaderSummary(visibleFlights);
    if (visibleFlights.length > 0) {
      this.map.fitAll();
    }
  }

  clearMapAirlineFilter() {
    const select = document.getElementById('map-airline-select');
    if (select) select.value = 'all';
    this.onMapAirlineFilterChanged('all');
  }

  onDataUpdated(flights, settings) {
    // 1. Update Map, Airline Filter & Dynamic Home/Log Year Filters
    this.map.setFlights(flights);
    this.populateMapAirlineFilter(flights);
    this.populateYearFilters(flights);

    const visibleFlights = this.map.getFilteredFlights();
    this.updateMapCountPills(visibleFlights.length);

    // 2. Update Flight Log Manager
    this.flightManager.setFlights(flights);

    // 3. Update Aircraft Registry View
    this.aircraftView.setFlights(flights);

    // 4. Update Analytics View
    this.renderAnalytics(flights);

    // 5. Update Header Stats (respects active home year filter)
    this.updateHeaderSummary(visibleFlights);

    // 6. Update Undo Banner in Data & Backup
    this.renderUndoBanner();
  }

  updateHeaderSummary(flights) {
    const stats = calculateFlightStats(flights);
    const flightCountEl = document.getElementById('stat-header-flights');
    const distEl = document.getElementById('stat-header-dist');
    const airtimeEl = document.getElementById('stat-header-airtime');
    const airportsEl = document.getElementById('stat-header-airports');
    const yearChip = document.getElementById('header-year-chip');

    if (yearChip) {
      if (this.activeHomeYear && this.activeHomeYear !== 'all') {
        const label = this.activeHomeYear === 'future' ? 'Upcoming' : this.activeHomeYear;
        yearChip.textContent = `📅 ${label} ✕`;
        yearChip.style.display = 'inline-flex';
      } else {
        yearChip.style.display = 'none';
      }
    }

    if (flightCountEl) flightCountEl.textContent = stats.totalFlights.toLocaleString();
    if (distEl) distEl.textContent = `${stats.totalDistanceKm.toLocaleString()} km`;
    if (airtimeEl) airtimeEl.textContent = stats.totalAirTimeFormatted.split('(')[0].trim();
    if (airportsEl) airportsEl.textContent = stats.uniqueAirportsCount;
  }

  switchTab(tabId) {
    if (this.scannerStream) {
      this.stopBarcodeScanner();
    }
    this.currentTab = tabId;
    
    // Update tab navigation buttons
    document.querySelectorAll('.nav-tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabId);
    });

    // Update tab panes
    document.querySelectorAll('.tab-pane').forEach(pane => {
      pane.classList.toggle('active', pane.id === `tab-${tabId}`);
    });

    // Specific tab triggers
    if (tabId === 'map') {
      setTimeout(() => {
        if (this.map.map) {
          this.map.map.invalidateSize();
          this.map.render();
        }
      }, 100);
    }
  }

  renderAnalytics(flights) {
    const stats = calculateFlightStats(flights);

    // KPI Highlights
    const totalDistKm = document.getElementById('kpi-total-dist');
    const totalDistMi = document.getElementById('kpi-total-dist-mi');
    const totalFlights = document.getElementById('kpi-total-flights');
    const totalHours = document.getElementById('kpi-total-hours');
    const earthCirc = document.getElementById('kpi-earth-circ');
    const moonDist = document.getElementById('kpi-moon-dist');
    const uniqueCarriers = document.getElementById('kpi-unique-carriers');
    const uniqueCountries = document.getElementById('kpi-unique-countries');

    if (totalDistKm) totalDistKm.textContent = `${stats.totalDistanceKm.toLocaleString()} km`;
    if (totalDistMi) totalDistMi.textContent = `${stats.totalDistanceMiles.toLocaleString()} miles (${stats.totalFlights} flights)`;
    if (totalFlights) totalFlights.textContent = stats.totalFlights;
    if (totalHours) totalHours.textContent = stats.totalAirTimeFormatted;
    if (earthCirc) earthCirc.textContent = `${stats.earthCircumferences}x`;
    if (moonDist) moonDist.textContent = `${stats.moonDistancePercent}%`;
    if (uniqueCarriers) uniqueCarriers.textContent = stats.uniqueAirlinesCount;
    if (uniqueCountries) uniqueCountries.textContent = stats.uniqueCountriesCount;

    // Top Airlines Breakdown
    const airlinesContainer = document.getElementById('analytics-top-airlines');
    if (airlinesContainer) {
      if (stats.topAirlines.length === 0) {
        airlinesContainer.innerHTML = '<div class="empty-hint">No flight data available</div>';
      } else {
        const maxCount = stats.topAirlines[0].count || 1;
        airlinesContainer.innerHTML = stats.topAirlines.slice(0, 7).map((al, idx) => {
          const pct = ((al.count / stats.totalFlights) * 100).toFixed(1);
          const barWidth = Math.max((al.count / maxCount) * 100, 4);
          const safeColor = sanitizeColor(al.color);
          return `
            <div class="stat-bar-row">
              <div class="bar-header">
                <div class="carrier-name-cell">
                  <span class="rank-num">#${idx + 1}</span>
                  <span class="carrier-code-pill" style="background-color: ${safeColor}22; color: ${safeColor}; border-color: ${safeColor}44">${escapeHtml(al.code)}</span>
                  <span class="carrier-title">${escapeHtml(al.name)}</span>
                </div>
                <div class="bar-values">
                  <strong>${al.count} flights</strong>
                  <span class="val-pct">(${pct}%)</span>
                </div>
              </div>
              <div class="progress-track">
                <div class="progress-fill" style="width: ${barWidth}%; background-color: ${safeColor}"></div>
              </div>
              <div class="bar-sub">${al.distanceKm.toLocaleString()} km flown</div>
            </div>
          `;
        }).join('');
      }
    }

    // Top Route Pairs
    const pairsContainer = document.getElementById('analytics-top-pairs');
    if (pairsContainer) {
      if (stats.topPairs.length === 0) {
        pairsContainer.innerHTML = '<div class="empty-hint">No route pairs recorded</div>';
      } else {
        pairsContainer.innerHTML = stats.topPairs.slice(0, 6).map((p, idx) => {
          return `
            <div class="pair-stat-card" onclick="window.app.filterByPair('${escapeJsAttr(p.from)}', '${escapeJsAttr(p.to)}')">
              <div class="pair-header">
                <span class="rank-badge">#${idx + 1}</span>
                <span class="pair-title">${escapeHtml(p.fromAirport?.city || p.from)} ⇄ ${escapeHtml(p.toAirport?.city || p.to)}</span>
                <span class="pair-count-badge">${p.count} flights</span>
              </div>
              <div class="pair-codes">
                <span class="code-box">${escapeHtml(p.from)}</span>
                <span class="arrow-bidir">⇄</span>
                <span class="code-box">${escapeHtml(p.to)}</span>
              </div>
              <div class="pair-meta">
                <span>Dist: ${p.distanceKm.toLocaleString()} km</span>
                <span>${p.outbound} out / ${p.inbound} in</span>
              </div>
            </div>
          `;
        }).join('');
      }
    }

    // Top Visited Airports
    const airportsContainer = document.getElementById('analytics-top-airports');
    if (airportsContainer) {
      if (stats.topAirports.length === 0) {
        airportsContainer.innerHTML = '<div class="empty-hint">No airport data</div>';
      } else {
        airportsContainer.innerHTML = stats.topAirports.slice(0, 8).map((ap, idx) => {
          return `
            <div class="airport-stat-row" onclick="window.app.zoomMapTo('${escapeJsAttr(ap.code)}')">
              <div class="ap-rank">#${idx + 1}</div>
              <div class="ap-code-box">${escapeHtml(ap.code)}</div>
              <div class="ap-info">
                <strong>${escapeHtml(ap.city)}</strong>
                <small>${escapeHtml(ap.name)} • ${escapeHtml(ap.country)}</small>
              </div>
              <div class="ap-stats-right">
                <span class="total-ops">${ap.total}</span>
                <small class="ops-breakdown">(${ap.departures} dep, ${ap.arrivals} arr)</small>
              </div>
            </div>
          `;
        }).join('');
      }
    }

    // Aircraft Types & Categories
    const categoriesContainer = document.getElementById('analytics-aircraft-categories');
    if (categoriesContainer) {
      const cats = stats.aircraftCategories;
      const total = stats.totalFlights || 1;
      categoriesContainer.innerHTML = `
        <div class="category-bars-grid">
          <div class="cat-card">
            <span class="cat-name">Widebody (Twin-Aisle / Heavy)</span>
            <span class="cat-val">${cats["Widebody"]} (${((cats["Widebody"] / total) * 100).toFixed(1)}%)</span>
            <div class="cat-bar"><div class="cat-fill bg-indigo" style="width: ${(cats["Widebody"] / total) * 100}%"></div></div>
          </div>
          <div class="cat-card">
            <span class="cat-name">Narrowbody (Single-Aisle)</span>
            <span class="cat-val">${cats["Narrowbody"]} (${((cats["Narrowbody"] / total) * 100).toFixed(1)}%)</span>
            <div class="cat-bar"><div class="cat-fill bg-cyan" style="width: ${(cats["Narrowbody"] / total) * 100}%"></div></div>
          </div>
          <div class="cat-card">
            <span class="cat-name">Regional Jets (CRJ / Embraer)</span>
            <span class="cat-val">${cats["Regional Jet"]} (${((cats["Regional Jet"] / total) * 100).toFixed(1)}%)</span>
            <div class="cat-bar"><div class="cat-fill bg-emerald" style="width: ${(cats["Regional Jet"] / total) * 100}%"></div></div>
          </div>
        </div>
      `;
    }

    // Top Airframes
    const topModelsContainer = document.getElementById('analytics-top-models');
    if (topModelsContainer) {
      topModelsContainer.innerHTML = stats.topAircraft.slice(0, 6).map((m, idx) => `
        <div class="model-stat-pill">
          <span class="m-rank">#${idx + 1}</span>
          <span class="m-name">${escapeHtml(m.name)}</span>
          <span class="m-count">${m.count}x</span>
        </div>
      `).join('');
    }

    // Cabin Class & Seat Preferences
    const classesContainer = document.getElementById('analytics-cabin-classes');
    if (classesContainer) {
      const total = stats.totalFlights || 1;
      const classes = stats.flightClasses;
      classesContainer.innerHTML = `
        <div class="donut-legend-grid">
          <div class="legend-item"><span class="dot bg-eco"></span> Economy: <strong>${classes[1]}</strong> (${((classes[1]/total)*100).toFixed(0)}%)</div>
          <div class="legend-item"><span class="dot bg-biz"></span> Business Class: <strong>${classes[3]}</strong> (${((classes[3]/total)*100).toFixed(0)}%)</div>
          <div class="legend-item"><span class="dot bg-first"></span> First Class: <strong>${classes[4]}</strong> (${((classes[4]/total)*100).toFixed(0)}%)</div>
          <div class="legend-item"><span class="dot bg-prem"></span> Premium Economy: <strong>${classes[2]}</strong> (${((classes[2]/total)*100).toFixed(0)}%)</div>
        </div>
      `;
    }

    const seatsContainer = document.getElementById('analytics-seat-preferences');
    if (seatsContainer) {
      const total = stats.totalFlights || 1;
      const seats = stats.seatTypes;
      seatsContainer.innerHTML = `
        <div class="donut-legend-grid">
          <div class="legend-item"><span class="dot bg-window"></span> Window: <strong>${seats[1]}</strong> (${((seats[1]/total)*100).toFixed(0)}%)</div>
          <div class="legend-item"><span class="dot bg-aisle"></span> Aisle: <strong>${seats[3]}</strong> (${((seats[3]/total)*100).toFixed(0)}%)</div>
          <div class="legend-item"><span class="dot bg-middle"></span> Middle: <strong>${seats[2]}</strong> (${((seats[2]/total)*100).toFixed(0)}%)</div>
          <div class="legend-item"><span class="dot bg-unspecified"></span> Unspecified: <strong>${seats[0]}</strong></div>
        </div>
      `;
    }

    // Yearly Timeline
    const timelineContainer = document.getElementById('analytics-yearly-timeline');
    if (timelineContainer) {
      if (stats.yearlyTimeline.length === 0) {
        timelineContainer.innerHTML = '<div class="empty-hint">No yearly history available</div>';
      } else {
        const maxYearCount = Math.max(...stats.yearlyTimeline.map(y => y.count)) || 1;
        timelineContainer.innerHTML = stats.yearlyTimeline.map(y => {
          const hPct = Math.max((y.count / maxYearCount) * 100, 8);
          return `
            <div class="timeline-bar-col" onclick="window.app.filterByYear('${y.year}')">
              <div class="t-val">${y.count}</div>
              <div class="t-bar-wrap">
                <div class="t-bar-fill" style="height: ${hPct}%"></div>
              </div>
              <div class="t-year">${y.year}</div>
              <div class="t-dist">${Math.round(y.distanceKm / 1000)}k km</div>
            </div>
          `;
        }).join('');
      }
    }

    // Flight Extremes
    const extremesContainer = document.getElementById('analytics-flight-extremes');
    if (extremesContainer) {
      const distStr = stats.longestFlightDist ? `${(stats.longestFlightDist.distanceKm || 0).toLocaleString()} km (${stats.longestFlightDist.flightNumber || '—'})` : '—';
      const shortDistStr = stats.shortestFlightDist ? `${(stats.shortestFlightDist.distanceKm || 0).toLocaleString()} km (${stats.shortestFlightDist.flightNumber || '—'})` : '—';
      const durStr = stats.longestFlightDur ? `${stats.longestFlightDur.durationRaw || (stats.longestFlightDur.durationMinutes ? `${Math.floor(stats.longestFlightDur.durationMinutes/60)}h ${stats.longestFlightDur.durationMinutes%60}m` : '—')} (${stats.longestFlightDur.flightNumber || '—'})` : '—';

      extremesContainer.innerHTML = `
        <div class="extremes-grid">
          <div class="extreme-card">
            <span class="ex-lbl">Longest Flight (Distance)</span>
            <strong>${stats.longestFlightDist ? `${escapeHtml(stats.longestFlightDist.fromCode)} ➔ ${escapeHtml(stats.longestFlightDist.toCode)}` : '—'}</strong>
            <span class="ex-val">${escapeHtml(distStr)}</span>
            <small>${escapeHtml(stats.longestFlightDist?.note || '')}</small>
          </div>
          <div class="extreme-card">
            <span class="ex-lbl">Shortest Flight (Distance)</span>
            <strong>${stats.shortestFlightDist ? `${escapeHtml(stats.shortestFlightDist.fromCode)} ➔ ${escapeHtml(stats.shortestFlightDist.toCode)}` : '—'}</strong>
            <span class="ex-val">${escapeHtml(shortDistStr)}</span>
          </div>
          <div class="extreme-card">
            <span class="ex-lbl">Longest Air Duration</span>
            <strong>${stats.longestFlightDur ? `${escapeHtml(stats.longestFlightDur.fromCode)} ➔ ${escapeHtml(stats.longestFlightDur.toCode)}` : '—'}</strong>
            <span class="ex-val">${escapeHtml(durStr)}</span>
          </div>
        </div>
      `;
    }
  }

  // --- Modal & Detail Views ---

  showFlightDetail(flightId) {
    const flight = this.getActiveFlights().find(f => f.id === flightId);
    if (!flight) return;

    const modal = document.getElementById('flight-detail-modal');
    const content = document.getElementById('flight-detail-content');
    if (!modal || !content) return;

    const airlineInfo = AIRLINES[flight.airlineCode];
    const airlineColor = sanitizeColor(airlineInfo ? airlineInfo.color : '#38bdf8');
    const acInfo = getAircraftInfo(flight.aircraftRaw);
    const safeId = escapeJsAttr(flight.id);

    content.innerHTML = `
      <div class="boarding-pass-card">
        <div class="pass-header" style="border-top-color: ${airlineColor}">
          <div class="pass-airline">
            <span class="pass-carrier-logo" style="background-color: ${airlineColor}">${escapeHtml(flight.airlineCode || "✈")}</span>
            <div class="pass-carrier-names">
              <h3>${escapeHtml(flight.airlineRaw || "Airlines")}</h3>
              <span>Flight ${escapeHtml(flight.flightNumber)}</span>
            </div>
          </div>
          <div class="pass-class-badge class-${flight.flightClass === 4 ? 'first' : flight.flightClass === 3 ? 'biz' : flight.flightClass === 2 ? 'prem' : 'eco'}">
            ${escapeHtml(flight.flightClassLabel || FLIGHT_CLASSES[flight.flightClass] || 'Economy')}
          </div>
        </div>

        <div class="pass-route-body">
          <div class="pass-route-station origin">
            <span class="station-code">${escapeHtml(flight.fromCode)}</span>
            <span class="station-city">${escapeHtml(flight.fromAirport?.city || flight.fromRaw)}</span>
            <span class="station-time">${escapeHtml(flight.depTime || "—")}</span>
          </div>

          <div class="pass-route-middle">
            <div class="pass-duration-tag">⏳ ${escapeHtml(flight.durationRaw || formatMinutes(flight.durationMinutes))}</div>
            <div class="flight-flightline">
              <span class="dot-start"></span>
              <span class="flight-line"></span>
              <span class="plane-icon">✈</span>
              <span class="dot-end"></span>
            </div>
            <div class="pass-dist-tag">${(flight.distanceKm || 0).toLocaleString()} km / ${(flight.distanceMiles || 0).toLocaleString()} mi</div>
          </div>

          <div class="pass-route-station dest">
            <span class="station-code">${escapeHtml(flight.toCode)}</span>
            <span class="station-city">${escapeHtml(flight.toAirport?.city || flight.toRaw)}</span>
            <span class="station-time">${escapeHtml(flight.arrTime || "—")}</span>
          </div>
        </div>

        <div class="pass-details-grid">
          <div class="pass-grid-item">
            <span class="p-k">Date</span>
            <span class="p-v">${escapeHtml(flight.date)}</span>
          </div>
          <div class="pass-grid-item">
            <span class="p-k">Seat</span>
            <span class="p-v highlight">${flight.seatNumber ? `${escapeHtml(flight.seatNumber)} (${escapeHtml(flight.seatTypeLabel || SEAT_TYPES[flight.seatType] || '')})` : 'Unassigned'}</span>
          </div>
          <div class="pass-grid-item">
            <span class="p-k">Aircraft</span>
            <span class="p-v">${escapeHtml(acInfo.name)}</span>
          </div>
          <div class="pass-grid-item">
            <span class="p-k">Tail Number</span>
            <span class="p-v">${flight.registration ? `<strong class="text-cyan cursor-pointer" onclick="window.app.showRegistrationDetail('${escapeJsAttr(flight.registration)}')">${escapeHtml(flight.registration)}</strong>` : '—'}</span>
          </div>
          <div class="pass-grid-item">
            <span class="p-k">Purpose</span>
            <span class="p-v">${escapeHtml(flight.flightReasonLabel || FLIGHT_REASONS[flight.flightReason] || 'Leisure')}</span>
          </div>
          <div class="pass-grid-item">
            <span class="p-k">Status</span>
            <span class="p-v">${flight.isFuture ? '📅 Scheduled / Upcoming' : '✅ Completed'}</span>
          </div>
        </div>

        ${flight.note ? `
          <div class="pass-note-box">
            <span class="note-box-title">📝 Personal Note & Memory</span>
            <p class="note-box-text">${escapeHtml(flight.note)}</p>
          </div>
        ` : ''}

        <div class="pass-footer">
          <div class="pass-barcode">
            <span>||| | | |||| | ||| |||| | ||||| || | |||| ||| || | |||| ||</span>
          </div>
          ${this.isReadOnlyShareMode ? '' : `
            <div class="pass-actions">
              <button class="btn btn-secondary btn-sm" onclick="window.app.openEditFlightModal('${safeId}')">✏️ Edit Flight</button>
              <button class="btn btn-danger btn-sm" onclick="window.app.confirmDeleteFlight('${safeId}')">🗑️ Delete</button>
            </div>
          `}
        </div>
      </div>
    `;

    modal.classList.add('active');
  }

  showRegistrationDetail(registration) {
    const reg = registration.toUpperCase();
    const meta = KNOWN_REGISTRATIONS[reg] || {
      model: "Commercial Jet",
      airline: "Commercial Airline",
      ageYears: "N/A",
      config: "Standard Configuration",
      msn: "N/A",
      deliveryDate: "Unknown"
    };

    const flightsOnTail = this.getActiveFlights().filter(f => f.registration && f.registration.toUpperCase() === reg);
    const totalKm = flightsOnTail.reduce((sum, f) => sum + (f.distanceKm || 0), 0);

    const modal = document.getElementById('registration-modal');
    const content = document.getElementById('registration-modal-content');
    if (!modal || !content) return;

    content.innerHTML = `
      <div class="reg-modal-card">
        <div class="reg-modal-header">
          <div>
            <span class="reg-code-title">${escapeHtml(reg)}</span>
            <h3>${escapeHtml(meta.model)}</h3>
            <p>${escapeHtml(meta.airline)}</p>
          </div>
          <div class="reg-flights-badge">
            <span class="bf-val">${flightsOnTail.length}</span>
            <span class="bf-lbl">Flights Flown</span>
          </div>
        </div>

        <div class="reg-specs-grid">
          <div class="rs-cell">
            <span class="rs-k">Aircraft Age</span>
            <span class="rs-v">${meta.ageYears !== "N/A" ? `${escapeHtml(meta.ageYears)} years` : "—"}</span>
          </div>
          <div class="rs-cell">
            <span class="rs-k">Manufacturer Serial (MSN)</span>
            <span class="rs-v">${escapeHtml(meta.msn)}</span>
          </div>
          <div class="rs-cell">
            <span class="rs-k">First Delivery</span>
            <span class="rs-v">${escapeHtml(meta.deliveryDate)}</span>
          </div>
          <div class="rs-cell">
            <span class="rs-k">Cabin Configuration</span>
            <span class="rs-v">${escapeHtml(meta.config)}</span>
          </div>
          <div class="rs-cell">
            <span class="rs-k">Total Distance Flown</span>
            <span class="rs-v">${totalKm.toLocaleString()} km</span>
          </div>
        </div>

        <div class="reg-flight-history mt-4">
          <h4>Flights Flown on ${escapeHtml(reg)}:</h4>
          <div class="reg-flight-table-wrap">
            <table class="flight-table sub-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Flight #</th>
                  <th>Route</th>
                  <th>Duration</th>
                  <th>Note</th>
                </tr>
              </thead>
              <tbody>
                ${flightsOnTail.map(f => `
                  <tr>
                    <td>${escapeHtml(f.date)}</td>
                    <td><strong>${escapeHtml(f.flightNumber)}</strong></td>
                    <td>${escapeHtml(f.fromCode)} ➔ ${escapeHtml(f.toCode)}</td>
                    <td>${escapeHtml(f.durationRaw)}</td>
                    <td><small>${escapeHtml(f.note || '—')}</small></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    modal.classList.add('active');
  }

  // --- Flight Form Modal (Add / Edit) ---

  openAddFlightModal() {
    this.editingFlightId = null;
    const modal = document.getElementById('flight-form-modal');
    const formTitle = document.getElementById('flight-form-title');
    const form = document.getElementById('flight-edit-form');
    if (!modal || !form) return;

    formTitle.textContent = "Log New Flight";
    form.reset();

    // Default to today's date
    const today = new Date().toISOString().split('T')[0];
    document.getElementById('form-date').value = today;
    document.getElementById('form-dist-preview').textContent = "—";

    const statusBadge = document.getElementById('form-flight-lookup-status');
    if (statusBadge) {
      statusBadge.className = 'lookup-status-badge';
      statusBadge.innerHTML = '';
    }

    modal.classList.add('active');
  }

  openEditFlightModal(flightId) {
    const flight = this.store.getFlights().find(f => f.id === flightId);
    if (!flight) return;

    this.editingFlightId = flightId;
    const modal = document.getElementById('flight-form-modal');
    const formTitle = document.getElementById('flight-form-title');
    if (!modal) return;

    formTitle.textContent = `Edit Flight ${flight.flightNumber}`;

    document.getElementById('form-date').value = flight.date || '';
    document.getElementById('form-flight-num').value = flight.flightNumber || '';
    document.getElementById('flight-from-input').value = flight.fromCode || '';
    document.getElementById('flight-to-input').value = flight.toCode || '';
    document.getElementById('form-dep-time').value = flight.depTime || '';
    document.getElementById('form-arr-time').value = flight.arrTime || '';
    document.getElementById('form-duration').value = flight.durationRaw || '';
    document.getElementById('form-airline').value = flight.airlineRaw || '';
    document.getElementById('form-aircraft').value = flight.aircraftRaw || '';
    document.getElementById('form-registration').value = flight.registration || '';
    document.getElementById('form-seat-num').value = flight.seatNumber || '';
    document.getElementById('form-seat-type').value = flight.seatType !== undefined ? flight.seatType : 0;
    document.getElementById('form-flight-class').value = flight.flightClass !== undefined ? flight.flightClass : 1;
    document.getElementById('form-flight-reason').value = flight.flightReason !== undefined ? flight.flightReason : 1;
    document.getElementById('form-note').value = flight.note || '';

    const statusBadge = document.getElementById('form-flight-lookup-status');
    if (statusBadge) {
      statusBadge.className = 'lookup-status-badge';
      statusBadge.innerHTML = '';
    }

    this.updateFormDistancePreview();

    // Close detail modal if open
    this.closeModal('flight-detail-modal');
    modal.classList.add('active');
  }

  triggerFlightAutofill(manual = false) {
    const flightNumInput = document.getElementById('form-flight-num');
    const statusBadge = document.getElementById('form-flight-lookup-status');
    if (!flightNumInput || !statusBadge) return;

    const val = flightNumInput.value.trim();
    if (!val || val.length < 2) {
      statusBadge.className = 'lookup-status-badge';
      statusBadge.innerHTML = '';
      return;
    }

    const match = lookupFlightSchedule(val, this.store.getFlights());
    if (match) {
      // Auto-fill matched details
      if (match.from) document.getElementById('flight-from-input').value = match.from;
      if (match.to) document.getElementById('flight-to-input').value = match.to;
      if (match.depTime) document.getElementById('form-dep-time').value = match.depTime;
      if (match.arrTime) document.getElementById('form-arr-time').value = match.arrTime;
      if (match.duration) document.getElementById('form-duration').value = match.duration;
      if (match.airline) document.getElementById('form-airline').value = match.airline;
      if (match.aircraft) document.getElementById('form-aircraft').value = match.aircraft;

      this.updateFormDistancePreview();

      statusBadge.className = 'lookup-status-badge active found';
      const srcLabel = match.source === 'flight_history' ? 'Your Past Logs' : 'Global Schedule DB';
      statusBadge.innerHTML = `⚡ <strong>Route Found (${escapeHtml(srcLabel)})</strong>: ${escapeHtml(match.from)} ➔ ${escapeHtml(match.to)} (${escapeHtml(match.airline || 'Standard Route')})`;
    } else {
      statusBadge.className = 'lookup-status-badge active not-found';
      statusBadge.innerHTML = `ℹ️ Route not in database — please fill details manually.`;
    }
  }

  saveFlightFromForm(e) {
    e.preventDefault();

    const fromCode = extractAirportCode(document.getElementById('flight-from-input').value);
    const toCode = extractAirportCode(document.getElementById('flight-to-input').value);
    
    if (!fromCode || !toCode) {
      alert('Please enter valid Origin and Destination airport codes.');
      return;
    }

    const fromAirport = getAirport(fromCode);
    const toAirport = getAirport(toCode);

    const dist = calculateDistance(
      fromAirport ? fromAirport.lat : 0,
      fromAirport ? fromAirport.lon : 0,
      toAirport ? toAirport.lat : 0,
      toAirport ? toAirport.lon : 0
    );

    const dateStr = document.getElementById('form-date').value;
    const flightNum = document.getElementById('form-flight-num').value.trim() || '—';
    const depTime = document.getElementById('form-dep-time').value.trim();
    const arrTime = document.getElementById('form-arr-time').value.trim();
    let durationRaw = document.getElementById('form-duration').value.trim();
    
    let durationMins = 0;
    if (durationRaw) {
      const parts = durationRaw.split(':').map(Number);
      if (parts.length >= 2) durationMins = parts[0] * 60 + parts[1];
    }
    if (durationMins === 0 && dist.km > 0) {
      durationMins = Math.round((dist.km / 780) * 60 + 30);
      durationRaw = `${String(Math.floor(durationMins/60)).padStart(2,'0')}:${String(durationMins%60).padStart(2,'0')}:00`;
    }

    const airlineRaw = document.getElementById('form-airline').value.trim();
    const aircraftRaw = document.getElementById('form-aircraft').value.trim();
    const registration = document.getElementById('form-registration').value.trim().toUpperCase();
    const seatNum = document.getElementById('form-seat-num').value.trim().toUpperCase();
    const seatType = parseInt(document.getElementById('form-seat-type').value) || 0;
    const flightClass = parseInt(document.getElementById('form-flight-class').value) || 1;
    const flightReason = parseInt(document.getElementById('form-flight-reason').value) || 1;
    const note = document.getElementById('form-note').value.trim();

    const flightData = {
      date: dateStr,
      flightNumber: flightNum,
      fromRaw: `${fromAirport.city} (${fromCode}/${fromAirport.icao})`,
      toRaw: `${toAirport.city} (${toCode}/${toAirport.icao})`,
      fromCode: fromCode,
      toCode: toCode,
      fromAirport: fromAirport,
      toAirport: toAirport,
      depTime: depTime,
      arrTime: arrTime,
      durationRaw: durationRaw,
      durationMinutes: durationMins,
      distanceKm: dist.km,
      distanceMiles: dist.mi,
      distanceNm: dist.nm,
      airlineRaw: airlineRaw,
      airlineCode: extractAirlineCode(airlineRaw),
      aircraftRaw: aircraftRaw,
      aircraftCode: extractAircraftCode(aircraftRaw),
      registration: registration,
      seatNumber: seatNum,
      seatType: seatType,
      seatTypeLabel: SEAT_TYPES[seatType] || "Unspecified",
      flightClass: flightClass,
      flightClassLabel: FLIGHT_CLASSES[flightClass] || "Economy",
      flightReason: flightReason,
      flightReasonLabel: FLIGHT_REASONS[flightReason] || "Leisure",
      note: note,
      isFuture: isFutureFlightDate(dateStr)
    };

    if (this.editingFlightId) {
      this.store.updateFlight(this.editingFlightId, flightData);
    } else {
      flightData.id = `fl_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
      this.store.addFlight(flightData);
    }

    this.closeModal('flight-form-modal');
  }

  confirmDeleteFlight(flightId) {
    if (confirm('Are you sure you want to delete this flight entry?')) {
      this.store.deleteFlight(flightId);
      this.closeModal('flight-detail-modal');
      this.showToast('🗑️ Deleted 1 flight', true);
    }
  }

  confirmDeleteSelectedFlights() {
    const selectedIds = this.flightManager.getSelectedIds();
    if (selectedIds.length === 0) return;

    const count = selectedIds.length;
    const confirmed = confirm(
      `Delete ${count} selected flight${count === 1 ? '' : 's'}?\n\nYou can click "Undo" right after if you change your mind.`
    );
    if (!confirmed) return;

    const removed = this.store.deleteFlights(selectedIds);
    this.flightManager.clearSelection();
    if (removed > 0) {
      this.showToast(`🗑️ Deleted ${removed} flight${removed === 1 ? '' : 's'}`, true);
    }
  }

  exportSelectedFlightsCSV() {
    const selected = this.flightManager.getSelectedFlights();
    if (selected.length === 0) return;

    const csvContent = exportToFlightradarCSV(selected);
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `airplanemode_selected_${selected.length}_flights_${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    this.showToast(`📄 Exported ${selected.length} selected flight${selected.length === 1 ? '' : 's'} to CSV`, false);
  }

  updateFormDistancePreview() {
    const fromCode = extractAirportCode(document.getElementById('flight-from-input').value);
    const toCode = extractAirportCode(document.getElementById('flight-to-input').value);
    const previewEl = document.getElementById('form-dist-preview');

    const ap1 = fromCode ? getAirport(fromCode) : null;
    const ap2 = toCode ? getAirport(toCode) : null;
    if (ap1 && ap2 && (ap1.lat || ap1.lon) && (ap2.lat || ap2.lon)) {
      const dist = calculateDistance(ap1.lat, ap1.lon, ap2.lat, ap2.lon);
      if (previewEl) {
        previewEl.innerHTML = `✈️ Estimated Distance: <strong>${dist.km.toLocaleString()} km</strong> (${dist.mi.toLocaleString()} mi)`;
      }
    } else if (previewEl) {
      previewEl.textContent = "—";
    }
  }

  // --- Autocomplete Helper for Airport Inputs ---
  setupAirportAutocomplete(inputId, suggestionsId) {
    const input = document.getElementById(inputId);
    const suggestions = document.getElementById(suggestionsId);
    if (!input || !suggestions) return;

    input.addEventListener('input', () => {
      const q = input.value.trim();
      if (q.length < 1) {
        suggestions.innerHTML = '';
        suggestions.classList.remove('active');
        return;
      }

      const matches = searchAirports(q, 8);

      if (matches.length === 0) {
        suggestions.innerHTML = '<div class="sugg-item empty">No matching airport found</div>';
      } else {
        suggestions.innerHTML = matches.map(([iata, ap]) => `
          <div class="sugg-item" data-code="${escapeHtml(iata)}">
            <span class="sugg-code">${escapeHtml(iata)}</span>
            <div class="sugg-meta">
              <strong>${escapeHtml(ap.city)}</strong>
              <small>${escapeHtml(ap.name)} • ${escapeHtml(ap.country)}</small>
            </div>
          </div>
        `).join('');

        suggestions.querySelectorAll('.sugg-item').forEach(item => {
          item.addEventListener('click', () => {
            input.value = item.dataset.code;
            suggestions.innerHTML = '';
            suggestions.classList.remove('active');
            this.updateFormDistancePreview();
          });
        });
      }

      suggestions.classList.add('active');
      this.updateFormDistancePreview();
    });

    document.addEventListener('click', (e) => {
      if (!input.contains(e.target) && !suggestions.contains(e.target)) {
        suggestions.classList.remove('active');
      }
    });
  }

  // --- CSV Import & Export ---

  openImportModal() {
    const modal = document.getElementById('csv-import-modal');
    const previewContainer = document.getElementById('csv-import-preview');
    if (modal) {
      if (previewContainer) previewContainer.innerHTML = '';
      modal.classList.add('active');
    }
  }

  handleCSVFileSelected(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target.result;
      this.parsedImportFlights = parseFlightradarCSV(text);
      this.renderCSVImportPreview(this.parsedImportFlights);
    };
    reader.readAsText(file);
  }

  renderCSVImportPreview(flights) {
    const container = document.getElementById('csv-import-preview');
    if (!container) return;

    if (flights.length === 0) {
      container.innerHTML = `<div class="alert alert-danger">Could not parse any valid flights from the CSV. Please ensure standard myflightradar24 format.</div>`;
      return;
    }

    const existingCount = this.store.getFlights().length;
    const defaultMerge = existingCount > 0;

    container.innerHTML = `
      <div class="import-preview-box">
        <div class="alert alert-success">
          ✅ Successfully parsed <strong>${flights.length} flight${flights.length === 1 ? '' : 's'}</strong>! Ready to import.
        </div>
        <div class="preview-table-wrap">
          <table class="flight-table sub-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Flight #</th>
                <th>Route</th>
                <th>Airline</th>
                <th>Aircraft</th>
                <th>Distance</th>
              </tr>
            </thead>
            <tbody>
              ${flights.slice(0, 5).map(f => `
                <tr>
                  <td>${escapeHtml(f.date)}</td>
                  <td><strong>${escapeHtml(f.flightNumber)}</strong></td>
                  <td>${escapeHtml(f.fromCode)} ➔ ${escapeHtml(f.toCode)}</td>
                  <td>${escapeHtml(f.airlineCode || f.airlineRaw)}</td>
                  <td>${escapeHtml(f.aircraftCode || f.aircraftRaw)}</td>
                  <td>${(f.distanceKm || 0).toLocaleString()} km</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
          ${flights.length > 5 ? `<div class="text-muted text-center p-2">+ ${flights.length - 5} more flights</div>` : ''}
        </div>
        <div class="import-mode-choice mt-3">
          <label>
            <input type="radio" name="import-mode" value="merge" ${defaultMerge ? 'checked' : ''} onchange="window.app.onCSVImportModeChange(this.value)">
            Merge with current flights (Recommended)
          </label>
          <label class="ml-4">
            <input type="radio" name="import-mode" value="replace" ${!defaultMerge ? 'checked' : ''} onchange="window.app.onCSVImportModeChange(this.value)">
            Overwrite current log
          </label>
        </div>
        <div id="csv-overwrite-warning" class="alert alert-warning mt-3" style="display: ${!defaultMerge && existingCount > 0 ? 'block' : 'none'};">
          ⚠️ <strong>Overwrite Warning:</strong> Importing in overwrite mode will replace all <strong>${existingCount} existing flight${existingCount === 1 ? '' : 's'}</strong> in your current logbook.
        </div>
        <div class="modal-footer mt-4 flex justify-end gap-2">
          <button type="button" class="btn btn-secondary" onclick="window.app.cancelCSVImport()">✕ Cancel</button>
          <button type="button" class="btn btn-primary" onclick="window.app.confirmImport()">Import ${flights.length} Flight${flights.length === 1 ? '' : 's'}</button>
        </div>
      </div>
    `;
  }

  onCSVImportModeChange(mode) {
    const warnEl = document.getElementById('csv-overwrite-warning');
    const existingCount = this.store.getFlights().length;
    if (warnEl) {
      warnEl.style.display = (mode === 'replace' && existingCount > 0) ? 'block' : 'none';
    }
  }

  cancelCSVImport() {
    this.parsedImportFlights = [];
    const container = document.getElementById('csv-import-preview');
    const fileInput = document.getElementById('csv-file-input');
    if (container) container.innerHTML = '';
    if (fileInput) fileInput.value = '';
    this.closeModal('csv-import-modal');
    this.showToast('Batch CSV import cancelled', false);
  }

  confirmImport() {
    if (!this.parsedImportFlights || this.parsedImportFlights.length === 0) return;
    const mode = document.querySelector('input[name="import-mode"]:checked')?.value || 'merge';
    const existingCount = this.store.getFlights().length;
    const incomingCount = this.parsedImportFlights.length;

    if (mode === 'replace' && existingCount > 0) {
      const ok = confirm(
        `⚠️ Overwrite your current flight log?\n\nThis will replace all ${existingCount} existing flight${existingCount === 1 ? '' : 's'} with ${incomingCount} imported flight${incomingCount === 1 ? '' : 's'}.\n\nYou can still click "Undo" right after importing if needed.`
      );
      if (!ok) return;
    }

    const addedCount = this.store.importFlights(this.parsedImportFlights, mode);
    this.parsedImportFlights = [];
    const container = document.getElementById('csv-import-preview');
    const fileInput = document.getElementById('csv-file-input');
    if (container) container.innerHTML = '';
    if (fileInput) fileInput.value = '';

    this.closeModal('csv-import-modal');
    this.switchTab('flights');

    const msg = mode === 'replace'
      ? `✅ Replaced log with ${incomingCount} imported flight${incomingCount === 1 ? '' : 's'}`
      : `✅ Merged ${addedCount} new flight${addedCount === 1 ? '' : 's'} (${incomingCount - addedCount} duplicate${incomingCount - addedCount === 1 ? '' : 's'} skipped)`;
    this.showToast(msg, true);
  }

  exportCSV() {
    const flights = this.store.getFlights();
    const csvContent = exportToFlightradarCSV(flights);
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `myflightradar24_export_${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  exportJSON() {
    const flights = this.store.getFlights();
    const jsonContent = JSON.stringify(flights, null, 2);
    const blob = new Blob([jsonContent], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `airplanemode_backup_${new Date().toISOString().split('T')[0]}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  resetData() {
    if (confirm('Reset your flight log back to the starter demo dataset (2 flights)?')) {
      this.store.resetToSample();
      this.showToast('🔄 Reloaded starter demo flights', true);
    }
  }

  clearData() {
    if (confirm('Are you sure you want to clear all flights from your log? You can click Undo right after if needed.')) {
      this.store.clearAll();
      this.showToast('🗑️ Cleared flight log', true);
    }
  }

  // --- Undo Toast & Data Backup Undo Banner ---

  showToast(message, showUndo = false) {
    const bar = document.getElementById('undo-toast-bar');
    const msgEl = document.getElementById('undo-toast-message');
    const undoBtn = document.getElementById('undo-toast-btn');
    if (!bar || !msgEl) return;

    if (this._toastTimer) {
      clearTimeout(this._toastTimer);
      this._toastTimer = null;
    }

    msgEl.textContent = message;
    if (undoBtn) {
      undoBtn.style.display = (showUndo && this.store.getUndoSnapshot()) ? 'inline-flex' : 'none';
    }
    bar.style.display = 'flex';
    this.renderUndoBanner();

    this._toastTimer = setTimeout(() => {
      this.hideToast();
    }, showUndo ? 15000 : 5500);
  }

  hideToast() {
    const bar = document.getElementById('undo-toast-bar');
    if (bar) bar.style.display = 'none';
    if (this._toastTimer) {
      clearTimeout(this._toastTimer);
      this._toastTimer = null;
    }
  }

  undoLastChange() {
    const snap = this.store.undoLastAction();
    if (!snap) {
      this.hideToast();
      return;
    }
    this.flightManager.clearSelection();
    this.hideToast();
    this.renderUndoBanner();
    this.showToast(`↩️ Undid: ${snap.label} (restored ${snap.previousCount} flight${snap.previousCount === 1 ? '' : 's'})`, false);
  }

  renderUndoBanner() {
    const el = document.getElementById('io-undo-banner');
    if (!el) return;
    const snap = this.store.getUndoSnapshot();
    if (!snap || this.isReadOnlyShareMode) {
      el.style.display = 'none';
      el.innerHTML = '';
      return;
    }
    el.style.display = 'flex';
    el.innerHTML = `
      <span class="io-undo-text">Last change: <strong>${escapeHtml(snap.label)}</strong></span>
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.app.undoLastChange()">↩️ Undo (${snap.previousCount} flights)</button>
    `;
  }

  // --- Yearly Recap Modal ---

  openRecapModal(year = null, mode = 'story') {
    const targetYear = year || (this.activeHomeYear !== 'all' && this.activeHomeYear !== 'future' ? this.activeHomeYear : null);
    this.recap.open(targetYear, mode);
  }

  // --- Filtering Helpers ---

  filterByYear(year) {
    this.switchTab('flights');
    this.setHomeYearFilter(year, false);
  }

  filterByPair(from, to) {
    this.switchTab('flights');
    const searchInput = document.getElementById('flight-search-input');
    if (searchInput) searchInput.value = `${from}`;
    this.flightManager.setSearch(`${from}`);
  }

  zoomMapTo(iataCode) {
    this.switchTab('map');
    this.map.zoomToAirport(iataCode);
  }

  clearSearchFilters() {
    const searchInput = document.getElementById('flight-search-input');
    const classSelect = document.getElementById('filter-class-select');
    if (searchInput) searchInput.value = '';
    if (classSelect) classSelect.value = 'all';
    this.flightManager.setSearch('');
    this.flightManager.setClassFilter('all');
    this.map.setFilter({ search: '', airline: 'all', aircraft: 'all' });
    this.setHomeYearFilter('all', false);
  }

  // --- Event Listeners Attachment ---

  attachEventListeners() {
    // Navigation Tabs
    document.querySelectorAll('.nav-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        this.switchTab(btn.dataset.tab);
      });
    });

    // Global Search Input
    const searchInput = document.getElementById('flight-search-input');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        const val = e.target.value;
        this.flightManager.setSearch(val);
        this.map.setFilter({ search: val });
      });
    }

    // Filter Year Select (synced with home map year pills)
    const yearSelect = document.getElementById('filter-year-select');
    if (yearSelect) {
      yearSelect.addEventListener('change', (e) => {
        this.setHomeYearFilter(e.target.value, false);
      });
    }

    // Filter Class Select
    const classSelect = document.getElementById('filter-class-select');
    if (classSelect) {
      classSelect.addEventListener('change', (e) => {
        this.flightManager.setClassFilter(e.target.value);
      });
    }

    // Flight Edit Form Submit
    const flightForm = document.getElementById('flight-edit-form');
    if (flightForm) {
      flightForm.addEventListener('submit', (e) => this.saveFlightFromForm(e));
    }

    // Live Flight Number Auto-Lookup on typing
    const flightNumInput = document.getElementById('form-flight-num');
    if (flightNumInput) {
      let autofillTimeout;
      flightNumInput.addEventListener('input', () => {
        clearTimeout(autofillTimeout);
        autofillTimeout = setTimeout(() => {
          this.triggerFlightAutofill(false);
        }, 350);
      });
    }

    // Drag and drop CSV upload
    const dropZone = document.getElementById('csv-drop-zone');
    const fileInput = document.getElementById('csv-file-input');
    if (dropZone && fileInput) {
      dropZone.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', (e) => {
        if (e.target.files && e.target.files[0]) {
          this.handleCSVFileSelected(e.target.files[0]);
        }
      });
      dropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropZone.classList.add('drag-over');
      });
      dropZone.addEventListener('dragleave', () => {
        dropZone.classList.remove('drag-over');
      });
      dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropZone.classList.remove('drag-over');
        if (e.dataTransfer.files && e.dataTransfer.files[0]) {
          this.handleCSVFileSelected(e.dataTransfer.files[0]);
        }
      });
    }

    // Modal Close buttons
    document.querySelectorAll('.modal-close-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const modal = btn.closest('.modal-overlay');
        if (modal) this.closeModal(modal);
      });
    });

    // Close modal when clicking outside content
    document.querySelectorAll('.modal-overlay').forEach(modal => {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) this.closeModal(modal);
      });
    });

    // Keyboard shortcuts: Escape closes modals, Left/Right advances Yearly Recap slides
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-overlay.active').forEach(modal => {
          this.closeModal(modal);
        });
        return;
      }
      const recapModal = document.getElementById('recap-modal');
      if (recapModal && recapModal.classList.contains('active')) {
        if (e.key === 'ArrowRight') this.recap.nextSlide();
        else if (e.key === 'ArrowLeft') this.recap.prevSlide();
      }
    });

    // Release camera immediately if user switches apps or tabs on mobile
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.scannerStream) {
        this.stopBarcodeScanner();
      }
    });
  }

  closeModal(modalId) {
    const modal = typeof modalId === 'string' ? document.getElementById(modalId) : modalId;
    if (modal) {
      modal.classList.remove('active');
      if (modal.id === 'smart-ingest-modal') {
        this.stopBarcodeScanner();
      } else if (modal.id === 'recap-modal') {
        this.recap.close();
      }
    }
  }

  openAdvancedSettings() {
    this.closeModal('smart-ingest-modal');
    this.switchTab('io');
    const keyConfig = document.getElementById('smart-key-config');
    if (keyConfig) keyConfig.style.display = 'block';
  }

  // =========================================================================
  // Smart Ingestion & Live Boarding Pass Barcode Scanner Handlers
  // =========================================================================

  openSmartIngestModal() {
    const modal = document.getElementById('smart-ingest-modal');
    if (modal) {
      this.clearSmartModalFile();
      this.currentSmartExtracted = [];
      const resContainer = document.getElementById('smart-modal-extracted-results');
      if (resContainer) resContainer.style.display = 'none';
      modal.classList.add('active');
      warmupBarcodeScanner();
    }
  }

  openPwaInstallModal() {
    const modal = document.getElementById('pwa-install-modal');
    if (modal) modal.classList.add('active');
  }

  triggerNativePwaInstall() {
    if (this.deferredPwaPrompt) {
      this.deferredPwaPrompt.prompt();
      this.deferredPwaPrompt.userChoice.then(choice => {
        if (choice.outcome === 'accepted') {
          this.closeModal('pwa-install-modal');
        }
        this.deferredPwaPrompt = null;
      });
    }
  }

  triggerSmartFileInput(context) {
    const id = context === 'modal' ? 'smart-modal-file-input' : 'smart-file-input';
    const input = document.getElementById(id);
    if (input) {
      input.click();
    }
  }

  onFileInputChanged(inputEl, context) {
    if (inputEl && inputEl.files && inputEl.files.length > 0) {
      const files = Array.from(inputEl.files);
      this.handleSmartFilesSelected(files, context);
      inputEl.value = '';
    }
  }

  setupSmartIngestDropzones() {
    // 1. In Tab IO
    const smartZone = document.getElementById('smart-file-zone');
    const smartInput = document.getElementById('smart-file-input');
    if (smartZone && smartInput) {
      smartZone.addEventListener('dragover', (e) => { e.preventDefault(); smartZone.classList.add('drag-over'); });
      smartZone.addEventListener('dragleave', () => smartZone.classList.remove('drag-over'));
      smartZone.addEventListener('drop', (e) => {
        e.preventDefault();
        smartZone.classList.remove('drag-over');
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          this.handleSmartFilesSelected(Array.from(e.dataTransfer.files), 'io');
        }
      });
    }

    // 2. In Modal
    const modalZone = document.getElementById('smart-modal-file-zone');
    const modalInput = document.getElementById('smart-modal-file-input');
    if (modalZone && modalInput) {
      modalZone.addEventListener('dragover', (e) => { e.preventDefault(); modalZone.classList.add('drag-over'); });
      modalZone.addEventListener('dragleave', () => modalZone.classList.remove('drag-over'));
      modalZone.addEventListener('drop', (e) => {
        e.preventDefault();
        modalZone.classList.remove('drag-over');
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          this.handleSmartFilesSelected(Array.from(e.dataTransfer.files), 'modal');
        }
      });
    }
  }

  setSmartIngestMode(mode) {
    if (mode !== 'scan') this.stopBarcodeScanner();
    document.querySelectorAll('#tab-io .smart-mode-tabs .smart-tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.smartMode === mode);
    });
    const scanZone = document.getElementById('smart-scan-zone');
    const fileZone = document.getElementById('smart-file-zone');
    const textZone = document.getElementById('smart-text-zone');
    const parseBtn = document.getElementById('smart-parse-btn');
    const dropIcon = document.getElementById('smart-drop-icon');
    const dropTitle = document.getElementById('smart-drop-title');
    const dropSub = document.getElementById('smart-drop-sub');
    const fileInput = document.getElementById('smart-file-input');

    if (scanZone) scanZone.style.display = mode === 'scan' ? 'flex' : 'none';
    if (fileZone) fileZone.style.display = (mode === 'image' || mode === 'pdf') ? 'block' : 'none';
    if (textZone) textZone.style.display = mode === 'text' ? 'block' : 'none';
    if (parseBtn) parseBtn.style.display = mode === 'scan' ? 'none' : 'inline-flex';

    if (mode === 'image') {
      if (dropIcon) dropIcon.textContent = '📸';
      if (dropTitle) dropTitle.textContent = 'Drop Boarding Pass Photos or Screenshots';
      if (dropSub) dropSub.textContent = 'Select one or multiple photos — decodes barcodes locally first, then AI/OCR';
      if (fileInput) { fileInput.accept = 'image/*,.png,.jpg,.jpeg,.heic,.webp'; fileInput.multiple = true; }
    } else if (mode === 'pdf') {
      if (dropIcon) dropIcon.textContent = '📑';
      if (dropTitle) dropTitle.textContent = 'Drop PDF E-Ticket or Boarding Pass here';
      if (dropSub) dropSub.textContent = 'or tap to browse PDF documents';
      if (fileInput) { fileInput.accept = 'application/pdf,.pdf'; fileInput.multiple = false; }
    } else if (mode === 'scan') {
      warmupBarcodeScanner();
    }
  }

  setSmartModalMode(mode) {
    if (mode !== 'scan') this.stopBarcodeScanner();
    document.querySelectorAll('#smart-ingest-modal .smart-tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.smartModalMode === mode);
    });
    const scanZone = document.getElementById('smart-modal-scan-zone');
    const fileZone = document.getElementById('smart-modal-file-zone');
    const textZone = document.getElementById('smart-modal-text-zone');
    const parseBtn = document.getElementById('smart-modal-parse-btn');
    const fileInput = document.getElementById('smart-modal-file-input');
    const dropIcon = fileZone ? fileZone.querySelector('.drop-icon') : null;
    const dropTitle = fileZone ? fileZone.querySelector('h4') : null;
    const dropSub = fileZone ? fileZone.querySelector('p') : null;

    if (scanZone) scanZone.style.display = mode === 'scan' ? 'flex' : 'none';
    if (fileZone) fileZone.style.display = (mode === 'image' || mode === 'pdf') ? 'block' : 'none';
    if (textZone) textZone.style.display = mode === 'text' ? 'block' : 'none';
    if (parseBtn) parseBtn.style.display = mode === 'scan' ? 'none' : 'inline-flex';

    if (mode === 'image') {
      if (dropIcon) dropIcon.textContent = '📸';
      if (dropTitle) dropTitle.textContent = 'Drop Boarding Pass Photos or Screenshots';
      if (dropSub) dropSub.textContent = 'Select one or multiple photos — decodes barcodes locally first';
      if (fileInput) { fileInput.accept = 'image/*,.png,.jpg,.jpeg,.heic,.webp'; fileInput.multiple = true; }
    } else if (mode === 'pdf') {
      if (dropIcon) dropIcon.textContent = '📑';
      if (dropTitle) dropTitle.textContent = 'Drop PDF E-Ticket or Boarding Pass here';
      if (dropSub) dropSub.textContent = 'or tap to browse PDF documents';
      if (fileInput) { fileInput.accept = 'application/pdf,.pdf'; fileInput.multiple = false; }
    } else if (mode === 'scan') {
      warmupBarcodeScanner();
    }
  }

  // --- Live Camera Boarding Pass Barcode Scanner (Batch Mode) ---

  async toggleBarcodeScanner(context = 'modal') {
    if (this.scannerStream && this.scannerContext === context) {
      this.stopBarcodeScanner();
      return;
    }
    await this.startBarcodeScanner(context);
  }

  _setScannerStatus(context, message, type = '') {
    const el = document.getElementById(`barcode-status-${context}`);
    if (!el) return;
    el.textContent = message;
    el.className = `barcode-status-bar ${type}`.trim();
  }

  _playScanBeep() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 1046;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      setTimeout(() => { osc.stop(); ctx.close(); }, 110);
    } catch (e) {}
  }

  async startBarcodeScanner(context = 'modal') {
    this.stopBarcodeScanner();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this._setScannerStatus(context, '⚠️ Live camera is unavailable in this browser. Tap "Upload Pass Photo(s)" instead.', 'error');
      return;
    }

    const video = document.getElementById(`barcode-video-${context}`);
    const viewport = document.getElementById(`barcode-viewport-${context}`);
    const toggleBtn = document.getElementById(`barcode-toggle-btn-${context}`);
    if (!video || !viewport) return;

    warmupBarcodeScanner();
    this._setScannerStatus(context, '⏳ Opening camera & loading barcode decoder...', '');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 }
        },
        audio: false
      });

      this.scannerStream = stream;
      this.scannerContext = context;
      this.scannerBusy = false;
      this.lastScannedRaw = '';
      this.lastScannedAt = 0;

      video.srcObject = stream;
      await video.play();

      viewport.classList.add('scanning');
      if (toggleBtn) toggleBtn.textContent = '⏹️ Stop Camera';
      this._setScannerStatus(context, '📷 Scanning... Hold boarding pass barcode steady inside the frame.', '');

      if (!this.scannerCanvas) {
        this.scannerCanvas = document.createElement('canvas');
      }

      this.scannerTimer = setInterval(() => {
        this._scanCameraFrame(context);
      }, 260);
    } catch (err) {
      this.stopBarcodeScanner();
      const msg = err?.name === 'NotAllowedError'
        ? '⚠️ Camera permission denied. Allow camera access or tap "Upload Pass Photo(s)".'
        : `⚠️ Could not open camera (${err?.message || 'unavailable'}). Tap "Upload Pass Photo(s)" instead.`;
      this._setScannerStatus(context, msg, 'error');
    }
  }

  stopBarcodeScanner() {
    if (this.scannerTimer) {
      clearInterval(this.scannerTimer);
      this.scannerTimer = null;
    }
    if (this.scannerStream) {
      this.scannerStream.getTracks().forEach(t => {
        try { t.stop(); } catch (e) {}
      });
      this.scannerStream = null;
    }

    ['io', 'modal'].forEach(ctx => {
      const video = document.getElementById(`barcode-video-${ctx}`);
      const viewport = document.getElementById(`barcode-viewport-${ctx}`);
      const toggleBtn = document.getElementById(`barcode-toggle-btn-${ctx}`);
      if (video) video.srcObject = null;
      if (viewport) viewport.classList.remove('scanning', 'scan-flash');
      if (toggleBtn) toggleBtn.textContent = '📷 Start Camera Scanner';
    });

    this.scannerContext = null;
    this.scannerBusy = false;
  }

  async _scanCameraFrame(context) {
    if (this.scannerBusy || !this.scannerStream || this.scannerContext !== context) return;
    const video = document.getElementById(`barcode-video-${context}`);
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;

    this.scannerBusy = true;
    try {
      const canvas = this.scannerCanvas;
      const scale = Math.min(1, 1280 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      const decoded = await decodeBoardingPassFromCanvas(canvas);
      if (!decoded || !decoded.flights || decoded.flights.length === 0) return;

      const now = Date.now();
      if (decoded.raw === this.lastScannedRaw && now - this.lastScannedAt < 3000) {
        return; // Cooldown so holding steady doesn't re-trigger
      }
      this.lastScannedRaw = decoded.raw;
      this.lastScannedAt = now;

      const enriched = this.smartIngest.enrichBCBPFlights(decoded.flights);
      const existing = Array.isArray(this.currentSmartExtracted) ? [...this.currentSmartExtracted] : [];
      const seenKeys = new Set(existing.map(f => `${f.date}_${f.flightNumber}_${f.fromCode}_${f.toCode}`));

      let addedCount = 0;
      const addedLabels = [];
      for (const fl of enriched) {
        const key = `${fl.date}_${fl.flightNumber}_${fl.fromCode}_${fl.toCode}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          existing.push(fl);
          addedCount++;
          addedLabels.push(`${fl.flightNumber} (${fl.fromCode}→${fl.toCode})`);
        }
      }

      const viewport = document.getElementById(`barcode-viewport-${context}`);
      if (viewport) {
        viewport.classList.add('scan-flash');
        setTimeout(() => viewport.classList.remove('scan-flash'), 450);
      }

      if (addedCount > 0) {
        this._playScanBeep();
        this.currentSmartExtracted = existing;
        const containerId = context === 'modal' ? 'smart-modal-extracted-results' : 'smart-extracted-results';
        const resultsEl = document.getElementById(containerId);
        if (resultsEl) resultsEl.style.display = 'block';
        this.renderSmartResults(existing, containerId);
        this._setScannerStatus(
          context,
          `✅ Scanned ${addedLabels.join(', ')} (${existing.length} queued) — slide next pass or tap Add below!`,
          'success'
        );
      } else {
        this._setScannerStatus(
          context,
          `ℹ️ Already queued (${enriched[0].flightNumber} ${enriched[0].fromCode}→${enriched[0].toCode}) — slide your next boarding pass.`,
          ''
        );
      }
    } catch (err) {
      console.warn('Camera frame scan note:', err);
    } finally {
      this.scannerBusy = false;
    }
  }

  handleSmartFilesSelected(files, context = 'io') {
    const fileList = Array.isArray(files) ? files : [files];
    if (fileList.length === 0) return;
    const firstFile = fileList[0];
    const isImage = (firstFile.type && firstFile.type.startsWith('image/')) ||
                    /\.(png|jpe?g|webp|heic|heif|bmp|gif|svg)$/i.test(firstFile.name);
    const isPdf = !isImage && (/\.pdf$/i.test(firstFile.name) || firstFile.type === 'application/pdf');

    if (context === 'io') {
      this.activeSmartFiles = fileList;
      if (isPdf) this.setSmartIngestMode('pdf');
      else this.setSmartIngestMode('image');

      const preview = document.getElementById('smart-file-preview');
      const imgEl = document.getElementById('smart-preview-img');
      const infoEl = document.getElementById('smart-preview-info');

      if (preview) preview.style.display = 'block';
      if (isImage) {
        const reader = new FileReader();
        reader.onload = (e) => {
          if (imgEl) { imgEl.src = e.target.result; imgEl.style.display = 'block'; }
          if (infoEl) {
            infoEl.textContent = fileList.length > 1
              ? `📸 ${fileList.length} boarding pass photos selected`
              : `📸 ${firstFile.name} (${(firstFile.size / 1024).toFixed(0)} KB)`;
          }
        };
        reader.readAsDataURL(firstFile);
      } else {
        if (imgEl) imgEl.style.display = 'none';
        if (infoEl) infoEl.textContent = `📑 ${firstFile.name} (${(firstFile.size / 1024).toFixed(0)} KB)`;
      }

      const resultsContainer = document.getElementById('smart-extracted-results');
      if (resultsContainer) {
        resultsContainer.style.display = 'block';
        resultsContainer.innerHTML = `<div class="text-center p-3 text-cyan animate-pulse">⚡ Scanning ${fileList.length > 1 ? `${fileList.length} photos` : 'file'} for boarding pass barcodes &amp; flight details...</div>`;
      }
      setTimeout(() => this.runSmartIngest(), 250);
    } else {
      this.activeSmartModalFiles = fileList;
      if (isPdf) this.setSmartModalMode('pdf');
      else this.setSmartModalMode('image');

      const preview = document.getElementById('smart-modal-preview');
      const imgEl = document.getElementById('smart-modal-preview-img');
      const infoEl = document.getElementById('smart-modal-preview-info');

      if (preview) preview.style.display = 'block';
      if (isImage) {
        const reader = new FileReader();
        reader.onload = (e) => {
          if (imgEl) { imgEl.src = e.target.result; imgEl.style.display = 'block'; }
          if (infoEl) {
            infoEl.textContent = fileList.length > 1
              ? `📸 ${fileList.length} boarding pass photos selected`
              : `📸 ${firstFile.name}`;
          }
        };
        reader.readAsDataURL(firstFile);
      } else {
        if (imgEl) imgEl.style.display = 'none';
        if (infoEl) infoEl.textContent = `📑 ${firstFile.name}`;
      }

      const resultsContainer = document.getElementById('smart-modal-extracted-results');
      if (resultsContainer) {
        resultsContainer.style.display = 'block';
        resultsContainer.innerHTML = `<div class="text-center p-3 text-cyan animate-pulse">⚡ Scanning ${fileList.length > 1 ? `${fileList.length} photos` : 'file'} for boarding pass barcodes &amp; flight details...</div>`;
      }
      setTimeout(() => this.runSmartModalIngest(), 250);
    }
  }

  clearSmartFile(e) {
    if (e) e.stopPropagation();
    this.activeSmartFiles = [];
    const preview = document.getElementById('smart-file-preview');
    const input = document.getElementById('smart-file-input');
    const res = document.getElementById('smart-extracted-results');
    if (preview) preview.style.display = 'none';
    if (input) input.value = '';
    if (res) res.style.display = 'none';
  }

  clearSmartModalFile(e) {
    if (e) e.stopPropagation();
    this.activeSmartModalFiles = [];
    const preview = document.getElementById('smart-modal-preview');
    const input = document.getElementById('smart-modal-file-input');
    const res = document.getElementById('smart-modal-extracted-results');
    if (preview) preview.style.display = 'none';
    if (input) input.value = '';
    if (res) res.style.display = 'none';
  }

  async runSmartIngest() {
    const btn = document.getElementById('smart-parse-btn');
    const resultsContainer = document.getElementById('smart-extracted-results');
    const activeTab = document.querySelector('#tab-io .smart-mode-tabs .smart-tab-btn.active')?.dataset.smartMode || 'image';

    if (btn) { btn.disabled = true; btn.textContent = '🧠 Extracting flight details...'; }
    if (resultsContainer) { 
      resultsContainer.style.display = 'block'; 
      resultsContainer.innerHTML = '<div class="text-center p-3 text-cyan animate-pulse">🧠 Scanning barcodes &amp; extracting flight segments...</div>'; 
    }

    try {
      let extracted = [];
      if (activeTab === 'text') {
        const textVal = document.getElementById('smart-text-input')?.value || '';
        extracted = await this.smartIngest.parseText(textVal);
      } else if (activeTab === 'image') {
        if (!this.activeSmartFiles || this.activeSmartFiles.length === 0) {
          throw new Error('Please select or drop one or more boarding pass photos/screenshots first.');
        }
        extracted = await this.smartIngest.parseImageFiles(this.activeSmartFiles);
      } else {
        if (!this.activeSmartFiles || this.activeSmartFiles.length === 0) {
          throw new Error('Please select or drop a PDF e-ticket first.');
        }
        extracted = await this.smartIngest.parsePdfFile(this.activeSmartFiles[0]);
      }

      this.currentSmartExtracted = extracted;
      this.renderSmartResults(extracted, 'smart-extracted-results');
    } catch (err) {
      if (resultsContainer) {
        if (err.message === 'API_KEY_REQUIRED') {
          resultsContainer.innerHTML = `
            <div class="alert alert-warning p-3">
              <div class="flex items-center gap-2 font-bold mb-1">
                <span>🔑</span>
                <span>Gemini API Key Required for Screenshot Scanning</span>
              </div>
              <p class="text-xs text-muted mb-2">No barcode was detected on this screenshot. Sign in to use server AI vision, or enter your free Google AI Studio key:</p>
              <div class="flex gap-2">
                <input type="password" id="inline-gemini-key-io" class="form-control form-control-sm" placeholder="AIzaSy...">
                <button class="btn btn-primary btn-sm" onclick="window.app.saveInlineGeminiKey('io')">Save & Extract</button>
              </div>
              <small class="text-muted text-xs mt-2 block">Get a free key in 10s from <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener" class="text-cyan underline font-semibold">Google AI Studio</a>. Saved locally in your browser.</small>
            </div>
          `;
        } else {
          resultsContainer.innerHTML = `<div class="alert alert-danger">⚠️ ${escapeHtml(err.message)}</div>`;
        }
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '✨ Extract Flight Details'; }
    }
  }

  async runSmartModalIngest() {
    const btn = document.getElementById('smart-modal-parse-btn');
    const resultsContainer = document.getElementById('smart-modal-extracted-results');
    const activeTab = document.querySelector('#smart-ingest-modal .smart-tab-btn.active')?.dataset.smartModalMode || 'image';

    if (btn) { btn.disabled = true; btn.textContent = '🧠 Extracting...'; }
    if (resultsContainer) { 
      resultsContainer.style.display = 'block'; 
      resultsContainer.innerHTML = '<div class="text-center p-3 text-cyan animate-pulse">🧠 Scanning barcodes &amp; parsing flight details...</div>'; 
    }

    try {
      let extracted = [];
      if (activeTab === 'text') {
        const textVal = document.getElementById('smart-modal-text-input')?.value || '';
        extracted = await this.smartIngest.parseText(textVal);
      } else if (activeTab === 'image') {
        if (!this.activeSmartModalFiles || this.activeSmartModalFiles.length === 0) {
          throw new Error('Please choose one or more boarding pass photos/screenshots first.');
        }
        extracted = await this.smartIngest.parseImageFiles(this.activeSmartModalFiles);
      } else {
        if (!this.activeSmartModalFiles || this.activeSmartModalFiles.length === 0) {
          throw new Error('Please choose a PDF e-ticket first.');
        }
        extracted = await this.smartIngest.parsePdfFile(this.activeSmartModalFiles[0]);
      }

      this.currentSmartExtracted = extracted;
      this.renderSmartResults(extracted, 'smart-modal-extracted-results');
    } catch (err) {
      if (resultsContainer) {
        if (err.message === 'API_KEY_REQUIRED') {
          resultsContainer.innerHTML = `
            <div class="alert alert-warning p-3">
              <div class="flex items-center gap-2 font-bold mb-1">
                <span>🔑</span>
                <span>Gemini API Key Required for Screenshot Vision</span>
              </div>
              <p class="text-xs text-muted mb-2">No barcode was detected on this screenshot. Sign in to use server AI vision, or enter your free Google AI Studio key:</p>
              <div class="flex gap-2">
                <input type="password" id="inline-gemini-key-modal" class="form-control form-control-sm" placeholder="AIzaSy...">
                <button class="btn btn-primary btn-sm" onclick="window.app.saveInlineGeminiKey('modal')">Save & Extract</button>
              </div>
              <small class="text-muted text-xs mt-2 block">Get a free key in 10s from <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener" class="text-cyan underline font-semibold">Google AI Studio</a>. Saved locally in your browser.</small>
            </div>
          `;
        } else {
          resultsContainer.innerHTML = `<div class="alert alert-danger">⚠️ ${escapeHtml(err.message)}</div>`;
        }
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '✨ Extract Flights'; }
    }
  }

  saveInlineGeminiKey(context) {
    const input = document.getElementById(`inline-gemini-key-${context}`);
    if (input && input.value.trim()) {
      this.smartIngest.setApiKey(input.value.trim());
      if (context === 'modal') {
        this.runSmartModalIngest();
      } else {
        this.runSmartIngest();
      }
    }
  }

  renderSmartResults(flights, containerId) {
    const container = document.getElementById(containerId);
    if (!container) return;

    if (!flights || flights.length === 0) {
      container.innerHTML = `<div class="alert alert-danger">No flights detected.</div>`;
      return;
    }

    this.currentSmartExtracted = flights;
    const safeCid = escapeJsAttr(containerId);

    container.innerHTML = `
      <div class="smart-results-card">
        <div class="flex items-center justify-between mb-3 flex-wrap gap-2">
          <div>
            <h4 class="text-white font-bold">🎉 Extracted ${flights.length} Flight${flights.length > 1 ? 's' : ''}</h4>
            <small class="text-muted text-xs">Review or tap ✏️ to edit details before adding to logbook</small>
          </div>
          <div class="flex items-center gap-2 flex-wrap">
            <button type="button" class="btn btn-secondary btn-sm" onclick="window.app.cancelSmartImport('${safeCid}')">
              ✕ Cancel
            </button>
            <button type="button" class="btn btn-primary btn-sm" onclick="window.app.confirmAllSmartFlights('${safeCid}')">
              ✅ Add ${flights.length} Flight${flights.length > 1 ? 's' : ''} to Logbook
            </button>
          </div>
        </div>

        <div class="smart-flights-list">
          ${flights.map((f, idx) => `
            <div class="smart-flight-item glass-card mb-3 p-3" id="smart-card-${idx}">
              <div class="flex items-center justify-between flex-wrap gap-2">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="airline-badge font-bold">${escapeHtml(f.airlineCode || '✈️')}</span>
                  <input type="text" class="form-control form-control-sm font-bold text-cyan" style="width: 90px; text-transform: uppercase;" value="${escapeHtml(f.flightNumber)}" onchange="window.app.updateExtractedFlight(${idx}, 'flightNumber', this.value, '${safeCid}')" placeholder="Flight #">
                  <input type="date" class="form-control form-control-sm text-xs" style="width: 130px;" value="${escapeHtml(f.date)}" onchange="window.app.updateExtractedFlight(${idx}, 'date', this.value, '${safeCid}')">
                  ${f.source === 'barcode' ? `<span class="barcode-decoded-pill" title="Decoded locally from boarding pass barcode">🏁 ${escapeHtml(f.barcodeFormat || 'Barcode')}</span>` : ''}
                  ${f.dateYearInferred ? `<span class="barcode-year-hint" title="Barcode only encodes day-of-year; verify year for older passes">📅 Check year</span>` : ''}
                </div>
                <div class="flex items-center gap-1">
                  <button type="button" class="btn btn-secondary btn-xs" onclick="window.app.toggleEditExtractedFlight(${idx})" title="Edit Details">✏️ Edit</button>
                  <button type="button" class="btn btn-danger btn-xs" onclick="window.app.removeExtractedFlight(${idx}, '${safeCid}')" title="Remove Segment">🗑️</button>
                </div>
              </div>

              <!-- Route Origin ➔ Destination Row -->
              <div class="smart-route-row flex items-center gap-2 my-2 flex-wrap">
                <div class="flex items-center gap-1">
                  <label class="text-xs text-muted">From:</label>
                  <input type="text" maxlength="3" class="form-control form-control-sm text-center font-bold font-mono text-cyan" style="width: 60px; text-transform: uppercase;" value="${escapeHtml(f.fromCode)}" onchange="window.app.updateExtractedFlight(${idx}, 'fromCode', this.value, '${safeCid}')">
                </div>
                <span class="route-arrow text-amber">➔</span>
                <div class="flex items-center gap-1">
                  <label class="text-xs text-muted">To:</label>
                  <input type="text" maxlength="3" class="form-control form-control-sm text-center font-bold font-mono text-cyan" style="width: 60px; text-transform: uppercase;" value="${escapeHtml(f.toCode)}" onchange="window.app.updateExtractedFlight(${idx}, 'toCode', this.value, '${safeCid}')">
                </div>
                <span class="text-xs text-muted">(${(f.distanceKm || 0).toLocaleString()} km)</span>
              </div>

              <!-- Quick Info Badge Row -->
              <div class="flex items-center justify-between text-xs text-muted mt-1 flex-wrap gap-2">
                <span>⏱️ ${escapeHtml(f.depTime || '—')} ➔ ${escapeHtml(f.arrTime || '—')}</span>
                <span>💺 Seat: <strong>${escapeHtml(f.seatNumber || '—')}</strong></span>
                <span>🛩️ ${escapeHtml(f.aircraftRaw || 'Airbus/Boeing')}</span>
              </div>

              <!-- Collapsible Full Detail Editor -->
              <div class="smart-full-editor mt-3 pt-2 border-t border-subtle" id="smart-editor-${idx}" style="display: none;">
                <div class="grid grid-cols-2 gap-2 text-xs">
                  <div>
                    <label class="text-muted block mb-1">Departure Time</label>
                    <input type="text" class="form-control form-control-sm" value="${escapeHtml(f.depTime || '10:00:00')}" placeholder="HH:MM:SS" onchange="window.app.updateExtractedFlight(${idx}, 'depTime', this.value, '${safeCid}')">
                  </div>
                  <div>
                    <label class="text-muted block mb-1">Arrival Time</label>
                    <input type="text" class="form-control form-control-sm" value="${escapeHtml(f.arrTime || '18:00:00')}" placeholder="HH:MM:SS" onchange="window.app.updateExtractedFlight(${idx}, 'arrTime', this.value, '${safeCid}')">
                  </div>
                  <div>
                    <label class="text-muted block mb-1">Seat Number</label>
                    <input type="text" class="form-control form-control-sm" value="${escapeHtml(f.seatNumber || '')}" placeholder="e.g. 14B" onchange="window.app.updateExtractedFlight(${idx}, 'seatNumber', this.value, '${safeCid}')">
                  </div>
                  <div>
                    <label class="text-muted block mb-1">Cabin Class</label>
                    <select class="form-control form-control-sm" onchange="window.app.updateExtractedFlight(${idx}, 'flightClass', parseInt(this.value), '${safeCid}')">
                      <option value="1" ${f.flightClass === 1 ? 'selected' : ''}>Economy</option>
                      <option value="2" ${f.flightClass === 2 ? 'selected' : ''}>Premium Economy</option>
                      <option value="3" ${f.flightClass === 3 ? 'selected' : ''}>Business Class</option>
                      <option value="4" ${f.flightClass === 4 ? 'selected' : ''}>First Class</option>
                    </select>
                  </div>
                  <div class="col-span-2">
                    <label class="text-muted block mb-1">Aircraft Model</label>
                    <input type="text" class="form-control form-control-sm" value="${escapeHtml(f.aircraftRaw || '')}" placeholder="e.g. Boeing 777-300ER" onchange="window.app.updateExtractedFlight(${idx}, 'aircraftRaw', this.value, '${safeCid}')">
                  </div>
                </div>
              </div>

            </div>
          `).join('')}
        </div>
      </div>
    `;
  }

  toggleEditExtractedFlight(index) {
    const editor = document.getElementById(`smart-editor-${index}`);
    if (editor) {
      const isHidden = editor.style.display === 'none';
      editor.style.display = isHidden ? 'block' : 'none';
    }
  }

  updateExtractedFlight(index, field, value, containerId) {
    if (!this.currentSmartExtracted || !this.currentSmartExtracted[index]) return;
    const item = this.currentSmartExtracted[index];
    item[field] = value;

    if (field === 'flightNumber') {
      const fn = (value || '').toUpperCase().replace(/\s+/g, '');
      item.flightNumber = fn;
      item.airlineCode = fn.slice(0, 2);
      item.airlineRaw = AIRLINES[item.airlineCode]?.name || item.airlineRaw || 'Commercial Airline';
    }

    if (field === 'fromCode' || field === 'toCode') {
      item.fromCode = (item.fromCode || '').toUpperCase().trim();
      item.toCode = (item.toCode || '').toUpperCase().trim();
      const fromAp = getAirport(item.fromCode) || { code: item.fromCode, name: item.fromCode, city: item.fromCode, country: '', countryCode: '', lat: 0, lon: 0 };
      const toAp = getAirport(item.toCode) || { code: item.toCode, name: item.toCode, city: item.toCode, country: '', countryCode: '', lat: 0, lon: 0 };
      item.fromAirport = fromAp;
      item.toAirport = toAp;
      item.fromRaw = fromAp.city ? `${fromAp.city} (${item.fromCode})` : item.fromCode;
      item.toRaw = toAp.city ? `${toAp.city} (${item.toCode})` : item.toCode;
      if (fromAp.lat && toAp.lat) {
        const d = calculateDistance(fromAp.lat, fromAp.lon, toAp.lat, toAp.lon);
        item.distanceKm = Math.round(d.km);
        item.distanceMiles = Math.round(d.mi);
        item.distanceNm = Math.round(d.nm);
      }
    }

    if (field === 'date') {
      item.isFuture = isFutureFlightDate(value);
    }

    if (field === 'flightClass') {
      const clsNum = parseInt(value) || 1;
      item.flightClass = clsNum;
      item.flightClassLabel = FLIGHT_CLASSES[clsNum] || 'Economy';
    }

    if (field === 'seatNumber') {
      let seatType = 0;
      if (value) {
        const lastChar = String(value).slice(-1).toUpperCase();
        if (['A', 'F', 'K'].includes(lastChar)) seatType = 1;
        else if (['B', 'E', 'J'].includes(lastChar)) seatType = 2;
        else if (['C', 'D', 'G', 'H'].includes(lastChar)) seatType = 3;
      }
      item.seatType = seatType;
      item.seatTypeLabel = SEAT_TYPES[seatType] || 'Unspecified';
    }
  }

  removeExtractedFlight(index, containerId) {
    if (!this.currentSmartExtracted) return;
    this.currentSmartExtracted.splice(index, 1);
    this.renderSmartResults(this.currentSmartExtracted, containerId);
  }

  cancelSmartImport(containerId) {
    this.stopBarcodeScanner();
    this.currentSmartExtracted = [];
    this.clearSmartFile();
    this.clearSmartModalFile();
    const container = document.getElementById(containerId);
    if (container) {
      container.style.display = 'none';
      container.innerHTML = '';
    }
    if (containerId === 'smart-modal-extracted-results') {
      this.closeModal('smart-ingest-modal');
    }
    this.showToast('Batch import cancelled — nothing was added', false);
  }

  confirmAllSmartFlights(containerId) {
    if (!this.currentSmartExtracted || this.currentSmartExtracted.length === 0) {
      alert('No flights to add.');
      return;
    }
    
    // Import flights into persistent FlightStore (deduplicates & captures Undo snapshot)
    const { added, skipped } = this.smartIngest.importFlights(this.currentSmartExtracted);
    
    // Stop live barcode scanner if still running
    this.stopBarcodeScanner();

    // Close modal if open
    this.closeModal('smart-ingest-modal');
    
    // Clear preview & state
    this.currentSmartExtracted = [];
    this.clearSmartFile();
    this.clearSmartModalFile();
    const container = document.getElementById(containerId);
    if (container) container.style.display = 'none';

    // Switch to flight log tab to immediately show the imported flights!
    this.switchTab('flights');

    if (added === 0 && skipped > 0) {
      this.showToast(`ℹ️ Skipped ${skipped} duplicate flight${skipped === 1 ? '' : 's'} already in your logbook`, false);
    } else if (skipped > 0) {
      this.showToast(`🎉 Added ${added} flight${added === 1 ? '' : 's'} (${skipped} duplicate${skipped === 1 ? '' : 's'} skipped)`, true);
    } else {
      this.showToast(`🎉 Added ${added} flight${added === 1 ? '' : 's'} to your logbook`, true);
    }
  }

  toggleGeminiKeyPrompt() {
    const configEl = document.getElementById('smart-key-config');
    const input = document.getElementById('smart-gemini-key-input');
    if (configEl) {
      const isVisible = configEl.style.display === 'block';
      configEl.style.display = isVisible ? 'none' : 'block';
      if (!isVisible && input) {
        input.value = this.smartIngest.getApiKey();
      }
    }
  }

  saveGeminiKey() {
    const input = document.getElementById('smart-gemini-key-input');
    if (input) {
      this.smartIngest.setApiKey(input.value);
      alert('✅ Gemini API Key saved locally in your browser!');
      const configEl = document.getElementById('smart-key-config');
      if (configEl) configEl.style.display = 'none';
    }
  }

  // =========================================================================
  // Cloud Accounts, Cross-Device Sync & Shareable Dashboard Handlers
  // =========================================================================

  escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  openAccountModal() {
    const modal = document.getElementById('account-modal');
    if (!modal) return;
    this.renderAccountModal(this.cloudSync.getState());
    modal.classList.add('active');
  }

  setAuthMode(mode) {
    this.authModalMode = mode === 'signup' ? 'signup' : 'signin';
    this.renderAccountModal(this.cloudSync.getState());
  }

  onCloudStateChanged(state) {
    // 1. Update header account pill
    const headerBtn = document.getElementById('account-header-btn');
    if (headerBtn) {
      if (state.user) {
        const initials = (state.user.displayName || state.user.email || 'U').slice(0, 1).toUpperCase();
        const statusDot = state.syncStatus === 'syncing'
          ? 'sync-dot syncing'
          : state.syncStatus === 'error'
            ? 'sync-dot error'
            : 'sync-dot synced';
        const firstName = this.escapeHtml((state.user.displayName || 'Account').split(' ')[0]);
        headerBtn.innerHTML = `
          <span class="account-avatar-mini">${state.user.photoURL ? `<img src="${this.escapeHtml(state.user.photoURL)}" alt="" referrerpolicy="no-referrer">` : initials}</span>
          <span class="account-btn-label">${firstName}</span>
          <span class="${statusDot}" title="Cloud sync: ${state.syncStatus}"></span>
        `;
        headerBtn.classList.add('is-signed-in');
      } else {
        headerBtn.innerHTML = `👤 <span class="account-btn-label">Sign In</span>`;
        headerBtn.classList.remove('is-signed-in');
      }
    }

    // 2. Update Data & Backup Cloud Sync summary card
    const ioStatusEl = document.getElementById('io-cloud-sync-summary');
    if (ioStatusEl) {
      if (!state.configured) {
        ioStatusEl.innerHTML = `
          <div class="cloud-status-row">
            <span class="cloud-pill unconfigured">Local Only</span>
            <p class="text-muted text-sm">Connect a free Firebase Spark project to sync across phone &amp; laptop and share read-only dashboard links.</p>
          </div>
          <button class="btn btn-secondary btn-sm mt-2" onclick="window.app.openAccountModal()">☁️ View Setup &amp; Sign In</button>
        `;
      } else if (state.user) {
        const syncLabel = state.syncStatus === 'syncing'
          ? 'Syncing...'
          : state.syncStatus === 'error'
            ? 'Sync Issue'
            : 'Synced';
        const shareBadge = state.shareConfig.enabled && state.shareConfig.slug
          ? `<span class="cloud-pill shared">🔗 Public Link On</span>`
          : `<span class="cloud-pill">🔒 Private</span>`;
        ioStatusEl.innerHTML = `
          <div class="cloud-status-row">
            <span class="cloud-pill ${state.syncStatus}">${syncLabel}</span>
            ${shareBadge}
            <span class="text-sm text-muted">Signed in as <strong>${this.escapeHtml(state.user.email || state.user.displayName)}</strong></span>
          </div>
          <div class="flex gap-2 mt-2 flex-wrap">
            <button class="btn btn-secondary btn-sm" onclick="window.app.openAccountModal()">⚙️ Account &amp; Share Settings</button>
            <button class="btn btn-secondary btn-sm" onclick="window.app.triggerManualSync()">🔄 Sync Now</button>
          </div>
        `;
      } else {
        ioStatusEl.innerHTML = `
          <div class="cloud-status-row">
            <span class="cloud-pill">Not Signed In</span>
            <p class="text-muted text-sm">Sign in with Google or email to back up your flights to the cloud and access them on any device.</p>
          </div>
          <button class="btn btn-primary btn-sm mt-2" onclick="window.app.openAccountModal()">👤 Sign In / Create Account</button>
        `;
      }
    }

    // 3. Toggle dismissible top cloud-sync crumb (only when Firebase is ready, signed out, not share mode, and not skipped)
    this.updateCloudSyncCrumb(state);

    // 4. Re-render Account modal live if currently open
    const modal = document.getElementById('account-modal');
    if (modal && modal.classList.contains('active')) {
      this.renderAccountModal(state);
    }
  }

  updateCloudSyncCrumb(state) {
    const crumb = document.getElementById('cloud-sync-crumb');
    if (!crumb) return;
    let dismissed = false;
    try {
      dismissed = localStorage.getItem('airplanemode_cloud_crumb_dismissed') === '1';
    } catch (e) {}

    const shouldShow = Boolean(
      state.configured &&
      !state.user &&
      !this.isReadOnlyShareMode &&
      !dismissed
    );
    crumb.style.display = shouldShow ? 'flex' : 'none';
  }

  dismissCloudSyncCrumb() {
    try {
      localStorage.setItem('airplanemode_cloud_crumb_dismissed', '1');
    } catch (e) {}
    const crumb = document.getElementById('cloud-sync-crumb');
    if (crumb) crumb.style.display = 'none';
  }

  renderAccountModal(state) {
    const body = document.getElementById('account-modal-body');
    if (!body) return;

    // Case 1: Firebase not configured yet
    if (!state.configured) {
      body.innerHTML = `
        <div class="cloud-setup-card">
          <div class="cloud-setup-icon">☁️</div>
          <h4>Cloud Sync &amp; Sharing (Free Firebase Spark Setup)</h4>
          <p class="text-muted text-sm mt-2">
            Your app is ready for <strong>Google Sign-In</strong>, <strong>Email/Password accounts</strong>,
            automatic cross-device Firestore sync, and <strong>public read-only share links</strong> at $0/month.
          </p>
          <ol class="cloud-setup-steps mt-3">
            <li>Create a free <strong>Firebase Spark</strong> project at <code>console.firebase.google.com</code> (no credit card needed).</li>
            <li>Enable <strong>Authentication</strong> (Google + Email/Password) and add <code>${this.escapeHtml(window.location.hostname)}</code> to <em>Authorized domains</em>.</li>
            <li>Create a <strong>Cloud Firestore</strong> database and paste the rules from <code>firestore.rules</code>.</li>
            <li>Add your 6 <code>FIREBASE_*</code> values to <strong>Vercel → Settings → Environment Variables</strong> (or <code>js/config/firebaseConfig.js</code>) and redeploy.</li>
          </ol>
          <p class="text-muted text-xs mt-3">Full step-by-step instructions are in <code>FIREBASE_SETUP.md</code> in your repository.</p>
        </div>
      `;
      return;
    }

    // Case 2: Signed In — Profile, Sync Status & Share Dashboard Controls
    if (state.user) {
      const initials = (state.user.displayName || state.user.email || 'U').slice(0, 1).toUpperCase();
      const share = state.shareConfig;
      const shareUrl = this.cloudSync.getShareUrl(share.slug);
      const syncTime = state.lastSyncedAt
        ? new Date(state.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : 'Just now';

      const syncBadgeText = state.syncStatus === 'syncing'
        ? '⏳ Syncing...'
        : state.syncStatus === 'error'
          ? '⚠️ Sync Error'
          : `✅ Cloud Synced (${syncTime})`;

      body.innerHTML = `
        <div class="account-profile-card">
          <div class="account-profile-left">
            <div class="account-avatar-lg">
              ${state.user.photoURL ? `<img src="${this.escapeHtml(state.user.photoURL)}" alt="" referrerpolicy="no-referrer">` : initials}
            </div>
            <div>
              <div class="account-display-name">${this.escapeHtml(state.user.displayName)}</div>
              <div class="account-email">${this.escapeHtml(state.user.email)}</div>
              <div class="account-sync-line ${state.syncStatus}">${syncBadgeText}</div>
            </div>
          </div>
          <div class="account-profile-actions">
            <button class="btn btn-secondary btn-sm" onclick="window.app.triggerManualSync()">🔄 Sync Now</button>
            <button class="btn btn-danger btn-sm" onclick="window.app.signOutAccount()">Sign Out</button>
          </div>
        </div>

        ${state.lastError ? `<div class="auth-feedback error mt-3">${this.escapeHtml(state.lastError)}</div>` : ''}

        <div class="share-settings-section mt-4">
          <div class="share-section-header">
            <div>
              <h4>🔗 Shareable Read-Only Dashboard</h4>
              <p class="text-muted text-xs">Let friends explore your route map, analytics, and fleet via a link. Visitors cannot edit or delete anything.</p>
            </div>
            <label class="toggle-switch" title="Enable or disable public share link">
              <input type="checkbox" id="share-enabled-toggle" ${share.enabled ? 'checked' : ''} onchange="window.app.onShareToggleChanged(this.checked)">
              <span class="toggle-slider"></span>
            </label>
          </div>

          <div id="share-config-fields" class="share-config-fields mt-3 ${share.enabled ? '' : 'is-dimmed'}">
            <div class="form-group">
              <label for="share-display-name-input">Public Dashboard Title</label>
              <input type="text" id="share-display-name-input" class="form-control" maxlength="60" value="${this.escapeHtml(share.displayName)}" placeholder="e.g. Prasheel's Flight Log">
            </div>

            <div class="form-group mt-2">
              <label for="share-slug-input">Custom Share Link Name</label>
              <div class="share-slug-row">
                <span class="share-slug-prefix">${this.escapeHtml(window.location.origin)}/?share=</span>
                <input type="text" id="share-slug-input" class="form-control" maxlength="32" value="${this.escapeHtml(share.slug)}" placeholder="my-flights" oninput="window.app.onShareSlugInput(this.value)">
              </div>
              <small id="share-url-preview" class="text-muted text-xs">${shareUrl ? this.escapeHtml(shareUrl) : 'Enter 3–32 lowercase letters, numbers, or hyphens'}</small>
            </div>

            <label class="share-checkbox-row mt-2">
              <input type="checkbox" id="share-hide-notes-checkbox" ${share.hideNotes !== false ? 'checked' : ''}>
              <span>Hide personal notes, seat numbers &amp; confirmation codes (PNRs) on the public link</span>
            </label>
          </div>

          <div id="share-feedback" class="auth-feedback mt-3" style="display:none;"></div>

          <div class="share-actions-row mt-3">
            <button id="share-save-btn" class="btn btn-primary btn-sm" onclick="window.app.saveShareSettings()">💾 Save Share Settings</button>
            ${share.enabled && shareUrl ? `
              <button class="btn btn-secondary btn-sm" onclick="window.app.copyShareLink()">📋 Copy Share Link</button>
              <a class="btn btn-secondary btn-sm" href="${this.escapeHtml(shareUrl)}" target="_blank" rel="noopener">↗️ Preview</a>
            ` : ''}
          </div>
        </div>
      `;
      return;
    }

    // Case 3: Signed Out — Google Sign-In + Email/Password Form
    const isSignUp = this.authModalMode === 'signup';
    body.innerHTML = `
      <div class="auth-card">
        <p class="text-muted text-sm mb-3">
          Sign in to sync your flights across your phone and laptop, and unlock shareable dashboard links. Your local flights will be preserved automatically.
        </p>

        <button class="btn btn-google w-full" onclick="window.app.signInWithGoogle()">
          <span class="google-g-badge">G</span>
          <span>Continue with Google</span>
        </button>

        <div class="auth-divider"><span>or with email</span></div>

        <div class="segmented-mode-ctrl mb-3">
          <button type="button" class="segment-btn ${!isSignUp ? 'active' : ''}" onclick="window.app.setAuthMode('signin')">Sign In</button>
          <button type="button" class="segment-btn ${isSignUp ? 'active' : ''}" onclick="window.app.setAuthMode('signup')">Create Account</button>
        </div>

        <form id="email-auth-form" onsubmit="window.app.handleEmailAuthSubmit(event)">
          ${isSignUp ? `
            <div class="form-group mb-2">
              <label for="auth-name-input">Display Name</label>
              <input type="text" id="auth-name-input" class="form-control" placeholder="e.g. Prasheel" maxlength="50" required>
            </div>
          ` : ''}

          <div class="form-group mb-2">
            <label for="auth-email-input">Email</label>
            <input type="email" id="auth-email-input" class="form-control" placeholder="you@example.com" autocomplete="email" required>
          </div>

          <div class="form-group mb-2">
            <label for="auth-password-input">Password</label>
            <input type="password" id="auth-password-input" class="form-control" placeholder="${isSignUp ? 'At least 6 characters' : 'Your password'}" minlength="6" autocomplete="${isSignUp ? 'new-password' : 'current-password'}" required>
          </div>

          <div id="auth-feedback" class="auth-feedback mt-2" style="display:none;"></div>

          <div class="flex items-center justify-between mt-3">
            <button type="submit" id="auth-submit-btn" class="btn btn-primary">
              ${isSignUp ? '✨ Create Account' : '🔐 Sign In'}
            </button>
            ${!isSignUp ? `
              <button type="button" class="btn-link-subtle" onclick="window.app.handlePasswordReset()">Forgot password?</button>
            ` : ''}
          </div>
        </form>
      </div>
    `;
  }

  _setFeedback(elId, message, type = 'error') {
    const el = document.getElementById(elId);
    if (!el) return;
    el.textContent = message;
    el.className = `auth-feedback ${type} mt-2`;
    el.style.display = message ? 'block' : 'none';
  }

  async signInWithGoogle() {
    this._setFeedback('auth-feedback', 'Opening Google Sign-In...', 'info');
    try {
      await this.cloudSync.signInWithGoogle();
    } catch (err) {
      this._setFeedback('auth-feedback', err.message, 'error');
    }
  }

  async handleEmailAuthSubmit(event) {
    event.preventDefault();
    const email = document.getElementById('auth-email-input')?.value || '';
    const password = document.getElementById('auth-password-input')?.value || '';
    const displayName = document.getElementById('auth-name-input')?.value || '';
    const submitBtn = document.getElementById('auth-submit-btn');

    if (submitBtn) submitBtn.disabled = true;
    this._setFeedback('auth-feedback', this.authModalMode === 'signup' ? 'Creating account...' : 'Signing in...', 'info');

    try {
      if (this.authModalMode === 'signup') {
        await this.cloudSync.signUpWithEmail(email, password, displayName);
      } else {
        await this.cloudSync.signInWithEmail(email, password);
      }
    } catch (err) {
      this._setFeedback('auth-feedback', err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  async handlePasswordReset() {
    const email = document.getElementById('auth-email-input')?.value || '';
    try {
      await this.cloudSync.sendPasswordReset(email);
      this._setFeedback('auth-feedback', `Password reset email sent to ${email}.`, 'success');
    } catch (err) {
      this._setFeedback('auth-feedback', err.message, 'error');
    }
  }

  async signOutAccount() {
    try {
      await this.cloudSync.signOut();
    } catch (err) {
      alert(`Sign-out error: ${err.message}`);
    }
  }

  async triggerManualSync() {
    try {
      await this.cloudSync.syncNow();
    } catch (err) {
      this._setFeedback('share-feedback', err.message, 'error');
    }
  }

  onShareToggleChanged(enabled) {
    const fields = document.getElementById('share-config-fields');
    if (fields) fields.classList.toggle('is-dimmed', !enabled);
  }

  onShareSlugInput(rawVal) {
    const clean = normalizeSlug(rawVal);
    const preview = document.getElementById('share-url-preview');
    if (preview) {
      preview.textContent = clean
        ? this.cloudSync.getShareUrl(clean)
        : 'Enter 3–32 lowercase letters, numbers, or hyphens';
    }
  }

  async saveShareSettings() {
    const enabled = Boolean(document.getElementById('share-enabled-toggle')?.checked);
    const slug = document.getElementById('share-slug-input')?.value || '';
    const displayName = document.getElementById('share-display-name-input')?.value || '';
    const hideNotes = Boolean(document.getElementById('share-hide-notes-checkbox')?.checked);
    const saveBtn = document.getElementById('share-save-btn');

    if (saveBtn) saveBtn.disabled = true;
    this._setFeedback('share-feedback', 'Saving share settings...', 'info');

    try {
      const saved = await this.cloudSync.updateShareSettings({ enabled, slug, displayName, hideNotes });
      this.renderAccountModal(this.cloudSync.getState());
      this._setFeedback(
        'share-feedback',
        saved.enabled
          ? `✅ Public dashboard is live at ${this.cloudSync.getShareUrl(saved.slug)}`
          : '🔒 Public sharing turned off. Your dashboard is private.',
        'success'
      );
    } catch (err) {
      this._setFeedback('share-feedback', err.message, 'error');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async copyShareLink() {
    const url = this.cloudSync.getShareUrl();
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      this._setFeedback('share-feedback', '📋 Share link copied to clipboard!', 'success');
    } catch (err) {
      window.prompt('Copy your shareable dashboard link:', url);
    }
  }
}

// Instantiate on DOM ready
document.addEventListener('DOMContentLoaded', () => {
  const app = new SkyLogApp();
  window.app = app;
  app.init();
});
