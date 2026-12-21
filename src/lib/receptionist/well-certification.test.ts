import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OASIS_REFERRAL_EMAIL,
  OASIS_REFERRAL_PHONE,
  WELL_CERT_REFERRAL_SPOKEN,
  WELL_CERT_RULE,
  hasBookableRepair,
  isExplicitWellCertification,
  isWellCertificationRequest,
  shouldRefuseWellCertification,
  shouldRefuseWellCertificationBooking,
} from './well-certification.ts';

const MELO_DE_SMS = 'Inspection needed for escrow to provide a certification to the lender';

describe('well certification referral', () => {
  it('blocks certification wording, loan inspections, and standalone water testing', () => {
    for (const text of [
      MELO_DE_SMS,
      'well cert for the county',
      'need a well cert',
      'I need a certification for my well for the bank',
      'FHA well inspection',
      'VA loan well test',
      'water sample',
      'bacteria test',
      'I need a well certification',
      'escrow well certification',
      'lender well certification',
      'escrow certification',
      'lender certification',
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

  it('does not treat pressure, flow, pump, or tank checks as water-quality testing', () => {
    for (const text of [
      'can you test my water pressure',
      'test the water flow rate of my well',
      'test the water pump',
      'test my water tank',
      'test my pressure switch',
      'testing the water pressure on the tank',
    ]) {
      assert.equal(isWellCertificationRequest(text), false, text);
      assert.equal(shouldRefuseWellCertification(text), false, text);
    }
  });

  it('keeps pump repairs, no water, tank and pressure, and real-estate equipment repairs bookable', () => {
    for (const text of [
      'well pump not working',
      'water tank leaking',
      'test my pressure switch',
      'low water',
      'no water',
      'no water at all',
      'well pump cycling',
      'buying a house, pump not working',
      'real estate agent, the pump is broken',
      'water test results, no water',
      'water test results ... no water',
      'water test results show bacteria and we have no water',
      'low pressure',
      'the pressure tank is waterlogged',
      'pump is dead',
      'pump repair',
      'real estate pump repair at the house we are selling',
      'the house is in escrow and the pump failed, no water',
      'my water test results show iron and the pump is short cycling',
      "I'm certain the well pump is not working",
    ]) {
      assert.equal(isWellCertificationRequest(text), false, text);
      assert.equal(shouldRefuseWellCertification(text), false, text);
    }
    assert.equal(hasBookableRepair('no water'), true);
    assert.equal(hasBookableRepair('low water'), true);
    assert.equal(hasBookableRepair('well pump not working'), true);
    assert.equal(hasBookableRepair('water tank leaking'), true);
    assert.equal(hasBookableRepair('test my pressure switch'), true);
    assert.equal(hasBookableRepair('well pump cycling'), true);
    assert.equal(hasBookableRepair('buying a house, pump not working'), true);
    assert.equal(hasBookableRepair('real estate agent, the pump is broken'), true);
    assert.equal(isWellCertificationRequest('the pump at the house in escrow needs repair'), false);
    assert.equal(shouldRefuseWellCertification('the pump at the house in escrow needs repair'), false);
  });

  it('blocks an explicit certification even when the pump is also not working', () => {
    for (const text of [
      'well certification, the pump is not working',
      'escrow certification, the pump is not working',
      'lender certification, the pump is not working',
    ]) {
      assert.equal(isExplicitWellCertification(text), true, text);
      assert.equal(isWellCertificationRequest(text), true, text);
      assert.equal(hasBookableRepair(text), true, text);
      assert.equal(shouldRefuseWellCertification(text), true, text);
      assert.equal(shouldRefuseWellCertificationBooking({ notes: text }), true, text);
    }
  });

  it('still books a water test mention when the visit is a repair, and prior results with no water', () => {
    const mixed = 'can you test my water, the pump is not working';
    assert.equal(isWellCertificationRequest(mixed), true);
    assert.equal(isExplicitWellCertification(mixed), false);
    assert.equal(hasBookableRepair(mixed), true);
    assert.equal(shouldRefuseWellCertification(mixed), false);

    const results = 'water test results, no water';
    assert.equal(isWellCertificationRequest(results), false);
    assert.equal(shouldRefuseWellCertification(results), false);
    assert.equal(shouldRefuseWellCertificationBooking({ notes: 'buying a house, pump not working' }), false);
    assert.equal(shouldRefuseWellCertificationBooking({ notes: 'can you test my water pressure' }), false);
    assert.equal(shouldRefuseWellCertificationBooking({ notes: MELO_DE_SMS }), true);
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

  it('books a bank, lender, or escrow inspection when the caller also has a real repair', () => {
    for (const text of [
      'the bank wants an inspection of the property, and our pump is broken',
      'we are refinancing, the lender wants an inspection, pump not working',
      'the bank wants an inspection and the tank is leaking',
      'the lender wants an inspection and we have no water',
      'escrow wants an inspection, the tank is leaking',
    ]) {
      assert.equal(isExplicitWellCertification(text), false, text);
      assert.equal(isWellCertificationRequest(text), true, text);
      assert.equal(hasBookableRepair(text), true, text);
      assert.equal(shouldRefuseWellCertification(text), false, text);
      assert.equal(shouldRefuseWellCertificationBooking({ notes: text }), false, text);
    }
  });

  it('still blocks a standalone escrow or lender inspection, and an inspection that asks for a certification', () => {
    for (const text of [
      MELO_DE_SMS,
      'the bank wants an inspection',
      'the bank wants an inspection of the property',
      'the lender wants an inspection',
      'escrow inspection',
      'lender inspection',
    ]) {
      assert.equal(isWellCertificationRequest(text), true, text);
      assert.equal(shouldRefuseWellCertification(text), true, text);
      assert.equal(shouldRefuseWellCertificationBooking({ notes: text }), true, text);
    }
    assert.equal(isExplicitWellCertification(MELO_DE_SMS), true);
    assert.equal(isExplicitWellCertification('the bank wants an inspection of the property'), false);
    assert.equal(isExplicitWellCertification('escrow inspection'), false);

    for (const text of [
      'FHA well inspection, the pump is not working',
      'the lender wants a well inspection, pump not working',
      'well inspection for the sale, the pump is broken',
      'selling our house and need a well inspection, the pump is broken',
      'can you inspect the well? we are selling the house, the pump is broken',
      'please certify the well, the pump is not working',
      'we need a cert for the well, pump not working',
    ]) {
      assert.equal(isExplicitWellCertification(text), true, text);
      assert.equal(hasBookableRepair(text), true, text);
      assert.equal(shouldRefuseWellCertification(text), true, text);
    }
  });

  it('blocks selling and water-testing synonyms that are not a repair', () => {
    for (const text of [
      'selling our house and need a well inspection',
      'potability',
      'potability test',
      'nitrate test',
      'arsenic test',
      'coliform test',
      'water analysis',
      'lab test of our water',
      'water lab test',
      'need my water tested',
      'want my water tested',
      'water needs testing',
    ]) {
      assert.equal(isWellCertificationRequest(text), true, text);
      assert.equal(shouldRefuseWellCertification(text), true, text);
      assert.equal(shouldRefuseWellCertificationBooking({ notes: text }), true, text);
    }
    assert.equal(isExplicitWellCertification('selling our house and need a well inspection'), true);
    assert.equal(isExplicitWellCertification('potability test'), false);
    assert.equal(isExplicitWellCertification('nitrate test'), false);

    for (const text of [
      'can you inspect the well? we are selling the house',
      "we're closing on a house and need to have the well inspected",
      'inspect our well before the sale',
      'inspect my well for the lender',
      'inspect a well for escrow',
      'inspecting the well because we are selling',
      'need to get the well inspected for escrow',
      'the realtor asked us to inspect the well',
    ]) {
      assert.equal(isExplicitWellCertification(text), true, text);
      assert.equal(isWellCertificationRequest(text), true, text);
      assert.equal(shouldRefuseWellCertification(text), true, text);
      assert.equal(shouldRefuseWellCertificationBooking({ notes: text }), true, text);
    }

    for (const text of [
      'need someone to look at the well',
      'home inspection found the pressure tank leaking',
      'can you inspect the well pump? it\'s leaking',
      'can you inspect the well pump? it\'s not turning on',
      'buying a house, pump not working',
      'the house is in escrow and the pump failed, no water',
    ]) {
      assert.equal(isWellCertificationRequest(text), false, text);
      assert.equal(shouldRefuseWellCertification(text), false, text);
      assert.equal(shouldRefuseWellCertificationBooking({ notes: text }), false, text);
    }

    const escrowRepair = 'escrow inspection, the pump is leaking';
    assert.equal(isExplicitWellCertification(escrowRepair), false);
    assert.equal(isWellCertificationRequest(escrowRepair), true);
    assert.equal(hasBookableRepair(escrowRepair), true);
    assert.equal(shouldRefuseWellCertification(escrowRepair), false);
    assert.equal(shouldRefuseWellCertificationBooking({ notes: escrowRepair }), false);

    for (const text of [
      'test my water pressure',
      'need my water pressure tested',
      'water pressure needs testing',
      'test the water flow rate',
      'test the water flow rate of my well',
      'water test results ... no water',
      'nitrate test results, no water',
      'potability test results ... no water',
      'water analysis results, no water',
      'water lab test results ... no water',
    ]) {
      assert.equal(isWellCertificationRequest(text), false, text);
      assert.equal(shouldRefuseWellCertification(text), false, text);
    }

    const mixed = 'nitrate test, the pump is not working';
    assert.equal(isWellCertificationRequest(mixed), true);
    assert.equal(isExplicitWellCertification(mixed), false);
    assert.equal(shouldRefuseWellCertification(mixed), false);
  });

  it('gives Liam at Oasis with his phone and email', () => {
    assert.match(WELL_CERT_REFERRAL_SPOKEN, /Liam/);
    assert.match(WELL_CERT_REFERRAL_SPOKEN, /Oasis Utility Services/);
    assert.match(WELL_CERT_REFERRAL_SPOKEN, new RegExp(OASIS_REFERRAL_PHONE.replace(/[()]/g, '\\$&')));
    assert.match(WELL_CERT_REFERRAL_SPOKEN, new RegExp(OASIS_REFERRAL_EMAIL));
    assert.match(WELL_CERT_REFERRAL_SPOKEN, /OasisUtilityServices\.com/);
    assert.match(WELL_CERT_REFERRAL_SPOKEN, /Do not offer a time/);
    assert.match(WELL_CERT_RULE, /water sample/);
    assert.match(WELL_CERT_RULE, /bacteria test/);
    assert.match(WELL_CERT_RULE, /potability/);
    assert.match(WELL_CERT_RULE, /selling/);
    assert.match(WELL_CERT_RULE, /does not say certification, cert, or certify/);
    assert.match(WELL_CERT_RULE, /even when the pump is also not working/);
    assert.match(WELL_CERT_RULE, /do not call checkSchedule or book_job/i);
  });
});
