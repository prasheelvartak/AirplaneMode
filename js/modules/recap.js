/**
 * AirplaneMode Yearly Recap ("Wrapped") & byAir-Inspired Shareable ID Card Engine
 * 100% client-side, zero-API, offline-safe vector map & retina PNG export.
 */
import { getAirport, getGreatCircleArc } from '../data/airports.js';
import { AIRLINES, getAircraftInfo } from '../data/aircraft.js';
import { calculateFlightStats } from './stats.js';
import { getFlightYearMonth } from './parser.js';
import { escapeHtml, sanitizeColor } from './sanitize.js';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * Compact simplified world continent outlines ([lon, lat] rings)
 * Keeps the byAir-style dark obsidian vector map crisp, instant, and CORS-free for PNG export.
 */
const WORLD_LANDMASSES = [
  // North America
  [[-168,66],[-162,55],[-140,60],[-125,49],[-124,40],[-117,32],[-105,20],[-92,15],[-83,9],[-79,9],[-84,15],[-88,21],[-97,22],[-97,28],[-89,30],[-82,25],[-80,32],[-75,35],[-70,42],[-60,46],[-65,51],[-56,52],[-64,60],[-78,62],[-94,69],[-115,69],[-136,69],[-156,71],[-166,68]],
  // Greenland
  [[-52,60],[-43,60],[-34,68],[-20,74],[-20,82],[-42,83],[-62,80],[-68,76],[-54,68]],
  // South America
  [[-78,9],[-72,11],[-62,10],[-50,1],[-35,-6],[-38,-14],[-41,-22],[-48,-28],[-54,-34],[-62,-40],[-67,-55],[-74,-52],[-73,-41],[-71,-30],[-71,-18],[-81,-5],[-80,2]],
  // Europe (mainland)
  [[-9,37],[-9,43],[-2,43],[-4,48],[2,51],[8,54],[10,58],[5,61],[12,66],[20,70],[31,70],[40,66],[42,56],[39,47],[29,41],[24,38],[16,40],[12,44],[5,43],[-5,36]],
  // UK & Ireland
  [[-6,50],[1,51],[0,54],[-2,58],[-6,57],[-5,53]],
  [[-10,52],[-6,52],[-6,55],[-10,54]],
  // Africa
  [[-17,15],[-13,28],[-6,35],[10,37],[12,33],[25,31],[33,31],[43,12],[51,11],[41,-2],[40,-15],[35,-24],[28,-33],[18,-35],[14,-22],[12,-6],[9,4],[-4,5],[-15,11]],
  // Madagascar
  [[44,-25],[47,-25],[50,-15],[48,-12],[44,-18]],
  // Asia (including Middle East & India)
  [[36,36],[42,42],[50,40],[54,46],[45,56],[60,68],[80,73],[105,76],[135,71],[165,67],[176,65],[162,56],[142,54],[136,44],[129,35],[122,31],[120,23],[109,20],[105,10],[100,14],[98,16],[90,22],[80,8],[72,20],[66,25],[56,26],[50,29],[48,20],[43,13],[35,28]],
  // Japan
  [[130,31],[135,34],[141,38],[145,44],[140,42],[136,37],[131,34]],
  // Indonesia / SE Asia Islands
  [[95,5],[105,-6],[115,-8],[120,-8],[115,-4],[104,1]],
  [[109,1],[118,5],[118,-3],[111,-3]],
  [[120,18],[126,12],[125,6],[121,14]],
  // Australia
  [[114,-22],[122,-17],[131,-12],[136,-12],[142,-11],[146,-18],[153,-28],[150,-37],[140,-38],[135,-34],[124,-34],[115,-34],[113,-26]],
  // New Zealand
  [[167,-46],[172,-43],[178,-37],[174,-35],[172,-40],[166,-45]]
];

export function countryCodeToFlag(code) {
  if (!code || typeof code !== 'string' || code.length !== 2) return '🌍';
  const upper = code.toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return '🌍';
  return String.fromCodePoint(
    0x1F1E6 + upper.charCodeAt(0) - 65,
    0x1F1E6 + upper.charCodeAt(1) - 65
  );
}

/**
 * Computes rich Yearly (or All-Time) Recap statistics and traveler persona.
 */
export function computeRecapData(allFlights = [], selectedYear = 'all', displayName = '') {
  const yearsSet = new Set();
  for (const f of allFlights) {
    const ym = getFlightYearMonth(f.date);
    if (ym) {
      yearsSet.add(String(ym.year));
    }
  }
  const availableYears = Array.from(yearsSet).sort((a, b) => Number(b) - Number(a));

  const effectiveYear = (selectedYear !== 'all' && availableYears.includes(String(selectedYear)))
    ? String(selectedYear)
    : (selectedYear === 'all' ? 'all' : (availableYears[0] || 'all'));

  const flights = effectiveYear === 'all'
    ? [...allFlights]
    : allFlights.filter(f => {
        const ym = getFlightYearMonth(f.date);
        return ym && String(ym.year) === effectiveYear;
      });

  // Sort chronologically for replay animation
  flights.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

  const stats = calculateFlightStats(flights);

  // Compute airports visited in earlier years to identify "New Airports Unlocked"
  const priorAirports = new Set();
  if (effectiveYear !== 'all') {
    const targetNum = Number(effectiveYear);
    for (const f of allFlights) {
      const ym = getFlightYearMonth(f.date);
      if (ym && ym.year < targetNum) {
        if (f.fromCode) priorAirports.add(f.fromCode.toUpperCase());
        if (f.toCode) priorAirports.add(f.toCode.toUpperCase());
      }
    }
  }

  const countriesMap = new Map();
  const airportsVisitedMap = new Map();
  const routesMap = new Map();
  const monthlyCounts = Array(12).fill(0);
  const chronologicalRoutes = [];

  for (const f of flights) {
    const ym = getFlightYearMonth(f.date);
    if (ym) {
      monthlyCounts[ym.month]++;
    }

    const fromAp = (f.fromAirport && (f.fromAirport.lat || f.fromAirport.lon) && f.fromAirport.country && f.fromAirport.country !== 'Unknown')
      ? f.fromAirport
      : getAirport(f.fromCode);
    const toAp = (f.toAirport && (f.toAirport.lat || f.toAirport.lon) && f.toAirport.country && f.toAirport.country !== 'Unknown')
      ? f.toAirport
      : getAirport(f.toCode);

    for (const [code, ap] of [[f.fromCode, fromAp], [f.toCode, toAp]]) {
      if (!code) continue;
      const up = code.toUpperCase();
      if (!airportsVisitedMap.has(up)) {
        airportsVisitedMap.set(up, {
          code: up,
          city: ap?.city || up,
          country: (ap?.country && ap.country !== 'Unknown') ? ap.country : '',
          countryCode: (ap?.countryCode && ap.countryCode !== '??') ? ap.countryCode : '',
          lat: ap?.lat || 0,
          lon: ap?.lon || 0,
          visits: 0,
          isNew: effectiveYear !== 'all' && !priorAirports.has(up)
        });
      }
      airportsVisitedMap.get(up).visits++;

      if (ap?.country && ap.country !== 'Unknown') {
        if (!countriesMap.has(ap.country)) {
          countriesMap.set(ap.country, {
            country: ap.country,
            countryCode: ap.countryCode || '',
            flag: countryCodeToFlag(ap.countryCode),
            visits: 0
          });
        }
        countriesMap.get(ap.country).visits++;
      }
    }

    if (fromAp && toAp && (fromAp.lat || fromAp.lon) && (toAp.lat || toAp.lon)) {
      const routeKey = [f.fromCode, f.toCode].sort().join('-');
      const airlineColor = (f.airlineCode && AIRLINES[f.airlineCode]?.color) || '#38bdf8';
      if (!routesMap.has(routeKey)) {
        routesMap.set(routeKey, {
          fromCode: f.fromCode,
          toCode: f.toCode,
          fromLat: fromAp.lat,
          fromLon: fromAp.lon,
          toLat: toAp.lat,
          toLon: toAp.lon,
          count: 0,
          color: airlineColor
        });
      }
      routesMap.get(routeKey).count++;

      chronologicalRoutes.push({
        fromCode: f.fromCode,
        toCode: f.toCode,
        fromLat: fromAp.lat,
        fromLon: fromAp.lon,
        toLat: toAp.lat,
        toLon: toAp.lon,
        date: f.date,
        flightNumber: f.flightNumber,
        color: airlineColor
      });
    }
  }

  const airportsList = Array.from(airportsVisitedMap.values()).sort((a, b) => b.visits - a.visits);
  const newAirports = airportsList.filter(a => a.isNew);
  const countriesList = Array.from(countriesMap.values()).sort((a, b) => b.visits - a.visits);
  const routes = Array.from(routesMap.values()).sort((a, b) => a.count - b.count);

  // Busiest month
  let busiestMonthIdx = 0;
  for (let i = 1; i < 12; i++) {
    if (monthlyCounts[i] > monthlyCounts[busiestMonthIdx]) busiestMonthIdx = i;
  }
  const busiestMonth = {
    index: busiestMonthIdx,
    short: MONTH_NAMES[busiestMonthIdx],
    full: MONTH_FULL[busiestMonthIdx],
    count: monthlyCounts[busiestMonthIdx]
  };

  const totalAirMinutes = stats.totalAirMinutes || 0;
  const totalHoursExact = totalAirMinutes / 60;
  const totalDays = Number((totalHoursExact / 24).toFixed(1));
  const avgDistanceKm = stats.totalFlights > 0 ? Math.round(stats.totalDistanceKm / stats.totalFlights) : 0;

  // Seat & Cabin summaries
  const windowCount = stats.seatTypes[1] || 0;
  const middleCount = stats.seatTypes[2] || 0;
  const aisleCount = stats.seatTypes[3] || 0;
  const seatedTotal = windowCount + middleCount + aisleCount;
  const windowPct = seatedTotal > 0 ? Math.round((windowCount / seatedTotal) * 100) : 0;
  const aislePct = seatedTotal > 0 ? Math.round((aisleCount / seatedTotal) * 100) : 0;
  const premiumCount = (stats.flightClasses[3] || 0) + (stats.flightClasses[4] || 0);
  const premiumPct = stats.totalFlights > 0 ? Math.round((premiumCount / stats.totalFlights) * 100) : 0;

  // Top entities
  const topAirline = (stats.topAirlines || [])[0] || null;
  const topAircraft = (stats.topAircraft || [])[0] || null;
  const topRoute = (stats.topPairs || [])[0] || null;
  const homeHub = (stats.topAirports || [])[0] || null;

  // Flyer Persona Generator
  const persona = computeFlyerPersona({
    totalFlights: stats.totalFlights,
    avgDistanceKm,
    countriesCount: countriesList.length,
    windowPct,
    aislePct,
    seatedTotal,
    premiumPct,
    topAirline,
    topRoute,
    uniqueAircraftCount: stats.uniqueAircraftCount || (stats.topAircraft || []).length
  });

  return {
    selectedYear: effectiveYear,
    availableYears,
    displayName: displayName || 'Frequent Flyer',
    flights,
    totalFlights: stats.totalFlights,
    totalDistanceKm: stats.totalDistanceKm,
    totalDistanceMiles: stats.totalDistanceMiles,
    totalMinutes: totalAirMinutes,
    totalHours: Math.floor(totalAirMinutes / 60),
    totalRemMins: totalAirMinutes % 60,
    totalDays,
    earthCircumferences: Number(stats.earthCircumferences || 0),
    moonPct: Number(stats.moonDistancePercent || 0),
    avgDistanceKm,
    uniqueAirportsCount: airportsList.length,
    uniqueCountriesCount: countriesList.length,
    airports: airportsList,
    newAirports,
    countries: countriesList,
    routes,
    chronologicalRoutes,
    monthlyCounts,
    busiestMonth,
    topAirline,
    topAircraft,
    topRoute,
    homeHub,
    longestFlight: stats.longestFlightDist,
    shortestFlight: stats.shortestFlightDist,
    windowCount,
    middleCount,
    aisleCount,
    windowPct,
    aislePct,
    premiumPct,
    cabinBreakdown: stats.flightClasses,
    persona
  };
}

function computeFlyerPersona(m) {
  if (m.totalFlights === 0) {
    return { title: 'Ready for Takeoff', icon: '🛫', tagline: 'Log your first flight to unlock your flyer DNA.' };
  }
  if (m.premiumPct >= 45 && m.totalFlights >= 3) {
    return { title: 'Front-Cabin Connoisseur', icon: '🥂', tagline: `${m.premiumPct}% of your flights were in Business or First Class.` };
  }
  if (m.avgDistanceKm >= 4500) {
    return { title: 'Long-Haul Navigator', icon: '🌐', tagline: `Averaging ${m.avgDistanceKm.toLocaleString()} km per flight across oceans.` };
  }
  if (m.countriesCount >= 6) {
    return { title: 'Borderless Explorer', icon: '🛂', tagline: `Touched down across ${m.countriesCount} different countries.` };
  }
  if (m.seatedTotal >= 3 && m.windowPct >= 65) {
    return { title: 'Window Seat Purist', icon: '🪟', tagline: `${m.windowPct}% of your logged seats had a cloud view.` };
  }
  if (m.seatedTotal >= 3 && m.aislePct >= 65) {
    return { title: 'Aisle Strategist', icon: '⚡', tagline: `${m.aislePct}% aisle seats — first off the plane every time.` };
  }
  if (m.topRoute && m.topRoute.count >= 4 && m.topRoute.count / m.totalFlights >= 0.35) {
    return { title: 'Corridor Regular', icon: '🔁', tagline: `${m.topRoute.pair} was your signature shuttle (${m.topRoute.count}×).` };
  }
  if (m.uniqueAircraftCount >= 6) {
    return { title: 'Fleet Collector', icon: '🛩️', tagline: `Logged ${m.uniqueAircraftCount} distinct aircraft models in the air.` };
  }
  return { title: 'Sky Voyager', icon: '✈️', tagline: `${m.totalFlights} flights logged and counting.` };
}

/**
 * Computes auto-framed equirectangular projection bounds for a recap route set.
 */
function computeMapViewport(routes, airports, width, height) {
  let minLon = 180, maxLon = -180, minLat = 90, maxLat = -90;
  let hasPts = false;

  for (const ap of airports || []) {
    if (!ap.lat && !ap.lon) continue;
    hasPts = true;
    minLon = Math.min(minLon, ap.lon);
    maxLon = Math.max(maxLon, ap.lon);
    minLat = Math.min(minLat, ap.lat);
    maxLat = Math.max(maxLat, ap.lat);
  }

  // Fallback or wide global span -> sleek global framing
  const lonSpan = maxLon - minLon;
  if (!hasPts || lonSpan > 210) {
    minLon = -175; maxLon = 175; minLat = -56; maxLat = 76;
  } else {
    const padLon = Math.max(lonSpan * 0.24, 18);
    const padLat = Math.max((maxLat - minLat) * 0.32, 14);
    minLon = Math.max(-180, minLon - padLon);
    maxLon = Math.min(180, maxLon + padLon);
    minLat = Math.max(-60, minLat - padLat);
    maxLat = Math.min(82, maxLat + padLat);
  }

  // Preserve aspect ratio cleanly without squashing continents
  const targetAspect = width / height;
  let spanLon = maxLon - minLon;
  let spanLat = maxLat - minLat;
  const currentAspect = spanLon / spanLat;
  if (currentAspect < targetAspect) {
    const desiredLon = Math.min(360, spanLat * targetAspect);
    const midLon = (minLon + maxLon) / 2;
    minLon = Math.max(-180, midLon - desiredLon / 2);
    maxLon = Math.min(180, midLon + desiredLon / 2);
    spanLon = maxLon - minLon;
  } else {
    const desiredLat = Math.min(145, spanLon / targetAspect);
    const midLat = (minLat + maxLat) / 2;
    minLat = Math.max(-62, midLat - desiredLat / 2);
    maxLat = Math.min(82, midLat + desiredLat / 2);
    spanLat = maxLat - minLat;
  }

  const project = (lat, lon) => ([
    ((lon - minLon) / spanLon) * width,
    ((maxLat - lat) / spanLat) * height
  ]);

  return { minLon, maxLon, minLat, maxLat, project };
}

/**
 * Draws the byAir-style dark obsidian vector world map + glowing geodesic arcs onto any canvas.
 */
export function drawRecapVectorMap(ctx, x, y, width, height, recapData, options = {}) {
  const {
    progress = 1, // 0..1 for chronological replay animation
    showLabels = true,
    useChronological = false
  } = options;

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();
  ctx.translate(x, y);

  // Deep obsidian ocean gradient
  const bgGrad = ctx.createRadialGradient(width * 0.5, height * 0.4, width * 0.08, width * 0.5, height * 0.5, width * 0.85);
  bgGrad.addColorStop(0, '#101b30');
  bgGrad.addColorStop(1, '#060a14');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  const vp = computeMapViewport(recapData.routes, recapData.airports, width, height);

  // Subtle aviation graticule grid
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.06)';
  ctx.lineWidth = 1;
  for (let lon = -150; lon <= 150; lon += 30) {
    const [gx] = vp.project(0, lon);
    if (gx >= 0 && gx <= width) {
      ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, height); ctx.stroke();
    }
  }
  for (let lat = -60; lat <= 75; lat += 30) {
    const [, gy] = vp.project(lat, 0);
    if (gy >= 0 && gy <= height) {
      ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(width, gy); ctx.stroke();
    }
  }

  // Draw crisp minimal continent landmasses
  ctx.fillStyle = '#18243a';
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
  ctx.lineWidth = Math.max(0.8, width / 900);
  for (const ring of WORLD_LANDMASSES) {
    ctx.beginPath();
    ring.forEach(([lon, lat], idx) => {
      const [px, py] = vp.project(lat, lon);
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  // Draw geodesic flight arcs
  const sourceRoutes = useChronological ? recapData.chronologicalRoutes : recapData.routes;
  const totalRoutes = sourceRoutes.length;
  const scaleFactor = Math.max(0.85, width / 420);

  sourceRoutes.forEach((r, idx) => {
    const routeProgress = totalRoutes === 0
      ? 1
      : Math.max(0, Math.min(1, progress * totalRoutes - idx));
    if (routeProgress <= 0) return;

    const arcSegments = getGreatCircleArc(r.fromLat, r.fromLon, r.toLat, r.toLon, 56);
    const segments = Array.isArray(arcSegments[0]?.[0]) ? arcSegments : [arcSegments];
    const lineWeight = Math.min(1.2 + Math.log2((r.count || 1) + 1) * 0.55, 2.8) * scaleFactor;
    const strokeColor = r.color || '#38bdf8';

    for (const seg of segments) {
      const maxPt = Math.max(2, Math.floor(seg.length * routeProgress));
      const slice = seg.slice(0, maxPt);
      if (slice.length < 2) continue;

      // Subtle luminous glow under-stroke
      ctx.save();
      ctx.beginPath();
      slice.forEach(([lat, lon], pIdx) => {
        const [px, py] = vp.project(lat, lon);
        if (pIdx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.strokeStyle = strokeColor;
      ctx.globalAlpha = 0.22;
      ctx.lineWidth = lineWeight * 2.4;
      ctx.lineCap = 'round';
      ctx.stroke();

      // Core crisp arc
      ctx.globalAlpha = 0.92;
      ctx.lineWidth = lineWeight;
      ctx.stroke();
      ctx.restore();

      // Moving pulse dot during animation
      if (routeProgress > 0 && routeProgress < 1 && slice.length > 0) {
        const [tipLat, tipLon] = slice[slice.length - 1];
        const [tx, ty] = vp.project(tipLat, tipLon);
        ctx.save();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(tx, ty, 2.8 * scaleFactor, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }
  });

  // Draw crisp airport pins (spokes first, top hubs on top)
  const sortedAirports = [...(recapData.airports || [])].sort((a, b) => a.visits - b.visits);
  const topLabelCodes = new Set((recapData.airports || []).slice(0, 7).map(a => a.code));

  for (const ap of sortedAirports) {
    if (!ap.lat && !ap.lon) continue;
    const [px, py] = vp.project(ap.lat, ap.lon);
    if (px < -10 || px > width + 10 || py < -10 || py > height + 10) continue;

    const isTopHub = ap.visits >= 4 || (recapData.homeHub && ap.code === recapData.homeHub.code);
    const r = Math.min(2.4 + Math.log2(ap.visits + 1) * 0.9, 5.2) * scaleFactor;

    if (isTopHub) {
      ctx.beginPath();
      ctx.arc(px, py, r + 2.5 * scaleFactor, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
      ctx.lineWidth = 1.2 * scaleFactor;
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = isTopHub ? '#f59e0b' : '#38bdf8';
    ctx.fill();
    ctx.strokeStyle = '#060a14';
    ctx.lineWidth = 1.1 * scaleFactor;
    ctx.stroke();

    if (showLabels && topLabelCodes.has(ap.code)) {
      ctx.save();
      ctx.font = `700 ${Math.round(9.5 * scaleFactor)}px -apple-system, BlinkMacSystemFont, "Inter", sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(248, 250, 252, 0.92)';
      ctx.shadowColor = 'rgba(6, 10, 20, 0.95)';
      ctx.shadowBlur = 4 * scaleFactor;
      ctx.fillText(ap.code, px, py - r - 4 * scaleFactor);
      ctx.restore();
    }
  }

  ctx.restore();
}

/**
 * Helper to draw rounded rectangle path on canvas.
 */
function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/**
 * Renders a crisp high-DPI PNG data URL of the byAir-inspired AirplaneMode ID Card.
 * aspect: 'story' (1080x1920, 9:16) or 'card' (1080x1350, 4:5)
 */
export function renderRecapCardToCanvas(recapData, aspect = 'story') {
  const W = 1080;
  const H = aspect === 'card' ? 1350 : 1920;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  // Outer obsidian backdrop with subtle ambient glow
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#050811');
  bg.addColorStop(0.5, '#0b1224');
  bg.addColorStop(1, '#050811');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const glow1 = ctx.createRadialGradient(W * 0.2, H * 0.14, 10, W * 0.2, H * 0.14, 460);
  glow1.addColorStop(0, 'rgba(56, 189, 248, 0.16)');
  glow1.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = glow1;
  ctx.fillRect(0, 0, W, H);

  const glow2 = ctx.createRadialGradient(W * 0.85, H * 0.82, 10, W * 0.85, H * 0.82, 460);
  glow2.addColorStop(0, 'rgba(139, 92, 246, 0.14)');
  glow2.addColorStop(1, 'rgba(139, 92, 246, 0)');
  ctx.fillStyle = glow2;
  ctx.fillRect(0, 0, W, H);

  // Main Passport / ID Card frame
  const padX = 72;
  const cardW = W - padX * 2;
  const cardY = aspect === 'card' ? 68 : 130;
  const cardH = H - cardY * 2;

  ctx.save();
  roundRectPath(ctx, padX, cardY, cardW, cardH, 44);
  const cardGrad = ctx.createLinearGradient(padX, cardY, padX + cardW, cardY + cardH);
  cardGrad.addColorStop(0, '#0f172a');
  cardGrad.addColorStop(1, '#080d1a');
  ctx.fillStyle = cardGrad;
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
  ctx.stroke();
  ctx.clip();

  // Header strip inside card
  const yearLabel = recapData.selectedYear === 'all' ? 'ALL-TIME' : recapData.selectedYear;
  ctx.fillStyle = '#38bdf8';
  ctx.font = '700 26px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
  ctx.fillText('✈️  AIRPLANEMODE  ID', padX + 52, cardY + 76);

  // Year pill on top right
  const pillW = 210, pillH = 54;
  const pillX = padX + cardW - 52 - pillW;
  const pillY = cardY + 40;
  roundRectPath(ctx, pillX, pillY, pillW, pillH, 27);
  ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = '#e0f2fe';
  ctx.font = '800 26px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(yearLabel, pillX + pillW / 2, pillY + 36);
  ctx.textAlign = 'left';

  // Edge-to-edge route map section
  const mapY = cardY + 118;
  const mapH = aspect === 'card' ? 470 : 680;
  drawRecapVectorMap(ctx, padX, mapY, cardW, mapH, recapData, { progress: 1, showLabels: true });

  // Subtle bottom fade over map
  const mapFade = ctx.createLinearGradient(0, mapY + mapH - 90, 0, mapY + mapH);
  mapFade.addColorStop(0, 'rgba(11, 18, 36, 0)');
  mapFade.addColorStop(1, '#0b1224');
  ctx.fillStyle = mapFade;
  ctx.fillRect(padX, mapY + mapH - 90, cardW, 90);

  // Title & Persona line
  let curY = mapY + mapH + 54;
  ctx.fillStyle = '#f8fafc';
  ctx.font = '800 48px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
  ctx.fillText(`${yearLabel === 'ALL-TIME' ? 'All-Time' : yearLabel} Flight Passport`, padX + 52, curY);

  curY += 44;
  ctx.fillStyle = '#94a3b8';
  ctx.font = '600 26px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
  ctx.fillText(`${recapData.persona.icon} ${recapData.persona.title}  •  ${recapData.earthCircumferences}× around Earth`, padX + 52, curY);

  // 2x2 Primary KPI Grid
  curY += 44;
  const kpiGap = 24;
  const kpiW = (cardW - 104 - kpiGap) / 2;
  const kpiH = aspect === 'card' ? 128 : 158;
  const kpis = [
    { label: 'FLIGHTS', val: recapData.totalFlights.toLocaleString(), sub: recapData.busiestMonth.count ? `Peak: ${recapData.busiestMonth.short} (${recapData.busiestMonth.count})` : '' },
    { label: 'DISTANCE', val: `${recapData.totalDistanceKm.toLocaleString()} km`, sub: `${recapData.totalDistanceMiles.toLocaleString()} mi` },
    { label: 'TIME IN AIR', val: `${recapData.totalHours}h ${recapData.totalRemMins}m`, sub: `${recapData.totalDays} days airborne` },
    { label: 'FOOTPRINT', val: `${recapData.uniqueAirportsCount} Airports`, sub: `${recapData.uniqueCountriesCount} Countr${recapData.uniqueCountriesCount === 1 ? 'y' : 'ies'}` }
  ];

  kpis.forEach((k, i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const bx = padX + 52 + col * (kpiW + kpiGap);
    const by = curY + row * (kpiH + kpiGap);

    roundRectPath(ctx, bx, by, kpiW, kpiH, 24);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.035)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = '#64748b';
    ctx.font = '700 20px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
    ctx.fillText(k.label, bx + 28, by + 40);

    ctx.fillStyle = '#f8fafc';
    ctx.font = '800 42px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
    ctx.fillText(k.val, bx + 28, by + 90);

    if (k.sub) {
      ctx.fillStyle = '#38bdf8';
      ctx.font = '600 21px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
      ctx.fillText(k.sub, bx + 28, by + (aspect === 'card' ? 116 : 132));
    }
  });

  // Perforated Boarding Pass Divider
  const divY = curY + 2 * (kpiH + kpiGap) + (aspect === 'card' ? 14 : 36);
  ctx.save();
  ctx.setLineDash([10, 10]);
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(padX + 32, divY);
  ctx.lineTo(padX + cardW - 32, divY);
  ctx.stroke();
  ctx.restore();

  // Ticket stub highlights row
  const stubY = divY + (aspect === 'card' ? 46 : 64);
  const stubCols = [
    { label: 'TOP AIRLINE', value: recapData.topAirline ? recapData.topAirline.code : '—', sub: recapData.topAirline ? recapData.topAirline.name.split('(')[0].trim().slice(0, 18) : '' },
    { label: 'TOP ROUTE', value: recapData.topRoute ? recapData.topRoute.pair.replace(' ↔ ', '⇄') : '—', sub: recapData.topRoute ? `${recapData.topRoute.count} flights` : '' },
    { label: 'LONGEST LEG', value: recapData.longestFlight ? `${recapData.longestFlight.fromCode}→${recapData.longestFlight.toCode}` : '—', sub: recapData.longestFlight ? `${(recapData.longestFlight.distanceKm || 0).toLocaleString()} km` : '' }
  ];
  const colW = (cardW - 104) / 3;
  stubCols.forEach((sc, idx) => {
    const sx = padX + 52 + idx * colW;
    ctx.fillStyle = '#64748b';
    ctx.font = '700 18px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
    ctx.fillText(sc.label, sx, stubY);

    ctx.fillStyle = '#f8fafc';
    ctx.font = '800 32px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
    ctx.fillText(sc.value, sx, stubY + 42);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '500 20px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
    ctx.fillText(sc.sub, sx, stubY + 72);
  });

  // Footer barcode motif & watermark
  const footY = cardY + cardH - 58;
  ctx.fillStyle = 'rgba(226, 232, 240, 0.25)';
  let bx = padX + 52;
  const barWidths = [4, 2, 6, 2, 3, 5, 2, 4, 2, 6, 3, 2, 4, 5, 2, 3, 6, 2, 4, 2, 5, 3];
  for (const bw of barWidths) {
    ctx.fillRect(bx, footY - 26, bw, 32);
    bx += bw + 4;
  }

  ctx.textAlign = 'right';
  ctx.fillStyle = '#64748b';
  ctx.font = '600 22px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
  ctx.fillText('airmode.vercel.app', padX + cardW - 52, footY - 2);
  ctx.textAlign = 'left';

  ctx.restore();

  // Ticket cutout notches on left & right edges of card
  ctx.fillStyle = '#060a14';
  ctx.beginPath(); ctx.arc(padX, divY, 22, 0, Math.PI * 2); ctx.fill();
  ctx.beginPath(); ctx.arc(padX + cardW, divY, 22, 0, Math.PI * 2); ctx.fill();

  return canvas;
}

/**
 * Interactive Controller for the byAir-inspired Recap Modal (Story Deck + ID Card).
 */
export class FlightRecapController {
  constructor(app) {
    this.app = app;
    this.mode = 'story'; // 'story' | 'card'
    this.slideIndex = 0;
    this.totalSlides = 7;
    this.recapData = null;
    this.animFrameId = null;
    this.touchStartX = null;
    this._tiltCleanup = null;
  }

  open(year = null, initialMode = 'story') {
    const allFlights = this.app.getActiveFlights();
    const displayName = this.app.isReadOnlyShareMode && this.app.sharedDashboard?.displayName
      ? this.app.sharedDashboard.displayName
      : (this.app.cloudSync?.getState?.()?.user?.displayName || '');

    const tempMeta = computeRecapData(allFlights, 'all', displayName);
    const defaultYear = year || tempMeta.availableYears[0] || 'all';

    this.mode = initialMode === 'card' ? 'card' : 'story';
    this.slideIndex = 0;
    this.recapData = computeRecapData(allFlights, defaultYear, displayName);

    const modal = document.getElementById('recap-modal');
    if (modal) {
      modal.classList.add('active');
    }
    this.render();
  }

  close() {
    this.stopAnimation();
    this.detachTiltHandlers();
    const modal = document.getElementById('recap-modal');
    if (modal) modal.classList.remove('active');
  }

  setYear(year) {
    this.stopAnimation();
    const allFlights = this.app.getActiveFlights();
    const displayName = this.recapData?.displayName || '';
    this.recapData = computeRecapData(allFlights, year, displayName);
    this.slideIndex = 0;
    this.render();
  }

  setMode(mode) {
    this.stopAnimation();
    this.mode = mode === 'card' ? 'card' : 'story';
    this.render();
  }

  nextSlide() {
    if (this.mode !== 'story') return;
    if (this.slideIndex < this.totalSlides - 1) {
      this.slideIndex++;
      this.render();
    }
  }

  prevSlide() {
    if (this.mode !== 'story') return;
    if (this.slideIndex > 0) {
      this.slideIndex--;
      this.render();
    }
  }

  goToSlide(idx) {
    if (idx < 0 || idx >= this.totalSlides) return;
    this.slideIndex = idx;
    this.render();
  }

  stopAnimation() {
    if (this.animFrameId) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
  }

  detachTiltHandlers() {
    if (this._tiltCleanup) {
      this._tiltCleanup();
      this._tiltCleanup = null;
    }
  }

  render() {
    this.stopAnimation();
    this.detachTiltHandlers();

    const body = document.getElementById('recap-modal-content');
    if (!body || !this.recapData) return;

    const d = this.recapData;
    const yearLabel = d.selectedYear === 'all' ? 'All-Time' : d.selectedYear;

    const yearPillsHtml = [
      ...d.availableYears.map(yr => `
        <button type="button" class="recap-year-pill ${d.selectedYear === yr ? 'active' : ''}" onclick="window.app.recap.setYear('${escapeHtml(yr)}')">${escapeHtml(yr)}</button>
      `),
      `<button type="button" class="recap-year-pill ${d.selectedYear === 'all' ? 'active' : ''}" onclick="window.app.recap.setYear('all')">All-Time</button>`
    ].join('');

    body.innerHTML = `
      <div class="recap-topbar">
        <div class="recap-brand">
          <span class="recap-spark">✨</span>
          <span>Flight Recap</span>
        </div>
        <div class="recap-mode-switch">
          <button type="button" class="recap-mode-btn ${this.mode === 'story' ? 'active' : ''}" onclick="window.app.recap.setMode('story')">🎬 Story</button>
          <button type="button" class="recap-mode-btn ${this.mode === 'card' ? 'active' : ''}" onclick="window.app.recap.setMode('card')">🪪 ID Card</button>
        </div>
        <button type="button" class="recap-close-btn" aria-label="Close Recap" onclick="window.app.recap.close()">✕</button>
      </div>

      <div class="recap-year-strip">${yearPillsHtml}</div>

      <div class="recap-stage" id="recap-stage">
        ${d.totalFlights === 0
          ? `<div class="recap-empty">
              <div class="recap-empty-icon">🛫</div>
              <h3>No flights logged for ${escapeHtml(yearLabel)}</h3>
              <p>Pick another year above or log flights to unlock your Flight Recap.</p>
            </div>`
          : (this.mode === 'story' ? this.renderStoryDeckHtml(d, yearLabel) : this.renderIdCardViewHtml(d, yearLabel))
        }
      </div>
    `;

    if (d.totalFlights > 0) {
      this.afterRenderHydrate(d);
    }
  }

  renderStoryDeckHtml(d, yearLabel) {
    const progressHtml = Array.from({ length: this.totalSlides }, (_, idx) => {
      const state = idx < this.slideIndex ? 'done' : idx === this.slideIndex ? 'active' : '';
      return `<button type="button" class="recap-prog-seg ${state}" aria-label="Slide ${idx + 1}" onclick="window.app.recap.goToSlide(${idx})"></button>`;
    }).join('');

    let slideHtml = '';
    switch (this.slideIndex) {
      case 0: // Cover
        slideHtml = `
          <div class="recap-slide recap-slide-cover">
            <div class="recap-kicker">AIRPLANEMODE WRAPPED</div>
            <div class="recap-year-giant">${escapeHtml(yearLabel)}</div>
            <h2 class="recap-headline">Your year in the sky</h2>
            <div class="recap-cover-stat-row">
              <div class="recap-cover-pill"><strong>${d.totalFlights}</strong><span>Flights</span></div>
              <div class="recap-cover-pill"><strong>${d.uniqueCountriesCount}</strong><span>Countr${d.uniqueCountriesCount === 1 ? 'y' : 'ies'}</span></div>
              <div class="recap-cover-pill"><strong>${d.uniqueAirportsCount}</strong><span>Airports</span></div>
            </div>
            <p class="recap-tap-hint">Tap right or swipe to replay your journey →</p>
          </div>
        `;
        break;

      case 1: // Animated Route Footprint
        slideHtml = `
          <div class="recap-slide recap-slide-map">
            <div class="recap-kicker">ROUTE FOOTPRINT</div>
            <h2 class="recap-slide-title">${d.routes.length} Unique Route${d.routes.length === 1 ? '' : 's'} Flown</h2>
            <div class="recap-canvas-frame">
              <canvas id="recap-story-map-canvas" class="recap-map-canvas"></canvas>
            </div>
            <div class="recap-map-caption">
              <span>${d.totalFlights} flights replayed chronologically</span>
              <button type="button" class="recap-mini-btn" onclick="event.stopPropagation(); window.app.recap.replayMapAnimation()">↻ Replay</button>
            </div>
          </div>
        `;
        break;

      case 2: // Distance & Air Time
        slideHtml = `
          <div class="recap-slide recap-slide-distance">
            <div class="recap-kicker">DISTANCE &amp; AIR TIME</div>
            <div class="recap-big-metric">${d.totalDistanceKm.toLocaleString()}<small>km</small></div>
            <div class="recap-sub-metric">${d.totalDistanceMiles.toLocaleString()} miles • Avg ${d.avgDistanceKm.toLocaleString()} km / flight</div>
            <div class="recap-metric-cards">
              <div class="recap-metric-box">
                <span class="rm-icon">⏱️</span>
                <strong>${d.totalHours}h ${d.totalRemMins}m</strong>
                <small>${d.totalDays} full days in the air</small>
              </div>
              <div class="recap-metric-box">
                <span class="rm-icon">🌍</span>
                <strong>${d.earthCircumferences}×</strong>
                <small>Around the Earth</small>
              </div>
              <div class="recap-metric-box">
                <span class="rm-icon">🌕</span>
                <strong>${d.moonPct}%</strong>
                <small>Of the way to the Moon</small>
              </div>
            </div>
          </div>
        `;
        break;

      case 3: // Passport Stamps & New Airports
        slideHtml = `
          <div class="recap-slide recap-slide-passport">
            <div class="recap-kicker">PASSPORT STAMPS</div>
            <h2 class="recap-slide-title">${d.uniqueCountriesCount} Countr${d.uniqueCountriesCount === 1 ? 'y' : 'ies'} · ${d.uniqueAirportsCount} Airports</h2>
            <div class="recap-flags-grid">
              ${d.countries.slice(0, 12).map(c => `
                <div class="recap-flag-chip">
                  <span class="rf-flag">${c.flag}</span>
                  <span class="rf-name">${escapeHtml(c.country)}</span>
                </div>
              `).join('')}
            </div>
            ${d.newAirports.length > 0 ? `
              <div class="recap-new-airports-box">
                <div class="recap-kicker">✨ ${d.newAirports.length} NEW AIRPORT${d.newAirports.length === 1 ? '' : 'S'} UNLOCKED IN ${escapeHtml(yearLabel)}</div>
                <div class="recap-iata-chips">
                  ${d.newAirports.slice(0, 10).map(a => `<span class="recap-iata-pill">${escapeHtml(a.code)}</span>`).join('')}
                  ${d.newAirports.length > 10 ? `<span class="recap-iata-pill dim">+${d.newAirports.length - 10}</span>` : ''}
                </div>
              </div>
            ` : `
              <div class="recap-new-airports-box">
                <div class="recap-kicker">TOP AIRPORTS VISITED</div>
                <div class="recap-iata-chips">
                  ${d.airports.slice(0, 8).map(a => `<span class="recap-iata-pill">${escapeHtml(a.code)} <em>${a.visits}×</em></span>`).join('')}
                </div>
              </div>
            `}
          </div>
        `;
        break;

      case 4: { // Busiest Month & Superlatives
        const maxM = Math.max(...d.monthlyCounts, 1);
        slideHtml = `
          <div class="recap-slide recap-slide-records">
            <div class="recap-kicker">RHYTHM &amp; SUPERLATIVES</div>
            <h2 class="recap-slide-title">Peak Month: ${escapeHtml(d.busiestMonth.full)} (${d.busiestMonth.count})</h2>
            <div class="recap-month-spark">
              ${d.monthlyCounts.map((cnt, i) => `
                <div class="rm-col ${i === d.busiestMonth.index && cnt > 0 ? 'peak' : ''}">
                  <div class="rm-bar-wrap"><div class="rm-bar" style="height:${Math.max(cnt ? (cnt / maxM) * 100 : 4, 4)}%"></div></div>
                  <span class="rm-lbl">${MONTH_NAMES[i][0]}</span>
                </div>
              `).join('')}
            </div>
            <div class="recap-records-list">
              <div class="recap-rec-row">
                <span>🔁 Most-Flown Route</span>
                <strong>${d.topRoute ? `${escapeHtml(d.topRoute.pair)} (${d.topRoute.count}×)` : '—'}</strong>
              </div>
              <div class="recap-rec-row">
                <span>🏠 Home Hub</span>
                <strong>${d.homeHub ? `${escapeHtml(d.homeHub.code)} · ${escapeHtml(d.homeHub.city)}` : '—'}</strong>
              </div>
              <div class="recap-rec-row">
                <span>🚀 Longest Flight</span>
                <strong>${d.longestFlight ? `${escapeHtml(d.longestFlight.fromCode)}→${escapeHtml(d.longestFlight.toCode)} · ${(d.longestFlight.distanceKm || 0).toLocaleString()} km` : '—'}</strong>
              </div>
              ${d.totalFlights > 1 && d.shortestFlight && d.shortestFlight.id !== d.longestFlight?.id ? `
                <div class="recap-rec-row">
                  <span>⚡ Shortest Hop</span>
                  <strong>${escapeHtml(d.shortestFlight.fromCode)}→${escapeHtml(d.shortestFlight.toCode)} · ${(d.shortestFlight.distanceKm || 0).toLocaleString()} km</strong>
                </div>
              ` : ''}
            </div>
          </div>
        `;
        break;
      }

      case 5: // Fleet, Cabin & Persona
        slideHtml = `
          <div class="recap-slide recap-slide-dna">
            <div class="recap-kicker">YOUR FLYER DNA</div>
            <div class="recap-persona-badge">
              <span class="rp-icon">${d.persona.icon}</span>
              <h3>${escapeHtml(d.persona.title)}</h3>
              <p>${escapeHtml(d.persona.tagline)}</p>
            </div>
            <div class="recap-records-list">
              <div class="recap-rec-row">
                <span>🏆 Top Airline</span>
                <strong>${d.topAirline ? `${escapeHtml(d.topAirline.name.split('(')[0].trim())} (${d.topAirline.count}×)` : '—'}</strong>
              </div>
              <div class="recap-rec-row">
                <span>🛩️ Favorite Aircraft</span>
                <strong>${d.topAircraft ? `${escapeHtml(d.topAircraft.name)} (${d.topAircraft.count}×)` : '—'}</strong>
              </div>
              <div class="recap-rec-row">
                <span>💺 Seat Preference</span>
                <strong>${d.windowPct || d.aislePct ? `${d.windowPct}% Window · ${d.aislePct}% Aisle` : 'Not logged'}</strong>
              </div>
              <div class="recap-rec-row">
                <span>🎫 Premium Cabin</span>
                <strong>${d.premiumPct}% Business / First</strong>
              </div>
            </div>
          </div>
        `;
        break;

      case 6: // Finale: AirplaneMode ID Card
      default:
        slideHtml = `
          <div class="recap-slide recap-slide-finale">
            ${this.renderPassportCardInnerHtml(d, yearLabel, true)}
          </div>
        `;
        break;
    }

    return `
      <div class="recap-story-shell">
        <div class="recap-progress-bar">${progressHtml}</div>
        <div class="recap-story-card" id="recap-story-card">
          ${slideHtml}
        </div>
        <div class="recap-story-nav">
          <button type="button" class="btn btn-secondary btn-sm" ${this.slideIndex === 0 ? 'disabled' : ''} onclick="window.app.recap.prevSlide()">◀ Back</button>
          <span class="recap-slide-counter">${this.slideIndex + 1} / ${this.totalSlides}</span>
          ${this.slideIndex < this.totalSlides - 1
            ? `<button type="button" class="btn btn-primary btn-sm" onclick="window.app.recap.nextSlide()">Next ▶</button>`
            : `<button type="button" class="btn btn-smart btn-sm" onclick="window.app.recap.exportPng('story')">⬇️ Save Story PNG</button>`
          }
        </div>
      </div>
    `;
  }

  renderIdCardViewHtml(d, yearLabel) {
    return `
      <div class="recap-card-view">
        ${this.renderPassportCardInnerHtml(d, yearLabel, false)}
        <div class="recap-export-actions">
          <button type="button" class="btn btn-smart btn-sm" onclick="window.app.recap.exportPng('story')">⬇️ Save 9:16 Story PNG</button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="window.app.recap.exportPng('card')">🖼️ Save 4:5 Post PNG</button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="window.app.recap.shareRecap()">🔗 Share Recap</button>
        </div>
        <p class="recap-tilt-hint">✨ Tilt your phone or move your cursor across the card for holographic sheen</p>
      </div>
    `;
  }

  renderPassportCardInnerHtml(d, yearLabel, compact = false) {
    return `
      <div class="airmode-id-card ${compact ? 'compact' : ''}" id="airmode-id-card">
        <div class="id-card-sheen" aria-hidden="true"></div>
        <div class="id-card-header">
          <div class="id-card-brand"><span>✈️</span> AIRPLANEMODE ID</div>
          <span class="id-card-year-pill">${escapeHtml(yearLabel.toUpperCase())}</span>
        </div>

        <div class="id-card-map-wrap">
          <canvas id="recap-id-map-canvas" class="id-card-map-canvas"></canvas>
          <div class="id-card-map-fade"></div>
        </div>

        <div class="id-card-body">
          <div class="id-card-title-row">
            <h3>${escapeHtml(yearLabel)} Flight Passport</h3>
            <span class="id-card-persona">${d.persona.icon} ${escapeHtml(d.persona.title)}</span>
          </div>

          <div class="id-card-kpi-grid">
            <div class="id-kpi">
              <span class="id-kpi-lbl">FLIGHTS</span>
              <strong class="id-kpi-val">${d.totalFlights.toLocaleString()}</strong>
            </div>
            <div class="id-kpi">
              <span class="id-kpi-lbl">DISTANCE</span>
              <strong class="id-kpi-val">${d.totalDistanceKm.toLocaleString()} <small>km</small></strong>
            </div>
            <div class="id-kpi">
              <span class="id-kpi-lbl">AIR TIME</span>
              <strong class="id-kpi-val">${d.totalHours}h ${d.totalRemMins}m</strong>
            </div>
            <div class="id-kpi">
              <span class="id-kpi-lbl">FOOTPRINT</span>
              <strong class="id-kpi-val">${d.uniqueAirportsCount} AP · ${d.uniqueCountriesCount} CC</strong>
            </div>
          </div>

          <div class="id-card-perforation" aria-hidden="true"></div>

          <div class="id-card-stub">
            <div class="id-stub-item">
              <span>TOP AIRLINE</span>
              <strong>${d.topAirline ? escapeHtml(d.topAirline.code) : '—'}</strong>
            </div>
            <div class="id-stub-item">
              <span>TOP ROUTE</span>
              <strong>${d.topRoute ? escapeHtml(d.topRoute.pair.replace(' ↔ ', '⇄')) : '—'}</strong>
            </div>
            <div class="id-stub-item">
              <span>LONGEST</span>
              <strong>${d.longestFlight ? `${escapeHtml(d.longestFlight.fromCode)}→${escapeHtml(d.longestFlight.toCode)}` : '—'}</strong>
            </div>
          </div>

          <div class="id-card-footer">
            <div class="id-mini-barcode" aria-hidden="true"></div>
            <span class="id-watermark">airmode.vercel.app</span>
          </div>
        </div>
      </div>
    `;
  }

  afterRenderHydrate(d) {
    // Wire touch swipe & tap navigation on story card
    const storyCard = document.getElementById('recap-story-card');
    if (storyCard && this.mode === 'story') {
      storyCard.addEventListener('touchstart', (e) => {
        this.touchStartX = e.touches[0]?.clientX ?? null;
      }, { passive: true });

      storyCard.addEventListener('touchend', (e) => {
        if (this.touchStartX === null) return;
        const dx = (e.changedTouches[0]?.clientX ?? this.touchStartX) - this.touchStartX;
        this.touchStartX = null;
        if (Math.abs(dx) > 45) {
          if (dx < 0) this.nextSlide();
          else this.prevSlide();
        }
      }, { passive: true });
    }

    // Hydrate animated map on Story Slide 1
    if (this.mode === 'story' && this.slideIndex === 1) {
      this.replayMapAnimation();
    }

    // Hydrate ID Card map + holographic tilt sheen
    const idCanvas = document.getElementById('recap-id-map-canvas');
    if (idCanvas) {
      const rect = idCanvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = Math.max(320, Math.round(rect.width || 360));
      const ch = Math.max(160, Math.round(rect.height || 185));
      idCanvas.width = cw * dpr;
      idCanvas.height = ch * dpr;
      const ctx = idCanvas.getContext('2d');
      ctx.scale(dpr, dpr);
      drawRecapVectorMap(ctx, 0, 0, cw, ch, d, { progress: 1, showLabels: true });
      this.attachTiltSheen();
    }
  }

  replayMapAnimation() {
    this.stopAnimation();
    const canvas = document.getElementById('recap-story-map-canvas');
    if (!canvas || !this.recapData) return;

    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.max(300, Math.round(rect.width || 340));
    const ch = Math.max(210, Math.round(rect.height || 240));
    canvas.width = cw * dpr;
    canvas.height = ch * dpr;
    const ctx = canvas.getContext('2d');

    const startTime = performance.now();
    const duration = Math.min(3600, Math.max(1400, this.recapData.chronologicalRoutes.length * 140));

    const tick = (now) => {
      const t = Math.min(1, (now - startTime) / duration);
      // Smooth easeOutCubic
      const eased = 1 - Math.pow(1 - t, 3);
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawRecapVectorMap(ctx, 0, 0, cw, ch, this.recapData, {
        progress: eased,
        showLabels: t > 0.6,
        useChronological: true
      });
      ctx.restore();
      if (t < 1) {
        this.animFrameId = requestAnimationFrame(tick);
      } else {
        this.animFrameId = null;
      }
    };

    this.animFrameId = requestAnimationFrame(tick);
  }

  attachTiltSheen() {
    const card = document.getElementById('airmode-id-card');
    if (!card) return;

    const setTilt = (nx, ny) => {
      // nx, ny in [-1, 1]
      const rx = (-ny * 6).toFixed(2);
      const ry = (nx * 7).toFixed(2);
      const sheenX = ((nx + 1) * 50).toFixed(1);
      const sheenY = ((ny + 1) * 50).toFixed(1);
      card.style.transform = `perspective(900px) rotateX(${rx}deg) rotateY(${ry}deg)`;
      card.style.setProperty('--sheen-x', `${sheenX}%`);
      card.style.setProperty('--sheen-y', `${sheenY}%`);
    };

    const onPointerMove = (e) => {
      const rect = card.getBoundingClientRect();
      const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
      setTilt(Math.max(-1, Math.min(1, nx)), Math.max(-1, Math.min(1, ny)));
    };

    const onPointerLeave = () => {
      card.style.transform = '';
      card.style.setProperty('--sheen-x', '50%');
      card.style.setProperty('--sheen-y', '20%');
    };

    const onDeviceOrientation = (e) => {
      if (e.gamma === null || e.beta === null) return;
      const nx = Math.max(-1, Math.min(1, e.gamma / 30));
      const ny = Math.max(-1, Math.min(1, (e.beta - 45) / 35));
      setTilt(nx, ny);
    };

    card.addEventListener('pointermove', onPointerMove);
    card.addEventListener('pointerleave', onPointerLeave);
    window.addEventListener('deviceorientation', onDeviceOrientation);

    this._tiltCleanup = () => {
      card.removeEventListener('pointermove', onPointerMove);
      card.removeEventListener('pointerleave', onPointerLeave);
      window.removeEventListener('deviceorientation', onDeviceOrientation);
    };
  }

  exportPng(aspect = 'story') {
    if (!this.recapData || this.recapData.totalFlights === 0) return;
    const canvas = renderRecapCardToCanvas(this.recapData, aspect);
    const yearTag = this.recapData.selectedYear === 'all' ? 'all-time' : this.recapData.selectedYear;
    const filename = `airplanemode-recap-${yearTag}-${aspect}.png`;

    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, 'image/png');
  }

  async shareRecap() {
    if (!this.recapData) return;
    const yearTag = this.recapData.selectedYear;
    const cloudState = this.app.cloudSync?.getState?.();
    const activeSlug = this.app.isReadOnlyShareMode
      ? this.app.sharedDashboard?.slug
      : (cloudState?.shareEnabled ? cloudState?.shareSlug : '');

    if (activeSlug) {
      const shareUrl = `${window.location.origin}/?share=${encodeURIComponent(activeSlug)}&recap=${encodeURIComponent(yearTag)}`;
      if (navigator.share) {
        try {
          await navigator.share({
            title: `My ${yearTag === 'all' ? 'All-Time' : yearTag} AirplaneMode Flight Recap`,
            text: `${this.recapData.totalFlights} flights · ${this.recapData.totalDistanceKm.toLocaleString()} km across ${this.recapData.uniqueCountriesCount} countries`,
            url: shareUrl
          });
          return;
        } catch (e) {}
      }
      try {
        await navigator.clipboard.writeText(shareUrl);
        this.app.showToast(`🔗 Copied shareable recap link!`, false);
        return;
      } catch (e) {}
    }

    // Fallback when not sharing a public link: share PNG image natively if supported, else download PNG
    const canvas = renderRecapCardToCanvas(this.recapData, 'story');
    canvas.toBlob(async (blob) => {
      if (blob && navigator.canShare) {
        const file = new File([blob], `airplanemode-recap-${yearTag}.png`, { type: 'image/png' });
        if (navigator.canShare({ files: [file] })) {
          try {
            await navigator.share({
              title: `AirplaneMode ${yearTag} Recap`,
              files: [file]
            });
            return;
          } catch (e) {}
        }
      }
      this.exportPng('story');
      this.app.showToast('📸 Saved PNG! Enable a public share link in Account to share an interactive URL.', false);
    }, 'image/png');
  }
}
