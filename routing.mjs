const daySeconds = 86400;
const minute = 60;

export function addDays(isoDate, days) {
  const date = new Date(isoDate + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function activeServices(schedule, isoDate) {
  const date = isoDate.replaceAll('-', '');
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'long'
  })
    .format(new Date(isoDate + 'T12:00:00Z'))
    .toLowerCase();

  const active = new Set(
    Object.values(schedule.calendar)
      .filter(row => row.start_date <= date && date <= row.end_date && row[weekday] === '1')
      .map(row => row.service_id)
  );

  for (const row of schedule.calendarDates) {
    if (row.date !== date) continue;
    if (row.exception_type === '1') active.add(row.service_id);
    if (row.exception_type === '2') active.delete(row.service_id);
  }
  return active;
}

export function distanceMeters(first, second) {
  const north = (first.lat - second.lat) * 111320;
  const east =
    (first.lon - second.lon) * 111320 * Math.cos(((first.lat + second.lat) * Math.PI) / 360);
  return Math.hypot(north, east);
}

function buildConnections(schedule, stops) {
  const platforms = new Map();
  for (const trip of Object.values(schedule.trips)) {
    for (const [id, , , pickup, dropoff] of trip.stops) {
      if (pickup !== 0 && dropoff !== 0) continue;
      if (!platforms.has(id)) platforms.set(id, new Set());
      platforms.get(id).add(trip.routeId);
    }
  }

  const connections = new Map();
  for (const [exitId, exitRoutes] of platforms) {
    const exit = stops.get(exitId);
    if (!exit) continue;
    const nearby = [];
    for (const [boardId, boardRoutes] of platforms) {
      if (
        exitRoutes.size === 1 &&
        boardRoutes.size === 1 &&
        [...exitRoutes][0] === [...boardRoutes][0]
      )
        continue;
      const board = stops.get(boardId);
      if (!board) continue;
      const meters = distanceMeters(exit, board);
      if (meters <= 150)
        nearby.push({ boardId, walkMinutes: Math.max(2, Math.ceil(meters / 60) + 1) });
    }
    if (nearby.length) connections.set(exitId, nearby);
  }
  return connections;
}

function makeLeg(trip, calls, startIndex, endIndex, offset) {
  const start = calls[startIndex];
  const end = calls[endIndex];
  return {
    routeId: trip.routeId,
    headsign: trip.headsign,
    from: start[0],
    to: end[0],
    departure: start[2] + offset,
    arrival: end[1] + offset,
    stopCount: endIndex - startIndex
  };
}

export function createRouter(schedule, stops) {
  const connections = buildConnections(schedule, stops);

  return ({ fromIds, toIds, date, time, mode }) => {
    const [hours, minutes] = time.split(':').map(Number);
    const requestedTime = (hours * 60 + minutes) * minute;
    const from = new Set(fromIds);
    const to = new Set(toIds);
    const starts = [];
    const endingsByBoard = new Map();
    const options = [];

    for (const [serviceDate, offset] of [
      [addDays(date, -1), -daySeconds],
      [date, 0],
      [addDays(date, 1), daySeconds]
    ]) {
      const services = activeServices(schedule, serviceDate);
      for (const trip of Object.values(schedule.trips)) {
        if (!services.has(trip.serviceId)) continue;
        const calls = trip.stops;
        const destinations = [];
        for (let i = 0; i < calls.length; i++) {
          const [id, arrival, departure, pickup, dropoff] = calls[i];
          if (to.has(id) && dropoff === 0 && arrival !== null) destinations.push(i);
          if (from.has(id) && pickup === 0 && departure !== null) {
            const start = departure + offset;
            const possible = mode === 'arrive' ? start <= requestedTime : start >= requestedTime;
            if ((serviceDate === date || start >= 0) && possible) starts.push({ trip, i, offset });
          }
        }
        if (!destinations.length) continue;
        for (let i = 0; i < destinations.at(-1); i++) {
          const [id, , departure, pickup] = calls[i];
          if (pickup !== 0 || departure === null) continue;
          for (const end of destinations) {
            if (end <= i) continue;
            const leg = makeLeg(trip, calls, i, end, offset);
            if (!endingsByBoard.has(id)) endingsByBoard.set(id, []);
            endingsByBoard.get(id).push(leg);
          }
        }
      }
    }

    function addOption(legs, walkMinutes = 0) {
      const departure = legs[0].departure;
      const arrival = legs.at(-1).arrival;
      if (departure < 0 || departure >= daySeconds || arrival < departure) return;
      if (mode === 'arrive' && arrival > requestedTime) return;
      options.push({ legs, departure, arrival, walkMinutes });
    }

    for (const { trip, i, offset } of starts) {
      const calls = trip.stops;
      for (let j = i + 1; j < calls.length; j++) {
        const [id, arrival, , , dropoff] = calls[j];
        if (dropoff !== 0 || arrival === null) continue;
        const first = makeLeg(trip, calls, i, j, offset);
        if (to.has(id)) addOption([first]);
        for (const { boardId, walkMinutes } of connections.get(id) || []) {
          for (const second of endingsByBoard.get(boardId) || []) {
            const wait = second.departure - first.arrival;
            if (
              second.routeId === first.routeId ||
              wait < walkMinutes * minute ||
              wait > 45 * minute
            )
              continue;
            addOption([first, second], walkMinutes);
          }
        }
      }
    }

    options.sort((a, b) =>
      mode === 'arrive'
        ? b.departure - a.departure || a.legs.length - b.legs.length || a.arrival - b.arrival
        : a.arrival - b.arrival || a.legs.length - b.legs.length || a.departure - b.departure
    );

    const seen = new Set();
    return options
      .filter(option => {
        const key = [option.departure, option.arrival, ...option.legs.map(leg => leg.routeId)].join(
          ':'
        );
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 3);
  };
}
