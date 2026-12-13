// Bootstrap logging is tested with real CAP in logging-config.test.ts.
jest.mock('../../srv/lib/logging-config', () => ({
  applyLoggingConfig: jest.fn(),
}));

jest.mock(
  '@sap/cds',
  () => ({
    __esModule: true,
    default: { log: () => ({ info() {}, warn() {}, debug() {}, error() {} }) },
  }),
  { virtual: true },
);

import { CloudSdkAbapConnection } from '../../srv/connections/CloudSdkAbapConnection';
import { createConnection } from '../../srv/connections/connectionFactory';

const sapConfig = {
  url: 'https://sap.example.invalid',
  authType: 'basic' as const,
};

test('uses CloudSdkAbapConnection for a named destination', () => {
  expect(
    createConnection({ sapConfig, destinationName: 'SAP_DEV' }),
  ).toBeInstanceOf(CloudSdkAbapConnection);
});

test.each(['', '  '])(
  'refuses a blank destination name (%j)',
  (destinationName) => {
    expect(() => createConnection({ sapConfig, destinationName })).toThrow(
      'An SAP destination name is required.',
    );
  },
);
