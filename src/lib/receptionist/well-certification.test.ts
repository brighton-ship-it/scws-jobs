import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OASIS_REFERRAL_EMAIL,
  OASIS_REFERRAL_PHONE,
  WELL_CERT_REFERRAL_SPOKEN,
  hasBookableRepair,
  isWellCertificationRequest,
  shouldRefuseWellCertification,
  shouldRefuseWellCertificationBooking,
} from './well-certification.ts';

describe('well certification referral', () => {
  it('recognizes certifications, escrow and lender inspections, and water testing', () => {
    for (const text of [
      'I need a well certification',
      'escrow well certification',
      'lender well certification',
      'real estate well inspection for escrow',
      'the lender wants a well inspection',
      'standalone water quality testing',
      'can you test my water',
      'we need water testing before closing',
    ]) {
      assert.equal(isWellCertificationRequest(text), true, text);
      assert.equal(shouldRefuseWellCertification(text), true, text);
    }
  });

  it('keeps pump repairs, no water, tank and pressure, and real-estate equipment repairs bookable', () => {
    for (const text of [
      'no water at all',
      'low pressure',
      'the pressure tank is waterlogged',
      'pump is dead',
      'pump repair',
      'real estate pump repair at the house we are selling',
      'the house is in escrow and the pump failed, no water',
      'my water test results show iron and the pump is short cycling',
    ]) {
      assert.equal(shouldRefuseWellCertification(text), false, text);
    }
    assert.equal(hasBookableRepair('no water'), true);
    assert.equal(isWellCertificationRequest('no water'), false);
    assert.equal(isWellCertificationRequest('the pump at the house in escrow needs repair'), false);
  });

  it('refuses a certification title even when the notes also mention no water', () => {
    assert.equal(
      shouldRefuseWellCertificationBooking({
        title: 'Well Certification',
        notes: 'no water',
      }),
      true,
    );
    assert.equal(shouldRefuseWellCertificationBooking({ notes: 'no water at the well' }), false);
  });

  it('gives Liam at Oasis with his phone and email', () => {
    assert.match(WELL_CERT_REFERRAL_SPOKEN, /Liam/);
    assert.match(WELL_CERT_REFERRAL_SPOKEN, /Oasis Utility Services/);
    assert.match(WELL_CERT_REFERRAL_SPOKEN, new RegExp(OASIS_REFERRAL_PHONE.replace(/[()]/g, '\\$&')));
    assert.match(WELL_CERT_REFERRAL_SPOKEN, new RegExp(OASIS_REFERRAL_EMAIL));
    assert.match(WELL_CERT_REFERRAL_SPOKEN, /OasisUtilityServices\.com/);
    assert.match(WELL_CERT_REFERRAL_SPOKEN, /Do not offer a time/);
  });
});
