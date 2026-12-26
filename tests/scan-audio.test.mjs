import test from 'node:test';
import assert from 'node:assert/strict';
import { createScanAudio } from '../src/scan-audio.js';

function fakeAudioContext() {
  const started = [];
  const frequencies = [];
  return {
    started,
    frequencies,
    context: {
      state: 'suspended',
      currentTime: 10,
      destination: {},
      resume: () => Promise.resolve(),
      createOscillator: () => ({
        type: 'sine',
        frequency: { setValueAtTime: (freq, time) => frequencies.push({ freq, time }) },
        connect() {},
        start: time => started.push(time),
        stop() {}
      }),
      createGain: () => ({
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {}
      })
    }
  };
}

test('plays distinct audio patterns for success, warning, and error scans', () => {
  const fake = fakeAudioContext();
  const audio = createScanAudio({ createContext: () => fake.context });

  assert.equal(audio.play('success'), true);
  const successFreqs = fake.frequencies.map(item => item.freq);
  assert.deepEqual(successFreqs, [880, 1320]);

  fake.frequencies.length = 0;
  assert.equal(audio.play('warning'), true);
  assert.deepEqual(fake.frequencies.map(item => item.freq), [587]);

  fake.frequencies.length = 0;
  assert.equal(audio.play('error'), true);
  assert.deepEqual(fake.frequencies.map(item => item.freq), [240, 165]);
});

test('fails safely without AudioContext and respects mute state', () => {
  const silent = createScanAudio({ createContext: () => null });
  assert.equal(silent.play('success'), false);
  assert.equal(silent.play('unknown'), false);

  const fake = fakeAudioContext();
  const audio = createScanAudio({ createContext: () => fake.context });
  audio.setMuted(true);
  assert.equal(audio.play('error'), false);
  assert.equal(fake.frequencies.length, 0);
});
