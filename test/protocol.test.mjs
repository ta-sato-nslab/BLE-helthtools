import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePacket, uuid } from '../dist/protocol.mjs';

function dv(...values) { return new DataView(Uint8Array.from(values).buffer); }
const svc = { hr: '180d', battery: '180f', info: '180a', plx: '1822' };

test('uuid normalizes numeric, short aliases, and vendor UUIDs', () => {
  assert.equal(uuid(0x180d), '0000180d-0000-1000-8000-00805f9b34fb');
  assert.equal(uuid('heart_rate'), uuid('180d'));
  assert.equal(uuid('6E40FFF0-D711-4E47-AF26-65E3012A5DC7'), '6e40fff0-d711-4e47-af26-65e3012a5dc7');
});

test('Heart Rate Measurement parses 8 bit HR, energy, and multiple RR intervals', () => {
  const p = parsePacket(svc.hr, '2a37', dv(0x18, 72, 0x2c, 0x01, 0x00, 0x04, 0x00, 0x04));
  assert.equal(p.status, 'ok');
  assert.deepEqual(p.readings, [
    { metric: 'heartRate', value: 72, unit: 'bpm' },
    { metric: 'energyExpended', value: 300, unit: 'kJ' },
    { metric: 'rrInterval', value: 1, unit: 's' },
    { metric: 'rrInterval', value: 1, unit: 's' },
  ]);
});

test('Heart Rate Measurement supports 16 bit BPM and rejects truncation', () => {
  assert.equal(parsePacket(svc.hr, '2a37', dv(1, 0x2c, 1)).readings[0].value, 300);
  assert.equal(parsePacket(svc.hr, '2a37', dv(1)).status, 'invalid');
});

test('Battery Level validates its one-byte percentage', () => {
  assert.deepEqual(parsePacket(svc.battery, '2a19', dv(88)).readings[0], { metric: 'battery', value: 88, unit: '%' });
  assert.equal(parsePacket(svc.battery, '2a19', dv(101)).status, 'invalid');
  assert.equal(parsePacket(svc.battery, '2a19', dv(88, 1)).status, 'invalid');
});

test('Device Information text characteristics decode UTF-8', () => {
  const value = new TextEncoder().encode('Acme Labs');
  const p = parsePacket(svc.info, '2a29', new DataView(value.buffer));
  assert.deepEqual(p.readings[0], { metric: 'manufacturer', value: 'Acme Labs', unit: '' });
  assert.equal(parsePacket(svc.info, '2a24', new DataView(new TextEncoder().encode('M2').buffer)).readings[0].metric, 'model');
  assert.equal(parsePacket(svc.info, '2a26', new DataView(new TextEncoder().encode('1.2').buffer)).readings[0].metric, 'firmware');
});

test('PLX spot-check parses IEEE-11073 SFLOAT SpO2 and pulse rate', () => {
  // 97.0 and 72.0 encode as signed mantissa 970/720 with exponent -1 (0xF3CA/0xF2D0).
  const p = parsePacket(svc.plx, '2a5e', dv(0, 0xca, 0xf3, 0xd0, 0xf2));
  assert.equal(p.status, 'ok');
  assert.deepEqual(p.readings, [
    { metric: 'oxygen', value: 97, unit: '%' },
    { metric: 'pulseRate', value: 72, unit: 'bpm' },
  ]);
});

test('PLX optional fast readings and malformed data are handled', () => {
  const p = parsePacket(svc.plx, '2a5f', dv(1, 0xca, 0xf3, 0xd0, 0xf2, 0xca, 0xf3, 0xd0, 0xf2));
  assert.equal(p.status, 'ok');
  assert.equal(p.readings.length, 4);
  assert.equal(parsePacket(svc.plx, '2a5e', dv(0, 1, 2)).status, 'invalid');
});

test('unknown characteristic is raw; invalid UUID and non-DataView are invalid', () => {
  assert.equal(parsePacket('180d', '2a38', dv(1)).status, 'raw');
  assert.equal(parsePacket('xxyz', '2a37', dv(0, 1)).status, 'invalid');
  assert.equal(parsePacket('180d', '2a37', new Uint8Array([0, 1])).status, 'invalid');
});

test('standard temperature decodes Environmental Sensing and Health Thermometer formats', () => {
  assert.equal(parsePacket('181a','2a6e',new DataView(Uint8Array.of(0xac,0x0d).buffer)).readings[0].value,35)
  const reading = parsePacket('1809','2a1c',new DataView(Uint8Array.of(0,0xad,0x01,0,0xff).buffer)).readings[0]
  assert.equal(reading.unit,'°C')
  assert.ok(Math.abs(reading.value - 42.9) < 0.001)
  assert.equal(parsePacket('1809','2a1e',new DataView(Uint8Array.of(0,0xff,0xff,0x7f,0).buffer)).status,'pending')
})
