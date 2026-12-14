import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const requestSchema = z.object({
  id: z.number(),
  method: z.string(),
  params: z
    .object({
      name: z.string().optional(),
      arguments: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
});
const run = promisify(execFile);

test.each([false, true])(
  'SAP connectivity CLI opens, uses and closes the session (step fails: %s)',
  async (stepFails) => {
    const key = 'hub-session';
    const destination = 'test-destination';
    const calls: string[] = [];
    let live = false;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const parsed = requestSchema.parse(
        JSON.parse(Buffer.concat(chunks).toString()),
      );
      const name = parsed.params?.name ?? parsed.method;
      calls.push(name);
      const reply = (result: object) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }));
      };
      const content = (text: string, isError = false) => ({
        content: [{ type: 'text', text }],
        isError,
      });
      switch (name) {
        case 'initialize':
          reply({ protocolVersion: '2025-03-26' });
          break;
        case 'session_open':
          live = parsed.params?.arguments?.destination === destination;
          reply(
            live
              ? content(JSON.stringify({ session: key }))
              : content('Wrong destination', true),
          );
          break;
        case 'execute_step':
          if (!live || req.headers['x-clh-session'] !== key) {
            reply(content('SESSION_REQUIRED', true));
            break;
          }
          calls.push('step accepted');
          reply(
            content(stepFails ? 'SAP read failed' : 'T000 fields', stepFails),
          );
          break;
        case 'session_close': {
          const closed = live && parsed.params?.arguments?.session === key;
          if (closed) live = false;
          reply(content(JSON.stringify({ closed })));
          break;
        }
        default:
          reply(content('Unexpected tool', true));
      }
    });
    try {
      await new Promise<void>((listening, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', listening);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No port');
      const result = run(
        process.execPath,
        [resolve('test/abap-connection.test.js')],
        {
          env: {
            ...process.env,
            AUTH_HEADER: 'Basic YWxpY2U6',
            SAP_DESTINATION: destination,
            SAP_LOGIN: '',
            SAP_PASSWORD: '',
            SAP_CLIENT: '',
            TEST_BASE_URL: `http://127.0.0.1:${address.port}`,
          },
        },
      );
      if (stepFails) await expect(result).rejects.toMatchObject({ code: 1 });
      else
        await expect(result).resolves.toMatchObject({
          stdout: expect.stringContaining(
            'completed the SAP step and closed the hub session',
          ),
        });
      expect(calls).toEqual([
        'initialize',
        'session_open',
        'execute_step',
        'step accepted',
        'session_close',
      ]);
      expect(live).toBe(false);
    } finally {
      await new Promise<void>((closed) => server.close(() => closed()));
    }
  },
);
