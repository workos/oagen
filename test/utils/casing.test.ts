import { describe, expect, it } from 'vitest';
import { createCasing, toCamelCase, toPascalCase } from '../../src/index.js';

describe('createCasing', () => {
  it.each([
    ['capitals', 'SSOProfile', 'readIoStream'],
    ['title', 'SsoProfile', 'readIoStream'],
    ['two-letter', 'SsoProfile', 'readIOStream'],
  ] as const)('uses the %s acronym style', (acronymStyle, pascal, camel) => {
    const casing = createCasing({ acronymStyle });
    expect(casing.toPascalCase('sso_profile')).toBe(pascal);
    expect(casing.toCamelCase('read_io_stream')).toBe(camel);
    expect(casing.toPascalCase('IOStream')).toBe(acronymStyle === 'two-letter' ? 'IOStream' : 'IoStream');
    expect(casing.toCamelCase('IOStream')).toBe('ioStream');
    expect(casing.toPascalCase('oauth2_m2m_token')).toBe('OAuth2M2MToken');
    expect(casing.toPascalCase('constructor')).toBe('Constructor');
    expect(casing.toPascalCase('')).toBe('');
    expect(casing.toCamelCase('')).toBe('');
  });

  it('recognizes technical two-letter initialisms without changing ordinary words', () => {
    const casing = createCasing({ acronymStyle: 'two-letter' });
    for (const acronym of ['IO', 'UI', 'IP', 'OS']) {
      for (const input of [acronym, acronym.toLowerCase(), acronym[0] + acronym[1].toLowerCase()]) {
        expect(casing.toPascalCase(`${input}_value`)).toBe(`${acronym}Value`);
        expect(casing.toCamelCase(`get_${input}_value`)).toBe(`get${acronym}Value`);
      }
    }
    expect(casing.toCamelCase('get_by_id')).toBe('getById');
    expect(casing.toCamelCase('go_to_ui')).toBe('goToUI');
    expect(casing.toCamelCase('is_ok')).toBe('isOk');
    expect(casing.toPascalCase('ioctl')).toBe('Ioctl');
    expect(casing.toPascalCase('ios_version')).toBe('IosVersion');
  });

  it('applies additional acronyms according to the selected style', () => {
    const acronyms = new Set(['MFA', 'DB']);
    expect(createCasing({ acronyms }).toPascalCase('mfa_db')).toBe('MFADB');
    expect(createCasing({ acronyms, acronymStyle: 'title' }).toPascalCase('mfa_db')).toBe('MfaDb');
    expect(createCasing({ acronyms, acronymStyle: 'two-letter' }).toPascalCase('mfa_db')).toBe('MfaDB');
    expect([...acronyms]).toEqual(['MFA', 'DB']);
  });

  it.each(['capitals', 'title', 'two-letter'] as const)('keeps custom spellings in %s style', (acronymStyle) => {
    const casing = createCasing({ acronymStyle, spellings: ['AcmeOS', 'AcmeOSCloud', 'AcmeOSFOOBar'] });
    for (const input of ['acmeos_client', 'AcmeOSClient', 'AcmeosClient', 'ACMEOSClient']) {
      expect(casing.toPascalCase(input)).toBe('AcmeOSClient');
      expect(casing.toCamelCase(input)).toBe('acmeosClient');
    }
    expect(casing.toCamelCase('create_acmeos_client')).toBe('createAcmeOSClient');
    expect(casing.toPascalCase('AcmeOSCloudClient')).toBe('AcmeOSCloudClient');
    expect(casing.toPascalCase('AcmeOSFOOBarClient')).toBe('AcmeOSFOOBarClient');
    expect(casing.toPascalCase('AcmeOslo')).toBe('AcmeOslo');
    expect(casing.toPascalCase('Acmeosaurus')).toBe('Acmeosaurus');
    expect(casing.toPascalCase('acmeos_2_client')).toBe('AcmeOS2Client');
    const pascal = casing.toPascalCase('acmeos_client');
    const camel = casing.toCamelCase('create_acmeos_client');
    expect(casing.toPascalCase(pascal)).toBe(pascal);
    expect(casing.toCamelCase(camel)).toBe(camel);
  });

  it('gives explicit spellings priority over acronym style', () => {
    const casing = createCasing({ spellings: ['Sso'], acronyms: new Set(['SSO']) });
    expect(casing.toPascalCase('SSOProfile')).toBe('SsoProfile');
  });

  it.each(['capitals', 'title', 'two-letter'] as const)('matches nested compounds in %s style', (acronymStyle) => {
    const casing = createCasing({ acronymStyle, spellings: ['M2MJWTCloud', 'OAuthJWTCloud', 'B2B', 'B2BJWTCloud'] });
    for (const name of ['M2MJWTCloud', 'OAuthJWTCloud', 'B2BJWTCloud']) {
      for (const input of [name, name.toLowerCase(), name.replace('Cloud', '_cloud'), name.replace('JWT', '_jwt_')]) {
        expect(casing.toPascalCase(input)).toBe(name);
        expect(casing.toCamelCase(`create_${input}`)).toBe(`create${name}`);
      }
      expect(casing.toPascalCase(`${name}s`)).not.toBe(name);
    }
  });

  it.each(['capitals', 'title', 'two-letter'] as const)(
    'preserves canonical spellings next to acronyms in %s style',
    (acronymStyle) => {
      const casing = createCasing({ acronymStyle, spellings: ['AcmeOS', 'B2B', 'XML2JSON'] });
      for (const input of [
        'acmeos_sso',
        'acmeos_jwt',
        'create_acmeos_jwt',
        'jwt_acmeos_sso',
        'b2b_jwt',
        'create_b2b_jwt',
        'jwt_b2b_sso',
        'sso_jwt_b2b',
        'sso_jwt_b2b_sso_jwt',
        'xml2json_jwt',
        'm2m_jwt',
        'oauth_jwt',
        'create_m2m_jwt',
        'create_oauth_jwt',
      ]) {
        const pascal = casing.toPascalCase(input);
        const camel = casing.toCamelCase(input);
        expect(casing.toPascalCase(pascal)).toBe(pascal);
        expect(casing.toCamelCase(camel)).toBe(camel);
      }
      const jwt = acronymStyle === 'capitals' ? 'JWT' : 'Jwt';
      expect(casing.toPascalCase('AcmeOSJWT')).toBe(`AcmeOS${jwt}`);
      expect(casing.toPascalCase('B2BJWT')).toBe(`B2B${jwt}`);
      expect(casing.toPascalCase('M2MJWT')).toBe(`M2M${jwt}`);
      expect(casing.toPascalCase('OAuthJWT')).toBe(`OAuth${jwt}`);
      expect(casing.toCamelCase('createAcmeOSJWT')).toBe(`createAcmeOS${jwt}`);
      expect(casing.toPascalCase('AcmeOSlo')).toBe('AcmeOSlo');
    },
  );

  it.each(['capitals', 'title', 'two-letter'] as const)(
    'leaves a spelling at the start of a longer capital run in %s style',
    (acronymStyle) => {
      const acme = createCasing({ acronymStyle, spellings: ['AcmeOS'] });
      for (const input of ['acme_osx_client', 'AcmeOSXClient']) {
        expect(acme.toPascalCase(input)).toBe('AcmeOsxClient');
        expect(acme.toCamelCase(input)).toBe('acmeOsxClient');
      }
      expect(acme.toPascalCase('AcmeOSX')).toBe('AcmeOsx');
      expect(acme.toPascalCase('AcmeOSX2')).toBe('AcmeOsx2');
      expect(acme.toPascalCase('AcmeOSJWTX')).toBe('AcmeOsjwtx');
      expect(acme.toCamelCase('createAcmeOSXClient')).toBe('createAcmeOsxClient');
      expect(acme.toPascalCase('AcmeOSAcmeOSX')).toBe('AcmeOSAcmeOsx');
      // UI is a known acronym only in the two-letter style.
      expect(acme.toPascalCase('AcmeOSUI')).toBe(acronymStyle === 'two-letter' ? 'AcmeOSUI' : 'AcmeOsui');

      const builtIn = createCasing({ acronymStyle });
      for (const input of ['m2mx', 'M2MX']) {
        expect(builtIn.toPascalCase(input)).toBe('M2Mx');
        expect(builtIn.toCamelCase(input)).toBe('m2Mx');
      }
      const digits = createCasing({ acronymStyle, spellings: ['B2B'] });
      for (const input of ['b2bx', 'B2BX']) {
        expect(digits.toPascalCase(input)).toBe('B2Bx');
        expect(digits.toCamelCase(input)).toBe('b2Bx');
      }
    },
  );

  it.each(['capitals', 'title', 'two-letter'] as const)(
    'keeps a spelling before a capital run that known words account for in %s style',
    (acronymStyle) => {
      const casing = createCasing({ acronymStyle, spellings: ['AcmeOS', 'B2B', 'XML2JSON', 'HTTP2'] });
      const jwt = acronymStyle === 'capitals' ? 'JWT' : 'Jwt';
      expect(casing.toPascalCase('AcmeOSJWT')).toBe(`AcmeOS${jwt}`);
      expect(casing.toPascalCase('AcmeOSJWTClient')).toBe(`AcmeOS${jwt}Client`);
      expect(casing.toPascalCase('AcmeOSJWT2')).toBe(`AcmeOS${jwt}2`);
      expect(casing.toCamelCase('AcmeOSJWT')).toBe(`acmeos${jwt}`);
      // A protected spelling accounts for the run as an acronym does.
      for (const name of [
        'AcmeOSM2M',
        'AcmeOSOAuth',
        'AcmeOSB2B',
        'AcmeOSXML2JSON',
        'AcmeOSHTTP2Client',
        'AcmeOSXcode',
        'AcmeOS2Client',
        'B2BM2M',
        'M2MOAuth',
        'OAuthX',
        'HTTP2X',
      ]) {
        expect(casing.toPascalCase(name)).toBe(name);
      }
      // HTTP2 is not whole in HTTP23, so nothing accounts for HTTP.
      expect(casing.toPascalCase('AcmeOSHTTP23')).toBe('AcmeOshttp23');
      // An acronym of the caller accounts for the run, but only all of it.
      const x = createCasing({ acronymStyle, spellings: ['AcmeOS'], acronyms: new Set(['X']) });
      expect(x.toPascalCase('AcmeOSX')).toBe('AcmeOSX');
      expect(x.toPascalCase('AcmeOSXClient')).toBe('AcmeOSXClient');
      expect(x.toPascalCase('AcmeOSXY')).toBe('AcmeOsxy');
    },
  );

  it.each(['capitals', 'title', 'two-letter'] as const)(
    'keeps a spelling whole after a protected spelling in %s style',
    (acronymStyle) => {
      const casing = createCasing({ acronymStyle, spellings: ['AcmeOS', 'B2B', 'XML2JSON'] });
      // The capitals at the end of AcmeOS are not a prefix of the spelling after it.
      for (const [cased, snake] of [
        ['AcmeOSB2BJWT', 'acmeos_b2b_jwt'],
        ['AcmeOSJWTB2BJWT', 'acmeos_jwt_b2b_jwt'],
        ['AcmeOSB2BM2M', 'acmeos_b2b_m2m'],
        ['AcmeOSB2BB2B', 'acmeos_b2b_b2b'],
        ['AcmeOSXML2JSONSSO', 'acmeos_xml2json_sso'],
        ['AcmeOSSSOOAuth', 'acmeos_sso_oauth'],
        ['AcmeOSM2MJWT', 'acmeos_m2m_jwt'],
        ['JWTAcmeOSB2BSSO', 'jwt_acmeos_b2b_sso'],
      ]) {
        expect(casing.toPascalCase(cased)).toBe(casing.toPascalCase(snake));
        expect(casing.toCamelCase(cased)).toBe(casing.toCamelCase(snake));
      }
      const jwt = acronymStyle === 'capitals' ? 'JWT' : 'Jwt';
      expect(casing.toPascalCase('AcmeOSB2BJWT')).toBe(`AcmeOSB2B${jwt}`);
      expect(casing.toCamelCase('AcmeOSB2BJWT')).toBe(`acmeosB2B${jwt}`);
      expect(casing.toPascalCase('AcmeOSJWTB2BJWT')).toBe(`AcmeOS${jwt}B2B${jwt}`);
      expect(casing.toPascalCase('AcmeOSB2BM2M')).toBe('AcmeOSB2BM2M');
      // An unknown run before a spelling is still an unknown prefix.
      expect(casing.toPascalCase('AcmeOSXB2BJWT')).toBe('AcmeOsxb2Bjwt');
      expect(casing.toPascalCase('AB2BM2MJWT')).toBe('Ab2Bm2Mjwt');
    },
  );

  it.each(['capitals', 'title', 'two-letter'] as const)(
    'does not match a spelling when a word break splits one of its words in %s style',
    (acronymStyle) => {
      const casing = createCasing({ acronymStyle, spellings: ['NoteBook', 'PetStore', 'AcmeOS'] });
      for (const input of ['note_book', 'NoteBook', 'notebook', 'Notebook', 'NOTE_BOOK']) {
        expect(casing.toPascalCase(input)).toBe('NoteBook');
        expect(casing.toCamelCase(input)).toBe('notebook');
      }
      for (const input of ['not_ebook', 'NotEbook', 'NOT_EBOOK']) {
        expect(casing.toPascalCase(input)).toBe('NotEbook');
        expect(casing.toCamelCase(input)).toBe('notEbook');
      }
      expect(casing.toPascalCase('pet_store')).toBe('PetStore');
      expect(casing.toCamelCase('pet_store')).toBe('petstore');
      for (const input of ['pets_tore', 'PetsTore']) {
        expect(casing.toPascalCase(input)).toBe('PetsTore');
        expect(casing.toCamelCase(input)).toBe('petsTore');
      }
      expect(casing.toPascalCase('acm_eos')).toBe('AcmEos');
      expect(casing.toPascalCase('a_cmeos')).toBe('ACmeos');
      expect(casing.toCamelCase('create_not_ebook')).toBe('createNotEbook');
      expect(casing.toCamelCase('create_note_book')).toBe('createNoteBook');
      // A break before a capital or beside a digit lies between words of the spelling.
      for (const input of ['acme_os', 'acme_o_s', 'acmeo_s', 'AcmeOs']) {
        expect(casing.toPascalCase(input)).toBe('AcmeOS');
      }
      const digits = createCasing({ acronymStyle, spellings: ['B2B', 'M2MJWTCloud', 'Web3js'] });
      for (const input of ['b_2_b', 'b2_b', 'b_2b']) {
        expect(digits.toPascalCase(input)).toBe('B2B');
      }
      for (const input of ['M2MJWT_cloud', 'm2m_jwt_cloud', 'm_2_m_jwt_cloud', 'm2mjw_tcloud']) {
        expect(digits.toPascalCase(input)).toBe('M2MJWTCloud');
      }
      expect(digits.toPascalCase('m2mjwtclou_d')).toBe('M2MjwtclouD');
      expect(digits.toPascalCase('web_3_js')).toBe('Web3js');
      expect(digits.toPascalCase('web3j_s')).toBe('Web3JS');
    },
  );

  it('reads a separator in a spelling as a break between its words', () => {
    const casing = createCasing({ spellings: ['note_book'] });
    expect(casing.toPascalCase('note_book')).toBe('note_book');
    expect(casing.toPascalCase('notebook')).toBe('note_book');
    expect(casing.toPascalCase('not_ebook')).toBe('NotEbook');
  });

  it('does not protect a canonical spelling inside another word', () => {
    const casing = createCasing({ spellings: ['OS', 'foo', 'HTTP'] });
    expect(casing.toPascalCase('AOS')).toBe('Aos');
    expect(casing.toPascalCase('barefoo')).toBe('Barefoo');
    expect(casing.toCamelCase('HTTPS_client')).toBe('httpsClient');
    expect(casing.toPascalCase('HTTPS_client')).toBe('HttpsClient');
    expect(casing.toCamelCase('use_HTTPS_client')).toBe('useHttpsClient');
    expect(casing.toPascalCase('HTTPClient')).toBe('HTTPClient');
    expect(casing.toCamelCase('useHTTPClient')).toBe('useHTTPClient');
    expect(createCasing({ spellings: ['B2B'] }).toPascalCase('AB2BToken')).toBe('Ab2BToken');
    const digitSpelling = createCasing({ spellings: ['HTTP2'] });
    expect(digitSpelling.toPascalCase('HTTP23Client')).toBe('Http23Client');
    expect(digitSpelling.toPascalCase('JWTHTTP23')).toBe('Jwthttp23');
    expect(digitSpelling.toPascalCase('JWTHTTP2Client')).toBe('JWTHTTP2Client');
  });

  it('recognizes adjacent acronyms only when the entire run is known', () => {
    const casing = createCasing({ spellings: ['HTTP'], acronyms: new Set(['MFA']) });
    expect(casing.toPascalCase('SSOJWT')).toBe('SSOJWT');
    expect(casing.toCamelCase('getHTTPSSO')).toBe('getHTTPSSO');
    expect(casing.toPascalCase('MFACtor')).toBe('MFACtor');
    expect(casing.toPascalCase('MFACTOR')).toBe('Mfactor');
    expect(createCasing({ acronymStyle: 'title' }).toPascalCase('SSOJWT')).toBe('SsoJwt');
    expect(toPascalCase('SSOJWT')).toBe('Ssojwt');
  });

  it('rejects an empty spelling instead of creating a non-advancing compound match', () => {
    expect(() => createCasing({ spellings: [''] })).toThrow('must contain a word');
    expect(() => createCasing({ spellings: ['---'] })).toThrow('must contain a word');
  });

  it('preserves the legacy defaults and Set argument, including the OAuth override', () => {
    expect(toPascalCase('mfa_factor')).toBe('MfaFactor');
    expect(toPascalCase('mfa_factor', new Set(['MFA']))).toBe('MFAFactor');
    expect(toCamelCase('use_oauth', new Set(['OAUTH']))).toBe('useOAUTH');
    expect(toPascalCase('io_stream')).toBe('IoStream');
    expect(toPascalCase('AcmeOSClient')).toBe('AcmeOsClient');
  });
});
