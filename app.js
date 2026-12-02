import { createRouter, distanceMeters } from './routing.mjs';

const byId = id => document.getElementById(id);
const endpoints = {};
const placesByKey = new Map();
const stopsById = new Map();
const streetsToStops = new Map();
const places = [];
const savedKey = 'ics377.metro.saved-places.v1';
const homeStopKey = 'landmark:union depot';
const depotStopIds = ['56018', '56026', '57419', '57420'];
const sampleDate = '2026-12-01';
const clockFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});
const timeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  hour: 'numeric',
  minute: '2-digit'
});
const dateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
  year: 'numeric'
});
let favorites = new Set([homeStopKey]);
let schedule;
let routeTrip;
let lastResults = [];
let pointerDown = false;
let dataFailed = false;

try {
  const stored = JSON.parse(localStorage.getItem(savedKey) || '[]');
  if (Array.isArray(stored)) {
    favorites = new Set([homeStopKey, ...stored.filter(key => key !== 'stop:union depot station')]);
  }
} catch {}

function metroClock() {
  const date = Object.fromEntries(
    clockFormatter.formatToParts(new Date()).map(part => [part.type, part.value])
  );
  return { date: [date.year, date.month, date.day].join('-'), time: date.hour + ':' + date.minute };
}

function clockLabel(seconds) {
  const value = timeFormatter.format(new Date(seconds * 1000));
  if (seconds >= 86400) return value + ' (+1 day)';
  return value;
}

function minutesOf(option) {
  return Math.ceil((option.arrival - option.departure) / 60);
}

function displayDate(value) {
  return dateFormatter.format(new Date(value + 'T12:00:00Z'));
}

function formatRoute(id) {
  return id === '63' ? 'Route 63' : schedule.routes[id];
}

function setScreen(id) {
  for (const view of ['planner', 'results', 'trip-details', 'tickets'])
    byId(view).hidden = id !== view;
  const active = id === 'tickets' ? byId('tickets-tab') : byId('plan-tab');
  byId('tickets-tab').removeAttribute('aria-current');
  byId('plan-tab').removeAttribute('aria-current');
  active.setAttribute('aria-current', 'page');
  byId('main').scrollTop = 0;
  byId(id).querySelector('h1').focus({ preventScroll: true });
}

function make(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}

const abbreviations = {
  st: 'street',
  ave: 'avenue',
  av: 'avenue',
  blvd: 'boulevard',
  rd: 'road',
  ln: 'lane',
  dr: 'drive',
  ct: 'court',
  pkwy: 'parkway',
  hwy: 'highway',
  n: 'north',
  s: 'south',
  e: 'east',
  w: 'west',
  ne: 'northeast',
  nw: 'northwest',
  se: 'southeast',
  sw: 'southwest',
  ctr: 'center'
};

function normalize(value) {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/\bst\.?\s+paul\b/g, 'saint paul')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .map(word => abbreviations[word] || word)
    .join(' ');
}

function registerPlace(place) {
  place.normalName = normalize(place.name);
  place.normalLabel = normalize(place.label);
  place.normalFull = normalize(place.name + ' ' + place.detail);
  placesByKey.set(place.key, place);
  places.push(place);
}

function suggestionMatches(query) {
  const normalized = normalize(query);
  if (normalized.length < 2) return [];
  const words = normalized.split(' ');
  const ranked = [];
  for (const place of places) {
    if (!words.every(word => place.normalFull.includes(word))) continue;
    let score = 0;
    if (place.normalName === normalized) score += 90;
    else if (place.normalName.startsWith(normalized)) score += 50;
    else if (place.normalName.includes(normalized)) score += 30;
    if (place.kind === 'stop') score += 9;
    if (place.stopIds.length) score += 100;
    if (place.kind === 'landmark') score += 15;
    if (favorites.has(place.key)) score += 14;
    ranked.push({ place, score });
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.place.name.length - b.place.name.length ||
      a.place.label.localeCompare(b.place.label)
  );
  return ranked.slice(0, 7).map(match => match.place);
}

function closeSuggestions(field) {
  field.list.hidden = true;
  field.input.setAttribute('aria-expanded', 'false');
  field.input.removeAttribute('aria-activedescendant');
  field.highlight = -1;
}

function showSuggestions(field) {
  field.matches = suggestionMatches(field.input.value);
  field.highlight = -1;
  const nodes = field.matches.map((place, index) => {
    const option = make('li');
    option.id = field.input.id + '-option-' + index;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    option.append(make('span', null, (favorites.has(place.key) ? '★ ' : '') + place.name));
    option.append(make('small', null, place.detail));
    option.addEventListener('pointerdown', event => event.preventDefault());
    option.addEventListener('click', () => choosePlace(field, place));
    return option;
  });
  field.list.replaceChildren(...nodes);
  field.list.hidden = nodes.length === 0;
  field.input.setAttribute('aria-expanded', String(nodes.length > 0));
  field.input.removeAttribute('aria-activedescendant');
}

function displayStreetStops(field) {
  const place = field.place;
  field.picker.hidden = place?.kind !== 'street';
  field.select.replaceChildren();
  if (field.picker.hidden) return;
  field.select.append(new Option('Choose a stop', ''));
  const options = new Set();
  for (const id of place.stopIds) {
    const stopPlace = stopsById.get(id)?.place;
    if (!stopPlace || options.has(stopPlace.key)) continue;
    options.add(stopPlace.key);
    field.select.append(new Option(stopPlace.name, stopPlace.key));
  }
  field.select.disabled = !options.size;
  if (options.size === 1) {
    field.select.selectedIndex = 1;
    field.help.textContent = 'Scheduled stop near this street.';
  } else {
    field.help.textContent = options.size
      ? 'Choose the stop closest to where you want to start or end.'
      : 'No Green Line or Route 63 stop was found near this street. Try typing a stop name.';
  }
}

function choosePlace(field, place) {
  field.place = place;
  field.input.value = place.label;
  closeSuggestions(field);
  displayStreetStops(field);
  clearError();
  updateSave();
}

function bindEndpoint(id) {
  const field = {
    input: byId(id),
    list: byId(id + '-options'),
    picker: byId(id + '-street'),
    select: byId(id + '-stop'),
    help: byId(id + '-help'),
    place: null,
    matches: [],
    highlight: -1
  };
  field.input.addEventListener('input', () => {
    field.place = null;
    displayStreetStops(field);
    clearError();
    updateSave();
    showSuggestions(field);
  });
  field.input.addEventListener('focus', () => {
    if (!field.place) showSuggestions(field);
  });
  field.input.addEventListener('blur', () => {
    if (!pointerDown) closeSuggestions(field);
  });
  field.input.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeSuggestions(field);
    if (field.list.hidden) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const last = field.matches.length - 1;
      field.highlight =
        event.key === 'ArrowDown'
          ? field.highlight >= last
            ? 0
            : field.highlight + 1
          : field.highlight <= 0
            ? last
            : field.highlight - 1;
      for (const [index, option] of Array.from(field.list.children).entries()) {
        option.setAttribute('aria-selected', String(index === field.highlight));
      }
      const active = field.list.children[field.highlight];
      field.input.setAttribute('aria-activedescendant', active.id);
      active.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && field.highlight >= 0) {
      event.preventDefault();
      choosePlace(field, field.matches[field.highlight]);
    }
  });
  field.select.addEventListener('change', clearError);
  return field;
}

function renderFavorites() {
  const rows = [];
  for (const key of favorites) {
    const place = placesByKey.get(key);
    if (!place) continue;
    const item = make('li');
    const button = make('button', null, key === homeStopKey ? 'Union Depot' : place.label);
    button.type = 'button';
    button.append(make('small', null, 'Tap to use as destination'));
    button.addEventListener('click', () => choosePlace(endpoints.to, place));
    item.append(button);
    rows.push(item);
  }
  byId('saved-places').replaceChildren(...rows);
}

function updateSave() {
  const place = endpoints.to?.place;
  byId('save-place').hidden = !place || favorites.has(place.key);
  if (place) byId('save-place').textContent = '+ Save “' + place.name + '”';
}

byId('save-place').addEventListener('click', () => {
  const place = endpoints.to.place;
  if (!place) return;
  favorites.add(place.key);
  let status = place.name + ' saved.';
  try {
    localStorage.setItem(savedKey, JSON.stringify([...favorites]));
  } catch {
    status = place.name + ' saved for this visit.';
  }
  renderFavorites();
  updateSave();
  byId('save-status').textContent = status;
});

function clearError() {
  byId('form-error').hidden = true;
  byId('trip-time').removeAttribute('aria-invalid');
  for (const field of Object.values(endpoints)) {
    byId(field.input.id + '-error').hidden = true;
    field.input.removeAttribute('aria-invalid');
    field.select.removeAttribute('aria-invalid');
  }
}

function showError(message, control, alternative) {
  const fieldId = control?.closest('.place-field')?.querySelector('input').id;
  const error = byId(fieldId ? fieldId + '-error' : 'form-error');
  error.textContent = message;
  if (alternative) {
    const button = make('button', 'text-button', 'Use ' + alternative.name);
    button.type = 'button';
    button.addEventListener('click', () => {
      choosePlace(endpoints[fieldId], alternative);
      control.focus();
    });
    error.append(document.createElement('br'), button);
  }
  error.hidden = false;
  if (control) {
    control.setAttribute('aria-invalid', 'true');
    control.focus({ preventScroll: true });
  }
  error.scrollIntoView({ block: 'nearest' });
}

function resolveEndpoint(field) {
  if (!field.place) {
    const query = normalize(field.input.value);
    const matches = places.filter(
      place => place.normalName === query || place.normalLabel === query
    );
    if (!matches.length) {
      matches.push(
        ...suggestionMatches(field.input.value).filter(
          place => place.kind === 'stop' && place.normalName.replace(/ station$/, '') === query
        )
      );
    }
    if (matches.length === 1) choosePlace(field, matches[0]);
  }
  if (!field.place) return [];
  if (field.place.kind !== 'street') return field.place.stopIds;
  return placesByKey.get(field.select.value)?.stopIds || [];
}

function nearestCoveredStop(place) {
  if (!place?.location) return null;
  let nearest = null;
  let limit = 800;
  for (const stop of stopsById.values()) {
    if (!stop.hasDemoSchedule) continue;
    const distance = distanceMeters(place.location, stop);
    if (distance >= limit) continue;
    nearest = stop.place;
    limit = distance;
  }
  return nearest;
}

function updateMode() {
  const mode = new FormData(byId('trip-form')).get('mode');
  byId('when').hidden = mode === 'now';
  byId('time-label').textContent = mode === 'arrive' ? 'Arrival time' : 'Departure time';
  clearError();
}

for (const mode of byId('trip-form').querySelectorAll('[name="mode"]')) {
  mode.addEventListener('change', updateMode);
}
byId('trip-time').addEventListener('input', clearError);

function routeNames(option) {
  return option.legs.map(leg => formatRoute(leg.routeId)).join(' + ');
}

function makeRouteCard(option, index) {
  const button = make('button', 'route-card');
  button.type = 'button';
  const top = make('span', 'card-top');
  const duration = make('span', 'card-duration');
  duration.append(make('strong', null, minutesOf(option)), ' min');
  top.append(
    duration,
    make('span', 'card-time', clockLabel(option.departure) + ' – ' + clockLabel(option.arrival))
  );
  button.append(
    top,
    make('span', 'card-route', routeNames(option)),
    make('span', null, option.legs.length === 1 ? 'No transfers' : '1 transfer'),
    make('br'),
    make('span', 'status-pill', 'SCHEDULED · timetable time')
  );
  button.addEventListener('click', () => showTripDetails(index));
  return button;
}

function showTripDetails(index) {
  const option = lastResults[index];
  byId('detail-times').textContent =
    minutesOf(option) +
    ' min · ' +
    clockLabel(option.departure) +
    ' – ' +
    clockLabel(option.arrival);
  byId('detail-meta').textContent = routeNames(option) + ' · Scheduled';
  const steps = [];
  for (const [i, leg] of option.legs.entries()) {
    const origin = stopsById.get(leg.from).name;
    const destination = stopsById.get(leg.to).name;
    if (i === 0) {
      steps.push('Go to ' + origin + ' to board.');
    } else {
      const previous = option.legs[i - 1];
      steps.push(
        previous.to === leg.from
          ? 'Transfer at ' + origin + '.'
          : 'Transfer: allow about ' + option.walkMinutes + ' min to get to ' + origin + '.'
      );
    }
    const direction = leg.headsign ? ' toward ' + leg.headsign : '';
    steps.push(
      'Board ' + formatRoute(leg.routeId) + direction + ' at ' + clockLabel(leg.departure) + '.'
    );
    steps.push('Ride ' + leg.stopCount + (leg.stopCount === 1 ? ' stop.' : ' stops.'));
    steps.push('Exit at ' + destination + ' at ' + clockLabel(leg.arrival) + '.');
  }
  byId('steps').replaceChildren(...steps.map(step => make('li', null, step)));
  byId('detail-note').hidden = false;
  byId('detail-note').textContent =
    'Times are stop to stop. Walking to the first stop and from the final stop is extra.';
  setScreen('trip-details');
}

byId('trip-form').addEventListener('submit', event => {
  event.preventDefault();
  clearError();
  for (const field of Object.values(endpoints)) closeSuggestions(field);
  if (!routeTrip) {
    showError(
      dataFailed
        ? 'The trip data could not load. Reopen the preview and try again.'
        : 'The street and schedule data is still loading. Try again in a moment.'
    );
    return;
  }
  const mode = new FormData(event.currentTarget).get('mode');
  for (const field of [endpoints.from, endpoints.to]) {
    if (!field.input.value.trim()) {
      showError('Enter both a starting point and a destination.', field.input);
      return;
    }
  }
  const fromIds = resolveEndpoint(endpoints.from);
  const toIds = resolveEndpoint(endpoints.to);
  for (const [field, ids] of [
    [endpoints.from, fromIds],
    [endpoints.to, toIds]
  ]) {
    if (ids.length) continue;
    if (field.place?.kind === 'street') {
      showError(
        field.select.disabled
          ? 'Try a stop on the Green Line or Route 63.'
          : 'Choose a stop near “' + field.place.name + '”.',
        field.select.disabled ? field.input : field.select
      );
    } else {
      const nearby = nearestCoveredStop(field.place);
      const message = nearby
        ? 'This stop is outside the demo. Here’s a nearby stop with a schedule.'
        : field.place
          ? 'This stop is outside the demo. Try a Green Line or Route 63 stop.'
          : 'Choose a street or stop from the suggestions.';
      showError(message, field.input, nearby);
    }
    return;
  }

  const now = metroClock();
  const time = mode === 'now' ? now.time : byId('trip-time').value;
  if (!time) {
    showError(
      mode === 'arrive' ? 'Enter an arrival time.' : 'Enter a departure time.',
      byId('trip-time')
    );
    return;
  }
  const numericDate = now.date.replaceAll('-', '');
  const date =
    numericDate >= schedule.feedStart && numericDate <= schedule.feedEnd ? now.date : sampleDate;
  if (fromIds.every(id => toIds.includes(id)) && toIds.every(id => fromIds.includes(id))) {
    const stop = stopsById.get(fromIds[0]);
    const name = stop.place.name;
    showError(
      'Both locations use ' + name + '. Choose a different destination for a transit trip.',
      endpoints.to.input
    );
    return;
  }

  const [hours, minutes] = time.split(':').map(Number);
  const timeLabel = clockLabel(hours * 3600 + minutes * 60);
  const timing =
    mode === 'now'
      ? 'leaving now'
      : (mode === 'arrive' ? 'arriving by ' : 'leaving at ') + timeLabel;
  const dateNote = date === now.date ? '' : ' · Sample timetable for ' + displayDate(date);
  byId('trip-summary').textContent =
    endpoints.from.place.name + ' to ' + endpoints.to.place.name + ', ' + timing + dateNote;

  lastResults = routeTrip({ fromIds, toIds, date, time, mode });
  const cards = lastResults.map(makeRouteCard);
  if (!cards.length)
    cards.push(
      make(
        'p',
        null,
        'No scheduled trips match these stops and this time. Try a different time or stop.'
      )
    );
  byId('trip-options').replaceChildren(...cards);
  setScreen('results');
});

for (const button of document.querySelectorAll('[data-screen]')) {
  button.addEventListener('click', () => setScreen(button.dataset.screen));
}

async function readData(filename) {
  const response = await fetch(new URL('./data/' + filename + '.json.gz', import.meta.url));
  if (!response.ok) throw new Error('Unable to load ' + filename);
  const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).json();
}

function addStops(stops) {
  const groups = new Map();
  for (const stop of stops) {
    const name = stop.name.replace(/ Platform [0-9]+$/i, '');
    const key = 'stop:' + name.toLowerCase();
    if (!groups.has(key))
      groups.set(key, { key, kind: 'stop', name, label: name, stopIds: [], location: stop });
    const place = groups.get(key);
    stopsById.set(stop.id, { ...stop, place });
    if (stop.hasDemoSchedule) place.stopIds.push(stop.id);
  }
  for (const place of groups.values()) {
    place.detail = place.stopIds.length
      ? 'Transit stop · demo schedule available'
      : 'Transit stop · outside demo coverage';
    if (place.name === 'Union Depot Station')
      place.detail = 'Green Line platform · demo schedule available';
    registerPlace(place);
  }
}

async function initialize() {
  const [streetRows, stops, trips, links] = await Promise.all(
    ['streets', 'stops', 'demo-schedules', 'street-stops'].map(readData)
  );
  schedule = trips;
  addStops(stops);
  registerPlace({
    key: homeStopKey,
    kind: 'landmark',
    name: 'Union Depot',
    label: 'Union Depot',
    detail: 'Saint Paul · Green Line and Route 63',
    stopIds: depotStopIds.filter(id => stopsById.get(id)?.hasDemoSchedule)
  });
  for (const [index, ids] of Object.entries(links)) streetsToStops.set(Number(index), ids);
  for (const [index, street] of streetRows.entries()) {
    registerPlace({
      key: 'street:' + [street.name, street.city, street.county].join('|'),
      kind: 'street',
      name: street.name,
      label: street.name + ' · ' + street.city,
      detail:
        street.city +
        ', ' +
        street.county +
        ' County · ' +
        (streetsToStops.has(index) ? 'near a demo stop' : 'outside demo coverage'),
      stopIds: streetsToStops.get(index) || []
    });
  }
  registerPlace({
    key: 'landmark:metro-state',
    kind: 'landmark',
    name: 'Metro State University',
    label: 'Metro State University · Saint Paul',
    detail: 'Saint Paul campus · use 3rd St E & Maria Ave',
    stopIds: ['3152', '3250']
  });
  routeTrip = createRouter(schedule, stopsById);
  renderFavorites();
  updateSave();
  byId('data-status').hidden = true;
}

endpoints.from = bindEndpoint('from');
endpoints.to = bindEndpoint('to');
document.addEventListener('pointerdown', () => {
  pointerDown = true;
});
for (const event of ['pointerup', 'pointercancel']) {
  document.addEventListener(event, () => {
    pointerDown = false;
  });
}
document.addEventListener('click', () => {
  for (const field of Object.values(endpoints)) {
    if (document.activeElement !== field.input) closeSuggestions(field);
  }
});
initialize().catch(error => {
  dataFailed = true;
  byId('data-status').textContent =
    'Street and schedule data could not load. Refresh the page to try again.';
  console.error(error);
});
