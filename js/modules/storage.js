/**
 * Reactive Storage & State Management
 */
import { SAMPLE_CSV } from '../data/sampleFlights.js';
import { parseFlightradarCSV } from './parser.js';
import { hydrateFlightAirports } from '../data/airports.js';

const STORAGE_KEY = 'airplanemode_flights_v1';
const SETTINGS_KEY = 'airplanemode_settings_v1';

export class FlightStore {
  constructor() {
    this.flights = [];
    this.listeners = [];
    this.lastUndoSnapshot = null;
    this.settings = {
      distanceUnit: 'km', // 'km' or 'mi'
      theme: 'dark'
    };
    this.init();
  }

  _hydrateList(list) {
    let anyChanged = false;
    const hydrated = (list || []).map(f => {
      const { flight, changed } = hydrateFlightAirports(f);
      if (changed) anyChanged = true;
      return flight;
    });
    return { flights: hydrated, anyChanged };
  }

  init() {
    // Load settings
    try {
      const savedSettings = localStorage.getItem(SETTINGS_KEY);
      if (savedSettings) {
        this.settings = { ...this.settings, ...JSON.parse(savedSettings) };
      }
    } catch (e) {
      console.warn('Could not load settings from storage', e);
    }

    // Load flights & automatically repair any stale airport/distance entries
    try {
      const savedFlights = localStorage.getItem(STORAGE_KEY);
      if (savedFlights) {
        const parsed = JSON.parse(savedFlights);
        const { flights, anyChanged } = this._hydrateList(parsed);
        this.flights = flights;
        if (anyChanged) {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(this.flights));
        }
      } else {
        // First time initialization: populate with sample data
        this.flights = parseFlightradarCSV(SAMPLE_CSV);
        this.save();
      }
    } catch (e) {
      console.warn('Could not load flights from storage, loading default', e);
      this.flights = parseFlightradarCSV(SAMPLE_CSV);
      this.save();
    }
  }

  subscribe(listener) {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter(l => l !== listener);
    };
  }

  notify() {
    for (const listener of this.listeners) {
      try {
        listener(this.flights, this.settings);
      } catch (e) {
        console.error('Error in store listener', e);
      }
    }
  }

  save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.flights));
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
    } catch (e) {
      console.error('Could not save to localStorage', e);
    }
    this.notify();
  }

  getFlights() {
    return this.flights;
  }

  getSettings() {
    return this.settings;
  }

  captureUndoSnapshot(label = 'last change') {
    try {
      this.lastUndoSnapshot = {
        label,
        timestamp: Date.now(),
        previousCount: this.flights.length,
        flights: JSON.parse(JSON.stringify(this.flights))
      };
    } catch (e) {
      this.lastUndoSnapshot = {
        label,
        timestamp: Date.now(),
        previousCount: this.flights.length,
        flights: this.flights.map(f => ({ ...f }))
      };
    }
  }

  getUndoSnapshot() {
    return this.lastUndoSnapshot;
  }

  clearUndoSnapshot() {
    this.lastUndoSnapshot = null;
  }

  undoLastAction() {
    if (!this.lastUndoSnapshot) return null;
    const snap = this.lastUndoSnapshot;
    this.lastUndoSnapshot = null;
    this.flights = snap.flights || [];
    this.flights.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    this.save();
    return snap;
  }

  updateSettings(newSettings) {
    this.settings = { ...this.settings, ...newSettings };
    this.save();
  }

  addFlight(flight) {
    const { flight: hydrated } = hydrateFlightAirports(flight);
    this.flights.unshift(hydrated);
    // Keep sorted by date
    this.flights.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    this.save();
  }

  updateFlight(id, updatedData) {
    const idx = this.flights.findIndex(f => f.id === id);
    if (idx !== -1) {
      const merged = { ...this.flights[idx], ...updatedData };
      const { flight: hydrated } = hydrateFlightAirports(merged);
      this.flights[idx] = hydrated;
      this.flights.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      this.save();
    }
  }

  deleteFlight(id) {
    this.captureUndoSnapshot('Deleted 1 flight');
    this.flights = this.flights.filter(f => f.id !== id);
    this.save();
  }

  deleteFlights(ids) {
    const idSet = new Set(ids || []);
    if (idSet.size === 0) return 0;
    const before = this.flights.length;
    const remaining = this.flights.filter(f => !idSet.has(f.id));
    const removedCount = before - remaining.length;
    if (removedCount === 0) return 0;
    this.captureUndoSnapshot(`Deleted ${removedCount} flight${removedCount === 1 ? '' : 's'}`);
    this.flights = remaining;
    this.save();
    return removedCount;
  }

  importFlights(newFlights, mode = 'replace') {
    const { flights: hydratedNew } = this._hydrateList(newFlights || []);
    const count = hydratedNew.length;
    const actionLabel = mode === 'replace'
      ? `Overwrote log with ${count} imported flight${count === 1 ? '' : 's'}`
      : `Merged ${count} imported flight${count === 1 ? '' : 's'}`;
    this.captureUndoSnapshot(actionLabel);

    let addedCount = 0;
    if (mode === 'replace') {
      this.flights = hydratedNew;
      addedCount = count;
    } else {
      // Merge mode
      const existingKeys = new Set(this.flights.map(f => `${f.date}_${f.flightNumber}_${f.fromCode}_${f.toCode}`));
      for (const nf of hydratedNew) {
        const key = `${nf.date}_${nf.flightNumber}_${nf.fromCode}_${nf.toCode}`;
        if (!existingKeys.has(key)) {
          this.flights.push(nf);
          existingKeys.add(key);
          addedCount++;
        }
      }
    }
    this.flights.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    this.save();
    return addedCount;
  }

  resetToSample() {
    this.captureUndoSnapshot('Reloaded starter demo flights');
    this.flights = parseFlightradarCSV(SAMPLE_CSV);
    this.save();
  }

  setFlights(flights, undoLabel = null) {
    if (undoLabel) {
      this.captureUndoSnapshot(undoLabel);
    }
    const { flights: hydrated } = this._hydrateList(flights || []);
    this.flights = hydrated;
    this.flights.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    this.save();
  }

  clearAll() {
    if (this.flights.length > 0) {
      this.captureUndoSnapshot(`Cleared ${this.flights.length} flights`);
    }
    this.flights = [];
    this.save();
  }
}

export const store = new FlightStore();
