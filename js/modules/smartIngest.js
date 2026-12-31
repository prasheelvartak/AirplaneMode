/**
 * Smart Ingestion Engine for AirplaneMode
 * Parses raw confirmation email text, PDF e-tickets, and screenshot images (PNG/JPEG)
 * into structured flight records with instant preview & logbook import.
 */

import { lookupFlightSchedule } from '../data/flightSchedules.js';
import { getAirport, calculateDistance } from '../data/airports.js';
import { AIRLINES, extractAirlineCode, extractAircraftCode } from '../data/aircraft.js';
import { SEAT_TYPES, FLIGHT_CLASSES, FLIGHT_REASONS, parseDurationMinutes, formatMinutes, isFutureFlightDate } from './parser.js';
import { isBCBPString, parseBCBP, decodeBoardingPassFromImageFile } from './bcbp.js';

export class SmartIngestEngine {
  constructor(store, app) {
    this.store = store;
    this.app = app;
    this.extractedFlights = [];
    this.geminiApiKey = localStorage.getItem('airplanemode_gemini_key') || '';
  }

  setApiKey(key) {
    this.geminiApiKey = key.trim();
    if (this.geminiApiKey) {
      localStorage.setItem('airplanemode_gemini_key', this.geminiApiKey);
    } else {
      localStorage.removeItem('airplanemode_gemini_key');
    }
  }

  getApiKey() {
    return this.geminiApiKey || localStorage.getItem('airplanemode_gemini_key') || '';
  }

  async _getExtractHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    try {
      const token = await this.app?.cloudSync?.getIdToken?.();
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    } catch (e) {}
    return headers;
  }

  /**
   * Enriches decoded IATA BCBP barcode segments with schedule metadata, airports & distances.
   */
  enrichBCBPFlights(bcbpSegments) {
    const existingFlights = this.store?.getFlights?.() || [];
    const enriched = (bcbpSegments || []).map(seg => {
      const schedule = lookupFlightSchedule(seg.flightNumber, existingFlights);
      const airlineEntry = AIRLINES[seg.airlineCode];
      return {
        ...seg,
        depTime: schedule?.depTime || '10:00:00',
        arrTime: schedule?.arrTime || '18:00:00',
        duration: schedule?.duration || '',
        airline: schedule?.airline || (airlineEntry ? `${airlineEntry.name} (${seg.airlineCode})` : seg.airlineCode || 'Commercial Airline'),
        aircraft: schedule?.aircraft || 'Commercial Aircraft'
      };
    });

    return this.normalizeExtractedFlights(enriched).map((norm, i) => ({
      ...norm,
      source: 'barcode',
      barcodeFormat: bcbpSegments[i]?.barcodeFormat || 'BCBP',
      dateYearInferred: Boolean(bcbpSegments[i]?.dateYearInferred)
    }));
  }

  /**
   * Parse Raw Pasted Text / Email confirmation (or pasted IATA BCBP barcode payload)
   */
  async parseText(rawText) {
    if (!rawText || rawText.trim().length === 0) {
      throw new Error('Please paste your flight confirmation or booking email text.');
    }

    // 0. Instant local IATA BCBP barcode string check
    if (isBCBPString(rawText.trim())) {
      const bcbpFlights = parseBCBP(rawText.trim());
      if (bcbpFlights.length > 0) {
        return this.enrichBCBPFlights(bcbpFlights);
      }
    }

    // 1. Try authenticated Vercel Serverless Function /api/extract first
    try {
      const headers = await this._getExtractHeaders();
      const srvRes = await fetch('/api/extract', {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: rawText })
      });
      if (srvRes.ok) {
        const data = await srvRes.json();
        if (data.flights && data.flights.length > 0) {
          return this.normalizeExtractedFlights(data.flights);
        }
      } else if (srvRes.status === 429) {
        const errData = await srvRes.json().catch(() => ({}));
        console.warn('Server AI rate limit reached, falling back locally:', errData.message);
      }
    } catch (e) {}

    // 2. Try user's optional client Gemini key
    const key = this.getApiKey();
    if (key) {
      try {
        return await this.parseWithGeminiAI(rawText, null);
      } catch (err) {
        console.warn('Gemini AI parse failed, falling back to heuristic regex parser:', err);
        return this.parseWithHeuristics(rawText);
      }
    }

    // 3. Local zero-key heuristic regex parser
    return this.parseWithHeuristics(rawText);
  }

  /**
   * Parse one or more uploaded Image files (Paper Boarding Pass Photos / Screenshots)
   */
  async parseImageFiles(files) {
    const fileList = Array.from(files || []);
    if (fileList.length === 0) {
      throw new Error('Please choose a boarding pass photo or screenshot first.');
    }
    if (fileList.length === 1) {
      return this.parseImageFile(fileList[0]);
    }

    const allExtracted = [];
    const seenKeys = new Set();
    let lastError = null;

    for (const file of fileList) {
      try {
        const extracted = await this.parseImageFile(file);
        for (const f of extracted) {
          const key = `${f.date}_${f.flightNumber}_${f.fromCode}_${f.toCode}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            allExtracted.push(f);
          }
        }
      } catch (err) {
        lastError = err;
      }
    }

    if (allExtracted.length === 0) {
      throw lastError || new Error('Could not detect flight details from the selected images.');
    }
    return allExtracted;
  }

  /**
   * Parse an uploaded Image file (Boarding Pass Photo / Screenshot PNG/JPEG)
   * Priority:
   *   0. Local IATA BCBP Barcode Decoding (PDF417 / Aztec / QR — instant, $0, exact)
   *   1. Authenticated Vercel /api/extract (Gemini Vision)
   *   2. User's optional client Gemini API key
   *   3. In-browser Tesseract OCR + Heuristics
   */
  async parseImageFile(file) {
    // 0. Try instant local boarding pass barcode decode first (zero API cost!)
    try {
      const barcodeRes = await decodeBoardingPassFromImageFile(file);
      if (barcodeRes && barcodeRes.flights && barcodeRes.flights.length > 0) {
        return this.enrichBCBPFlights(barcodeRes.flights);
      }
    } catch (barcodeErr) {
      console.warn('Barcode pre-scan note:', barcodeErr);
    }

    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async () => {
        const base64Data = reader.result;
        const mime = file.type && file.type.startsWith('image/') ? file.type : 'image/jpeg';

        // 1. Try authenticated Vercel Serverless Function /api/extract first
        try {
          const headers = await this._getExtractHeaders();
          const srvRes = await fetch('/api/extract', {
            method: 'POST',
            headers,
            body: JSON.stringify({ imageBase64: base64Data, mimeType: mime })
          });
          if (srvRes.ok) {
            const data = await srvRes.json();
            if (data.flights && data.flights.length > 0) {
              resolve(this.normalizeExtractedFlights(data.flights));
              return;
            }
          } else if (srvRes.status === 429) {
            const errData = await srvRes.json().catch(() => ({}));
            console.warn('Server AI rate limit reached, falling back locally:', errData.message);
          }
        } catch (e) {
          // Server endpoint not available, fallback to client-side
        }

        // 2. Try User's Client-Side Gemini Key (if configured)
        const key = this.getApiKey();
        if (key) {
          try {
            const flights = await this.parseWithGeminiAI(null, { mimeType: mime, dataUrl: base64Data });
            resolve(flights);
            return;
          } catch (err) {
            console.warn('Client Gemini AI parse failed, falling back to in-browser OCR:', err);
          }
        }

        // 3. In-Browser Zero-Key Optical OCR (Tesseract WebAssembly)
        if (window.Tesseract) {
          try {
            const ocrResult = await window.Tesseract.recognize(base64Data, 'eng');
            const ocrText = ocrResult?.data?.text || '';
            if (ocrText.trim().length > 0) {
              const flights = this.parseWithHeuristics(ocrText);
              resolve(flights);
              return;
            }
          } catch (ocrErr) {
            console.warn('Tesseract OCR error:', ocrErr);
          }
        }

        if (!key) {
          reject(new Error('API_KEY_REQUIRED'));
        } else {
          reject(new Error('Could not detect flight details from this screenshot.'));
        }
      };
      reader.onerror = () => reject(new Error('Failed to read image file.'));
      reader.readAsDataURL(file);
    });
  }

  /**
   * Parse an uploaded PDF file (E-ticket / Boarding pass)
   * Sends native application/pdf base64 to Gemini (handles compressed PDFs),
   * falling back to ArrayBuffer ASCII extraction + heuristics when offline.
   */
  async parsePdfFile(file) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Failed to read PDF file.'));
      reader.readAsDataURL(file);
    });

    // 1. Try authenticated Vercel Serverless Function with native PDF payload
    try {
      const headers = await this._getExtractHeaders();
      const srvRes = await fetch('/api/extract', {
        method: 'POST',
        headers,
        body: JSON.stringify({ fileBase64: dataUrl, mimeType: 'application/pdf' })
      });
      if (srvRes.ok) {
        const data = await srvRes.json();
        if (data.flights && data.flights.length > 0) {
          return this.normalizeExtractedFlights(data.flights);
        }
      }
    } catch (e) {}

    // 2. Try User's Client-Side Gemini Key with native PDF payload
    const key = this.getApiKey();
    if (key) {
      try {
        return await this.parseWithGeminiAI(null, { mimeType: 'application/pdf', dataUrl });
      } catch (e) {
        console.warn('Client Gemini PDF parse failed, falling back to local text heuristics:', e);
      }
    }

    // 3. Fallback: safe ArrayBuffer ASCII text extraction + heuristic parser
    const buf = await file.arrayBuffer();
    const decoded = new TextDecoder('latin1').decode(new Uint8Array(buf));
    const cleanText = decoded.replace(/[^\x20-\x7E\n\r]/g, ' ');
    return this.parseWithHeuristics(cleanText);
  }

  /**
   * Call Gemini API with prioritized modern models & multimodal vision
   */
  async parseWithGeminiAI(textPrompt, imageObj) {
    const key = this.getApiKey();
    if (!key) throw new Error('No Gemini API key provided');

    const candidateModels = [
      'gemini-2.5-flash',
      'gemini-2.5-pro',
      'gemini-2.0-flash',
      'gemini-flash-latest',
      'gemini-pro-latest'
    ];

    const parts = [];
    const systemPrompt = `
      You are an expert flight itinerary and boarding pass parser.
      Extract ALL flight segments from the provided text or image into a clean JSON array.
      Schema for each flight segment:
      {
        "date": "YYYY-MM-DD",
        "flightNumber": "e.g. AA50, BA139, 6E2113",
        "fromCode": "3-letter IATA code e.g. DFW, LHR, JFK",
        "toCode": "3-letter IATA code e.g. LHR, BOM, LAX",
        "depTime": "HH:MM:SS or HH:MM",
        "arrTime": "HH:MM:SS or HH:MM",
        "duration": "HH:MM:SS (optional)",
        "airline": "Airline name e.g. American Airlines",
        "aircraft": "Aircraft model if mentioned e.g. Boeing 777-300ER",
        "seat": "Seat number e.g. 17A (optional)",
        "flightClass": "Economy, Business, First, or Premium Economy",
        "note": "Any confirmation reference e.g. PNR: XYZ123"
      }
      Return ONLY a JSON array of flight objects: [{"date": ...}, ...]
    `;

    if (imageObj) {
      const base64Pure = imageObj.dataUrl.split(',')[1];
      parts.push({
        inline_data: {
          mime_type: imageObj.mimeType || 'image/jpeg',
          data: base64Pure
        }
      });
      parts.push({ text: systemPrompt + "\nExtract flight details from this boarding pass/booking screenshot." });
    } else {
      parts.push({ text: systemPrompt + "\nInput Text:\n" + textPrompt });
    }

    let lastErr = null;
    for (const model of candidateModels) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { responseMimeType: 'application/json' }
          })
        });

        const data = await res.json();
        if (res.ok && data.candidates && data.candidates.length > 0) {
          let raw = data.candidates[0].content.parts[0].text.trim();
          if (raw.startsWith('```')) {
            raw = raw.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/i, '').trim();
          }
          const parsed = JSON.parse(raw);
          const flightList = Array.isArray(parsed) ? parsed : (parsed.flights || [parsed]);
          return this.normalizeExtractedFlights(flightList);
        } else {
          lastErr = data.error?.message || `HTTP ${res.status}`;
        }
      } catch (err) {
        lastErr = err.message;
      }
    }

    throw new Error(lastErr || 'Could not parse flight details with Gemini AI.');
  }

  /**
   * Robust Date Extractor for Airline Boarding Passes, Confirmations, and Screenshots
   * Handles "14 Aug", "Aug 14, 2024", "14AUG24", "14-AUG-2024", "14/08/2024", "2024-08-14"
   */
  extractDatesFromText(text) {
    const dates = [];
    const monthMap = {
      jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
      jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
      january: '01', february: '02', march: '03', april: '04', june: '06',
      july: '07', august: '08', september: '09', october: '10', november: '11', december: '12'
    };

    const currentYear = new Date().getFullYear();

    // Pattern 1: "14 Aug 2024" or "14 Aug" or "14AUG24" or "14-AUG-2024" or "14AUG"
    const d1Regex = /\b([0-3]?\d)\s*[-/.\s]?\s*(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s*[-/,\s]?\s*(\d{2,4}))?\b/gi;
    let m1;
    while ((m1 = d1Regex.exec(text)) !== null) {
      const day = m1[1].padStart(2, '0');
      const monStr = m1[2].toLowerCase();
      const mon = monthMap[monStr];
      let yr = m1[3] ? (m1[3].length === 2 ? `20${m1[3]}` : m1[3]) : `${currentYear}`;
      if (parseInt(day) >= 1 && parseInt(day) <= 31 && mon) {
        dates.push(`${yr}-${mon}-${day}`);
      }
    }

    // Pattern 2: "Aug 14, 2024" or "Aug 14" or "August 14"
    const d2Regex = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+([0-3]?\d)(?:st|nd|rd|th)?(?:\s*[-/,\s]?\s*(\d{2,4}))?\b/gi;
    let m2;
    while ((m2 = d2Regex.exec(text)) !== null) {
      const monStr = m2[1].toLowerCase();
      const mon = monthMap[monStr];
      const day = m2[2].padStart(2, '0');
      let yr = m2[3] ? (m2[3].length === 2 ? `20${m2[3]}` : m2[3]) : `${currentYear}`;
      if (parseInt(day) >= 1 && parseInt(day) <= 31 && mon) {
        dates.push(`${yr}-${mon}-${day}`);
      }
    }

    // Pattern 3: ISO "YYYY-MM-DD" or "YYYY/MM/DD"
    const d3Regex = /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/g;
    let m3;
    while ((m3 = d3Regex.exec(text)) !== null) {
      const yr = m3[1];
      const mon = m3[2].padStart(2, '0');
      const day = m3[3].padStart(2, '0');
      if (parseInt(mon) >= 1 && parseInt(mon) <= 12 && parseInt(day) >= 1 && parseInt(day) <= 31) {
        dates.push(`${yr}-${mon}-${day}`);
      }
    }

    // Pattern 4: "DD/MM/YYYY" or "DD/MM/YY" or "MM/DD/YYYY"
    const d4Regex = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/g;
    let m4;
    while ((m4 = d4Regex.exec(text)) !== null) {
      const p1 = parseInt(m4[1]);
      const p2 = parseInt(m4[2]);
      let yr = m4[3].length === 2 ? `20${m4[3]}` : m4[3];
      if (parseInt(yr) >= 2000 && parseInt(yr) <= 2035) {
        if (p1 <= 12 && p2 <= 31) {
          dates.push(`${yr}-${String(p1).padStart(2, '0')}-${String(p2).padStart(2, '0')}`);
        } else if (p1 <= 31 && p2 <= 12) {
          dates.push(`${yr}-${String(p2).padStart(2, '0')}-${String(p1).padStart(2, '0')}`);
        }
      }
    }

    return dates;
  }

  /**
   * Fast Local Heuristic Regex Parser (Works 100% offline with zero API key)
   */
  parseWithHeuristics(text) {
    const flights = [];
    const cleanText = text.replace(/\r\n/g, '\n');

    const NON_IATA = new Set([
      'THE', 'AND', 'FOR', 'NOT', 'ALL', 'CAN', 'NEW', 'DAY', 'MAY', 'YES', 'OFF',
      'VIA', 'PER', 'ONE', 'TWO', 'AIR', 'FLT', 'DEP', 'ARR', 'SEC', 'MIN', 'HRS',
      'EST', 'STD', 'STA', 'GATE', 'SEAT', 'CLASS', 'ZONE', 'TERM', 'DOCS', 'NAME',
      'DATE', 'INFO', 'CODE', 'PASS', 'BOOK', 'CONF', 'REF', 'TIME', 'FROM', 'CABIN',
      'TICK', 'TKT', 'BOARD', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN', 'JAN',
      'FEB', 'MAR', 'APR', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'BAG',
      'ROW', 'GRP', 'ETA', 'ETD', 'NON', 'REV', 'SEQ', 'SSR', 'ETK', 'E-TKT'
    ]);

    // 1. Extract Flight Numbers
    const flightNumRegex = /\b([A-Z]{2}|[0-9][A-Z]|[A-Z][0-9])\s*([0-9]{1,4})\b/g;
    const rawFlightNumbers = [];
    let fnMatch;
    while ((fnMatch = flightNumRegex.exec(cleanText)) !== null) {
      const carrier = fnMatch[1].toUpperCase();
      const num = fnMatch[2];
      if (!['PM', 'AM', 'OK', 'NO', 'US', 'UK', 'ID', 'MR', 'MS'].includes(carrier)) {
        if (AIRLINES[carrier] || (parseInt(num) > 10 && parseInt(num) < 9999)) {
          rawFlightNumbers.push(`${carrier}${num}`);
        }
      }
    }

    // Deduplicate found flight numbers while preserving appearance order
    const uniqueFlightNumbers = [];
    for (const fn of rawFlightNumbers) {
      if (!uniqueFlightNumbers.includes(fn)) uniqueFlightNumbers.push(fn);
    }

    // 2. Extract Valid IATA Airport Codes
    const iataRegex = /\b([A-Z]{3})\b/g;
    const rawIatas = [];
    let iMatch;
    while ((iMatch = iataRegex.exec(cleanText)) !== null) {
      const code = iMatch[1].toUpperCase();
      if (!NON_IATA.has(code) && getAirport(code)) {
        rawIatas.push(code);
      }
    }

    // Deduplicate consecutive repeated IATAs
    const distinctIatas = [];
    for (const code of rawIatas) {
      if (distinctIatas.length === 0 || distinctIatas[distinctIatas.length - 1] !== code) {
        distinctIatas.push(code);
      }
    }

    // 3. Extract Dates (Supports "14 Aug", "Aug 14, 2024", "14AUG24", "14/08/2024", etc.)
    const dates = this.extractDatesFromText(cleanText);

    // 4. Extract Times
    const timeRegex = /\b([01]?\d|2[0-3]):([0-5]\d)\b/g;
    const times = [];
    let tMatch;
    while ((tMatch = timeRegex.exec(cleanText)) !== null) {
      times.push(`${tMatch[1].padStart(2, '0')}:${tMatch[2]}:00`);
    }

    // 5. Extract Seat
    const seatRegex = /\b([0-9]{1,2}[A-K])\b/i;
    const sMatch = cleanText.match(seatRegex);
    const seat = sMatch ? sMatch[1].toUpperCase() : '';

    // 6. Build Flight Segments
    if (uniqueFlightNumbers.length > 0) {
      for (let i = 0; i < uniqueFlightNumbers.length; i++) {
        const fn = uniqueFlightNumbers[i];
        const schedule = lookupFlightSchedule(fn);

        let fromCode = schedule?.from || distinctIatas[i * 2] || distinctIatas[0] || 'DFW';
        let toCode = schedule?.to || distinctIatas[i * 2 + 1] || distinctIatas[1] || 'LHR';
        
        if (fromCode === toCode && distinctIatas.length >= 2) {
          fromCode = distinctIatas[0];
          toCode = distinctIatas[1];
        }

        const depTime = schedule?.depTime || times[i * 2] || '10:00:00';
        const arrTime = schedule?.arrTime || times[i * 2 + 1] || '18:00:00';
        const date = dates[i] || dates[0] || new Date().toISOString().split('T')[0];

        flights.push({
          date,
          flightNumber: fn,
          fromCode,
          toCode,
          depTime,
          arrTime,
          duration: schedule?.duration || '07:30:00',
          airline: schedule?.airline || (AIRLINES[fn.slice(0, 2)] ? AIRLINES[fn.slice(0, 2)].name : 'Commercial Airline'),
          aircraft: schedule?.aircraft || 'Boeing 777 / Airbus A350',
          seat: seat || '',
          flightClass: 'Economy',
          note: 'Imported via Smart Import'
        });
      }
    } else if (distinctIatas.length >= 2) {
      flights.push({
        date: dates[0] || new Date().toISOString().split('T')[0],
        flightNumber: 'FL' + Math.floor(100 + Math.random() * 900),
        fromCode: distinctIatas[0],
        toCode: distinctIatas[1],
        depTime: times[0] || '10:00:00',
        arrTime: times[1] || '18:00:00',
        duration: '06:00:00',
        airline: 'Commercial Flight',
        aircraft: 'Commercial Aircraft',
        seat: seat || '',
        flightClass: 'Economy',
        note: 'Imported via Smart Import'
      });
    }

    if (flights.length === 0) {
      throw new Error('Could not detect flight details. Please verify the image or paste booking confirmation text.');
    }

    return this.normalizeExtractedFlights(flights);
  }

  /**
   * Normalize and enhance extracted flight segments with coordinates, distances, and airport metadata
   */
  normalizeExtractedFlights(flights) {
    return flights.map((f, idx) => {
      const fromCode = (f.fromCode || 'DFW').toUpperCase().trim();
      const toCode = (f.toCode || 'LHR').toUpperCase().trim();
      const fromAp = getAirport(fromCode) || { code: fromCode, name: fromCode, city: fromCode, country: '', countryCode: '', lat: 0, lon: 0 };
      const toAp = getAirport(toCode) || { code: toCode, name: toCode, city: toCode, country: '', countryCode: '', lat: 0, lon: 0 };
      
      let distKm = 0;
      let distMi = 0;
      let distNm = 0;
      if ((fromAp.lat || fromAp.lon) && (toAp.lat || toAp.lon)) {
        const d = calculateDistance(fromAp.lat, fromAp.lon, toAp.lat, toAp.lon);
        distKm = d.km;
        distMi = d.mi;
        distNm = d.nm;
      } else {
        distKm = f.distanceKm || 0;
        distMi = Math.round(distKm * 0.621371);
        distNm = Math.round(distKm * 0.539957);
      }

      // Duration calculation
      let durationRaw = f.duration || f.durationRaw || '';
      let durationMins = parseDurationMinutes(durationRaw);
      if (durationMins === 0 && distKm > 0) {
        durationMins = Math.round((distKm / 780) * 60 + 30);
        durationRaw = formatMinutes(durationMins);
      }

      // Class mapping
      let flightClassNum = 1;
      const fc = String(f.flightClass || '').toLowerCase();
      if (fc.includes('4') || fc.includes('first')) flightClassNum = 4;
      else if (fc.includes('3') || fc.includes('biz') || fc.includes('business')) flightClassNum = 3;
      else if (fc.includes('2') || fc.includes('prem')) flightClassNum = 2;
      else if (fc.includes('1') || fc.includes('eco')) flightClassNum = 1;

      const flightNum = (f.flightNumber || 'FL' + Math.floor(100 + Math.random() * 900)).toUpperCase().replace(/\s+/g, '');
      const airlineCode = extractAirlineCode(f.airline || flightNum.slice(0, 2)) || flightNum.slice(0, 2);
      const airlineRaw = f.airline || (AIRLINES[airlineCode] ? AIRLINES[airlineCode].name : 'Commercial Airline');
      const aircraftRaw = f.aircraft || f.aircraftRaw || 'Airbus A320 / Boeing 737';
      const aircraftCode = extractAircraftCode(aircraftRaw);

      const seatNum = f.seat || f.seatNumber || '';
      let seatType = 0;
      if (seatNum) {
        const lastChar = seatNum.slice(-1).toUpperCase();
        if (['A', 'F', 'K'].includes(lastChar)) seatType = 1; // Window
        else if (['B', 'E', 'J'].includes(lastChar)) seatType = 2; // Middle
        else if (['C', 'D', 'G', 'H'].includes(lastChar)) seatType = 3; // Aisle
      }

      const dateStr = f.date || new Date().toISOString().split('T')[0];

      return {
        id: `fl_${Date.now()}_${idx}_${Math.random().toString(36).substr(2, 6)}`,
        date: dateStr,
        flightNumber: flightNum,
        fromRaw: fromAp.city ? `${fromAp.city} (${fromCode})` : fromCode,
        toRaw: toAp.city ? `${toAp.city} (${toCode})` : toCode,
        fromCode: fromCode,
        toCode: toCode,
        fromAirport: fromAp,
        toAirport: toAp,
        depTime: f.depTime || '10:00:00',
        arrTime: f.arrTime || '18:00:00',
        durationRaw: durationRaw,
        durationMinutes: durationMins,
        distanceKm: Math.round(distKm),
        distanceMiles: Math.round(distMi),
        distanceNm: Math.round(distNm),
        airlineRaw: airlineRaw,
        airlineCode: airlineCode,
        aircraftRaw: aircraftRaw,
        aircraftCode: aircraftCode,
        registration: f.registration || '',
        seatNumber: seatNum,
        seatType: seatType,
        seatTypeLabel: SEAT_TYPES[seatType] || "Unspecified",
        flightClass: flightClassNum,
        flightClassLabel: FLIGHT_CLASSES[flightClassNum] || "Economy",
        flightReason: 1,
        flightReasonLabel: FLIGHT_REASONS[1] || "Leisure",
        note: f.note || 'Imported via Smart Import',
        isFuture: isFutureFlightDate(dateStr)
      };
    });
  }

  /**
   * Commit confirmed extracted flights to the active FlightStore (deduplicating against existing rows)
   */
  importFlights(flightsToImport) {
    if (!flightsToImport || flightsToImport.length === 0) return { added: 0, skipped: 0, total: 0 };
    const total = flightsToImport.length;
    const added = this.store.importFlights(flightsToImport, 'merge');
    return { added, skipped: Math.max(0, total - added), total };
  }
}
