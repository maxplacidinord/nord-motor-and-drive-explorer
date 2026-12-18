// Run with node --test tests/*.test.cjs. Control I/O interfacing & relay models verified independently of SVG rendering.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

const html = readFileSync(join(__dirname, '../NORD-motor-and-drive-explorer.html'), 'utf8');
const start = html.indexOf('// BEGIN CONTROL INTERFACING MODEL');
const end = html.indexOf('// END CONTROL INTERFACING MODEL', start);
assert.ok(start > 0 && end > start, 'The control interfacing model markers must be present');

const context = vm.createContext({
  settings: {},
  maClamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v))
});
vm.runInContext(
  html.slice(start, end) +
    '\nthis.api={ciViews,ciConfig,ciPelvModel,ciFailSafeModel,ciTorqueLatchSim,ciStartLockSim};',
  context
);
const api = context.api;

test('PELV & coupling relay model rejects direct AC on 24 V DOUT and flags > 60 V shared cable coupling', () => {
  const unsafeDirect = api.ciPelvModel({panelV: 110, interfaceMode: 'direct', cableMode: 'segregated'});
  assert.equal(unsafeDirect.interfaceSafe, false);
  assert.equal(unsafeDirect.galvanicIsolated, false);

  const safeRelay = api.ciPelvModel({panelV: 110, interfaceMode: 'power-relay', cableMode: 'segregated', cableLenM: 40});
  assert.equal(safeRelay.interfaceSafe, true);
  assert.equal(safeRelay.segregationViolation, false);
  assert.equal(safeRelay.inducedV, 0);

  const sharedCable = api.ciPelvModel({panelV: 110, interfaceMode: 'power-relay', cableMode: 'shared', cableLenM: 50});
  assert.equal(sharedCable.segregationViolation, true);
  assert.ok(sharedCable.inducedV > 0.5, 'Shared unscreened 110 V AC / 24 V DC cable must induce measurable AC voltage');
});

test('Fail-safe energised-healthy relay logic catches fault, power loss and wire break without blind failures', () => {
  const fsHealthy = api.ciFailSafeModel({relayScheme: 'failsafe', plantState: 'healthy'});
  assert.equal(fsHealthy.coilEnergised, true);
  assert.equal(fsHealthy.noClosed, true);
  assert.equal(fsHealthy.lcpFaultLamp, false);
  assert.equal(fsHealthy.blindFailure, false);

  for (const st of ['fault', 'power-loss', 'wire-break']) {
    const res = api.ciFailSafeModel({relayScheme: 'failsafe', plantState: st});
    assert.equal(res.lcpFaultLamp, true, `Fail-safe must raise alarm on ${st}`);
    assert.equal(res.blindFailure, false);
  }

  const blindPower = api.ciFailSafeModel({relayScheme: 'active-on-fault', plantState: 'power-loss'});
  assert.equal(blindPower.blindFailure, true);
  assert.equal(blindPower.lcpFaultLamp, false);
});

test('Torque latch model distinguishes live comparator clearing at 0 A from fault-code latching until reset', () => {
  const breakaway = api.ciTorqueLatchSim({loadProfile: 'breakaway', tripDelayS: 1.5, dout2Mode: 'live-warning'});
  assert.equal(breakaway.everTripped, false, 'Short breakaway peak should not trip when P528 delay exceeds peak duration');

  const liveStall = api.ciTorqueLatchSim({loadProfile: 'stall', tripDelayS: 1.5, dout2Mode: 'live-warning', resetApplied: true});
  assert.equal(liveStall.everTripped, true);
  assert.equal(liveStall.dout2ClearedAtZeroCurrent, true, 'Live comparator DOUT2 re-closes once trip drops motor current to 0 A');

  const plcStall = api.ciTorqueLatchSim({loadProfile: 'stall', tripDelayS: 1.5, dout2Mode: 'plc-latched', resetApplied: true});
  assert.equal(plcStall.everTripped, true);
  assert.equal(plcStall.dout2LatchedUntilReset, true, 'Fault-code latched DOUT2 stays open at 0 A until Fault Reset');
});

test('Post-reset start-lock model enforces Switch-On Inhibit when P428 = 0 and contrasts P428 = 1 auto-restart', () => {
  const safeHeld = api.ciStartLockSim({autoStartP428: false, runBehaviour: 'held-auto'});
  assert.equal(safeHeld.heldInInhibit, true);
  assert.equal(safeHeld.unexpectedRestart, false);

  const safeCycled = api.ciStartLockSim({autoStartP428: false, runBehaviour: 'cycled-fresh'});
  assert.equal(safeCycled.restartedCleanly, true);
  assert.equal(safeCycled.unexpectedRestart, false);

  const hazardAuto = api.ciStartLockSim({autoStartP428: true, runBehaviour: 'held-auto'});
  assert.equal(hazardAuto.unexpectedRestart, true);
});

test('Chapter 50 registers all four concept views under Wiring & cables and cross-links from Wiring and Safety', () => {
  const lessonStart = html.indexOf('// BEGIN CONTROL INTERFACING LESSON', end);
  const lessonEnd = html.indexOf('// END CONTROL INTERFACING LESSON', lessonStart);
  assert.ok(lessonStart > end && lessonEnd > lessonStart);
  const block = html.slice(lessonStart, lessonEnd);
  assert.equal(api.ciViews.length, 4);
  assert.match(block, /maRegister\(50,\{/);
  assert.match(block, /slug:'control-interfacing'/);
  assert.match(block, /scTopics\.find\(t=>t\.primary===44\)/);
  assert.match(block, /maJourney\.find\(t=>t\.short==='Wiring'\)/);
  assert.match(block, /related\[44\]/);
  assert.match(block, /related\[41\]/);
});
