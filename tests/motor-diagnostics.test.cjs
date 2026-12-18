// Run with node --test tests/*.test.cjs. Motor insulation & testing models verified independently of SVG rendering.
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
  html.slice(start, end) +
    '\nthis.api={mdViews,mdBarriers,mdConfig,mdFormatOhm,mdShColdOhm,mdBarrierModel,mdIrCurve,mdWindingModel,mdEarthSafetyModel};',
  context
);
const api = context.api;

test('Barrier stress model distinguishes voltage-dependent breakdown and DC Megger blind spots', () => {
  const lowV = api.mdBarrierModel({barrier: 'separator', appliedV: 9});
  assert.equal(lowV.flashesOver, false);
  const highV = api.mdBarrierModel({barrier: 'separator', appliedV: 500});
  assert.equal(highV.flashesOver, true);
  const enamel = api.mdBarrierModel({barrier: 'enamel', appliedV: 500});
  assert.equal(enamel.missedByDcMegger, true);
});

test('IR and Polarisation Index (PI) curves separate dry, damp and carbonised insulation', () => {
  const dry = api.mdIrCurve({irState: 'healthy', moisture: 0.05, appliedV: 500});
  assert.equal(dry.verdict, 'pass');
  assert.ok(dry.r1 > 200, `Dry 1-min IR should exceed 200 MOhm, got ${dry.r1}`);
  assert.ok(dry.pi >= 2.0, `Dry PI should be >= 2.0, got ${dry.pi}`);

  const damp = api.mdIrCurve({irState: 'damp', moisture: 0.4, appliedV: 500});
  assert.ok(damp.pi < dry.pi, 'Moisture must flatten the PI curve');

  const carbon = api.mdIrCurve({irState: 'carbon', moisture: 0.5, appliedV: 500});
  assert.equal(carbon.verdict, 'fail');
  assert.ok(carbon.r1 < 5);

  const dmm = api.mdIrCurve({irState: 'healthy', appliedV: 9});
  assert.equal(dmm.verdict, 'low-v');
});

test('Winding balance model contrasts 4-wire Kelvin against 2-wire DMM lead error and symmetric phase leaks', () => {
  const kelvin = api.mdWindingModel({wireMode: 'kelvin', coilFault: 'high-joint', coilSeverity: 0.32});
  const dmm = api.mdWindingModel({wireMode: 'dmm', coilFault: 'high-joint', coilSeverity: 0.32});
  assert.equal(kelvin.leadErr, 0);
  assert.ok(dmm.leadErr > 0);
  assert.ok(dmm.spreadPct < kelvin.spreadPct, 'Series DMM lead resistance masks true percentage unbalance');

  const turnShort = api.mdWindingModel({wireMode: 'kelvin', coilFault: 'turn-short', coilSeverity: 0.3});
  assert.ok(turnShort.trueR.U < turnShort.trueR.V, 'Turn-to-turn short reduces coil resistance');

  const leak = api.mdWindingModel({wireMode: 'kelvin', coilFault: 'pp-leak'});
  assert.ok(Math.abs(leak.u2w1 - leak.w2u1) < 2, 'Phase-to-phase leak reads identically from either coil end');
});

test('VFD earth-fault and NORD B 1000 TF/SH safety interlocks behave accurately', () => {
  assert.equal(Math.round(api.mdShColdOhm(230, 20)), 2645);

  const cableFault = api.mdEarthSafetyModel({vfdFault: 'cable-pe', testV: 500, linksRemoved: true, tfIsolated: true, shIsolated: true});
  assert.equal(cableFault.tripsEarth, true);
  assert.equal(cableFault.motorIrPe, 999);

  const ppArc = api.mdEarthSafetyModel({vfdFault: 'pp-arc', testV: 500, linksRemoved: true, tfIsolated: true, shIsolated: true});
  assert.equal(ppArc.combinedTrip, true);
  assert.equal(ppArc.tripsEarth, true);

  const unsafePtc = api.mdEarthSafetyModel({testV: 500, tfIsolated: false, linksRemoved: true, shIsolated: true});
  assert.ok(unsafePtc.warnings.some(w => w.level === 'stop' && /PTC/i.test(w.text)));

  const fittedLinks = api.mdEarthSafetyModel({testV: 500, tfIsolated: true, linksRemoved: false, shIsolated: true});
  assert.ok(fittedLinks.warnings.some(w => w.level === 'stop' && /star\/delta/i.test(w.text)));
});

test('Chapter 49 registers all four concept views in Motor & load topic and links from Motor failure', () => {
  const lessonStart = html.indexOf('// BEGIN MOTOR DIAGNOSTICS LESSON', end);
  const lessonEnd = html.indexOf('// END MOTOR DIAGNOSTICS LESSON', lessonStart);
  assert.ok(lessonStart > end && lessonEnd > lessonStart);
  const block = html.slice(lessonStart, lessonEnd);
  assert.equal(api.mdViews.length, 4);
  assert.match(block, /maRegister\(49,\{/);
  assert.match(block, /slug:'motor-testing'/);
  assert.match(block, /scTopics\.find\(t=>t\.primary===20\)/);
  assert.match(block, /maJourney\.find\(t=>t\.short==='Motor'\)/);
  assert.match(block, /related\[43\]/);
});
