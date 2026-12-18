// Run with node --test tests/*.test.cjs. Motor diagnostic model tested independently of SVG rendering.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

const html = readFileSync(join(__dirname, '../NORD-motor-and-drive-explorer.html'), 'utf8');
const start = html.indexOf('// BEGIN MOTOR DIAGNOSTICS MODEL');
const end = html.indexOf('// END MOTOR DIAGNOSTICS MODEL', start);
assert.ok(start > 0 && end > start, 'The motor diagnostics model markers must be present');

const context = vm.createContext({
  settings: {},
  maClamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v))
});
vm.runInContext(
  html.slice(start, end) + '\nthis.api={mdPresets,mdConfig,mdFormatOhm,mdShColdOhm,mdEvaluate};',
  context
);
const api = context.api;

test('SK160LP/4 TF SH field case flags U-W phase fault, U-phase resistance unbalance and earth-fault paradox', () => {
  const ev = api.mdEvaluate({preset: 'uw-fault'});
  assert.equal(ev.status, 'fail');
  assert.equal(ev.peStatus, 'pass');
  assert.equal(ev.ppStatus, 'fail');
  assert.equal(ev.minPPPair, 'U–W');
  assert.equal(ev.earthParadox, true);
  assert.equal(ev.rStatus, 'fail');
  assert.equal(ev.highPhase, 'U');
  assert.ok(ev.rSpreadPct > 30 && ev.rSpreadPct < 35, `Expected ~32.4% spread, got ${ev.rSpreadPct}`);
  assert.match(ev.headline, /U–W/);
  assert.ok(ev.nextSteps.some(step => /4-wire|milliohmmeter/i.test(step)));
  assert.ok(ev.nextSteps.some(step => /supply cable/i.test(step)));
  assert.ok(ev.nextSteps.some(step => /warranty/i.test(step)));
});

test('SH standstill heater cold resistance calculation and bridge detection', () => {
  assert.equal(Math.round(api.mdShColdOhm(230, 20)), 2645);
  const ev = api.mdEvaluate({preset: 'sh-bridge'});
  assert.equal(ev.status, 'fail');
  assert.equal(ev.shMatch, true);
  assert.match(ev.headline, /SH standstill heater/i);
  assert.ok(ev.warnings.some(w => /1HE1–1HE2/i.test(w.text)));
});

test('TF (PTC) thermistor safety interlock triggers STOP at 250 V+ DC', () => {
  const ev = api.mdEvaluate({preset: 'healthy', tfIsolated: false, testV: 500});
  assert.equal(ev.status, 'stop');
  assert.ok(ev.warnings.some(w => w.level === 'stop' && /PTC/i.test(w.text)));
});

test('Fitted star/delta links trigger STOP before phase-to-phase testing', () => {
  const ev = api.mdEvaluate({preset: 'healthy', linksRemoved: false, testV: 500});
  assert.equal(ev.status, 'stop');
  assert.ok(ev.warnings.some(w => w.level === 'stop' && /star\/delta/i.test(w.text)));
});

test('Standard multimeter mode warns about low voltage and kOhm ceilings', () => {
  const ev = api.mdEvaluate({preset: 'dmm-trap'});
  assert.ok(ev.warnings.some(w => /multimeter/i.test(w.text)));
  assert.equal(api.mdFormatOhm(0.00275), '2.75 kΩ');
  assert.equal(api.mdFormatOhm(999), '>999 MΩ');
});

test('Healthy baseline passes all checks cleanly', () => {
  const ev = api.mdEvaluate({preset: 'healthy'});
  assert.equal(ev.status, 'pass');
  assert.equal(ev.warnings.length, 0);
  assert.equal(ev.rStatus, 'pass');
  assert.equal(ev.peStatus, 'pass');
  assert.equal(ev.ppStatus, 'pass');
});

test('Chapter 49 motor-testing lesson registers in Motor & load topic and links from Motor failure', () => {
  const lessonStart = html.indexOf('// BEGIN MOTOR DIAGNOSTICS LESSON', end);
  const lessonEnd = html.indexOf('// END MOTOR DIAGNOSTICS LESSON', lessonStart);
  assert.ok(lessonStart > end && lessonEnd > lessonStart);
  const block = html.slice(lessonStart, lessonEnd);
  assert.match(block, /maRegister\(49,\{/);
  assert.match(block, /slug:'motor-testing'/);
  assert.match(block, /scTopics\.find\(t=>t\.primary===20\)/);
  assert.match(block, /maJourney\.find\(t=>t\.short==='Motor'\)/);
  assert.match(block, /related\[43\]/);
});
