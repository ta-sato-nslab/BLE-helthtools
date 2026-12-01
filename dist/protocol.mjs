// Parsers for the standard Bluetooth SIG GATT characteristics used by the lab.
// Values are emitted as readings so callers can persist them without UI coupling.

const BASE = '00000000-0000-1000-8000-00805f9b34fb';

/** Convert a 16-bit Bluetooth UUID (number, hex string, or short alias) to its full UUID. */
export function uuid(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new TypeError('UUID number must be 0..65535');
    value = value.toString(16);
  }
  if (typeof value !== 'string') throw new TypeError('UUID must be a string or number');
  let s = value.trim().toLowerCase().replace(/^0x/, '');
  const aliases = {
    heart_rate: '180d', heart_rate_service: '180d', heart_rate_measurement: '2a37',
    battery: '180f', battery_service: '180f', battery_level: '2a19',
    device_information: '180a', manufacturer_name: '2a29', model_number: '2a24', firmware_revision: '2a26',
    pulse_oximeter: '1822', plx_spot_check: '2a5e', plx_continuous_measurement: '2a5f',
  };
  s = aliases[s] || s;
  if (/^[0-9a-f]{1,4}$/.test(s)) return `${s.padStart(8, '0')}${BASE.slice(8)}`;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) return s;
  throw new TypeError(`Invalid Bluetooth UUID: ${value}`);
}

const C = Object.freeze({
  hr: uuid('2a37'), battery: uuid('2a19'), manufacturer: uuid('2a29'), model: uuid('2a24'), firmware: uuid('2a26'),
  plxSpot: uuid('2a5e'), plxContinuous: uuid('2a5f'),
});
const S = Object.freeze({ hr: uuid('180d'), battery: uuid('180f'), info: uuid('180a'), plx: uuid('1822') });

function result(status, readings = [], summary = '') { return { status, readings, summary }; }
function decoded(value, metric, unit = '') { return result('ok', [{ metric, value, unit }], `${metric}: ${value}${unit ? ` ${unit}` : ''}`); }
function bytes(view) { return new Uint8Array(view.buffer, view.byteOffset, view.byteLength); }
function textValue(view) { return new TextDecoder('utf-8', { fatal: false }).decode(bytes(view)).replace(/\0+$/g, '').trim(); }
function sfloat(raw) {
  // IEEE-11073 16-bit SFLOAT: signed 12-bit mantissa and signed 4-bit exponent.
  const exponent = raw >> 12;
  const mantissa = raw & 0x0fff;
  const e = exponent & 0x8 ? exponent - 16 : exponent;
  const m = mantissa & 0x800 ? mantissa - 0x1000 : mantissa;
  // Reserved/NaN/infinity encodings cannot be treated as numeric measurements.
  if ([0x07fe, 0x07ff, 0x0800, 0x0801, 0x0802].includes(raw & 0x0fff)) return null;
  return m * (10 ** e);
}
function invalid(summary) { return result('invalid', [], summary); }

/** Parse a standard GATT packet. Unknown UUID pairs are returned as raw. */
export function parsePacket(serviceUuid, characteristicUuid, view) {
  let service, characteristic;
  try { service = uuid(serviceUuid); characteristic = uuid(characteristicUuid); }
  catch { return invalid('Invalid UUID'); }
  if (!(view instanceof DataView)) return invalid('Expected a DataView');

  if (characteristic === C.hr && service === S.hr) {
    if (view.byteLength < 2) return invalid('Heart Rate Measurement is too short');
    const flags = view.getUint8(0);
    const is16 = (flags & 0x01) !== 0;
    const valueBytes = is16 ? 2 : 1;
    if (view.byteLength < 1 + valueBytes) return invalid('Heart rate value is truncated');
    const readings = [{ metric: 'heartRate', value: is16 ? view.getUint16(1, true) : view.getUint8(1), unit: 'bpm' }];
    let offset = 1 + valueBytes;
    if (flags & 0x08) {
      if (view.byteLength < offset + 2) return invalid('Energy Expended field is truncated');
      readings.push({ metric: 'energyExpended', value: view.getUint16(offset, true), unit: 'kJ' }); offset += 2;
    }
    if (flags & 0x10) {
      if ((view.byteLength - offset) % 2) return invalid('RR interval field is truncated');
      while (offset < view.byteLength) {
        readings.push({ metric: 'rrInterval', value: view.getUint16(offset, true) / 1024, unit: 's' }); offset += 2;
      }
    }
    return result('ok', readings, readings.map(r => `${r.metric}: ${r.value} ${r.unit}`).join(', '));
  }
  if (service === uuid('181a') && characteristic === uuid('2a6e')) {
    if (view.byteLength !== 2) return invalid('Environmental Temperature must be two bytes');
    const value = view.getInt16(0, true);
    return value === -32768 ? result('pending', [], 'Temperature unavailable') : decoded(value / 100, 'temperature', '°C');
  }
  if (service === uuid('1809') && [uuid('2a1c'), uuid('2a1e')].includes(characteristic)) {
    if (view.byteLength < 5) return invalid('Temperature Measurement is too short');
    const flags = view.getUint8(0);
    const expected = 5 + (flags & 2 ? 7 : 0) + (flags & 4 ? 1 : 0);
    if (view.byteLength !== expected) return invalid('Unexpected Temperature Measurement length');
    const raw = view.getUint32(1, true);
    let mantissa = raw & 0xffffff;
    if (raw <= 0xffffff && [0x7ffffe,0x7fffff,0x800000,0x800001,0x800002].includes(mantissa)) {
      return result('pending', [], 'Temperature unavailable');
    }
    if (mantissa & 0x800000) mantissa -= 0x1000000;
    const value = mantissa * 10 ** view.getInt8(4);
    return decoded(value, 'temperature', flags & 1 ? '°F' : '°C');
  }
  if (characteristic === C.battery && service === S.battery) {
    if (view.byteLength !== 1) return invalid('Battery Level must be one byte');
    const level = view.getUint8(0);
    return level <= 100 ? decoded(level, 'battery', '%') : invalid('Battery Level is outside 0..100');
  }
  if ([C.manufacturer, C.model, C.firmware].includes(characteristic) && service === S.info) {
    if (view.byteLength === 0) return invalid('Device Information value is empty');
    const metric = characteristic === C.manufacturer ? 'manufacturer' : characteristic === C.model ? 'model' : 'firmware';
    const value = textValue(view);
    return value ? decoded(value, metric) : invalid('Device Information value is empty');
  }
  if ((characteristic === C.plxSpot && service === S.plx) || (characteristic === C.plxContinuous && service === S.plx)) {
    // PLX Measurement starts with flags. Optional SpO2 and pulse rate are SFLOATs.
    if (view.byteLength < 3) return invalid('PLX Measurement is too short');
    const flags = view.getUint8(0);
    const readings = [];
    let offset = 1;
    const addSfloat = (metric, unit) => {
      if (view.byteLength < offset + 2) return false;
      const n = sfloat(view.getUint16(offset, true)); offset += 2;
      if (n !== null) readings.push({ metric, value: n, unit });
      return true;
    };
    if (!addSfloat('oxygen', '%')) return invalid('PLX SpO2 field is truncated');
    if (!addSfloat('pulseRate', 'bpm')) return invalid('PLX pulse rate field is truncated');
    if (flags & 0x01) { if (!addSfloat('oxygen', '%')) return invalid('PLX SpO2 fast field is truncated'); if (!addSfloat('pulseRate', 'bpm')) return invalid('PLX pulse fast field is truncated'); }
    if (characteristic === C.plxSpot) {
      // Optional fields follow the mandatory SpO2/PR pair in flag-bit order.
      if (flags & 0x01) { if (view.byteLength < offset + 7) return invalid('PLX timestamp is truncated'); offset += 7; }
      if (flags & 0x02) { if (view.byteLength < offset + 2) return invalid('PLX measurement status is truncated'); offset += 2; }
      if (flags & 0x04) { if (view.byteLength < offset + 3) return invalid('PLX device status is truncated'); offset += 3; }
      if (flags & 0x08) { if (view.byteLength < offset + 2) return invalid('PLX pulse amplitude index is truncated'); offset += 2; }
    } else {
      // Continuous flags: fast, slow, measurement status, device status, amplitude index.
      if (flags & 0x02) { if (!addSfloat('oxygen', '%')) return invalid('PLX SpO2 slow field is truncated'); if (!addSfloat('pulseRate', 'bpm')) return invalid('PLX pulse slow field is truncated'); }
      if (flags & 0x04) { if (view.byteLength < offset + 2) return invalid('PLX measurement status is truncated'); offset += 2; }
      if (flags & 0x08) { if (view.byteLength < offset + 3) return invalid('PLX device status is truncated'); offset += 3; }
      if (flags & 0x10) { if (view.byteLength < offset + 2) return invalid('PLX pulse amplitude index is truncated'); offset += 2; }
    }
    if (offset !== view.byteLength) return invalid('Unexpected trailing PLX data');
    return result('ok', readings, readings.map(r => `${r.metric}: ${r.value} ${r.unit}`).join(', ') || 'PLX special value');
  }
  return result('raw', [], 'Unrecognized standard characteristic; packet retained as raw data');
}
