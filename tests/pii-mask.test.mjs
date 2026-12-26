import test from 'node:test';
import assert from 'node:assert/strict';
import { maskAddress, maskPhone } from '../src/pii-mask.js';

test('masks middle 4 digits of domestic and international phone numbers', () => {
  assert.equal(maskPhone('0912345678'), '091****678');
  assert.equal(maskPhone('+84 912 345 678'), '+84 9** **5 678');
  assert.equal(maskPhone('Call Lan 0987654321 at gate'), 'Call Lan 098****321 at gate');
  assert.equal(maskPhone('No phone here'), 'No phone here');
  assert.equal(maskPhone(''), '');
});

test('masks street details and embedded phones while keeping city/district context', () => {
  assert.equal(
    maskAddress('123 Nguyen Trai, District 1, HCMC · 0912345678'),
    '123****, District 1, HCMC · 091****678'
  );
  assert.equal(
    maskAddress('45 Le Loi, Ward 2, District 1, HCMC'),
    '45****, W****, District 1, HCMC'
  );
  assert.equal(
    maskAddress('88 Tran Hung Dao, Hanoi'),
    '88 ****, Hanoi'
  );
  assert.equal(
    maskAddress('42B Tran Hung Dao'),
    '42B **** Dao'
  );
});
