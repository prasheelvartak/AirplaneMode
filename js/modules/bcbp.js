/**
 * IATA Resolution 792 Bar Coded Boarding Pass (BCBP) Parser & Multi-Engine Barcode Decoder
 *
 * Supports:
 * - Paper boarding passes (PDF417, Compact PDF417)
 * - Mobile wallet & e-boarding passes (Aztec, QR Code, Data Matrix)
 * - Single-leg (M1...) and multi-leg (M2..., M3...) itineraries
 * - Offline / zero-API-key decoding via native BarcodeDetector + ZXing-C++ WebAssembly fallback
 */

const ZXING_WASM_VERSION = '3.1.9';
const ZXING_ESM_URL = `https://cdn.jsdelivr.net/npm/zxing-wasm@${ZXING_WASM_VERSION}/dist/es/reader/index.js`;
const ZXING_WASM_BASE = `https://cdn.jsdelivr.net/npm/zxing-wasm@${ZXING_WASM_VERSION}/dist/reader/`;

let zxingReaderPromise = null;
let nativeDetectorInstance = null;

/**
 * Maps IATA compartment/fare class letters to AirplaneMode numeric flightClass.
 * 1: Economy, 2: Premium Economy, 3: Business, 4: First Class
 */
const COMPARTMENT_TO_CLASS = {
  F: 4, A: 4, P: 4,
  J: 3, C: 3, D: 3, I: 3, Z: 3,
  W: 2, E: 2,
  Y: 1, B: 1, H: 1, K: 1, L: 1, M: 1, N: 1, Q: 1, S: 1, T: 1, V: 1, X: 1, G: 1, O: 1, U: 1, R: 1
};

const NON_SEAT_TOKENS = new Set(['INF', 'GATE', 'SBY', 'STBY', 'NONE', '0000', '000', '---']);

/**
 * Converts a 1-based Julian day of year (1..366) + year into YYYY-MM-DD (UTC).
 */
export function julianDayToIsoDate(year, julianDay) {
  const dayNum = parseInt(julianDay, 10);
  if (!Number.isFinite(dayNum) || dayNum < 1 || dayNum > 366) return '';
  const dt = new Date(Date.UTC(year, 0, dayNum));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Resolves the most likely calendar year for a boarding pass Julian day.
 * If the BCBP conditional section includes a 4-digit Date of Issue (`YDDD`),
 * uses the last-digit year `Y` for exact year resolution (even for older paper passes!).
 */
export function resolveFlightYear(flightJulianDay, issueYearDigit = null, issueJulianDay = null, referenceDate = new Date()) {
  const refYear = referenceDate.getUTCFullYear();

  if (issueYearDigit !== null && /^\d$/.test(String(issueYearDigit))) {
    const targetDigit = parseInt(issueYearDigit, 10);
    // Find the most recent year <= refYear + 1 ending with targetDigit
    let resolvedIssueYear = refYear + 1;
    while (resolvedIssueYear % 10 !== targetDigit) {
      resolvedIssueYear--;
    }
    // A boarding pass cannot have been issued more than a few days in the future;
    // if the candidate issue date is >7 days ahead of now, it belongs to the previous decade
    // (e.g. a 2017 paper pass scanned in 2026 resolves to 2017, not 2027).
    const candidateIssueTs = Date.UTC(resolvedIssueYear, 0, issueJulianDay || 1);
    if (candidateIssueTs > referenceDate.getTime() + 7 * 86400000) {
      resolvedIssueYear -= 10;
    }

    // Handle year boundary wrap: e.g. boarding pass issued Dec 30 (day 364) for Jan 2 flight (day 2)
    if (issueJulianDay !== null && Number.isFinite(issueJulianDay)) {
      if (issueJulianDay - flightJulianDay > 180) {
        return resolvedIssueYear + 1;
      }
      if (flightJulianDay - issueJulianDay > 180) {
        return resolvedIssueYear - 1;
      }
    }
    return resolvedIssueYear;
  }

  // Fallback when barcode has no year digit: choose closest calendar date among refYear-1, refYear, refYear+1
  const candidates = [refYear - 1, refYear, refYear + 1].map(yr => {
    const ts = Date.UTC(yr, 0, flightJulianDay);
    return { yr, diff: Math.abs(ts - referenceDate.getTime()) };
  });
  candidates.sort((a, b) => a.diff - b.diff);
  return candidates[0].yr;
}

/**
 * Extracts optional Date of Issue (`YDDD`) from IATA BCBP conditional unique data
 * (starts with `>` + version + 2-hex-char unique field length).
 */
function parseConditionalIssueDate(conditionalSlice) {
  if (!conditionalSlice || conditionalSlice[0] !== '>') return { yearDigit: null, issueDay: null };
  // Format: '>' (0), version '1'-'8' (1), uniqueSize hex (2..3),
  // paxDesc (4), srcCheckIn (5), srcIssuance (6), dateOfIssue YDDD (7..10)
  if (conditionalSlice.length >= 11) {
    const uniqueSizeHex = conditionalSlice.slice(2, 4);
    const uniqueSize = /^[0-9A-Fa-f]{2}$/.test(uniqueSizeHex) ? parseInt(uniqueSizeHex, 16) : 0;
    if (uniqueSize >= 7) {
      const dateOfIssue = conditionalSlice.slice(7, 11);
      if (/^\d{4}$/.test(dateOfIssue)) {
        const yearDigit = parseInt(dateOfIssue[0], 10);
        const issueDay = parseInt(dateOfIssue.slice(1, 4), 10);
        if (issueDay >= 1 && issueDay <= 366) {
          return { yearDigit, issueDay };
        }
      }
    }
  }
  return { yearDigit: null, issueDay: null };
}

function normalizeSeatNumber(rawSeat) {
  const cleaned = String(rawSeat || '').trim().toUpperCase();
  if (!cleaned || NON_SEAT_TOKENS.has(cleaned)) return '';
  // Strip leading zeros on numeric row prefix: "014A" -> "14A", "002K" -> "2K"
  const stripped = cleaned.replace(/^0+/, '');
  if (!/^\d{1,3}[A-K]$/.test(stripped)) return '';
  return stripped;
}

function inferSeatType(seatNumber) {
  if (!seatNumber) return 0;
  const letter = seatNumber.slice(-1).toUpperCase();
  if (letter === 'A' || letter === 'F' || letter === 'K') return 1; // Window
  if (letter === 'C' || letter === 'D' || letter === 'G' || letter === 'H') return 3; // Aisle
  if (letter === 'B' || letter === 'E' || letter === 'J') return 2; // Middle
  return 0;
}

function normalizeFlightNumber(carrierRaw, flightNumRaw) {
  const carrier = String(carrierRaw || '').trim().toUpperCase();
  const numPart = String(flightNumRaw || '').trim().toUpperCase().replace(/^0+/, '') || '0';
  if (!carrier) return numPart;
  return `${carrier}${numPart}`;
}

/**
 * Checks whether a decoded string looks like an IATA Resolution 792 BCBP payload.
 */
export function isBCBPString(rawText) {
  if (!rawText || typeof rawText !== 'string') return false;
  const s = rawText.replace(/[\r\n]+/g, '');
  if (s.length < 58) return false;
  if (s[0] !== 'M' || !/[1-9]/.test(s[1])) return false;
  // Origin & Destination at indices 30..35 should be 6 uppercase letters
  return /^[A-Z]{6}$/.test(s.slice(30, 36));
}

/**
 * Parses an IATA Resolution 792 BCBP barcode string into an array of structured flight segments.
 * Returns [] if the string is not a valid boarding pass barcode.
 */
export function parseBCBP(rawText, referenceDate = new Date()) {
  if (!isBCBPString(rawText)) return [];

  // Preserve internal spaces (BCBP is fixed-width!) while stripping only stray newlines
  const raw = rawText.replace(/[\r\n]+/g, '');
  const legCount = parseInt(raw[1], 10);
  const passengerName = raw.slice(2, 22).trim().replace(/\s+/g, ' ');

  const segments = [];
  let cursor = 23; // Start of leg 1 mandatory 37-char block
  let sharedIssueDate = { yearDigit: null, issueDay: null };

  for (let leg = 0; leg < legCount; leg++) {
    // Need at least 35 chars for mandatory leg block (indices +0..+34 up to check-in seq/status)
    if (cursor + 35 > raw.length) break;

    const pnr = raw.slice(cursor, cursor + 7).trim();
    const fromCode = raw.slice(cursor + 7, cursor + 10).trim().toUpperCase();
    const toCode = raw.slice(cursor + 10, cursor + 13).trim().toUpperCase();
    const airlineCode = raw.slice(cursor + 13, cursor + 16).trim().toUpperCase();
    const flightNumRaw = raw.slice(cursor + 16, cursor + 21).trim();
    const julianStr = raw.slice(cursor + 21, cursor + 24).trim();
    const compartment = raw.slice(cursor + 24, cursor + 25).trim().toUpperCase();
    const seatRaw = raw.slice(cursor + 25, cursor + 29).trim();
    // cursor + 29..34 = checkinSeq (5), cursor + 34 = paxStatus (1), cursor + 35..37 = fieldSizeHex (2)
    const fieldSizeHex = raw.slice(cursor + 35, cursor + 37);
    const conditionalLen = /^[0-9A-Fa-f]{2}$/.test(fieldSizeHex) ? parseInt(fieldSizeHex, 16) : 0;

    const conditionalStart = cursor + 37;
    const conditionalSlice = conditionalLen > 0
      ? raw.slice(conditionalStart, conditionalStart + conditionalLen)
      : '';

    if (leg === 0 && conditionalSlice) {
      sharedIssueDate = parseConditionalIssueDate(conditionalSlice);
    }

    if (/^[A-Z]{3}$/.test(fromCode) && /^[A-Z]{3}$/.test(toCode)) {
      const julianDay = parseInt(julianStr, 10);
      const flightYear = Number.isFinite(julianDay)
        ? resolveFlightYear(julianDay, sharedIssueDate.yearDigit, sharedIssueDate.issueDay, referenceDate)
        : referenceDate.getUTCFullYear();
      const isoDate = Number.isFinite(julianDay)
        ? julianDayToIsoDate(flightYear, julianDay)
        : referenceDate.toISOString().split('T')[0];

      const seatNumber = normalizeSeatNumber(seatRaw);
      const seatType = inferSeatType(seatNumber);
      const flightClass = COMPARTMENT_TO_CLASS[compartment] || 1;
      const flightNumber = normalizeFlightNumber(airlineCode, flightNumRaw);

      segments.push({
        source: 'barcode',
        date: isoDate,
        dateYearInferred: sharedIssueDate.yearDigit === null,
        flightNumber,
        airlineCode,
        fromCode,
        toCode,
        seat: seatNumber,
        seatType,
        flightClass,
        pnr,
        passengerName,
        compartmentCode: compartment,
        note: pnr ? `PNR: ${pnr} (Barcode Scan)` : 'Scanned from Boarding Pass Barcode'
      });
    }

    cursor = conditionalStart + conditionalLen;
  }

  return segments;
}

/**
 * Loads ZXing-C++ WebAssembly reader on demand from jsDelivr CDN.
 */
async function loadZXingReader() {
  if (!zxingReaderPromise) {
    zxingReaderPromise = (async () => {
      const mod = await import(ZXING_ESM_URL);
      if (typeof mod.prepareZXingModule === 'function') {
        mod.prepareZXingModule({
          overrides: {
            locateFile: (path) => `${ZXING_WASM_BASE}${path}`
          }
        });
      }
      return mod;
    })().catch(err => {
      zxingReaderPromise = null;
      throw err;
    });
  }
  return zxingReaderPromise;
}

/**
 * Tries the browser's built-in BarcodeDetector API (fast on Chrome/Edge/Android).
 */
async function detectWithNativeAPI(source) {
  if (typeof window === 'undefined' || !('BarcodeDetector' in window)) return [];
  try {
    if (!nativeDetectorInstance) {
      const supported = typeof window.BarcodeDetector.getSupportedFormats === 'function'
        ? await window.BarcodeDetector.getSupportedFormats()
        : ['pdf417', 'aztec', 'qr_code', 'data_matrix'];
      const wanted = ['pdf417', 'aztec', 'qr_code', 'data_matrix'].filter(f => supported.includes(f));
      if (wanted.length === 0) return [];
      nativeDetectorInstance = new window.BarcodeDetector({ formats: wanted });
    }
    const results = await nativeDetectorInstance.detect(source);
    return (results || []).map(r => ({
      format: r.format || 'unknown',
      text: r.rawValue || ''
    })).filter(r => r.text);
  } catch (err) {
    return [];
  }
}

/**
 * Decodes barcodes using ZXing-C++ WASM (works on iOS Safari, Firefox, Chrome, Desktop;
 * excels at rotated/perspective paper PDF417 and Aztec boarding passes).
 */
async function detectWithZXing(input, fastMode = false) {
  try {
    const { readBarcodes } = await loadZXingReader();
    const results = await readBarcodes(input, {
      formats: ['PDF417', 'CompactPDF417', 'Aztec', 'QRCode', 'DataMatrix'],
      tryHarder: true,
      tryRotate: true,
      tryInvert: !fastMode,
      tryDownscale: !fastMode,
      maxNumberOfSymbols: 4
    });
    return (results || []).map(r => ({
      format: r.format || 'unknown',
      text: r.text || ''
    })).filter(r => r.text);
  } catch (err) {
    console.warn('ZXing WASM barcode decode note:', err.message);
    return [];
  }
}

/**
 * Decodes any boarding pass barcode (PDF417, Aztec, QR, Data Matrix) from an uploaded image File/Blob.
 * Tries ZXing-C++ WASM (best for paper PDF417) and native BarcodeDetector.
 * Returns { rawBarcodes, flights } where flights is an array of parsed BCBP segments.
 */
export async function decodeBoardingPassFromImageFile(file) {
  const foundTexts = [];

  // 1. Try ZXing-C++ WASM directly on the image file (handles PDF417 rotation/downscale reliably)
  const zxingRes = await detectWithZXing(file, false);
  for (const r of zxingRes) {
    foundTexts.push(r);
  }

  // 2. Fallback to native BarcodeDetector (via createImageBitmap) if ZXing returned nothing or couldn't load offline
  if (foundTexts.length === 0 && typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      const nativeRes = await detectWithNativeAPI(bitmap);
      bitmap.close?.();
      for (const r of nativeRes) {
        foundTexts.push(r);
      }
    } catch (e) {}
  }

  const flights = [];
  for (const item of foundTexts) {
    const parsed = parseBCBP(item.text);
    if (parsed.length > 0) {
      flights.push(...parsed.map(seg => ({ ...seg, barcodeFormat: item.format })));
    }
  }

  return { rawBarcodes: foundTexts, flights };
}

/**
 * Decodes a single live video frame (canvas + ImageData) during real-time camera scanning.
 * Tries fast native BarcodeDetector first when available, then ZXing-C++ WASM.
 */
export async function decodeBoardingPassFromCanvas(canvas) {
  let detected = await detectWithNativeAPI(canvas);

  if (detected.length === 0) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx && canvas.width > 0 && canvas.height > 0) {
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      detected = await detectWithZXing(imageData, true);
    }
  }

  for (const item of detected) {
    const parsed = parseBCBP(item.text);
    if (parsed.length > 0) {
      return {
        raw: item.text,
        format: item.format,
        flights: parsed.map(seg => ({ ...seg, barcodeFormat: item.format }))
      };
    }
  }

  return null;
}

/**
 * Pre-warms ZXing WASM reader in the background when the user opens the camera scanner.
 */
export function warmupBarcodeScanner() {
  loadZXingReader().catch(() => {});
}
