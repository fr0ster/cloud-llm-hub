import express from 'express';
import { establishRequestConnection } from '../../srv/lib/request-connection';

jest.mock('../../srv/connections/destinationResolver', () => ({
  resolveDestinationSapConfig: async (destinationName: string) => ({
    destinationName,
    sapConfig: { url: 'https://sap.invalid', authType: 'basic' },
  }),
}));

it('the shared request connection returns 400 and a diagnostic for an invalid SAP system type', async () => {
  const req = Object.assign(Object.create(express.request) as express.Request, {
    headers: { 'x-sap-system-type': 'bogus' },
  });
  const writeHead = jest.fn();
  const end = jest.fn();
  const res = Object.assign(
    Object.create(express.response) as express.Response,
    {
      writeHead,
      end,
    },
  );
  await expect(establishRequestConnection(req, res, 'DEST')).resolves.toEqual({
    handled: true,
  });
  expect(writeHead).toHaveBeenCalledWith(400, {
    'Content-Type': 'application/json',
  });
  expect(end).toHaveBeenCalledWith(
    expect.stringContaining('INVALID_SYSTEM_TYPE'),
  );
  expect(end).toHaveBeenCalledWith(
    expect.stringContaining(
      'x-sap-system-type must be one of onprem, cloud, legacy',
    ),
  );
});
