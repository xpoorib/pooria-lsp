import { strict as assert } from 'assert';
import { apiNumber, apiString, isRecord, utf8Column, utf16Column } from '../server/apiBridge';

describe('POORIA API bridge conversions', () => {
  it('maps UTF-16 editor columns to UTF-8 API byte offsets', () => {
    assert.equal(utf8Column('aé🙂z', 0), 0);
    assert.equal(utf8Column('aé🙂z', 2), 3);
    assert.equal(utf8Column('aé🙂z', 4), 7);
  });
  it('maps byte offsets back without splitting a Unicode character', () => {
    assert.equal(utf16Column('aé🙂z', 3), 2);
    assert.equal(utf16Column('aé🙂z', 4), 2);
    assert.equal(utf16Column('aé🙂z', 7), 4);
  });
  it('validates API envelope data safely', () => {
    assert.equal(isRecord({ ok: true }), true);
    assert.equal(isRecord(null), false);
    assert.equal(apiString(42, 'fallback'), 'fallback');
    assert.equal(apiNumber('3', 9), 9);
  });
});
