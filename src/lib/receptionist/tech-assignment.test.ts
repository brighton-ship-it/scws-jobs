import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLOCKED_SERVICE_EMAILS,
  BLOCKED_USER_IDS,
  PRIMARY_SERVICE_TECH_ORDER,
  SERVICE_TECH_ROSTER,
  TECH_BRIAN_EADS,
  TECH_COWIN,
  TECH_DAVID_TUCKER,
  TECH_JEREMIAH_BILIUNAS,
  TECH_MARSHALL_CAR,
  allowedTechSpokenName,
  allowedTechsForLocation,
  assignShopTech,
  assignShopTerritory,
  formatTechNames,
  isAllowlistedTechId,
  isBlockedAssignee,
  fallbackTechs,
  primaryServiceTechs,
  resolveFallbackTechs,
  resolveTechUserId,
  resolveTechsForLocation,
  resolveWeekendExtraTechs,
  userMatchesTech,
  WEEKEND_EXTRA_TECH_ROSTER,
  weekendExtraTechs,
} from './tech-assignment.ts';

const PRIMARY_NAMES = [
  TECH_DAVID_TUCKER,
  TECH_MARSHALL_CAR,
  TECH_COWIN,
  TECH_JEREMIAH_BILIUNAS,
  TECH_BRIAN_EADS,
];

const TRAVIS = {
  id: 'user-travis',
  name: { full: 'Travis C Sego' },
  email: { raw: 'travis@scwellservice.com' },
};
const BRIGHTON = {
  id: 'user-brighton',
  name: { full: 'Brighton Scala' },
  email: { raw: 'brighton@scwellservice.com' },
};
const HAZE = {
  id: 'user-haze',
  name: { full: 'Haze Tarbell' },
  email: { raw: 'hazemtarbell@gmail.com' },
};
const CHRIS = {
  id: 'user-chris',
  name: { full: 'Chris Glass' },
  email: { raw: 'christopher@scwellservice.com' },
};
const SCHROEDER = {
  id: 'user-schroeder',
  name: { full: 'Brian Schroeder' },
  email: { raw: 'bschroeder@scwellservice.com' },
};
const BRIAN = {
  id: 'user-brian',
  name: { full: 'Brian Eads' },
  email: { raw: 'brian@scwellservice.com' },
};
const COWIN = {
  id: 'user-cowin',
  name: { full: 'Cowin' },
  email: { raw: 'cowin@scwellservice.com' },
};
const DAVID = {
  id: 'Z2lkOi8vSm9iYmVyL1VzZXIvNDQ1ODAxNQ==',
  name: { full: 'David Tucker' },
  email: { raw: 'david@scwellservice.com' },
};
const MARSHALL = {
  id: 'Z2lkOi8vSm9iYmVyL1VzZXIvMjkxMTA4Mg==',
  name: { full: 'Marshall Car' },
  email: { raw: 'marshall@scwellservice.com' },
};
const JEREMIAH = {
  id: 'Z2lkOi8vSm9iYmVyL1VzZXIvNDQzODgyOQ==',
  name: { full: 'Jeremiah Biliunas' },
  email: { raw: 'jeremiah@scwellservice.com' },
};
const DOUG = {
  id: 'user-doug',
  name: { full: 'Doug Pollack' },
  email: { raw: '' },
};

const PRIMARY_ROSTER = [DAVID, MARSHALL, COWIN, JEREMIAH, BRIAN];

describe('assignShopTerritory / allowed techs', () => {
  it('classifies Anza / high-desert without changing the primary pool', () => {
    assert.equal(assignShopTerritory({ city: 'Anza' }), 'anza');
    for (const loc of [{ city: 'Anza' }, { city: 'Aguanga' }, { address: '12 Well Rd', zip: '92539' }, { city: 'Hemet' }]) {
      assert.equal(assignShopTerritory(loc), 'anza');
      assert.deepEqual(allowedTechsForLocation(loc).map((tech) => tech.name), PRIMARY_NAMES);
    }
    assert.equal(assignShopTech({ city: 'Anza' }).name, TECH_DAVID_TUCKER);
    assert.equal(allowedTechSpokenName({ city: 'Anza' }), formatTechNames(PRIMARY_NAMES));
    assert.equal('doug' in SERVICE_TECH_ROSTER, false);
  });

  it('classifies west/central San Diego and still offers the primary pool', () => {
    assert.equal(assignShopTerritory({ city: 'Ramona' }), 'ramona');
    assert.deepEqual(
      allowedTechsForLocation({ city: 'Ramona' }).map((tech) => tech.name),
      PRIMARY_NAMES
    );
    assert.equal(assignShopTech({ city: 'Ramona' }).name, TECH_DAVID_TUCKER);
    assert.equal(assignShopTech({ city: 'Ramona' }).email, SERVICE_TECH_ROSTER.david.email);
    assert.equal(assignShopTech({ city: 'Escondido' }).name, TECH_DAVID_TUCKER);
    assert.equal(assignShopTech({ city: 'Poway' }).name, TECH_DAVID_TUCKER);
    assert.equal(assignShopTech({ city: 'Valley Center' }).name, TECH_DAVID_TUCKER);
    assert.equal(assignShopTech({ zip: '92065' }).name, TECH_DAVID_TUCKER);
    assert.equal(allowedTechSpokenName({ city: 'Ramona' }), formatTechNames(PRIMARY_NAMES));
  });
});

describe('service tech identity — roster emails / Jobber ids, not guesses', () => {
  const roster = [TRAVIS, BRIGHTON, HAZE, CHRIS, SCHROEDER, ...PRIMARY_ROSTER, DOUG];

  it('resolves the primary pool from repo emails and known Jobber ids; Doug is blocked', () => {
    assert.deepEqual(resolveTechUserId(SERVICE_TECH_ROSTER.david, roster, {}), { id: DAVID.id, name: 'David Tucker' });
    assert.deepEqual(resolveTechUserId(SERVICE_TECH_ROSTER.marshall, roster, {}), { id: MARSHALL.id, name: 'Marshall Car' });
    assert.deepEqual(resolveTechUserId(SERVICE_TECH_ROSTER.cowin, roster, {}), { id: 'user-cowin', name: 'Cowin' });
    assert.deepEqual(resolveTechUserId(SERVICE_TECH_ROSTER.jeremiah, roster, {}), { id: JEREMIAH.id, name: 'Jeremiah Biliunas' });
    assert.deepEqual(resolveTechUserId(SERVICE_TECH_ROSTER.brian, roster, {}), { id: 'user-brian', name: 'Brian Eads' });
    assert.equal(isBlockedAssignee(DOUG), true);
    assert.equal(isBlockedAssignee({ id: 'x', name: { full: 'Douglas Pollack' } }), true);
    assert.equal(isBlockedAssignee({ id: 'Z2lkOi8vSm9iYmVyL1VzZXIvMjg5NzE4Mg==', name: { full: 'Renamed User' } }), true);
    assert.ok(BLOCKED_USER_IDS.has('Z2lkOi8vSm9iYmVyL1VzZXIvMjg5NzE4Mg=='));
    assert.equal(BLOCKED_SERVICE_EMAILS.has('marshall@scwellservice.com'), false);
    assert.equal(isBlockedAssignee(MARSHALL), false);
    assert.equal(isBlockedAssignee(DAVID), false);
  });

  it('resolves every territory to the primary pool, never Doug or Travis', () => {
    const ids = [DAVID.id, MARSHALL.id, 'user-cowin', JEREMIAH.id, 'user-brian'];
    assert.deepEqual(resolveTechsForLocation({ city: 'Anza' }, roster, {}).map((tech) => tech.id), ids);
    assert.deepEqual(resolveTechsForLocation({ city: 'Ramona' }, roster, {}).map((tech) => tech.id), ids);
    assert.deepEqual(resolveTechsForLocation({ city: 'Desert Hot Springs' }, roster, {}).map((tech) => tech.id), ids);
    assert.deepEqual(resolveTechsForLocation({ city: 'Anza' }, [DOUG, TRAVIS], {}), []);
  });

  it('never matches Travis, Brighton, or Brian Schroeder to any service tech', () => {
    for (const tech of primaryServiceTechs()) {
      for (const blocked of [TRAVIS, BRIGHTON, SCHROEDER]) {
        assert.equal(userMatchesTech(blocked, tech), false);
        assert.equal(isBlockedAssignee(blocked), true);
      }
    }
    assert.equal(resolveTechUserId(SERVICE_TECH_ROSTER.brian, [TRAVIS, SCHROEDER], {}), null);
    assert.equal(resolveTechUserId(SERVICE_TECH_ROSTER.cowin, [TRAVIS, HAZE, CHRIS], {}), null);
    assert.equal(userMatchesTech(HAZE, SERVICE_TECH_ROSTER.cowin), false);
  });

  it('rejects an env id that points at Travis instead of the roster tech', () => {
    assert.equal(resolveTechUserId(SERVICE_TECH_ROSTER.cowin, roster, { JOBBER_TECH_COWIN_ID: TRAVIS.id }), null);
    assert.equal(resolveTechUserId(SERVICE_TECH_ROSTER.cowin, roster, { JOBBER_TECH_COWIN_ID: COWIN.id })?.id, 'user-cowin');
    assert.equal(
      resolveTechUserId(SERVICE_TECH_ROSTER.david, roster, { JOBBER_TECH_DAVID_TUCKER_ID: TRAVIS.id }),
      null
    );
    assert.equal(
      resolveTechUserId(SERVICE_TECH_ROSTER.david, roster, { JOBBER_TECH_DAVID_TUCKER_ID: DAVID.id })?.id,
      DAVID.id
    );
  });

  it('does not treat first-name Brian as Brian Eads, and matches David by Jobber id when email is missing', () => {
    const brian = SERVICE_TECH_ROSTER.brian;
    assert.equal(
      userMatchesTech({ id: 'x', name: { full: 'Brian' }, email: { raw: '' } }, brian),
      false
    );
    assert.ok(BLOCKED_SERVICE_EMAILS.has('travis@scwellservice.com'));
    assert.equal(
      userMatchesTech({ id: DAVID.id, name: { full: 'Someone Else' }, email: { raw: '' } }, SERVICE_TECH_ROSTER.david),
      true
    );
    assert.equal(
      userMatchesTech({ id: 'x', name: { full: 'David' }, email: { raw: '' } }, SERVICE_TECH_ROSTER.david),
      false
    );
  });

  it('isAllowlistedTechId accepts a single id or the allowlisted set', () => {
    assert.equal(isAllowlistedTechId('user-travis', 'user-brian'), false);
    assert.equal(isAllowlistedTechId('user-brian', 'user-brian'), true);
    assert.equal(isAllowlistedTechId('user-cowin', ['user-doug', 'user-cowin']), true);
    assert.equal(isAllowlistedTechId('user-travis', ['user-doug', 'user-cowin']), false);
    assert.equal(isAllowlistedTechId(null, ['user-brian']), false);
    assert.equal(formatTechNames(['Cowin', 'Brian Eads']), 'Cowin or Brian Eads');
    assert.equal(
      formatTechNames(PRIMARY_NAMES),
      'David Tucker, Marshall Car, Cowin, Jeremiah Biliunas, or Brian Eads'
    );
  });
});

describe('Anza-side desert towns (Borrego Springs)', () => {
  it('still classifies desert towns and offers the same primary pool', () => {
    for (const city of ['Borrego Springs', 'Ocotillo Wells', 'Shelter Valley']) {
      assert.equal(assignShopTerritory({ city }), 'desert');
      assert.deepEqual(allowedTechsForLocation({ city }).map((t) => t.name), PRIMARY_NAMES);
    }
    assert.equal(assignShopTerritory({ zip: '92004' }), 'desert');
  });

  it('leaves Ramona and Anza territory classification unchanged', () => {
    assert.equal(assignShopTerritory({ city: 'Ramona' }), 'ramona');
    assert.equal(assignShopTerritory({ city: 'Anza' }), 'anza');
    assert.deepEqual(allowedTechsForLocation({ city: 'Ramona' }).map((t) => t.name), PRIMARY_NAMES);
    assert.deepEqual(allowedTechsForLocation({ city: 'Anza' }).map((t) => t.name), PRIMARY_NAMES);
  });

  it('resolves the primary pool for the desert, never Doug or Travis', () => {
    const ids = resolveTechsForLocation({ city: 'Borrego Springs' }, [TRAVIS, ...PRIMARY_ROSTER, DOUG]).map((t) => t.id);
    assert.deepEqual(ids, [DAVID.id, MARSHALL.id, 'user-cowin', JEREMIAH.id, 'user-brian']);
  });
});

describe('fallback service techs', () => {
  const COLTON = { id: 'user-colton', name: { full: 'Colton Hagler ' }, email: { raw: 'colton@scwellservice.com' } };
  const SERGIO = { id: 'user-sergio', name: { full: 'Sergio Valdovinos Mendez' }, email: { raw: 'sergio@scwellservice.com' } };

  it('lists Chris, Haze, Colton, Sergio and resolves them by exact email', () => {
    assert.deepEqual(fallbackTechs().map((t) => t.name), [
      'Chris Glass',
      'Haze Tarbell',
      'Colton Hagler',
      'Sergio Valdovinos Mendez',
    ]);
    const ids = resolveFallbackTechs([TRAVIS, BRIGHTON, SCHROEDER, CHRIS, HAZE, COLTON, SERGIO], {}).map((t) => t.id);
    assert.deepEqual(ids, ['user-chris', 'user-haze', 'user-colton', 'user-sergio']);
  });

  it('never resolves Travis, Brighton or Brian Schroeder as fallback', () => {
    assert.deepEqual(resolveFallbackTechs([TRAVIS, BRIGHTON, SCHROEDER], {}), []);
  });

  it('does not match first names alone and keeps fallbacks out of the primary pool', () => {
    assert.deepEqual(resolveFallbackTechs([{ id: 'x', name: { full: 'Chris' } }, { id: 'y', name: { full: 'Haze' } }], {}), []);
    for (const city of ['Ramona', 'Anza', 'Borrego Springs', 'Desert Hot Springs']) {
      const ids = resolveTechsForLocation({ city }, [CHRIS, HAZE, COLTON, SERGIO], {});
      assert.deepEqual(ids, []);
    }
    assert.deepEqual(primaryServiceTechs().map((tech) => tech.name), PRIMARY_NAMES);
    assert.deepEqual(PRIMARY_SERVICE_TECH_ORDER.map((tech) => tech.name), PRIMARY_NAMES);
  });
});

describe('Jeremiah Biliunas — primary pool, not a fallback', () => {
  const roster = [TRAVIS, BRIGHTON, HAZE, CHRIS, SCHROEDER, ...PRIMARY_ROSTER, DOUG];

  it('resolves him by email, exact name, and Jobber id pin', () => {
    assert.equal(SERVICE_TECH_ROSTER.jeremiah.email, 'jeremiah@scwellservice.com');
    assert.equal(SERVICE_TECH_ROSTER.jeremiah.envIdKey, 'JOBBER_TECH_JEREMIAH_BILIUNAS_ID');
    assert.equal(WEEKEND_EXTRA_TECH_ROSTER.jeremiah.email, 'jeremiah@scwellservice.com');
    assert.deepEqual(weekendExtraTechs(), []);
    assert.deepEqual(resolveWeekendExtraTechs(roster, {}), []);
    assert.equal(
      resolveTechUserId(SERVICE_TECH_ROSTER.jeremiah, roster, {
        JOBBER_TECH_JEREMIAH_BILIUNAS_ID: JEREMIAH.id,
      })?.id,
      JEREMIAH.id
    );
    assert.equal(
      resolveTechUserId(SERVICE_TECH_ROSTER.jeremiah, roster, { JOBBER_TECH_JEREMIAH_BILIUNAS_ID: TRAVIS.id }),
      null
    );
  });

  it('does not treat a first name or a blocked user as Jeremiah', () => {
    const tech = SERVICE_TECH_ROSTER.jeremiah;
    assert.equal(userMatchesTech({ id: 'x', name: { full: 'Jeremiah' }, email: { raw: '' } }, tech), false);
    assert.equal(userMatchesTech(DOUG, tech), false);
    assert.equal(userMatchesTech(TRAVIS, tech), false);
  });

  it('is in the primary pool for every territory and stays off the fallback roster', () => {
    for (const city of ['Ramona', 'Anza', 'Borrego Springs', 'Murrieta', 'Hemet', 'Desert Hot Springs']) {
      const names = allowedTechsForLocation({ city }).map((tech) => tech.name);
      assert.equal(names.includes('Jeremiah Biliunas'), true, city);
      assert.equal(resolveTechsForLocation({ city }, roster, {}).some((tech) => tech.id === JEREMIAH.id), true, city);
    }
    assert.equal(fallbackTechs().some((tech) => tech.key === 'jeremiah'), false);
    assert.equal(allowedTechSpokenName({ city: 'Ramona' }), formatTechNames(PRIMARY_NAMES));
    assert.equal(allowedTechSpokenName({ city: 'Anza' }), formatTechNames(PRIMARY_NAMES));
  });
});

describe('David Tucker eligibility', () => {
  it('is first in the primary pool for AI and online slot lookup locations', () => {
    assert.equal(SERVICE_TECH_ROSTER.david.email, 'david@scwellservice.com');
    assert.equal(SERVICE_TECH_ROSTER.david.jobberId, 'Z2lkOi8vSm9iYmVyL1VzZXIvNDQ1ODAxNQ==');
    for (const city of ['Ramona', 'Anza', 'Desert Hot Springs', 'Borrego Springs', 'Murrieta']) {
      assert.equal(allowedTechsForLocation({ city })[0].name, TECH_DAVID_TUCKER, city);
      assert.equal(resolveTechsForLocation({ city }, PRIMARY_ROSTER, {})[0]?.id, DAVID.id, city);
    }
  });
});

it('Doug Pollack (let go Oct 2026) is never an allowed tech in any territory', () => {
  for (const city of ['Anza', 'Aguanga', 'Borrego Springs', 'Ramona', 'Hemet', 'Fowler', 'Desert Hot Springs']) {
    const names = allowedTechsForLocation({ city }).map((tech) => tech.name);
    assert.ok(!names.some((name) => /pollack|doug/i.test(name)), `${city}: ${names.join(', ')}`);
  }
  assert.deepEqual(allowedTechsForLocation({ city: 'Anza' }).map((t) => t.name), PRIMARY_NAMES);
});
