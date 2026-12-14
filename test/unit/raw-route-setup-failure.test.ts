import { CloudSdkAbapConnection } from '../../srv/connections/CloudSdkAbapConnection';
import { buildConnectionForDestination } from '../../srv/lib/background-connection';

jest.mock('../../srv/connections/destinationResolver', () => ({
  resolveDestinationSapConfig: async (destinationName: string) => ({
    destinationName,
    authenticationType: 'NoAuthentication',
    sapConfig: { url: 'https://sap.invalid', authType: 'basic' },
  }),
}));

afterEach(() => jest.restoreAllMocks());

it('the agent connection rejects missing credentials before opening SAP', async () => {
  const connect = jest.spyOn(CloudSdkAbapConnection.prototype, 'connect');
  await expect(
    buildConnectionForDestination({ headers: {} }, 'DEST'),
  ).rejects.toThrow(/requires your SAP username and password/);
  expect(connect).not.toHaveBeenCalled();
});

it('the agent connection closes when connection establishment fails', async () => {
  jest
    .spyOn(CloudSdkAbapConnection.prototype, 'connect')
    .mockRejectedValue(new Error('connect failed'));
  const close = jest
    .spyOn(CloudSdkAbapConnection.prototype, 'close')
    .mockResolvedValue(undefined);
  await expect(
    buildConnectionForDestination(
      {
        headers: { 'x-sap-login': 'developer', 'x-sap-password': 'secret' },
      },
      'DEST',
    ),
  ).rejects.toThrow('connect failed');
  expect(close).toHaveBeenCalledTimes(1);
});
