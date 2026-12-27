import os from 'node:os';
import path from 'node:path';
import { createEnv } from '@t3-oss/env-core';
import { z } from 'zod';
import { onInvalidEnv, withSecretFiles } from '../lib/env.js';

const flag = z.stringbool().default(false);

/** Settings of a test server that runs as a container. The desktop app sends the same things over stdin instead. */
export const env = createEnv({
  server: {
    /** Address of LoadLab */
    LOADLAB_URL: z.string().optional(),
    /** One-time code from "Add test server". The key it is swapped for is kept in DATA_DIR. */
    LOADLAB_PAIRING_CODE: z.string().optional(),
    /** The permanent key instead of a code, mostly as LOADLAB_KEY_FILE */
    LOADLAB_KEY: z.string().optional(),
    /** Only for a LoadLab in the same private network: the key is sent without encryption */
    LOADLAB_ALLOW_HTTP: flag,
    /** Hosts that tests may reach, comma-separated; * = every public address */
    ALLOWED_HOSTS: z.string().default(''),
    /** Hosts that tests may reach although they are in a private network */
    PRIVATE_HOSTS: z.string().default(''),
    /** CPU cores for tests; default: all this machine or container has */
    MAX_CPU: z.coerce.number().positive().optional(),
    MAX_USERS: z.coerce.number().int().min(1).optional(),
    DATA_DIR: z.string().default('/data'),
    WORK_DIR: z.string().default(path.join(os.tmpdir(), 'loadlab-test-server')),
    K6_BIN: z.string().default('k6'),
  },
  runtimeEnv: withSecretFiles(process.env, ['LOADLAB_KEY', 'LOADLAB_PAIRING_CODE']),
  emptyStringAsUndefined: true,
  onValidationError: onInvalidEnv,
});
