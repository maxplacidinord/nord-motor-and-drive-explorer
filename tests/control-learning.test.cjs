// Run with node --test tests/*.test.cjs. Models are tested independently of SVG rendering.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const html = readFileSync(join(__dirname, '../NORD-motor-and-drive-explorer.html'), 'utf8');
const start = html.indexOf('// BEGIN CONTROL LEARNING MODELS');
const end = html.indexOf('// END CONTROL LEARNING MODELS', start);
assert.ok(start > 0 && end > start, 'The independent control teaching models must be present');
const context = vm.createContext({settings: {}, maClamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v))});
vm.runInContext(html.slice(start, end) + '\nthis.api={clPidConfig,clPidSimulation,clLtcConfig,clLtcSimulation,clLtcStep,clLtcGate};', context);
const api = context.api;
const plain = value => JSON.parse(JSON.stringify(value));
const close = (actual, expected, tolerance = 1e-9) => assert.ok(Math.abs(actual - expected) <= tolerance,
  `${actual} must be within ${tolerance} of ${expected}`);
const pid = overrides => api.clPidSimulation(api.clPidConfig(overrides));
const ltc = overrides => api.clLtcSimulation(api.clLtcConfig(overrides));

test('PID simulation is deterministic and the actuator respects its physical limit', () => {
  const config = api.clPidConfig({kp: 8, ki: 4, kd: 1, load: .6, limit: .6, scenario: 'saturation'});
  const rows = api.clPidSimulation(config);
  assert.deepEqual(plain(rows), plain(api.clPidSimulation(config)));
  assert.ok(rows.some(row => row.saturated), 'The scenario must actually exercise the actuator limit');
  assert.ok(rows.some(row => Math.abs(row.raw) > config.limit), 'Requested effort differs from available effort');
  for (const row of rows) {
    for (const key of ['t', 'r', 'y', 'p', 'i', 'd', 'raw', 'u', 'load']) assert.ok(Number.isFinite(row[key]), key);
    assert.ok(Math.abs(row.u) <= config.limit + 1e-9);
    close(row.raw, row.p + row.i + row.d, 1e-8);
  }
});

test('Derivative-on-measurement avoids a setpoint derivative kick', () => {
  const rows = pid({scenario: 'step', kp: 2, ki: 1.5, kd: .5, load: 0});
  const index = rows.findIndex((row, i) => i > 0 && row.r !== rows[i - 1].r);
  assert.ok(index > 0, 'The setpoint must change during the demonstration');
  close(rows[index].d, 0, 1e-8);
  assert.ok(rows.slice(index + 1).some(row => Math.abs(row.d) > .001), 'Derivative still responds to motor motion');
});

test('Integral action removes the persistent load error left by proportional control', () => {
  const proportional = pid({scenario: 'load', kp: 2, ki: 0, kd: 0, load: .25});
  const integral = pid({scenario: 'load', kp: 2, ki: 1.5, kd: .12, load: .25});
  const pEnd = proportional.at(-1), piEnd = integral.at(-1);
  assert.ok(Math.abs(pEnd.r - pEnd.y) > .05, 'P-only has a steady offset under load');
  assert.ok(Math.abs(piEnd.r - piEnd.y) < .04, 'PI should recover to the requested speed');
  assert.ok(integral.some(row => row.t >= 5 && row.load > 0), 'The load disturbance must be present');
});

test('Anti-windup improves recovery after an unreachable setpoint is reduced', () => {
  const setup = {scenario: 'saturation', kp: 2, ki: 1.5, kd: .12, limit: .7};
  const protectedRows = pid({...setup, antiWindup: true});
  const unprotectedRows = pid({...setup, antiWindup: false});
  const peakIntegral = rows => Math.max(...rows.filter(row => row.t < 6).map(row => Math.abs(row.i)));
  assert.ok(peakIntegral(protectedRows) < peakIntegral(unprotectedRows), 'Protection prevents accumulated excess demand');
  const recoveryError = rows => rows.filter(row => row.t >= 6 && row.t <= 9)
    .reduce((sum, row) => sum + Math.abs(row.r - row.y), 0);
  assert.ok(recoveryError(protectedRows) < recoveryError(unprotectedRows), 'Protection reduces error after the setpoint falls');
});

test('LTC zero gate decays at the base time constant with the fused solver', () => {
  for (const tau of [.01, 1, 100]) {
    close(api.clLtcStep(.6, 0, 1, tau, tau), .3);
    close(api.clLtcStep(.6, 0, 1, tau, 0), .6);
  }
});

test('LTC constant-gate fixed point is correct and converges towards the analytical response', () => {
  const A = 2, tau = .8, gate = 3, initial = .3, dt = .17;
  const rate = 1 / tau + gate;
  const equilibrium = gate * A / rate;
  const analytical = equilibrium + (initial - equilibrium) * Math.exp(-rate * dt);
  const coarse = api.clLtcStep(initial, gate, A, tau, dt);
  const fine = api.clLtcStep(api.clLtcStep(initial, gate, A, tau, dt / 2), gate, A, tau, dt / 2);
  assert.ok(Math.abs(fine - analytical) < Math.abs(coarse - analytical), 'A smaller step improves the solver approximation');
  close(api.clLtcStep(equilibrium, gate, A, tau, 10), equilibrium);
  let x = initial;
  for (let t = 0; t < 1000; t++) x = api.clLtcStep(x, gate, A, tau, dt / 1000);
  close(x, analytical, 2e-4);
});

test('LTC fused update preserves the state interval for positive and negative A', () => {
  for (const A of [-3, -.1, 0, .1, 3]) for (const tau of [.001, 1, 100])
    for (const gate of [0, 1e-8, .1, 20, 1e6]) for (const dt of [0, .001, 1, 100]) {
      const lo = Math.min(0, A), hi = Math.max(0, A);
      for (const x of [lo, (lo + hi) / 2, hi]) {
        const next = api.clLtcStep(x, gate, A, tau, dt);
        assert.ok(Number.isFinite(next));
        assert.ok(next >= lo - 1e-10 && next <= hi + 1e-10,
          `State ${next} escaped [${lo},${hi}] for gate=${gate}, tau=${tau}, dt=${dt}`);
      }
    }
});

test('LTC demonstrations retain bounded gates, targets and variable positive time constants', () => {
  for (const mode of ['step', 'pulse', 'recurrent']) {
    const config = api.clLtcConfig({A: 1, tau: 1, gain: 3, input: .8, recurrent: 2, mode});
    const rows = api.clLtcSimulation(config);
    assert.deepEqual(plain(rows), plain(api.clLtcSimulation(config)));
    for (const row of rows) {
      for (const key of ['t', 'x', 'gate', 'tauEff', 'target', 'input']) assert.ok(Number.isFinite(row[key]), key);
      assert.ok(row.gate >= 0 && row.gate <= config.gain + 1e-9);
      assert.ok(row.x >= -1e-9 && row.x <= config.A + 1e-9);
      assert.ok(row.target >= -1e-9 && row.target <= config.A + 1e-9);
      close(row.tauEff, 1 / (1 / config.tau + row.gate));
      assert.ok(row.tauEff >= config.tau / (1 + config.tau * config.gain) - 1e-9);
      assert.ok(row.tauEff <= config.tau + 1e-9);
    }
    assert.ok(Math.max(...rows.map(row => row.tauEff)) - Math.min(...rows.map(row => row.tauEff)) > .001,
      'The lesson must demonstrate a genuinely changing time constant');
  }
});

test('Both lessons register in the current Control topic and rebuilt chapter directory', () => {
  const register = html.match(/^function maRegister\(index,definition\)\{.+\}$/m)?.[0];
  assert.ok(register, 'Use the atlas actual registration function');
  const lessonEnd = html.indexOf('// END CONTROL LEARNING LESSONS', end);
  assert.ok(lessonEnd > end);
  // These are the names after maJourney has rebuilt the legacy directory, not its original labels.
  const control = {name: 'Control', primary: 14, core: [[14, 'Control loop']], pages: [14, 11, 34, 35, 18, 23]};
  const journey = {title: 'Motor control and feedback', short: 'Control', views: [[14, 'Control system and feedback'], [11, 'Clarke and Park'], [34, 'Current sensing and regulation'], [35, 'Low-speed operation']]};
  const registry = vm.createContext({
    maPages: {}, scenes: [], slugs: [], stageFor: {}, parentLesson: {}, summaries: {},
    details: {14: []}, sources: {}, related: {14: [34, 11, 40, 41]}, funnels: {}, settings: {},
    scTopics: [control], scByPage: new Map(), scCore: new Set([14]), scEssential: {}, scCaptions: {},
    lessonOrder: [0, 14, 11, 34, 35, 46],
    maTopicGroups: [['Motor control and feedback', [14, 11, 34, 35]]],
    maJourney: [journey], maJourneyByPage: new Map(),
    card: (title, body) => `<article><h3>${title}</h3>${body}</article>`,
    metrics() {}, draw() {},
    document: {createElement: () => ({}), head: {append() {}}}
  });
  vm.runInContext(register + '\n' + html.slice(start, lessonEnd), registry);
  for (const [id, slug] of [[47, 'pid-controllers'], [48, 'ltc-neural-networks']]) {
    assert.equal(registry.slugs[id], slug);
    assert.ok(registry.scenes[id]?.title);
    assert.equal(registry.maPages[id].animate, true);
    assert.equal(registry.maPages[id].loop, false, 'Playback must stop at 12 seconds');
    assert.equal(registry.scByPage.get(id).topic, control);
    assert.ok(control.core.some(([n]) => n === id), 'Available as a visible Control tab');
    assert.ok(control.pages.includes(id));
    assert.ok(registry.scCore.has(id));
    assert.equal(registry.lessonOrder.filter(n => n === id).length, 1);
    assert.ok(registry.maTopicGroups[0][1].includes(id));
    assert.ok(journey.views.some(([n]) => n === id));
    assert.equal(registry.maJourneyByPage.get(id).topic, journey);
    assert.equal(registry.maJourneyByPage.get(id).view, journey.views.findIndex(([n]) => n === id));
    assert.ok(registry.related[14].includes(id), 'Control overview links to the new lesson');
  }
});
