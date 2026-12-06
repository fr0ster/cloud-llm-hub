import type { IAbapConnection } from '@mcp-abap-adt/interfaces-adt-connection';
import {
  bindSystemIdentity,
  connectionSapIdentity,
  stateBindingKey,
} from '../../srv/lib/system-identity-cache';

type BindingInput = Parameters<typeof bindSystemIdentity>[1];

function bind(input: BindingInput): IAbapConnection {
  const connection = {} as IAbapConnection;
  bindSystemIdentity(connection, input);
  return connection;
}

const basic = {
  sapConfig: {
    url: 'https://sap/path',
    client: '100',
    authType: 'basic' as const,
    username: 'Alice',
    password: 'secret',
  },
  destinationName: 'SAP',
  authenticationType: 'BasicAuthentication',
};

function jwt(token: string, jwtFromHubBearer?: boolean) {
  return {
    sapConfig: {
      url: 'https://sap/path',
      client: '100',
      authType: 'jwt' as const,
      jwtToken: token,
    },
    jwtFromHubBearer,
  };
}

describe('stateBindingKey', () => {
  it('keeps a hub bearer refresh in the same binding without merging identity cache keys', () => {
    const first = bind(jwt('first', true));
    const refreshed = bind(jwt('second', true));
    expect(stateBindingKey(first, 'alice')).toContain('jwt-user:alice');
    expect(stateBindingKey(first, 'alice')).toBe(
      stateBindingKey(refreshed, 'alice'),
    );
    expect(stateBindingKey(first, 'alice')).not.toBe(
      stateBindingKey(first, 'bob'),
    );
    expect(connectionSapIdentity(first)).not.toBe(
      connectionSapIdentity(refreshed),
    );
  });

  it('derives the hub bearer from the request JWT when no flag is given', () => {
    const forwarded = (token: string) =>
      bind({
        sapConfig: {
          url: 'https://sap/path',
          client: '100',
          authType: 'jwt' as const,
          jwtToken: token,
        },
        jwt: token,
      });
    const direct = bind({
      sapConfig: {
        url: 'https://sap/path',
        client: '100',
        authType: 'jwt' as const,
        jwtToken: 'direct',
      },
      jwt: 'hub-bearer',
    });
    expect(stateBindingKey(forwarded('a'), 'alice')).toBe(
      stateBindingKey(forwarded('b'), 'alice'),
    );
    expect(stateBindingKey(direct, 'alice')).toBe(
      connectionSapIdentity(direct),
    );
  });

  it('keeps the hash for direct SAP JWTs, including the default flag', () => {
    const first = bind(jwt('direct-first'));
    const second = bind(jwt('direct-second', false));
    expect(stateBindingKey(first, 'alice')).toBe(connectionSapIdentity(first));
    expect(stateBindingKey(first, 'alice')).not.toContain('direct-first');
    expect(stateBindingKey(first, 'alice')).not.toBe(
      stateBindingKey(second, 'alice'),
    );
    expect(stateBindingKey(first, 'alice')).not.toBe(
      stateBindingKey(bind(jwt('direct-first', true)), 'alice'),
    );
  });

  it('preserves basic and technical destination principals and separates systems, routes and clients', () => {
    const first = bind(basic);
    const key = stateBindingKey(first, 'alice');
    expect(key).toBe(connectionSapIdentity(first));
    expect(key).toContain('basic:ALICE');
    expect(
      stateBindingKey(
        bind({
          ...basic,
          sapConfig: { ...basic.sapConfig, username: 'alice', password: 'new' },
        }),
        'alice',
      ),
    ).toBe(key);
    for (const different of [
      { ...basic, sapConfig: { ...basic.sapConfig, username: 'Bob' } },
      { ...basic, sapConfig: { ...basic.sapConfig, url: 'https://sap/other' } },
      { ...basic, sapConfig: { ...basic.sapConfig, client: '200' } },
      { ...basic, destinationName: 'OTHER' },
      { ...basic, systemType: 'cloud' as const },
      { ...basic, destinationName: undefined },
    ]) {
      expect(stateBindingKey(bind(different), 'alice')).not.toBe(key);
    }
    const dest = bind({
      sapConfig: {
        url: 'https://sap',
        authType: 'jwt' as const,
        jwtToken: 'technical',
      },
      destinationName: 'TECH',
      authenticationType: 'OAuth2ClientCredentials',
      jwtFromHubBearer: true,
    });
    expect(stateBindingKey(dest, 'alice')).toBe(connectionSapIdentity(dest));
    expect(stateBindingKey(dest, 'alice')).toContain('dest:TECH');
  });

  it('uses the stable hub user only for an identified user-dependent destination', () => {
    const input = {
      ...jwt('forwarded', true),
      destinationName: 'SAP',
      authenticationType: 'PrincipalPropagation',
      jwt: 'forwarded',
    };
    expect(stateBindingKey(bind(input), 'alice')).toContain('jwt-user:alice');
    expect(
      stateBindingKey(bind({ ...input, jwt: 'different' }), 'alice'),
    ).toBeUndefined();
    expect(
      stateBindingKey(
        bind({ ...input, sapConfig: { ...input.sapConfig, url: '' } }),
        'alice',
      ),
    ).toBeUndefined();
    expect(stateBindingKey({} as IAbapConnection, 'alice')).toBeUndefined();
  });
});
